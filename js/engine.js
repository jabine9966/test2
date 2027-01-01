/*
 * 逐笔雷达 · 浏览器端数据引擎（纯手机本地版）
 * 由 sol-trading-radar-api 的 binance / indicators / collector 移植而来，口径保持一致。
 * 直接请求 Binance 公共接口，计算在本机完成，不依赖任何自建服务器。
 */

var RadarBinance = (function () {
  'use strict';
  // 浏览器直接请求 Binance 公共接口（已验证 www.binance.com 返回 Access-Control-Allow-Origin: *）
  // fapi.binance.com 在部分地区返回 451，所以放在备用位置
  var HOSTS = ['https://www.binance.com', 'https://fapi.binance.com'];
  var lastWeight = { value: null, at: 0 };

  async function getJson(path, opts) {
    var timeoutMs = (opts && opts.timeoutMs) || 8000;
    var lastErr = null;
    for (var i = 0; i < HOSTS.length; i++) {
      var ctrl = new AbortController();
      var timer = setTimeout(function () { ctrl.abort(); }, timeoutMs);
      try {
        var res = await fetch(HOSTS[i] + path, { signal: ctrl.signal, headers: { accept: 'application/json' } });
        var w = res.headers.get('x-mbx-used-weight-1m');
        if (w !== null) { lastWeight.value = Number(w); lastWeight.at = Date.now(); }
        if (!res.ok) {
          var err = new Error('HTTP ' + res.status + ' ' + path.split('?')[0]);
          err.status = res.status;
          if (res.status === 429 || res.status === 418) throw err;
          lastErr = err;
          continue;
        }
        return await res.json();
      } catch (e) {
        if (e && (e.status === 429 || e.status === 418)) throw e;
        lastErr = e;
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastErr || new Error('network');
  }

  return { getJson: getJson, lastWeight: lastWeight, HOSTS: HOSTS };
})();

var RadarIndicators = (function () {
  'use strict';
/*
 * 指标与关键价位计算（由前端 tech.js 的纯计算部分原样迁移，不依赖浏览器）。
 * 口径与前端保持一致：EMA/RSI/MACD/ADX/ATR/BOLL/VWAP、摆动点、关键价位聚类。
 */
const TFS = ['5m', '15m', '30m', '1h', '4h'];
const TF_MIN = { '5m': 5, '15m': 15, '30m': 30, '1h': 60, '4h': 240 };
const KLINE_LIMIT = 400;

  /* ---------- 指标计算（标准公式，与页面展示口径一致） ---------- */
  // 指数移动平均：前 period 个有效值的简单平均作为种子，之后按 2/(period+1) 平滑
  function emaArr(vals, period) {
    const out = new Array(vals.length).fill(null);
    const k = 2 / (period + 1);
    let prev = null, sum = 0, cnt = 0;
    for (let i = 0; i < vals.length; i++) {
      const v = vals[i];
      if (v == null) { sum = 0; cnt = 0; prev = null; continue; }
      if (prev == null) {
        sum += v; cnt += 1;
        if (cnt === period) { prev = sum / period; out[i] = prev; }
      } else {
        prev = v * k + prev * (1 - k);
        out[i] = prev;
      }
    }
    return out;
  }

  // RSI（Wilder 平滑）
  function rsiArr(closes, period = 14) {
    const n = closes.length;
    const out = new Array(n).fill(null);
    if (n <= period) return out;
    let gain = 0, loss = 0;
    for (let i = 1; i <= period; i++) {
      const d = closes[i] - closes[i - 1];
      gain += Math.max(d, 0);
      loss += Math.max(-d, 0);
    }
    let ag = gain / period, al = loss / period;
    out[period] = al === 0 ? (ag === 0 ? 50 : 100) : 100 - 100 / (1 + ag / al);
    for (let i = period + 1; i < n; i++) {
      const d = closes[i] - closes[i - 1];
      const g = Math.max(d, 0), l = Math.max(-d, 0);
      ag = (ag * (period - 1) + g) / period;
      al = (al * (period - 1) + l) / period;
      out[i] = al === 0 ? (ag === 0 ? 50 : 100) : 100 - 100 / (1 + ag / al);
    }
    return out;
  }

  // MACD(12,26,9)
  function macdCalc(closes, fast = 12, slow = 26, sig = 9) {
    const ef = emaArr(closes, fast), es = emaArr(closes, slow);
    const line = closes.map((_, i) => (ef[i] != null && es[i] != null ? ef[i] - es[i] : null));
    const signal = emaArr(line, sig);
    const hist = line.map((m, i) => (m != null && signal[i] != null ? m - signal[i] : null));
    return { line, signal, hist };
  }

  function trueRangeArr(candles) {
    return candles.map((c, i) => {
      if (i === 0) return c.high - c.low;
      const pc = candles[i - 1].close;
      return Math.max(c.high - c.low, Math.abs(c.high - pc), Math.abs(c.low - pc));
    });
  }

  // ATR（Wilder 平滑）
  function atrArr(candles, period = 14) {
    const n = candles.length;
    const tr = trueRangeArr(candles);
    const out = new Array(n).fill(null);
    if (n < period) return out;
    let sum = 0;
    for (let i = 0; i < period; i++) sum += tr[i];
    let a = sum / period;
    out[period - 1] = a;
    for (let i = period; i < n; i++) { a = (a * (period - 1) + tr[i]) / period; out[i] = a; }
    return out;
  }

  // ADX（14 周期，Wilder 平滑）+DI / −DI
  function adxCalc(candles, period = 14) {
    const n = candles.length;
    const adx = new Array(n).fill(null), pdi = new Array(n).fill(null), mdi = new Array(n).fill(null);
    if (n < period * 2 + 1) return { adx, pdi, mdi };
    const tr = new Array(n).fill(0), pdm = new Array(n).fill(0), mdm = new Array(n).fill(0);
    for (let i = 1; i < n; i++) {
      const up = candles[i].high - candles[i - 1].high;
      const dn = candles[i - 1].low - candles[i].low;
      pdm[i] = up > dn && up > 0 ? up : 0;
      mdm[i] = dn > up && dn > 0 ? dn : 0;
      const pc = candles[i - 1].close;
      tr[i] = Math.max(candles[i].high - candles[i].low, Math.abs(candles[i].high - pc), Math.abs(candles[i].low - pc));
    }
    let sTr = 0, sP = 0, sM = 0;
    for (let i = 1; i <= period; i++) { sTr += tr[i]; sP += pdm[i]; sM += mdm[i]; }
    const dx = new Array(n).fill(null);
    const calc = (i) => {
      const p = sTr > 0 ? (100 * sP) / sTr : 0;
      const m = sTr > 0 ? (100 * sM) / sTr : 0;
      pdi[i] = p; mdi[i] = m;
      dx[i] = p + m > 0 ? (100 * Math.abs(p - m)) / (p + m) : 0;
    };
    calc(period);
    for (let i = period + 1; i < n; i++) {
      sTr = sTr - sTr / period + tr[i];
      sP = sP - sP / period + pdm[i];
      sM = sM - sM / period + mdm[i];
      calc(i);
    }
    const first = period * 2 - 1;
    if (first >= n) return { adx, pdi, mdi };
    let sum = 0;
    for (let i = period; i <= first; i++) sum += dx[i] || 0;
    let a = sum / period;
    adx[first] = a;
    for (let i = first + 1; i < n; i++) {
      a = (a * (period - 1) + (dx[i] || 0)) / period;
      adx[i] = a;
    }
    return { adx, pdi, mdi };
  }

  // BOLL(20, 2)：中轨 = 20 根均线，上下轨 = 中轨 ± 2 倍总体标准差；width = (上轨 − 下轨) / 中轨
  function bollCalc(closes, period = 20, mult = 2) {
    const n = closes.length;
    const upper = new Array(n).fill(null), mid = new Array(n).fill(null), lower = new Array(n).fill(null), width = new Array(n).fill(null);
    for (let i = period - 1; i < n; i++) {
      let sum = 0;
      for (let j = i - period + 1; j <= i; j++) sum += closes[j];
      const mean = sum / period;
      let sq = 0;
      for (let j = i - period + 1; j <= i; j++) sq += (closes[j] - mean) ** 2;
      const sd = Math.sqrt(sq / period);
      mid[i] = mean;
      upper[i] = mean + mult * sd;
      lower[i] = mean - mult * sd;
      width[i] = mean > 0 ? (upper[i] - lower[i]) / mean : null;
    }
    return { upper, mid, lower, width };
  }

  // 百分位排名：当前值在过去 lookback 根里的位置（0–100）
  function pctRankArr(arr, idx, lookback = 100) {
    if (idx < 0 || idx >= arr.length) return null;
    const cur = arr[idx];
    if (cur == null) return null;
    const win = [];
    for (let j = Math.max(0, idx - lookback + 1); j <= idx; j++) {
      const v = arr[j];
      if (v != null) win.push(v);
    }
    if (win.length < 10) return null;
    const below = win.filter((v) => v < cur).length;
    const equal = win.filter((v) => v === cur).length;
    return ((below + equal * 0.5) / win.length) * 100;
  }

  // 滚动 VWAP：最近 barsPerDay 根 K 线的典型价 (H+L+C)/3 按成交量加权
  function vwapRolling(candles, bars) {
    const n = candles.length;
    const out = new Array(n).fill(null);
    const back = Math.max(1, bars);
    let pv = 0, vol = 0;
    for (let i = 0; i < n; i++) {
      const c = candles[i];
      const tp = ((c.high + c.low + c.close) / 3) * c.volume;
      pv += tp; vol += c.volume;
      if (i >= back) {
        const old = candles[i - back];
        const otp = (old.high + old.low + old.close) / 3;
        pv -= otp * old.volume; vol -= old.volume;
      }
      out[i] = vol > 0 ? pv / vol : null;
    }
    return out;
  }

  function calcSeries(candles, tf) {
    const closes = candles.map((c) => c.close);
    const e9 = emaArr(closes, 9), e21 = emaArr(closes, 21), e50 = emaArr(closes, 50), e200 = emaArr(closes, 200);
    const rsi = rsiArr(closes, 14);
    const macd = macdCalc(closes, 12, 26, 9);
    const adx = adxCalc(candles, 14);
    const atr = atrArr(candles, 14);
    const boll = bollCalc(closes, 20, 2);
    const bbWidthPct = new Array(candles.length).fill(null);
    for (let i = 0; i < candles.length; i++) bbWidthPct[i] = pctRankArr(boll.width, i, 100);
    const barsPerDay = Math.max(1, Math.round(1440 / TF_MIN[tf]));
    const vwap = vwapRolling(candles, barsPerDay);
    return {
      ema9: e9, ema21: e21, ema50: e50, ema200: e200, rsi,
      macdLine: macd.line, macdSignal: macd.signal, macdHist: macd.hist,
      adx: adx.adx, pdi: adx.pdi, mdi: adx.mdi, atr,
      bbUpper: boll.upper, bbMid: boll.mid, bbLower: boll.lower, bbWidth: boll.width, bbWidthPct, vwap,
    };
  }

  /* ---------- 快照与关键价位 ---------- */
  function lastClosed(candles, now) {
    for (let i = candles.length - 1; i >= 0; i--) if (candles[i].closeTime <= now) return i;
    return -1;
  }

  function pick(arr, i) {
    if (!arr || i < 0 || i >= arr.length) return null;
    const v = arr[i];
    return v == null || !Number.isFinite(v) ? null : v;
  }

  // 最近一个已收盘 K 线之前（不含正在形成的那根）的摆动高低点与区间高低
  function swingSnapshot(candles, idx, lookback = 120, L = 3, R = 3, rangeBars = 48) {
    const out = { swingHigh: null, swingHighTime: null, swingLow: null, swingLowTime: null, rangeHigh: null, rangeLow: null };
    if (idx < 0) return out;
    const start = Math.max(L, idx - lookback + 1);
    for (let i = idx - R; i >= start; i--) {
      if (i < L || i + R > idx) continue;
      let isHigh = true, isLow = true;
      for (let j = i - L; j <= i + R; j++) {
        if (j === i) continue;
        if (candles[j].high > candles[i].high) isHigh = false;
        if (candles[j].low < candles[i].low) isLow = false;
      }
      if (isHigh && out.swingHigh == null) { out.swingHigh = candles[i].high; out.swingHighTime = candles[i].time; }
      if (isLow && out.swingLow == null) { out.swingLow = candles[i].low; out.swingLowTime = candles[i].time; }
      if (out.swingHigh != null && out.swingLow != null) break;
    }
    const from = Math.max(0, idx - rangeBars + 1);
    let hi = -Infinity, lo = Infinity;
    for (let i = from; i <= idx; i++) { hi = Math.max(hi, candles[i].high); lo = Math.min(lo, candles[i].low); }
    if (Number.isFinite(hi)) out.rangeHigh = hi;
    if (Number.isFinite(lo)) out.rangeLow = lo;
    return out;
  }

  // 1h 摆动点：左右各 L/R 根 K 线确认，回看 lookback 根（不含正在形成的 K 线）
  function swingPoints(candles, idx, lookback = 160, L = 3, R = 3) {
    const highs = [], lows = [];
    const from = Math.max(L, idx - lookback + 1);
    const to = idx - R;
    for (let i = from; i <= to; i++) {
      let isHigh = true, isLow = true;
      for (let j = i - L; j <= i + R; j++) {
        if (j === i || j < 0 || j > idx) continue;
        if (candles[j].high > candles[i].high) isHigh = false;
        if (candles[j].low < candles[i].low) isLow = false;
      }
      if (isHigh) highs.push({ index: i, price: candles[i].high });
      if (isLow) lows.push({ index: i, price: candles[i].low });
    }
    return { highs, lows };
  }

  // 把价位按距离聚类：与当前簇均值相差 ≤ tol 就并入，簇的个数即触碰次数
  function clusterLevels(points, tol) {
    const sorted = points.slice().sort((a, b) => a.price - b.price);
    const groups = [];
    for (const p of sorted) {
      const g = groups[groups.length - 1];
      if (g && Math.abs(p.price - g.sum / g.count) <= tol) {
        g.sum += p.price; g.count += 1;
      } else {
        groups.push({ sum: p.price, count: 1, source: p.source });
      }
    }
    return groups.map((g) => ({ price: g.sum / g.count, source: g.source, strength: g.count }));
  }

  // 日内 / 前一交易日高低点（UTC 日界）
  function dayRefs(candles, now) {
    const dayStart = Math.floor(now / 86400000) * 86400000;
    const prevStart = dayStart - 86400000;
    let dh = -Infinity, dl = Infinity, ph = -Infinity, pl = Infinity;
    for (const c of candles) {
      if (c.time >= dayStart) { dh = Math.max(dh, c.high); dl = Math.min(dl, c.low); }
      else if (c.time >= prevStart && c.time < dayStart) { ph = Math.max(ph, c.high); pl = Math.min(pl, c.low); }
    }
    return {
      dayHigh: Number.isFinite(dh) ? dh : null, dayLow: Number.isFinite(dl) ? dl : null,
      prevDayHigh: Number.isFinite(ph) ? ph : null, prevDayLow: Number.isFinite(pl) ? pl : null,
    };
  }

  // 关键价位：1h 摆动点 + 1h VWAP + 前日/日内高低 → ATR 聚类 → 现价上下各取最近 5 个
  function keyLevels(candles1h, series1h, now, price, candles15, extras = []) {
    const idx = lastClosed(candles1h, now);
    const ref = price != null ? price : (idx >= 0 ? candles1h[idx].close : null);
    if (idx < 0 || ref == null) return [];
    const atr = pick(series1h.atr, idx) != null ? pick(series1h.atr, idx) : ref * 0.01;
    const tol = Math.max(atr * 0.45, ref * 0.002);
    const { highs, lows } = swingPoints(candles1h, idx, 160, 3, 3);
    const pts = [];
    for (const h of highs) pts.push({ price: h.price, source: '1h 摆动高点' });
    for (const l of lows) pts.push({ price: l.price, source: '1h 摆动低点' });
    for (const e of extras) pts.push(e);
    const d = dayRefs(candles15, now);
    if (d.prevDayHigh != null) pts.push({ price: d.prevDayHigh, source: '前一交易日高点' });
    if (d.prevDayLow != null) pts.push({ price: d.prevDayLow, source: '前一交易日低点' });
    if (d.dayHigh != null) pts.push({ price: d.dayHigh, source: '日内高点' });
    if (d.dayLow != null) pts.push({ price: d.dayLow, source: '日内低点' });
    const merged = clusterLevels(pts, tol);
    const below = merged.filter((g) => g.price < ref - atr * 0.08).sort((a, b) => b.price - a.price).slice(0, 5);
    const above = merged.filter((g) => g.price > ref + atr * 0.08).sort((a, b) => a.price - b.price).slice(0, 5);
    return below.concat(above).map((g) => ({
      kind: g.price >= ref ? 'RESISTANCE' : 'SUPPORT',
      price: g.price, source: g.source, strength: g.strength,
      distancePct: ((g.price - ref) / ref) * 100,
    })).sort((a, b) => b.price - a.price);
  }

  // 单个周期的指标快照（只取已收盘的那根 K 线）
  function tfState(candles, series, tf, now) {
    const c = lastClosed(candles, now);
    if (c < 0) return null;
    const rangeBars = tf === '4h' ? 30 : tf === '5m' ? 96 : 48;
    const sw = swingSnapshot(candles, c, 120, 3, 3, rangeBars);
    const ema50 = pick(series.ema50, c), ema50Prev = pick(series.ema50, c - 5);
    return {
      interval: tf, barTime: candles[c].time, close: candles[c].close,
      ema9: pick(series.ema9, c), ema21: pick(series.ema21, c), ema50, ema200: pick(series.ema200, c),
      ema50Slope: ema50 != null && ema50Prev != null ? ema50 - ema50Prev : null,
      adx: pick(series.adx, c), pdi: pick(series.pdi, c), mdi: pick(series.mdi, c),
      rsi: pick(series.rsi, c), prevRsi: pick(series.rsi, c - 1),
      macdLine: pick(series.macdLine, c), macdSignal: pick(series.macdSignal, c), macdHist: pick(series.macdHist, c),
      prevMacdHist: pick(series.macdHist, c - 1),
      atr: pick(series.atr, c),
      bbUpper: pick(series.bbUpper, c), bbMid: pick(series.bbMid, c), bbLower: pick(series.bbLower, c), bbWidthPct: pick(series.bbWidthPct, c),
      vwap: pick(series.vwap, c),
      swingHigh: sw.swingHigh, swingLow: sw.swingLow, rangeHigh: sw.rangeHigh, rangeLow: sw.rangeLow,
      // 上一根已收盘 K 线的值（信号引擎用于判断交叉与方向变化）
      prevClose: c > 0 ? candles[c - 1].close : null,
      prevEma9: pick(series.ema9, c - 1), prevEma21: pick(series.ema21, c - 1),
      prevAdx: pick(series.adx, c - 1), prevBbUpper: pick(series.bbUpper, c - 1), prevBbLower: pick(series.bbLower, c - 1),
    };
  }

  // 分类判断（一句话概括当前指标状态）
  function classify(g, price) {
    if (!g) return 'K 线未就绪';
    const t = [];
    if (g.rsi != null) t.push(g.rsi >= 70 ? 'RSI 超买区' : g.rsi <= 30 ? 'RSI 超卖区' : g.rsi >= 55 ? 'RSI 偏强' : g.rsi <= 45 ? 'RSI 偏弱' : 'RSI 中性');
    if (g.adx != null) t.push(g.adx >= 25 ? '趋势较强' : g.adx >= 20 ? '趋势中等' : '趋势偏弱');
    if (g.macdHist != null && g.prevMacdHist != null) t.push(g.macdHist >= g.prevMacdHist ? 'MACD 柱改善' : 'MACD 柱走弱');
    if (price != null && g.vwap != null) t.push(price >= g.vwap ? '价格在 VWAP 上方' : '价格在 VWAP 下方');
    return t.join(' · ');
  }

  // 格式化

// 快照组装（对应前端 tech.js 的 computeSnap，去掉了浏览器状态依赖）
function computeSnap(klines, series, now, livePrice) {
  const states = {};
  for (const tf of TFS) states[tf] = klines[tf] && klines[tf].length && series[tf] ? tfState(klines[tf], series[tf], tf, now) : null;
  const refs = dayRefs(klines['15m'] || [], now);
  const price = livePrice != null ? livePrice : (states['5m'] ? states['5m'].close : states['1h'] ? states['1h'].close : null);
  let levels = [];
  if (klines['1h'] && klines['1h'].length && series['1h']) {
    const extras = states['1h'] && states['1h'].vwap != null ? [{ price: states['1h'].vwap, source: '1h VWAP' }] : [];
    levels = keyLevels(klines['1h'], series['1h'], now, price, klines['15m'] || [], extras);
  }
  return { now, price, states, keyLevels: levels, ...refs };
}

return { TFS, TF_MIN, KLINE_LIMIT, calcSeries, tfState, keyLevels, dayRefs, computeSnap, classify };

})();

var RadarEngine = (function () {
  'use strict';
// 行情采集器：服务端统一拉取 Binance 数据并缓存，所有访问者共享同一份结果。
// 统计口径与前端 app.js 保持一致（15 分钟主动买卖、单笔 ≥ 5 万 USDT 的大单、多空比、持仓量）。
const { getJson, lastWeight } = RadarBinance;
const I = RadarIndicators;

const SYMBOL = 'SOLUSDT';
const BIG_USD = 50000;
const WIN_2H = 2 * 60 * 60 * 1000;
const MAX_TRADE_RECORDS = 200000;
const DERIV_DB_NAME = 'solradar-derivatives-v1';
const DERIV_DB_VERSION = 1;
const DERIV_DB_STATE = 'state';
const DERIV_DB_TRADES = 'trades';
const SAMPLE_LIMIT = 500;
const AGGTRADE_MAX_AGE = 48 * 60 * 60 * 1000;
const WIN_15M = 15 * 60 * 1000;
const BIG_BUCKET_MS = 5 * 60 * 1000;
const BIG_BUCKETS = 24;
const CROWD_HIGH = 3;
const CROWD_LOW = 0.5;
const OI_SIGNAL_PCT = 0.3;

const store = {
  ticker: null,
  price: null,
  spark: [],          // 最近 96 根 15m 收盘价 [{t, c}]
  trades: [],         // 最近 2 小时的聚合成交 {id, t, p, q, usd, buy}
  lastAggId: 0,
  klines: {},
  series: {},
  tech: null,
  techAt: 0,
  meta: {},
  ls: null,
  oi: null,
  slowVersion: 0,   // 慢速数据（K 线、多空、持仓量）每次更新 +1，推送端据此决定是否整包下发
  sources: {},
  coverage: { tradesComplete: false, tradesUpdatedAt: 0, restored: false, persistenceAvailable: false, longShortGaps: null },
};

/* ---------- 衍生数据本地持久化 ---------- */
let derivDbPromise = null;
let derivDbHandle = null;
let restorePromise = null;
let restored = false;

function openDerivDb() {
  if (!('indexedDB' in globalThis)) return Promise.reject(new Error('IndexedDB unavailable'));
  if (derivDbPromise) return derivDbPromise;
  derivDbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DERIV_DB_NAME, DERIV_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(DERIV_DB_STATE)) db.createObjectStore(DERIV_DB_STATE, { keyPath: 'key' });
      if (!db.objectStoreNames.contains(DERIV_DB_TRADES)) {
        const st = db.createObjectStore(DERIV_DB_TRADES, { keyPath: 'id' });
        st.createIndex('t', 't', { unique: false });
      }
    };
    req.onsuccess = () => { derivDbHandle = req.result; derivDbHandle.onversionchange = () => derivDbHandle.close(); store.coverage.persistenceAvailable = true; resolve(req.result); };
    req.onerror = () => { derivDbPromise = null; reject(req.error || new Error('IndexedDB open failed')); };
    req.onblocked = () => { derivDbPromise = null; reject(new Error('IndexedDB upgrade blocked')); };
  });
  return derivDbPromise;
}

