'use strict';

/* =========================================================
   기본값
   ========================================================= */
const DEFAULT_MODELS = { claude: 'claude-sonnet-5-5', openai: 'gpt-5-mini' };

const DEFAULT_CONFIG = {
  charName: '표유리',
  myName: '강소이',
  prompt: '',
  examples: '',
  timezone: 'Asia/Seoul',
  avatar: '',
  maxBubbles: 4,
  provider: 'claude',
  model: DEFAULT_MODELS.claude,
  batchSeconds: 3,        // 보내고 몇 초 모았다가 답장 요청
  memory: { recentCount: 40, chunk: 30 }
};

const TIMEZONES = [
  ['Asia/Seoul', '서울'], ['Asia/Tokyo', '도쿄'], ['Asia/Shanghai', '상하이'],
  ['Asia/Singapore', '싱가포르'], ['Europe/London', '런던'], ['Europe/Paris', '파리'],
  ['America/New_York', '뉴욕'], ['America/Los_Angeles', 'LA'], ['Australia/Sydney', '시드니'], ['UTC', 'UTC']
];

const CHAT_PATH = 'data/chat.json';
const CONFIG_PATH = 'data/config.json';
const WORKFLOW = 'reply.yml';

/* =========================================================
   상태
   ========================================================= */
const S = {
  repo: '', token: '', keyB64: '', branch: '',
  key: null,
  config: null,
  chat: { messages: [] },
  outbox: [],          // 아직 커밋 안 된 내 메시지
  flushTimer: null,
  busy: false,         // 커밋·답장 대기 중
  flushAgain: false,
  waiting: false,      // 입력 중 표시
  failed: null,        // { stage: 'send' | 'reply', msg }
  pendingAvatar: undefined
};

const $ = (s) => document.querySelector(s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
  del(k) { try { localStorage.removeItem(k); } catch {} }
};

/* =========================================================
   base64 / 암호화 (AES-256-GCM)
   ========================================================= */
const enc = new TextEncoder();
const dec = new TextDecoder();

function bytesToB64(bytes) {
  let s = '';
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  }
  return btoa(s);
}
function b64ToBytes(b64) {
  const s = atob(b64.replace(/\s/g, ''));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

async function importKey(b64) {
  let raw;
  try { raw = b64ToBytes(b64.trim()); } catch { throw new Error('열쇠 형식이 틀렸어요 (base64가 아니에요)'); }
  if (raw.length !== 32) throw new Error('열쇠는 32바이트여야 해요. 새 열쇠 만들기를 눌러보세요.');
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function encryptObj(obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, S.key, enc.encode(JSON.stringify(obj)));
  return JSON.stringify({ v: 1, alg: 'AES-256-GCM', iv: bytesToB64(iv), data: bytesToB64(new Uint8Array(ct)) });
}

async function decryptText(text) {
  let wrap;
  try { wrap = JSON.parse(text); } catch { throw new Error('파일을 읽을 수 없어요 (JSON 아님)'); }
  if (!wrap || typeof wrap !== 'object' || !wrap.iv || !wrap.data) return wrap; // 암호화 안 된 파일
  try {
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64ToBytes(wrap.iv) }, S.key, b64ToBytes(wrap.data));
    return JSON.parse(dec.decode(pt));
  } catch {
    throw new Error('열쇠가 맞지 않아요. 저장소 데이터를 만든 열쇠와 같은지 확인하세요.');
  }
}

/* =========================================================
   GitHub API
   ========================================================= */
async function gh(path, opts = {}) {
  const headers = {
    'Authorization': 'Bearer ' + S.token,
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28'
  };
  if (opts.body) headers['Content-Type'] = 'application/json';
  let res;
  try {
    res = await fetch('https://api.github.com' + path, {
      method: opts.method || 'GET',
      headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      cache: 'no-store'
    });
  } catch {
    const e = new Error('인터넷 연결을 확인하세요');
    e.status = 0;
    throw e;
  }
  if (!res.ok) {
    let msg = '';
    try { msg = (await res.json()).message || ''; } catch {}
    const e = new Error(ghErrorText(res.status, msg));
    e.status = res.status;
    throw e;
  }
  if (res.status === 204) return null;
  const t = await res.text();
  return t ? JSON.parse(t) : null;
}

