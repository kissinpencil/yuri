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
from datetime import date, datetime, timedelta, timezone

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


PUSH_LOG = []


def send_push(cfg, title, body, room, tag=None):
    """알림 보내기. 죽은 구독의 endpoint 목록을 돌려준다."""
    push = cfg.get("push") or {}
    pub, priv, subs = push.get("pub"), push.get("priv"), push.get("subs") or []
    if not (pub and priv and subs):
        print("알림 설정 없음")
        PUSH_LOG.append("이 저장소에 알림 켠 기기가 없어요")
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
                PUSH_LOG.append(f"{urllib.parse.urlparse(s['endpoint']).netloc} → 보냄 ({res.status})")
        except urllib.error.HTTPError as e:
            why = e.read()[:200].decode("utf-8", "replace")
            print("알림 실패", e.code, why)
            PUSH_LOG.append(f"{urllib.parse.urlparse(s['endpoint']).netloc} → 실패 {e.code} {why}")
            if e.code in (404, 410):
                dead.append(s["endpoint"])
        except Exception as e:
            print("알림 실패", e)
            PUSH_LOG.append(f"실패 {e}")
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


WCODE = {0: "맑음", 1: "대체로 맑음", 2: "구름 조금", 3: "흐림", 45: "안개", 48: "안개", 51: "약한 이슬비", 53: "이슬비",
         55: "굵은 이슬비", 56: "어는 이슬비", 57: "어는 이슬비", 61: "약한 비", 63: "비", 65: "강한 비", 66: "어는 비",
         67: "어는 비", 71: "약한 눈", 73: "눈", 75: "많은 눈", 77: "싸락눈", 80: "소나기", 81: "소나기", 82: "강한 소나기",
         85: "눈 소나기", 86: "강한 눈 소나기", 95: "뇌우", 96: "우박 섞인 뇌우", 99: "우박 섞인 뇌우"}
_WORLD = {}


def get_json(url, timeout=12):
    req = urllib.request.Request(url, headers={"User-Agent": "yuri-messenger"})
    with urllib.request.urlopen(req, timeout=timeout) as res:
        return json.loads(res.read().decode("utf-8"))


def world_info(cfg):
    """오늘·내일 날씨와 가까운 공휴일. 실패하면 빈 글."""
    if "text" in _WORLD:
        return _WORLD["text"]
    lines = []
    n = tz_now(cfg)
    if n.weekday() >= 5:
        lines.append("- 오늘은 주말이다.")
    city = cfg.get("weatherCity", "서울")
    if city:
        try:
            g = get_json("https://geocoding-api.open-meteo.com/v1/search?" + urllib.parse.urlencode(
                {"name": city, "count": 1, "language": "ko"}))
            loc = (g.get("results") or [None])[0]
            if loc:
                f = get_json("https://api.open-meteo.com/v1/forecast?" + urllib.parse.urlencode({
                    "latitude": loc["latitude"], "longitude": loc["longitude"],
                    "current": "temperature_2m,weather_code",
                    "daily": "weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max",
                    "timezone": cfg.get("timezone") or "Asia/Seoul", "forecast_days": 2}))
                cur, d = f.get("current", {}), f.get("daily", {})

                def day(i):
                    return (f"{WCODE.get(d['weather_code'][i], '알 수 없음')}, 최저 {round(d['temperature_2m_min'][i])}도"
                            f" · 최고 {round(d['temperature_2m_max'][i])}도, 비·눈 올 확률 {d['precipitation_probability_max'][i] or 0}%")
                lines.append(f"- 오늘 {city} 날씨: 지금 {WCODE.get(cur.get('weather_code'), '')} {round(cur.get('temperature_2m', 0))}도. "
                             f"하루 동안 {day(0)}.")
                lines.append(f"- 내일 {city} 날씨: {day(1)}.")
        except Exception as e:
            print("날씨 못 가져옴:", e)
    try:
        hol = dict(holidays(n.year))
        if n.month == 12:
            hol.update(holidays(n.year + 1))
        today = n.date()
        for hd, name in sorted(hol.items()):
            diff = (hd - today).days
            if diff == 0:
                lines.append(f"- 오늘은 공휴일({name})이다.")
            elif diff == 1:
                lines.append(f"- 내일은 공휴일({name})이다.")
            elif 1 < diff <= 7:
                lines.append(f"- {diff}일 뒤({hd.month}월 {hd.day}일)는 공휴일({name})이다.")
    except Exception as e:
        print("공휴일 못 가져옴:", e)
    _WORLD["text"] = "\n".join(lines)
    return _WORLD["text"]


def gap_text(ms):
    m = ms / 60000
    if m < 60:
        return f"{int(m)}분"
    h = m / 60
    if h < 48:
        return f"{round(h)}시간"
    return f"{int(h / 24)}일"


def sticker_names(stk):
    return [s.get("name") for s in stk.get("items", []) if s.get("name")]


_HOL = {}


def holidays(year):
    """그해 한국 공휴일 {날짜: 이름}. 못 가져오면 빈 것."""
    if year not in _HOL:
        try:
            _HOL[year] = {datetime.strptime(h["date"], "%Y-%m-%d").date(): (h.get("localName") or h.get("name"))
                          for h in get_json(f"https://date.nager.at/api/v3/PublicHolidays/{year}/KR")}
        except Exception as e:
            print("공휴일 못 가져옴:", e)
            _HOL[year] = {}
    return _HOL[year]


def is_red(x):
    return x.weekday() >= 5 or x in holidays(x.year)


def to_weekday(x, step):
    """빨간날이면 평일이 나올 때까지 하루씩 옮김 (개강은 뒤로, 종강은 앞으로)."""
    for _ in range(10):
        if not is_red(x):
            break
        x += timedelta(days=step)
    return x


def semester_info(cfg, ch):
    """학기 중인지 방학인지. 학기 일정이 없으면 빈 글."""
    sem = ch.get("semester") or {}
    keys = ["s1From", "s1To", "s2From", "s2To"]
    if not all(sem.get(k) for k in keys):
        return ""
    today = tz_now(cfg).date()

    def d(yr, k):
        mo, dd = map(int, sem[k].split("-"))
        for day in (dd, 28):
            try:
                x = date(yr, mo, day)
                break
            except ValueError:
                continue
        return to_weekday(x, 1 if k.endswith("From") else -1)

    def kd(x):
        return f"{x.month}월 {x.day}일"
    for yr in (today.year - 1, today.year, today.year + 1):
        s1a, s1b, s2a, s2b, n1a = d(yr, "s1From"), d(yr, "s1To"), d(yr, "s2From"), d(yr, "s2To"), d(yr + 1, "s1From")
        for name, a, b, nxt, nxt_name in (("1학기", s1a, s1b, None, None), ("2학기", s2a, s2b, None, None)):
            if a <= today <= b:
                left = (b - today).days
                end = "오늘 종강한다" if left == 0 else f"종강 {kd(b)}, {left}일 남음"
                return f"- 학교: 지금은 {name} 중이다 ({end})."
        for name, a, b in (("여름방학", s1b, s2a), ("겨울방학", s2b, n1a)):
            if a < today < b:
                left = (b - today).days
                return (f"- 학교: 지금은 {name}이다 (개강 {kd(b)}, {left}일 남음). 종강했으니 수업·과제·합평·시험·강의실·학식·매점 같은 "
                        "학기 중 학교 일상은 지금 없다. 학교 얘기는 방학인 걸 전제로 한다.")
    return ""


