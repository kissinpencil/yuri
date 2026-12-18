'use strict';
/* =========================================================
   games.js — 오목 · 8볼
   캐릭터 차례는 이 파일 안의 컴퓨터 상대가 둔다 (바로바로 진행되게).
   게임이 끝나면 결과가 채팅방에 남고, 캐릭터가 그걸 보고 반응한다.
   ========================================================= */

const Games = (() => {
  let cur = null;
  const newState = (type) => (type === 'pool' ? Pool.newState() : type === 'uno' ? Uno.newState() : Omok.newState());
  function open(o) { close(); cur = (o.type === 'pool' ? Pool : o.type === 'uno' ? Uno : Omok).mount(o); }
  function close() { if (cur && cur.destroy) cur.destroy(); cur = null; }

  function fitCanvas(area, w, h) {
    const cv = document.createElement('canvas');
    const dpr = window.devicePixelRatio || 1;
    const aw = area.clientWidth || 360, ah = area.clientHeight || 500;
    const scale = Math.min(aw / w, ah / h);
    cv.style.width = Math.floor(w * scale) + 'px';
    cv.style.height = Math.floor(h * scale) + 'px';
    cv.width = Math.floor(w * scale * dpr);
    cv.height = Math.floor(h * scale * dpr);
    const ctx = cv.getContext('2d');
    ctx.setTransform(scale * dpr, 0, 0, scale * dpr, 0, 0);
    area.innerHTML = '';
    area.appendChild(cv);
    return { cv, ctx, scale };
  }
  function toLocal(cv, scale, e) {
    const r = cv.getBoundingClientRect();
    const p = e.touches ? e.touches[0] : e;
    return { x: (p.clientX - r.left) / scale, y: (p.clientY - r.top) / scale };
  }

  /* =======================================================
     오목 (15줄, 나는 흑, 다섯 줄 먼저)
     ======================================================= */
  const Omok = (() => {
    const N = 15;
    const newState = () => ({ board: Array(N * N).fill(0), turn: 1, moves: [], winner: 0 });

    function line(b, x, y, dx, dy, p) {
      let n = 1, open = 0;
      let i = x + dx, j = y + dy;
      while (i >= 0 && j >= 0 && i < N && j < N && b[j * N + i] === p) { n++; i += dx; j += dy; }
      if (i >= 0 && j >= 0 && i < N && j < N && b[j * N + i] === 0) open++;
      i = x - dx; j = y - dy;
      while (i >= 0 && j >= 0 && i < N && j < N && b[j * N + i] === p) { n++; i -= dx; j -= dy; }
      if (i >= 0 && j >= 0 && i < N && j < N && b[j * N + i] === 0) open++;
      return { n, open };
    }
    const DIRS = [[1, 0], [0, 1], [1, 1], [1, -1]];
    function wins(b, idx, p) {
      const x = idx % N, y = (idx / N) | 0;
      return DIRS.some(([dx, dy]) => line(b, x, y, dx, dy, p).n >= 5);
    }
    function shapeScore(n, open) {
      if (n >= 5) return 1e7;
      if (n === 4) return open === 2 ? 1e6 : open === 1 ? 6e4 : 0;
      if (n === 3) return open === 2 ? 5e4 : open === 1 ? 1500 : 0;
      if (n === 2) return open === 2 ? 800 : open === 1 ? 80 : 0;
      return open === 2 ? 20 : open === 1 ? 4 : 0;
    }
    function cellScore(b, idx, p) {
      const x = idx % N, y = (idx / N) | 0;
      let s = 0;
      b[idx] = p;
      for (const [dx, dy] of DIRS) { const l = line(b, x, y, dx, dy, p); s += shapeScore(l.n, l.open); }
      b[idx] = 0;
      return s;
    }
    function aiMove(st) {
      const b = st.board;
      if (!st.moves.length) return ((N / 2) | 0) * N + ((N / 2) | 0);
      let best = -1, bestS = -1;
      for (let idx = 0; idx < N * N; idx++) {
        if (b[idx]) continue;
        const x = idx % N, y = (idx / N) | 0;
        let near = false;
        for (let dy = -2; dy <= 2 && !near; dy++) for (let dx = -2; dx <= 2; dx++) {
          const i = x + dx, j = y + dy;
          if (i >= 0 && j >= 0 && i < N && j < N && b[j * N + i]) { near = true; break; }
        }
        if (!near) continue;
        const s = cellScore(b, idx, 2) * 1.1 + cellScore(b, idx, 1) + Math.random() * 3;
        if (s > bestS) { bestS = s; best = idx; }
      }
      return best;
    }

    function mount(o) {
      const st = o.state;
      o.controls.innerHTML = '';
      o.status.textContent = ' \n ';
      const PAD = 1, W = N + PAD * 2 - 1;
      const { cv, ctx, scale } = fitCanvas(o.area, W * 30, W * 30);
      const cell = 30;
      let thinking = false, dead = false;
      o.controls.innerHTML = '';

      function draw() {
        ctx.fillStyle = '#E8C98E';
        ctx.fillRect(0, 0, W * cell, W * cell);
        ctx.strokeStyle = '#7A5A2E';
        ctx.lineWidth = 1;
        for (let i = 0; i < N; i++) {
          const p = (PAD + i) * cell - cell / 2 + cell / 2;
          ctx.beginPath(); ctx.moveTo(PAD * cell, p); ctx.lineTo((PAD + N - 1) * cell, p); ctx.stroke();
          ctx.beginPath(); ctx.moveTo(p, PAD * cell); ctx.lineTo(p, (PAD + N - 1) * cell); ctx.stroke();
        }
        ctx.fillStyle = '#7A5A2E';
        for (const [i, j] of [[3, 3], [11, 3], [7, 7], [3, 11], [11, 11]]) {
          ctx.beginPath(); ctx.arc((PAD + i) * cell, (PAD + j) * cell, 3, 0, Math.PI * 2); ctx.fill();
        }
        const last = st.moves[st.moves.length - 1];
        for (let idx = 0; idx < N * N; idx++) {
          const v = st.board[idx];
          if (!v) continue;
          const x = (PAD + (idx % N)) * cell, y = (PAD + ((idx / N) | 0)) * cell;
          const g = ctx.createRadialGradient(x - 4, y - 4, 2, x, y, 13);
          if (v === 1) { g.addColorStop(0, '#666'); g.addColorStop(1, '#111'); }
          else { g.addColorStop(0, '#fff'); g.addColorStop(1, '#d5d2c8'); }
          ctx.fillStyle = g;
          ctx.beginPath(); ctx.arc(x, y, 13, 0, Math.PI * 2); ctx.fill();
          if (idx === last) {
            ctx.fillStyle = '#D62828';
            ctx.beginPath(); ctx.arc(x, y, 3.5, 0, Math.PI * 2); ctx.fill();
          }
        }
      }
      function status() {
        if (st.winner) o.status.textContent = st.winner === 1 ? `${o.myName} 승리!` : `${o.charName} 승리`;
        else if (thinking) o.status.textContent = `${o.charName} 생각 중…`;
        else o.status.textContent = `내 차례 (흑) · 먼저 다섯 줄`;
      }
      function place(idx, p) {
        st.board[idx] = p;
        st.moves.push(idx);
        if (wins(st.board, idx, p)) st.winner = p;
        else if (!st.board.includes(0)) st.winner = 2;
        st.turn = p === 1 ? 2 : 1;
      }
      function onTap(e) {
        if (dead || o.done || st.winner || thinking || st.turn !== 1) return;
        e.preventDefault();
        const pt = toLocal(cv, scale, e);
        const i = Math.round(pt.x / cell - PAD), j = Math.round(pt.y / cell - PAD);
        if (i < 0 || j < 0 || i >= N || j >= N || st.board[j * N + i]) return;
        place(j * N + i, 1);
        draw();
        if (st.winner) { status(); o.onEnd(st.winner === 1 ? 'me' : 'char', st); return; }
        thinking = true; status();
        setTimeout(() => {
          if (dead) return;
          const m = aiMove(st);
          if (m >= 0) place(m, 2);
          thinking = false;
          draw(); status();
          if (st.winner) o.onEnd(st.winner === 1 ? 'me' : 'char', st);
          else o.onSave(st);
        }, 500 + Math.random() * 700);
      }
      cv.addEventListener('touchstart', onTap, { passive: false });
      cv.addEventListener('mousedown', onTap);
      if (st.turn === 2 && !st.winner && !o.done) {
        // 저장된 게임이 캐릭터 차례에서 멈춰 있으면 이어서 둔다
        thinking = true;
        setTimeout(() => { if (dead) return; place(aiMove(st), 2); thinking = false; draw(); status(); st.winner ? o.onEnd(st.winner === 1 ? 'me' : 'char', st) : o.onSave(st); }, 600);
      }
      draw(); status();
      return { destroy() { dead = true; } };
    }
    return { newState, mount };
  })();

  /* =======================================================
     8볼 (당구)
     ======================================================= */
  const Pool = (() => {
    const W = 500, H = 900, R = 12, RAIL = 34;
    const FRICTION = 0.987, STOP = 0.04, SUB = 4;
    const POCKETS = [[0, 0], [W, 0], [0, H / 2], [W, H / 2], [0, H], [W, H]];
    const PR = 24;
    const COLORS = { 1: '#F2C500', 2: '#1D4ED8', 3: '#D62828', 4: '#6B2FA8', 5: '#F77F00', 6: '#2A9D3F', 7: '#7B2D26', 8: '#111111' };
    const color = (n) => COLORS[n > 8 ? n - 8 : n];
    const typeOf = (n) => (n === 0 ? 'cue' : n === 8 ? 'eight' : n < 8 ? 'solid' : 'stripe');
    const GNAME = { solid: '솔리드(1~7)', stripe: '스트라이프(9~15)' };

    function newState() {
      const balls = [{ n: 0, x: W / 2, y: H * 0.75, in: false }];
      const rest = [1, 2, 3, 4, 5, 6, 7, 9, 10, 11, 12, 13, 14, 15];
      for (let i = rest.length - 1; i > 0; i--) { const j = (Math.random() * (i + 1)) | 0; [rest[i], rest[j]] = [rest[j], rest[i]]; }
      // 마지막 줄 양 끝은 솔리드 하나 스트라이프 하나
      const s = rest.splice(rest.findIndex((n) => n < 8), 1)[0];
      const t = rest.splice(rest.findIndex((n) => n > 8), 1)[0];
      const dx = R * 2 + 0.6, dy = Math.sqrt(3) * R + 0.6;
      const apexY = H * 0.27;
      for (let row = 0; row < 5; row++) {
        for (let k = 0; k <= row; k++) {
          let n;
          if (row === 2 && k === 1) n = 8;
          else if (row === 4 && k === 0) n = s;
          else if (row === 4 && k === 4) n = t;
          else n = rest.pop();
          balls.push({ n, x: W / 2 + (k - row / 2) * dx, y: apexY - row * dy, in: false });
        }
      }
      return { balls, turn: 1, group: { 1: null, 2: null }, ballInHand: false, winner: 0, shots: 0 };
    }

    /* ---------- 물리 ---------- */
    function nearPocketMouth(x, y) {
      for (const [px, py] of POCKETS) if (Math.hypot(x - px, y - py) < PR * 1.6) return true;
      return false;
    }
    function simulate(balls, onEvent) {
      // 한 프레임 진행. 움직이는 공이 있으면 true
      let moving = false;
      for (let s = 0; s < SUB; s++) {
        for (const b of balls) {
          if (b.in) continue;
          b.x += b.vx / SUB; b.y += b.vy / SUB;
        }
        for (let i = 0; i < balls.length; i++) {
          const a = balls[i];
          if (a.in) continue;
          for (let j = i + 1; j < balls.length; j++) {
            const b = balls[j];
            if (b.in) continue;
            const dx = b.x - a.x, dy = b.y - a.y;
            const d2 = dx * dx + dy * dy;
            if (d2 >= 4 * R * R || d2 === 0) continue;
            const d = Math.sqrt(d2), nx = dx / d, ny = dy / d;
            const over = 2 * R - d;
            a.x -= nx * over / 2; a.y -= ny * over / 2;
            b.x += nx * over / 2; b.y += ny * over / 2;
            const rel = (a.vx - b.vx) * nx + (a.vy - b.vy) * ny;
            if (rel > 0) {
              const imp = rel * 0.97;
              a.vx -= imp * nx; a.vy -= imp * ny;
              b.vx += imp * nx; b.vy += imp * ny;
            }
            onEvent('hit', a, b);
          }
        }
        for (const b of balls) {
          if (b.in) continue;
          for (const [px, py] of POCKETS) {
            if (Math.hypot(b.x - px, b.y - py) < PR) { b.in = true; b.vx = b.vy = 0; onEvent('pot', b); break; }
          }
          if (b.in) continue;
          const mouth = nearPocketMouth(b.x, b.y);
          if (!mouth) {
            if (b.x < R) { b.x = R; b.vx = Math.abs(b.vx) * 0.8; }
            if (b.x > W - R) { b.x = W - R; b.vx = -Math.abs(b.vx) * 0.8; }
            if (b.y < R) { b.y = R; b.vy = Math.abs(b.vy) * 0.8; }
            if (b.y > H - R) { b.y = H - R; b.vy = -Math.abs(b.vy) * 0.8; }
          } else if (b.x < -R || b.x > W + R || b.y < -R || b.y > H + R) {
            b.in = true; b.vx = b.vy = 0; onEvent('pot', b);
          }
        }
      }
      for (const b of balls) {
        if (b.in) continue;
        b.vx *= FRICTION; b.vy *= FRICTION;
        if (Math.hypot(b.vx, b.vy) < STOP) b.vx = b.vy = 0;
        else moving = true;
      }
      return moving;
    }

    /* ---------- 규칙 ---------- */
    function legalTargets(st, p) {
      const g = st.group[p];
      const live = st.balls.filter((b) => !b.in && b.n !== 0);
      if (!g) return live.filter((b) => b.n !== 8);
      const own = live.filter((b) => typeOf(b.n) === g);
      return own.length ? own : live.filter((b) => b.n === 8);
    }
    function cleared(st, p) {
      const g = st.group[p];
      return !!g && !st.balls.some((b) => !b.in && typeOf(b.n) === g);
    }
    function judge(st, shot) {
      const p = st.turn, o = p === 1 ? 2 : 1;
      const wasCleared = cleared(st, p);
      const g0 = st.group[p];
      const potted = shot.potted;
      const cueIn = potted.includes(0);
      let foul = cueIn || shot.first == null;
      if (!foul && shot.first != null) {
        const ft = typeOf(shot.first);
        if (g0) foul = wasCleared ? shot.first !== 8 : ft !== g0;
        else foul = ft === 'eight';
      }
      let msg = '';
      if (potted.includes(8)) {
        st.winner = (!foul && wasCleared) ? p : o;
        return st.winner === p ? '8번 공을 넣었어요' : '8번 공을 먼저 넣어서 졌어요';
      }
      if (!g0 && !foul) {
        const firstObj = potted.find((n) => n !== 0 && n !== 8);
        if (firstObj) {
          st.group[p] = typeOf(firstObj);
          st.group[o] = st.group[p] === 'solid' ? 'stripe' : 'solid';
        }
      }
      const g = st.group[p];
      const ownIn = potted.some((n) => n !== 0 && n !== 8 && (!g || typeOf(n) === g));
      if (cueIn) {
        const cue = st.balls.find((b) => b.n === 0);
        cue.in = false; cue.x = W / 2; cue.y = H * 0.75; cue.vx = cue.vy = 0;
      }
      if (foul) {
        st.turn = o;
        st.ballInHand = true;
        msg = cueIn ? '흰 공이 빠졌어요 (반칙)' : shot.first == null ? '공을 못 맞혔어요 (반칙)' : '내 공이 아닌 걸 먼저 맞혔어요 (반칙)';
      } else if (ownIn) {
        msg = '넣었어요! 한 번 더';
      } else {
        st.turn = o;
      }
      st.shots++;
      return msg;
    }

    /* ---------- 컴퓨터 상대 ---------- */
    function segClear(ax, ay, bx, by, balls, skip) {
      const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy || 1;
      for (const b of balls) {
        if (b.in || skip.includes(b)) continue;
        let t = ((b.x - ax) * dx + (b.y - ay) * dy) / L2;
        t = Math.max(0, Math.min(1, t));
        if (Math.hypot(ax + dx * t - b.x, ay + dy * t - b.y) < R * 2.05) return false;
      }
      return true;
    }
    function bestShot(st, p, cue) {
      let best = null;
      for (const t of legalTargets(st, p)) {
        for (const [px, py] of POCKETS) {
          const tx = px - t.x, ty = py - t.y, d2 = Math.hypot(tx, ty);
          const ux = tx / d2, uy = ty / d2;
          const gx = t.x - ux * R * 2, gy = t.y - uy * R * 2;
          const cx = gx - cue.x, cy = gy - cue.y, d1 = Math.hypot(cx, cy);
          if (d1 < 1) continue;
          const cos = (cx * ux + cy * uy) / d1;
          if (cos < 0.3) continue;
          if (!segClear(cue.x, cue.y, gx, gy, st.balls, [cue, t])) continue;
          if (!segClear(t.x, t.y, px, py, st.balls, [cue, t])) continue;
          const score = cos * 2 - (d1 + d2) / 900;
          if (!best || score > best.score) best = { score, angle: Math.atan2(cy, cx), d1, d2, cos };
        }
      }
      return best;
    }
    function aiPlan(st) {
      const cue = st.balls.find((b) => b.n === 0);
      if (st.ballInHand) {
        let bestPos = null;
        for (let i = 0; i < 50; i++) {
          const x = R + Math.random() * (W - 2 * R), y = R + Math.random() * (H - 2 * R);
          if (st.balls.some((b) => !b.in && b.n !== 0 && Math.hypot(b.x - x, b.y - y) < R * 2.2)) continue;
          if (nearPocketMouth(x, y)) continue;
          const old = [cue.x, cue.y];
          cue.x = x; cue.y = y;
          const s = bestShot(st, 2, cue);
          cue.x = old[0]; cue.y = old[1];
          if (s && (!bestPos || s.score > bestPos.score)) bestPos = { x, y, score: s.score };
        }
        if (bestPos) { cue.x = bestPos.x; cue.y = bestPos.y; }
        st.ballInHand = false;
      }
      const s = bestShot(st, 2, cue);
      if (s) {
        const noise = (Math.random() + Math.random() + Math.random() - 1.5) * 0.03;
        const v = Math.min(28, Math.max(7, s.d1 * 0.013 + (s.d2 * 0.017) / Math.max(0.35, s.cos) + 3));
        return { angle: s.angle + noise, power: v };
      }
      // 넣을 길이 없으면 가까운 내 공을 그냥 맞힌다
      const ts = legalTargets(st, 2);
      let t = ts[0];
      for (const b of ts) if (Math.hypot(b.x - cue.x, b.y - cue.y) < Math.hypot(t.x - cue.x, t.y - cue.y)) t = b;
      return { angle: Math.atan2(t.y - cue.y, t.x - cue.x) + (Math.random() - 0.5) * 0.05, power: 14 };
    }

    /* ---------- 화면 ---------- */
    function mount(o) {
      const st = o.state;
      for (const b of st.balls) { b.vx = b.vx || 0; b.vy = b.vy || 0; }
      const TW = W + RAIL * 2, TH = H + RAIL * 2;
      o.controls.innerHTML =
        '<div class="pool-ctl"><span>세기</span><input type="range" min="5" max="100" value="55" id="poolPower">' +
        '<button type="button" class="btn" id="poolShoot">치기</button></div>';
      o.status.textContent = ' \n ';
      const { cv, ctx, scale } = fitCanvas(o.area, TW, TH);
      let dead = false, moving = false, aim = -Math.PI / 2, power = 55, msg = '', placing = false, aiBusy = false;
      const cue = () => st.balls.find((b) => b.n === 0);

      const powerEl = o.controls.querySelector('#poolPower');
      const shootEl = o.controls.querySelector('#poolShoot');
      powerEl.oninput = () => { power = +powerEl.value; };

      function drawBall(b) {
        const x = b.x + RAIL, y = b.y + RAIL;
        ctx.save();
        ctx.beginPath(); ctx.arc(x, y, R, 0, Math.PI * 2); ctx.closePath();
        if (b.n === 0) { ctx.fillStyle = '#FAF8F0'; ctx.fill(); }
        else if (b.n <= 8) { ctx.fillStyle = color(b.n); ctx.fill(); }
        else {
          ctx.fillStyle = '#FAF8F0'; ctx.fill();
          ctx.clip();
          ctx.fillStyle = color(b.n);
          ctx.fillRect(x - R, y - R * 0.55, R * 2, R * 1.1);
        }
        ctx.restore();
        if (b.n) {
          ctx.fillStyle = '#fff';
          ctx.beginPath(); ctx.arc(x, y, R * 0.48, 0, Math.PI * 2); ctx.fill();
          ctx.fillStyle = '#222';
          ctx.font = 'bold 9px sans-serif';
          ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
          ctx.fillText(String(b.n), x, y + 0.5);
        }
        ctx.strokeStyle = 'rgba(0,0,0,.25)';
        ctx.lineWidth = 0.8;
        ctx.beginPath(); ctx.arc(x, y, R, 0, Math.PI * 2); ctx.stroke();
      }
      function aimInfo(c, ang) {
        // 흰 공이 처음 닿는 곳
        const dx = Math.cos(ang), dy = Math.sin(ang);
        let best = 2000, hit = null;
        for (const b of st.balls) {
          if (b.in || b === c) continue;
          const fx = b.x - c.x, fy = b.y - c.y;
          const t = fx * dx + fy * dy;
          if (t <= 0) continue;
          const perp2 = fx * fx + fy * fy - t * t;
          if (perp2 > 4 * R * R) continue;
          const dist = t - Math.sqrt(4 * R * R - perp2);
          if (dist < best) { best = dist; hit = b; }
        }
        const tx = dx > 0 ? (W - R - c.x) / dx : dx < 0 ? (R - c.x) / dx : 1e9;
        const ty = dy > 0 ? (H - R - c.y) / dy : dy < 0 ? (R - c.y) / dy : 1e9;
        const wall = Math.min(tx, ty);
        const d = Math.min(best, wall);
        return { x: c.x + dx * d, y: c.y + dy * d, hit: best <= wall ? hit : null };
      }
      function draw() {
        ctx.fillStyle = '#5B3A26';
        ctx.fillRect(0, 0, TW, TH);
        ctx.fillStyle = '#3E7A55';
        ctx.fillRect(RAIL, RAIL, W, H);
        ctx.strokeStyle = 'rgba(255,255,255,.12)';
        ctx.beginPath(); ctx.moveTo(RAIL, RAIL + H * 0.75); ctx.lineTo(RAIL + W, RAIL + H * 0.75); ctx.stroke();
        ctx.fillStyle = '#111';
        for (const [px, py] of POCKETS) { ctx.beginPath(); ctx.arc(px + RAIL, py + RAIL, PR, 0, Math.PI * 2); ctx.fill(); }
        const c = cue();
        const myTurn = st.turn === 1 && !st.winner && !o.done;
        if (!moving && myTurn && !c.in) {
          const a = aimInfo(c, aim);
          ctx.setLineDash([6, 6]);
          ctx.strokeStyle = 'rgba(255,255,255,.75)';
          ctx.lineWidth = 1.5;
          ctx.beginPath(); ctx.moveTo(c.x + RAIL, c.y + RAIL); ctx.lineTo(a.x + RAIL, a.y + RAIL); ctx.stroke();
          ctx.setLineDash([]);
          ctx.beginPath(); ctx.arc(a.x + RAIL, a.y + RAIL, R, 0, Math.PI * 2); ctx.stroke();
          if (a.hit) {
            const nx = a.hit.x - a.x, ny = a.hit.y - a.y, nl = Math.hypot(nx, ny) || 1;
            ctx.strokeStyle = 'rgba(255,255,255,.45)';
            ctx.beginPath(); ctx.moveTo(a.hit.x + RAIL, a.hit.y + RAIL); ctx.lineTo(a.hit.x + RAIL + (nx / nl) * 60, a.hit.y + RAIL + (ny / nl) * 60); ctx.stroke();
          }
          // 큐대
          const back = 18 + power * 0.9;
          ctx.strokeStyle = '#C9A26B';
          ctx.lineWidth = 6;
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.moveTo(c.x + RAIL - Math.cos(aim) * (R + back), c.y + RAIL - Math.sin(aim) * (R + back));
          ctx.lineTo(c.x + RAIL - Math.cos(aim) * (R + back + 260), c.y + RAIL - Math.sin(aim) * (R + back + 260));
          ctx.stroke();
          ctx.lineCap = 'butt';
        }
        for (const b of st.balls) if (!b.in) drawBall(b);
      }
      function status() {
        const g1 = st.group[1], g2 = st.group[2];
        const left = (g) => st.balls.filter((b) => !b.in && typeOf(b.n) === g).length;
        let s;
        if (st.winner) s = st.winner === 1 ? `${o.myName} 승리!` : `${o.charName} 승리`;
        else if (moving) s = '…';
        else if (st.turn === 1) s = st.ballInHand ? '흰 공을 끌어서 옮기고, 조준해서 쳐요' : '내 차례 · 화면을 눌러 조준해요';
        else s = `${o.charName} 차례`;
        const groups = g1 ? `\n나 ${GNAME[g1]} ${left(g1)}개 · ${o.charName} ${GNAME[g2]} ${left(g2)}개` : '\n아직 공 종류 안 정해짐';
        o.status.textContent = (msg ? msg + ' · ' : '') + s + groups;
        shootEl.disabled = !!(st.winner || moving || st.turn !== 1 || o.done);
      }
      function shoot(angle, v) {
        const c = cue();
        c.vx = Math.cos(angle) * v; c.vy = Math.sin(angle) * v;
        st.ballInHand = false;
        moving = true; msg = '';
        const shot = { first: null, potted: [] };
        const ev = (type, a, b) => {
          if (type === 'hit' && shot.first == null) {
            if (a.n === 0) shot.first = b.n; else if (b.n === 0) shot.first = a.n;
          }
          if (type === 'pot') shot.potted.push(a.n);
        };
        status();
        const step = () => {
          if (dead) return;
          moving = simulate(st.balls, ev);
          draw();
          if (moving) { requestAnimationFrame(step); return; }
          msg = judge(st, shot);
          for (const b of st.balls) { b.vx = 0; b.vy = 0; }
          draw(); status();
          if (st.winner) { o.onEnd(st.winner === 1 ? 'me' : 'char', strip()); return; }
          o.onSave(strip());
          if (st.turn === 2) aiTurn();
        };
        requestAnimationFrame(step);
      }
      function strip() {
        return { balls: st.balls.map((b) => ({ n: b.n, x: b.x, y: b.y, in: b.in })), turn: st.turn, group: st.group, ballInHand: st.ballInHand, winner: st.winner, shots: st.shots };
      }
      function aiTurn() {
        if (aiBusy || dead) return;
        aiBusy = true;
        setTimeout(() => {
          if (dead) return;
          const plan = aiPlan(st);
          draw();
          setTimeout(() => { aiBusy = false; if (!dead) shoot(plan.angle, plan.power); }, 700);
        }, 900);
      }

      function onDown(e) {
        if (moving || st.turn !== 1 || st.winner || o.done) return;
        e.preventDefault();
        const p = toLocal(cv, scale, e);
        const c = cue();
        const lx = p.x - RAIL, ly = p.y - RAIL;
        placing = st.ballInHand && Math.hypot(lx - c.x, ly - c.y) < R * 3;
        onMove(e);
      }
      function onMove(e) {
        if (moving || st.turn !== 1 || st.winner || o.done) return;
        if (e.type === 'mousemove' && !(e.buttons & 1)) return;
        e.preventDefault();
        const p = toLocal(cv, scale, e);
        const lx = p.x - RAIL, ly = p.y - RAIL;
        const c = cue();
        if (placing) {
          const x = Math.max(R, Math.min(W - R, lx)), y = Math.max(R, Math.min(H - R, ly));
          if (!st.balls.some((b) => !b.in && b !== c && Math.hypot(b.x - x, b.y - y) < R * 2) && !nearPocketMouth(x, y)) { c.x = x; c.y = y; }
        } else if (Math.hypot(lx - c.x, ly - c.y) > 4) {
          aim = Math.atan2(ly - c.y, lx - c.x);
        }
        draw();
      }
      function onUp() { placing = false; }
      cv.addEventListener('touchstart', onDown, { passive: false });
      cv.addEventListener('touchmove', onMove, { passive: false });
      cv.addEventListener('touchend', onUp);
      cv.addEventListener('mousedown', onDown);
      cv.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
      shootEl.onclick = () => { if (!moving && st.turn === 1 && !st.winner) shoot(aim, 4 + (power / 100) * 24); };

      draw(); status();
      if (st.turn === 2 && !st.winner && !o.done) aiTurn();
      return { destroy() { dead = true; window.removeEventListener('mouseup', onUp); } };
    }
    return { newState, mount };
  })();

  /* =======================================================
     우노 (2인)
     ======================================================= */
  const Uno = (() => {
    const COLORS = ['R', 'Y', 'G', 'B'];
    const HEX = { R: '#E5352B', Y: '#F2B705', G: '#2FA84F', B: '#1C6FE0', W: '#1A1A1A' };
    const KO = { R: '빨강', Y: '노랑', G: '초록', B: '파랑' };
    const label = (v) => ({ S: '⦸', R: '⇄', '+2': '+2', W: '', '+4': '+4' }[v] ?? v);

    function shuffle(a) { for (let i = a.length - 1; i > 0; i--) { const j = (Math.random() * (i + 1)) | 0; [a[i], a[j]] = [a[j], a[i]]; } return a; }
    function newDeck() {
      const d = [];
      let n = 0;
      for (const c of COLORS) {
        d.push({ c, v: '0', id: n++ });
        for (const v of ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'S', 'R', '+2']) { d.push({ c, v, id: n++ }); d.push({ c, v, id: n++ }); }
      }
      for (let i = 0; i < 4; i++) { d.push({ c: 'W', v: 'W', id: n++ }); d.push({ c: 'W', v: '+4', id: n++ }); }
      return shuffle(d);
    }
    function newState() {
      const deck = newDeck();
      const hands = { 1: deck.splice(0, 7), 2: deck.splice(0, 7) };
      let first = deck.findIndex((x) => x.c !== 'W' && /^\d$/.test(x.v));
      const top = deck.splice(first, 1)[0];
      return { deck, discard: [top], hands, turn: 1, color: top.c, winner: 0, drew: false, msg: '' };
    }
    const top = (st) => st.discard[st.discard.length - 1];
    const playable = (st, card) => card.c === 'W' || card.c === st.color || card.v === top(st).v;
    function draw(st, p, n) {
      for (let i = 0; i < n; i++) {
        if (!st.deck.length) {
          const t = st.discard.pop();
          st.deck = shuffle(st.discard);
          st.discard = [t];
          if (!st.deck.length) break;
        }
        st.hands[p].push(st.deck.pop());
      }
    }
    // 카드를 낸다. 같은 사람이 한 번 더 하면 true
    function play(st, p, idx, color) {
      const o = p === 1 ? 2 : 1;
      const card = st.hands[p].splice(idx, 1)[0];
      st.discard.push(card);
      st.color = card.c === 'W' ? color : card.c;
      st.drew = false;
      if (!st.hands[p].length) { st.winner = p; return false; }
      if (card.v === '+2') { draw(st, o, 2); return true; }
      if (card.v === '+4') { draw(st, o, 4); return true; }
      if (card.v === 'S' || card.v === 'R') return true;
      return false;
    }
    function bestColor(hand) {
      const cnt = { R: 0, Y: 0, G: 0, B: 0 };
      for (const c of hand) if (c.c !== 'W') cnt[c.c]++;
      return COLORS.slice().sort((a, b) => cnt[b] - cnt[a])[0];
    }
    function aiChoose(st) {
      const hand = st.hands[2];
      const opts = hand.map((c, i) => ({ c, i })).filter((x) => playable(st, x.c));
      if (!opts.length) return -1;
      const foeLow = st.hands[1].length <= 2;
      const score = ({ c }) => {
        if (c.c === 'W') return c.v === '+4' ? (foeLow ? 9 : 1) : (foeLow ? 4 : 2);
        if (['+2', 'S', 'R'].includes(c.v)) return foeLow ? 8 : 5;
        return 6 + (c.c === st.color ? 1 : 0);
      };
      opts.sort((a, b) => score(b) - score(a) + (Math.random() - 0.5) * 0.4);
      return opts[0].i;
    }

    function cardEl(card, opts) {
      const d = document.createElement(opts && opts.button ? 'button' : 'div');
      if (opts && opts.button) d.type = 'button';
      d.className = 'uno-card' + (card.c === 'W' ? ' wild' : '') + (opts && opts.dim ? ' dim' : '');
      d.style.setProperty('--c', HEX[card.c]);
      const l = label(card.v);
      d.innerHTML = `<i class="corner">${l}</i><span class="oval">${l || '<b class="w4"></b>'}</span><i class="corner br">${l}</i>`;
      return d;
    }

    function mount(o) {
      const st = o.state;
      let dead = false, busy = false;
      o.area.innerHTML = '';
      o.controls.innerHTML = '';
      const wrap = document.createElement('div');
      wrap.className = 'uno';
      wrap.innerHTML = '<div class="uno-foe"></div><div class="uno-mid"><button type="button" class="uno-deck"><span>뽑기</span></button><div class="uno-pile"></div><div class="uno-color"></div></div><div class="uno-hand"></div>';
      o.area.appendChild(wrap);
      const foe = wrap.querySelector('.uno-foe'), pile = wrap.querySelector('.uno-pile'), hand = wrap.querySelector('.uno-hand'), deckBtn = wrap.querySelector('.uno-deck'), colorEl = wrap.querySelector('.uno-color');
      const passBtn = document.createElement('button');
      passBtn.type = 'button';
      passBtn.className = 'btn uno-pass';
      passBtn.textContent = '패스';
      o.controls.className = 'game-controls uno-ctl';
      o.controls.appendChild(passBtn);

      function status() {
        if (st.winner) o.status.textContent = st.winner === 1 ? `${o.myName} 승리!` : `${o.charName} 승리`;
        else if (st.turn === 2) o.status.textContent = `${o.charName} 차례…` + (st.msg ? `\n${st.msg}` : '');
        else o.status.textContent = (st.msg ? st.msg + '\n' : '') + (st.drew ? '뽑은 카드를 내거나 패스해요' : '낼 카드를 눌러요. 없으면 뽑기');
      }
      function draw_() {
        foe.innerHTML = '';
        st.hands[2].forEach(() => { const b = document.createElement('div'); b.className = 'uno-back'; foe.appendChild(b); });
        if (st.hands[2].length === 1) { const u = document.createElement('em'); u.className = 'uno-call'; u.textContent = '우노!'; foe.appendChild(u); }
        pile.innerHTML = '';
        pile.appendChild(cardEl(top(st)));
        colorEl.style.background = HEX[st.color];
        colorEl.title = KO[st.color];
        hand.innerHTML = '';
        const mine = st.turn === 1 && !st.winner && !o.done && !busy;
        st.hands[1].forEach((c, i) => {
          const ok = mine && playable(st, c) && (!st.drew || i === st.hands[1].length - 1);
          const el = cardEl(c, { button: true, dim: mine && !ok });
          el.onclick = () => { if (ok) mePlay(i); };
          hand.appendChild(el);
        });
        deckBtn.disabled = !mine || st.drew;
        passBtn.hidden = !(mine && st.drew);
        status();
      }
      function pickColor() {
        return new Promise((res) => {
          const pk = document.createElement('div');
          pk.className = 'uno-picker';
          pk.innerHTML = '<p>색을 골라요</p>';
          const row = document.createElement('div');
          for (const c of COLORS) {
            const b = document.createElement('button');
            b.type = 'button';
            b.style.background = HEX[c];
            b.onclick = () => { pk.remove(); res(c); };
            row.appendChild(b);
          }
          pk.appendChild(row);
          wrap.appendChild(pk);
        });
      }
      async function mePlay(i) {
        if (busy) return;
        const card = st.hands[1][i];
        let color = null;
        if (card.c === 'W') { busy = true; draw_(); color = await pickColor(); busy = false; if (dead) return; }
        st.msg = '';
        const again = play(st, 1, i, color);
        afterMove(1, again);
      }
      function afterMove(p, again) {
        if (st.winner) { draw_(); o.onEnd(st.winner === 1 ? 'me' : 'char', st); return; }
        if (!again) st.turn = p === 1 ? 2 : 1;
        else if (p === 1) st.msg = '한 번 더!';
        draw_();
        if (st.turn === 2) { o.onSave(st); aiTurn(); }
        else if (!again) o.onSave(st);
      }
      function aiTurn() {
        if (dead || st.winner) return;
        busy = true;
        setTimeout(() => {
          if (dead) return;
          let i = aiChoose(st);
          if (i < 0) {
            draw(st, 2, 1);
            const last = st.hands[2].length - 1;
            if (playable(st, st.hands[2][last])) i = last;
            else { st.msg = `${o.charName}가 한 장 뽑았어요`; busy = false; st.turn = 1; draw_(); o.onSave(st); return; }
          }
          const card = st.hands[2][i];
          const again = play(st, 2, i, card.c === 'W' ? bestColor(st.hands[2].filter((_, k) => k !== i)) : null);
          st.msg = card.c === 'W' ? `${o.charName}가 ${KO[st.color]}으로 바꿨어요` : '';
          busy = false;
          if (st.winner) { draw_(); o.onEnd('char', st); return; }
          if (again) { draw_(); aiTurn(); return; }
          st.turn = 1;
          draw_();
          o.onSave(st);
        }, 900 + Math.random() * 600);
      }
      deckBtn.onclick = () => {
        if (st.turn !== 1 || st.drew || busy || st.winner) return;
        draw(st, 1, 1);
        st.msg = '';
        const c = st.hands[1][st.hands[1].length - 1];
        if (playable(st, c)) { st.drew = true; draw_(); }
        else { st.turn = 2; draw_(); o.onSave(st); aiTurn(); }
      };
      passBtn.onclick = () => { if (!st.drew) return; st.drew = false; st.turn = 2; draw_(); o.onSave(st); aiTurn(); };

      draw_();
      if (st.turn === 2 && !st.winner && !o.done) aiTurn();
      return { destroy() { dead = true; } };
    }
    return { newState, mount, HEX };
  })();

  /* ---------- 채팅에 뜨는 게임 카드 그림 ---------- */
  const thumbCache = new Map();
  // 저장된 판이 그 게임 모양이 맞는지 (예전에 우노가 오목판으로 저장된 경우 등)
  function fits(type, st) {
    if (!st || typeof st !== 'object') return false;
    if (type === 'pool') return Array.isArray(st.balls);
    if (type === 'uno') return Array.isArray(st.discard) && !!st.hands;
    return Array.isArray(st.board) && Array.isArray(st.moves);
  }
  function thumb(type, st, key) {
    if (!fits(type, st)) { st = newState(type); key = key + ':fresh'; }
    const sig = key + ':' + (type === 'pool'
      ? (st.shots || 0) + ':' + st.balls.filter((b) => b.in).length + ':' + (st.winner || 0)
      : type === 'uno' ? st.discard.length + ':' + (st.winner || 0)
      : st.moves.length + ':' + (st.winner || 0));
    if (thumbCache.has(sig)) return thumbCache.get(sig);
    const W = 336, H = 184;
    const cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const x = cv.getContext('2d');
    if (type === 'uno') {
      x.fillStyle = '#B3261E'; x.fillRect(0, 0, W, H);
      const t = st.discard[st.discard.length - 1];
      const cards = [{ c: 'B', r: -0.32, dx: -70 }, { c: 'G', r: -0.12, dx: -24 }, { c: 'Y', r: 0.1, dx: 22 }, { c: t ? t.c : 'R', r: 0.3, dx: 68, v: t ? t.v : '7' }];
      for (const k of cards) {
        x.save();
        x.translate(W / 2 + k.dx, H / 2 + 6);
        x.rotate(k.r);
        x.fillStyle = '#fff'; x.beginPath(); x.roundRect(-38, -56, 76, 112, 10); x.fill();
        x.fillStyle = Uno.HEX[k.c] || '#E5352B'; x.beginPath(); x.roundRect(-33, -51, 66, 102, 7); x.fill();
        x.fillStyle = '#fff'; x.beginPath(); x.ellipse(0, 0, 26, 40, 0.5, 0, Math.PI * 2); x.fill();
        if (k.v) { x.fillStyle = Uno.HEX[k.c] || '#E5352B'; x.font = 'bold 34px sans-serif'; x.textAlign = 'center'; x.textBaseline = 'middle'; x.fillText(k.v === 'W' ? '★' : k.v, 0, 2); }
        x.restore();
      }
    } else if (type === 'pool') {
      x.fillStyle = '#5B3A26'; x.fillRect(0, 0, W, H);
      x.fillStyle = '#3E7A55'; x.fillRect(12, 12, W - 24, H - 24);
      const s = (H - 24) / 500, ox = 12, oy = 12;   // 당구대를 눕혀서 그린다
      x.fillStyle = '#111';
      for (const [px, py] of [[0, 0], [450, 0], [900, 0], [0, 500], [450, 500], [900, 500]]) {
        x.beginPath(); x.arc(ox + px * ((W - 24) / 900), oy + py * s, 9, 0, Math.PI * 2); x.fill();
      }
      const COL = { 1: '#F2C500', 2: '#1D4ED8', 3: '#D62828', 4: '#6B2FA8', 5: '#F77F00', 6: '#2A9D3F', 7: '#7B2D26', 8: '#111' };
      for (const b of st.balls) {
        if (b.in) continue;
        const bx = ox + (900 - b.y) * ((W - 24) / 900), by = oy + b.x * s;
        x.beginPath(); x.arc(bx, by, 6, 0, Math.PI * 2);
        x.fillStyle = b.n === 0 ? '#FAF8F0' : COL[b.n > 8 ? b.n - 8 : b.n]; x.fill();
        if (b.n > 8) { x.fillStyle = '#FAF8F0'; x.beginPath(); x.arc(bx, by, 2.6, 0, Math.PI * 2); x.fill(); }
      }
    } else {
      x.fillStyle = '#E8C98E'; x.fillRect(0, 0, W, H);
      const N = 15, cell = (H - 16) / (N - 1), ox = (W - cell * (N - 1)) / 2, oy = 8;
      x.strokeStyle = '#8A6A3A'; x.lineWidth = 1;
      for (let i = 0; i < N; i++) {
        x.beginPath(); x.moveTo(ox, oy + i * cell); x.lineTo(ox + cell * (N - 1), oy + i * cell); x.stroke();
        x.beginPath(); x.moveTo(ox + i * cell, oy); x.lineTo(ox + i * cell, oy + cell * (N - 1)); x.stroke();
      }
      st.board.forEach((v, idx) => {
        if (!v) return;
        x.beginPath(); x.arc(ox + (idx % N) * cell, oy + ((idx / N) | 0) * cell, cell * 0.44, 0, Math.PI * 2);
        x.fillStyle = v === 1 ? '#151515' : '#FAFAF7'; x.fill();
      });
    }
    const url = cv.toDataURL('image/png');
    thumbCache.set(sig, url);
    return url;
  }

  return { newState, open, close, thumb, fits, _Pool: Pool, _Omok: Omok };
})();
