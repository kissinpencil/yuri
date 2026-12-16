#!/usr/bin/env python3
"""AI 캐릭터 메신저 — 답장 작업.

python reply.py chat      --room <캐릭터 id>   채팅 답장
python reply.py call      --room <캐릭터 id>   통화 중 답
python reply.py proactive                      선톡 · 캐릭터가 거는 전화 (한 시간마다)
python reply.py stickers                       이름 빈 이모티콘에 이름 붙이기

필요한 Secret: AI_API_KEY, VAULT_KEY, (유튜브용) GEMINI_API_KEY
"""
import argparse
import base64
import hashlib
import hmac
import json
import os
import random
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

try:
    from zoneinfo import ZoneInfo
except ImportError:  # pragma: no cover
    ZoneInfo = None

DATA = "data"
CONFIG_PATH = os.path.join(DATA, "config.json")
STICKERS_PATH = os.path.join(DATA, "stickers.json")
RING_MINUTES = 10
DEFAULT_MODELS = {"claude": "claude-sonnet-5-5", "openai": "gpt-5-mini"}
PROACTIVE = {  # 최소 간격(시간), 그 시간에 보낼 확률
    "low": (6, 0.25),
    "mid": (3, 0.35),
    "high": (1.5, 0.5),
}
CALL_CHANCE = 0.25


class Fail(Exception):
    pass


def die(msg):
    print("오류:", msg, file=sys.stderr)
    sys.exit(1)


def room_path(rid):
    return os.path.join(DATA, "rooms", f"{rid}.json")


def sticker_path(sid):
    return os.path.join(DATA, "stickers", f"{sid}.json")


def now_ms():
    return int(time.time() * 1000)


def new_id(prefix=""):
    return prefix + format(now_ms(), "x") + format(random.randrange(1 << 24), "06x")


# ---------------------------------------------------------------- 암호화
def b64d(s):
    return base64.b64decode(s)


def b64e(b):
    return base64.b64encode(b).decode("ascii")


def b64u(b):
    return base64.urlsafe_b64encode(b).decode("ascii").rstrip("=")


def b64u_d(s):
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def load_key():
    raw = os.environ.get("VAULT_KEY", "").strip()
    if not raw:
        die("VAULT_KEY Secret이 없어요")
    try:
        key = b64d(raw)
    except Exception:
        die("VAULT_KEY가 base64 형식이 아니에요")
    if len(key) != 32:
        die("VAULT_KEY는 32바이트여야 해요")
    return key


KEY = None


def read_enc(path, default):
    if not os.path.exists(path):
        return default
    with open(path, "r", encoding="utf-8") as f:
        text = f.read().strip()
    if not text:
        return default
    wrap = json.loads(text)
    if isinstance(wrap, dict) and "iv" in wrap and "data" in wrap:
        try:
            pt = AESGCM(KEY).decrypt(b64d(wrap["iv"]), b64d(wrap["data"]), None)
        except Exception:
            die(f"{path} 를 풀 수 없어요. VAULT_KEY가 앱의 열쇠와 같은지 확인하세요")
        return json.loads(pt.decode("utf-8"))
    return wrap


def write_enc(path, obj):
    iv = os.urandom(12)
    pt = json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    ct = AESGCM(KEY).encrypt(iv, pt, None)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write(json.dumps({"v": 1, "alg": "AES-256-GCM", "iv": b64e(iv), "data": b64e(ct)}))


def empty_room():
    return {"v": 2, "messages": [], "memory": {"summary": "", "untilId": None}, "games": {}, "ringing": None}


def load_room(rid):
    r = read_enc(room_path(rid), None) or empty_room()
    r.setdefault("messages", [])
    r.setdefault("memory", {"summary": "", "untilId": None})
    r.setdefault("games", {})
    r.setdefault("ringing", None)
    return r


# ---------------------------------------------------------------- git
def git(*args, check=True):
    r = subprocess.run(["git", *args], capture_output=True, text=True)
    if check and r.returncode != 0:
        die(f"git {' '.join(args)} 실패: {r.stderr.strip()}")
    return r


BRANCH = os.environ.get("GITHUB_REF_NAME") or "main"


def sync():
    git("fetch", "--depth=1", "origin", BRANCH)
    git("reset", "--hard", "FETCH_HEAD")


def commit_with_retry(apply_fn, message, tries=6):
    """받아오기 → 다시 적용 → 올리기. 부딪히면 재시도."""
    git("config", "user.name", "github-actions[bot]")
    git("config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com")
    for i in range(tries):
        sync()
        apply_fn()
        git("add", "-A", DATA)
        if git("diff", "--cached", "--quiet", check=False).returncode == 0:
            print("바뀐 것 없음")
            return
        git("commit", "-q", "-m", message)
        r = git("push", "origin", f"HEAD:{BRANCH}", check=False)
        if r.returncode == 0:
            print("올리기 완료")
            return
        print(f"올리기 부딪힘, 다시 시도 ({i + 1}/{tries})")
        time.sleep(1 + i * 1.5)
    die("여러 번 시도했지만 올리지 못했어요")


