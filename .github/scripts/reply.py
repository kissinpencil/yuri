#!/usr/bin/env python3
"""AI 캐릭터 답장 만들기.

data/config.json, data/chat.json, data/memory.json 을 열쇠(VAULT_KEY)로 풀어서 읽고,
AI API(AI_API_KEY)로 답장을 받아 chat.json 에 붙인 뒤 커밋·푸시한다.
"""
import base64
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

try:
    from zoneinfo import ZoneInfo
except ImportError:  # pragma: no cover
    ZoneInfo = None

DATA = "data"
CONFIG_PATH = os.path.join(DATA, "config.json")
CHAT_PATH = os.path.join(DATA, "chat.json")
MEMORY_PATH = os.path.join(DATA, "memory.json")

DEFAULT_MODELS = {"claude": "claude-sonnet-5-5", "openai": "gpt-5-mini"}
DEFAULT_CONFIG = {
    "charName": "표유리",
    "myName": "강소이",
    "prompt": "",
    "examples": "",
    "timezone": "Asia/Seoul",
    "maxBubbles": 4,
    "provider": "claude",
    "model": "",
    "memory": {"recentCount": 40, "chunk": 30},
}


def die(msg):
    print("오류:", msg, file=sys.stderr)
    sys.exit(1)


# ---------------------------------------------------------------- 암호화
def b64d(s):
    return base64.b64decode(s)


def b64e(b):
    return base64.b64encode(b).decode("ascii")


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


def read_enc(path, key, default):
    if not os.path.exists(path):
        return default
    with open(path, "r", encoding="utf-8") as f:
        text = f.read().strip()
    if not text:
        return default
    wrap = json.loads(text)
    if isinstance(wrap, dict) and "iv" in wrap and "data" in wrap:
        try:
            pt = AESGCM(key).decrypt(b64d(wrap["iv"]), b64d(wrap["data"]), None)
        except Exception:
            die(f"{path} 를 풀 수 없어요. VAULT_KEY가 앱의 열쇠와 같은지 확인하세요")
        return json.loads(pt.decode("utf-8"))
    return wrap  # 암호화 안 된 파일


def write_enc(path, obj, key):
    iv = os.urandom(12)
    pt = json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    ct = AESGCM(key).encrypt(iv, pt, None)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write(json.dumps({"v": 1, "alg": "AES-256-GCM", "iv": b64e(iv), "data": b64e(ct)}))


# ---------------------------------------------------------------- git
def git(*args, check=True):
    r = subprocess.run(["git", *args], capture_output=True, text=True)
    if check and r.returncode != 0:
        die(f"git {' '.join(args)} 실패: {r.stderr.strip()}")
    return r


def sync(branch):
    git("fetch", "--depth=1", "origin", branch)
    git("reset", "--hard", "FETCH_HEAD")


def commit_with_retry(branch, apply_fn, message, tries=6):
    """받아오기 → 다시 적용 → 올리기. 부딪히면 재시도."""
    git("config", "user.name", "github-actions[bot]")
    git("config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com")
    for i in range(tries):
        sync(branch)
        apply_fn()
        git("add", "-A", DATA)
        if git("diff", "--cached", "--quiet", check=False).returncode == 0:
            print("바뀐 것 없음")
            return
        git("commit", "-q", "-m", message)
        r = git("push", "origin", f"HEAD:{branch}", check=False)
        if r.returncode == 0:
            print("올리기 완료")
            return
        print(f"올리기 부딪힘, 다시 시도 ({i + 1}/{tries})")
        time.sleep(1 + i * 1.5)
    die("여러 번 시도했지만 올리지 못했어요")