function idbGet(key) {
  return openDerivDb().then((db) => new Promise((resolve, reject) => {
    const req = db.transaction(DERIV_DB_STATE, 'readonly').objectStore(DERIV_DB_STATE).get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  }));
}

function idbPutState(key, value) {
  return openDerivDb().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(DERIV_DB_STATE, 'readwrite');
    tx.objectStore(DERIV_DB_STATE).put({ key, value, savedAt: Date.now() });
    tx.oncomplete = () => { store.coverage.persistenceAvailable = true; resolve(true); };
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  }));
}

function persistTradeBatch(rows, checkpoint, replaceAll) {
  return openDerivDb().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction([DERIV_DB_STATE, DERIV_DB_TRADES], 'readwrite');
    const state = tx.objectStore(DERIV_DB_STATE);
    const trades = tx.objectStore(DERIV_DB_TRADES);
    if (replaceAll) trades.clear();
    for (const row of rows) trades.put(row);
    state.put({ key: 'aggMeta', value: checkpoint, savedAt: Date.now() });
    const cutoff = Date.now() - WIN_2H;
    const cursorReq = trades.index('t').openCursor(IDBKeyRange.upperBound(cutoff, true));
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (cursor) { cursor.delete(); cursor.continue(); }
    };
    tx.oncomplete = () => { store.coverage.persistenceAvailable = true; resolve(true); };
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  }));
}