# ---------------------------------------------------------------- HTTP
def http_json(url, body, headers, tries=3, timeout=120):
    data = json.dumps(body).encode("utf-8")
    for i in range(tries):
        req = urllib.request.Request(url, data=data, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=timeout) as res:
                return json.loads(res.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            detail = e.read().decode("utf-8", "replace")
            if e.code in (429, 500, 502, 503, 529) and i < tries - 1:
                print(f"API {e.code}, 잠깐 기다렸다 다시 ({detail[:200]})")
                time.sleep(4 * (i + 1))
                continue
            raise Fail(f"API 오류 {e.code}: {detail[:800]}")
        except urllib.error.URLError as e:
            if i < tries - 1:
                time.sleep(3)
                continue
            raise Fail(f"API 연결 실패: {e}")


# ---------------------------------------------------------------- AI
def call_ai(cfg, system, turns, max_tokens):
    api_key = os.environ.get("AI_API_KEY", "").strip()
    if not api_key:
        die("AI_API_KEY Secret이 없어요")
    provider = cfg.get("provider") or "claude"
    model = (cfg.get("model") or "").strip() or DEFAULT_MODELS.get(provider, DEFAULT_MODELS["claude"])

    if provider == "openai":
        msgs = [{"role": "system", "content": system}]
        for t in turns:
            c = t["content"]
            if isinstance(c, list):  # 그림 포함
                parts = []
                for p in c:
                    if p["type"] == "text":
                        parts.append({"type": "text", "text": p["text"]})
                    else:
                        parts.append({"type": "image_url", "image_url": {"url": f"data:{p['mime']};base64,{p['data']}"}})
                c = parts
            msgs.append({"role": t["role"], "content": c})
        try:
            data = http_json("https://api.openai.com/v1/chat/completions",
                             {"model": model, "messages": msgs, "max_completion_tokens": max_tokens * 4},
                             {"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"})
        except Fail as e:
            if "401" in str(e):
                die("AI_API_KEY가 틀렸어요 (401)")
            raise
        return (data["choices"][0]["message"].get("content") or "").strip()

    msgs = []
    for t in turns:
        c = t["content"]
        if isinstance(c, list):
            parts = []
            for p in c:
                if p["type"] == "text":
                    parts.append({"type": "text", "text": p["text"]})
                else:
                    parts.append({"type": "image", "source": {"type": "base64", "media_type": p["mime"], "data": p["data"]}})
            c = parts
        msgs.append({"role": t["role"], "content": c})
    try:
        data = http_json("https://api.anthropic.com/v1/messages",
                         {"model": model, "max_tokens": max_tokens, "system": system, "messages": msgs},
                         {"x-api-key": api_key, "anthropic-version": "2023-06-01", "content-type": "application/json"})
    except Fail as e:
        if "401" in str(e):
            die("AI_API_KEY가 틀렸어요 (401)")
        raise
    return "".join(b.get("text", "") for b in data.get("content", []) if b.get("type") == "text").strip()


# ---------------------------------------------------------------- 유튜브
YT_RE = re.compile(r"https?://(?:www\.|m\.|music\.)?(?:youtube\.com/(?:watch\?[^\s]*v=|shorts/|live/)|youtu\.be/)[\w\-]{6,}[^\s]*")


def youtube_summary(cfg, url):
    key = os.environ.get("GEMINI_API_KEY", "").strip()
    if key:
        model = (cfg.get("geminiModel") or "gemini-2.5-flash").strip()
        body = {
            "contents": [{"parts": [
                {"fileData": {"fileUri": url}},
                {"text": "이 영상을 친구가 메신저로 보내줬다. 무슨 영상인지 한국어로 알려줘: 제목/채널, 내용과 흐름, "
                         "분위기, 기억에 남을 장면이나 대사, 노래라면 어떤 노래인지. 10줄 안쪽으로."},
            ]}],
        }
        try:
            data = http_json(
                f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent",
                body, {"x-goog-api-key": key, "Content-Type": "application/json"}, timeout=240)
            parts = data.get("candidates", [{}])[0].get("content", {}).get("parts", [])
            text = "".join(p.get("text", "") for p in parts).strip()
            if text:
                return text
        except Fail as e:
            print("유튜브 읽기 실패:", e)
    # 키가 없거나 실패하면 제목만
    try:
        q = urllib.parse.urlencode({"url": url, "format": "json"})
        with urllib.request.urlopen(f"https://www.youtube.com/oembed?{q}", timeout=20) as res:
            d = json.loads(res.read().decode("utf-8"))
        return f"제목: {d.get('title', '')} / 채널: {d.get('author_name', '')} (영상 내용은 못 봄)"
    except Exception as e:
        print("유튜브 제목도 못 읽음:", e)
        return ""


# ---------------------------------------------------------------- 알림 (Web Push)
def _hkdf_extract(salt, ikm):
    return hmac.new(salt, ikm, hashlib.sha256).digest()


def _hkdf_expand(prk, info, length):
    out, t, i = b"", b"", 1
    while len(out) < length:
        t = hmac.new(prk, t + info + bytes([i]), hashlib.sha256).digest()
        out += t
        i += 1
    return out[:length]


def push_encrypt(p256dh, auth, payload):
    ua_pub = b64u_d(p256dh)
    auth = b64u_d(auth)
    ua_key = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), ua_pub)
    as_priv = ec.generate_private_key(ec.SECP256R1())
    as_pub = as_priv.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
    shared = as_priv.exchange(ec.ECDH(), ua_key)
    ikm = _hkdf_expand(_hkdf_extract(auth, shared), b"WebPush: info\x00" + ua_pub + as_pub, 32)
    salt = os.urandom(16)
    prk = _hkdf_extract(salt, ikm)
    cek = _hkdf_expand(prk, b"Content-Encoding: aes128gcm\x00", 16)
    nonce = _hkdf_expand(prk, b"Content-Encoding: nonce\x00", 12)
    ct = AESGCM(cek).encrypt(nonce, payload + b"\x02", None)
    return salt + (4096).to_bytes(4, "big") + bytes([len(as_pub)]) + as_pub + ct