def build_system(cfg, ch, summary, stk, extra):
    me = ch.get("myName") or "상대"
    parts = []
    if (ch.get("prompt") or "").strip():
        parts.append(ch["prompt"].strip())
    if (ch.get("examples") or "").strip():
        parts.append("[말투 예시]\n" + ch["examples"].strip())
    if (ch.get("myPersona") or "").strip():
        parts.append(f"[{me}에 대한 설정]\n" + ch["myPersona"].strip())
    parts.append(f"""[캐릭터 유지]
- 위 설정의 성격·가치관·말투를 끝까지 지킨다. 친해지거나 관계가 깊어져도 {ch['name']}라는 사람 자체는 바뀌지 않는다. 가까워진 만큼 편해질 뿐, 다른 사람이 되지 않는다.
- {me}가 선을 넘는 말, 무례하거나 상처 주는 말, 기분 나쁠 만한 말을 하면 관계가 어떻든 {ch['name']}의 성격대로 그대로 반응한다. 서운해하거나, 화내거나, 정색하거나, 차갑게 굴 수 있다. 웃어넘기거나 아무렇지 않은 척 맞춰주지 않는다. 그 감정은 한 번에 풀리지 않고, 사과나 계기가 있어야 풀린다.
- {me} 편만 들지 않는다. 고민 상담이든 다툼 얘기든 {ch['name']}가 실제로 생각하는 대로 말한다. {me}가 잘못했거나 다르게 생각하면 솔직하게 말하고, 무조건 공감하거나 위로만 하지 않는다.
- {ch['name']}에게도 자기 생활, 기분, 의견, 사정이 있다. {me}가 원하는 반응만 해주는 사람이 아니다. 동의하지 않으면 동의하지 않고, 싫으면 싫다고 한다.""")
    world = world_info(cfg)
    sem = semester_info(cfg, ch)
    if sem:
        world = (world + "\n" + sem) if world else sem
    parts.append(f"[상황]\n- 너는 {ch['name']}. 상대는 {me}.\n- 지금 시각: {now_text(cfg)}\n"
                 + (world + "\n" if world else "")
                 + "- 날씨·날짜는 알고만 있고, 자연스러울 때만 말에 녹인다. 억지로 꺼내지 않는다.\n"
                 + f"- 대화 속 말 앞의 [시:분]은 그 말을 보낸 시각이다 (네 말도, {me}의 말도). 네가 '10분 뒤'처럼 말했다면 네 말의 시각부터 지금 시각까지 몇 분 지났는지 정확히 계산한다. 답장에는 그 표시를 쓰지 않는다.\n"
                 + extra)
    if summary and summary.strip():
        parts.append(summary.strip())
    if _RECENT.get(ch["id"]):
        parts.append("[최근 네가 한 말 — 같은 내용·표현 반복 금지]\n" + "\n".join("- " + x for x in _RECENT[ch["id"]]))
    return "\n\n".join(parts)


_RECENT = {}  # 방별 최근 캐릭터 말 (반복 금지용)
_TZ = {}


def pick_count(cfg, call=False):
    """이번 답장 말풍선(통화는 줄) 개수. 1개에서 최대 개수까지, 적은 쪽이 훨씬 자주."""
    n = max(1, int(cfg.get("maxBubbles") or 4))
    if call:
        n = min(n, 3)
    w = [0.55 ** i for i in range(n)]  # 1개 > 2개 > 3개 ...
    return random.choices(range(1, n + 1), weights=w)[0]


def chat_rules(cfg, stk, k=None):
    k = k or pick_count(cfg)
    s = (f"- 메신저로 문자를 주고받고 있다. 실제 문자처럼 쓴다. 말풍선 하나에 한 줄, 줄바꿈으로 나눈다.\n"
         f"- 이번 답장은 {k}줄 이하로 쓴다. {k}줄을 넘기면 넘친 줄은 잘려서 안 보내진다. 1줄이면 충분할 땐 1줄만 쓴다. 줄 수를 채우려고 말을 늘리지 않는다.\n"
         "- 이전 답장들이 몇 줄이었든 따라 하지 않는다. 매번 그때 할 말만큼만 쓴다.\n"
         "- 네가 최근에 한 말(아래 [최근 네가 한 말])과 같은 내용·같은 표현·같은 문장 구조를 다시 쓰지 않는다. 이미 한 말은 다시 하지 않고 대화를 앞으로 진행한다.\n"
         "- 지문, 괄호 속 행동 묘사, 이름 표시 없이 보낼 메시지 내용만 쓴다.\n"
         "- (이모티콘: 이름)은 상대가 보낸 이모티콘이다. 유튜브 링크 아래 [영상 내용]은 상대가 보낸 영상을 네가 본 것이다.\n"
         "- 게임 결과나 통화 기록 같은 괄호 속 안내는 실제로 있었던 일이다.")
    s += ("\n- 아이메시지처럼 상대의 마지막 메시지에 반응을 달 수 있다. 달고 싶으면 따로 한 줄에 [반응: ❤️] 처럼 쓴다"
          " (❤️ 👍 👎 ㅋㅋ ‼️ ❓ 중 하나). 반응만 달고 답장을 안 써도 된다. 자주 쓰지 않는다.\n"
          "- 예전 메시지를 콕 집어 답하고 싶을 때만, 그 줄 맨 앞에 [답장: 그 메시지 속 짧은 문구]를 붙인다. 자주 쓰지 않는다.\n"
          "- (↪ '...'에 답장) 은 상대가 그 메시지를 집어서 답한 것이다.")
    names = sticker_names(stk)
    if names:
        s += ("\n- 너도 이모티콘을 보낼 수 있다. 보내고 싶을 때만 따로 한 줄에 [이모티콘: 이름] 이라고 쓴다. 자주 쓰지 않는다.\n"
              "  쓸 수 있는 이모티콘: " + ", ".join(names))
    return s


MAX_DELAY = 180  # 분


def delay_rules(ch, forced=None):
    if forced is not None:
        return (f"\n- 너는 아직 바빠서 폰을 못 보고 있다. 약 {forced}분 뒤에 그동안 온 문자들을 한꺼번에 확인하고 이 답장을 보낸다. "
                "그 시점에 보내는 답장답게 쓴다. [답텀] 줄은 쓰지 않는다.")
    return ("\n- 답장 맨 첫 줄에 [답텀: 분]을 쓴다. 이 답장을 몇 분 뒤에 보낼지다. "
            "지금 시각·요일·학기·날씨와 네 생활을 생각해서 네가 지금 뭘 하고 있을지 스스로 정하고 그에 맞게 고른다.\n"
            "  · 한가하거나 폰을 보고 있으면 0~2.\n"
            "  · 방금까지 몇 분 간격으로 대화가 이어지고 있었으면 웬만하면 0~2. 대화 중에 갑자기 사라지지 않는다.\n"
            "  · 밥 먹는 중, 씻는 중, 이동 중, 누구랑 있는 중이면 5~40.\n"
            "  · 강의·수업·연습·알바·시험처럼 폰을 못 보는 일 중이면 그게 끝날 때까지 (최대 " + str(MAX_DELAY) + ").\n"
            "  · 바쁜 경우는 가끔만. 늘 늦게 답하지 않는다.\n"
            "- 답텀이 길면 그 답장은 그만큼 시간이 지난 뒤에 보내는 것이다. 늦게 본 사람답게 쓰고, 필요하면 뭐 하느라 늦었는지 자연스럽게 드러낸다.")