function loadRecentTrades(cutoff) {
  return openDerivDb().then((db) => new Promise((resolve, reject) => {
    const req = db.transaction(DERIV_DB_TRADES, 'readonly').objectStore(DERIV_DB_TRADES)
      .index('t').getAll(IDBKeyRange.lowerBound(cutoff));
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  }));
}

async function restoreDerivatives() {
  if (restored) return;
  try {
    const [meta, oi, ls] = await Promise.all([idbGet('aggMeta'), idbGet('oi'), idbGet('ls')]);
    if (oi && oi.value) store.oi = oi.value;
    if (ls && ls.value) {
      store.ls = ls.value;
      store.coverage.longShortGaps = [store.ls.marketAcc, store.ls.topPos, store.ls.topAcc, store.ls.taker]
        .reduce((sum, series) => sum + countFiveMinuteGaps(series, Date.now()), 0);
    }
    const checkpoint = meta && meta.value;
    const now = Date.now();
    if (checkpoint && checkpoint.lastAggId > 0 && checkpoint.savedAt > now - AGGTRADE_MAX_AGE) {
      store.trades = await loadRecentTrades(now - WIN_2H);
      store.trades.sort((a, b) => a.id - b.id);
      if (store.trades.length > MAX_TRADE_RECORDS) store.trades.splice(0, store.trades.length - MAX_TRADE_RECORDS);
      store.lastAggId = checkpoint.lastAggId;
      store.coverage.tradesComplete = checkpoint.tradesComplete === true;
      store.coverage.tradesUpdatedAt = checkpoint.savedAt;
    }
  } catch (e) {
    // 本地存储不可用时仍允许在线采集；状态会通过 sources 暴露。
    store.coverage.persistenceAvailable = false;
    store.sources.persistence = { ok: false, at: Date.now(), err: String(e.message || e), fails: 1 };
  }
  restored = true;
  store.coverage.restored = true;
  if (!store.lastAggId) await seedTrades();
}