def vapid_auth(endpoint, pub, priv):
    u = urllib.parse.urlparse(endpoint)
    owner, _, repo = (os.environ.get("GITHUB_REPOSITORY") or "me/app").partition("/")
    claims = {"aud": f"{u.scheme}://{u.netloc}", "exp": int(time.time()) + 12 * 3600,
              "sub": f"https://{owner.lower()}.github.io/{repo}/"}
    signing = b64u(json.dumps({"typ": "JWT", "alg": "ES256"}).encode()) + "." + b64u(json.dumps(claims).encode())
    key = ec.derive_private_key(int.from_bytes(b64u_d(priv), "big"), ec.SECP256R1())
    r, s = decode_dss_signature(key.sign(signing.encode(), ec.ECDSA(hashes.SHA256())))
    sig = r.to_bytes(32, "big") + s.to_bytes(32, "big")
    return f"vapid t={signing}.{b64u(sig)}, k={pub}"


def send_push(cfg, title, body, room, tag=None):
    """알림 보내기. 죽은 구독의 endpoint 목록을 돌려준다."""
    push = cfg.get("push") or {}
    pub, priv, subs = push.get("pub"), push.get("priv"), push.get("subs") or []
    if not (pub and priv and subs):
        print("알림 설정 없음")
        return []
    payload = json.dumps({"title": title, "body": body, "room": room, "tag": tag or f"room-{room}"}, ensure_ascii=False).encode()
    dead = []
    for s in subs:
        try:
            data = push_encrypt(s["keys"]["p256dh"], s["keys"]["auth"], payload)
            req = urllib.request.Request(s["endpoint"], data=data, method="POST", headers={
                "Authorization": vapid_auth(s["endpoint"], pub, priv),
                "Content-Encoding": "aes128gcm",
                "Content-Type": "application/octet-stream",
                "TTL": "86400",
                "Urgency": "high",
            })
            with urllib.request.urlopen(req, timeout=20) as res:
                print("알림 보냄", res.status)
        except urllib.error.HTTPError as e:
            print("알림 실패", e.code, e.read()[:200])
            if e.code in (404, 410):
                dead.append(s["endpoint"])
        except Exception as e:
            print("알림 실패", e)
    return dead


def drop_dead_subs(dead):
    if not dead:
        return

    def apply():
        cfg = read_enc(CONFIG_PATH, {})
        cfg.setdefault("push", {})
        cfg["push"]["subs"] = [s for s in cfg["push"].get("subs", []) if s.get("endpoint") not in dead]
        write_enc(CONFIG_PATH, cfg)

    commit_with_retry(apply, "config: 끊긴 알림 정리")


# ---------------------------------------------------------------- 프롬프트
def tz_now(cfg):
    tz = timezone.utc
    if ZoneInfo:
        try:
            tz = ZoneInfo(cfg.get("timezone") or "Asia/Seoul")
        except Exception:
            pass
    return datetime.now(tz)


def now_text(cfg):
    n = tz_now(cfg)
    ampm = "오전" if n.hour < 12 else "오후"
    return f"{n.year}년 {n.month}월 {n.day}일 ({'월화수목금토일'[n.weekday()]}) {ampm} {n.hour % 12 or 12}:{n.minute:02d}"


def gap_text(ms):
    m = ms / 60000
    if m < 60:
        return f"{int(m)}분"
    h = m / 60
    if h < 48:
        return f"{int(h)}시간"
    return f"{int(h / 24)}일"


def sticker_names(stk):
    return [s.get("name") for s in stk.get("items", []) if s.get("name")]