function ghErrorText(status, msg) {
  if (status === 401) return 'GitHub 토큰이 틀렸거나 만료됐어요';
  if (status === 403) return 'GitHub 권한이 부족해요 (토큰 권한 확인): ' + msg;
  if (status === 404) return '찾을 수 없어요 (저장소 이름·토큰 권한·파일 위치 확인): ' + msg;
  return `GitHub 오류 ${status}: ${msg}`;
}

const repoPath = (p) => `/repos/${S.repo}${p}`;

async function readFile(path) {
  let d;
  try {
    d = await gh(repoPath(`/contents/${path}?ref=${encodeURIComponent(S.branch)}&t=${Date.now()}`));
  } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
  let b64 = d.content;
  if (!b64 || d.encoding === 'none') {
    // 1MB 넘는 파일은 blob으로 받는다
    const blob = await gh(repoPath(`/git/blobs/${d.sha}`));
    b64 = blob.content;
  }
  const text = dec.decode(b64ToBytes(b64));
  return { obj: await decryptText(text), sha: d.sha };
}

async function writeFile(path, obj, sha, message) {
  const text = await encryptObj(obj);
  const body = { message, content: bytesToB64(enc.encode(text)), branch: S.branch };
  if (sha) body.sha = sha;
  const d = await gh(repoPath(`/contents/${path}`), { method: 'PUT', body });
  return d.content.sha;
}

// 받아오기 → 다시 적용 → 올리기. 부딪히면 재시도.
async function updateFile(path, mutate, message, fallback) {
  let lastErr;
  for (let i = 0; i < 6; i++) {
    const cur = await readFile(path);
    const obj = cur ? cur.obj : fallback();
    mutate(obj);
    try {
      const sha = await writeFile(path, obj, cur ? cur.sha : null, message);
      return { obj, sha };
    } catch (e) {
      lastErr = e;
      if (e.status === 409 || e.status === 422) {
        await sleep(500 + i * 700);
        continue;
      }
      throw e;
    }
  }
  throw lastErr || new Error('저장이 계속 부딪혀요. 잠시 뒤 다시 해보세요.');
}

const emptyChat = () => ({ version: 1, messages: [] });

/* =========================================================
   시작 / 연결
   ========================================================= */
function show(id) {
  for (const s of document.querySelectorAll('.screen')) s.hidden = s.id !== id;
}

async function connect(repo, token, keyB64) {
  S.repo = repo;
  S.token = token;
  S.keyB64 = keyB64;
  S.key = await importKey(keyB64);

  const info = await gh(`/repos/${repo}`);
  S.branch = info.default_branch || 'main';

  // config 없으면 만들기
  const cfg = await readFile(CONFIG_PATH);
  if (cfg) {
    S.config = normalizeConfig(cfg.obj);
  } else {
    S.config = normalizeConfig({});
    await writeFile(CONFIG_PATH, S.config, null, 'config: 처음 만들기');
  }

  // chat 없으면 만들기
  const chat = await readFile(CHAT_PATH);
  if (chat) {
    S.chat = chat.obj && Array.isArray(chat.obj.messages) ? chat.obj : emptyChat();
  } else {
    S.chat = emptyChat();
    await writeFile(CHAT_PATH, S.chat, null, 'chat: 처음 만들기');
  }

  store.set('repo', repo);
  store.set('token', token);
  store.set('vaultKey', keyB64);
  store.set('branch', S.branch);
}

