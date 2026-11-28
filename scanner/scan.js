/* QFUTURE Scanner — chạy trên GitHub Actions, gửi tín hiệu về Telegram.
   Dữ liệu: Yahoo Finance (miễn phí, có future CME, cổ phiếu Mỹ, crypto). */
'use strict';
const fs = require('fs');
const path = require('path');
const E = require('./engine.js');
const WATCH = require('./watchlist.json');

const TOKEN = process.env.TG_TOKEN || '';
const CHAT = process.env.TG_CHAT || '';
const DRY = process.env.DRY_RUN === '1';
const TFS = (process.env.TIMEFRAMES || '15m,1h').split(',').map(s => s.trim()).filter(Boolean);
const MIN_SCORE = +(process.env.MIN_SCORE || 0);
const STATE_FILE = path.join(__dirname, 'state.json');

const MS = { '5m': 3e5, '15m': 9e5, '1h': 36e5, '4h': 144e5, '1d': 864e5 };
// y: interval Yahoo, r: khoảng thời gian tải, agg: gộp N nến 1h thành nến lớn
const SPEC = {
  '5m': { y: '5m', r: '30d' }, '15m': { y: '15m', r: '30d' },
  '1h': { y: '60m', r: '180d' }, '4h': { y: '60m', r: '365d', agg: true }, '1d': { y: '1d', r: '2y' }
};
const TFMAP = { '5m': { h1: '4h', h2: '15m' }, '15m': { h1: '4h', h2: '1h' }, '1h': { h1: '4h', h2: '4h' }, '4h': { h1: '1d', h2: '1d' } };

const sleep = ms => new Promise(r => setTimeout(r, ms));
const fmt = p => !isFinite(p) ? '–' : p >= 1000 ? p.toFixed(2) : p >= 1 ? p.toFixed(3) : p >= 0.01 ? p.toFixed(5) : p.toFixed(7);
const fr = v => (v >= 0 ? '+' : '') + v.toFixed(2) + 'R';

