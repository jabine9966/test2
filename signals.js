/* 交易信号引擎：只读页面已有的行情数据，不单独发起请求。
   - 事件触发：15 分钟 K 线收盘、资金流 / 多空 / 持仓 / 巨鲸数据更新、价格穿过关键价位时，扫描六组数据并打分；
   - 复核：每次价格刷新（约 5 秒）检查“生效中”记录是否仍成立；
   - 打分把六组数据按权重合成 -100 到 +100 的评分，再结合触发类型给出“趋势增强 / 超买超卖警示 / 分歧观望”；
   - 记录保存在本机浏览器，最多保留最近 10 条。 */
(function () {
  'use strict';

  const MAX_RECORDS = 10;
  const STORE_KEY = 'solradar.signals.v1';
  const WHALE_KEY = 'solradar.whales.snapshot';
  const CANDLE_MS = 15 * 60 * 1000;
  const DEBOUNCE_MS = 450;
  const EXPIRE_MS = 4 * 60 * 60 * 1000;
  const FLAT_EXPIRE_MS = 45 * 60 * 1000;
  const INVALID_MOVE = 0.006; // 价格反向 0.6% 视为该信号失效
  const WHALE_STALE_MS = 2 * 60 * 60 * 1000;
  const TFS = ['5m', '15m', '30m', '1h', '4h'];
  const TF_WEIGHT = { '5m': 0.15, '15m': 0.25, '30m': 0.2, '1h': 0.25, '4h': 0.15 };
  const GROUPS = [
    { key: 'tech', name: '技术指标', weight: 30 },
    { key: 'flow', name: '资金与成交', weight: 22 },
    { key: 'ls', name: '多空与情绪', weight: 16 },
    { key: 'oi', name: '持仓量', weight: 12 },
    { key: 'levels', name: '关键价位', weight: 8 },
    { key: 'whales', name: '巨鲸与聪明钱', weight: 12 },
  ];
  const PRIORITY = { rsi_ob: 1, rsi_os: 1, boll_up: 1, boll_dn: 1, crowd_long: 1, crowd_short: 1 };
  const FAMILY = {
    rsi_ob: 'tech', rsi_os: 'tech', boll_up: 'tech', boll_dn: 'tech', macd_gold: 'tech', macd_dead: 'tech',
    ema_up: 'tech', ema_dn: 'tech', adx_up: 'tech', adx_dn: 'tech',
    level_up: 'levels', level_dn: 'levels',
    flow_buy: 'flow', flow_sell: 'flow', big_buy: 'flow', big_sell: 'flow',
    crowd_long: 'ls', crowd_short: 'ls', taker_buy: 'ls', taker_sell: 'ls',
    oi_state: 'oi', whales_long: 'whales', whales_short: 'whales',
  };

  /* ---------- 小工具 ---------- */
  const pad2 = (n) => String(n).padStart(2, '0');
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const round2 = (v) => Math.round(v * 100) / 100;
  const pick = (arr, i) => {
    if (!arr || i < 0 || i >= arr.length) return null;
    const v = arr[i];
    return v == null || !Number.isFinite(v) ? null : v;
  };
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function lsSigned(v, digits) {
    return `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(digits)}`;
  }

  window.SignalsModule = function (ctx) {
    const state = ctx.state;
    const serverNow = ctx.serverNow;
    const $ = ctx.$;
    const canRun = () => (ctx.canRun ? ctx.canRun() : true);
    const bootAt = Date.now();

    /* ---------- 格式化（北京时间） ---------- */
    function fmtTime(ms) {
      if (!ms) return '—';
      const d = new Date(ms + 8 * 3600 * 1000);
      return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
    }
    function fmtHms(ms) {
      if (!ms) return '—';
      const d = new Date(ms + 8 * 3600 * 1000);
      return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
    }
    function fmtFull(ms) {
      if (!ms) return '—';
      const d = new Date(ms + 8 * 3600 * 1000);
      return `${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
    }
    function fmtPrice(v) {
      if (v == null || !Number.isFinite(Number(v))) return '—';
      const dec = state.symbol && Number.isFinite(state.symbol.decimals) ? state.symbol.decimals : 2;
      return Number(v).toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec });
    }
    function fmtCompactUSDT(v) {
      const n = Number(v);
      if (!Number.isFinite(n)) return '—';
      const a = Math.abs(n);
      const sign = n < 0 ? '-' : '';
      if (a >= 1e8) return `${sign}$${(a / 1e8).toFixed(2)}亿`;
      if (a >= 1e4) return `${sign}$${(a / 1e4).toFixed(2)}万`;
      return `${sign}$${a.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    }
    function fmtSignedUSDT(v) { return `${v > 0 ? '+' : ''}${fmtCompactUSDT(v)}`; }

    /* ---------- 数据读取 ---------- */

    // 某个周期最近一根已收盘 K 线的指标值（后端已计算好，直接读取快照）
    function tfView(tf) {
      const tech = state.tech;
      if (!tech || !tech.loaded || !tech.snap || !tech.snap.states) return null;
      const meta = tech.snap.meta && tech.snap.meta[tf];
      if (!meta || meta.count < 60) return null;
      const g = tech.snap.states[tf];
      if (!g || g.barTime == null) return null;
      return Object.assign({ tf }, g);
    }

    // 主动买卖 15 分钟窗口与大单 15 分钟 / 2 小时统计（与页面同一口径）
    // 成交统计直接读取后端算好的结果（state.flow / state.big），不再遍历原始成交
    function flowStats() {
      const f = state.flow;
      if (!f || !state.got || !state.got.trades) return { ready: false };
      const totalQuote = f.buyQuote + f.sellQuote;
      const b5 = state.big && state.big['15m'] ? state.big['15m'] : { count: 0, buy: 0, sell: 0 };
      const b2 = state.big && state.big['2h'] ? state.big['2h'] : { count: 0, buy: 0, sell: 0 };
      return {
        ready: totalQuote > 0, anchor: state.flowAnchor, totalQuote,
        big: { c15: b5.count, b15: b5.buy, s15: b5.sell, c2h: b2.count, b2h: b2.buy, s2h: b2.sell },
        buyQuote: f.buyQuote, sellQuote: f.sellQuote, net: f.buyQuote - f.sellQuote,
        share: totalQuote > 0 ? f.buyQuote / totalQuote : 0.5,
      };
    }

    // 主动买盘占比变化：用引擎自己采样的结果（约每 10 秒一个点，最多留 30 分钟）
    const flowSamples = [];
    function sampleFlow(fs) {
      if (!fs || !fs.ready) return;
      const last = flowSamples[flowSamples.length - 1];
      if (last && fs.anchor - last.t < 5000) { last.share = fs.share; return; }
      if (last && fs.anchor <= last.t) { last.share = fs.share; return; }
      flowSamples.push({ t: fs.anchor, share: fs.share });
      const cutoff = fs.anchor - 30 * 60 * 1000;
      while (flowSamples.length > 1 && flowSamples[0].t < cutoff) flowSamples.shift();
    }
    function flowShareChange() {
      if (flowSamples.length < 2) return null;
      const last = flowSamples[flowSamples.length - 1];
      const target = last.t - 5 * 60 * 1000;
      let best = null, bd = Infinity;
      for (let i = 0; i < flowSamples.length - 1; i++) {
        const d = Math.abs(flowSamples[i].t - target);
        if (d < bd) { bd = d; best = flowSamples[i]; }
      }
      if (!best || bd > 150000) return null;
      return (last.share - best.share) * 100;
    }

    function lsPointNear(rows, target) {
      let best = null, bd = Infinity;
      for (const r of rows || []) {
        const d = Math.abs(r.t - target);
        if (d < bd) { bd = d; best = r; }
      }
      return bd <= 15 * 60 * 1000 ? best : null;
    }

    function lsStats() {
      const ls = state.ls;
      if (!ls || !ls.loaded) return { loaded: false };
      const last = (rows) => (rows && rows.length ? rows[rows.length - 1] : null);
      const ma = last(ls.marketAcc), tp = last(ls.topPos), tk = last(ls.taker);
      if (!ma || !tp) return { loaded: false };
      const maOld = lsPointNear(ls.marketAcc, ma.t - 60 * 60 * 1000);
      const tpOld = lsPointNear(ls.topPos, tp.t - 60 * 60 * 1000);
      const tkOld = tk ? lsPointNear(ls.taker, tk.t - 60 * 60 * 1000) : null;
      const crowdedLong = ma.ratio >= 3 && tp.ratio >= 3;
      const crowdedShort = ma.ratio <= 0.5 && tp.ratio <= 0.5;
      return {
        loaded: true, updated: ls.updated,
        marketRatio: ma.ratio, topRatio: tp.ratio, diff: tp.ratio - ma.ratio,
        topChg: tpOld ? tp.ratio - tpOld.ratio : null,
        marketChg: maOld ? ma.ratio - maOld.ratio : null,
        takerShare: tk ? tk.share : null, takerRatio: tk ? tk.ratio : null,
        takerShareChg: (tk && tkOld) ? (tk.share - tkOld.share) * 100 : null,
        crowdedLong, crowdedShort,
      };
    }

    // 15 分钟 K 线（页面迷你走势图用的那组）：取开盘时间不晚于 t 的最后一根收盘价
    function oiPriceAt(t) {
      let p = 0;
      const ks = state.klines || [];
      for (let i = 0; i < ks.length; i++) { if (ks[i].t <= t && ks[i].p > 0) p = ks[i].p; }
      return p;
    }

    function oiStats() {
      const oi = state.oi;
      if (!oi || !oi.loaded || !oi.rows || !oi.rows.length) return { loaded: false, ready: false };
      const rows = oi.rows;
      const last = rows[rows.length - 1];
      const old = lsPointNear(rows, last.t - 60 * 60 * 1000);
      const p0 = oiPriceAt(last.t - 60 * 60 * 1000);
      const p1 = oiPriceAt(last.t);
      if (!old || !(p0 > 0) || !(p1 > 0)) return { loaded: true, ready: false, updated: oi.updated };
      const pPct = (p1 / p0 - 1) * 100;
      const oPct = (last.usd / old.usd - 1) * 100;
      const T = 0.3;
      const pDir = pPct >= T ? 1 : pPct <= -T ? -1 : 0;
      const oDir = oPct >= T ? 1 : oPct <= -T ? -1 : 0;
      let word = '变化不明显', bias = 0;
      if (pDir > 0 && oDir > 0) { word = '新多进场'; bias = 0.9; }
      else if (pDir > 0 && oDir < 0) { word = '空头回补'; bias = 0.35; }
      else if (pDir < 0 && oDir > 0) { word = '新空进场'; bias = -0.9; }
      else if (pDir < 0 && oDir < 0) { word = '多头离场'; bias = -0.35; }
      return { loaded: true, ready: true, updated: oi.updated, pPct, oPct, word, bias, stateKey: `${pDir}|${oDir}` };
    }

    function levelsInfo(price) {
      const t = state.ticker;
      const snap = state.tech && state.tech.snap;
      const out = { hasTicker: false, hasLevels: false, pos: null, res: null, sup: null, levels: [] };
      if (t && t.high > t.low && price != null) {
        out.hasTicker = true;
        out.pos = clamp((price - t.low) / (t.high - t.low), 0, 1);
      }
      const levels = snap && Array.isArray(snap.keyLevels) ? snap.keyLevels : [];
      out.levels = levels;
      if (price != null && levels.length) {
        let res = null, sup = null;
        for (const lv of levels) {
          if (!(lv.price > 0)) continue;
          if (lv.price > price && (!res || lv.price < res.price)) res = lv;
          if (lv.price < price && (!sup || lv.price > sup.price)) sup = lv;
        }
        if (res || sup) { out.hasLevels = true; out.res = res; out.sup = sup; }
      }
      return out;
    }

    function whaleStats() {
      let snap = null;
      try {
        const raw = localStorage.getItem(WHALE_KEY);
        if (raw) snap = JSON.parse(raw);
      } catch (e) { snap = null; }
      if (!snap || typeof snap !== 'object' || !snap.ts) return { available: false };
      const data = snap.positions && Array.isArray(snap.positions.data) ? snap.positions.data : [];
      if (!data.length) return { available: false };
      const rows = [];
      for (const p of data) {
        const side = String(p && p.side || '').toUpperCase();
        if (side !== 'LONG' && side !== 'SHORT') continue;
        let notional = Number(p.notional);
        if (!(notional > 0)) {
          const px = Number(p.markPrice != null ? p.markPrice : p.entryPrice);
          if (p.size != null && px > 0) notional = Math.abs(Number(p.size) * px);
        }
        if (!(notional > 0) || !Number.isFinite(notional)) continue;
        rows.push({ side, notional });
      }
      if (!rows.length) return { available: false };
      rows.sort((a, b) => b.notional - a.notional);
      const top = rows.slice(0, 25); // 与页面“SOL 巨鲸持仓”一致，只统计前 25 条
      let longN = 0, shortN = 0, longVal = 0, shortVal = 0;
      for (const r of top) {
        if (r.side === 'LONG') { longN += 1; longVal += r.notional; } else { shortN += 1; shortVal += r.notional; }
      }
      const total = longVal + shortVal;
      const ts = Number(snap.ts);
      return {
        available: true, ts, stale: serverNow() - ts > WHALE_STALE_MS,
        share: total > 0 ? longVal / total : 0.5,
        longN, shortN, longVal, shortVal, count: top.length,
      };
    }

    /* ---------- 六组证据与打分 ---------- */
    function finishGroup(key, items, opts) {
      const avail = items.filter((it) => it && Number.isFinite(it.bias));
      const o = opts || {};
      if (!avail.length) return { key, available: false, bias: 0, items: [], stale: false, staleNote: '' };
      let num = 0, den = 0;
      for (const it of avail) { num += it.w * it.bias; den += it.w; }
      return {
        key, available: true, stale: !!o.stale, staleNote: o.staleNote || '',
        bias: den > 0 ? clamp(num / den, -1, 1) : 0,
        items: avail.map((it) => ({ text: it.text, bias: round2(it.bias) })),
      };
    }

    function evalTech(price) {
      const items = [];
      let alignNum = 0, alignDen = 0, bull = 0, bear = 0, used = 0;
      for (const tf of TFS) {
        const v = tfView(tf);
        if (!v || v.ema9 == null || v.ema21 == null || v.ema50 == null) continue;
        let vote = 0;
        if (v.ema9 > v.ema21) vote += 0.5; else if (v.ema9 < v.ema21) vote -= 0.5;
        if (v.close > v.ema21) vote += 0.3; else if (v.close < v.ema21) vote -= 0.3;
        if (v.close > v.ema50) vote += 0.2; else vote -= 0.2;
        alignNum += vote * TF_WEIGHT[tf]; alignDen += TF_WEIGHT[tf]; used += 1;
        if (vote >= 0.25) bull += 1; else if (vote <= -0.25) bear += 1;
      }
      if (used) {
        items.push({ w: 0.32, bias: clamp(alignNum / alignDen, -1, 1), text: `多周期均线（5m/15m/30m/1h/4h）：${bull} 个偏多、${bear} 个偏空、${used - bull - bear} 个中性` });
      }
      const v15 = tfView('15m');
      const v1h = tfView('1h');
      if (v15) {
        if (v15.adx != null && v15.pdi != null && v15.mdi != null) {
          const sum = v15.pdi + v15.mdi;
          const di = sum > 0 ? (v15.pdi - v15.mdi) / sum : 0;
          const mult = v15.adx >= 25 ? 1.2 : v15.adx >= 20 ? 0.6 : 0.2;
          const strength = v15.adx >= 25 ? '趋势较强' : v15.adx >= 20 ? '趋势中等' : '趋势偏弱';
          items.push({ w: 0.2, bias: clamp(di * mult, -1, 1), text: `ADX14 ${v15.adx.toFixed(1)}（${strength}），+DI ${v15.pdi.toFixed(1)} / −DI ${v15.mdi.toFixed(1)}` });
        }
        if (v15.rsi != null) {
          let bias, zone;
          if (v15.rsi >= 70) { bias = 0.25; zone = '超买区'; }
          else if (v15.rsi >= 55) { bias = 0.5; zone = '偏强'; }
          else if (v15.rsi > 45) { bias = 0; zone = '中性'; }
          else if (v15.rsi > 30) { bias = -0.5; zone = '偏弱'; }
          else { bias = -0.25; zone = '超卖区'; }
          items.push({ w: 0.14, bias, text: `RSI14(15m) ${v15.rsi.toFixed(1)}（${zone}）` });
        }
        if (v15.macdHist != null) {
          let m = v15.macdHist > 0 ? 0.5 : v15.macdHist < 0 ? -0.5 : 0;
          let note = '';
          if (v15.prevMacdHist != null) {
            if (v15.macdHist > 0) { if (v15.macdHist >= v15.prevMacdHist) { m += 0.25; note = '放大'; } else { m -= 0.25; note = '收窄'; } }
            else if (v15.macdHist < 0) { if (v15.macdHist <= v15.prevMacdHist) { m -= 0.25; note = '放大'; } else { m += 0.25; note = '收窄'; } }
          }
          items.push({ w: 0.16, bias: clamp(m, -1, 1), text: `MACD(15m) 柱 ${v15.macdHist >= 0 ? '+' : ''}${v15.macdHist.toFixed(4)}${note ? `（${note}）` : ''}` });
        }
        if (v15.vwap != null && price != null && v15.vwap > 0) {
          const diff = (price / v15.vwap - 1) * 100;
          items.push({ w: 0.08, bias: clamp(diff / 0.8, -1, 1) * 0.6, text: `现价位于 15m VWAP ${diff >= 0 ? '上方' : '下方'} ${Math.abs(diff).toFixed(2)}%（VWAP ${fmtPrice(v15.vwap)}）` });
        }
      }
      if (v1h && v1h.macdHist != null) {
        let m = v1h.macdHist > 0 ? 0.6 : -0.6;
        if (v1h.prevMacdHist != null) m += v1h.macdHist >= v1h.prevMacdHist ? 0.2 : -0.2;
        items.push({ w: 0.1, bias: clamp(m, -1, 1), text: `MACD(1h) 柱 ${v1h.macdHist >= 0 ? '+' : ''}${v1h.macdHist.toFixed(4)}（${v1h.macdHist >= 0 ? '多头' : '空头'}）` });
      }
      return finishGroup('tech', items, {});
    }

    function evalFlow(price, fs) {
      if (!fs.ready) return { key: 'flow', available: false, bias: 0, items: [], stale: false, staleNote: '' };
      const items = [];
      items.push({ w: 0.5, bias: clamp((fs.share - 0.5) / 0.12, -1, 1), text: `15m 主动买入占比 ${(fs.share * 100).toFixed(1)}%（净主动买入 ${fmtSignedUSDT(fs.net)}）` });
      const b = fs.big;
      if (b.c15 >= 3) {
        const t15 = b.b15 + b.s15; const sh = t15 > 0 ? b.b15 / t15 : 0.5;
        items.push({ w: 0.25, bias: clamp((sh - 0.5) / 0.22, -1, 1), text: `15m 大单 ${b.c15} 笔，买占比 ${(sh * 100).toFixed(1)}%（净额 ${fmtSignedUSDT(b.b15 - b.s15)}）` });
      } else {
        items.push({ w: 0.25, bias: 0, text: `15m 大单 ${b.c15} 笔（样本较少，暂不参考）` });
      }
      if (b.c2h >= 5) {
        const t2 = b.b2h + b.s2h; const sh = t2 > 0 ? b.b2h / t2 : 0.5;
        items.push({ w: 0.15, bias: clamp((sh - 0.5) / 0.22, -1, 1), text: `2h 大单 ${b.c2h} 笔，买占比 ${(sh * 100).toFixed(1)}%（净额 ${fmtSignedUSDT(b.b2h - b.s2h)}）` });
      }
      const chg = flowShareChange();
      if (chg != null) items.push({ w: 0.1, bias: clamp(chg / 6, -1, 1), text: `主动买盘近 5 分钟 ${chg > 0 ? '+' : ''}${chg.toFixed(1)} 个百分点` });
      return finishGroup('flow', items, {});
    }

    function evalLS(ls) {
      if (!ls.loaded) return { key: 'ls', available: false, bias: 0, items: [], stale: false, staleNote: '' };
      const items = [];
      const topWord = ls.topRatio > 1.15 ? '偏多' : ls.topRatio < 0.85 ? '偏空' : '均衡';
      items.push({ w: 0.4, bias: clamp((ls.topRatio - 1) / 1.2, -1, 1), text: `大户持仓多空比 ${ls.topRatio.toFixed(2)}（${topWord}${ls.topChg != null ? `，近 1 小时 ${lsSigned(ls.topChg, 2)}` : ''}）` });
      if (ls.takerShare != null) {
        items.push({ w: 0.25, bias: clamp((ls.takerShare - 0.5) / 0.1, -1, 1), text: `主动买量占比 ${(ls.takerShare * 100).toFixed(1)}%（买/卖量比 ${ls.takerRatio.toFixed(2)}${ls.takerShareChg != null ? `，近 1 小时 ${lsSigned(ls.takerShareChg, 1)} 个百分点` : ''}）` });
      }
      const diffWord = ls.diff > 0.15 ? '大户持仓更偏多' : ls.diff < -0.15 ? '大户持仓更偏空' : '方向接近';
      items.push({ w: 0.2, bias: clamp(ls.diff / 0.6, -1, 1), text: `大户 vs 散户：${diffWord}（${lsSigned(ls.diff, 2)}）` });
      const crowdText = ls.crowdedLong ? `多头拥挤（市场 ${ls.marketRatio.toFixed(2)} / 大户 ${ls.topRatio.toFixed(2)}）`
        : ls.crowdedShort ? `空头拥挤（市场 ${ls.marketRatio.toFixed(2)} / 大户 ${ls.topRatio.toFixed(2)}）` : '无明显拥挤';
      items.push({ w: 0.15, bias: ls.crowdedLong ? -0.6 : ls.crowdedShort ? 0.6 : 0, text: `人群拥挤度：${crowdText}` });
      return finishGroup('ls', items, {});
    }

    function evalOI(o) {
      if (!o.loaded || !o.ready) return { key: 'oi', available: false, bias: 0, items: [], stale: false, staleNote: '' };
      const items = [{ w: 1, bias: o.bias, text: `价格 vs 持仓：${o.word}（近 1 小时 价 ${lsSigned(o.pPct, 1)}% · 仓 ${lsSigned(o.oPct, 1)}%）` }];
      return finishGroup('oi', items, {});
    }

    function evalLevels(lv, price) {
      const items = [];
      if (lv.hasTicker) {
        const pos = lv.pos;
        const bias = clamp((0.5 - pos) * 1.6, -1, 1);
        const txt = pos >= 0.8 ? '接近区间高点，上方空间受限' : pos <= 0.2 ? '接近区间低点，下方空间有限' : '区间中部';
        items.push({ w: 0.5, bias, text: `24h 区间位置 ${Math.round(pos * 100)}%（${txt}）` });
      }
      if (lv.hasLevels && price != null) {
        const dRes = lv.res ? ((lv.res.price - price) / price) * 100 : null;
        const dSup = lv.sup ? ((price - lv.sup.price) / price) * 100 : null;
        let bias, text;
        if (dRes != null && dSup != null) {
          bias = clamp((dSup - dRes) / (dSup + dRes), -1, 1) * 0.9;
          text = `上方最近阻力 ${fmtPrice(lv.res.price)}（+${dRes.toFixed(2)}%），下方最近支撑 ${fmtPrice(lv.sup.price)}（-${dSup.toFixed(2)}%）`;
        } else if (dRes != null) {
          bias = -0.8; text = `上方最近阻力 ${fmtPrice(lv.res.price)}（+${dRes.toFixed(2)}%），下方暂无关键支撑`;
        } else {
          bias = 0.8; text = `下方最近支撑 ${fmtPrice(lv.sup.price)}（-${dSup.toFixed(2)}%），上方暂无关键阻力`;
        }
        items.push({ w: 0.5, bias, text });
      }
      return finishGroup('levels', items, {});
    }

    function evalWhales(w) {
      if (!w.available) return { key: 'whales', available: false, bias: 0, items: [], stale: false, staleNote: '' };
      const items = [{ w: 1, bias: clamp((w.share - 0.5) / 0.2, -1, 1), text: `巨鲸持仓：多头 ${fmtCompactUSDT(w.longVal)}（${w.longN} 笔） / 空头 ${fmtCompactUSDT(w.shortVal)}（${w.shortN} 笔），多头占 ${(w.share * 100).toFixed(0)}%` }];
      const staleNote = w.stale ? `巨鲸数据更新于 ${fmtTime(w.ts)}，已超过 2 小时未刷新` : '';
      return finishGroup('whales', items, { stale: w.stale, staleNote });
    }

    function evaluate() {
      const price = state.price != null ? state.price : (state.ticker && state.ticker.last > 0 ? state.ticker.last : null);
      const fs = flowStats();
      const ls = lsStats();
      const oi = oiStats();
      const lv = levelsInfo(price);
      const wh = whaleStats();
      const groups = {
        tech: evalTech(price), flow: evalFlow(price, fs), ls: evalLS(ls),
        oi: evalOI(oi), levels: evalLevels(lv, price), whales: evalWhales(wh),
      };
      let num = 0, den = 0;
      const evidence = [];
      const staleNotes = [];
      const sources = [];
      for (const g of GROUPS) {
        const r = groups[g.key];
        if (!r || !r.available) { sources.push({ key: g.key, name: g.name, ok: false }); continue; }
        const f = r.stale ? 0.5 : 1;
        num += g.weight * f * r.bias;
        den += g.weight;
        sources.push({ key: g.key, name: g.name, ok: true, stale: !!r.stale });
        if (r.staleNote) staleNotes.push(r.staleNote);
        for (const it of r.items) evidence.push({ group: g.name, key: g.key, text: it.text, bias: it.bias, stale: !!r.stale });
      }
      return {
        now: serverNow(), price, fs, ls, oi, lv, wh, groups, sources, evidence, staleNotes,
        available: den > 0,
        S: den > 0 ? clamp(num / den, -1, 1) : 0,
      };
    }

    /* ---------- 结论与证据 ---------- */
    function conclude(ev, cand) {
      if (!ev.available) return { side: 'flat', cls: 'flat', tag: '数据不足', verdict: '数据未就绪，暂不判断。', strength: 0 };
      const S = ev.S;
      const extreme = (cand && cand.extreme) || '';
      const strength = Math.round(Math.abs(S) * 100);
      let side, cls, tag, verdict;
      if (S >= 0.38) {
        side = 'bull'; cls = 'bull';
        if (extreme === 'overbought') {
          tag = '趋势增强 · 偏多（仍处超买）';
          verdict = '触发条件是超买，但趋势、资金与其他数据仍整体偏多。超买更像强势延续，追高需要控制仓位。';
        } else {
          tag = '趋势增强 · 偏多';
          verdict = '多数数据同向偏多，共振较强，上涨趋势可能延续。';
        }
      } else if (S <= -0.38) {
        side = 'bear'; cls = 'bear';
        if (extreme === 'oversold') {
          tag = '趋势增强 · 偏空（仍处超卖）';
          verdict = '触发条件是超卖，但趋势、资金与其他数据仍整体偏空。超卖更像弱势延续，抄底需要谨慎。';
        } else {
          tag = '趋势增强 · 偏空';
          verdict = '多数数据同向偏空，共振较强，下跌趋势可能延续。';
        }
      } else if (extreme === 'overbought') {
        if (S > 0.15) {
          side = 'bull'; cls = 'warn'; tag = '超买 · 偏多待确认';
          verdict = '指标进入超买，综合仍略偏多，但共振不足，追多的性价比下降。';
        } else {
          side = 'bear'; cls = 'warn'; tag = '超买警示';
          verdict = '指标进入超买，但趋势与资金没有同步走强。上涨动能可能减弱，不建议追高。';
        }
      } else if (extreme === 'oversold') {
        if (S < -0.15) {
          side = 'bear'; cls = 'warn'; tag = '超卖 · 偏空待确认';
          verdict = '指标进入超卖，综合仍略偏空，但共振不足，追空的性价比下降。';
        } else {
          side = 'bull'; cls = 'warn'; tag = '超卖警示';
          verdict = '指标进入超卖，但抛压没有继续增强。下跌动能可能减弱，可能出现技术性反弹。';
        }
      } else if (S >= 0.18) {
        side = 'bull'; cls = 'bull'; tag = '偏多待确认';
        verdict = '数据略偏多，但共振不足，等待更多数据同向确认。';
      } else if (S <= -0.18) {
        side = 'bear'; cls = 'bear'; tag = '偏空待确认';
        verdict = '数据略偏空，但共振不足，等待更多数据同向确认。';
      } else {
        side = 'flat'; cls = 'flat'; tag = '分歧 · 观望';
        verdict = '各组数据方向不一致或变化不明显，暂不形成明确方向。';
      }
      return { side, cls, tag, verdict, strength };
    }

    function splitEvidence(ev, side) {
      const list = ev.evidence.slice().sort((a, b) => Math.abs(b.bias) - Math.abs(a.bias));
      const support = [], oppose = [], other = [];
      for (const it of list) {
        const item = { group: it.group, text: it.text, bias: it.bias, stale: it.stale };
        if (side === 'bull') { if (it.bias >= 0.15) support.push(item); else if (it.bias <= -0.15) oppose.push(item); else other.push(item); }
        else if (side === 'bear') { if (it.bias <= -0.15) support.push(item); else if (it.bias >= 0.15) oppose.push(item); else other.push(item); }
        else other.push(item);
      }
      return { support: support.slice(0, 4), oppose: oppose.slice(0, 3), other: other.slice(0, 4) };
    }

    function dataTimes(ev) {
      return {
        tech: state.tech && state.tech.updatedAt ? state.tech.updatedAt : 0,
        flow: ev.fs && ev.fs.ready ? ev.fs.anchor : 0,
        ls: ev.ls && ev.ls.loaded ? ev.ls.updated : 0,
        oi: ev.oi && ev.oi.ready ? ev.oi.updated : 0,
        whales: ev.wh && ev.wh.available ? ev.wh.ts : 0,
      };
    }

    /* ---------- 记录存取 ---------- */
    let records = [];
    try {
      const raw = localStorage.getItem(STORE_KEY);
      const obj = raw ? JSON.parse(raw) : null;
      if (obj && Array.isArray(obj.records)) records = obj.records.slice(0, MAX_RECORDS);
    } catch (e) { records = []; }

    function save() {
      try { localStorage.setItem(STORE_KEY, JSON.stringify({ v: 1, records })); } catch (e) { /* 无痕模式等 */ }
    }

    const expanded = new Set();

    /* ---------- 触发检测 ---------- */
    const lastFire = {};   // 每个触发键上次触发时间
    const tstate = {};     // 每个触发键的状态（越过 / 回落的记忆、基准值）
    const fired = [];

    function cooldownOk(key, cdMs) {
      const now = serverNow();
      if (lastFire[key] && now - lastFire[key] < cdMs) return false;
      return true;
    }
    function markFire(key) { lastFire[key] = serverNow(); }

    // 带回差与冷却的“越线”触发：第一次观察只记录状态，不触发
    function swingFire(key, onCond, offCond, cdMs, build) {
      const now = serverNow();
      let m = tstate[key];
      if (!m) { tstate[key] = { active: !!onCond, last: 0, init: true }; return; }
      if (!m.active) {
        if (onCond) {
          m.active = true;
          if (now - m.last >= cdMs) { m.last = now; build(); }
        }
      } else if (offCond) {
        m.active = false;
      }
    }

    // 15 分钟 K 线收盘后的指标触发（每根 K 线只判断一次）
    function techTriggers(out) {
      const v = tfView('15m');
      if (!v) return;
      let m = tstate.tech15;
      if (!m) { tstate.tech15 = { barTime: v.barTime, macdSign: v.macdHist == null ? 0 : Math.sign(v.macdHist), emaSide: (v.ema9 != null && v.ema21 != null) ? Math.sign(v.ema9 - v.ema21) : 0 }; return; }
      if (v.barTime === m.barTime) return;
      const gap = v.barTime - m.barTime;
      m.barTime = v.barTime;
      if (gap > 3 * CANDLE_MS) { // 中断太久：只重建基准，不补发
        m.macdSign = v.macdHist == null ? m.macdSign : Math.sign(v.macdHist);
        m.emaSide = (v.ema9 != null && v.ema21 != null) ? Math.sign(v.ema9 - v.ema21) : m.emaSide;
        return;
      }
      // RSI 越过 70 / 30
      if (v.rsi != null && v.prevRsi != null) {
        if (v.prevRsi < 70 && v.rsi >= 70 && cooldownOk('rsi_ob', 30 * 60 * 1000)) {
          markFire('rsi_ob');
          out.push({ key: 'rsi_ob', extreme: 'overbought', title: 'RSI(15m) 上穿 70，进入超买区', detail: `RSI 从 ${v.prevRsi.toFixed(1)} 升至 ${v.rsi.toFixed(1)}` });
        } else if (v.prevRsi > 30 && v.rsi <= 30 && cooldownOk('rsi_os', 30 * 60 * 1000)) {
          markFire('rsi_os');
          out.push({ key: 'rsi_os', extreme: 'oversold', title: 'RSI(15m) 下穿 30，进入超卖区', detail: `RSI 从 ${v.prevRsi.toFixed(1)} 降至 ${v.rsi.toFixed(1)}` });
        }
      }
      // MACD 柱由负转正 / 由正转负
      if (v.macdHist != null) {
        const sign = Math.sign(v.macdHist);
        if (sign !== 0) {
          if (m.macdSign < 0 && sign > 0 && cooldownOk('macd_gold', 20 * 60 * 1000)) {
            markFire('macd_gold');
            out.push({ key: 'macd_gold', extreme: '', title: 'MACD(15m) 金叉，柱由负转正', detail: `MACD 柱 ${v.macdHist >= 0 ? '+' : ''}${v.macdHist.toFixed(4)}，前值 ${v.prevMacdHist == null ? '—' : (v.prevMacdHist >= 0 ? '+' : '') + v.prevMacdHist.toFixed(4)}` });
          } else if (m.macdSign > 0 && sign < 0 && cooldownOk('macd_dead', 20 * 60 * 1000)) {
            markFire('macd_dead');
            out.push({ key: 'macd_dead', extreme: '', title: 'MACD(15m) 死叉，柱由正转负', detail: `MACD 柱 ${v.macdHist.toFixed(4)}，前值 ${v.prevMacdHist == null ? '—' : '+' + v.prevMacdHist.toFixed(4)}` });
          }
          m.macdSign = sign;
        }
      }
      // EMA9 / EMA21 交叉
      if (v.ema9 != null && v.ema21 != null) {
        const side = Math.sign(v.ema9 - v.ema21);
        if (side !== 0) {
          if (m.emaSide < 0 && side > 0 && cooldownOk('ema_up', 30 * 60 * 1000)) {
            markFire('ema_up');
            out.push({ key: 'ema_up', extreme: '', title: 'EMA9 上穿 EMA21（15m）', detail: `EMA9 ${fmtPrice(v.ema9)} / EMA21 ${fmtPrice(v.ema21)}` });
          } else if (m.emaSide > 0 && side < 0 && cooldownOk('ema_dn', 30 * 60 * 1000)) {
            markFire('ema_dn');
            out.push({ key: 'ema_dn', extreme: '', title: 'EMA9 下穿 EMA21（15m）', detail: `EMA9 ${fmtPrice(v.ema9)} / EMA21 ${fmtPrice(v.ema21)}` });
          }
          m.emaSide = side;
        }
      }
      // 收盘突破布林带上下轨
      if (v.bbUpper != null && v.prevBbUpper != null && v.close > v.bbUpper && v.prevClose <= v.prevBbUpper && cooldownOk('boll_up', 30 * 60 * 1000)) {
        markFire('boll_up');
        out.push({ key: 'boll_up', extreme: 'overbought', title: '15m 收盘突破布林上轨', detail: `收盘 ${fmtPrice(v.close)}，上轨 ${fmtPrice(v.bbUpper)}` });
      } else if (v.bbLower != null && v.prevBbLower != null && v.close < v.bbLower && v.prevClose >= v.prevBbLower && cooldownOk('boll_dn', 30 * 60 * 1000)) {
        markFire('boll_dn');
        out.push({ key: 'boll_dn', extreme: 'oversold', title: '15m 收盘跌破布林下轨', detail: `收盘 ${fmtPrice(v.close)}，下轨 ${fmtPrice(v.bbLower)}` });
      }
      // ADX 升破 25
      if (v.adx != null && v.prevAdx != null && v.prevAdx < 25 && v.adx >= 25 && v.pdi != null && v.mdi != null) {
        if (v.pdi >= v.mdi && cooldownOk('adx_up', 30 * 60 * 1000)) {
          markFire('adx_up');
          out.push({ key: 'adx_up', extreme: '', title: 'ADX(15m) 升破 25，多头趋势走强', detail: `ADX ${v.adx.toFixed(1)}，+DI ${v.pdi.toFixed(1)} / −DI ${v.mdi.toFixed(1)}` });
        } else if (v.mdi > v.pdi && cooldownOk('adx_dn', 30 * 60 * 1000)) {
          markFire('adx_dn');
          out.push({ key: 'adx_dn', extreme: '', title: 'ADX(15m) 升破 25，空头趋势走强', detail: `ADX ${v.adx.toFixed(1)}，+DI ${v.pdi.toFixed(1)} / −DI ${v.mdi.toFixed(1)}` });
        }
      }
    }

    function levelKey(lv) {
      return `${lv.kind}|${lv.source}|${Math.round(lv.price * 100)}`;
    }

    function levelTriggers(ev, out) {
      const price = ev.price;
      const m = tstate.level || (tstate.level = { price: 0, keys: new Set() });
      const levels = ev.lv.levels || [];
      if (price != null && m.price > 0) {
        for (const lv of levels) {
          const k = levelKey(lv);
          if (!m.keys.has(k)) continue; // 只认上一轮快照里也存在的价位，避免价位重算时误触发
          let dir = 0;
          if (m.price < lv.price && price >= lv.price) dir = 1;
          else if (m.price > lv.price && price <= lv.price) dir = -1;
          if (!dir) continue;
          const key = (dir > 0 ? 'level_up:' : 'level_dn:') + k;
          if (!cooldownOk(key, 10 * 60 * 1000)) continue;
          markFire(key);
          const kind = lv.kind === 'RESISTANCE' ? '阻力' : '支撑';
          out.push({
            key: dir > 0 ? 'level_up' : 'level_dn', extreme: '',
            title: `价格${dir > 0 ? '上破' : '跌破'}关键价位 ${fmtPrice(lv.price)}（${kind} · ${lv.source}）`,
            detail: `触发前价 ${fmtPrice(m.price)}，现价 ${fmtPrice(price)}；该价位聚类强度 ${lv.strength}`,
          });
        }
      }
      if (price != null) m.price = price;
      m.keys = new Set(levels.map(levelKey));
    }

    function flowTriggers(ev, out) {
      const fs = ev.fs;
      if (!fs.ready) return;
      const sh = fs.share;
      swingFire('flow_buy', sh >= 0.58, sh <= 0.52, 15 * 60 * 1000, () => {
        out.push({ key: 'flow_buy', extreme: '', title: '15m 主动买入占比升破 58%', detail: `当前 ${(sh * 100).toFixed(1)}%，净主动买入 ${fmtSignedUSDT(fs.net)}` });
      });
      swingFire('flow_sell', sh <= 0.42, sh >= 0.48, 15 * 60 * 1000, () => {
        out.push({ key: 'flow_sell', extreme: '', title: '15m 主动卖出占比升破 58%', detail: `主动买入仅占 ${(sh * 100).toFixed(1)}%，净主动卖出 ${fmtSignedUSDT(-fs.net)}` });
      });
      const b = fs.big;
      const t15 = b.b15 + b.s15;
      const bsh = t15 > 0 ? b.b15 / t15 : 0.5;
      const net = b.b15 - b.s15;
      swingFire('big_buy', b.c15 >= 3 && bsh >= 0.68 && net >= 150000, b.c15 < 2 || bsh <= 0.54 || net <= 50000, 15 * 60 * 1000, () => {
        out.push({ key: 'big_buy', extreme: '', title: `15m 大单净买入 ${fmtSignedUSDT(net)}，买占比 ${(bsh * 100).toFixed(0)}%`, detail: `大单（单笔 ≥ $5 万）${b.c15} 笔，合计 ${fmtCompactUSDT(t15)}` });
      });
      swingFire('big_sell', b.c15 >= 3 && bsh <= 0.32 && net <= -150000, b.c15 < 2 || bsh >= 0.46 || net >= -50000, 15 * 60 * 1000, () => {
        out.push({ key: 'big_sell', extreme: '', title: `15m 大单净卖出 ${fmtSignedUSDT(-net)}，卖占比 ${((1 - bsh) * 100).toFixed(0)}%`, detail: `大单（单笔 ≥ $5 万）${b.c15} 笔，合计 ${fmtCompactUSDT(t15)}` });
      });
    }

    function lsTriggers(ev, out) {
      const ls = ev.ls;
      if (!ls.loaded) return;
      swingFire('crowd_long', ls.crowdedLong, !ls.crowdedLong, 30 * 60 * 1000, () => {
        out.push({ key: 'crowd_long', extreme: '', title: '多空比进入多头拥挤', detail: `市场账户多空比 ${ls.marketRatio.toFixed(2)}，大户持仓多空比 ${ls.topRatio.toFixed(2)}（都 ≥ 3）` });
      });
      swingFire('crowd_short', ls.crowdedShort, !ls.crowdedShort, 30 * 60 * 1000, () => {
        out.push({ key: 'crowd_short', extreme: '', title: '多空比进入空头拥挤', detail: `市场账户多空比 ${ls.marketRatio.toFixed(2)}，大户持仓多空比 ${ls.topRatio.toFixed(2)}（都 ≤ 0.5）` });
      });
      if (ls.takerShare != null) {
        swingFire('taker_buy', ls.takerShare >= 0.60, ls.takerShare <= 0.54, 15 * 60 * 1000, () => {
          out.push({ key: 'taker_buy', extreme: '', title: '主动买量占比升破 60%（5 分钟多空数据）', detail: `当前 ${(ls.takerShare * 100).toFixed(1)}%，买/卖量比 ${ls.takerRatio.toFixed(2)}` });
        });
        swingFire('taker_sell', ls.takerShare <= 0.40, ls.takerShare >= 0.46, 15 * 60 * 1000, () => {
          out.push({ key: 'taker_sell', extreme: '', title: '主动卖量占比升破 60%（5 分钟多空数据）', detail: `主动买入仅占 ${(ls.takerShare * 100).toFixed(1)}%，买/卖量比 ${ls.takerRatio.toFixed(2)}` });
        });
      }
    }

    function oiTriggers(ev, out) {
      const o = ev.oi;
      if (!o.ready) return;
      let m = tstate.oi;
      if (!m) { tstate.oi = { stateKey: o.stateKey, last: 0 }; return; }
      if (o.stateKey === m.stateKey) return;
      m.stateKey = o.stateKey;
      if (!o.bias) return;
      if (Math.abs(o.oPct) < 0.8 || Math.abs(o.pPct) < 0.4) return; // 变化不够明显，不单独出信号
      const now = serverNow();
      if (now - m.last < 30 * 60 * 1000) return;
      m.last = now;
      out.push({
        key: 'oi_state', extreme: '', title: `价格 vs 持仓：${o.word}`,
        detail: `近 1 小时 价 ${lsSigned(o.pPct, 1)}% · 仓 ${lsSigned(o.oPct, 1)}%（阈值：价格 0.3% / 持仓 0.3%）`,
      });
    }

    function whaleTriggers(ev, out) {
      const w = ev.wh;
      if (!w.available) return;
      let m = tstate.whales;
      if (!m) { m = tstate.whales = { ts: -1, last: 0 }; }
      if (w.ts === m.ts) return;
      const prev = m.ts;
      m.ts = w.ts;
      if (prev < 0 && w.ts <= bootAt) return; // 页面打开前就有的旧快照只作基准
      if (w.count < 3) return;
      const now = serverNow();
      if (now - m.last < 60 * 60 * 1000) return;
      if (w.share >= 0.65) {
        m.last = now;
        out.push({ key: 'whales_long', extreme: '', title: `巨鲸持仓偏多（多头占 ${(w.share * 100).toFixed(0)}%）`, detail: `多头 ${fmtCompactUSDT(w.longVal)}（${w.longN} 笔） / 空头 ${fmtCompactUSDT(w.shortVal)}（${w.shortN} 笔）· 更新于 ${fmtTime(w.ts)}` });
      } else if (w.share <= 0.35) {
        m.last = now;
        out.push({ key: 'whales_short', extreme: '', title: `巨鲸持仓偏空（空头占 ${((1 - w.share) * 100).toFixed(0)}%）`, detail: `多头 ${fmtCompactUSDT(w.longVal)}（${w.longN} 笔） / 空头 ${fmtCompactUSDT(w.shortVal)}（${w.shortN} 笔）· 更新于 ${fmtTime(w.ts)}` });
      }
    }

    /* ---------- 写入 / 复核记录 ---------- */
    function refreshRecordFromEval(rec, ev, cand) {
      const concl = conclude(ev, cand);
      const evid = splitEvidence(ev, concl.side);
      rec.side = concl.side; rec.cls = concl.cls; rec.tag = concl.tag; rec.verdict = concl.verdict;
      rec.score = round2(ev.S); rec.strength = concl.strength;
      rec.support = evid.support; rec.oppose = evid.oppose; rec.other = evid.other;
      rec.staleNotes = (ev.staleNotes || []).slice(0, 3);
      rec.dataTimes = dataTimes(ev);
    }

    function applyCandidates(list, ev) {
      if (!list.length) return false;
      const now = serverNow();
      const sorted = list.slice().sort((a, b) => (PRIORITY[a.key] || 2) - (PRIORITY[b.key] || 2));
      const primary = sorted[0];
      const also = [];
      for (let i = 1; i < sorted.length; i++) {
        if (sorted[i].title !== primary.title && !also.includes(sorted[i].title)) also.push(sorted[i].title);
      }
      // 1) 同一个触发还有“生效中”的记录：只更新，不新增
      let rec = records.find((r) => r.status === 'active' && r.triggerKey === primary.key);
      if (rec) {
        refreshRecordFromEval(rec, ev, primary);
        if (ev.price != null) rec.basePrice = ev.price;
        rec.updatedAt = now; rec.hits = (rec.hits || 1) + 1;
        for (const t of also) if (!rec.also.includes(t)) rec.also.push(t);
        if (rec.also.length > 3) rec.also.length = 3;
        save();
        return true;
      }
      const concl = conclude(ev, primary);
      // 2) 同组数据、同方向、5 分钟内的新触发：并入原来那条记录
      const fam = FAMILY[primary.key] || primary.key;
      const recent = records.find((r) => r.status === 'active' && r.side === concl.side && concl.side !== 'flat'
        && (FAMILY[r.triggerKey] || r.triggerKey) === fam && now - r.ts <= 5 * 60 * 1000);
      if (recent) {
        refreshRecordFromEval(recent, ev, { extreme: recent.extreme });
        if (ev.price != null) recent.basePrice = ev.price;
        recent.updatedAt = now; recent.hits = (recent.hits || 1) + 1;
        for (const t of [primary.title].concat(also)) if (t !== recent.triggerTitle && !recent.also.includes(t)) recent.also.push(t);
        if (recent.also.length > 3) recent.also.length = 3;
        save();
        return true;
      }
      // 3) 新记录
      const evid = splitEvidence(ev, concl.side);
      const fresh = {
        id: 's' + now.toString(36) + Math.random().toString(36).slice(2, 6),
        ts: now, updatedAt: now, hits: 1,
        triggerKey: primary.key, triggerTitle: primary.title, triggerDetail: primary.detail || '',
        also: also.slice(0, 3), extreme: primary.extreme || '',
        side: concl.side, cls: concl.cls, tag: concl.tag, verdict: concl.verdict,
        score: round2(ev.S), strength: concl.strength,
        support: evid.support, oppose: evid.oppose, other: evid.other,
        staleNotes: (ev.staleNotes || []).slice(0, 3),
        dataTimes: dataTimes(ev),
        basePrice: ev.price,
        status: 'active', statusNote: '', closedAt: 0,
      };
      records.unshift(fresh);
      if (records.length > MAX_RECORDS) records.length = MAX_RECORDS;
      save();
      return true;
    }

    // 复核“生效中”的记录：过期、价格反向、综合判断转向都标为失效；评分有实质变化就更新结论
    function reviewActive(ev) {
      const now = serverNow();
      let changed = false;
      for (const r of records) {
        if (r.status !== 'active') continue;
        if (now - r.ts > EXPIRE_MS) {
          r.status = 'expired'; r.statusNote = '超过 4 小时，自动归档'; r.closedAt = now; changed = true; continue;
        }
        if (r.side === 'flat' && now - r.ts > FLAT_EXPIRE_MS) {
          r.status = 'expired'; r.statusNote = '观望 45 分钟内方向未变明确，自动归档'; r.closedAt = now; changed = true; continue;
        }
        const price = ev.price;
        if (price != null && r.basePrice > 0) {
          if (r.side === 'bull' && price <= r.basePrice * (1 - INVALID_MOVE)) {
            r.status = 'invalid'; r.statusNote = `价格较触发时回落 ${((1 - price / r.basePrice) * 100).toFixed(2)}%，信号失效`; r.closedAt = now; changed = true; continue;
          }
          if (r.side === 'bear' && price >= r.basePrice * (1 + INVALID_MOVE)) {
            r.status = 'invalid'; r.statusNote = `价格较触发时反弹 ${((price / r.basePrice - 1) * 100).toFixed(2)}%，信号失效`; r.closedAt = now; changed = true; continue;
          }
        }
        if (ev.available) {
          if (r.side === 'bull' && ev.S <= -0.25) {
            r.status = 'invalid'; r.statusNote = `综合评分已转为 ${Math.round(ev.S * 100)}，信号失效`; r.closedAt = now; changed = true; continue;
          }
          if (r.side === 'bear' && ev.S >= 0.25) {
            r.status = 'invalid'; r.statusNote = `综合评分已转为 +${Math.round(ev.S * 100)}，信号失效`; r.closedAt = now; changed = true; continue;
          }
          if (r.side === 'flat' && Math.abs(ev.S) >= 0.38) {
            r.status = 'invalid'; r.statusNote = '方向已明确，原观望记录归档'; r.closedAt = now; changed = true; continue;
          }
          if (Math.abs(ev.S - r.score) >= 0.06) {
            refreshRecordFromEval(r, ev, { extreme: r.extreme });
            r.updatedAt = now; changed = true;
          }
        }
      }
      if (changed) save();
      return changed;
    }

    /* ---------- 主流程 ---------- */
    const MIN_SCAN_MS = 30000; // 非量化场景：扫描间隔至少 30 秒，避免频繁重算
    let lastRunAt = 0;
    let timer = 0;
    function touch() {
      if (!canRun()) { refreshStatus(); return; }
      if (timer) return;
      const now = serverNow();
      const delay = Math.max(DEBOUNCE_MS, MIN_SCAN_MS - (now - lastRunAt));
      timer = setTimeout(() => { timer = 0; runScan(); }, delay);
    }

    function runScan() {
      if (!canRun()) { refreshStatus(); return; }
      lastRunAt = serverNow();
      const ev = evaluate();
      sampleFlow(ev.fs);
      const out = [];
      techTriggers(out);
      levelTriggers(ev, out);
      flowTriggers(ev, out);
      lsTriggers(ev, out);
      oiTriggers(ev, out);
      whaleTriggers(ev, out);
      applyCandidates(out, ev);
      reviewActive(ev);
      render(ev);
    }

    function onResume() {
      // 暂停或切回前台后，价格可能已经跳走：清掉上一口价，避免把跳空当成“穿过关键价位”
      if (tstate.level) tstate.level.price = 0;
    }

    function resetRuntime() {
      for (const k of Object.keys(tstate)) delete tstate[k];
      for (const k of Object.keys(lastFire)) delete lastFire[k];
      flowSamples.length = 0;
    }

    /* ---------- 界面 ---------- */
    function updateHeader(ev) {
      const st = $('sigStatus');
      if (st) {
        if (suspended) { st.textContent = '已暂停'; st.dataset.state = 'paused'; }
        else if (!state.tech || !state.tech.loaded) { st.textContent = '等待 K 线数据'; st.dataset.state = 'idle'; }
        else { st.textContent = `监听中 · ${records.length}/${MAX_RECORDS} 条`; st.dataset.state = 'live'; }
      }
      const src = $('sigSources');
      if (src && ev) {
        const missing = (ev.sources || []).filter((s) => !s.ok).map((s) => s.name);
        src.textContent = missing.length
          ? `当前数据：${(ev.sources || []).filter((s) => s.ok).map((s) => `${s.name}${s.stale ? '（滞后）' : ''}`).join(' · ') || '无'}；${missing.join('、')} 未接入，不参与打分（权重分给其他组）`
          : `当前数据：${(ev.sources || []).map((s) => `${s.name}${s.stale ? '（滞后，权重减半）' : ''}`).join(' · ')}`;
      } else if (src && !ev) {
        src.textContent = '当前数据：等待连接…';
      }
    }

    const EVIDENCE_PREFIX = (it) => `【${it.group}】${it.text}`;
    function listOrNone(list, emptyText) {
      if (!list || !list.length) return emptyText || '未见明显项';
      return list.map(EVIDENCE_PREFIX).join('；');
    }
    function statusText(r) {
      return r.status === 'active' ? '生效中' : r.status === 'invalid' ? '已失效' : '已过期';
    }
    function dataTimeText(r) {
      const dt = r.dataTimes || {};
      const parts = [];
      if (dt.tech) parts.push(`指标 ${fmtTime(dt.tech)}`);
      if (dt.flow) parts.push(`资金 ${fmtHms(dt.flow)}`);
      if (dt.ls) parts.push(`多空 ${fmtTime(dt.ls)}`);
      if (dt.oi) parts.push(`持仓 ${fmtTime(dt.oi)}`);
      parts.push(dt.whales ? `巨鲸 ${fmtFull(dt.whales)}` : '巨鲸 未接入');
      return parts.join(' · ');
    }

    function renderRecord(r) {
      const open = expanded.has(r.id);
      const also = r.also && r.also.length ? `<span class="sig-also">同时触发：${esc(r.also.join('；'))}</span>` : '';
      const scoreTxt = `${r.score > 0 ? '+' : ''}${Math.round(r.score * 100)}`;
      const closed = r.status !== 'active';
      const evRows = [];
      if (r.side === 'flat') {
        evRows.push(`<div class="sig-ev"><span class="sig-ev-k">观察项</span><span class="sig-ev-v">${esc(listOrNone(r.other, '各组数据均不突出'))}</span></div>`);
      } else {
        evRows.push(`<div class="sig-ev"><span class="sig-ev-k">支持</span><span class="sig-ev-v">${esc(listOrNone(r.support, '暂无（仅凭触发条件与综合评分）'))}</span></div>`);
        evRows.push(`<div class="sig-ev"><span class="sig-ev-k">反向</span><span class="sig-ev-v">${esc(listOrNone(r.oppose, '未见明显反向项'))}</span></div>`);
      }
      if (r.triggerDetail) evRows.push(`<div class="sig-ev"><span class="sig-ev-k">触发</span><span class="sig-ev-v">${esc(r.triggerDetail)}</span></div>`);
      evRows.push(`<div class="sig-ev"><span class="sig-ev-k">数据时间</span><span class="sig-ev-v">${esc(dataTimeText(r))}</span></div>`);
      if (r.staleNotes && r.staleNotes.length) evRows.push(`<div class="sig-ev"><span class="sig-ev-k">数据滞后</span><span class="sig-ev-v">${esc(r.staleNotes.join('；'))}</span></div>`);
      if ((r.hits || 1) > 1 || closed) evRows.push(`<div class="sig-ev"><span class="sig-ev-k">更新</span><span class="sig-ev-v">共复核 ${r.hits || 1} 次，最近 ${esc(fmtFull(r.updatedAt))}${closed && r.closedAt ? `；${esc(statusText(r))}于 ${esc(fmtFull(r.closedAt))}` : ''}</span></div>`);
      return `<li class="sig-item sig-${esc(r.cls || 'flat')}${closed ? ' is-closed' : ''}" data-id="${esc(r.id)}">
        <button class="sig-main" type="button" aria-expanded="${open ? 'true' : 'false'}">
          <span class="sig-time" title="触发时间（北京时间）">${esc(fmtTime(r.ts))}</span>
          <span class="sig-tag sig-${esc(r.cls || 'flat')}">${esc(r.tag)}</span>
          <span class="sig-title">${esc(r.triggerTitle)}${also}</span>
          <span class="sig-meta">
            <span class="sig-strength" title="综合评分 -100 到 +100：正数偏多，负数偏空；强度为绝对值"><i>强度</i><b>${esc(String(r.strength))}</b><em>${esc(scoreTxt)}</em></span>
            <span class="sig-state is-${esc(r.status)}">${esc(statusText(r))}</span>
            <span class="sig-caret" aria-hidden="true"></span>
          </span>
        </button>
        <p class="sig-verdict">${esc(r.verdict)}</p>
        ${closed && r.statusNote ? `<p class="sig-closed-note">${esc(r.statusNote)}</p>` : ''}
        <div class="sig-detail"${open ? '' : ' hidden'}>
          ${evRows.join('')}
          <p class="sig-disclaimer">按页面现有数据与固定规则打分得出，仅作参考，不构成投资建议。</p>
        </div>
      </li>`;
    }

    let lastSig = '';
    let suspended = false;
    function refreshStatus() {
      if (suspended || !canRun()) {
        if (suspended) { updateHeader(null); return; }
      }
      updateHeader(null);
    }

    function render(ev) {
      const list = $('sigList');
      if (!list) return;
      updateHeader(ev);
      const sig = (ev && ev.available ? 'A' : 'W') + '|' + records.map((r) => [r.id, r.updatedAt, r.score, r.cls, r.tag, r.status, r.hits, (r.also || []).length].join(':')).join('|');
      if (sig === lastSig) return;
      lastSig = sig;
      if (!records.length) {
        const ready = ev && ev.available;
        list.innerHTML = `<li class="sig-empty">${ready ? '暂无信号。正在监听：15 分钟指标越线（RSI 70/30、MACD 交叉、EMA 交叉、布林带突破、ADX 25）、主动买卖与大单异动、多空拥挤、持仓量变化、关键价位突破和巨鲸持仓变化。' : '等待 K 线与行情数据…'}</li>`;
        return;
      }
      list.innerHTML = records.map(renderRecord).join('');
    }

    function setSuspended(v) {
      suspended = !!v;
      const st = $('sigStatus');
      if (suspended && st) { st.textContent = '已暂停'; st.dataset.state = 'paused'; }
      if (!suspended) { lastSig = ''; touch(); }
    }

    /* ---------- 初始化 ---------- */
    const listEl = $('sigList');
    const clearEl = $('sigClear');
    if (listEl) {
      listEl.addEventListener('click', (ev) => {
        const btn = ev.target.closest('.sig-main');
        if (!btn) return;
        const item = btn.closest('.sig-item');
        if (!item) return;
        const id = item.dataset.id;
        if (!id) return;
        const detail = item.querySelector('.sig-detail');
        const open = btn.getAttribute('aria-expanded') === 'true';
        if (open) { expanded.delete(id); btn.setAttribute('aria-expanded', 'false'); if (detail) detail.hidden = true; }
        else { expanded.add(id); btn.setAttribute('aria-expanded', 'true'); if (detail) detail.hidden = false; }
      });
    }
    if (clearEl) {
      clearEl.addEventListener('click', () => {
        if (!records.length) return;
        if (!window.confirm('确定清空本机保存的全部交易信号记录？')) return;
        records = [];
        expanded.clear();
        save();
        lastSig = '';
        render(null);
      });
    }
    window.addEventListener('radar:whales', () => touch());

    updateHeader(null);
    render(null);
    // 页面已保存的历史先显示出来；数据到达后由 touch 触发首次扫描（首次只建基准，不补发信号）
    return { touch, onResume, resetRuntime, setSuspended };
  };
})();
