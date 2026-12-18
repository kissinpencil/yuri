'use strict';
/* =========================================================
   core.js — 암호화 · GitHub 저장소 읽기/쓰기 · 작업 실행
   data/ 파일 형식: {"v":1,"alg":"AES-256-GCM","iv":base64,"data":base64}
   (.github/scripts/reply.py 와 같은 방식)
   ========================================================= */

const G = {
  repo: '', token: '', branch: 'main', key: null, keyB64: ''
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const enc = new TextEncoder();
const dec = new TextDecoder();

const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
  del(k) { try { localStorage.removeItem(k); } catch {} }
};

/* ---------- base64 ---------- */
function bytesToB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function b64ToBytes(b64) {
  const s = atob(b64.replace(/\s/g, ''));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}
const b64url = (bytes) => bytesToB64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlToBytes = (s) => { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return b64ToBytes(s); };

/* ---------- 암호화 ---------- */
async function importKey(b64) {
  let raw;
  try { raw = b64ToBytes(b64.trim()); } catch { throw new Error('열쇠 형식이 틀렸어요 (base64가 아니에요)'); }
  if (raw.length !== 32) throw new Error('열쇠는 32바이트여야 해요. 새 열쇠 만들기를 눌러보세요.');
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}
async function encryptObj(obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, G.key, enc.encode(JSON.stringify(obj)));
  return JSON.stringify({ v: 1, alg: 'AES-256-GCM', iv: bytesToB64(iv), data: bytesToB64(new Uint8Array(ct)) });
}
async function decryptText(text) {
  let wrap;
  try { wrap = JSON.parse(text); } catch { throw new Error('파일을 읽을 수 없어요 (JSON 아님)'); }
  if (!wrap || typeof wrap !== 'object' || !wrap.iv || !wrap.data) return wrap;
  try {
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64ToBytes(wrap.iv) }, G.key, b64ToBytes(wrap.data));
    return JSON.parse(dec.decode(pt));
  } catch {
    throw new Error('열쇠가 맞지 않아요. 저장소 데이터를 만든 열쇠와 같은지 확인하세요.');
  }
}