async function yahoo(sym, interval, range) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=${interval}&range=${range}&includePrePost=false`;
  let lastErr;
  for (let k = 0; k < 3; k++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36' } });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      const res = j.chart && j.chart.result && j.chart.result[0];
      if (!res || !res.timestamp) throw new Error('không có dữ liệu');
      const q = res.indicators.quote[0], out = [];
      res.timestamp.forEach((t, i) => {
        if ([q.open[i], q.high[i], q.low[i], q.close[i]].every(v => v != null))
          out.push({ t: t * 1000, o: q.open[i], h: q.high[i], l: q.low[i], c: q.close[i] });
      });
      return out;
    } catch (e) { lastErr = e; await sleep(800 * (k + 1)); }
  }
  throw lastErr;
}
function aggregate(c, ms) {
  const out = []; let cur = null;
  c.forEach(x => {
    const b = Math.floor(x.t / ms) * ms;
    if (!cur || cur.t !== b) { cur = { t: b, o: x.o, h: x.h, l: x.l, c: x.c }; out.push(cur); }
    else { cur.h = Math.max(cur.h, x.h); cur.l = Math.min(cur.l, x.l); cur.c = x.c; }
  });
  return out;
}
const memo = new Map();
function candles(sym, tf) {
  const key = sym + '|' + tf;
  if (!memo.has(key)) {
    const sp = SPEC[tf];
    memo.set(key, yahoo(sym, sp.y, sp.r).then(c => sp.agg ? aggregate(c, MS[tf]) : c));
  }
  return memo.get(key);
}

async function analyze(w, tf) {
  const m = TFMAP[tf];
  const [base, h1, h2] = await Promise.all([candles(w.s, tf), candles(w.s, m.h1), candles(w.s, m.h2)]);
  const now = Date.now();
  const closed = base.filter(x => x.t + MS[tf] <= now).slice(-1500);
  if (closed.length < 250) throw new Error('quá ít nến (' + closed.length + ')');
  const price = base[base.length - 1].c;
  const r = E.run(closed, h1, h2, {});
  let floatR = 0, age = 0, score = 0;
  if (r.open) {
    floatR = r.open.dir * (price - r.open.entry) / r.open.risk;
    age = closed.length - 1 - r.open.bar;
    score = E.score(r.open, r.trades, age, floatR);
  }
  return { w, tf, price, r, open: r.open, trades: r.trades, floatR, age, score };
}
async function pool(items, n, fn) {
  const out = []; let i = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < items.length) {
      const k = i++;
      try { out[k] = await fn(items[k]); } catch (e) { console.error('Lỗi', items[k].w ? items[k].w.s : items[k], e.message); out[k] = null; }
    }
  }));
  return out;
}

async function send(text) {
  if (DRY || !TOKEN || !CHAT) { console.log('--- TIN NHẮN ---\n' + text + '\n'); return !DRY && (!TOKEN || !CHAT) ? false : true; }
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: CHAT, text, disable_web_page_preview: true })
  });
  if (!r.ok) { console.error('Telegram lỗi', r.status, await r.text()); return false; }
  return true;
}

(async () => {
  if (!DRY && (!TOKEN || !CHAT)) { console.error('Thiếu TG_TOKEN hoặc TG_CHAT (Settings → Secrets).'); process.exit(1); }
  const jobs = [];
  WATCH.forEach(w => TFS.forEach(tf => { if (TFMAP[tf]) jobs.push({ w, tf }); }));
  const results = (await pool(jobs, 4, j => analyze(j.w, j.tf))).filter(Boolean);
  console.log(`Quét xong ${results.length}/${jobs.length} cặp mã/khung.`);
  if (results.length === 0) { console.error('Không lấy được dữ liệu nào.'); process.exit(1); }

  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (e) {}
  const next = prev ? Object.assign({}, prev) : {};
  const msgs = [];
  const label = x => `${x.w.n} (${x.w.s}) ${x.tf.toUpperCase()}`;

  results.forEach(x => {
    const items = [];
    if (x.open) items.push([x.open, x.open.tp1Hit ? 'tp1' : 'open']);
    x.trades.slice(-3).forEach(t => items.push([t, 'closed:' + t.kind]));
    items.forEach(([t, st]) => {
      const k = `${x.w.s}|${x.tf}|${t.time}`;
      const old = next[k];
      if (old === st) return;
      next[k] = st;
      if (!prev) return; // lần chạy đầu: chỉ ghi nhận, không báo dồn
      let m = null;
      if (st === 'open' && !old) {
        if (x.score >= MIN_SCORE) m = `${t.dir > 0 ? '🟢 BUY' : '🔴 SELL'} ${label(x)}\n${t.src === 1 ? 'Pullback' : 'HA Flow'}${t.conf >= 2 ? ' ★★' : ''} · QF Score ${x.score}\nEntry ${fmt(t.entry)}\nSL ${fmt(t.sl0)}\nTP1 ${fmt(t.tp1)} · TP2 ${fmt(t.tp2)}`;
      } else if (st === 'tp1' && old !== 'tp1' && !(old || '').startsWith('closed')) {
        m = `✅ ${label(x)} đã chạm TP1 — SL dời về hòa vốn/trailing`;
      } else if (st.startsWith('closed') && !(old || '').startsWith('closed')) {
        // chỉ báo đóng lệnh nếu trước đó mình đã có theo dõi lệnh này
        if (old) m = `${t.resR > 0 ? '🏁' : '🛑'} ${label(x)} đóng lệnh: ${t.kind} ${fr(t.resR)}`;
      }
      if (m) msgs.push(m);
    });
  });

  // giữ state gọn: chỉ giữ khoá của lần quét này
  const keep = {};
  results.forEach(x => {
    if (x.open) { const k = `${x.w.s}|${x.tf}|${x.open.time}`; if (next[k]) keep[k] = next[k]; }
    x.trades.slice(-3).forEach(t => { const k = `${x.w.s}|${x.tf}|${t.time}`; if (next[k]) keep[k] = next[k]; });
  });

  let ok = true;
  if (!prev) {
    const nOpen = results.filter(x => x.open).length;
    ok = await send(`✅ QFUTURE Scanner đã hoạt động\nTheo dõi ${WATCH.length} mã · khung ${TFS.join(', ')}\nĐang có ${nOpen} lệnh mở (sẽ không báo lại các lệnh cũ).\nTừ giờ chỉ báo khi có tín hiệu mới, chạm TP1 hoặc đóng lệnh.`);
  } else if (msgs.length) {
    let buf = '';
    for (const m of msgs) {
      if ((buf + '\n\n' + m).length > 3800) { ok = (await send(buf)) && ok; buf = m; }
      else buf = buf ? buf + '\n\n' + m : m;
    }
    if (buf) ok = (await send(buf)) && ok;
  } else console.log('Không có thay đổi.');

  if (!ok) { console.error('Gửi Telegram thất bại — không lưu state để thử lại lần sau.'); process.exit(1); }
  if (!DRY) fs.writeFileSync(STATE_FILE, JSON.stringify(keep, null, 1));
})().catch(e => { console.error(e); process.exit(1); });