function normalizeConfig(c) {
  const out = Object.assign({}, DEFAULT_CONFIG, c || {});
  out.memory = Object.assign({}, DEFAULT_CONFIG.memory, (c && c.memory) || {});
  if (!out.model) out.model = DEFAULT_MODELS[out.provider] || DEFAULT_MODELS.claude;
  return out;
}

async function boot() {
  setupViewport();
  bindUI();

  const repo = store.get('repo');
  const token = store.get('token');
  const key = store.get('vaultKey');
  if (!repo || !token || !key) {
    openSetup();
    return;
  }
  // 저장된 값으로 바로 채팅 화면
  S.repo = repo; S.token = token; S.keyB64 = key; S.branch = store.get('branch') || 'main';
  try {
    S.key = await importKey(key);
    show('chat');
    applyConfigToUI();
    $('#messages').innerHTML = '';
    await connect(repo, token, key);
    applyConfigToUI();
    render(true);
    checkUnanswered();
  } catch (e) {
    openSetup(e.message);
  }
}

function openSetup(err) {
  $('#setupRepo').value = store.get('repo') || '';
  $('#setupToken').value = store.get('token') || '';
  $('#setupKey').value = store.get('vaultKey') || '';
  const box = $('#setupError');
  box.hidden = !err;
  box.textContent = err || '';
  show('setup');
}

