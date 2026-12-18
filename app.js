'use strict';
/* =========================================================
   app.js — 화면 (친구 · 채팅 목록 · 채팅방 · 검색 · 이모티콘 · 전화 · 게임 · 설정 · 알림)
   ========================================================= */

const DEFAULT_MODELS = { claude: 'claude-sonnet-5-5', openai: 'gpt-5-mini' };
const TIMEZONES = [
  ['Asia/Seoul', '서울'], ['Asia/Tokyo', '도쿄'], ['Asia/Shanghai', '상하이'],
  ['Asia/Singapore', '싱가포르'], ['Europe/London', '런던'], ['Europe/Paris', '파리'],
  ['America/New_York', '뉴욕'], ['America/Los_Angeles', 'LA'], ['Australia/Sydney', '시드니'], ['UTC', 'UTC']
];
const CONFIG_PATH = 'data/config.json';
const STICKERS_PATH = 'data/stickers.json';
const roomPath = (id) => `data/rooms/${id}.json`;
const stickerPath = (id) => `data/stickers/${id}.json`;
const RING_MINUTES = 10;
const GAMES = [['omok', '오목'], ['pool', '8볼'], ['uno', '우노']];
const gameName = (t) => (GAMES.find((g) => g[0] === t) || [0, '게임'])[1];

function defaultChar(over) {
  return Object.assign({
    id: 'c' + uid(), name: '새 친구', avatar: '', prompt: '', examples: '',
    myName: '강소이', myPersona: '', proactive: 'off', calls: false
  }, over || {});
}
function defaultConfig() {
  return {
    v: 2, timezone: 'Asia/Seoul', maxBubbles: 4, provider: 'claude', model: DEFAULT_MODELS.claude,
    geminiModel: 'gemini-4-hydrogen', batchSeconds: 3, activeFrom: 9, activeTo: 24, recentCount: 20, weatherCity: '서울', pins: [],
    memory: { recentCount: 40, chunk: 30 },
    chars: [defaultChar({ id: 'yuri', name: '표유리', myName: '강소이' })],
    push: { pub: '', priv: '', subs: [] }
  };
}
const emptyRoom = () => ({ v: 2, messages: [], memory: { summary: '', untilId: null }, games: {}, ringing: null });
const emptyStickers = () => ({ items: [] });

/* ---------- 상태 ---------- */
let CFG = null;
const ROOMS = {};          // id → 방 데이터
const RT = {};             // id → { outbox, timer, busy, waiting, failed }
let CUR = null;            // 열려 있는 방 id
let STK = emptyStickers();
const SRCH = { q: '', hits: [], idx: -1 };
let CALL = null;
let editingChar = null;
let pendingAvatar;

const $ = (s) => document.querySelector(s);
const rt = (id) => RT[id] || (RT[id] = { outbox: [], timer: null, busy: false, waiting: false, failed: null });
const charOf = (id) => (CFG.chars || []).find((c) => c.id === id);
const roomOf = (id) => ROOMS[id] || (ROOMS[id] = emptyRoom());

function toast(msg, ms) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => { t.hidden = true; }, ms || 2600);
}

/* ---------- 방 저장 (방마다 한 줄로 차례대로) ---------- */
const saveChains = {};
function saveRoom(id, mutate, message) {
  const prev = saveChains[id] || Promise.resolve();
  const p = prev.catch(() => {}).then(async () => {
    const r = await updateFile(roomPath(id), (obj) => {
      if (!Array.isArray(obj.messages)) obj.messages = [];
      if (!obj.games) obj.games = {};
      return mutate(obj);
    }, message || 'chat', emptyRoom);
    // 뒤에 저장이 더 줄 서 있으면(연달아 지우기 등) 화면은 그대로 두고 마지막 저장 결과만 반영
    if (saveChains[id] === p && !(r.unchanged && looksOlder(id, dropGone(id, r.obj)))) ROOMS[id] = dropGone(id, r.obj);
    return r.obj;
  });
  saveChains[id] = p;
  return p;
}
// 지우거나 고친 직후에 옛날 내용이 다시 덮어쓰지 않게
function touched(id, goneIds) {
  const r = rt(id);
  r.mutAt = Date.now();
  if (goneIds) {
    r.gone = r.gone || new Map();
    goneIds.forEach((x) => r.gone.set(x, Date.now() + 3 * 60000));
  }
}
// 깃허브가 잠깐 옛날 파일을 줄 때가 있음 → 지금 화면보다 뒤처진 내용이면 무시하고 조금 뒤 다시 읽기
function looksOlder(id, obj) {
  const cur = ROOMS[id];
  if (!cur || !cur.messages) return false;
  const have = new Set(obj.messages.map((m) => m.id));
  const gone = rt(id).gone;
  const missing = cur.messages.some((m) => !have.has(m.id) && !(gone && gone.has(m.id)) && !(m.ts > Date.now()));
  const undone = Object.entries(cur.games || {}).some(([k, g]) => g && g.status === 'done' && obj.games && obj.games[k] && obj.games[k].status !== 'done');
  return missing || undone;
}
function dropGone(id, obj) {
  const rr = rt(id);
  if (rr.gone && rr.gone.size) {
    const now = Date.now();
    for (const [k, t] of rr.gone) if (t < now) rr.gone.delete(k);
    obj.messages = obj.messages.filter((m) => !rr.gone.has(m.id) && !(m.callId && rr.gone.has('call:' + m.callId)) && !(m.gid && rr.gone.has('game:' + m.gid)));
  }
  return obj;
}
async function loadRoom(id) {
  const rr = rt(id);
  try { await saveChains[id]; } catch (_) {}
  const started = Date.now();
  const r = await readFile(roomPath(id));
  if (rr.mutAt && started < rr.mutAt + 1500) return ROOMS[id];  // 읽는 사이 내가 고쳤으면 옛날 내용 버림
  const obj = r && r.obj && Array.isArray(r.obj.messages) ? r.obj : emptyRoom();
  if (r && looksOlder(id, dropGone(id, obj)) && (rr.staleTries || 0) < 3) {
    rr.staleTries = (rr.staleTries || 0) + 1;
    await sleep(1500);
    return loadRoom(id);
  }
  rr.staleTries = 0;
  ROOMS[id] = dropGone(id, obj);
  const ids = new Set(ROOMS[id].messages.map((m) => m.id));
  rt(id).outbox = rt(id).outbox.filter((m) => !ids.has(m.id));
  scheduleLater(id);
  scheduleFollow(id);
  markSeen(id);
  return ROOMS[id];
}
// 캐릭터가 "이따 전화할게요" 같은 약속을 했으면, 그 시각쯤 앱이 열려 있을 때 알아서 확인
function scheduleFollow(id) {
  const r = rt(id), p = roomOf(id).promise;
  if (!p) { clearTimeout(r.followTimer); r.followFor = null; return; }
  if (r.followFor === p.id) return;
  clearTimeout(r.followTimer);
  r.followFor = p.id;
  const startAt = Math.max(Date.now() + 5000, p.at + 20000);
  r.followTimer = setTimeout(async () => {
    const until = Date.now() + 4 * 60000;
    while (Date.now() < until && r.followFor === p.id) {
      if (document.visibilityState === 'visible' && !r.busy) {
        try {
          const before = new Set(visibleMsgs(id).map((m) => m.id));
          await loadRoom(id);
          rerender(id, true);
          await dripNew(id, before);
          checkAllRinging();
          if (!roomOf(id).promise || roomOf(id).promise.id !== p.id) break;
        } catch (_) {}
      }
      await pause(6000);
    }
  }, startAt - Date.now());
}
// 앱을 보고 있는 동안 받은 답장은 "봤음"으로 적어둠 → 그 답장은 폰 알림을 안 보냄
async function markSeen(id) {
  if (document.visibilityState !== 'visible') return;
  const now = Date.now();
  const fresh = roomOf(id).messages
    .filter((m) => m.role === 'char' && !m.callId && m.ts <= now && now - m.ts < 5 * 60000)
    .map((m) => m.id);
  const r = rt(id);
  r.seenMarked = r.seenMarked || new Set();
  const add = fresh.filter((x) => !r.seenMarked.has(x));
  if (!add.length) return;
  add.forEach((x) => r.seenMarked.add(x));
  try {
    await updateFile('data/seen.json', (o) => {
      o.rooms = o.rooms || {};
      const list = (o.rooms[id] || []).filter((x) => !add.includes(x)).concat(add);
      o.rooms[id] = list.slice(-40);
    }, `seen: ${id}`, () => ({ rooms: {} }));
  } catch (_) { add.forEach((x) => r.seenMarked.delete(x)); }
}
async function saveConfig(mutate, message) {
  const r = await updateFile(CONFIG_PATH, (obj) => { normalizeConfig(obj); return mutate(obj); }, message || 'config', defaultConfig);
  CFG = normalizeConfig(r.obj);
  return CFG;
}
function normalizeConfig(c) {
  const d = defaultConfig();
  for (const k in d) if (c[k] === undefined) c[k] = d[k];
  c.memory = Object.assign({}, d.memory, c.memory || {});
  c.push = Object.assign({ pub: '', priv: '', subs: [] }, c.push || {});
  if (!Array.isArray(c.chars)) c.chars = d.chars;
  if (!c.model) c.model = DEFAULT_MODELS[c.provider] || DEFAULT_MODELS.claude;
  return c;
}

/* =========================================================
   시작 · 연결
   ========================================================= */
async function connect(repo, token, keyB64) {
  G.repo = repo; G.token = token; G.keyB64 = keyB64;
  G.key = await importKey(keyB64);
  const info = await gh(`/repos/${repo}`);
  G.branch = info.default_branch || 'main';

  const cfg = await readFile(CONFIG_PATH);
  if (cfg) CFG = normalizeConfig(cfg.obj);
  else { CFG = defaultConfig(); await writeFile(CONFIG_PATH, CFG, null, 'config: 처음 만들기'); }

  const st = await readFile(STICKERS_PATH);
  STK = st && Array.isArray(st.obj.items) ? st.obj : emptyStickers();

  await Promise.all(CFG.chars.map((c) => loadRoom(c.id).catch(() => {})));

  store.set('repo', repo); store.set('token', token); store.set('vaultKey', keyB64); store.set('branch', G.branch);
}

async function boot() {
  applyTheme();
  setupViewport();
  bindUI();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  if (navigator.serviceWorker) {
    navigator.serviceWorker.addEventListener('message', (e) => { if (e.data && e.data.open) openRoom(e.data.open); });
  }
  const repo = store.get('repo'), token = store.get('token'), key = store.get('vaultKey');
  if (!repo || !token || !key) { openSetup(); return; }
  G.branch = store.get('branch') || 'main';
  try {
    toast('불러오는 중…', 8000);
    await connect(repo, token, key);
    $('#toast').hidden = true;
    afterConnect();
  } catch (e) {
    openSetup(e.message);
  }
}

function afterConnect() {
  const q = new URLSearchParams(location.search).get('room');
  if (q && charOf(q)) { history.replaceState(null, '', location.pathname); openRoom(q); }
  else showHome();
  checkAllRinging();
}