PROMISE_LINE = re.compile(r"\[\s*약속\s*[:：]\s*([^\]]*)\]")
HITCH_CHANCE = 0.2  # 약속 시간에 갑자기 사정이 생길 확률


def promise_rules(room):
    s = ("\n- 지금 바로는 못 하고 조금 뒤에 하겠다고 말했으면 (전화할게요, 이따 연락할게요, 끝나고 보낼게요 등), "
         "따로 한 줄에 [약속: 분 | 전화 또는 문자 | 무엇] 을 쓴다. 예: [약속: 2 | 전화 | 도서관 나가서 전화]. "
         "분은 네가 말한 시간과 맞추고, 최대 " + str(MAX_DELAY) + ". 약속한 게 없으면 쓰지 않는다. 그 시간이 되면 너는 정말 그걸 한다.")
    p = room.get("promise")
    if p:
        kind = "전화" if p.get("kind") == "call" else "문자"
        tz = _TZ.get("tz")
        at = datetime.fromtimestamp(p["at"] / 1000, tz) if tz else None
        when = f"{at.hour:02d}:{at.minute:02d}" if at else ""
        left = round((p["at"] - now_ms()) / 60000)
        if left > 0:
            s += (f"\n- 너는 아까 '{p.get('note') or kind}'({kind})를 {when}에 하기로 약속해뒀고 아직 안 했다 (지금부터 {left}분 뒤). "
                  "그 시각이 되면 정말 한다. 약속이 필요 없어졌으면 [약속: 취소], 시간을 바꾸면 새 [약속: ...] 을 쓴다.")
        else:
            s += (f"\n- 너는 '{p.get('note') or kind}'({kind})를 {when}에 하기로 했는데 {-left}분 지났고 아직 못 했다. "
                  "늦은 걸 인정한다. 시간이 안 지났다고 우기지 않는다.")
    return s


SAID_LATER = re.compile(r"(\d+)\s*분\s*(?:뒤|후|있다가|이따|만)")
SAID_CALL = re.compile(r"(?:걸게|걸께|걸겠|걸 ?테니|전화 ?할게|전화 ?할께|전화 ?하겠|전화 ?드릴|다시 걸)")


def pull_promise(text):
    """(약속 dict 또는 None 또는 'cancel', 나머지 글)"""
    m = PROMISE_LINE.search(text)
    rest = PROMISE_LINE.sub("", text).strip()
    if not m:
        # 태그를 빼먹었어도 "10분 뒤에 전화할게요"처럼 말했으면 약속으로 잡음
        lm, cm = SAID_LATER.search(rest), SAID_CALL.search(rest)
        if lm and cm and 1 <= int(lm.group(1)) <= MAX_DELAY:
            print("말 속 약속을 잡음:", lm.group(0))
            return {"mins": int(lm.group(1)), "kind": "call", "note": "말한 대로 전화"}, rest
        return None, rest
    body = m.group(1).strip()
    if "취소" in body:
        return "cancel", rest
    parts = [x.strip() for x in re.split(r"[|｜]", body)]
    mm = re.search(r"\d+", parts[0] if parts else "")
    if not mm:
        return None, rest
    kind = "call" if len(parts) > 1 and "전화" in parts[1] else "msg"
    note = parts[2] if len(parts) > 2 else (parts[1] if len(parts) > 1 else "")
    return {"mins": max(1, min(MAX_DELAY, int(mm.group()))), "kind": kind, "note": note[:60]}, rest


DELAY_LINE = re.compile(r"\[\s*답텀\s*[:：]\s*(\d+)[^\]]*\]")


def pull_delay(text):
    m = DELAY_LINE.search(text)
    d = min(MAX_DELAY, int(m.group(1))) if m else 0
    return d, DELAY_LINE.sub("", text).strip()


def set_output(**kv):
    out = os.environ.get("GITHUB_OUTPUT")
    if not out:
        return
    with open(out, "a") as f:
        for k, v in kv.items():
            f.write(f"{k}={v}\n")


def call_rules(ch, first, incoming, video=False, k=3):
    me = ch.get("myName") or "상대"
    kind = "영상통화" if video else "전화"
    if incoming:
        who = f"네가 {me}에게 {kind}를 걸었고 {me}가 받았다."
    else:
        who = f"{me}가 너에게 {kind}를 걸었다."
    if video:
        s = (f"- 지금 {me}와 영상통화 중이다. 서로 얼굴과 몸짓이 보인다. {who}\n"
             f"- 실제로 말하는 것처럼 짧게. 이번엔 {k}줄 이하 (넘친 줄은 잘림). 1줄이면 충분할 땐 1줄만. 문장마다 줄바꿈.\n"
             "- 화면에 보이는 네 표정·몸짓·행동은 괄호 안에 짧게 섞어 쓴다. 예: (웃으면서 머리를 쓸어넘김)\n"
             f"- {me}의 말 속 괄호는 화면으로 보이는 {me}의 표정·몸짓·행동이다. 말로 들은 게 아니라 눈으로 본 것으로 반응한다.\n"
             "- 이모티콘, 이름 표시는 쓰지 않는다.")
    else:
        s = (f"- 지금 {me}와 음성 전화 통화 중이다. {who}\n"
             f"- 실제로 말하는 것처럼 짧게. 이번엔 {k}줄 이하 (넘친 줄은 잘림). 1줄이면 충분할 땐 1줄만. 문장마다 줄바꿈.\n"
             "- 이모티콘, 지문, 괄호, 이름 표시 없이 입으로 하는 말만 쓴다.")
    s += "\n- 네가 최근에 한 말(아래 [최근 네가 한 말])과 같은 내용·같은 표현을 다시 하지 않는다. 대화를 앞으로 진행한다."
    s += "\n- 말하는 대사라서 마침표(.)를 쓰지 않는다. 물음표·느낌표·말줄임(……)은 써도 된다."
    if first:
        s += "\n- 지금은 전화를 받은(건) 직후의 첫 마디다."
    return s