def build_system(cfg, ch, summary, stk, extra):
    me = ch.get("myName") or "상대"
    parts = []
    if (ch.get("prompt") or "").strip():
        parts.append(ch["prompt"].strip())
    if (ch.get("examples") or "").strip():
        parts.append("[말투 예시]\n" + ch["examples"].strip())
    if (ch.get("myPersona") or "").strip():
        parts.append(f"[{me}에 대한 설정]\n" + ch["myPersona"].strip())
    parts.append(f"[상황]\n- 너는 {ch['name']}. 상대는 {me}.\n- 지금 시각: {now_text(cfg)}\n" + extra)
    if summary and summary.strip():
        parts.append("[지금까지의 기억]\n" + summary.strip())
    return "\n\n".join(parts)


def pick_count(cfg):
    """이번 답장 말풍선 개수. 1~2개가 제일 많고 가끔 길게."""
    n = int(cfg.get("maxBubbles") or 4)
    k = random.choices([1, 2, 3, 4, 5], weights=[34, 36, 18, 8, 4])[0]
    return max(1, min(k, n))


def chat_rules(cfg, stk, k=None):
    n = int(cfg.get("maxBubbles") or 4)
    k = k or pick_count(cfg)
    s = (f"- 메신저로 문자를 주고받고 있다. 실제 문자처럼 쓴다. 말풍선 하나에 한 줄, 줄바꿈으로 나눈다.\n"
         f"- 이번 답장은 {k}줄 정도가 자연스럽다. 상황에 따라 더 짧아도 되고, 최대 {n}줄을 넘기지 않는다. 줄 수를 채우려고 말을 늘리지 않는다.\n"
         "- 네가 최근에 보낸 문장이나 표현을 그대로 다시 쓰지 않는다. 특히 바로 전 답장과 같은 말, 같은 말투 패턴을 반복하지 않는다.\n"
         "- 지문, 괄호 속 행동 묘사, 이름 표시 없이 보낼 메시지 내용만 쓴다.\n"
         "- (이모티콘: 이름)은 상대가 보낸 이모티콘이다. 유튜브 링크 아래 [영상 내용]은 상대가 보낸 영상을 네가 본 것이다.\n"
         "- 게임 결과나 통화 기록 같은 괄호 속 안내는 실제로 있었던 일이다.")
    names = sticker_names(stk)
    if names:
        s += ("\n- 너도 이모티콘을 보낼 수 있다. 보내고 싶을 때만 따로 한 줄에 [이모티콘: 이름] 이라고 쓴다. 자주 쓰지 않는다.\n"
              "  쓸 수 있는 이모티콘: " + ", ".join(names))
    return s


def call_rules(ch, first, incoming, video=False):
    me = ch.get("myName") or "상대"
    kind = "영상통화" if video else "전화"
    if incoming:
        who = f"네가 {me}에게 {kind}를 걸었고 {me}가 받았다."
    else:
        who = f"{me}가 너에게 {kind}를 걸었다."
    if video:
        s = (f"- 지금 {me}와 영상통화 중이다. 서로 얼굴과 몸짓이 보인다. {who}\n"
             "- 실제로 말하는 것처럼 짧게, 한 번에 1~3문장. 문장마다 줄바꿈.\n"
             "- 화면에 보이는 네 표정·몸짓·행동은 괄호 안에 짧게 섞어 쓴다. 예: (웃으면서 머리를 쓸어넘김)\n"
             f"- {me}의 말 속 괄호는 화면으로 보이는 {me}의 표정·몸짓·행동이다. 말로 들은 게 아니라 눈으로 본 것으로 반응한다.\n"
             "- 이모티콘, 이름 표시는 쓰지 않는다.")
    else:
        s = (f"- 지금 {me}와 음성 전화 통화 중이다. {who}\n"
             "- 실제로 말하는 것처럼 짧게, 한 번에 1~3문장. 문장마다 줄바꿈.\n"
             "- 이모티콘, 지문, 괄호, 이름 표시 없이 입으로 하는 말만 쓴다.")
    if first:
        s += "\n- 지금은 전화를 받은(건) 직후의 첫 마디다."
    return s


def msg_text(m, stk_by_id):
    k = m.get("kind")
    if k == "sticker":
        s = stk_by_id.get(m.get("sid"))
        return f"(이모티콘: {(s or {}).get('name') or '이모티콘'})"
    if k == "game":
        return "(오목 게임을 신청했다)" if m.get("game") != "pool" else "(8볼 당구 게임을 신청했다)"
    if k == "gameEnd":
        return f"(게임 결과: {m.get('text', '')})"
    t = m.get("text") or ""
    if m.get("yt"):
        for url, summ in m["yt"].items():
            if summ:
                t += f"\n[영상 내용: {url}]\n{summ}"
    return t


def call_record_text(m, ch):
    me = ch.get("myName") or "상대"
    caller = me if m.get("dir") == "out" else ch["name"]
    st = m.get("status")
    if st == "missed":
        return f"({ch['name']}가 건 전화를 {me}가 못 받음 · 부재중)"
    if st == "declined":
        return f"({ch['name']}가 건 전화를 {me}가 거절함)"
    kind = "영상통화" if m.get("video") else "전화"
    if st == "cancel":
        return f"({me}가 {kind}를 걸었다가 끊음)"
    return f"({caller}가 {kind}를 걸어서 통화 시작)"