# ---------------------------------------------------------------- AI 호출
def http_post(url, body, headers, tries=3):
    data = json.dumps(body).encode("utf-8")
    for i in range(tries):
        req = urllib.request.Request(url, data=data, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=120) as res:
                return json.loads(res.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            detail = e.read().decode("utf-8", "replace")
            if e.code in (429, 500, 502, 503, 529) and i < tries - 1:
                print(f"AI API {e.code}, 잠깐 기다렸다 다시 ({detail[:200]})")
                time.sleep(3 * (i + 1))
                continue
            if e.code == 401:
                die("AI_API_KEY가 틀렸어요 (401)")
            die(f"AI API 오류 {e.code}: {detail[:800]}")
        except urllib.error.URLError as e:
            if i < tries - 1:
                time.sleep(3)
                continue
            die(f"AI API 연결 실패: {e}")


def call_ai(config, system, turns, max_tokens):
    api_key = os.environ.get("AI_API_KEY", "").strip()
    if not api_key:
        die("AI_API_KEY Secret이 없어요")
    provider = config.get("provider") or "claude"
    model = (config.get("model") or "").strip() or DEFAULT_MODELS.get(provider, DEFAULT_MODELS["claude"])

    if provider == "openai":
        body = {
            "model": model,
            "messages": [{"role": "system", "content": system}] + turns,
            "max_completion_tokens": max_tokens * 4,  # 추론 모델은 생각에도 토큰을 씀
        }
        data = http_post(
            "https://api.openai.com/v1/chat/completions",
            body,
            {"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
        )
        return (data["choices"][0]["message"].get("content") or "").strip()

    body = {"model": model, "max_tokens": max_tokens, "system": system, "messages": turns}
    data = http_post(
        "https://api.anthropic.com/v1/messages",
        body,
        {"x-api-key": api_key, "anthropic-version": "2023-06-01", "content-type": "application/json"},
    )
    return "".join(b.get("text", "") for b in data.get("content", []) if b.get("type") == "text").strip()


# ---------------------------------------------------------------- 프롬프트
def now_text(tz_name):
    tz = timezone.utc
    if ZoneInfo:
        try:
            tz = ZoneInfo(tz_name)
        except Exception:
            pass
    n = datetime.now(tz)
    ampm = "오전" if n.hour < 12 else "오후"
    h = n.hour % 12 or 12
    wd = "월화수목금토일"[n.weekday()]
    return f"{n.year}년 {n.month}월 {n.day}일 ({wd}) {ampm} {h}:{n.minute:02d}"


def build_system(config, summary):
    char = config["charName"]
    me = config["myName"]
    n = int(config.get("maxBubbles") or 4)
    parts = []
    if config.get("prompt", "").strip():
        parts.append(config["prompt"].strip())
    if config.get("examples", "").strip():
        parts.append("[말투 예시]\n" + config["examples"].strip())
    parts.append(
        "[상황]\n"
        f"- 너는 {char}. 지금 {me}와 메신저로 문자를 주고받고 있다.\n"
        f"- 지금 시각: {now_text(config.get('timezone') or 'Asia/Seoul')}\n"
        f"- 실제 문자처럼 쓴다. 말풍선 하나에 한 줄, 줄바꿈으로 나눠서 최대 {n}줄.\n"
        "- 지문, 괄호 속 행동 묘사, 이름 표시 없이 보낼 메시지 내용만 쓴다."
    )
    if summary and summary.strip():
        parts.append("[지금까지의 기억]\n" + summary.strip())
    return "\n\n".join(parts)


def to_turns(context):
    turns = []
    for m in context:
        role = "user" if m.get("role") == "me" else "assistant"
        text = (m.get("text") or "").strip()
        if not text:
            continue
        if turns and turns[-1]["role"] == role:
            turns[-1]["content"] += "\n" + text
        else:
            turns.append({"role": role, "content": text})
    if turns and turns[0]["role"] == "assistant":
        turns.insert(0, {"role": "user", "content": "(이전 대화에 이어서)"})
    return turns


def summarize(config, old_summary, msgs):
    char = config["charName"]
    me = config["myName"]
    lines = []
    for m in msgs:
        who = me if m.get("role") == "me" else char
        lines.append(f"{who}: {m.get('text', '')}")
    system = (
        f"너는 {char}의 기억을 정리하는 도우미다. {char}와 {me}가 주고받은 문자를 읽고 "
        f"{char}가 앞으로 대화할 때 알아야 할 것(관계, 사건, 약속, 취향, 감정의 흐름, 호칭)을 "
        "간결한 한국어 요약으로 쓴다. 기존 요약이 있으면 새 내용과 합쳐 하나로 다시 쓴다. "
        "1500자를 넘기지 않는다. 요약만 쓴다."
    )
    user = f"[기존 요약]\n{old_summary or '(없음)'}\n\n[새 대화]\n" + "\n".join(lines)
    return call_ai(config, system, [{"role": "user", "content": user}], 2000)


def split_bubbles(text, char_name, max_n):
    names = {char_name}
    if len(char_name) == 3:
        names.add(char_name[1:])  # 표유리 → 유리
    out = []
    for line in text.replace("\r", "").split("\n"):
        line = line.strip()
        for n in names:
            for p in (f"{n}:", f"{n} :"):
                if line.startswith(p):
                    line = line[len(p):].strip()
        if line:
            out.append(line)
    if max_n > 0 and len(out) > max_n:
        out = out[: max_n - 1] + ["\n".join(out[max_n - 1:])]
    return out


# ---------------------------------------------------------------- 메인
def main():
    key = load_key()
    branch = os.environ.get("GITHUB_REF_NAME") or "main"

    config = dict(DEFAULT_CONFIG)
    config.update(read_enc(CONFIG_PATH, key, {}) or {})
    mem_cfg = dict(DEFAULT_CONFIG["memory"])
    mem_cfg.update(config.get("memory") or {})

    chat = read_enc(CHAT_PATH, key, {"version": 1, "messages": []})
    msgs = chat.get("messages") or []
    if not msgs or msgs[-1].get("role") != "me":
        print("답장할 메시지가 없어요")
        return

    memory = read_enc(MEMORY_PATH, key, {"summary": "", "untilId": None})
    start = 0
    if memory.get("untilId"):
        for i, m in enumerate(msgs):
            if m.get("id") == memory["untilId"]:
                start = i + 1
                break

    # 기억: 요약 뒤로 쌓인 게 (최근 + 묶음) 보다 많으면 오래된 쪽을 요약에 합친다
    recent_n = int(mem_cfg.get("recentCount") or 40)
    chunk = int(mem_cfg.get("chunk") or 30)
    new_memory = None
    if len(msgs) - start > recent_n + chunk:
        cut = len(msgs) - recent_n
        old = msgs[start:cut]
        try:
            summary = summarize(config, memory.get("summary", ""), old)
            if summary:
                new_memory = {
                    "summary": summary,
                    "untilId": old[-1].get("id"),
                    "updatedAt": int(time.time() * 1000),
                }
                memory = new_memory
                start = cut
                print(f"기억 요약 갱신 ({len(old)}개 합침)")
        except SystemExit:
            print("요약은 실패했지만 답장은 계속 만들어요")

    context = msgs[start:]
    system = build_system(config, memory.get("summary", ""))
    reply = call_ai(config, system, to_turns(context), 1024)
    bubbles = split_bubbles(reply, config["charName"], int(config.get("maxBubbles") or 4))
    if not bubbles:
        die("AI가 빈 답장을 줬어요")

    now_ms = int(time.time() * 1000)
    new_msgs = [
        {"id": f"c{now_ms:x}{i}", "role": "char", "text": t, "ts": now_ms + i}
        for i, t in enumerate(bubbles)
    ]

    def apply():
        latest = read_enc(CHAT_PATH, key, {"version": 1, "messages": []})
        latest.setdefault("messages", [])
        ids = {m.get("id") for m in latest["messages"]}
        for m in new_msgs:
            if m["id"] not in ids:
                latest["messages"].append(m)
        write_enc(CHAT_PATH, latest, key)
        if new_memory:
            write_enc(MEMORY_PATH, new_memory, key)

    commit_with_retry(branch, apply, "chat: 답장")
    print(f"답장 {len(new_msgs)}개 붙임")


if __name__ == "__main__":
    main()