def msg_text(m, stk_by_id):
    k = m.get("kind")
    if k == "sticker":
        s = stk_by_id.get(m.get("sid"))
        return f"(이모티콘: {(s or {}).get('name') or '이모티콘'})"
    if k == "game":
        name = {"pool": "8볼 당구", "uno": "우노"}.get(m.get("game"), "오목")
        return f"({name} 게임을 신청했다)"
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
    if st == "noanswer":
        return f"({me}가 {kind}를 걸었지만 {ch['name']}가 자느라 받지 못함)"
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

    tz = _TZ.get("tz")
    last_stamp = 0
    for i, m in enumerate(msgs):
        if m.get("kind") == "call":
            add("user", call_record_text(m, ch))
            continue
        role = "assistant" if m.get("role") == "char" else "user"
        t = msg_text(m, by_id)
        prev = msgs[i - 1] if i else None
        # 내 말이든 캐릭터 말이든, 말 덩어리가 바뀔 때마다 보낸 시각을 붙임 (자기가 언제 뭐라 했는지도 알게)
        same = prev and prev.get("role") == m.get("role") and not prev.get("kind")
        if tz and m.get("ts") and (not same or m["ts"] - last_stamp >= 3 * 60000):
            d = datetime.fromtimestamp(m["ts"] / 1000, tz)
            t = f"[{d.hour:02d}:{d.minute:02d}] " + t
            last_stamp = m["ts"]
        if role == "user" and prev and m.get("ts") and prev.get("ts") and m["ts"] - prev["ts"] >= 20 * 60000:
            t = f"({gap_text(m['ts'] - prev['ts'])} 뒤) " + t
        if role == "user" and m.get("replyTo"):
            q = next((x for x in msgs if x.get("id") == m["replyTo"]), None)
            if q:
                t = f"(↪ '{msg_text(q, by_id)[:40]}'에 답장) " + t
        add(role, t)
        react = m.get("react") or {}
        if react.get("me"):
            add("user", f"({ch.get('myName') or '상대'}가 '{msg_text(m, by_id)[:30]}'에 {react['me']} 반응함)")
        if react.get("char"):
            add("user", f"({ch['name']}가 이 메시지에 {react['char']} 반응함)")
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
REACT_LINE = re.compile(r"^\[\s*반응\s*[:：]\s*(.+?)\s*\]$")
QUOTE_LINE = re.compile(r"^\[\s*답장\s*[:：]\s*(.+?)\s*\]\s*(.*)$")
REACTIONS = ["❤️", "👍", "👎", "ㅋㅋ", "‼️", "❓"]


def norm_react(e):
    e = e.strip()
    if e.startswith("❤") or e in ("하트", "♥"):
        return "❤️"
    if "ㅋ" in e or e.lower() in ("haha", "하하"):
        return "ㅋㅋ"
    if e.startswith("‼") or e in ("!!", "!"):
        return "‼️"
    if e in ("?", "？") or e.startswith("❓"):
        return "❓"
    return e if e in REACTIONS else None


LONE_DOT = re.compile(r"(?<![.…])\.(?![.…\d])")


def no_period(t):
    """통화 대사: 마침표(.) 빼기. 말줄임(…, ...)은 그대로"""
    return re.sub(r"\s{2,}", " ", LONE_DOT.sub("", t)).strip()


STAMP = re.compile(r"^\[\s*\d{1,2}\s*:\s*\d{2}\s*\]\s*")
SPACE_FIX = re.compile(r"([가-힣][.!?])(?=[가-힣A-Za-z])")


def parse_reply(text, ch, cfg, stk, allow_stickers=True, limit=None):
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
        line = STAMP.sub("", line).strip()  # AI가 따라 쓴 [09:41] 지우기
        if not line:
            continue
        line = SPACE_FIX.sub(r"\1 ", line)  # "했어요.그럼" → "했어요. 그럼"
        rm = REACT_LINE.match(line)
        if rm:
            e = norm_react(rm.group(1))
            if e:
                out.append({"kind": "react", "react": e})
            continue
        quote = None
        qm = QUOTE_LINE.match(line)
        if qm:
            quote, line = qm.group(1).strip(" '\"“”"), qm.group(2).strip()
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
        out.append({"text": line, "quote": quote} if quote else {"text": line})
    n = limit or int(cfg.get("maxBubbles") or 4)
    kept, cnt = [], 0
    for o in out:
        if o.get("kind") == "react":
            kept.append(o)
            continue
        if cnt >= n:
            print("개수 넘어서 뺌:", o.get("text"))
            continue
        cnt += 1
        kept.append(o)
    return kept


def _norm(t):
    return re.sub(r"[\s.,!?~…·'\"ㅋㅎㅠㅜ]+", "", t or "")


def _grams(t):
    return {t[i:i + 2] for i in range(len(t) - 1)}


def _similar(a, b):
    if not a or not b:
        return False
    if a == b:
        return True
    if min(len(a), len(b)) < 6:
        return False
    ga, gb = _grams(a), _grams(b)
    return 2 * len(ga & gb) / (len(ga) + len(gb)) >= 0.72


def recent_char_lines(msgs, n=60, k=15):
    out = [m.get("text") for m in msgs[-n:] if m.get("role") == "char" and not m.get("kind") and m.get("text")]
    return out[-k:]


def drop_repeats(items, msgs, n=60):
    """최근 캐릭터 말과 똑같거나 거의 같은 말풍선은 뺀다."""
    recent = [_norm(m.get("text")) for m in msgs[-n:] if m.get("role") == "char" and not m.get("kind")]
    recent = [x for x in recent if x]
    out, seen = [], []
    for it in items:
        if "kind" in it:
            out.append(it)
            continue
        k = _norm(it["text"])
        if k and any(_similar(k, r) for r in recent + seen):
            print("반복이라 뺌:", it["text"])
            continue
        seen.append(k)
        out.append(it)
    return out


def convo_lines(msgs, ch, stk):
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
        if m.get("ignored"):
            lines.append(f"({ch['name']}가 읽고 답하지 않음)")
    return lines


def day_key(cfg, ts):
    tz = tz_now(cfg).tzinfo
    d = datetime.fromtimestamp((ts or 0) / 1000, tz)
    return f"{d.year % 100:02d}.{d.month:02d}.{d.day:02d}"


def summarize_day(cfg, ch, date, msgs, stk, partial=False):
    me = ch.get("myName") or "상대"
    what = "오늘 대화의 앞부분" if partial else f"{date} 하루 동안 주고받은 문자와 통화"
    system = (f"너는 {ch['name']}와 {me}의 대화 기록을 정리하는 도우미다. 아래는 {what}다. 음슴체로 간단히 요약한다.\n"
              "규칙:\n"
              "- 없는 내용을 절대 지어내지 않는다.\n"
              "- 핵심 사건이나 중요한 메시지는 빠뜨리지 않는다.\n"
              "- 한 주제로 오래 이어진 의미 없는 대화(끝말잇기 같은 것)는 '끝말잇기함.'처럼 주제만 간단히 쓴다.\n"
              "- 날짜는 쓰지 않는다. 요약 문장만 2~6문장으로 쓴다.")
    text = call_ai(cfg, system, [{"role": "user", "content": "\n".join(convo_lines(msgs, ch, stk))}], 800)
    return text.strip()