async function clearPersistentData() {
  active = false;
  listener = null;
  jobs.forEach((j) => j.stop());
  if (pushTimer) clearInterval(pushTimer);
  pushTimer = null;
  if (derivDbHandle) { derivDbHandle.close(); derivDbHandle = null; }
  derivDbPromise = null;
  if (!('indexedDB' in globalThis)) return true;
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(DERIV_DB_NAME);
    req.onsuccess = () => resolve(true);
    req.onerror = () => reject(req.error || new Error('IndexedDB delete failed'));
    req.onblocked = () => reject(new Error('IndexedDB deletion blocked by another open page'));
  });
}

/* ---------- 工具 ---------- */
function mark(name, ok, err) {
  const s = store.sources[name] || (store.sources[name] = { ok: false, at: 0, err: null, fails: 0, okCount: 0 });
  s.at = Date.now();
  if (ok) { s.ok = true; s.err = null; s.fails = 0; s.okCount += 1; }
  else { s.ok = false; s.err = String(err && err.message ? err.message : err); s.fails += 1; }
}

// 定时任务：成功按固定间隔执行；失败后按 2 倍退避，最长 10 分钟，恢复后回到正常间隔。
// 页面切到后台时 stop()，回到前台时 start()，数据缓存保留，只是暂停请求。
let active = false;
function schedule(name, intervalMs, fn) {
  let wait = 0, running = false, timer = null;
  const run = async () => {
    timer = null;
    if (!active || running) return;
    running = true;
    try {
      await fn();
      mark(name, true);
      wait = 0;
    } catch (e) {
      mark(name, false, e);
      wait = Math.min(Math.max(wait, intervalMs) * 2, 10 * 60 * 1000);
    } finally {
      running = false;
      if (active) timer = setTimeout(run, wait || intervalMs);
    }
  };
  return {
    start() { if (!timer && !running) run(); },
    stop() { if (timer) clearTimeout(timer); timer = null; },
  };
}

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