/* ---------- GitHub API ---------- */
async function gh(path, opts = {}) {
  const headers = {
    'Authorization': 'Bearer ' + G.token,
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28'
  };
  if (opts.body) headers['Content-Type'] = 'application/json';
  let res;
  try {
    res = await fetch('https://api.github.com' + path, {
      method: opts.method || 'GET', headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      cache: 'no-store'
    });
  } catch {
    const e = new Error('인터넷 연결을 확인하세요'); e.status = 0; throw e;
  }
  if (!res.ok) {
    let msg = '';
    try { msg = (await res.json()).message || ''; } catch {}
    const e = new Error(ghErrorText(res.status, msg)); e.status = res.status; throw e;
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
const rp = (p) => `/repos/${G.repo}${p}`;

async function readFile(path) {
  let d;
  try {
    d = await gh(rp(`/contents/${path}?ref=${encodeURIComponent(G.branch)}&t=${Date.now()}`));
  } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
  let b64 = d.content;
  if (!b64 || d.encoding === 'none') b64 = (await gh(rp(`/git/blobs/${d.sha}`))).content;
  return { obj: await decryptText(dec.decode(b64ToBytes(b64))), sha: d.sha };
}

async function writeFile(path, obj, sha, message) {
  const text = await encryptObj(obj);
  const body = { message, content: bytesToB64(enc.encode(text)), branch: G.branch };
  if (sha) body.sha = sha;
  const d = await gh(rp(`/contents/${path}`), { method: 'PUT', body });
  return d.content.sha;
}

// 받아오기 → 다시 적용 → 올리기. 부딪히면 재시도.
async function updateFile(path, mutate, message, fallback) {
  let lastErr;
  // 답장·기억 정리가 같은 파일을 막 고친 직후엔 깃허브가 옛날 내용을 잠깐 줄 때가 있어서 넉넉히 다시 시도
  for (let i = 0; i < 10; i++) {
    const cur = await readFile(path);
    const obj = cur ? cur.obj : fallback();
    const r = mutate(obj);
    if (r === false) return { obj, sha: cur && cur.sha, unchanged: true };
    try {
      const sha = await writeFile(path, obj, cur ? cur.sha : null, message);
      return { obj, sha };
    } catch (e) {
      lastErr = e;
      if (e.status === 409 || e.status === 422) { await sleep(800 + i * 900); continue; }
      throw e;
    }
  }
  throw lastErr || new Error('저장이 계속 부딪혀요. 잠시 뒤 다시 해보세요.');
}

// 여러 파일을 커밋 한 번에 (이모티콘 올릴 때). files: [{path, obj}] / 지우기: {path, remove:true}
async function commitFiles(files, message) {
  const blobs = [];
  for (const f of files) {
    if (f.remove) { blobs.push({ path: f.path, mode: '100644', type: 'blob', sha: null }); continue; }
    const text = await encryptObj(f.obj);
    const b = await gh(rp('/git/blobs'), { method: 'POST', body: { content: text, encoding: 'utf-8' } });
    blobs.push({ path: f.path, mode: '100644', type: 'blob', sha: b.sha });
  }
  for (let i = 0; i < 6; i++) {
    const ref = await gh(rp(`/git/ref/heads/${G.branch}?t=${Date.now()}`));
    const head = ref.object.sha;
    const commit = await gh(rp(`/git/commits/${head}`));
    const tree = await gh(rp('/git/trees'), { method: 'POST', body: { base_tree: commit.tree.sha, tree: blobs } });
    const nc = await gh(rp('/git/commits'), { method: 'POST', body: { message, tree: tree.sha, parents: [head] } });
    try {
      await gh(rp(`/git/refs/heads/${G.branch}`), { method: 'PATCH', body: { sha: nc.sha, force: false } });
      return;
    } catch (e) {
      if (e.status === 422 || e.status === 409) { await sleep(600 + i * 700); continue; }
      throw e;
    }
  }
  throw new Error('저장이 계속 부딪혀요. 잠시 뒤 다시 해보세요.');
}

/* ---------- 답장 작업 실행 ---------- */
const WORKFLOW = 'reply.yml';

async function runJob(mode, room, until) {
  const rid = uid();
  await gh(rp(`/actions/workflows/${WORKFLOW}/dispatches`), {
    method: 'POST',
    body: { ref: G.branch, inputs: { mode, room: room || '', request_id: rid } }
  });
  return waitForRun(`${mode} ${rid}`, null, until);
}

// until: 방 파일을 직접 보고 답이 왔는지 확인 (작업이 기억 정리까지 끝내길 안 기다림)
async function waitForRun(title, knownId, until) {
  const start = Date.now();
  let runId = knownId || null;
  let n = 0;
  while (true) {
    await sleep(until ? 1800 : 3000);
    n++;
    if (until) {
      try { if (await until()) return { id: runId, status: 'completed', conclusion: 'success', early: true }; } catch (_) {}
      if (n % 3 && runId) continue;
    }
    if (!runId) {
      const d = await gh(rp(`/actions/workflows/${WORKFLOW}/runs?event=workflow_dispatch&per_page=15&t=${Date.now()}`));
      const r = (d.workflow_runs || []).find((x) => x.display_title === title);
      if (r) {
        runId = r.id;
        if (r.status === 'completed') return r;
      } else if (Date.now() - start > 90000) {
        throw new Error('답장 작업이 시작되지 않았어요. reply.yml 위치와 토큰의 Actions 권한을 확인하세요.');
      }
    } else {
      const r = await gh(rp(`/actions/runs/${runId}?t=${Date.now()}`));
      if (r.status === 'completed') return r;
      // 늦은 답장 알림 작업은 몇 시간씩 기다리니까, 답장 작업만 끝나면 됨
      try {
        const j = await gh(rp(`/actions/runs/${runId}/jobs?t=${Date.now()}`));
        const rep = (j.jobs || []).find((x) => x.name === 'reply');
        if (rep && rep.status === 'completed') return { id: runId, status: 'completed', conclusion: rep.conclusion };
      } catch (_) {}
    }
    if (Date.now() - start > 300000) throw new Error('답장이 너무 오래 걸려요');
  }
}

async function latestRun() {
  const d = await gh(rp(`/actions/workflows/${WORKFLOW}/runs?event=workflow_dispatch&per_page=10&t=${Date.now()}`));
  return d.workflow_runs || [];
}