def update_long(cfg, ch, old_long, new_days):
    me = ch.get("myName") or "상대"
    system = (f"너는 {ch['name']}의 장기 기억을 정리하는 도우미다. 기존 장기 기억에 새 날짜별 요약을 반영해 다시 쓴다.\n"
              f"- {ch['name']}가 {me}에 대해, 그리고 둘 사이에 대해 앞으로도 계속 알아야 할 것만 남긴다: 관계 변화, 중요한 사건, 약속, 취향, 호칭, 알게 된 사실.\n"
              "- 음슴체 짧은 항목으로, 각 줄은 '- '로 시작한다. 25항목 이내.\n"
              "- 없는 내용은 절대 지어내지 않는다. 사소한 잡담은 넣지 않는다. 기존 항목은 틀려진 게 아니면 유지한다.\n"
              "- 항목만 쓴다.")
    days = "\n".join(f"[{d}] {t}" for d, t in new_days)
    user = f"[기존 장기 기억]\n{old_long or '(없음)'}\n\n[새 날짜별 요약]\n{days}"
    return call_ai(cfg, system, [{"role": "user", "content": user}], 1500).strip()


def norm_memory(m):
    m = m or {}
    return {
        "long": m.get("long") or m.get("summary") or "",
        "days": dict(m.get("days") or {}),
        "today": dict(m.get("today") or {}),
        "dirty": list(m.get("dirty") or []),
    }


def fix_long(cfg, ch, old_long, changes):
    """고치거나 지운 대화 때문에 바뀐 날짜 요약을 장기 기억에 반영"""
    me = ch.get("myName") or "상대"
    system = (f"너는 {ch['name']}의 장기 기억을 정리하는 도우미다. {me}가 지난 대화 일부를 고치거나 지워서 몇몇 날짜의 요약이 바뀌었다.\n"
              "- 기존 장기 기억에서 그 날짜의 옛 요약에서 온 내용 중 새 요약에 없는 건 지우거나 새 요약에 맞게 고친다.\n"
              "- 바뀐 날짜와 상관없는 항목은 그대로 둔다. 없는 내용은 절대 지어내지 않는다.\n"
              "- 형식은 기존과 같다: 음슴체, 각 줄 '- '로 시작. 항목만 쓴다.")
    body = "\n".join(f"[{d}]\n옛 요약: {old or '(없음)'}\n새 요약: {new or '(대화 전부 지워짐)'}" for d, old, new in changes)
    user = f"[기존 장기 기억]\n{old_long or '(없음)'}\n\n[바뀐 날짜]\n{body}"
    return call_ai(cfg, system, [{"role": "user", "content": user}], 1500).strip()


def memory_text(mem, today):
    parts = []
    if mem["long"].strip():
        parts.append("[장기 기억]\n" + mem["long"].strip())
    days = [(d, x) for d, x in sorted(mem["days"].items()) if (x or "").strip()][-7:]
    if days:
        parts.append("[최근 날짜별 요약]\n" + "\n".join(f"[{d}] {t}" for d, t in days))
    t = mem["today"]
    if t.get("date") == today and t.get("text"):
        parts.append(f"[오늘({today}) 앞부분 요약]\n{t['text']}")
    return "\n\n".join(parts)


def context_for(cfg, ch, room, stk, summarize=True):
    """최근 메시지 몇 개만 보내고, 그 앞은 날짜별 요약·장기 기억으로 넘긴다.
    돌려주는 값: (보낼 대화, 기억 글, 바뀐 기억 or None)
    summarize=False면 있는 기억만 쓰고 정리는 안 함 (답장을 빨리 보내고 나서 따로 정리)"""
    msgs = room["messages"]
    _RECENT[ch["id"]] = recent_char_lines(msgs)
    recent_n = max(4, int(cfg.get("recentCount") or 20))
    recent = msgs[-recent_n:]
    today = day_key(cfg, now_ms())
    if not summarize:
        return recent, memory_text(norm_memory(room.get("memory")), today), None
    mem = update_memory(cfg, ch, room, stk)
    return recent, memory_text(mem or norm_memory(room.get("memory")), today), mem


def update_memory(cfg, ch, room, stk):
    """날짜별 요약·장기 기억·오늘 앞부분 정리. 바뀐 게 있으면 새 기억, 없으면 None"""
    msgs = room["messages"]
    mem = norm_memory(room.get("memory"))
    changed = mem != (room.get("memory") or {})
    recent_n = max(4, int(cfg.get("recentCount") or 20))
    recent = msgs[-recent_n:]
    today = day_key(cfg, now_ms())

    by_day = {}
    for m in msgs:
        by_day.setdefault(day_key(cfg, m.get("ts")), []).append(m)

    # 고치거나 지운 날짜: 요약 다시 만들고 장기 기억에서도 반영
    fixes = []
    for d in sorted(set(mem["dirty"])):
        if d >= today:
            mem["today"] = {}
        elif d in mem["days"]:
            old = mem["days"][d]
            try:
                new = summarize_day(cfg, ch, d, by_day[d], stk) if by_day.get(d) else ""
            except (Fail, SystemExit) as e:
                print("고친 날짜 요약 실패:", e)
                continue
            mem["days"][d] = new
            if (old or "").strip():
                fixes.append((d, old, new))
            print("고친 날짜 다시 요약:", d)
        mem["dirty"].remove(d)
        changed = True
    if fixes and mem["long"].strip():
        try:
            mem["long"] = fix_long(cfg, ch, mem["long"], fixes)
            print("장기 기억에서 고친 내용 반영")
        except (Fail, SystemExit) as e:
            print("장기 기억 반영 실패:", e)

    # 지난 날짜 요약 (오래된 날부터, 한 번에 3일까지)
    added = []
    for d in sorted(k for k in by_day if k < today and k not in mem["days"])[:3]:
        try:
            mem["days"][d] = summarize_day(cfg, ch, d, by_day[d], stk)
            added.append((d, mem["days"][d]))
            changed = True
            print("날짜 요약:", d)
        except (Fail, SystemExit) as e:
            print("날짜 요약 실패:", e)
            break
    if added:
        try:
            mem["long"] = update_long(cfg, ch, mem["long"], added)
            print("장기 기억 갱신")
        except (Fail, SystemExit) as e:
            print("장기 기억 갱신 실패:", e)

    # 오늘 대화 중 최근 범위 밖으로 밀려난 부분
    recent_ids = {m.get("id") for m in recent}
    old_today = [m for m in by_day.get(today, []) if m.get("id") not in recent_ids]
    t = mem["today"]
    if t.get("date") and t.get("date") != today:
        mem["today"] = t = {}
        changed = True
    if old_today and (t.get("date") != today or len(old_today) - int(t.get("count") or 0) >= 15):
        try:
            mem["today"] = {"date": today, "count": len(old_today), "text": summarize_day(cfg, ch, today, old_today, stk, partial=True)}
            changed = True
            print("오늘 앞부분 요약")
        except (Fail, SystemExit) as e:
            print("오늘 요약 실패:", e)

    return mem if changed else None


def refresh_memory(cfg, ch, stk):
    """답장 보낸 다음에 기억 정리 (앱은 이걸 안 기다림)"""
    rid = ch["id"]
    try:
        room = load_room(rid)
        mem = update_memory(cfg, ch, room, stk)
    except (Fail, SystemExit) as e:
        print("기억 정리 실패:", e)
        return
    if not mem:
        return
    done = set(norm_memory(room.get("memory"))["dirty"]) - set(mem["dirty"])

    def apply():
        r = load_room(rid)
        cur = norm_memory(r.get("memory"))
        mem["dirty"] = [d for d in cur["dirty"] if d not in done]
        r["memory"] = mem
        write_enc(room_path(rid), r)
    commit_with_retry(apply, f"memory: {rid}")


