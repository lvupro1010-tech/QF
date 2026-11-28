/* QFUTURE Engine — port từ Pine Script "QFUTURE · Suite"
   Pullback (EMA50/200 + RSI) + HA Flow (Heikin Ashi + ADX), quản lý lệnh TP1 / BE / Trailing.
   Chỉ tính trên nến ĐÃ ĐÓNG (không repaint). */
(function (root) {
  'use strict';

  const DEF = {
    usePb: true, useHaF: true, useHtf: true, useSess: false,
    sessFrom: 1400, sessTo: 300,            // giờ VN: 14:00 → 03:00
    cooldown: 3, atrLen: 14,
    emaM: 50, emaL: 200,
    rsiLen: 14, rsiPb: 45, pbBars: 5, touchTol: 0.3, slBuf: 0.2, slMinP: 1.0, rr1P: 1.5, rr2P: 3.0,
    adxLen: 14, adxMin: 20, adxRising: false, slMultH: 1.5, rr1H: 1.0, rr2H: 3.0,
    tp1Pct: 50, moveBE: true, useTrail: true, trailLook: 3, trailBuf: 0.1
  };

  // ---------- chỉ báo ----------
  function ema(a, len) {
    const k = 2 / (len + 1), o = new Array(a.length).fill(NaN);
    let p = NaN;
    for (let i = 0; i < a.length; i++) {
      const x = a[i];
      if (!isFinite(x)) continue;
      p = isFinite(p) ? x * k + p * (1 - k) : x;
      o[i] = p;
    }
    return o;
  }
  function rma(a, len) {
    const o = new Array(a.length).fill(NaN);
    let s = -1;
    for (let i = 0; i < a.length; i++) if (isFinite(a[i])) { s = i; break; }
    if (s < 0) return o;
    let sum = 0;
    for (let i = s; i < a.length; i++) {
      if (i - s < len) {
        sum += a[i];
        if (i - s === len - 1) o[i] = sum / len;
      } else o[i] = (o[i - 1] * (len - 1) + a[i]) / len;
    }
    return o;
  }
  function trueRange(H, L, C) {
    return H.map((h, i) => i === 0 ? h - L[i] : Math.max(h - L[i], Math.abs(h - C[i - 1]), Math.abs(L[i] - C[i - 1])));
  }
  function rsi(C, len) {
    const up = [NaN], dn = [NaN];
    for (let i = 1; i < C.length; i++) {
      const ch = C[i] - C[i - 1];
      up.push(Math.max(ch, 0)); dn.push(Math.max(-ch, 0));
    }
    const u = rma(up, len), d = rma(dn, len);
    return u.map((x, i) => !isFinite(x) || !isFinite(d[i]) ? NaN : d[i] === 0 ? 100 : 100 - 100 / (1 + x / d[i]));
  }
  function dmiAdx(H, L, C, len) {
    const n = H.length, plus = [NaN], minus = [NaN], tr = [NaN];
    const trAll = trueRange(H, L, C);
    for (let i = 1; i < n; i++) {
      const up = H[i] - H[i - 1], dn = L[i - 1] - L[i];
      plus.push(up > dn && up > 0 ? up : 0);
      minus.push(dn > up && dn > 0 ? dn : 0);
      tr.push(trAll[i]);
    }
    const trr = rma(tr, len), p = rma(plus, len), m = rma(minus, len);
    const dx = trr.map((t, i) => {
      if (!isFinite(t) || t === 0) return NaN;
      const dp = 100 * p[i] / t, dm = 100 * m[i] / t, s = dp + dm;
      return Math.abs(dp - dm) / (s === 0 ? 1 : s);
    });
    return rma(dx, len).map(x => 100 * x);
  }
  function lowest(a, len) {
    return a.map((_, i) => { if (i < len - 1) return NaN; let m = Infinity; for (let j = i - len + 1; j <= i; j++) m = Math.min(m, a[j]); return m; });
  }
  function highest(a, len) {
    return a.map((_, i) => { if (i < len - 1) return NaN; let m = -Infinity; for (let j = i - len + 1; j <= i; j++) m = Math.max(m, a[j]); return m; });
  }

  // Giá trị của khung lớn tại nến trước (đã đóng) — giống request.security(...[1], lookahead_on)
  function align(baseT, htfT, vals) {
    const out = new Array(baseT.length).fill(NaN);
    let j = -1;
    for (let i = 0; i < baseT.length; i++) {
      while (j + 1 < htfT.length && htfT[j + 1] <= baseT[i]) j++;
      out[i] = j >= 1 ? vals[j - 1] : NaN;
    }
    return out;
  }

  function vnHM(t) { const d = new Date(t + 7 * 3600e3); return d.getUTCHours() * 100 + d.getUTCMinutes(); }
  function inSession(t, P) {
    if (!P.useSess) return true;
    const h = vnHM(t);
    return P.sessFrom <= P.sessTo ? (h >= P.sessFrom && h < P.sessTo) : (h >= P.sessFrom || h < P.sessTo);
  }

  /* c: nến đã đóng [{t,o,h,l,c}], h1: nến khung lớn cho Pullback, h2: nến khung lớn cho HA Flow */
  function run(c, h1, h2, userP) {
    const P = Object.assign({}, DEF, userP || {});
    const n = c.length;
    const T = c.map(x => x.t), O = c.map(x => x.o), H = c.map(x => x.h), L = c.map(x => x.l), C = c.map(x => x.c);

    // Heikin Ashi
    const haC = C.map((_, i) => (O[i] + H[i] + L[i] + C[i]) / 4);
    const haO = new Array(n).fill(NaN);
    for (let i = 0; i < n; i++) haO[i] = i === 0 ? (O[0] + C[0]) / 2 : (haO[i - 1] + haC[i - 1]) / 2;
    const haH = H.map((h, i) => Math.max(h, haO[i], haC[i]));
    const haL = L.map((l, i) => Math.min(l, haO[i], haC[i]));

    const atr = rma(trueRange(H, L, C), P.atrLen);
    const emaM = ema(C, P.emaM), emaL = ema(C, P.emaL);
    const rs = rsi(C, P.rsiLen);
    const adx = dmiAdx(H, L, C, P.adxLen);
    const lowHA = lowest(haL, P.trailLook), highHA = highest(haH, P.trailLook);
    const swLow = lowest(L, P.pbBars + 1), swHigh = highest(H, P.pbBars + 1);
    const loN = lowest(L, P.pbBars), hiN = highest(H, P.pbBars);

    // khung lớn
    let htfTrend = new Array(n).fill(NaN), htfC2 = new Array(n).fill(NaN), htfE2 = new Array(n).fill(NaN);
    if (h1 && h1.length) {
      const hc = h1.map(x => x.c), e1 = ema(hc, P.emaM), e2 = ema(hc, P.emaL);
      const tr = hc.map((x, k) => (e1[k] > e2[k] && x > e2[k]) ? 1 : (e1[k] < e2[k] && x < e2[k]) ? -1 : 0);
      htfTrend = align(T, h1.map(x => x.t), tr);
    }
    if (h2 && h2.length) {
      const hc = h2.map(x => x.c), e = ema(hc, P.emaM);
      htfC2 = align(T, h2.map(x => x.t), hc);
      htfE2 = align(T, h2.map(x => x.t), e);
    }

    const pct = P.tp1Pct / 100;
    const trades = [], markers = [];
    let tr = null, lastSig = null;

    for (let i = 1; i < n; i++) {
      // ---- quản lý lệnh đang mở ----
      if (tr && i > tr.bar) {
        const isB = tr.dir === 1;
        const hitSL = isB ? L[i] <= tr.curSL : H[i] >= tr.curSL;
        const hitTP1 = isB ? H[i] >= tr.tp1 : L[i] <= tr.tp1;
        const hitTP2 = isB ? H[i] >= tr.tp2 : L[i] <= tr.tp2;
        const rr1 = Math.abs(tr.tp1 - tr.entry) / tr.risk, rr2 = Math.abs(tr.tp2 - tr.entry) / tr.risk;
        let done = false, resR = 0, resType = 0, kind = '';
        if (hitSL) {
          const remR = (isB ? tr.curSL - tr.entry : tr.entry - tr.curSL) / tr.risk;
          if (tr.tp1Hit) {
            resR = pct * rr1 + (1 - pct) * remR; resType = 2;
            kind = remR > 0.05 ? 'TRAIL' : remR >= -0.05 ? 'BE' : 'SL';
          } else { resR = remR; resType = 3; kind = 'SL'; }
          done = true;
        } else {
          if (hitTP1 && !tr.tp1Hit) {
            tr.tp1Hit = true; tr.tp1Time = T[i];
            markers.push({ t: T[i], type: 'tp1', dir: tr.dir, text: 'TP1' });
          }
          if (hitTP2) {
            tr.tp1Hit = true;
            resR = pct * rr1 + (1 - pct) * rr2; resType = 1; kind = 'TP2'; done = true;
          }
          if (!done && tr.tp1Hit) {
            let ns = tr.curSL;
            if (P.moveBE) ns = isB ? Math.max(ns, tr.entry) : Math.min(ns, tr.entry);
            if (P.useTrail) {
              const tv = isB ? lowHA[i] - atr[i] * P.trailBuf : highHA[i] + atr[i] * P.trailBuf;
              if (isFinite(tv)) ns = isB ? Math.max(ns, tv) : Math.min(ns, tv);
            }
            tr.curSL = ns;
          }
        }
        if (done) {
          const rec = Object.assign({}, tr, { exitBar: i, exitTime: T[i], resR, resType, kind, exitPrice: kind === 'TP2' ? tr.tp2 : tr.curSL });
          trades.push(rec);
          markers.push({ t: T[i], type: 'exit', dir: tr.dir, text: kind + ' ' + (resR >= 0 ? '+' : '') + resR.toFixed(2) + 'R', win: resR > 0 });
          tr = null;
        }
      }

      // ---- tín hiệu mới ----
      const cdOk = lastSig === null || (i - lastSig) > P.cooldown;
      if (tr || !cdOk || !inSession(T[i], P)) continue;

      const htfUp = !P.useHtf || htfTrend[i] === 1, htfDn = !P.useHtf || htfTrend[i] === -1;
      const ha2Up = !P.useHtf || htfC2[i] > htfE2[i], ha2Dn = !P.useHtf || htfC2[i] < htfE2[i];
      const touchUp = loN[i] <= emaM[i] + atr[i] * P.touchTol;
      const touchDn = hiN[i] >= emaM[i] - atr[i] * P.touchTol;
      const rsiUp = rs[i] > P.rsiPb && rs[i - 1] <= P.rsiPb;
      const rsiDn = rs[i] < 100 - P.rsiPb && rs[i - 1] >= 100 - P.rsiPb;
      const adxOk = adx[i] > P.adxMin && (!P.adxRising || adx[i] > adx[i - 1]);
      const haBull = haC[i] > haO[i], haBear = haC[i] < haO[i];
      const haBullP = haC[i - 1] > haO[i - 1], haBearP = haC[i - 1] < haO[i - 1];

      const pBuy = P.usePb && emaM[i] > emaL[i] && C[i] > emaM[i] && touchUp && rsiUp && C[i] > O[i] && htfUp;
      const pSell = P.usePb && emaM[i] < emaL[i] && C[i] < emaM[i] && touchDn && rsiDn && C[i] < O[i] && htfDn;
      const hBuy = P.useHaF && haBull && haBearP && C[i] > emaM[i] && adxOk && ha2Up;
      const hSell = P.useHaF && haBear && haBullP && C[i] < emaM[i] && adxOk && ha2Dn;
      const cntB = (pBuy ? 1 : 0) + (hBuy ? 1 : 0), cntS = (pSell ? 1 : 0) + (hSell ? 1 : 0);
      const buy = cntB > 0 && cntS === 0, sell = cntS > 0 && cntB === 0;
      if (!buy && !sell) continue;

      const isB = buy, d = isB ? 1 : -1;
      const src = (isB ? pBuy : pSell) ? 1 : 2;
      let slV, r1, r2;
      if (src === 1) {
        slV = isB ? Math.min(swLow[i] - atr[i] * P.slBuf, C[i] - atr[i] * P.slMinP)
                  : Math.max(swHigh[i] + atr[i] * P.slBuf, C[i] + atr[i] * P.slMinP);
        r1 = P.rr1P; r2 = P.rr2P;
      } else {
        slV = C[i] - d * atr[i] * P.slMultH; r1 = P.rr1H; r2 = P.rr2H;
      }
      const entry = C[i], risk = Math.abs(entry - slV);
      if (!isFinite(risk) || risk <= 0) continue;
      tr = {
        dir: d, src, conf: isB ? cntB : cntS, entry, sl0: slV, curSL: slV, risk,
        tp1: entry + d * risk * r1, tp2: entry + d * risk * r2, tp1Hit: false,
        bar: i, time: T[i], adx: adx[i], rsi: rs[i]
      };
      lastSig = i;
      markers.push({ t: T[i], type: 'open', dir: d, text: (isB ? 'BUY' : 'SELL') + ' ' + (src === 1 ? 'PB' : 'HA') + (tr.conf >= 2 ? '★★' : '') });
    }

    return { P, trades, open: tr, markers, emaM, emaL, adx, n };
  }

  // Điểm QF Score 0–100 cho lệnh đang mở
  function score(open, trades, barsAge, floatR) {
    if (!open) return 0;
    const recent = trades.slice(-20);
    const exp = recent.length >= 3 ? recent.reduce((s, t) => s + t.resR, 0) / recent.length : 0.2; // trung tính khi ít dữ liệu
    const cl = (x, a, b) => Math.max(a, Math.min(b, x));
    let s = 30;
    s += open.conf >= 2 ? 20 : 0;                              // 2 phương pháp cùng báo
    s += 15 * cl(((open.adx || 20) - 20) / 25, 0, 1);          // xu hướng mạnh
    let fresh = cl(1 - barsAge / 6, 0, 1);                     // tín hiệu còn mới
    if (floatR > 0.6) fresh *= 0.5;                            // giá đã chạy xa Entry
    s += 15 * fresh;
    s += 20 * cl((exp + 0.2) / 0.8, 0, 1);                     // kỳ vọng backtest của chính mã này
    if (open.tp1Hit) s -= 5;
    return Math.round(cl(s, 0, 100));
  }

  const api = { DEF, run, score, ema, rma, rsi, dmiAdx };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.QFEngine = api;
})(typeof self !== 'undefined' ? self : this);