function normTrade(r) {
  return { id: r.a, p: num(r.p), q: num(r.q), t: r.T, usd: num(r.p) * num(r.q), buy: !r.m };
}

/* ---------- 逐笔成交（aggTrades） ---------- */
// 启动时补齐最近 2 小时：第一页按时间查，之后按编号连续翻页
async function seedTrades() {
  const start = Date.now() - WIN_2H;
  const byId = new Map();
  let truncated = false;
  let rows = await getJson(`/fapi/v1/aggTrades?symbol=${SYMBOL}&startTime=${start}&limit=1000`);
  if (!Array.isArray(rows)) throw new Error('bad aggTrades payload');
  for (let page = 0; ; page++) {
    for (const r of rows) byId.set(r.a, normTrade(r));
    if (rows.length < 1000) break;
    if (page >= 200) { truncated = true; break; }
    const fromId = rows[rows.length - 1].a + 1;
    rows = await getJson(`/fapi/v1/aggTrades?symbol=${SYMBOL}&fromId=${fromId}&limit=1000`);
    if (!Array.isArray(rows)) throw new Error('bad aggTrades payload');
  }
  store.trades = [...byId.values()].sort((a, b) => a.id - b.id);
  if (store.trades.length > MAX_TRADE_RECORDS) store.trades.splice(0, store.trades.length - MAX_TRADE_RECORDS);
  store.lastAggId = store.trades.length ? store.trades[store.trades.length - 1].id : 0;
  store.coverage.tradesUpdatedAt = Date.now();
  store.coverage.tradesComplete = !truncated && store.trades.length < MAX_TRADE_RECORDS;
  await persistTradeBatch(store.trades, { lastAggId: store.lastAggId, savedAt: Date.now(), tradesComplete: store.coverage.tradesComplete }, true).catch((e) => {
    store.coverage.persistenceAvailable = false;
    store.sources.persistence = { ok: false, at: Date.now(), err: String(e.message || e), fails: 1 };
  });
}

// 增量：从上次记住的编号往后取新成交
async function pollTrades() {
  if (!store.lastAggId) { await seedTrades(); return; }
  let fromId = store.lastAggId + 1;
  const added = [];
  let reachedTail = false;
  for (let page = 0; page < 20; page++) {
    const rows = await getJson(`/fapi/v1/aggTrades?symbol=${SYMBOL}&fromId=${fromId}&limit=1000`);
    if (!Array.isArray(rows)) throw new Error('bad aggTrades payload');
    for (const r of rows) if (r.a > store.lastAggId) added.push(normTrade(r));
    if (rows.length < 1000) { reachedTail = true; break; }
    fromId = rows[rows.length - 1].a + 1;
  }
  if (added.length) {
    store.trades.push(...added);
    store.lastAggId = added[added.length - 1].id;
  }
  const cutoff = Date.now() - WIN_2H;
  let i = 0;
  while (i < store.trades.length && store.trades[i].t < cutoff) i++;
  if (i) store.trades.splice(0, i);
  if (store.trades.length > MAX_TRADE_RECORDS) store.trades.splice(0, store.trades.length - MAX_TRADE_RECORDS);
  store.coverage.tradesUpdatedAt = Date.now();
  store.coverage.tradesComplete = reachedTail && store.trades.length < MAX_TRADE_RECORDS;
  await persistTradeBatch(added, { lastAggId: store.lastAggId, savedAt: Date.now(), tradesComplete: store.coverage.tradesComplete }, false).catch((e) => {
    store.coverage.persistenceAvailable = false;
    store.sources.persistence = { ok: false, at: Date.now(), err: String(e.message || e), fails: 1 };
  });
}