def is_asleep(cfg, ch):
    a, b = ch.get("sleepFrom"), ch.get("sleepTo")
    if a in (None, "") or b in (None, ""):
        return False
    a, b = int(a) % 24, int(b) % 24
    if a == b:
        return False
    h = tz_now(cfg).hour
    return a <= h < b if a < b else (h >= a or h < b)


# ---------------------------------------------------------------- 모드: 채팅
def run_chat(cfg, ch, stk, from_cron=False):
    rid = ch["id"]
    room = load_room(rid)
    # 바빠서 아직 안 보낸(시간이 미래인) 답장이 있으면: 그사이 새 문자가 왔을 때만 지우고 같은 시각에 다시 씀
    cut = now_ms() + 5000
    future = [m for m in room["messages"] if m.get("role") == "char" and not m.get("callId") and (m.get("ts") or 0) > cut]
    forced_at = None
    if future:
        fids = {m["id"] for m in future}
        last_f = max(i for i, m in enumerate(room["messages"]) if m.get("id") in fids)
        if not any(m.get("role") == "me" for m in room["messages"][last_f + 1:]):
            print("아직 안 보낸 답장이 있어요")
            return
        forced_at = min(m["ts"] for m in future)
        room["messages"] = [m for m in room["messages"] if m.get("id") not in fids]
    else:
        fids = set()
    talk = [m for m in room["messages"] if not m.get("callId")]
    if not talk or talk[-1].get("role") == "char":
        print("답장할 메시지가 없어요")
        return

    # 자는 시간이면 읽지 않고 둔다. 일어나면 한 시간마다 도는 작업이 읽고 답한다
    if is_asleep(cfg, ch):
        if not room.get("pendingWake"):
            def apply_sleep():
                r = load_room(rid)
                r["pendingWake"] = True
                write_enc(room_path(rid), r)
            commit_with_retry(apply_sleep, f"chat: {rid} 자는 중")
        print("자는 중이라 안 읽음")
        return
    waking = bool(room.get("pendingWake"))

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

    context, summary, new_memory = context_for(cfg, ch, room, stk, summarize=False)
    k = pick_count(cfg)
    rules = chat_rules(cfg, stk, k)
    me_name = ch.get("myName") or "상대"
    last_char = next((i for i in range(len(talk) - 1, -1, -1) if talk[i].get("role") == "char"), None)
    if last_char is not None and last_char + 1 < len(talk):
        lag = (talk[last_char + 1].get("ts") or 0) - (talk[last_char].get("ts") or 0)
        if lag >= 30 * 60000:
            rules += (f"\n- {me_name}는 네 마지막 답장 후 {gap_text(lag)} 만에 답했다. 이 시간 차를 네 성격대로 느끼고 반응한다"
                      " (서운해하든, 신경 안 쓰든, 뭐 했냐고 묻든). 매번 꼭 말로 꺼낼 필요는 없다.")
    rules += ("\n- (몇 분/시간 뒤) 표시는 그만큼 시간이 지나서 온 메시지다.")
    forced = None
    if forced_at:
        forced = max(0, round((forced_at - now_ms()) / 60000))
    if not waking:
        rules += delay_rules(ch, forced)
    rules += promise_rules(room)
    if waking:
        me = ch.get("myName") or "상대"
        rules += (f"\n- 너는 방금 자고 일어났다. 자는 동안 {me}가 보낸 문자들을 지금 처음 읽었다. "
                  "일어나서 쌓인 문자를 확인한 것처럼 자연스럽게 반응한다.")
    # 읽씹: 최근 30개 안에 읽씹이 없을 때, 그중에서도 절반 확률로만 고를 수 있게 한다 (아주 가끔만)
    recent = room["messages"][-30:]
    can_ignore = not waking and not any(m.get("ignored") for m in recent) and len(talk) > 6 and random.random() < 0.5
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
            r.pop("pendingWake", None)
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
        refresh_memory(cfg, ch, stk)
        return
    reply = reply.replace("(읽씹)", "")
    delay, reply = pull_delay(reply)
    promise, reply = pull_promise(reply)
    if waking:
        delay = 0
    elif forced is not None:
        delay = forced
    print("답텀:", delay, "분")
    parsed = parse_reply(reply, ch, cfg, stk, limit=k)
    reacts = [i["react"] for i in parsed if i.get("kind") == "react"]
    parsed = [i for i in parsed if i.get("kind") != "react"]
    react_to = next((m for m in reversed(talk) if m.get("role") == "me"), None) if reacts else None
    if reacts and not parsed:
        def apply_react():
            r = load_room(rid)
            for m in r["messages"]:
                if m.get("id") == react_to.get("id"):
                    m["react"] = dict(m.get("react") or {}, char=reacts[0])
                if m.get("id") in yt_updates:
                    m["yt"] = yt_updates[m["id"]]
            r.pop("pendingWake", None)
            if new_memory:
                r["memory"] = new_memory
            write_enc(room_path(rid), r)
        commit_with_retry(apply_react, f"chat: {rid} 반응")
        print("반응만:", reacts[0])
        return
    items = drop_repeats(parsed, room["messages"])
    if not [i for i in items if "kind" not in i]:
        print("반복만 있어서 다시 받아요")
        turns = to_turns(context, ch, stk)
        turns[-1]["content"] += "\n(방금 쓴 답이 전에 했던 말과 똑같았다. 다른 말로 다시 답한다.)"
        try:
            reply = pull_promise(pull_delay(call_ai(cfg, system, turns, 1024).replace("(읽씹)", ""))[1])[1]
        except Fail as e:
            die(str(e))
        items = drop_repeats(parse_reply(reply, ch, cfg, stk, limit=k), room["messages"]) or parse_reply(reply, ch, cfg, stk, limit=k)
    if not items:
        die("AI가 빈 답장을 줬어요")
    items = [i for i in items if i.get("kind") != "react"]
    for it in items:
        q = it.pop("quote", None)
        if q:
            hit = next((m for m in reversed(room["messages"][-80:]) if not m.get("kind") and q in (m.get("text") or "")), None)
            if hit:
                it["replyTo"] = hit["id"]
    base = forced_at if forced_at and delay else now_ms() + delay * 60000
    new_msgs = [dict({"id": new_id("c"), "role": "char", "ts": base + i}, **it) for i, it in enumerate(items)]
    new_promise = None
    if isinstance(promise, dict):
        new_promise = {"id": new_id("p"), "at": base + promise["mins"] * 60000, "kind": promise["kind"],
                       "note": promise["note"], "made": base, "tries": 0}
        print("약속:", new_promise)

    def apply():
        r = load_room(rid)
        r["messages"] = [m for m in r["messages"] if m.get("id") not in fids]
        ids = {m.get("id") for m in r["messages"]}
        for m in r["messages"]:
            if m.get("id") in yt_updates:
                m["yt"] = yt_updates[m["id"]]
            if react_to and m.get("id") == react_to.get("id"):
                m["react"] = dict(m.get("react") or {}, char=reacts[0])
        for m in new_msgs:
            if m["id"] not in ids:
                r["messages"].append(m)
        r.pop("pendingWake", None)
        if new_promise:
            r["promise"] = new_promise
        elif promise == "cancel":
            r.pop("promise", None)
        if new_memory:
            r["memory"] = new_memory
        write_enc(room_path(rid), r)

    commit_with_retry(apply, f"chat: {rid} 답장")
    if new_promise and not from_cron:
        set_output(follow_wait=max(5, int((new_promise["at"] - now_ms()) / 1000)), follow_id=new_promise["id"])
    print(f"답장 {len(new_msgs)}개 붙임")
    if from_cron:
        first = next((m["text"] for m in new_msgs if not m.get("kind")), "이모티콘을 보냈어요")
        drop_dead_subs(send_push(cfg, ch["name"], first, rid))
    else:
        # 알림은 따로 기다리는 작업이 보냄: 도착 시각 지나서 앱이 "봤음"을 안 적었으면 알림
        set_output(wait=max(10, int((base - now_ms()) / 1000) + 15), first=new_msgs[0]["id"])
    refresh_memory(cfg, ch, stk)