async function onConnect() {
  const repo = $('#setupRepo').value.trim().replace(/^https?:\/\/github\.com\//, '').replace(/\/+$/, '');
  const token = $('#setupToken').value.trim();
  const key = $('#setupKey').value.trim();
  const box = $('#setupError');
  box.hidden = true;

  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return showSetupError('저장소 이름은 아이디/저장소 형식으로 넣어주세요');
  if (!token) return showSetupError('GitHub 토큰을 넣어주세요');
  if (!key) return showSetupError('암호 열쇠를 넣거나 새로 만들어주세요');

  const btn = $('#connectBtn');
  btn.disabled = true;
  btn.textContent = '연결하는 중…';
  try {
    await connect(repo, token, key);
    S.outbox = [];
    S.failed = null;
    show('chat');
    applyConfigToUI();
    render(true);
    checkUnanswered();
  } catch (e) {
    showSetupError(e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '연결하기';
  }
}

function showSetupError(msg) {
  const box = $('#setupError');
  box.textContent = msg;
  box.hidden = false;
}

/* =========================================================
   시간 표시
   ========================================================= */
const fmtCache = {};
function fmt(kind) {
  const tz = (S.config && S.config.timezone) || 'Asia/Seoul';
  const k = kind + tz;
  if (fmtCache[k]) return fmtCache[k];
  let o;
  if (kind === 'time') o = { hour: 'numeric', minute: '2-digit', timeZone: tz };
  else if (kind === 'day') o = { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long', timeZone: tz };
  else o = { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: tz };
  try {
    fmtCache[k] = new Intl.DateTimeFormat('ko-KR', o);
  } catch {
    delete o.timeZone;
    fmtCache[k] = new Intl.DateTimeFormat('ko-KR', o);
  }
  return fmtCache[k];
}
function keyParts(ts) {
  const p = {};
  for (const x of fmt('key').formatToParts(ts)) p[x.type] = x.value;
  return p;
}
const dayKey = (ts) => { const p = keyParts(ts); return `${p.year}-${p.month}-${p.day}`; };
const minuteKey = (ts) => { const p = keyParts(ts); return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`; };
const initial = (name) => { name = name || '?'; return name.length === 3 ? name[1] : name[0]; };

/* =========================================================
   그리기
   ========================================================= */
function allMessages() {
  return (S.chat.messages || []).concat(S.outbox);
}

function avatarEl(cls) {
  const a = document.createElement('div');
  a.className = 'avatar' + (cls ? ' ' + cls : '');
  if (S.config.avatar) a.style.backgroundImage = `url("${S.config.avatar}")`;
  else a.textContent = initial(S.config.charName);
  return a;
}

function render(forceBottom) {
  const box = $('#messages');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  const list = allMessages();
  const frag = document.createDocumentFragment();
  let prevDay = null;

  list.forEach((m, i) => {
    const day = dayKey(m.ts);
    if (day !== prevDay) {
      const d = document.createElement('div');
      d.className = 'date-divider';
      const s = document.createElement('span');
      s.textContent = fmt('day').format(m.ts);
      d.appendChild(s);
      frag.appendChild(d);
    }
    const prev = list[i - 1];
    const next = list[i + 1];
    const contPrev = prev && day === prevDay && prev.role === m.role && minuteKey(prev.ts) === minuteKey(m.ts);
    const contNext = next && next.role === m.role && minuteKey(next.ts) === minuteKey(m.ts);
    prevDay = day;

    const row = document.createElement('div');
    row.className = 'row ' + (m.role === 'me' ? 'me' : 'char') + (contPrev ? ' cont' : '') + (m.pending ? ' pending' : '');

    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    bubble.textContent = m.text;

    const line = document.createElement('div');
    line.className = 'line';

    let time = null;
    if (!contNext) {
      time = document.createElement('span');
      time.className = 'time';
      time.textContent = fmt('time').format(m.ts);
    }

    if (m.role === 'me') {
      if (time) line.appendChild(time);
      line.appendChild(bubble);
      row.appendChild(line);
    } else {
      if (contPrev) {
        const sp = document.createElement('div');
        sp.className = 'avatar-space';
        row.appendChild(sp);
      } else {
        row.appendChild(avatarEl());
      }
      const body = document.createElement('div');
      body.className = 'char-body';
      if (!contPrev) {
        const n = document.createElement('div');
        n.className = 'char-name';
        n.textContent = S.config.charName;
        body.appendChild(n);
      }
      line.appendChild(bubble);
      if (time) line.appendChild(time);
      body.appendChild(line);
      row.appendChild(body);
    }
    frag.appendChild(row);
  });

  if (S.waiting) {
    const row = document.createElement('div');
    row.className = 'row char';
    row.appendChild(avatarEl());
    const body = document.createElement('div');
    body.className = 'char-body';
    const n = document.createElement('div');
    n.className = 'char-name';
    n.textContent = S.config.charName;
    const b = document.createElement('div');
    b.className = 'bubble typing';
    b.innerHTML = '<i></i><i></i><i></i>';
    body.appendChild(n);
    const line = document.createElement('div');
    line.className = 'line';
    line.appendChild(b);
    body.appendChild(line);
    row.appendChild(body);
    frag.appendChild(row);
  }

  if (S.failed) {
    const r = document.createElement('div');
    r.className = 'retry';
    const p = document.createElement('p');
    p.textContent = S.failed.msg;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = S.failed.stage === 'idle' ? '답장 받기' : '다시 시도';
    btn.onclick = retry;
    r.appendChild(p);
    r.appendChild(btn);
    frag.appendChild(r);
  }

  box.innerHTML = '';
  box.appendChild(frag);
  if (forceBottom || nearBottom) box.scrollTop = box.scrollHeight;
}

/* =========================================================
   보내기 → 모아서 커밋 → 답장 요청
   ========================================================= */
function onSend() {
  const input = $('#input');
  const text = input.value.replace(/\s+$/, '');
  if (!text.trim()) return;
  input.value = '';
  autosize();
  S.outbox.push({ id: uid(), role: 'me', text, ts: Date.now(), pending: true });
  if (S.failed && S.failed.stage !== 'send') S.failed = null;
  render(true);
  scheduleFlush();
}

function scheduleFlush() {
  clearTimeout(S.flushTimer);
  const sec = Number(S.config.batchSeconds) || 3;
  S.flushTimer = setTimeout(flush, sec * 1000);
}

async function flush() {
  if (S.busy) { S.flushAgain = true; return; }
  if (!S.outbox.length) return;
  S.busy = true;
  S.failed = null;
  const batch = S.outbox.slice();
  let ok = false;
  try {
    const msgs = batch.map(({ pending, ...m }) => m);
    const r = await updateFile(CHAT_PATH, (obj) => {
      if (!Array.isArray(obj.messages)) obj.messages = [];
      const ids = new Set(obj.messages.map((m) => m.id));
      for (const m of msgs) if (!ids.has(m.id)) obj.messages.push(m);
    }, 'chat: 메시지', emptyChat);
    S.chat = r.obj;
    S.outbox = S.outbox.filter((m) => !batch.includes(m));
    render();
    ok = true;
  } catch (e) {
    S.failed = { stage: 'send', msg: '보내지 못했어요 · ' + e.message };
  }
  if (ok) await requestReply();
  S.busy = false;
  render();
  if (S.outbox.length && !S.failed) {
    S.flushAgain = false;
    scheduleFlush();
  }
}

async function requestReply() {
  S.waiting = true;
  S.failed = null;
  render(true);
  try {
    const rid = uid();
    await gh(repoPath(`/actions/workflows/${WORKFLOW}/dispatches`), {
      method: 'POST',
      body: { ref: S.branch, inputs: { request_id: rid } }
    });
    const run = await waitForRun(rid);
    await reloadChat(true);
    if (!lastIsChar() && run.conclusion !== 'success') {
      throw new Error(`답장 작업이 실패했어요 (${run.conclusion}). 저장소 Actions 탭에서 확인하세요.`);
    }
    if (!lastIsChar()) throw new Error('답장이 오지 않았어요');
  } catch (e) {
    S.failed = { stage: 'reply', msg: e.message };
  } finally {
    S.waiting = false;
  }
}

async function waitForRun(rid, knownId) {
  const start = Date.now();
  let runId = knownId || null;
  while (true) {
    await sleep(3000);
    if (!runId) {
      const d = await gh(repoPath(`/actions/workflows/${WORKFLOW}/runs?event=workflow_dispatch&per_page=10&t=${Date.now()}`));
      const r = (d.workflow_runs || []).find((x) => x.display_title === `reply ${rid}`);
      if (r) {
        runId = r.id;
        if (r.status === 'completed') return r;
      } else if (Date.now() - start > 90000) {
        throw new Error('답장 작업이 시작되지 않았어요. reply.yml 위치와 토큰의 Actions 권한을 확인하세요.');
      }
    } else {
      const r = await gh(repoPath(`/actions/runs/${runId}?t=${Date.now()}`));
      if (r.status === 'completed') return r;
    }
    if (Date.now() - start > 300000) throw new Error('답장이 너무 오래 걸려요');
  }
}

function lastIsChar() {
  const m = S.chat.messages || [];
  return m.length > 0 && m[m.length - 1].role !== 'me';
}

async function retry() {
  if (S.busy) return;
  S.failed = null;
  if (S.outbox.length) {
    flush();
    return;
  }
  S.busy = true;
  await requestReply();
  S.busy = false;
  render();
  if (S.outbox.length) scheduleFlush();
}

async function reloadChat(silent) {
  const r = await readFile(CHAT_PATH);
  if (r && r.obj && Array.isArray(r.obj.messages)) {
    S.chat = r.obj;
    const ids = new Set(S.chat.messages.map((m) => m.id));
    S.outbox = S.outbox.filter((m) => !ids.has(m.id));
  }
  if (!silent) render();
}

// 앱을 열었는데 마지막이 내 메시지면: 돌고 있는 작업이 있으면 기다리고, 없으면 답장 받기 버튼
async function checkUnanswered() {
  if (S.busy || S.outbox.length) return;
  const msgs = S.chat.messages || [];
  if (!msgs.length || msgs[msgs.length - 1].role !== 'me') {
    if (S.failed && S.failed.stage === 'idle') { S.failed = null; render(); }
    return;
  }
  S.busy = true;
  try {
    const d = await gh(repoPath(`/actions/workflows/${WORKFLOW}/runs?per_page=1&t=${Date.now()}`));
    const run = (d.workflow_runs || [])[0];
    if (run && run.status !== 'completed') {
      S.waiting = true;
      render(true);
      await waitForRun(null, run.id);
      await reloadChat(true);
      S.waiting = false;
      if (!lastIsChar()) S.failed = { stage: 'idle', msg: '아직 답장이 없어요' };
    } else {
      S.failed = { stage: 'idle', msg: '아직 답장이 없어요' };
    }
  } catch (e) {
    S.waiting = false;
    S.failed = { stage: 'idle', msg: e.message };
  } finally {
    S.busy = false;
    render(true);
  }
}

// 앱으로 돌아오면 다시 읽기
async function refreshOnReturn() {
  if (!S.config || $('#chat').hidden || S.busy) return;
  try {
    await reloadChat();
    checkUnanswered();
  } catch {}
}

/* =========================================================
   설정 화면
   ========================================================= */
function applyConfigToUI() {
  if (!S.config) return;
  $('#chatTitle').textContent = S.config.charName || '';
  document.title = S.config.charName || '메신저';
}

function openSettings() {
  const c = S.config;
  $('#setCharName').value = c.charName || '';
  $('#setMyName').value = c.myName || '';
  $('#setPrompt').value = c.prompt || '';
  $('#setExamples').value = c.examples || '';
  $('#setMaxBubbles').value = c.maxBubbles || 4;
  $('#setProvider').value = c.provider || 'claude';
  $('#setModel').value = c.model || '';
  $('#setModel').placeholder = DEFAULT_MODELS[c.provider] || '';

  const sel = $('#setTimezone');
  sel.innerHTML = '';
  const zones = TIMEZONES.slice();
  if (c.timezone && !zones.some((z) => z[0] === c.timezone)) zones.unshift([c.timezone, c.timezone]);
  for (const [v, label] of zones) {
    const o = document.createElement('option');
    o.value = v;
    o.textContent = `${label} (${v})`;
    sel.appendChild(o);
  }
  sel.value = c.timezone || 'Asia/Seoul';

  S.pendingAvatar = undefined;
  drawAvatarPreview(c.avatar);
  $('#repoInfo').textContent = `${S.repo} · ${S.branch}`;
  $('#settingsMsg').hidden = true;
  show('settings');
}

function drawAvatarPreview(src) {
  const p = $('#avatarPreview');
  p.style.backgroundImage = src ? `url("${src}")` : '';
  p.textContent = src ? '' : initial($('#setCharName').value || S.config.charName);
}

function onAvatarPick(e) {
  const file = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!file) return;
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.onload = () => {
    const size = 256;
    const cv = document.createElement('canvas');
    cv.width = size;
    cv.height = size;
    const ctx = cv.getContext('2d');
    const s = Math.min(img.width, img.height);
    ctx.drawImage(img, (img.width - s) / 2, (img.height - s) / 2, s, s, 0, 0, size, size);
    URL.revokeObjectURL(url);
    S.pendingAvatar = cv.toDataURL('image/jpeg', 0.85);
    drawAvatarPreview(S.pendingAvatar);
  };
  img.onerror = () => { URL.revokeObjectURL(url); alert('사진을 열 수 없어요'); };
  img.src = url;
}

async function saveSettings() {
  const btn = $('#saveSettings');
  const msg = $('#settingsMsg');
  const provider = $('#setProvider').value;
  const values = {
    charName: $('#setCharName').value.trim() || DEFAULT_CONFIG.charName,
    myName: $('#setMyName').value.trim() || DEFAULT_CONFIG.myName,
    prompt: $('#setPrompt').value,
    examples: $('#setExamples').value,
    timezone: $('#setTimezone').value,
    maxBubbles: Math.min(10, Math.max(1, parseInt($('#setMaxBubbles').value, 10) || 4)),
    provider,
    model: $('#setModel').value.trim() || DEFAULT_MODELS[provider]
  };
  if (S.pendingAvatar !== undefined) values.avatar = S.pendingAvatar;

  btn.disabled = true;
  btn.textContent = '저장 중';
  try {
    const r = await updateFile(CONFIG_PATH, (obj) => Object.assign(obj, values), 'config: 설정 저장', () => normalizeConfig({}));
    S.config = normalizeConfig(r.obj);
    for (const k in fmtCache) delete fmtCache[k];
    applyConfigToUI();
    show('chat');
    render(true);
  } catch (e) {
    msg.textContent = '저장 못 했어요 · ' + e.message;
    msg.hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = '저장';
  }
}

/* =========================================================
   입력칸·화면 높이 (아이폰 키보드 대응)
   ========================================================= */
function autosize() {
  const t = $('#input');
  t.style.height = 'auto';
  t.style.height = Math.min(t.scrollHeight + 2, 120) + 'px';
  $('#sendBtn').disabled = !t.value.trim();
}

function setupViewport() {
  const vv = window.visualViewport;
  const apply = () => {
    const h = vv ? vv.height : window.innerHeight;
    const top = vv ? vv.offsetTop : 0;
    document.documentElement.style.setProperty('--app-h', h + 'px');
    document.documentElement.style.setProperty('--app-top', top + 'px');
    const box = $('#messages');
    if (box && document.activeElement === $('#input')) box.scrollTop = box.scrollHeight;
  };
  if (vv) {
    vv.addEventListener('resize', apply);
    vv.addEventListener('scroll', apply);
  }
  window.addEventListener('resize', apply);
  apply();
}

/* =========================================================
   이벤트 연결
   ========================================================= */
function bindUI() {
  $('#genKeyBtn').onclick = () => {
    $('#setupKey').value = bytesToB64(crypto.getRandomValues(new Uint8Array(32)));
  };
  $('#copyKeyBtn').onclick = async () => {
    const v = $('#setupKey').value.trim();
    if (!v) return;
    try {
      await navigator.clipboard.writeText(v);
      $('#copyKeyBtn').textContent = '복사됨';
    } catch {
      $('#setupKey').select();
      document.execCommand('copy');
      $('#copyKeyBtn').textContent = '복사됨';
    }
    setTimeout(() => { $('#copyKeyBtn').textContent = '열쇠 복사'; }, 1500);
  };
  $('#connectBtn').onclick = onConnect;

  const input = $('#input');
  input.addEventListener('input', autosize);
  input.addEventListener('keydown', (e) => {
    const touch = matchMedia('(pointer: coarse)').matches;
    if (e.key === 'Enter' && !e.shiftKey && !touch && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      onSend();
    }
  });
  // 보내기 버튼 눌러도 키보드가 안 내려가게
  $('#sendBtn').addEventListener('mousedown', (e) => e.preventDefault());
  $('#sendBtn').addEventListener('touchend', (e) => { e.preventDefault(); onSend(); });
  $('#sendBtn').addEventListener('click', onSend);

  $('#openSettings').onclick = openSettings;
  $('#closeSettings').onclick = () => { show('chat'); render(true); };
  $('#saveSettings').onclick = saveSettings;
  $('#avatarInput').addEventListener('change', onAvatarPick);
  $('#avatarClear').onclick = () => { S.pendingAvatar = ''; drawAvatarPreview(''); };
  $('#setProvider').addEventListener('change', (e) => {
    const p = e.target.value;
    $('#setModel').placeholder = DEFAULT_MODELS[p];
    const m = $('#setModel').value.trim();
    if (!m || Object.values(DEFAULT_MODELS).includes(m)) $('#setModel').value = DEFAULT_MODELS[p];
  });
  $('#resetConnection').onclick = () => openSetup();

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refreshOnReturn();
  });
  window.addEventListener('pageshow', (e) => { if (e.persisted) refreshOnReturn(); });
}

boot();