function flowStats(now) {
  const from = now - WIN_15M;
  let buy = 0, sell = 0, nb = 0, ns = 0;
  for (const x of store.trades) {
    if (x.t < from) continue;
    if (x.buy) { buy += x.usd; nb += 1; } else { sell += x.usd; ns += 1; }
  }
  const total = buy + sell;
  return {
    windowMin: 15, count: nb + ns, buyCount: nb, sellCount: ns,
    buyQuote: buy, sellQuote: sell, netQuote: buy - sell,
    buyShare: total > 0 ? buy / total : null,
  };
}

function bigWindow(now, ms, allQuote15m) {
  const from = now - ms;
  let n = 0, buy = 0, sell = 0, nb = 0, ns = 0;
  for (const x of store.trades) {
    if (x.t < from || x.usd < BIG_USD) continue;
    n += 1;
    if (x.buy) { buy += x.usd; nb += 1; } else { sell += x.usd; ns += 1; }
  }
  const total = buy + sell;
  return {
    count: n, total, buy, sell, buyCount: nb, sellCount: ns,
    buyShare: total > 0 ? buy / total : null,
    shareOfAll15m: allQuote15m > 0 && ms === WIN_15M ? total / allQuote15m : null,
  };
}

function bigSpark(now) {
  const exactStart = now - WIN_2H;
  const start = Math.floor(exactStart / BIG_BUCKET_MS) * BIG_BUCKET_MS;
  const count = Math.ceil((now - start) / BIG_BUCKET_MS);
  const buckets = Array.from({ length: count }, (_, i) => ({ t: start + i * BIG_BUCKET_MS, buy: 0, sell: 0 }));
  for (const x of store.trades) {
    if (x.t < exactStart || x.usd < BIG_USD) continue;
    const idx = Math.min(count - 1, Math.floor((x.t - start) / BIG_BUCKET_MS));
    if (x.buy) buckets[idx].buy += x.usd; else buckets[idx].sell += x.usd;
  }
  return buckets;
}

// CVD（累计成交量差）：每 5 分钟的主动买入额 − 主动卖出额，并按时间累计（窗口：最近 2 小时）
const CVD_BUCKET_MS = 5 * 60 * 1000;
function cvdSnapshot(now) {
  const exactStart = now - WIN_2H;
  const start = Math.floor(exactStart / CVD_BUCKET_MS) * CVD_BUCKET_MS;
  const N = Math.ceil((now - start) / CVD_BUCKET_MS);
  const buy = new Array(N).fill(0), sell = new Array(N).fill(0);
  const from5 = now - 5 * 60 * 1000, from15 = now - WIN_15M, from60 = now - 60 * 60 * 1000;
  let d5 = 0, d15 = 0, d60 = 0;
  for (const x of store.trades) {
    if (x.t < exactStart) continue;
    const idx = Math.min(N - 1, Math.floor((x.t - start) / CVD_BUCKET_MS));
    if (x.buy) buy[idx] += x.usd; else sell[idx] += x.usd;
    const sgn = x.buy ? x.usd : -x.usd;
    if (x.t >= from60) d60 += sgn;
    if (x.t >= from15) d15 += sgn;
    if (x.t >= from5) d5 += sgn;
  }
  let cum = 0;
  const series = buy.map((b, i) => {
    const delta = b - sell[i];
    cum += delta;
    return { t: start + i * CVD_BUCKET_MS, buy: b, sell: sell[i], delta, cvd: cum };
  });
  // 窗口内的 CVD 变化 = 该窗口内所有成交的 (买入 − 卖出)
  return { bucketMin: 5, windowMin: 120, series, cvd: cum, windows: { '5m': d5, '15m': d15, '1h': d60, '2h': cum } };
}

function tradeSnapshot(now) {
  const flow = flowStats(now);
  const all15 = flow.buyQuote + flow.sellQuote;
  return {
    flow,
    big: {
      '5m': bigWindow(now, 5 * 60 * 1000, all15),
      '15m': bigWindow(now, WIN_15M, all15),
      '2h': bigWindow(now, WIN_2H, all15),
    },
    bigSpark: bigSpark(now),
    cvd: cvdSnapshot(now),
    tradeCount2h: store.trades.length,
  };
}

/* ---------- 多空比 / 持仓量（bapi，5 分钟粒度） ---------- */
function toRatioRows(rows) {
  if (!Array.isArray(rows)) return [];
  const seen = new Set(); const out = [];
  for (const r of rows) {
    const t = num(r.timestamp), long = num(r.longAccount), shortRaw = num(r.shortAccount);
    if (!(t > 0) || seen.has(t) || !(long > 0)) continue;
    const short = shortRaw > 0 ? shortRaw : Math.max(0, 1 - long);
    const ratio = num(r.longShortRatio) > 0 ? num(r.longShortRatio) : (short > 0 ? long / short : 0);
    if (!(ratio > 0)) continue;
    seen.add(t); out.push({ t, long, short, ratio });
  }
  return out.sort((a, b) => a.t - b.t);
}

function toTakerRows(rows) {
  if (!Array.isArray(rows)) return [];
  const seen = new Set(); const out = [];
  for (const r of rows) {
    const t = num(r.timestamp), buy = num(r.buyVol), sell = num(r.sellVol);
    if (!(t > 0) || seen.has(t) || buy < 0 || sell < 0 || !(buy + sell > 0)) continue;
    seen.add(t);
    out.push({ t, buy, sell, share: buy / (buy + sell), ratio: sell > 0 ? buy / sell : 0 });
  }
  return out.sort((a, b) => a.t - b.t);
}

function mergeTailRows(previous, incoming, limit = SAMPLE_LIMIT) {
  const byTime = new Map();
  for (const row of (previous || [])) byTime.set(row.t, row);
  for (const row of (incoming || [])) byTime.set(row.t, row);
  return [...byTime.values()].sort((a, b) => a.t - b.t).slice(-limit);
}

function toOiRows(rows) {
  if (!Array.isArray(rows)) return [];
  const seen = new Set(); const out = [];
  for (const r of rows) {
    const t = num(r.timestamp), coins = num(r.sumOpenInterest), usd = num(r.sumOpenInterestValue);
    if (!(t > 0) || seen.has(t) || !(coins > 0) || !(usd > 0)) continue;
    seen.add(t); out.push({ t, coins, usd });
  }
  return out.sort((a, b) => a.t - b.t);
}