def to_turns(msgs, ch, stk):
    by_id = {s["id"]: s for s in stk.get("items", [])}
    last_line = {}
    for i, m in enumerate(msgs):
        if m.get("callId") and m.get("kind") != "call":
            last_line[m["callId"]] = i
    turns = []

    def add(role, text):
        text = (text or "").strip()
        if not text:
            return
        if turns and turns[-1]["role"] == role:
            turns[-1]["content"] += "\n" + text
        else:
            turns.append({"role": role, "content": text})

    for i, m in enumerate(msgs):
        if m.get("kind") == "call":
            add("user", call_record_text(m, ch))
            continue
        role = "assistant" if m.get("role") == "char" else "user"
        add(role, msg_text(m, by_id))
        if m.get("ignored"):
            add("user", f"({ch['name']}가 읽고 답하지 않음)")
        cid = m.get("callId")
        if cid and last_line.get(cid) == i:
            rec = next((x for x in msgs if x.get("kind") == "call" and x.get("callId") == cid), None)
            if rec and rec.get("status") != "live":
                add("user", f"(통화 끝 · {int((rec.get('dur') or 0) // 60)}분 {int((rec.get('dur') or 0) % 60)}초)")
    if turns and turns[0]["role"] == "assistant":
        turns.insert(0, {"role": "user", "content": "(이전 대화에 이어서)"})
    if turns and turns[-1]["role"] == "assistant":
        turns.append({"role": "user", "content": "(계속)"})
    return turns


STK_LINE = re.compile(r"^\[\s*이모티콘\s*[:：]\s*(.+?)\s*\]$")


def parse_reply(text, ch, cfg, stk, allow_stickers=True):
    names = {ch["name"]}
    if len(ch["name"]) == 3:
        names.add(ch["name"][1:])
    items = stk.get("items", [])
    out = []
    for line in text.replace("\r", "").split("\n"):
        line = line.strip()
        for n in names:
            for p in (f"{n}:", f"{n} :"):
                if line.startswith(p):
                    line = line[len(p):].strip()
        if not line:
            continue
        m = STK_LINE.match(line)
        if m:
            if not allow_stickers:
                continue
            want = m.group(1)
            s = next((x for x in items if x.get("name") == want), None) or \
                next((x for x in items if x.get("name") and (want in x["name"] or x["name"] in want)), None)
            if s:
                out.append({"kind": "sticker", "sid": s["id"], "text": f"(이모티콘: {s['name']})"})
            continue
        out.append({"text": line})
    n = int(cfg.get("maxBubbles") or 4)
    texts = [i for i, o in enumerate(out) if "kind" not in o]
    if len(texts) > n:
        extra = texts[n - 1:]
        out[extra[0]] = {"text": "\n".join(out[i]["text"] for i in extra)}
        drop = set(extra[1:])
        out = [o for i, o in enumerate(out) if i not in drop]
    return out


def _norm(t):
    return re.sub(r"[\s.,!?~…·'\"ㅋㅎㅠㅜ]+", "", t or "")


def drop_repeats(items, msgs, n=30):
    """최근 캐릭터 말과 똑같은 말풍선은 뺀다."""
    recent = {_norm(m.get("text")) for m in msgs[-n:] if m.get("role") == "char" and not m.get("kind")}
    recent.discard("")
    out, seen = [], set()
    for it in items:
        if "kind" in it:
            out.append(it)
            continue
        k = _norm(it["text"])
        if k and (k in recent or k in seen):
            print("반복이라 뺌:", it["text"])
            continue
        seen.add(k)
        out.append(it)
    return out


def summarize(cfg, ch, old_summary, msgs, stk):
    me = ch.get("myName") or "상대"
    by_id = {s["id"]: s for s in stk.get("items", [])}
    lines = []
    for m in msgs:
        if m.get("kind") == "call":
            lines.append(call_record_text(m, ch))
            continue
        who = me if m.get("role") == "me" else ch["name"] if m.get("role") == "char" else "안내"
        tag = " (통화)" if m.get("callId") else ""
        lines.append(f"{who}{tag}: {msg_text(m, by_id)}")
    system = (f"너는 {ch['name']}의 기억을 정리하는 도우미다. {ch['name']}와 {me}가 주고받은 문자·통화를 읽고 "
              f"{ch['name']}가 앞으로 대화할 때 알아야 할 것(관계, 사건, 약속, 취향, 감정의 흐름, 호칭)을 "
              "간결한 한국어 요약으로 쓴다. 기존 요약이 있으면 새 내용과 합쳐 하나로 다시 쓴다. 1500자를 넘기지 않는다. 요약만 쓴다.")
    user = f"[기존 요약]\n{old_summary or '(없음)'}\n\n[새 대화]\n" + "\n".join(lines)
    return call_ai(cfg, system, [{"role": "user", "content": user}], 2000)