function openSetup(err) {
  $('#setupRepo').value = store.get('repo') || '';
  $('#setupToken').value = store.get('token') || '';
  $('#setupKey').value = store.get('vaultKey') || '';
  $('#setupError').hidden = !err;
  $('#setupError').textContent = err || '';
  showScreen('setup');
}
async function onConnect() {
  const repo = $('#setupRepo').value.trim().replace(/^https?:\/\/github\.com\//, '').replace(/\/+$/, '');
  const token = $('#setupToken').value.trim();
  const key = $('#setupKey').value.trim();
  const err = (m) => { $('#setupError').textContent = m; $('#setupError').hidden = false; };
  $('#setupError').hidden = true;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return err('저장소 이름은 아이디/저장소 형식으로 넣어주세요');
  if (!token) return err('GitHub 토큰을 넣어주세요');
  if (!key) return err('암호 열쇠를 넣거나 새로 만들어주세요');
  const btn = $('#connectBtn');
  btn.disabled = true; btn.textContent = '연결하는 중…';
  try { await connect(repo, token, key); afterConnect(); }
  catch (e) { err(e.message); }
  finally { btn.disabled = false; btn.textContent = '연결하기'; }
}

/* =========================================================
   화면 전환
   ========================================================= */
function showScreen(id) {
  for (const s of document.querySelectorAll('#app > .screen')) s.hidden = s.id !== id;
  if (id !== 'vChat') { CUR = null; $('#stickerPanel').hidden = true; }
}
function showHome() { renderRooms(); showScreen('vRooms'); }
function showSettings() { openSettings(); showScreen('vSettings'); }

/* =========================================================
   시간 표시
   ========================================================= */
const fmtCache = {};
function fmt(kind) {
  const tz = (CFG && CFG.timezone) || 'Asia/Seoul';
  const k = kind + tz;
  if (fmtCache[k]) return fmtCache[k];
  const o = {
    time: { hour: 'numeric', minute: '2-digit' },
    stampDay: { month: 'long', day: 'numeric', weekday: 'short' },
    weekday: { weekday: 'long' },
    date: { year: 'numeric', month: 'numeric', day: 'numeric' },
    key: { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }
  }[kind];
  try { fmtCache[k] = new Intl.DateTimeFormat('ko-KR', Object.assign({ timeZone: tz }, o)); }
  catch { fmtCache[k] = new Intl.DateTimeFormat('ko-KR', o); }
  return fmtCache[k];
}
function keyParts(ts) { const p = {}; for (const x of fmt('key').formatToParts(ts)) p[x.type] = x.value; return p; }
const dayKey = (ts) => { const p = keyParts(ts); return `${p.year}-${p.month}-${p.day}`; };
const initial = (n) => { n = n || '?'; return n.length === 3 ? n[1] : n[0]; };
const mmss = (sec) => { sec = Math.max(0, Math.round(sec)); const m = Math.floor(sec / 60), s = sec % 60; return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`; };
function dayLabel(ts) {
  const now = Date.now();
  if (dayKey(ts) === dayKey(now)) return '오늘';
  if (dayKey(ts) === dayKey(now - 86400000)) return '어제';
  return fmt('stampDay').format(ts);
}
function listTime(ts) {
  const now = Date.now();
  if (dayKey(ts) === dayKey(now)) return fmt('time').format(ts);
  if (dayKey(ts) === dayKey(now - 86400000)) return '어제';
  if (now - ts < 6 * 86400000) return fmt('weekday').format(ts);
  return fmt('date').format(ts);
}

function avatarEl(c, cls) {
  const a = document.createElement('div');
  a.className = 'avatar' + (cls ? ' ' + cls : '');
  if (c && c.avatar) a.style.backgroundImage = `url("${c.avatar}")`;
  else a.textContent = initial(c && c.name);
  return a;
}
function setAvatar(el, c) {
  el.style.backgroundImage = c && c.avatar ? `url("${c.avatar}")` : '';
  el.textContent = c && c.avatar ? '' : initial(c && c.name);
}

/* =========================================================
   새 메시지 · 프로필
   ========================================================= */
const CHEV = '<svg viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><polyline points="9 5 16 12 9 19"/></svg>';

function openCompose() {
  const s = openSheet();
  s.innerHTML = '<div class="sheet-title">새 메시지</div>';
  const g = document.createElement('div');
  g.className = 'group';
  for (const c of CFG.chars) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'pick-row';
    b.appendChild(avatarEl(c));
    const n = document.createElement('span');
    n.textContent = c.name;
    b.appendChild(n);
    b.onclick = () => { closeSheet(); openRoom(c.id); };
    g.appendChild(b);
  }
  const add = document.createElement('button');
  add.type = 'button';
  add.className = 'pick-row add';
  add.innerHTML = '<span class="plus-ic"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg></span><span>새 친구 추가</span>';
  add.onclick = () => { closeSheet(); openCharEdit(null); };
  g.appendChild(add);
  s.appendChild(g);
}

function openProfile(id) {
  const c = charOf(id);
  const s = openSheet();
  s.classList.add('profile');
  s.appendChild(avatarEl(c, 'huge'));
  const n = document.createElement('div');
  n.className = 'profile-name';
  n.textContent = c.name;
  s.appendChild(n);
  const row = document.createElement('div');
  row.className = 'profile-actions';
  const mk = (label, fn, svg) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.innerHTML = svg + `<span>${label}</span>`;
    b.onclick = () => { closeSheet(); fn(); };
    row.appendChild(b);
  };
  mk('전화', () => startCall(id), '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M5 4h3.5l1.5 4.5-2.2 1.4a11 11 0 0 0 6.3 6.3l1.4-2.2L20 15.5V19a1.5 1.5 0 0 1-1.6 1.5C10.6 20 4 13.4 3.5 5.6A1.5 1.5 0 0 1 5 4z"/></svg>');
  mk('영상통화', () => startCall(id, true), '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><rect x="2.5" y="6" width="13" height="12" rx="2.5"/><path d="M15.5 10.5 21 7.5v9l-5.5-3z"/></svg>');
  mk('내보내기', () => exportRoom(id), '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 15V3.5M7.5 8 12 3.5 16.5 8"/><path d="M5 13v6.5h14V13"/></svg>');
  mk('기억', () => openMemory(id), '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M6 3.5h9l3 3v14H6z"/><path d="M9 10h6M9 13.5h6M9 17h4"/></svg>');
  mk('편집', () => openCharEdit(id), '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M4 20h4L19 9l-4-4L4 16z"/></svg>');
  s.appendChild(row);
}

/* ---------- 기억 보기 · 고치기 ---------- */
function openMemory(id) {
  const c = charOf(id);
  const raw = roomOf(id).memory || {};
  const mem = { long: raw.long || raw.summary || '', days: Object.assign({}, raw.days || {}), today: raw.today || {} };
  const s = openSheet();
  s.innerHTML = '<div class="sheet-title with-close"><span></span><button type="button" class="sheet-close">닫기</button></div>';
  s.querySelector('span').textContent = `${c.name}의 기억`;
  s.querySelector('.sheet-close').onclick = closeSheet;
  const label = (t) => { const d = document.createElement('div'); d.className = 'group-label'; d.textContent = t; s.appendChild(d); };
  label('장기 기억');
  const g1 = document.createElement('div');
  g1.className = 'group';
  const longTa = document.createElement('textarea');
  longTa.className = 'cell-area';
  longTa.rows = 7;
  longTa.placeholder = '아직 없어요. 날짜가 지나면 하루 요약에서 중요한 것만 모아요.';
  longTa.value = mem.long;
  g1.appendChild(longTa);
  s.appendChild(g1);

  if (mem.today && mem.today.text) {
    label(`오늘(${mem.today.date}) 앞부분`);
    const g = document.createElement('div');
    g.className = 'group';
    const p = document.createElement('p');
    p.className = 'mem-today';
    p.textContent = mem.today.text;
    g.appendChild(p);
    s.appendChild(g);
  }

  label('날짜별 요약');
  const dates = Object.keys(mem.days).filter((d) => (mem.days[d] || '').trim()).sort().reverse();
  const edits = {};
  const removed = new Set();
  if (!dates.length) {
    const p = document.createElement('p');
    p.className = 'foot';
    p.textContent = '하루가 지나면 그날 대화를 [yy.mm.dd] 형식으로 요약해서 여기에 모아요.';
    s.appendChild(p);
  }
  const g2 = document.createElement('div');
  g2.className = 'group';
  for (const d of dates) {
    const row = document.createElement('div');
    row.className = 'mem-day';
    row.innerHTML = '<div class="mem-day-top"><b></b><button type="button">삭제</button></div>';
    row.querySelector('b').textContent = `[${d}]`;
    const ta = document.createElement('textarea');
    ta.className = 'cell-area';
    ta.rows = 3;
    ta.value = mem.days[d];
    ta.oninput = () => { edits[d] = ta.value; };
    row.appendChild(ta);
    row.querySelector('button').onclick = () => { removed.add(d); row.remove(); };
    g2.appendChild(row);
  }
  if (dates.length) s.appendChild(g2);

  const save = document.createElement('button');
  save.type = 'button';
  save.className = 'big-btn';
  save.textContent = '저장';
  save.onclick = async () => {
    save.disabled = true;
    try {
      await saveRoom(id, (o) => {
        const m = o.memory || {};
        const days = Object.assign({}, m.days || {});
        for (const d in edits) if (d in days) days[d] = edits[d].trim();
        for (const d of removed) days[d] = '';   // 비워두면 다시 요약하지 않음
        o.memory = { long: longTa.value.trim(), days, today: m.today || {} };
      }, 'memory: 기억 고치기');
      closeSheet();
      toast('기억을 저장했어요');
    } catch (e) {
      toast('저장하지 못했어요 · ' + e.message);
      save.disabled = false;
    }
  };
  s.appendChild(save);
}

/* ---------- 아래에서 올라오는 창 ---------- */
function openSheet() {
  const s = $('#sheet');
  s.innerHTML = '';
  s.className = 'sheet';
  $('#sheetWrap').hidden = false;
  return s;
}
function closeSheet() { $('#sheetWrap').hidden = true; }

/* =========================================================
   메시지 목록
   ========================================================= */
function previewOf(m) {
  if (!m) return '';
  if (m.kind === 'sticker') return '이모티콘';
  if (m.kind === 'call') return callLabel(m);
  if (m.kind === 'game') return gameName(m.game);
  if (m.kind === 'gameEnd') return m.text;
  return m.text || '';
}
function visibleMsgs(id) {
  const hold = rt(id).hold, now = Date.now();
  return roomOf(id).messages.concat(rt(id).outbox)
    .filter((m) => (!m.callId || m.kind === 'call') && !(hold && hold.has(m.id)) && !isLater(m, now));
}
// 바빠서 늦게 오는 답장 (보낼 시각이 아직 안 됨)
function isLater(m, now) { return m.role === 'char' && !m.callId && m.ts > (now || Date.now()); }
function scheduleLater(id) {
  const r = rt(id);
  clearTimeout(r.laterTimer);
  const later = roomOf(id).messages.filter((m) => isLater(m));
  if (!later.length) return;
  const at = Math.min(...later.map((m) => m.ts));
  const lead = 2500;  // 도착 조금 전부터 입력 중
  r.laterTimer = setTimeout(async () => {
    const before = new Set(visibleMsgs(id).map((m) => m.id));
    if (CUR === id && !r.waiting) { r.waiting = true; rerender(id, true); }
    await pause(Math.max(0, at - Date.now()) + 150);
    r.waiting = false;
    rerender(id, true);
    markSeen(id);
    await dripNew(id, before);
    scheduleLater(id);
  }, Math.max(0, at - Date.now() - lead));
}
// 새로 온 답장을 한 번에 다 보여주지 않고, 하나씩 입력 중 → 말풍선
const pause = (ms) => new Promise((res) => setTimeout(res, ms));
function typingDelay(m) {
  if (m.kind === 'sticker') return 900;
  const n = (m.text || '').length;
  return Math.min(3200, 700 + n * 70) + Math.random() * 400;
}
async function dripNew(id, before) {
  const r = rt(id);
  const fresh = roomOf(id).messages.filter((m) => m.role === 'char' && !m.callId && !before.has(m.id) && !isLater(m));
  if (fresh.length < 2) return;
  r.hold = new Set(fresh.slice(1).map((m) => m.id));
  rerender(id, true);
  for (const m of fresh.slice(1)) {
    r.waiting = true; rerender(id, true);
    await pause(typingDelay(m));
    r.hold.delete(m.id);
    r.waiting = false; rerender(id, true);
    await pause(250);
  }
  r.hold = null;
}
function unreadOf(id) {
  const last = Number(store.get('read:' + id) || 0);
  return visibleMsgs(id).filter((m) => m.role === 'char' && m.ts > last).length;
}
function renderRooms() {
  const box = $('#roomList');
  box.innerHTML = '';
  const q = ($('#roomSearch').value || '').trim().toLowerCase();
  const pins = CFG.pins || [];
  const all = CFG.chars.map((c) => {
    const ms = visibleMsgs(c.id);
    return { c, last: ms[ms.length - 1] };
  }).sort((a, b) => ((b.last && b.last.ts) || 0) - ((a.last && a.last.ts) || 0))
    .filter(({ c, last }) => !q || c.name.toLowerCase().includes(q) || previewOf(last).toLowerCase().includes(q));
  const pinned = q ? [] : pins.map((pid) => all.find((x) => x.c.id === pid)).filter(Boolean);
  const list = all.filter((x) => q || !pins.includes(x.c.id));

  if (pinned.length) {
    const grid = document.createElement('div');
    grid.className = 'pin-grid';
    for (const { c } of pinned) {
      const t = document.createElement('button');
      t.type = 'button';
      t.className = 'pin-tile';
      t.appendChild(avatarEl(c, 'pin-av'));
      const n = document.createElement('span');
      n.textContent = c.name;
      t.appendChild(n);
      if (unreadOf(c.id)) { const d = document.createElement('i'); d.className = 'pin-dot'; t.appendChild(d); }
      t.onclick = () => { if (!justLongPressed(t)) openRoom(c.id); };
      onLongPress(t, () => openRoomMenu(c.id));
      grid.appendChild(t);
    }
    box.appendChild(grid);
  }
  for (const { c, last } of list) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'room-row';
    const dot = document.createElement('span');
    dot.className = 'unread-dot' + (unreadOf(c.id) ? '' : ' off');
    row.appendChild(dot);
    row.appendChild(avatarEl(c));
    const main = document.createElement('div');
    main.className = 'room-main';
    main.innerHTML = '<div class="room-top"><b></b><small></small></div><div class="room-prev"></div>';
    main.querySelector('b').textContent = c.name;
    main.querySelector('small').innerHTML = (last ? listTime(last.ts) : '') + ' ' + CHEV;
    main.querySelector('.room-prev').textContent = previewOf(last);
    row.appendChild(main);
    row.onclick = () => { if (!justLongPressed(row)) openRoom(c.id); };
    onLongPress(row, () => openRoomMenu(c.id));
    box.appendChild(row);
  }
  if (!all.length) box.innerHTML = `<div class="empty-note">${q ? '검색 결과가 없어요' : '오른쪽 아래 연필을 눌러 대화를 시작해요'}</div>`;
}
function openRoomMenu(id) {
  const c = charOf(id);
  const pinned = (CFG.pins || []).includes(id);
  const s = openSheet();
  s.innerHTML = '<div class="sheet-title"></div>';
  s.firstChild.textContent = c.name;
  const g = document.createElement('div');
  g.className = 'group action-group';
  const add = (label, fn) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'cell link center-cell';
    b.textContent = label;
    b.onclick = () => { closeSheet(); fn(); };
    g.appendChild(b);
  };
  add(pinned ? '고정 해제' : '맨 위에 고정', () => togglePin(id));
  add('대화 내보내기 (텍스트 파일)', () => exportRoom(id));
  s.appendChild(g);
  const c2 = document.createElement('div');
  c2.className = 'group action-group';
  c2.innerHTML = '<button type="button" class="cell link center-cell bold">취소</button>';
  c2.firstChild.onclick = closeSheet;
  s.appendChild(c2);
}
async function togglePin(id) {
  const was = (CFG.pins || []).includes(id);
  CFG.pins = was ? CFG.pins.filter((x) => x !== id) : (CFG.pins || []).concat(id);
  renderRooms();
  try {
    await saveConfig((o) => {
      const p = (o.pins || []).filter((x) => x !== id);
      if (!was) p.push(id);
      o.pins = p;
    }, was ? 'config: 고정 해제' : 'config: 고정');
    renderRooms();
  } catch (e) { toast('저장하지 못했어요 · ' + e.message); }
}

/* ---------- 대화 내보내기 (.txt) ---------- */
function exportText(id) {
  const c = charOf(id);
  const me = c.myName || '나';
  const room = roomOf(id);
  const ymd = (ts) => { const p = keyParts(ts); return `${p.year.slice(2)}.${p.month}.${p.day}`; };
  const calls = {};
  for (const m of room.messages) if (m.kind === 'call') calls[m.callId] = m;
  const out = [`${c.name} · ${me} 대화`, `내보낸 때: ${ymd(Date.now())} ${fmt('time').format(Date.now())}`, ''];
  let day = '';
  for (const m of room.messages) {
    const d = ymd(m.ts);
    if (d !== day) { day = d; out.push('', `[${d}]`); }
    const t = fmt('time').format(m.ts);
    const who = m.role === 'me' ? me : m.role === 'char' ? c.name : '';
    let text;
    if (m.kind === 'call') text = `📞 ${m.dir === 'out' ? me : c.name} → ${callLabel(m)}`;
    else if (m.kind === 'gameEnd') text = `🎮 ${m.text}`;
    else if (m.kind === 'game') text = `🎮 ${gameName(m.game)} 게임 신청`;
    else text = m.text || '';
    const q = m.replyTo && room.messages.find((x) => x.id === m.replyTo);
    if (q) text = `(↪ "${previewOf(q).slice(0, 30)}"에 답장) ` + text;
    if (m.react && m.react.me) text += `  [${me} 반응 ${m.react.me}]`;
    if (m.react && m.react.char) text += `  [${c.name} 반응 ${m.react.char}]`;
    if (m.ignored) text += '  (읽씹)';
    const tag = m.callId && m.kind !== 'call' ? '   (통화) ' : '';
    out.push(who ? `${t} ${tag}${who}: ${text}` : `${t} ${text}`);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n');
}
async function exportRoom(id) {
  const c = charOf(id);
  const p = keyParts(Date.now());
  const name = `${c.name}_대화_${p.year.slice(2)}${p.month}${p.day}.txt`;
  const text = exportText(id);
  const file = new File([text], name, { type: 'text/plain' });
  try {
    if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: name }); return; }
  } catch (e) { if (e && e.name === 'AbortError') return; }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
}
function updateTabBadge() {
  const n = CFG.chars.reduce((s, c) => s + (c.id === CUR ? 0 : unreadOf(c.id)), 0);
  const b = $('#backBadge');
  b.hidden = !n;
  b.textContent = n > 99 ? '99+' : n;
}

/* =========================================================
   채팅방
   ========================================================= */
function openRoom(id) {
  const c = charOf(id);
  if (!c) return;
  showScreen('vChat');
  $('#chatTitle').textContent = c.name;
  setAvatar($('#chatAvatar'), c);
  CUR = id;
  closeSearch();
  rt(id).seen = null;
  render(true);
  loadRoom(id).then(() => { if (CUR === id) { rt(id).seen = null; render(); checkUnanswered(id); checkRinging(id); } }).catch(() => {});
}

function linkify(parent, text, q) {
  const parts = text.split(/(https?:\/\/[^\s]+)/g);
  for (const part of parts) {
    if (/^https?:\/\//.test(part)) {
      const a = document.createElement('a');
      a.href = part; a.target = '_blank'; a.rel = 'noopener';
      a.textContent = part;
      parent.appendChild(a);
    } else if (part) {
      highlight(parent, part, q);
    }
  }
}
function highlight(parent, text, q) {
  if (!q) { parent.appendChild(document.createTextNode(text)); return; }
  const low = text.toLowerCase(), ql = q.toLowerCase();
  let i = 0;
  while (true) {
    const j = low.indexOf(ql, i);
    if (j < 0) { parent.appendChild(document.createTextNode(text.slice(i))); break; }
    if (j > i) parent.appendChild(document.createTextNode(text.slice(i, j)));
    const mk = document.createElement('mark');
    mk.textContent = text.slice(j, j + q.length);
    parent.appendChild(mk);
    i = j + q.length;
  }
}

function callLabel(m) {
  if (m.status === 'live') return '통화 중';
  if (m.status === 'missed') return '부재중 전화';
  if (m.status === 'declined') return '통화 거절';
  if (m.status === 'cancel') return '통화 취소';
  if (m.status === 'noanswer') return '응답 없음';
  return (m.video ? '영상통화 ' : '음성통화 ') + mmss(m.dur || 0);
}
function sideOf(m) {
  if (!m) return null;
  if (m.kind === 'gameEnd') return 'sys';
  if (m.kind === 'call') return m.dir === 'out' ? 'me' : 'char';
  return m.role === 'me' ? 'me' : 'char';
}
const VIDEO_SVG = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><rect x="2.5" y="6" width="13" height="12" rx="2.5"/><path d="M15.5 10.5 21 7.5v9l-5.5-3z"/></svg>';
const PHONE_SVG = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M5 4h3.5l1.5 4.5-2.2 1.4a11 11 0 0 0 6.3 6.3l1.4-2.2L20 15.5V19a1.5 1.5 0 0 1-1.6 1.5C10.6 20 4 13.4 3.5 5.6A1.5 1.5 0 0 1 5 4z"/></svg>';

function render(forceBottom) {
  if (!CUR) return;
  const id = CUR, c = charOf(id), r = rt(id);
  const box = $('#messages');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 140;
  const list = visibleMsgs(id);
  const frag = document.createDocumentFragment();
  const HOUR = 3600000;

  // 읽음 표시는 내 마지막 메시지 밑에
  let lastMe = -1;
  for (let i = list.length - 1; i >= 0; i--) if (list[i].role === 'me') { lastMe = i; break; }
  let receipt = '';
  if (lastMe >= 0) {
    const m = list[lastMe];
    const after = list.slice(lastMe + 1).find((x) => x.role === 'char');
    if (m.pending) receipt = '전송 중…';
    else if (m.ignored) receipt = `<b>읽음</b> ${fmt('time').format(m.ignored)}`;
    else if (after) receipt = `<b>읽음</b> ${fmt('time').format(after.ts)}`;
    else if (r.waiting) receipt = `<b>읽음</b> ${fmt('time').format(Date.now())}`;
    else receipt = '전달됨';
  }

  // 처음 그릴 때 말고, 새로 생긴 말풍선만 아이메시지처럼 톡 올라오게
  const seen = r.seen, seenNow = new Set();
  let popped = false;
  list.forEach((m, i) => {
    const prev = list[i - 1], next = list[i + 1];
    const stamp = !prev || m.ts - prev.ts > HOUR || dayKey(prev.ts) !== dayKey(m.ts);
    if (stamp) {
      const d = document.createElement('div');
      d.className = 'stamp';
      d.innerHTML = `<b>${dayLabel(m.ts)}</b> ${fmt('time').format(m.ts)}`;
      frag.appendChild(d);
    }
    const side = sideOf(m);
    if (side === 'sys') {
      const n = document.createElement('div');
      n.className = 'stamp';
      n.id = 'm-' + m.id;
      n.textContent = m.text;
      frag.appendChild(n);
      return;
    }
    const nextStamp = !next || next.ts - m.ts > HOUR || dayKey(next.ts) !== dayKey(m.ts);
    const tail = nextStamp || sideOf(next) !== side;
    const gap = !stamp && prev && sideOf(prev) !== side;

    const row = document.createElement('div');
    row.id = 'm-' + m.id;
    row.className = `msg ${side}` + (tail ? ' tail' : '') + (gap ? ' gap' : '') + (m.pending ? ' pending' : '');
    if (SRCH.hits[SRCH.idx] === m.id) row.classList.add('hit');

    if (m.replyTo) {
      const q = roomOf(id).messages.find((x) => x.id === m.replyTo);
      if (q) {
        const qd = document.createElement('button');
        qd.type = 'button';
        qd.className = 'quote';
        qd.textContent = previewOf(q);
        qd.onclick = () => jumpTo(q.id);
        row.appendChild(qd);
      }
    }
    if (m.kind === 'sticker') {
      const w = document.createElement('div');
      w.className = 'sticker-msg';
      const img = document.createElement('img');
      img.alt = '';
      setStickerImg(img, m.sid);
      w.appendChild(img);
      row.appendChild(w);
    } else if (m.kind === 'call') {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'bubble call-bubble' + (m.status === 'missed' ? ' missed' : '');
      b.innerHTML = (m.video ? VIDEO_SVG : PHONE_SVG) + '<span></span>';
      b.querySelector('span').textContent = callLabel(m);
      b.onclick = () => { if (justLongPressed(main)) return; (m.status === 'live' && CALL && CALL.callId === m.callId) ? showCallScreen() : openTranscript(id, m.callId); };
      row.appendChild(b);
    } else if (m.kind === 'game') {
      const g = roomOf(id).games[m.gid];
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'game-card';
      const name = gameName(m.game);
      const status = !g ? '' : g.status === 'done'
        ? (g.winner === 'me' ? `${c.myName || '나'} 승리` : `${c.name} 승리`)
        : '진행 중 · 눌러서 하기';
      b.innerHTML = '<img alt=""><div class="game-cap"><b></b><small></small></div>';
      b.querySelector('img').src = Games.thumb(m.game, g ? g.state : Games.newState(m.game), m.gid);
      b.querySelector('b').textContent = name;
      b.querySelector('small').textContent = status;
      b.onclick = () => { if (justLongPressed(main)) return; openGame(id, m.gid); };
      row.appendChild(b);
    } else {
      const b = document.createElement('div');
      b.className = 'bubble';
      linkify(b, m.text || '', SRCH.q);
      row.appendChild(b);
    }
    const main = row.lastChild;
    if (m.react && (m.react.me || m.react.char)) {
      const rx = document.createElement('div');
      rx.className = 'reacts';
      for (const who of ['char', 'me']) {
        if (!m.react[who]) continue;
        const b = document.createElement('span');
        b.className = 'react ' + who;
        b.textContent = m.react[who];
        rx.appendChild(b);
      }
      main.appendChild(rx);
    }
    if ((m.role === 'char' || m.role === 'me') && !m.pending && (!m.kind || m.kind === 'sticker')) {
      onLongPress(main, () => openMsgMenu(id, m.id));
      onSwipeReply(row, () => startReply(id, m.id));
    } else if (m.kind === 'call' && m.status !== 'live') {
      onLongPress(main, () => openDeleteMenu(() => deleteCall(id, m.id)));
    } else if (m.kind === 'game') {
      onLongPress(main, () => openDeleteMenu(() => deleteGame(id, m.id)));
    }
    seenNow.add(m.id);
    if (seen && !seen.has(m.id)) { row.classList.add('pop'); popped = true; }
    if (i === lastMe && receipt) {
      const rc = document.createElement('div');
      rc.className = 'receipt';
      rc.innerHTML = receipt;
      row.appendChild(rc);
    }
    frag.appendChild(row);
  });

  if (r.waiting) {
    const row = document.createElement('div');
    row.className = 'msg char tail gap';
    if (seen && !r.typingOn) { row.classList.add('pop'); popped = true; }
    row.innerHTML = '<div class="bubble typing"><i></i><i></i><i></i></div>';
    frag.appendChild(row);
  }
  if (r.failed) {
    const d = document.createElement('div');
    d.className = 'retry';
    d.innerHTML = '<p></p><button type="button"></button>';
    d.querySelector('p').textContent = r.failed.msg;
    d.querySelector('button').textContent = r.failed.stage === 'idle' ? '답장 받기' : '다시 시도';
    d.querySelector('button').onclick = () => retry(id);
    frag.appendChild(d);
  }

  r.seen = seenNow;
  r.typingOn = !!r.waiting;
  const prevTop = box.scrollTop;
  box.innerHTML = '';
  box.appendChild(frag);
  if (SRCH.idx >= 0) {
    const el = document.getElementById('m-' + SRCH.hits[SRCH.idx]);
    if (el) el.scrollIntoView({ block: 'center' });
  } else if (popped && (forceBottom || nearBottom)) {
    box.scrollTop = prevTop;
    box.scrollTo({ top: box.scrollHeight, behavior: 'smooth' });
  } else if (forceBottom || nearBottom) box.scrollTop = box.scrollHeight;

  const last = list[list.length - 1];
  if (last && document.visibilityState === 'visible') store.set('read:' + id, String(last.ts));
  $('#chatCallBtn').classList.toggle('live', !!(CALL && CALL.roomId === id));
  updateTabBadge();
}

/* ---------- 꾹 누르면: 수정 · 삭제 ---------- */
function onLongPress(el, fn) {
  let t = null, sx = 0, sy = 0;
  const cancel = () => { clearTimeout(t); t = null; };
  el.addEventListener('touchstart', (e) => {
    const p = e.touches[0]; sx = p.clientX; sy = p.clientY;
    t = setTimeout(() => { t = null; el._lp = Date.now(); if (navigator.vibrate) navigator.vibrate(10); fn(); }, 450);
  }, { passive: true });
  el.addEventListener('touchmove', (e) => { const p = e.touches[0]; if (Math.abs(p.clientX - sx) + Math.abs(p.clientY - sy) > 10) cancel(); }, { passive: true });
  el.addEventListener('touchend', cancel);
  el.addEventListener('touchcancel', cancel);
  el.addEventListener('contextmenu', (e) => { e.preventDefault(); cancel(); fn(); });
}
const justLongPressed = (el) => !!el._lp && Date.now() - el._lp < 800;
// 통화 기록(취소·부재중·거절·통화) 지우기 — 그 통화 안에서 한 말도 같이 지움
function openDeleteMenu(onDelete) {
  const s = openSheet();
  const g = document.createElement('div');
  g.className = 'group action-group';
  const del = document.createElement('button');
  del.type = 'button';
  del.className = 'cell link center-cell danger';
  del.textContent = '삭제';
  del.onclick = onDelete;
  g.appendChild(del);
  s.appendChild(g);
  const c = document.createElement('div');
  c.className = 'group action-group';
  const cb = document.createElement('button');
  cb.type = 'button';
  cb.className = 'cell link center-cell bold';
  cb.textContent = '취소';
  cb.onclick = closeSheet;
  c.appendChild(cb);
  s.appendChild(c);
}
// 게임 카드 지우기 (끝난 게임이든 하던 게임이든)
async function deleteGame(id, mid) {
  closeSheet();
  const room = roomOf(id);
  const msg = room.messages.find((x) => x.id === mid);
  if (!msg) return;
  const gid = msg.gid;
  touched(id, [mid, 'game:' + gid]);
  room.messages = room.messages.filter((x) => x.id !== mid && !(gid && x.gid === gid));
  if (gid) delete room.games[gid];
  if (CUR === id) render();
  try {
    await saveRoom(id, (o) => {
      if (!o.messages.some((y) => y.id === mid)) return false;
      o.messages = o.messages.filter((y) => y.id !== mid && !(gid && y.gid === gid));
      if (gid && o.games) delete o.games[gid];
      markDirty(o, msg.ts);
    }, 'game: 삭제');
    if (CUR === id) render();
  } catch (e) { toast('지우지 못했어요 · ' + e.message); }
}
async function deleteCall(id, mid) {
  closeSheet();
  const room = roomOf(id);
  const rec = room.messages.find((x) => x.id === mid);
  if (!rec) return;
  const cid = rec.callId;
  touched(id, [mid, 'call:' + cid]);
  const gone = (x) => x.id === mid || (cid && x.callId === cid);
  room.messages = room.messages.filter((x) => !gone(x));
  if (CUR === id) render();
  try {
    await saveRoom(id, (o) => {
      const x = o.messages.find((y) => y.id === mid);
      if (!x) return false;
      const talked = o.messages.some((y) => cid && y.callId === cid && y.kind !== 'call');
      o.messages = o.messages.filter((y) => !(y.id === mid || (cid && y.callId === cid)));
      if (talked) markDirty(o, x.ts);
    }, 'chat: 통화 기록 삭제');
    if (CUR === id) render();
  } catch (e) { toast('지우지 못했어요 · ' + e.message); }
}
function openMsgMenu(id, mid) {
  const m = roomOf(id).messages.find((x) => x.id === mid);
  if (!m) return;
  const s = openSheet();
  const rx = document.createElement('div');
  rx.className = 'react-pick';
  const mine = m.react && m.react.me;
  for (const e of REACTIONS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = e;
    if (mine === e) b.className = 'on';
    b.onclick = () => setReaction(id, mid, mine === e ? null : e);
    rx.appendChild(b);
  }
  s.appendChild(rx);
  const g = document.createElement('div');
  g.className = 'group action-group';
  const add = (label, fn, cls) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'cell link center-cell' + (cls ? ' ' + cls : '');
    b.textContent = label;
    b.onclick = fn;
    g.appendChild(b);
  };
  add('답장', () => { closeSheet(); startReply(id, mid); });
  if (!m.kind) add('수정', () => editMsg(id, mid));
  add('삭제', () => deleteMsg(id, mid), 'danger');
  s.appendChild(g);
  const c = document.createElement('div');
  c.className = 'group action-group';
  const cb = document.createElement('button');
  cb.type = 'button';
  cb.className = 'cell link center-cell bold';
  cb.textContent = '취소';
  cb.onclick = closeSheet;
  c.appendChild(cb);
  s.appendChild(c);
}
const REACTIONS = ['❤️', '👍', '👎', 'ㅋㅋ', '‼️', '❓'];
async function setReaction(id, mid, emoji) {
  closeSheet();
  const m = roomOf(id).messages.find((x) => x.id === mid);
  if (!m) return;
  m.react = Object.assign({}, m.react, { me: emoji || undefined });
  if (!emoji) delete m.react.me;
  render();
  try {
    await saveRoom(id, (o) => {
      const x = o.messages.find((y) => y.id === mid);
      if (!x) return false;
      x.react = Object.assign({}, x.react);
      if (emoji) x.react.me = emoji; else delete x.react.me;
    }, 'chat: 반응');
  } catch (e) { toast('저장하지 못했어요 · ' + e.message); }
}

/* ---------- 답장 (인용) ---------- */
let REPLY = null;
function startReply(id, mid) {
  const m = roomOf(id).messages.find((x) => x.id === mid);
  if (!m || CUR !== id) return;
  REPLY = { id, mid };
  const c = charOf(id);
  $('#replyWho').textContent = m.role === 'me' ? '나에게 답장' : `${c.name}에게 답장`;
  $('#replyText').textContent = previewOf(m);
  $('#replyBar').hidden = false;
  $('#input').focus();
}
function cancelReply() { REPLY = null; $('#replyBar').hidden = true; }
function jumpTo(mid) {
  const el = document.getElementById('m-' + mid);
  if (!el) return;
  el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  el.classList.add('flash');
  setTimeout(() => el.classList.remove('flash'), 1200);
}
function onSwipeReply(row, fn) {
  let sx = 0, sy = 0, dx = 0, on = false, locked = false;
  row.addEventListener('touchstart', (e) => { const p = e.touches[0]; sx = p.clientX; sy = p.clientY; dx = 0; on = true; locked = false; }, { passive: true });
  row.addEventListener('touchmove', (e) => {
    if (!on) return;
    const p = e.touches[0];
    const mx = p.clientX - sx, my = p.clientY - sy;
    if (!locked) {
      if (Math.abs(my) > 10 && Math.abs(my) > Math.abs(mx)) { on = false; return; }
      if (mx > 10) locked = true; else return;
    }
    dx = Math.max(0, Math.min(70, mx));
    row.style.transform = `translateX(${dx}px)`;
  }, { passive: true });
  const end = () => {
    if (!on) return;
    on = false;
    row.style.transition = 'transform .2s';
    row.style.transform = '';
    setTimeout(() => { row.style.transition = ''; }, 220);
    if (dx > 50) { if (navigator.vibrate) navigator.vibrate(8); fn(); }
  };
  row.addEventListener('touchend', end);
  row.addEventListener('touchcancel', end);
}

// 고치거나 지운 날짜는 기억 요약을 다시 만들게 표시
function dayKeyOf(ts) {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: (CFG && CFG.timezone) || 'Asia/Seoul', year: '2-digit', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date(ts)).reduce((o, x) => (o[x.type] = x.value, o), {});
  return `${p.year}.${p.month}.${p.day}`;
}
function markDirty(o, ts) {
  o.memory = o.memory || {};
  const d = dayKeyOf(ts);
  const list = o.memory.dirty || [];
  if (!list.includes(d)) list.push(d);
  o.memory.dirty = list;
}
function splitEdit(m, text) {
  const lines = text.split('\n').map((x) => x.trim()).filter(Boolean);
  const extra = lines.slice(1).map((t, i) => {
    const x = { id: uid(), role: m.role, text: t, ts: m.ts + i + 1, edited: true };
    if (m.callId) x.callId = m.callId;
    return x;
  });
  return { first: lines[0], extra };
}
function editMsg(id, mid, after) {
  const m = roomOf(id).messages.find((x) => x.id === mid);
  if (!m) return;
  const s = openSheet();
  s.innerHTML = `<div class="sheet-title">${m.callId ? '통화 내용 수정' : '문자 수정'}</div>`;
  const g = document.createElement('div');
  g.className = 'group';
  const ta = document.createElement('textarea');
  ta.className = 'cell-area';
  ta.rows = 4;
  ta.value = m.text || '';
  g.appendChild(ta);
  s.appendChild(g);
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'big-btn';
  b.textContent = '저장';
  const redraw = () => { if (CUR === id) render(); if (after) after(); };
  b.onclick = async () => {
    const text = ta.value.trim();
    if (!text) return;
    const { first, extra } = splitEdit(m, text);
    const room = roomOf(id);
    m.text = first; m.edited = true;
    room.messages.splice(room.messages.indexOf(m) + 1, 0, ...extra);
    touched(id);
    closeSheet();
    redraw();
    try {
      await saveRoom(id, (o) => {
        const k = o.messages.findIndex((y) => y.id === mid);
        if (k < 0) return false;
        o.messages[k].text = first; o.messages[k].edited = true;
        o.messages.splice(k + 1, 0, ...extra);
        markDirty(o, o.messages[k].ts);
      }, 'chat: 문자 수정');
      redraw();
    } catch (e) { toast('저장하지 못했어요 · ' + e.message); }
  };
  s.appendChild(b);
  setTimeout(() => ta.focus(), 50);
}
async function deleteMsg(id, mid, after) {
  closeSheet();
  const room = roomOf(id);
  room.messages = room.messages.filter((x) => x.id !== mid);
  touched(id, [mid]);
  const redraw = () => { if (CUR === id) render(); if (after) after(); };
  redraw();
  try {
    await saveRoom(id, (o) => {
      const x = o.messages.find((y) => y.id === mid);
      if (!x) return false;
      o.messages = o.messages.filter((y) => y.id !== mid);
      markDirty(o, x.ts);
    }, 'chat: 문자 삭제');
    redraw();
  } catch (e) { toast('지우지 못했어요 · ' + e.message); }
}

/* ---------- 보내기 ---------- */
function onSend() {
  const input = $('#input');
  const text = input.value.replace(/\s+$/, '');
  if (!text.trim() || !CUR) return;
  input.value = '';
  autosize();
  const lines = text.split('\n').map((x) => x.trim()).filter(Boolean);
  const now = Date.now();
  const replyTo = REPLY && REPLY.id === CUR ? REPLY.mid : null;
  cancelReply();
  lines.forEach((t, i) => {
    const m = { id: uid(), role: 'me', text: t, ts: now + i, pending: true };
    if (i === 0 && replyTo) m.replyTo = replyTo;
    queueMsg(CUR, m);
  });
}
function queueMsg(id, m) {
  const r = rt(id);
  r.outbox.push(m);
  if (r.failed && r.failed.stage !== 'send') r.failed = null;
  render(true);
  scheduleFlush(id);
}
// 마지막으로 보내거나 글자를 친 뒤 몇 초 동안 가만히 있으면 그때 한꺼번에 넘긴다
function batchDelay() { return 1200; }
function scheduleFlush(id) {
  const r = rt(id);
  clearTimeout(r.timer);
  r.timer = setTimeout(() => flush(id), batchDelay());
}
function onTyping() {
  if (!CUR) return;
  const r = rt(CUR);
  if (r.outbox.length && !r.busy) scheduleFlush(CUR);
  if (r.replyWait) waitThenReply(CUR);
}
// 게임이 끝난 뒤: 10초 동안 내가 아무것도 안 치면 그때 답장을 받는다. 치다가 멈추면 거기서 다시 10초.
function waitThenReply(id) {
  const r = rt(id);
  clearTimeout(r.replyWait);
  r.replyWait = setTimeout(() => {
    r.replyWait = null;
    if (r.busy || r.outbox.length) return;          // 그새 메시지를 보냈으면 그쪽에서 같이 답장받음
    r.busy = true;
    askReply(id).finally(() => { r.busy = false; rerender(id); });
  }, 10000);
}

async function flush(id) {
  const r = rt(id);
  if (r.busy || !r.outbox.length) return;
  clearTimeout(r.replyWait); r.replyWait = null;
  r.busy = true;
  r.failed = null;
  const batch = r.outbox.slice();
  let ok = false;
  try {
    const msgs = batch.map(({ pending, ...m }) => m);
    await saveRoom(id, (obj) => {
      const ids = new Set(obj.messages.map((m) => m.id));
      for (const m of msgs) if (!ids.has(m.id)) obj.messages.push(m);
    }, 'chat: 메시지');
    r.outbox = r.outbox.filter((m) => !batch.includes(m));
    ok = true;
  } catch (e) {
    r.failed = { stage: 'send', msg: '보내지 못했어요 · ' + e.message };
  }
  rerender(id);
  if (ok) await askReply(id);
  r.busy = false;
  rerender(id);
  if (r.outbox.length && !r.failed) { clearTimeout(r.timer); r.timer = setTimeout(() => flush(id), 1500); }
}

function lastIsChar(id) { return answeredIn(roomOf(id)); }
function answeredIn(room) {
  const ms = room.messages.filter((m) => !m.callId);
  const last = ms[ms.length - 1];
  return !!last && (last.role === 'char' || !!last.ignored || !!(last.react && last.react.char) || !!room.pendingWake);
}
// 답이 방 파일에 올라왔는지 직접 확인
function roomWatcher(id, test) {
  return async () => {
    const f = await readFile(roomPath(id));
    if (!f || !f.obj || !Array.isArray(f.obj.messages) || !test(f.obj)) return false;
    return true;
  };
}

async function askReply(id) {
  const r = rt(id);
  r.waiting = true; r.failed = null;
  rerender(id, true);
  const before = new Set(roomOf(id).messages.map((m) => m.id));
  let got = false;
  try {
    const run = await runJob('chat', id, roomWatcher(id, answeredIn));
    await loadRoom(id);
    if (!lastIsChar(id)) {
      throw new Error(run.conclusion !== 'success'
        ? `답장 작업이 실패했어요 (${run.conclusion}). 저장소 Actions 탭에서 확인하세요.`
        : '답장이 오지 않았어요');
    }
    got = true;
  } catch (e) {
    r.failed = { stage: 'reply', msg: e.message };
  } finally {
    r.waiting = false;
  }
  if (got) await dripNew(id, before);
}

async function retry(id) {
  const r = rt(id);
  if (r.busy) return;
  r.failed = null;
  if (r.outbox.length) { flush(id); return; }
  r.busy = true;
  await askReply(id);
  r.busy = false;
  rerender(id);
}

function rerender(id, bottom) {
  if (CUR === id) render(bottom);
  else if (!$('#vRooms').hidden) renderRooms();
  else updateTabBadge();
}

// 열었는데 마지막이 내 말이면: 작업이 돌고 있으면 기다리고, 아니면 답장 받기 버튼
async function checkUnanswered(id) {
  const r = rt(id);
  if (r.busy || r.outbox.length) return;
  const ms = roomOf(id).messages.filter((m) => !m.callId);
  const last = ms[ms.length - 1];
  if (!last || last.role === 'char' || last.ignored || (last.react && last.react.char) || roomOf(id).pendingWake) {
    if (r.failed && r.failed.stage === 'idle') { r.failed = null; rerender(id); }
    return;
  }
  r.busy = true;
  try {
    const runs = await latestRun();
    const run = runs.find((x) => x.display_title && x.display_title.startsWith('chat ') && x.status !== 'completed');
    if (run) {
      r.waiting = true; rerender(id, true);
      const before = new Set(roomOf(id).messages.map((m) => m.id));
      await waitForRun(null, run.id);
      await loadRoom(id);
      r.waiting = false;
      await dripNew(id, before);
    }
    if (!lastIsChar(id)) r.failed = { stage: 'idle', msg: '아직 답장이 없어요' };
  } catch (e) {
    r.waiting = false;
    r.failed = { stage: 'idle', msg: e.message };
  } finally {
    r.busy = false;
    rerender(id, true);
  }
}

async function refreshOnReturn() {
  if (!CFG || !G.key) return;
  try {
    if (CUR && !rt(CUR).busy) {
      await loadRoom(CUR);
      render();
      checkUnanswered(CUR);
    } else if (!$('#vRooms').hidden) {
      await Promise.all(CFG.chars.map((c) => (rt(c.id).busy ? null : loadRoom(c.id).catch(() => {}))));
      if (!$('#vRooms').hidden) renderRooms(); else updateTabBadge();
    }
    checkAllRinging();
  } catch {}
}

/* =========================================================
   검색
   ========================================================= */
function openSearch() {
  $('#searchBar').hidden = false;
  $('#searchInput').value = SRCH.q;
  $('#searchInput').focus();
}
function closeSearch() {
  $('#searchBar').hidden = true;
  SRCH.q = ''; SRCH.hits = []; SRCH.idx = -1;
  $('#searchCount').textContent = '';
  if (CUR) render(true);
}
function runSearch() {
  const q = $('#searchInput').value.trim();
  SRCH.q = q;
  if (!q) { SRCH.hits = []; SRCH.idx = -1; $('#searchCount').textContent = ''; render(true); return; }
  const ql = q.toLowerCase();
  SRCH.hits = visibleMsgs(CUR).filter((m) => !m.kind && (m.text || '').toLowerCase().includes(ql)).map((m) => m.id);
  SRCH.idx = SRCH.hits.length - 1;
  updateSearch();
}
function moveSearch(d) {
  if (!SRCH.hits.length) return;
  SRCH.idx = (SRCH.idx + d + SRCH.hits.length) % SRCH.hits.length;
  updateSearch();
}
function updateSearch() {
  $('#searchCount').textContent = SRCH.hits.length ? `${SRCH.idx + 1}/${SRCH.hits.length}` : '0';
  render();
}

/* =========================================================
   이모티콘
   ========================================================= */
const stkURL = new Map();
let idbP = null;
function idb() {
  if (idbP) return idbP;
  idbP = new Promise((res) => {
    try {
      const rq = indexedDB.open('yuri-stickers', 1);
      rq.onupgradeneeded = () => rq.result.createObjectStore('s');
      rq.onsuccess = () => res(rq.result);
      rq.onerror = () => res(null);
    } catch { res(null); }
  });
  return idbP;
}
async function idbGet(k) {
  const db = await idb(); if (!db) return null;
  return new Promise((res) => { try { const q = db.transaction('s').objectStore('s').get(k); q.onsuccess = () => res(q.result || null); q.onerror = () => res(null); } catch { res(null); } });
}
async function idbPut(k, v) {
  const db = await idb(); if (!db) return;
  try { db.transaction('s', 'readwrite').objectStore('s').put(v, k); } catch {}
}
const stkLoading = new Map();
function stickerURL(sid) {
  if (stkURL.has(sid)) return Promise.resolve(stkURL.get(sid));
  if (stkLoading.has(sid)) return stkLoading.get(sid);
  const p = (async () => {
    let rec = await idbGet(sid);
    if (!rec) {
      const f = await readFile(stickerPath(sid));
      if (!f) return '';
      rec = f.obj;
      idbPut(sid, rec);
    }
    const url = URL.createObjectURL(new Blob([b64ToBytes(rec.data)], { type: rec.mime || 'image/png' }));
    stkURL.set(sid, url);
    return url;
  })().catch(() => '').finally(() => stkLoading.delete(sid));
  stkLoading.set(sid, p);
  return p;
}
function setStickerImg(img, sid) {
  if (stkURL.has(sid)) { img.src = stkURL.get(sid); return; }
  stickerURL(sid).then((u) => { if (u) img.src = u; });
}

function toggleStickerPanel() {
  const p = $('#stickerPanel');
  if (!p.hidden) { p.hidden = true; return; }
  p.innerHTML = '';
  if (!STK.items.length) {
    p.innerHTML = '<p class="hint center">아직 이모티콘이 없어요. 설정 → 이모티콘 관리에서 추가해요.</p>';
  } else {
    const grid = document.createElement('div');
    grid.className = 'stk-grid';
    for (const s of STK.items) {
      const b = document.createElement('button');
      b.type = 'button';
      const img = document.createElement('img');
      img.alt = s.name || '';
      setStickerImg(img, s.id);
      b.appendChild(img);
      b.onclick = () => {
        if (!CUR) return;
        queueMsg(CUR, { id: uid(), role: 'me', kind: 'sticker', sid: s.id, text: `(이모티콘: ${s.name || '이모티콘'})`, ts: Date.now(), pending: true });
        p.hidden = true;
      };
      grid.appendChild(b);
    }
    p.appendChild(grid);
  }
  p.hidden = false;
  $('#messages').scrollTop = $('#messages').scrollHeight;
}

/* ---------- 이모티콘 관리 ---------- */
function openStickers() {
  renderStickerManage();
  showScreen('vStickers');
}
function renderStickerManage() {
  const g = $('#stkGrid');
  g.innerHTML = '';
  for (const s of STK.items) {
    const cell = document.createElement('div');
    cell.className = 'stk-cell';
    const img = document.createElement('img');
    img.alt = '';
    setStickerImg(img, s.id);
    const inp = document.createElement('input');
    inp.type = 'text';
    inp.value = s.name || '';
    inp.placeholder = '이름';
    inp.onchange = () => renameSticker(s.id, inp.value.trim());
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'stk-del';
    del.textContent = '×';
    del.onclick = () => deleteSticker(s.id);
    cell.append(img, inp, del);
    g.appendChild(cell);
  }
}
function stkMsg(t) { $('#stkMsg').textContent = t; $('#stkMsg').hidden = !t; }

function fileToSticker(file) {
  return new Promise((res, rej) => {
    const isGif = file.type === 'image/gif';
    if (isGif && file.size < 500 * 1024) {
      const fr = new FileReader();
      fr.onload = () => res({ mime: 'image/gif', data: fr.result.split(',')[1] });
      fr.onerror = rej;
      fr.readAsDataURL(file);
      return;
    }
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const max = 240;
      const k = Math.min(1, max / Math.max(img.width, img.height));
      const cv = document.createElement('canvas');
      cv.width = Math.round(img.width * k);
      cv.height = Math.round(img.height * k);
      cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
      URL.revokeObjectURL(url);
      res({ mime: 'image/png', data: cv.toDataURL('image/png').split(',')[1] });
    };
    img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('사진을 열 수 없어요')); };
    img.src = url;
  });
}
async function addStickers(files) {
  if (!files.length) return;
  stkMsg(`${files.length}개 올리는 중…`);
  try {
    const added = [];
    const out = [];
    for (const f of files) {
      const rec = await fileToSticker(f);
      const id = 's' + uid();
      out.push({ path: stickerPath(id), obj: rec });
      added.push({ id, name: '', mime: rec.mime });
      idbPut(id, rec);
    }
    const cur = await readFile(STICKERS_PATH);
    const next = cur && Array.isArray(cur.obj.items) ? cur.obj : emptyStickers();
    next.items.push(...added);
    out.push({ path: STICKERS_PATH, obj: next });
    await commitFiles(out, `stickers: ${added.length}개 추가`);
    STK = next;
    renderStickerManage();
    stkMsg(`${added.length}개 추가했어요`);
  } catch (e) {
    stkMsg('올리지 못했어요 · ' + e.message);
  }
}
async function renameSticker(id, name) {
  try {
    const r = await updateFile(STICKERS_PATH, (o) => {
      if (!Array.isArray(o.items)) o.items = [];
      const s = o.items.find((x) => x.id === id);
      if (!s) return false;
      s.name = name;
    }, 'stickers: 이름', emptyStickers);
    STK = r.obj;
  } catch (e) { stkMsg('저장 못 했어요 · ' + e.message); }
}
async function deleteSticker(id) {
  if (!confirm('이 이모티콘을 지울까요?')) return;
  try {
    const cur = await readFile(STICKERS_PATH);
    const next = cur ? cur.obj : emptyStickers();
    next.items = (next.items || []).filter((x) => x.id !== id);
    await commitFiles([{ path: STICKERS_PATH, obj: next }, { path: stickerPath(id), remove: true }], 'stickers: 삭제');
    STK = next;
    renderStickerManage();
  } catch (e) { stkMsg('지우지 못했어요 · ' + e.message); }
}
async function nameStickersWithAI() {
  if (!STK.items.some((s) => !s.name)) { stkMsg('이름 빈 이모티콘이 없어요'); return; }
  const btn = $('#stkName');
  btn.disabled = true;
  stkMsg('AI가 이모티콘을 보는 중… (1~2분)');
  try {
    const run = await runJob('stickers', '');
    const st = await readFile(STICKERS_PATH);
    if (st) STK = st.obj;
    renderStickerManage();
    stkMsg(run.conclusion === 'success' ? '이름을 채웠어요. 마음에 안 들면 고쳐요.' : '실패했어요. Actions 탭에서 확인하세요.');
  } catch (e) { stkMsg(e.message); }
  finally { btn.disabled = false; }
}

/* =========================================================
   게임
   ========================================================= */
function openGameMenu() {
  if (!CUR) return;
  const s = openSheet();
  s.classList.add('game-sheet');
  s.innerHTML = '<div class="game-sheet-head"><span class="game-sheet-icon"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><rect x="3" y="7" width="18" height="11" rx="5"/><path d="M8 11v3M6.5 12.5h3"/><circle cx="15.5" cy="11.5" r=".9" fill="currentColor"/><circle cx="17.5" cy="13.5" r=".9" fill="currentColor"/></svg></span><b>게임</b></div>';
  const grid = document.createElement('div');
  grid.className = 'game-grid';
  for (const [type, label] of GAMES) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'game-tile';
    b.innerHTML = '<img alt=""><span></span>';
    b.querySelector('img').src = Games.thumb(type, Games.newState(type), 'tile-' + type);
    b.querySelector('span').textContent = label;
    b.onclick = () => { closeSheet(); sendGame(CUR, type); };
    grid.appendChild(b);
  }
  s.appendChild(grid);
}
async function sendGame(id, type) {
  const gid = 'g' + uid();
  const label = gameName(type);
  const msg = { id: uid(), role: 'me', kind: 'game', game: type, gid, text: `(${label} 게임 신청)`, ts: Date.now() };
  const game = { type, status: 'playing', state: Games.newState(type), winner: null };
  roomOf(id).messages.push(msg);
  roomOf(id).games[gid] = game;
  render(true);
  openGame(id, gid);
  try {
    await saveRoom(id, (o) => { if (!o.messages.some((m) => m.id === msg.id)) o.messages.push(msg); o.games[gid] = game; }, 'game: 시작');
    const r = rt(id);
    if (!r.busy) { r.busy = true; askReply(id).finally(() => { r.busy = false; rerender(id); }); }
  } catch (e) { toast('게임을 저장하지 못했어요 · ' + e.message); }
}
function openGame(id, gid) {
  const g = roomOf(id).games[gid];
  if (!g) { toast('게임 정보를 찾을 수 없어요'); return; }
  if (!Games.fits(g.type, g.state)) { g.state = Games.newState(g.type); g.status = 'playing'; g.winner = null; }
  const c = charOf(id);
  $('#gameScreen').hidden = false;
  $('#gameTitle').textContent = gameName(g.type) + ' · ' + c.name;
  Games.open({
    type: g.type,
    state: g.state,
    done: g.status === 'done',
    myName: c.myName || '나',
    charName: c.name,
    area: $('#gameArea'), status: $('#gameStatus'), controls: $('#gameControls'),
    onSave: (state) => {
      g.state = state;
      saveRoom(id, (o) => { if (!o.games[gid] || o.games[gid].status === 'done') return false; o.games[gid].state = state; }, 'game: 진행').catch(() => {});
    },
    onEnd: (winner, state) => {
      g.state = state; g.status = 'done'; g.winner = winner;
      const label = gameName(g.type);
      const text = `${label} · ${winner === 'me' ? (c.myName || '나') : c.name} 승리`;
      const note = { id: uid(), role: 'sys', kind: 'gameEnd', gid, text, winner, ts: Date.now() };
      roomOf(id).messages.push(note);
      saveRoom(id, (o) => {
        o.games[gid] = Object.assign(o.games[gid] || {}, { type: g.type, state, status: 'done', winner });
        if (!o.messages.some((m) => m.id === note.id)) o.messages.push(note);
      }, 'game: 끝').then(() => {
        waitThenReply(id);
      }).catch((e) => toast('결과를 저장하지 못했어요 · ' + e.message));
    }
  });
}
function closeGame() {
  Games.close();
  $('#gameScreen').hidden = true;
  if (CUR) render();
}

/* =========================================================
   전화
   ========================================================= */
function callLines(id, callId) {
  return roomOf(id).messages.filter((m) => m.callId === callId && m.kind !== 'call');
}
function openTranscript(id, callId) {
  const c = charOf(id);
  const lines = callLines(id, callId);
  const s = openSheet();
  s.innerHTML = '<div class="sheet-title">통화 내용</div>';
  if (!lines.length) { s.insertAdjacentHTML('beforeend', '<p class="hint center">주고받은 말이 없어요</p>'); return; }
  const box = document.createElement('div');
  box.className = 'transcript';
  const rec = roomOf(id).messages.find((m) => m.kind === 'call' && m.callId === callId);
  for (const l of lines) {
    const d = lineEl(l, c, 'tline', rec && rec.video);
    if (!d) continue;
    onLongPress(d, () => openLineMenu(id, l.id, () => openTranscript(id, callId)));
    box.appendChild(d);
  }
  s.appendChild(box);
}
function openLineMenu(id, mid, after) {
  const m = roomOf(id).messages.find((x) => x.id === mid);
  if (!m) return;
  const s = openSheet();
  const g = document.createElement('div');
  g.className = 'group action-group';
  const add = (label, fn, cls) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'cell link center-cell' + (cls ? ' ' + cls : '');
    b.textContent = label;
    b.onclick = fn;
    g.appendChild(b);
  };
  add('수정', () => editMsg(id, mid, after));
  add('삭제', () => deleteMsg(id, mid, after), 'danger');
  s.appendChild(g);
  const c = document.createElement('div');
  c.className = 'group action-group';
  const cb = document.createElement('button');
  cb.type = 'button';
  cb.className = 'cell link center-cell bold';
  cb.textContent = '취소';
  cb.onclick = after ? () => { closeSheet(); after(); } : closeSheet;
  c.appendChild(cb);
  s.appendChild(c);
}

// 통화 한 줄. 영상통화에서는 내 (괄호)는 숨기고, 캐릭터 (괄호)는 행동 묘사로 따로 보여준다
function lineEl(l, c, cls, video) {
  const d = document.createElement('div');
  d.className = cls + ' ' + l.role;
  const who = document.createElement('small');
  who.textContent = l.role === 'me' ? (c.myName || '나') : c.name;
  d.appendChild(who);
  if (!video) {
    const p = document.createElement('p');
    p.textContent = l.text;
    d.appendChild(p);
    return d;
  }
  if (l.role === 'me') {
    const t = (l.text || '').replace(/\([^)]*\)|（[^）]*）/g, '').replace(/\s{2,}/g, ' ').trim();
    if (!t) return null;
    const p = document.createElement('p');
    p.textContent = t;
    d.appendChild(p);
    return d;
  }
  for (const part of (l.text || '').split(/(\([^)]*\)|（[^）]*）)/)) {
    const t = part.trim();
    if (!t) continue;
    const p = document.createElement('p');
    if (/^[(（]/.test(t)) { p.className = 'act'; p.textContent = t.slice(1, -1).trim(); }
    else p.textContent = t;
    d.appendChild(p);
  }
  return d;
}

async function startCall(id, video) {
  if (CALL) { showCallScreen(); return; }
  const callId = 'k' + uid();
  const rec = { id: uid(), role: 'sys', kind: 'call', callId, dir: 'out', status: 'live', ts: Date.now() };
  if (video) rec.video = true;
  CALL = { roomId: id, callId, recId: rec.id, video: !!video, connectedAt: 0, outbox: [], busy: false, waiting: true, timer: null, tick: null };
  roomOf(id).messages.push(rec);
  showCallScreen();
  try {
    await saveRoom(id, (o) => { o.messages.push(rec); }, 'call: 걸기');
    await callReply();
  } catch (e) {
    toast('전화를 걸지 못했어요 · ' + e.message);
  }
}

function showCallScreen() {
  if (!CALL) return;
  const c = charOf(CALL.roomId);
  $('#callAvatar').replaceWith(Object.assign(avatarEl(c, 'call-av'), { id: 'callAvatar' }));
  $('#callBg').style.backgroundImage = c.avatar ? `url("${c.avatar}")` : '';
  $('#callName').textContent = c.name;
  $('#callScreen').classList.toggle('video', !!CALL.video);
  $('#callScreen').hidden = false;
  $('#callMic').hidden = !SpeechRec;
  clearInterval(CALL.tick);
  CALL.tick = setInterval(updateCallTime, 1000);
  updateCallTime();
  renderCall();
}
function updateCallTime() {
  if (!CALL) return;
  $('#callTime').textContent = CALL.connectedAt ? mmss((Date.now() - CALL.connectedAt) / 1000) : '연결 중…';
}
function renderCall() {
  if (!CALL) return;
  const c = charOf(CALL.roomId);
  const box = $('#callLines');
  box.innerHTML = '';
  const lines = callLines(CALL.roomId, CALL.callId).concat(CALL.outbox);
  for (const l of lines) {
    const d = lineEl(l, c, 'cl', CALL.video);
    if (!d) continue;
    if (!CALL.outbox.includes(l)) onLongPress(d, () => openLineMenu(CALL.roomId, l.id, renderCall));
    box.appendChild(d);
  }
  if (CALL.waiting) {
    const d = document.createElement('div');
    d.className = 'cl char';
    d.innerHTML = '<div class="typing dark"><i></i><i></i><i></i></div>';
    box.appendChild(d);
  }
  if (CALL.failed) {
    const d = document.createElement('div');
    d.className = 'retry';
    d.innerHTML = '<p></p><button type="button">다시 시도</button>';
    d.querySelector('p').textContent = CALL.failed;
    d.querySelector('button').onclick = () => { CALL.failed = null; CALL.outbox.length ? flushCall() : callReply(); };
    box.appendChild(d);
  }
  box.scrollTop = box.scrollHeight;
  if (!CALL.connectedAt && lines.some((l) => l.role === 'char')) { CALL.connectedAt = Date.now(); updateCallTime(); }
}
async function callReply() {
  if (!CALL) return;
  const call = CALL;
  call.waiting = true; call.failed = null;
  renderCall();
  try {
    const run = await runJob('call', call.roomId, roomWatcher(call.roomId, (o) => {
      const rec = o.messages.find((m) => m.kind === 'call' && m.callId === call.callId);
      if (rec && rec.status === 'noanswer') return true;
      const ls = o.messages.filter((m) => m.callId === call.callId && m.kind !== 'call');
      return ls.length > 0 && ls[ls.length - 1].role === 'char';
    }));
    await loadRoom(call.roomId);
    const rec = roomOf(call.roomId).messages.find((m) => m.kind === 'call' && m.callId === call.callId);
    if (rec && rec.status === 'noanswer') {
      if (CALL === call) {
        CALL = null;
        clearInterval(call.tick);
        clearTimeout(call.timer);
        $('#callScreen').hidden = true;
        toast(`${charOf(call.roomId).name}이(가) 받지 않아요`);
        if (CUR) render(true);
      }
      return;
    }
    if (run.conclusion !== 'success') throw new Error('통화 답이 실패했어요 (Actions 탭 확인)');
  } catch (e) {
    call.failed = e.message;
  } finally {
    call.waiting = false;
    if (CALL === call) renderCall();
  }
}
function callAutosize() {
  const t = $('#callText');
  t.style.height = 'auto';
  t.style.height = Math.min(t.scrollHeight, 96) + 'px';
}
function sendCallLine() {
  if (!CALL) return;
  const inp = $('#callText');
  const lines = inp.value.split('\n').map((x) => x.trim()).filter(Boolean);
  if (!lines.length) return;
  inp.value = '';
  callAutosize();
  const now = Date.now();
  lines.forEach((text, i) => CALL.outbox.push({ id: uid(), role: 'me', text, ts: now + i, callId: CALL.callId }));
  renderCall();
  clearTimeout(CALL.timer);
  CALL.timer = setTimeout(flushCall, 1500);
}
async function flushCall() {
  const call = CALL;
  if (!call || call.busy || !call.outbox.length) return;
  call.busy = true;
  const batch = call.outbox.slice();
  try {
    await saveRoom(call.roomId, (o) => {
      const ids = new Set(o.messages.map((m) => m.id));
      for (const m of batch) if (!ids.has(m.id)) o.messages.push(m);
    }, 'call: 말');
    call.outbox = call.outbox.filter((m) => !batch.includes(m));
    if (CALL === call) await callReply();
  } catch (e) {
    call.failed = '보내지 못했어요 · ' + e.message;
    renderCall();
  } finally {
    call.busy = false;
    if (CALL === call && call.outbox.length) { clearTimeout(call.timer); call.timer = setTimeout(flushCall, 800); }
  }
}
async function endCall() {
  if (!CALL) return;
  const call = CALL;
  CALL = null;
  clearInterval(call.tick);
  clearTimeout(call.timer);
  stopMic();
  $('#callScreen').hidden = true;
  const dur = call.connectedAt ? Math.round((Date.now() - call.connectedAt) / 1000) : 0;
  const status = call.connectedAt ? 'ended' : 'cancel';
  const pend = call.outbox.slice();
  try {
    await saveRoom(call.roomId, (o) => {
      const ids = new Set(o.messages.map((m) => m.id));
      for (const m of pend) if (!ids.has(m.id)) o.messages.push(m);
      const rec = o.messages.find((m) => m.kind === 'call' && m.callId === call.callId);
      if (rec) { rec.status = status; rec.dur = dur; }
    }, 'call: 끊기');
  } catch (e) { toast('통화 기록을 저장하지 못했어요'); }
  if (CUR) render(true);
}

/* ---------- 걸려온 전화 ---------- */
let incomingFor = null;
function checkAllRinging() { if (CFG) for (const c of CFG.chars) checkRinging(c.id); }
function checkRinging(id) {
  const ring = roomOf(id).ringing;
  if (!ring || CALL || incomingFor) return;
  if (Date.now() - ring.at > RING_MINUTES * 60000) {
    saveRoom(id, (o) => {
      if (!o.ringing || o.ringing.callId !== ring.callId) return false;
      o.messages.push({ id: uid(), role: 'sys', kind: 'call', callId: ring.callId, dir: 'in', status: 'missed', ts: ring.at });
      o.ringing = null;
    }, 'call: 부재중').then(() => rerender(id)).catch(() => {});
    return;
  }
  incomingFor = id;
  const c = charOf(id);
  $('#inAvatar').replaceWith(Object.assign(avatarEl(c, 'call-av'), { id: 'inAvatar' }));
  $('#inBg').style.backgroundImage = c.avatar ? `url("${c.avatar}")` : '';
  $('#inName').textContent = c.name;
  $('#incoming').hidden = false;
}
async function answerIncoming(accept) {
  const id = incomingFor;
  if (!id) return;
  incomingFor = null;
  $('#incoming').hidden = true;
  const ring = roomOf(id).ringing;
  if (!ring) return;
  const now = Date.now();
  const rec = { id: uid(), role: 'sys', kind: 'call', callId: ring.callId, dir: 'in', status: accept ? 'live' : 'declined', ts: now };
  const lines = accept ? (ring.lines || []).map((t, i) => ({ id: uid(), role: 'char', text: t, ts: now + 1 + i, callId: ring.callId })) : [];
  const apply = (o) => {
    if (!o.ringing || o.ringing.callId !== ring.callId) return false;
    o.messages.push(rec, ...lines);
    o.ringing = null;
  };
  apply(roomOf(id));
  if (accept) {
    openRoom(id);
    CALL = { roomId: id, callId: ring.callId, recId: rec.id, video: false, connectedAt: 0, outbox: [], busy: false, waiting: false, timer: null, tick: null };
    showCallScreen();
  } else if (CUR === id) render(true);
  try { await saveRoom(id, apply, accept ? 'call: 받기' : 'call: 거절'); } catch { toast('저장하지 못했어요'); }
}

/* ---------- 말하기 (음성 → 글자) ---------- */
const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition || null;
let rec = null;
function toggleMic() {
  if (!SpeechRec) return;
  if (rec) { stopMic(); return; }
  rec = new SpeechRec();
  rec.lang = 'ko-KR';
  rec.interimResults = true;
  rec.continuous = false;
  const base = $('#callText').value;
  rec.onresult = (e) => {
    let t = '';
    for (let i = 0; i < e.results.length; i++) t += e.results[i][0].transcript;
    $('#callText').value = (base ? base + ' ' : '') + t;
  };
  rec.onend = () => { rec = null; $('#callMic').classList.remove('on'); };
  rec.onerror = () => {};
  $('#callMic').classList.add('on');
  try { rec.start(); } catch { stopMic(); }
}
function stopMic() { if (rec) { try { rec.stop(); } catch {} rec = null; } $('#callMic').classList.remove('on'); }

/* =========================================================
   캐릭터 편집
   ========================================================= */
function openCharEdit(id) {
  const c = id ? charOf(id) : defaultChar({ myName: (CFG.chars[0] && CFG.chars[0].myName) || '' });
  editingChar = { id: c.id, isNew: !id, from: CUR };
  $('#charTitle').textContent = id ? c.name : '친구 추가';
  $('#cName').value = id ? c.name : '';
  $('#cPrompt').value = c.prompt || '';
  $('#cExamples').value = c.examples || '';
  $('#cMyName').value = c.myName || '';
  $('#cMyPersona').value = c.myPersona || '';
  $('#cProactive').value = c.proactive || 'off';
  $('#cCalls').checked = !!c.calls;
  $('#cSleepFrom').value = c.sleepFrom ?? '';
  $('#cSleepTo').value = c.sleepTo ?? '';
  const sem = c.semester || {};
  [['#cS1From', 's1From'], ['#cS1To', 's1To'], ['#cS2From', 's2From'], ['#cS2To', 's2To']]
    .forEach(([el, k]) => { $(el).value = sem[k] ? sem[k].replace('-', '.').replace(/(^|\.)0/g, '$1') : ''; });
  $('#charDelete').hidden = !id || CFG.chars.length <= 1;
  $('#charMsg').hidden = true;
  pendingAvatar = undefined;
  drawAvatarPreview(c.avatar, c.name);
  showScreen('vChar');
}
function charDone() {
  const from = editingChar && editingChar.from;
  if (from && charOf(from)) openRoom(from); else showHome();
}
function drawAvatarPreview(src, name) {
  const p = $('#avatarPreview');
  p.style.backgroundImage = src ? `url("${src}")` : '';
  p.textContent = src ? '' : initial(name || $('#cName').value);
}
function onAvatarPick(e) {
  const file = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!file) return;
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.onload = () => {
    const cv = document.createElement('canvas');
    cv.width = cv.height = 256;
    const s = Math.min(img.width, img.height);
    cv.getContext('2d').drawImage(img, (img.width - s) / 2, (img.height - s) / 2, s, s, 0, 0, 256, 256);
    URL.revokeObjectURL(url);
    pendingAvatar = cv.toDataURL('image/jpeg', 0.85);
    drawAvatarPreview(pendingAvatar);
  };
  img.onerror = () => { URL.revokeObjectURL(url); alert('사진을 열 수 없어요'); };
  img.src = url;
}
function monthDay(v) {
  const m = String(v).trim().match(/^(\d{1,2})\s*[.\/\-월]\s*(\d{1,2})\s*일?$/);
  if (!m) return null;
  const mo = +m[1], d = +m[2];
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return String(mo).padStart(2, '0') + '-' + String(d).padStart(2, '0');
}
function hourOrNull(v) { v = String(v).trim(); if (v === '') return null; const n = parseInt(v, 10); return isNaN(n) ? null : ((n % 24) + 24) % 24; }
async function saveChar() {
  const name = $('#cName').value.trim();
  if (!name) { $('#charMsg').textContent = '이름을 넣어주세요'; $('#charMsg').hidden = false; return; }
  const values = {
    name,
    prompt: $('#cPrompt').value,
    examples: $('#cExamples').value,
    myName: $('#cMyName').value.trim(),
    myPersona: $('#cMyPersona').value,
    proactive: $('#cProactive').value,
    calls: $('#cCalls').checked,
    sleepFrom: hourOrNull($('#cSleepFrom').value),
    sleepTo: hourOrNull($('#cSleepTo').value)
  };
  const semIn = ['#cS1From', '#cS1To', '#cS2From', '#cS2To'].map(el => $(el).value.trim());
  if (semIn.some(Boolean)) {
    const sem = semIn.map(monthDay);
    if (sem.some(v => !v)) { $('#charMsg').textContent = '학기 일정은 네 칸 모두 3.2처럼 월.일로 넣어주세요'; $('#charMsg').hidden = false; return; }
    values.semester = { s1From: sem[0], s1To: sem[1], s2From: sem[2], s2To: sem[3] };
  } else values.semester = null;
  if (pendingAvatar !== undefined) values.avatar = pendingAvatar;
  const { id, isNew } = editingChar;
  const btn = $('#charSave');
  btn.disabled = true;
  try {
    await saveConfig((o) => {
      let c = o.chars.find((x) => x.id === id);
      if (!c) { c = defaultChar({ id }); o.chars.push(c); }
      Object.assign(c, values);
    }, isNew ? 'config: 친구 추가' : 'config: 친구 수정');
    if (isNew) { ROOMS[id] = emptyRoom(); openRoom(id); }
    else charDone();
  } catch (e) {
    $('#charMsg').textContent = '저장 못 했어요 · ' + e.message;
    $('#charMsg').hidden = false;
  } finally { btn.disabled = false; }
}
async function deleteChar() {
  const { id } = editingChar;
  const c = charOf(id);
  if (!confirm(`${c.name}을(를) 친구 목록에서 지울까요? (대화 기록 파일은 저장소에 남아요)`)) return;
  try {
    await saveConfig((o) => { o.chars = o.chars.filter((x) => x.id !== id); }, 'config: 친구 삭제');
    showHome();
  } catch (e) { $('#charMsg').textContent = e.message; $('#charMsg').hidden = false; }
}

/* =========================================================
   설정 · 알림
   ========================================================= */
function openSettings() {
  const c = CFG;
  const sel = $('#setTimezone');
  sel.innerHTML = '';
  const zones = TIMEZONES.slice();
  if (c.timezone && !zones.some((z) => z[0] === c.timezone)) zones.unshift([c.timezone, c.timezone]);
  for (const [v, label] of zones) { const o = document.createElement('option'); o.value = v; o.textContent = `${label} (${v})`; sel.appendChild(o); }
  sel.value = c.timezone;
  $('#setTheme').value = store.get('theme') || 'system';
  $('#setMaxBubbles').value = c.maxBubbles;
  $('#setRecent').value = c.recentCount || 20;
  $('#setWeatherCity').value = c.weatherCity || '';
  $('#setProvider').value = c.provider;
  $('#setModel').value = c.model;
  $('#setModel').placeholder = DEFAULT_MODELS[c.provider];
  $('#setGeminiModel').value = c.geminiModel || '';
  $('#setGeminiModel').placeholder = 'gemini-2.5-flash';
  $('#setActiveFrom').value = c.activeFrom;
  $('#setActiveTo').value = c.activeTo;
  $('#settingsMsg').hidden = true;
  $('#repoInfo').textContent = `${G.repo} · ${G.branch}`;
  updatePushState();
}
async function saveSettings() {
  const provider = $('#setProvider').value;
  const clamp = (v, a, b, d) => { v = parseInt(v, 10); return isNaN(v) ? d : Math.min(b, Math.max(a, v)); };
  const values = {
    timezone: $('#setTimezone').value,
    maxBubbles: clamp($('#setMaxBubbles').value, 1, 10, 4),
    recentCount: clamp($('#setRecent').value, 6, 80, 20),
    weatherCity: $('#setWeatherCity').value.trim(),
    provider,
    model: $('#setModel').value.trim() || DEFAULT_MODELS[provider],
    geminiModel: $('#setGeminiModel').value.trim() || 'gemini-2.5-flash',
    activeFrom: clamp($('#setActiveFrom').value, 0, 23, 9),
    activeTo: clamp($('#setActiveTo').value, 1, 24, 24)
  };
  const btn = $('#saveSettings');
  btn.disabled = true;
  try {
    await saveConfig((o) => Object.assign(o, values), 'config: 설정 저장');
    for (const k in fmtCache) delete fmtCache[k];
    $('#settingsMsg').textContent = '저장했어요';
  } catch (e) {
    $('#settingsMsg').textContent = '저장 못 했어요 · ' + e.message;
  } finally {
    $('#settingsMsg').hidden = false;
    btn.disabled = false;
  }
}

function pushSupported() { return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window; }
async function updatePushState() {
  const el = $('#pushState');
  if (!pushSupported()) { el.textContent = '이 화면에선 알림을 못 써요. 아이폰은 홈 화면에 추가한 앱으로 열어야 해요 (iOS 16.4 이상).'; return; }
  let on = false;
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = reg && await reg.pushManager.getSubscription();
    on = !!(sub && Notification.permission === 'granted' && CFG.push.subs.some((s) => s.endpoint === sub.endpoint));
  } catch {}
  el.textContent = on ? '이 기기는 알림이 켜져 있어요. 선톡·전화가 오면 알려줘요.' : '선톡·전화가 오면 폰으로 알려줘요.';
  $('#pushBtn').textContent = on ? '알림 다시 연결' : '이 기기에서 알림 켜기';
}
async function enablePush() {
  if (!pushSupported()) { toast('홈 화면에 추가한 앱에서 눌러주세요'); return; }
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') { toast('알림이 허용되지 않았어요. 아이폰 설정 → 알림에서 허용해 주세요.'); return; }
  const btn = $('#pushBtn');
  btn.disabled = true;
  try {
    let { pub, priv } = CFG.push;
    if (!pub || !priv) {
      const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
      const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
      const raw = new Uint8Array(65);
      raw[0] = 4; raw.set(b64urlToBytes(jwk.x), 1); raw.set(b64urlToBytes(jwk.y), 33);
      pub = b64url(raw); priv = jwk.d;
    }
    const reg = await navigator.serviceWorker.register('sw.js');
    await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (sub) {
      const k = sub.options && sub.options.applicationServerKey;
      if (k && b64url(new Uint8Array(k)) !== pub) { await sub.unsubscribe(); sub = null; }
    }
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64urlToBytes(pub) });
    const j = sub.toJSON();
    await saveConfig((o) => {
      if (!o.push.pub || !o.push.priv) { o.push.pub = pub; o.push.priv = priv; }
      o.push.subs = (o.push.subs || []).filter((s) => s.endpoint !== j.endpoint);
      o.push.subs.push({ endpoint: j.endpoint, keys: j.keys, at: Date.now() });
    }, 'config: 알림 켜기');
    toast('알림을 켰어요');
  } catch (e) {
    toast('알림을 켜지 못했어요 · ' + e.message, 4000);
  } finally {
    btn.disabled = false;
    updatePushState();
  }
}

async function testPush() {
  const btn = $('#pushTestBtn');
  btn.disabled = true; btn.textContent = '보내는 중… (30초쯤)';
  try {
    const run = await runJob('pushtest', '');
    const f = await readFile('data/pushtest.json');
    const r = f && f.obj;
    if (!r) throw new Error(run.conclusion !== 'success' ? `작업 실패 (${run.conclusion}) · reply.py가 최신인지 확인하세요` : '결과를 못 읽었어요');
    $('#pushState').textContent = `알림 켠 기기 ${r.subs}개 · ` + (r.log || []).join(' / ');
    toast(r.log.some((l) => l.includes('보냄')) ? '보냈어요. 앱을 닫고 기다려보세요' : '못 보냈어요. 아래 내용 확인', 4000);
  } catch (e) {
    toast('알림 테스트 실패 · ' + e.message, 4000);
  } finally {
    btn.disabled = false; btn.textContent = '알림 테스트 보내기';
  }
}

/* =========================================================
   입력칸 · 화면 높이
   ========================================================= */
function autosize() {
  const t = $('#input');
  t.style.height = 'auto';
  t.style.height = Math.min(t.scrollHeight + 2, 120) + 'px';
  $('#sendBtn').disabled = !t.value.trim();
}
function applyTheme() {
  const t = store.get('theme') || 'system';
  if (t === 'system') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', t);
  const dark = t === 'dark' || (t === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  for (const m of document.querySelectorAll('meta[name="theme-color"]')) m.setAttribute('content', dark ? '#000000' : '#ffffff');
}
function setupViewport() {
  // 아이메시지처럼: 키보드가 올라오는 순간 화면 높이도 같은 속도로 줄이고, 내려갈 때도 같이 늘림.
  // iOS가 화면을 통째로 위로 밀어 올리는 동작은 막는다.
  const vv = window.visualViewport;
  const root = document.documentElement;
  const isText = (el) => !!el && (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !/^(checkbox|radio|button|file|range|color|submit)$/.test(el.type)));
  let baseH = vv ? vv.height : window.innerHeight;
  let kbH = Number(store.get('kbH') || 0);
  let curH = -1;
  const setH = (h) => {
    h = Math.round(h);
    if (h === curH) return;
    curH = h;
    root.style.setProperty('--app-h', h + 'px');
    pinBottom();
  };
  const pinBottom = () => {
    const box = $('#messages');
    if (!box || !CUR) return;
    if (box.scrollHeight - box.scrollTop - box.clientHeight > 160 && document.activeElement !== $('#input')) return;
    const until = performance.now() + 420;
    const step = () => { box.scrollTop = box.scrollHeight; if (performance.now() < until) requestAnimationFrame(step); };
    requestAnimationFrame(step);
  };
  const open = () => {
    root.classList.add('kb');
    if (kbH > 120) setH(baseH - kbH);   // 키보드 높이를 알면 키보드랑 동시에 줄어듦
  };
  const close = () => {
    root.classList.remove('kb');
    setH(baseH);
  };
  const fromViewport = () => {
    if (!vv) { setH(window.innerHeight); return; }
    if (vv.offsetTop > 0 && isText(document.activeElement)) window.scrollTo(0, 0);
    root.style.setProperty('--app-top', vv.offsetTop + 'px');
    const typing = isText(document.activeElement);
    if (typing && baseH - vv.height > 120) {
      kbH = baseH - vv.height;
      store.set('kbH', String(Math.round(kbH)));
      root.classList.add('kb');
      setH(vv.height);
    } else if (!typing) {
      if (vv.height > baseH - 120 || vv.height > baseH) baseH = vv.height;
      setH(vv.height);
    }
  };
  if (vv) { vv.addEventListener('resize', fromViewport); vv.addEventListener('scroll', fromViewport); }
  window.addEventListener('resize', fromViewport);
  window.addEventListener('scroll', () => { if (window.scrollY) window.scrollTo(0, 0); });
  document.addEventListener('focusin', (e) => { if (isText(e.target)) open(); });
  document.addEventListener('focusout', (e) => { if (!isText(e.relatedTarget)) close(); });
  // 입력칸을 눌러 열 때 iOS가 화면을 위로 밀어 올리지 않게
  document.addEventListener('touchend', (e) => {
    const el = e.target;
    if (!isText(el) || document.activeElement === el || el.readOnly) return;
    e.preventDefault();
    el.focus({ preventScroll: true });
  }, { passive: false });
  setH(baseH);
  requestAnimationFrame(() => requestAnimationFrame(() => root.classList.add('vv-ready')));
}

/* =========================================================
   이벤트
   ========================================================= */
function bindUI() {
  $('#genKeyBtn').onclick = () => { $('#setupKey').value = bytesToB64(crypto.getRandomValues(new Uint8Array(32))); };
  $('#copyKeyBtn').onclick = async () => {
    const v = $('#setupKey').value.trim();
    if (!v) return;
    try { await navigator.clipboard.writeText(v); } catch { $('#setupKey').select(); document.execCommand('copy'); }
    $('#copyKeyBtn').textContent = '복사됨';
    setTimeout(() => { $('#copyKeyBtn').textContent = '열쇠 복사'; }, 1500);
  };
  $('#connectBtn').onclick = onConnect;

  $('#composeBtn').onclick = openCompose;
  $('#openSettingsBtn').onclick = showSettings;
  $('#settingsBack').onclick = showHome;
  $('#roomSearch').addEventListener('input', renderRooms);
  $('#chatHead').onclick = () => { if (CUR) openProfile(CUR); };
  $('#sheetDim').onclick = closeSheet;

  // 채팅방
  $('#chatBack').onclick = () => { cancelReply(); showHome(); };
  $('#replyCancel').onclick = cancelReply;
  $('#chatSearchBtn').onclick = () => ($('#searchBar').hidden ? openSearch() : closeSearch());
  $('#chatCallBtn').onclick = () => { if (CUR) startCall(CUR); };
  $('#chatVideoBtn').onclick = () => { if (CUR) startCall(CUR, true); };
  $('#searchInput').addEventListener('input', runSearch);
  $('#searchInput').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); moveSearch(-1); } });
  $('#searchUp').onclick = () => moveSearch(-1);
  $('#searchDown').onclick = () => moveSearch(1);
  $('#searchClose').onclick = closeSearch;
  $('#plusBtn').onclick = openGameMenu;
  $('#stickerBtn').onclick = toggleStickerPanel;

  const input = $('#input');
  input.addEventListener('input', () => { autosize(); onTyping(); });
  input.addEventListener('focus', () => { $('#stickerPanel').hidden = true; });
  input.addEventListener('keydown', (e) => {
    const touch = matchMedia('(pointer: coarse)').matches;
    if (e.key === 'Enter' && !e.shiftKey && !touch && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); onSend(); }
  });
  $('#sendBtn').addEventListener('mousedown', (e) => e.preventDefault());
  $('#sendBtn').addEventListener('touchend', (e) => { e.preventDefault(); onSend(); });
  $('#sendBtn').addEventListener('click', onSend);

  // 캐릭터 편집
  $('#charBack').onclick = charDone;
  $('#charSave').onclick = saveChar;
  $('#charDelete').onclick = deleteChar;
  $('#avatarInput').addEventListener('change', onAvatarPick);
  $('#avatarClear').onclick = () => { pendingAvatar = ''; drawAvatarPreview(''); };

  // 설정
  $('#saveSettings').onclick = saveSettings;
  $('#setTheme').addEventListener('change', (e) => { store.set('theme', e.target.value); applyTheme(); });
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);
  $('#setProvider').addEventListener('change', (e) => {
    const p = e.target.value, m = $('#setModel').value.trim();
    $('#setModel').placeholder = DEFAULT_MODELS[p];
    if (!m || Object.values(DEFAULT_MODELS).includes(m)) $('#setModel').value = DEFAULT_MODELS[p];
  });
  $('#pushBtn').onclick = enablePush;
  $('#pushTestBtn').onclick = testPush;
  $('#openStickers').onclick = openStickers;
  $('#resetConnection').onclick = () => openSetup();

  // 이모티콘 관리
  $('#stkBack').onclick = showSettings;
  $('#stkInput').addEventListener('change', (e) => { const f = Array.from(e.target.files || []); e.target.value = ''; addStickers(f); });
  $('#stkName').onclick = nameStickersWithAI;

  // 전화
  $('#callEnd').onclick = endCall;
  $('#callMin').onclick = () => { $('#callScreen').hidden = true; if (CUR) render(); };
  // 보내기 눌러도 키보드 안 내려가게
  $('#callSend').addEventListener('mousedown', (e) => e.preventDefault());
  $('#callSend').addEventListener('touchend', (e) => { e.preventDefault(); sendCallLine(); });
  $('#callSend').addEventListener('click', sendCallLine);
  $('#callText').addEventListener('input', callAutosize);
  $('#callMic').onclick = toggleMic;
  $('#inAccept').onclick = () => answerIncoming(true);
  $('#inDecline').onclick = () => answerIncoming(false);

  // 게임
  $('#gameClose').onclick = closeGame;

  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refreshOnReturn(); });
  window.addEventListener('pageshow', (e) => { if (e.persisted) refreshOnReturn(); });
}

boot();