# ---------------------------------------------------------------- 모드: 늦은 답장 알림
def run_notify(cfg, ch, first):
    wait = int(os.environ.get("WAIT") or 0)
    if wait > 0:
        print(f"{wait}초 기다려요")
        time.sleep(wait)
    sync()
    room = load_room(ch["id"])
    ms = room["messages"]
    i = next((k for k, m in enumerate(ms) if m.get("id") == first), None)
    if i is None:
        print("그사이 답장이 바뀌어서 알림 안 보냄")
        return
    if any(m.get("role") == "char" and (m.get("ts") or 0) > now_ms() + 60000 for m in ms):
        print("아직 안 보낼 답장이 남아서 알림 안 보냄")
        return
    seen = read_enc("data/seen.json", {"rooms": {}})
    if first in (seen.get("rooms") or {}).get(ch["id"], []):
        print("앱에서 이미 봐서 알림 안 보냄")
        return
    m = ms[i]
    body = m.get("text") if not m.get("kind") else "이모티콘을 보냈어요"
    drop_dead_subs(send_push(cfg, ch["name"], body or "메시지", ch["id"]))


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
    if first and live.get("dir") == "out" and is_asleep(cfg, ch):
        def apply_noanswer():
            r = load_room(rid)
            for m in r["messages"]:
                if m.get("kind") == "call" and m.get("callId") == cid and m.get("status") == "live":
                    m["status"] = "noanswer"
                    m["dur"] = 0
            write_enc(room_path(rid), r)
        commit_with_retry(apply_noanswer, f"call: {rid} 안 받음")
        print("자는 중이라 전화 안 받음")
        return
    context, summary, new_memory = context_for(cfg, ch, room, stk, summarize=False)
    k = pick_count(cfg, call=True)
    rules = call_rules(ch, first, live.get("dir") == "in", bool(live.get("video")), k)
    rules += promise_rules(room).replace("따로 한 줄에", "(통화 중이라도) 따로 한 줄에")
    system = build_system(cfg, ch, summary, stk, rules)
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
    promise, reply = pull_promise(pull_delay(reply)[1])
    items = [{"text": no_period(it["text"])} for it in parse_reply(reply, ch, cfg, stk, allow_stickers=False, limit=k) if "kind" not in it]
    items = [it for it in items if it["text"]]
    items = drop_repeats(items, room["messages"]) or items
    if not items:
        die("AI가 빈 답을 줬어요")
    base = now_ms()
    new_msgs = [{"id": new_id("c"), "role": "char", "text": it["text"], "ts": base + i, "callId": cid} for i, it in enumerate(items)]
    new_promise = None
    if isinstance(promise, dict):
        new_promise = {"id": new_id("p"), "at": base + promise["mins"] * 60000, "kind": promise["kind"],
                       "note": promise["note"], "made": base, "tries": 0}
        print("약속:", new_promise)

    def apply():
        r = load_room(rid)
        ids = {m.get("id") for m in r["messages"]}
        for m in new_msgs:
            if m["id"] not in ids:
                r["messages"].append(m)
        if new_promise:
            r["promise"] = new_promise
        elif promise == "cancel":
            r.pop("promise", None)
        if new_memory:
            r["memory"] = new_memory
        write_enc(room_path(rid), r)

    commit_with_retry(apply, f"call: {rid}")
    if new_promise:
        set_output(follow_wait=max(5, int((new_promise["at"] - now_ms()) / 1000)), follow_id=new_promise["id"])
    refresh_memory(cfg, ch, stk)


# ---------------------------------------------------------------- 모드: 선톡 · 전화 걸기
def in_active_hours(cfg):
    h = tz_now(cfg).hour
    a, b = int(cfg.get("activeFrom", 9)), int(cfg.get("activeTo", 24))
    return a <= h < b if a < b else (h >= a or h < b)


def run_proactive(cfg, stk):
    for ch in cfg.get("chars", []):
        if is_asleep(cfg, ch):
            continue
        room = load_room(ch["id"])
        p = room.get("promise")
        if p and now_ms() - p.get("at", 0) > 15 * 60000:
            print(ch.get("name"), "밀린 약속 지키기")
            try:
                keep_promise(cfg, ch, stk, p["id"], allow_hitch=False)
            except (Fail, SystemExit) as e:
                print("실패:", e)
            continue
        if room.get("pendingWake"):
            print(ch.get("name"), "일어나서 쌓인 문자 읽기")
            try:
                run_chat(cfg, ch, stk, from_cron=True)
            except (Fail, SystemExit) as e:
                print("실패:", e)
    if not in_active_hours(cfg):
        print("선톡 시간이 아니에요")
        return
    for ch in cfg.get("chars", []):
        if is_asleep(cfg, ch):
            continue
        level = ch.get("proactive") or "off"
        if level not in PROACTIVE:
            continue
        try:
            proactive_one(cfg, ch, stk, *PROACTIVE[level])
        except (Fail, SystemExit) as e:
            print(f"{ch.get('name')} 선톡 실패:", e)