def context_for(cfg, ch, room, stk):
    """기억 요약을 갱신하고 (보낼 대화, 요약, 새 기억 or None)을 돌려준다."""
    msgs = room["messages"]
    memory = room.get("memory") or {"summary": "", "untilId": None}
    start = 0
    if memory.get("untilId"):
        for i, m in enumerate(msgs):
            if m.get("id") == memory["untilId"]:
                start = i + 1
                break
    mem_cfg = cfg.get("memory") or {}
    recent_n = int(mem_cfg.get("recentCount") or 40)
    chunk = int(mem_cfg.get("chunk") or 30)
    new_memory = None
    if len(msgs) - start > recent_n + chunk:
        cut = len(msgs) - recent_n
        old = msgs[start:cut]
        try:
            s = summarize(cfg, ch, memory.get("summary", ""), old, stk)
            if s:
                new_memory = {"summary": s, "untilId": old[-1].get("id"), "updatedAt": now_ms()}
                memory = new_memory
                start = cut
                print(f"기억 요약 갱신 ({len(old)}개 합침)")
        except (Fail, SystemExit) as e:
            print("요약은 실패했지만 계속:", e)
    return msgs[start:], memory.get("summary", ""), new_memory


# ---------------------------------------------------------------- 모드: 채팅
def run_chat(cfg, ch, stk):
    rid = ch["id"]
    room = load_room(rid)
    talk = [m for m in room["messages"] if not m.get("callId")]
    if not talk or talk[-1].get("role") == "char":
        print("답장할 메시지가 없어요")
        return

    # 아직 답 안 한 내 메시지 속 유튜브 링크 읽기
    yt_updates = {}
    for m in reversed(talk):
        if m.get("role") == "char":
            break
        if m.get("role") != "me" or not m.get("text"):
            continue
        urls = YT_RE.findall(m["text"])
        got = dict(m.get("yt") or {})
        changed = False
        for u in urls[:3]:
            if u not in got:
                print("유튜브 읽는 중:", u)
                got[u] = youtube_summary(cfg, u)
                changed = True
        if changed:
            m["yt"] = got
            yt_updates[m["id"]] = got

    context, summary, new_memory = context_for(cfg, ch, room, stk)
    rules = chat_rules(cfg, stk)
    # 읽씹: 최근 30개 안에 읽씹이 없을 때, 그중에서도 절반 확률로만 고를 수 있게 한다 (아주 가끔만)
    recent = room["messages"][-30:]
    can_ignore = not any(m.get("ignored") for m in recent) and len(talk) > 6 and random.random() < 0.5
    if can_ignore:
        rules += ("\n- 상대 메시지가 정말 답할 필요가 없거나 답하기 싫은 내용이면 '(읽씹)'만 쓸 수 있다. "
                  "읽고 답하지 않는 것이다. 웬만하면 답장하고, 캐릭터라면 정말 읽씹할 만한 때만 쓴다.")
    system = build_system(cfg, ch, summary, stk, rules)
    try:
        reply = call_ai(cfg, system, to_turns(context, ch, stk), 1024)
    except Fail as e:
        die(str(e))
    if can_ignore and reply.strip().strip(".").strip() in ("(읽씹)", "읽씹", "[읽씹]"):
        last_me = next(m for m in reversed(talk) if m.get("role") == "me")
        ignored_at = now_ms()

        def apply_ignore():
            r = load_room(rid)
            for m in r["messages"]:
                if m.get("id") == last_me.get("id"):
                    m["ignored"] = ignored_at
                if m.get("id") in yt_updates:
                    m["yt"] = yt_updates[m["id"]]
            if new_memory:
                r["memory"] = new_memory
            write_enc(room_path(rid), r)

        commit_with_retry(apply_ignore, f"chat: {rid} 읽씹")
        print("읽씹")
        return
    reply = reply.replace("(읽씹)", "")
    items = drop_repeats(parse_reply(reply, ch, cfg, stk), room["messages"])
    if not [i for i in items if "kind" not in i]:
        print("반복만 있어서 다시 받아요")
        turns = to_turns(context, ch, stk)
        turns[-1]["content"] += "\n(방금 쓴 답이 전에 했던 말과 똑같았다. 다른 말로 다시 답한다.)"
        try:
            reply = call_ai(cfg, system, turns, 1024).replace("(읽씹)", "")
        except Fail as e:
            die(str(e))
        items = drop_repeats(parse_reply(reply, ch, cfg, stk), room["messages"]) or parse_reply(reply, ch, cfg, stk)
    if not items:
        die("AI가 빈 답장을 줬어요")
    base = now_ms()
    new_msgs = [dict({"id": new_id("c"), "role": "char", "ts": base + i}, **it) for i, it in enumerate(items)]

    def apply():
        r = load_room(rid)
        ids = {m.get("id") for m in r["messages"]}
        for m in r["messages"]:
            if m.get("id") in yt_updates:
                m["yt"] = yt_updates[m["id"]]
        for m in new_msgs:
            if m["id"] not in ids:
                r["messages"].append(m)
        if new_memory:
            r["memory"] = new_memory
        write_enc(room_path(rid), r)

    commit_with_retry(apply, f"chat: {rid} 답장")
    print(f"답장 {len(new_msgs)}개 붙임")