// 取离目标时间最近的一格（允许偏差 15 分钟）
function nearest(rows, target) {
  let best = null, bestD = Infinity;
  for (const r of rows) {
    const d = Math.abs(r.t - target);
    if (d < bestD) { best = r; bestD = d; }
  }
  return best && bestD <= 5 * 60 * 1000 + 1000 ? best : null;
}

const pct = (a, b) => (a != null && b != null && b !== 0 ? ((a - b) / b) * 100 : null);

function countFiveMinuteGaps(rows, now) {
  const cutoff = now - 2 * 60 * 60 * 1000;
  const recent = (rows || []).filter((r) => r.t >= cutoff && r.t <= now + 60 * 1000).sort((a, b) => a.t - b.t);
  if (!recent.length) return 24;
  let gaps = 0;
  if (recent[0].t - cutoff > 10 * 60 * 1000) gaps += Math.max(1, Math.floor((recent[0].t - cutoff) / (5 * 60 * 1000)) - 1);
  for (let i = 1; i < recent.length; i++) {
    const steps = Math.round((recent[i].t - recent[i - 1].t) / (5 * 60 * 1000));
    if (steps > 1 && Math.abs((recent[i].t - recent[i - 1].t) - steps * 5 * 60 * 1000) <= 60 * 1000) gaps += steps - 1;
  }
  if (recent.length && now - recent[recent.length - 1].t > 10 * 60 * 1000) {
    gaps += Math.max(1, Math.floor((now - recent[recent.length - 1].t) / (5 * 60 * 1000)) - 1);
  }
  return gaps;
}

async function pollLongShort() {
  const q = `symbol=${SYMBOL}&period=5m&limit=${SAMPLE_LIMIT}`;
  const base = '/bapi/futures/v1/public/future/data';
  const [ma, tp, ta, tk] = await Promise.all([
    getJson(`${base}/globalLongShortAccountRatio?${q}`),
    getJson(`${base}/topLongShortPositionRatio?${q}`),
    getJson(`${base}/topLongShortAccountRatio?${q}`),
    getJson(`${base}/takerlongshortRatio?${q}`),
  ]);
  const marketAcc = toRatioRows(ma), topPos = toRatioRows(tp), topAcc = toRatioRows(ta), taker = toTakerRows(tk);
  if (!marketAcc.length || !topPos.length) throw new Error('bad long/short payload');
  const lastM = marketAcc[marketAcc.length - 1], lastT = topPos[topPos.length - 1];
  const hourAgo = lastM.t - 60 * 60 * 1000;
  const prevM = nearest(marketAcc, hourAgo), prevT = nearest(topPos, hourAgo);
  // 大户 vs 散户：大户持仓比与市场账户比之差（口径不同，仅作方向参考）
  const diverge = lastT.ratio - lastM.ratio;
  const crowd = lastM.ratio >= CROWD_HIGH && lastT.ratio >= CROWD_HIGH ? 'long'
    : lastM.ratio <= CROWD_LOW && lastT.ratio <= CROWD_LOW ? 'short' : 'none';
  store.slowVersion += 1;
  store.ls = {
    updatedAt: Date.now(),
    marketAcc: mergeTailRows(store.ls && store.ls.marketAcc, marketAcc),
    topPos: mergeTailRows(store.ls && store.ls.topPos, topPos),
    topAcc: mergeTailRows(store.ls && store.ls.topAcc, topAcc),
    taker: mergeTailRows(store.ls && store.ls.taker, taker),
    latest: {
      marketRatio: lastM.ratio, marketRatioDelta1h: prevM ? lastM.ratio - prevM.ratio : null,
      topPosRatio: lastT.ratio, topPosRatioDelta1h: prevT ? lastT.ratio - prevT.ratio : null,
      diverge, crowd,
      takerShare: taker.length ? taker[taker.length - 1].share : null,
    },
  };
  store.coverage.longShortGaps = [store.ls.marketAcc, store.ls.topPos, store.ls.topAcc, store.ls.taker]
    .reduce((sum, series) => sum + countFiveMinuteGaps(series, Date.now()), 0);
  await idbPutState('ls', store.ls).catch((e) => {
    store.coverage.persistenceAvailable = false;
    store.sources.persistence = { ok: false, at: Date.now(), err: String(e.message || e), fails: 1 };
  });
}

function oiSignalFor(pChg, oChg) {
  let signal = '变化不明显';
  if (pChg != null && oChg != null) {
    const up = (v) => v >= OI_SIGNAL_PCT, down = (v) => v <= -OI_SIGNAL_PCT;
    if (up(pChg) && up(oChg)) signal = '新多进场';
    else if (up(pChg) && down(oChg)) signal = '空头回补';
    else if (down(pChg) && up(oChg)) signal = '新空进场';
    else if (down(pChg) && down(oChg)) signal = '多头离场';
  }
  return signal;
}

// K 线更新后，用最新价格重算持仓量信号（避免持仓量先于 K 线返回时信号长期缺失）
function recalcOiSignal() {
  if (!store.oi || !store.oi.rows || !store.oi.rows.length) return;
  const rows = store.oi.rows;
  const last = rows[rows.length - 1];
  const prev1h = nearest(rows, last.t - 60 * 60 * 1000);
  const px = store.spark;
  const pChg = pct(px.length ? px[px.length - 1].c : null, px.length >= 5 ? px[px.length - 5].c : null);
  const oChg = prev1h ? pct(last.usd, prev1h.usd) : null;
  store.oi.latest.priceChg1h = pChg;
  store.oi.latest.signal = oiSignalFor(pChg, oChg);
  store.slowVersion += 1;
}

async function pollOpenInterest() {
  const rows = toOiRows(await getJson(`/bapi/futures/v1/public/future/data/openInterestHist?symbol=${SYMBOL}&period=5m&limit=${SAMPLE_LIMIT}`));
  if (!rows.length) throw new Error('bad open interest payload');
  const last = rows[rows.length - 1];
  const prev1h = nearest(rows, last.t - 60 * 60 * 1000);
  const prev2h = nearest(rows, last.t - 2 * 60 * 60 * 1000);
  // 价格：15m K 线收盘价，与 1 小时前比较；持仓量：5m 数据，与 1 小时前比较
  const px = store.spark;
  const priceNow = px.length ? px[px.length - 1].c : null;
  const priceHourAgo = px.length >= 5 ? px[px.length - 5].c : null;
  const pChg = pct(priceNow, priceHourAgo);
  const oChg = prev1h ? pct(last.usd, prev1h.usd) : null;
  const signal = oiSignalFor(pChg, oChg);
  store.slowVersion += 1;
  const mergedOiRows = mergeTailRows(store.oi && store.oi.rows, rows);
  store.oi = {
    updatedAt: Date.now(),
    rows: mergedOiRows,
    latest: {
      usd: last.usd, coins: last.coins,
      chg1h: oChg,
      chg2h: prev2h ? pct(last.usd, prev2h.usd) : null,
      priceChg1h: pChg,
      signal,
    },
  };
  await idbPutState('oi', store.oi).catch((e) => {
    store.coverage.persistenceAvailable = false;
    store.sources.persistence = { ok: false, at: Date.now(), err: String(e.message || e), fails: 1 };
  });
}