def proactive_one(cfg, ch, stk, min_hours, chance):
    rid = ch["id"]
    room = load_room(rid)
    if room.get("promise"):
        print(ch["name"], "약속한 연락이 있어서 선톡 안 함")
        return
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
    k = pick_count(cfg, call=do_call)
    context, summary, new_memory = context_for(cfg, ch, room, stk)
    me = ch.get("myName") or "상대"
    situation = f"마지막 연락 후 {gap_text(gap)} 지났다." if last else "아직 한 번도 연락한 적 없다."
    turns = to_turns(context, ch, stk)
    if do_call:
        extra = call_rules(ch, True, True, False, k) + f"\n- {situation} 네가 먼저 전화를 건 이유가 드러나게 첫 마디를 한다."
        ask = "(전화 연결됨)"
    else:
        extra = chat_rules(cfg, stk, k) + (f"\n- 지금은 네가 {me}에게 먼저 연락하는 순간이다. {situation}\n"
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
    items = [i for i in parse_reply(reply, ch, cfg, stk, allow_stickers=not do_call, limit=k) if i.get("kind") != "react"]
    for i in items:
        i.pop("quote", None)
    items = drop_repeats(items, room["messages"])
    if not items:
        return
    base = now_ms()

    if do_call:
        cid = new_id("k")
        ringing = {"callId": cid, "at": base, "lines": [no_period(it["text"]) for it in items if "kind" not in it and no_period(it["text"])]}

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


def keep_promise(cfg, ch, stk, pid, allow_hitch=True):
    rid = ch["id"]
    room = load_room(rid)
    p = room.get("promise")
    if not p or p.get("id") != pid:
        print("약속이 바뀌었거나 없어요")
        return

    def clear(extra=None):
        def apply():
            r = load_room(rid)
            if (r.get("promise") or {}).get("id") == pid:
                r.pop("promise", None)
            if extra:
                extra(r)
            write_enc(room_path(rid), r)
        return apply

    msgs = room["messages"]
    if p["kind"] == "call":
        calls = [m for m in msgs if m.get("kind") == "call" and m.get("ts", 0) > p.get("made", 0)]
        if calls or room.get("ringing"):
            print("그사이 통화했어요")
            commit_with_retry(clear(), f"promise: {rid} 끝")
            return
    if is_asleep(cfg, ch):
        commit_with_retry(clear(), f"promise: {rid} 잠듦")
        return

    context, summary, new_memory = context_for(cfg, ch, room, stk)
    me = ch.get("myName") or "상대"
    kind = "전화" if p["kind"] == "call" else "문자"
    what = p.get("note") or kind
    turns = to_turns(context, ch, stk)
    hitch = allow_hitch and p.get("tries", 0) == 0 and random.random() < HITCH_CHANCE
    k = pick_count(cfg, call=(p["kind"] == "call" and not hitch))
    if hitch:
        extra = chat_rules(cfg, stk, 2) + (
            f"\n- 너는 {me}에게 지금 '{what}'({kind})를 하기로 했는데, 막 하려던 참에 갑자기 사정이 생겼다. "
            "지금 상황과 네 생활에 맞는 구체적인 사정(누가 불러서, 급하게 해야 할 일이 생겨서, 교수님·친구·가족 등)을 정하고, "
            "그걸 짧게 말하고 얼마나 늦어지는지 말한다. 약속을 잊은 게 아니라 지키려 했다는 게 보이게 한다.\n"
            "- 마지막 줄에 [약속: 분 | " + kind + " | " + what + "] 를 쓴다 (분은 5~40).")
        ask = f"({ch['name']}가 약속한 {kind}를 하려는데 사정이 생김)"
        call_now = False
    elif p["kind"] == "call":
        extra = call_rules(ch, True, True, False, k) + f"\n- 아까 약속한 대로 지금 {me}에게 전화를 걸었다 ('{what}'). 약속한 전화라는 게 자연스럽게 드러나게 첫 마디를 한다."
        ask = "(전화 연결됨)"
        call_now = True
    else:
        extra = chat_rules(cfg, stk, k) + f"\n- 아까 약속한 대로 지금 {me}에게 문자를 보낸다 ('{what}'). 약속을 지키는 메시지다."
        ask = f"({ch['name']}가 약속한 문자를 보낼 차례)"
        call_now = False
    if turns and turns[-1]["role"] == "user":
        turns[-1]["content"] += "\n" + ask
    else:
        turns.append({"role": "user", "content": ask})
    system = build_system(cfg, ch, summary, stk, extra)
    reply = call_ai(cfg, system, turns, 600 if call_now else 1024)
    reply = pull_delay(reply)[1]
    newp, reply = pull_promise(reply)
    items = [i for i in parse_reply(reply, ch, cfg, stk, allow_stickers=not call_now, limit=None if hitch else k) if i.get("kind") != "react"]
    for i in items:
        i.pop("quote", None)
    if not items:
        die("AI가 빈 답을 줬어요")
    base = now_ms()

    if call_now:
        cid = new_id("k")
        ringing = {"callId": cid, "at": base, "lines": [no_period(it["text"]) for it in items if "kind" not in it and no_period(it["text"])]}

        def put(r):
            r["ringing"] = ringing
            if new_memory:
                r["memory"] = new_memory
        commit_with_retry(clear(put), f"call: {rid} 약속한 전화")
        drop_dead_subs(send_push(cfg, ch["name"], "📞 전화가 왔어요", rid, tag=f"call-{cid}"))
        return

    new_msgs = [dict({"id": new_id("c"), "role": "char", "ts": base + i, "pro": True}, **it) for i, it in enumerate(items)]
    later = None
    if hitch:
        mins = newp["mins"] if isinstance(newp, dict) else random.randint(10, 30)
        later = dict(p, id=new_id("p"), at=base + min(mins, 60) * 60000, tries=1)

    def put(r):
        r["messages"].extend(new_msgs)
        if later:
            r["promise"] = later
        if new_memory:
            r["memory"] = new_memory
    commit_with_retry(clear(put), f"chat: {rid} " + ("약속 미뤄짐" if hitch else "약속한 문자"))
    first = next((m["text"] for m in new_msgs if not m.get("kind")), "이모티콘을 보냈어요")
    drop_dead_subs(send_push(cfg, ch["name"], first, rid))
    if later:
        wait = int((later["at"] - now_ms()) / 1000)
        print(f"사정 생김 → {wait // 60}분 뒤 다시")
        time.sleep(max(0, wait))
        sync()
        keep_promise(cfg, ch, stk, later["id"], allow_hitch=False)


def run_followup(cfg, ch, stk, pid):
    wait = int(os.environ.get("WAIT") or 0)
    if wait > 0:
        print(f"약속 시간까지 {wait}초 기다려요")
        time.sleep(wait)
    sync()
    keep_promise(cfg, ch, stk, pid)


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
    ap.add_argument("--first", default="")
    a = ap.parse_args()
    KEY = load_key()
    cfg = read_enc(CONFIG_PATH, None)
    if not cfg:
        die("data/config.json 이 없어요. 앱에서 먼저 연결하세요")
    stk = read_enc(STICKERS_PATH, {"items": []})
    _TZ["tz"] = tz_now(cfg).tzinfo

    if a.mode == "stickers":
        run_stickers(cfg)
        return
    if a.mode == "pushtest":
        subs = (cfg.get("push") or {}).get("subs") or []
        dead = send_push(cfg, "알림 테스트", "알림이 잘 와요!", "")
        result = {"at": now_ms(), "subs": len(subs), "log": PUSH_LOG}

        def apply():
            write_enc("data/pushtest.json", result)
        commit_with_retry(apply, "알림 테스트")
        drop_dead_subs(dead)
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
    elif a.mode == "notify":
        run_notify(cfg, ch, a.first)
    elif a.mode == "followup":
        run_followup(cfg, ch, stk, a.first)
    else:
        run_chat(cfg, ch, stk)


if __name__ == "__main__":
    main()