# ---------------------------------------------------------------- 모드: 통화
def run_call(cfg, ch, stk):
    rid = ch["id"]
    room = load_room(rid)
    live = None
    for m in reversed(room["messages"]):
        if m.get("kind") == "call":
            live = m if m.get("status") == "live" else None
            break
    if not live:
        print("통화 중이 아니에요")
        return
    cid = live["callId"]
    lines = [m for m in room["messages"] if m.get("callId") == cid and m.get("kind") != "call"]
    if lines and lines[-1].get("role") == "char":
        print("답할 말이 없어요")
        return
    first = not any(m.get("role") == "char" for m in lines)
    context, summary, new_memory = context_for(cfg, ch, room, stk)
    system = build_system(cfg, ch, summary, stk, call_rules(ch, first, live.get("dir") == "in", bool(live.get("video"))))
    turns = to_turns(context, ch, stk)
    if first:
        if turns and turns[-1]["role"] == "user":
            turns[-1]["content"] += "\n(전화 연결됨)"
        else:
            turns.append({"role": "user", "content": "(전화 연결됨)"})
    try:
        reply = call_ai(cfg, system, turns, 600)
    except Fail as e:
        die(str(e))
    items = [it for it in parse_reply(reply, ch, cfg, stk, allow_stickers=False) if "kind" not in it]
    items = drop_repeats(items, room["messages"]) or items
    if not items:
        die("AI가 빈 답을 줬어요")
    base = now_ms()
    new_msgs = [{"id": new_id("c"), "role": "char", "text": it["text"], "ts": base + i, "callId": cid} for i, it in enumerate(items)]

    def apply():
        r = load_room(rid)
        ids = {m.get("id") for m in r["messages"]}
        for m in new_msgs:
            if m["id"] not in ids:
                r["messages"].append(m)
        if new_memory:
            r["memory"] = new_memory
        write_enc(room_path(rid), r)

    commit_with_retry(apply, f"call: {rid}")


# ---------------------------------------------------------------- 모드: 선톡 · 전화 걸기
def in_active_hours(cfg):
    h = tz_now(cfg).hour
    a, b = int(cfg.get("activeFrom", 9)), int(cfg.get("activeTo", 24))
    return a <= h < b if a < b else (h >= a or h < b)


def run_proactive(cfg, stk):
    if not in_active_hours(cfg):
        print("선톡 시간이 아니에요")
        return
    for ch in cfg.get("chars", []):
        level = ch.get("proactive") or "off"
        if level not in PROACTIVE:
            continue
        try:
            proactive_one(cfg, ch, stk, *PROACTIVE[level])
        except Fail as e:
            print(f"{ch.get('name')} 선톡 실패:", e)


def proactive_one(cfg, ch, stk, min_hours, chance):
    rid = ch["id"]
    room = load_room(rid)
    ring = room.get("ringing")
    if ring and now_ms() - ring.get("at", 0) < RING_MINUTES * 60000:
        print(ch["name"], "벨 울리는 중")
        return
    msgs = room["messages"]
    calls = [m for m in msgs if m.get("kind") == "call"]
    if calls and calls[-1].get("status") == "live" and now_ms() - calls[-1].get("ts", 0) < 3 * 3600000:
        print(ch["name"], "통화 중")
        return
    last = msgs[-1] if msgs else None
    gap = now_ms() - (last.get("ts", 0) if last else 0)
    need = min_hours
    if last and last.get("role") == "char" and last.get("pro"):
        need *= 2  # 답 없는 선톡이 있으면 더 기다린다
    if gap < need * 3600000:
        print(ch["name"], "아직 일러", gap_text(gap))
        return
    if random.random() > chance:
        print(ch["name"], "이번엔 안 보냄")
        return

    do_call = bool(ch.get("calls")) and random.random() < CALL_CHANCE
    context, summary, new_memory = context_for(cfg, ch, room, stk)
    me = ch.get("myName") or "상대"
    situation = f"마지막 연락 후 {gap_text(gap)} 지났다." if last else "아직 한 번도 연락한 적 없다."
    turns = to_turns(context, ch, stk)
    if do_call:
        extra = call_rules(ch, True, True) + f"\n- {situation} 네가 먼저 전화를 건 이유가 드러나게 첫 마디를 한다."
        ask = "(전화 연결됨)"
    else:
        extra = chat_rules(cfg, stk) + (f"\n- 지금은 네가 {me}에게 먼저 연락하는 순간이다. {situation}\n"
                                         "- 캐릭터답게 자연스럽게 먼저 말을 건다. 지금 연락하는 게 어색하면 '(패스)'만 쓴다.")
        ask = f"({ch['name']}가 먼저 연락할 차례)"
    if turns and turns[-1]["role"] == "user":
        turns[-1]["content"] += "\n" + ask
    else:
        turns.append({"role": "user", "content": ask})
    system = build_system(cfg, ch, summary, stk, extra)
    reply = call_ai(cfg, system, turns, 600 if do_call else 1024)
    if "(패스)" in reply or not reply.strip():
        print(ch["name"], "패스")
        return
    items = parse_reply(reply, ch, cfg, stk, allow_stickers=not do_call)
    items = drop_repeats(items, room["messages"])
    if not items:
        return
    base = now_ms()

    if do_call:
        cid = new_id("k")
        ringing = {"callId": cid, "at": base, "lines": [it["text"] for it in items if "kind" not in it]}

        def apply():
            r = load_room(rid)
            r["ringing"] = ringing
            if new_memory:
                r["memory"] = new_memory
            write_enc(room_path(rid), r)

        commit_with_retry(apply, f"call: {rid} 전화 걸기")
        dead = send_push(cfg, ch["name"], "📞 전화가 왔어요", rid, tag=f"call-{cid}")
    else:
        new_msgs = [dict({"id": new_id("c"), "role": "char", "ts": base + i, "pro": True}, **it) for i, it in enumerate(items)]

        def apply():
            r = load_room(rid)
            r["messages"].extend(new_msgs)
            if new_memory:
                r["memory"] = new_memory
            write_enc(room_path(rid), r)

        commit_with_retry(apply, f"chat: {rid} 선톡")
        first = next((m["text"] for m in new_msgs if not m.get("kind")), "이모티콘")
        dead = send_push(cfg, ch["name"], first, rid)
    drop_dead_subs(dead)