/* ---------- K 线与技术指标 ---------- */
function mapKlines(rows) {
  const out = [];
  for (const r of rows) {
    const c = { time: Number(r[0]), open: Number(r[1]), high: Number(r[2]), low: Number(r[3]), close: Number(r[4]), volume: Number(r[5]), closeTime: Number(r[6]) };
    if (c.time > 0 && c.close > 0 && Number.isFinite(c.closeTime)) out.push(c);
  }
  return out;
}

async function pollKlines() {
  const results = await Promise.allSettled(I.TFS.map(async (tf) => {
    const previous = store.klines[tf] || [];
    const lastTime = previous.length ? previous[previous.length - 1].time : 0;
    const query = lastTime
      ? `symbol=${SYMBOL}&interval=${tf}&startTime=${lastTime}&limit=${I.KLINE_LIMIT}`
      : `symbol=${SYMBOL}&interval=${tf}&limit=${I.KLINE_LIMIT}`;
    const rows = await getJson(`/fapi/v1/klines?${query}`);
    if (!Array.isArray(rows) || (!previous.length && rows.length < 2) || (previous.length && !rows.length)) throw new Error(`bad klines ${tf}`);
    const incoming = mapKlines(rows);
    const byTime = new Map(previous.map((c) => [c.time, c]));
    for (const candle of incoming) byTime.set(candle.time, candle);
    const candles = [...byTime.values()].sort((a, b) => a.time - b.time).slice(-I.KLINE_LIMIT);
    if (candles.length < 2) throw new Error(`bad klines ${tf}`);
    return [tf, candles];
  }));
  let any = false;
  for (const r of results) {
    if (r.status !== 'fulfilled') continue;
    const [tf, candles] = r.value;
    store.klines[tf] = candles;
    store.series[tf] = I.calcSeries(candles, tf);
    any = true;
  }
  if (!any) throw new Error('all kline requests failed');
  const k15 = store.klines['15m'] || [];
  store.spark = k15.slice(-96).map((c) => ({ t: c.time, c: c.close }));
  recalcOiSignal();
  store.meta = {};
  for (const tf of I.TFS) {
    const ks = store.klines[tf];
    if (ks && ks.length) store.meta[tf] = { count: ks.length, lastCloseTime: ks[ks.length - 1].closeTime };
  }
  const snap = I.computeSnap(store.klines, store.series, Date.now(), store.price);
  for (const tf of I.TFS) if (snap.states[tf]) snap.states[tf].summary = I.classify(snap.states[tf], snap.price);
  snap.meta = store.meta;
  snap.updatedAt = Date.now();
  store.tech = snap;
  store.techAt = snap.updatedAt;
  store.slowVersion += 1;
}

async function pollTicker() {
  const t = await getJson(`/fapi/v1/ticker/24hr?symbol=${SYMBOL}`);
  store.ticker = {
    last: num(t.lastPrice), open: num(t.openPrice), change: num(t.priceChange), changePct: num(t.priceChangePercent),
    high: num(t.highPrice), low: num(t.lowPrice), volume: num(t.volume), quoteVolume: num(t.quoteVolume),
    updatedAt: Date.now(),
  };
  store.price = store.ticker.last;
}

/* ---------- 对外快照 ---------- */
// 快速部分：价格与成交统计（每次推送都带上，体积很小）
function fastSnapshot() {
  const now = Date.now();
  const trades = tradeSnapshot(now);
  return {
    ts: now,
    symbol: SYMBOL,
    price: store.ticker,
    flow: trades.flow,
    big: trades.big,
    bigSpark: trades.bigSpark,
    cvd: trades.cvd,
    tradeCount2h: trades.tradeCount2h,
    sources: store.sources,
    binanceWeight1m: lastWeight.value,
    coverage: store.coverage,
  };
}

// 慢速部分：仅在有更新时整包下发
function slowSnapshot() {
  return {
    version: store.slowVersion,
    spark: store.spark,
    longShort: store.ls,
    openInterest: store.oi,
    tech: store.tech,
  };
}

function snapshot() {
  return { ...fastSnapshot(), ...slowSnapshot() };
}

/* ---------- 对外接口：启动 / 停止 / 推送 ---------- */
const jobs = [
  schedule('ticker', 3000, pollTicker),
  schedule('trades', 5000, pollTrades),
  schedule('klines', 30000, pollKlines),
  schedule('longShort', 5 * 60 * 1000, pollLongShort),
  schedule('openInterest', 5 * 60 * 1000, pollOpenInterest),
];

let pushTimer = null;
let listener = null;
let lastSlowVersion = -1;

// 与原后端 SSE 语义一致：慢速数据有更新 → 整包 snapshot；否则 → 快速部分 tick
function emit() {
  if (!listener) return;
  if (store.slowVersion !== lastSlowVersion) {
    lastSlowVersion = store.slowVersion;
    listener('snapshot', snapshot());
  } else {
    listener('tick', fastSnapshot());
  }
}

function start(onPush) {
  if (pushTimer) clearInterval(pushTimer);   // 重复 start 时不叠加定时器
  listener = onPush;
  active = true;
  lastSlowVersion = -1;      // 新订阅者先拿到完整数据
  if (!restorePromise) restorePromise = restoreDerivatives();
  restorePromise.then(() => {
    if (!active) return;
    jobs.forEach((j) => j.start());
    emit();
  }).catch((e) => {
    store.sources.restore = { ok: false, at: Date.now(), err: String(e.message || e), fails: 1 };
    if (active) jobs.forEach((j) => j.start());
  });
  pushTimer = setInterval(emit, 5000);
}

function stop() {
  active = false;
  listener = null;
  jobs.forEach((j) => j.stop());
  if (pushTimer) clearInterval(pushTimer);
  pushTimer = null;
}


  return { start: start, stop: stop, snapshot: snapshot, fastSnapshot: fastSnapshot, slowSnapshot: slowSnapshot, clearPersistentData: clearPersistentData, store: store };
})();