def expire_ringing(cfg):
    """10분 넘게 안 받은 전화는 부재중으로"""
    for ch in cfg.get("chars", []):
        rid = ch["id"]
        room = load_room(rid)
        ring = room.get("ringing")
        if not ring or now_ms() - ring.get("at", 0) < RING_MINUTES * 60000:
            continue

        def apply(rid=rid, cid=ring["callId"], at=ring["at"]):
            r = load_room(rid)
            if not r.get("ringing") or r["ringing"].get("callId") != cid:
                return
            r["messages"].append({"id": new_id("m"), "role": "sys", "kind": "call", "callId": cid,
                                  "dir": "in", "status": "missed", "ts": at})
            r["ringing"] = None
            write_enc(room_path(rid), r)

        commit_with_retry(apply, f"call: {rid} 부재중")


# ---------------------------------------------------------------- 모드: 이모티콘 이름
def run_stickers(cfg):
    stk = read_enc(STICKERS_PATH, {"items": []})
    todo = [s for s in stk.get("items", []) if not s.get("name")]
    if not todo:
        print("이름 빈 이모티콘 없음")
        return
    names = {}
    for s in todo[:60]:
        rec = read_enc(sticker_path(s["id"]), None)
        if not rec:
            continue
        mime = rec.get("mime") or "image/png"
        try:
            text = call_ai(cfg, "너는 메신저 이모티콘에 이름을 붙인다.", [{"role": "user", "content": [
                {"type": "image", "mime": mime, "data": rec["data"]},
                {"type": "text", "text": "이 메신저 이모티콘이 어떤 감정이나 상황에 쓰는 건지 2~8글자 한국어 이름을 지어줘. "
                                         "예: 하트 뿅, 엉엉 울기, 꾸벅 인사. 이름만 써."},
            ]}], 60)
        except Fail as e:
            print("이름 짓기 실패:", e)
            continue
        name = text.strip().splitlines()[0].strip(" .\"'[]") if text.strip() else ""
        if name:
            names[s["id"]] = name[:20]
            print(s["id"], "→", name)
    if not names:
        die("이름을 하나도 못 지었어요")

    def apply():
        cur = read_enc(STICKERS_PATH, {"items": []})
        for s in cur.get("items", []):
            if not s.get("name") and s["id"] in names:
                s["name"] = names[s["id"]]
        write_enc(STICKERS_PATH, cur)

    commit_with_retry(apply, "stickers: 이름 붙이기")


# ---------------------------------------------------------------- 메인
def main():
    global KEY
    ap = argparse.ArgumentParser()
    ap.add_argument("mode", nargs="?", default="proactive")
    ap.add_argument("--room", default="")
    a = ap.parse_args()
    KEY = load_key()
    cfg = read_enc(CONFIG_PATH, None)
    if not cfg:
        die("data/config.json 이 없어요. 앱에서 먼저 연결하세요")
    stk = read_enc(STICKERS_PATH, {"items": []})

    if a.mode == "stickers":
        run_stickers(cfg)
        return
    if a.mode == "proactive":
        expire_ringing(cfg)
        run_proactive(cfg, stk)
        return
    ch = next((c for c in cfg.get("chars", []) if c.get("id") == a.room), None)
    if not ch:
        die(f"친구 '{a.room}'를 찾을 수 없어요")
    if a.mode == "call":
        run_call(cfg, ch, stk)
    else:
        run_chat(cfg, ch, stk)


if __name__ == "__main__":
    main()
