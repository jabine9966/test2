(() => {
  'use strict';

  // 本页面固定展示 SOL U本位永续合约。
  const SYMBOLS = [
    { sym: 'SOLUSDT', base: 'SOL', glyph: '◎', name: 'Solana', decimals: 2, theme: 'sol', dot: '#14f195' },
  ];

  // Binance 网页端的 U本位永续合约行情接口（www.binance.com，无需 API Key）。

  const FLOW_WINDOW_MS = 15 * 60 * 1000; // 主动买卖力量：统计最近 15 分钟的成交
  const BIG_THRESHOLD = 50000; // 大单：单笔成交额 ≥ 5 万 USDT
  const BIG_WINDOW_MS = 2 * 60 * 60 * 1000; // 大单最长统计最近 2 小时
  const BIG_WINDOWS = [
    { key: '5m', ms: 5 * 60 * 1000 },
    { key: '15m', ms: 15 * 60 * 1000 },
    { key: '2h', ms: BIG_WINDOW_MS },
  ];
  const SPARK_INTERVAL_MS = 15 * 60 * 1000;
  const BIG_SPARK_BUCKETS = 24; // 大单走势：最近 2 小时，每 5 分钟一格
  const BIG_SPARK_STEP_MS = BIG_WINDOW_MS / BIG_SPARK_BUCKETS;
  const LS_WINDOW_MS = 2 * 60 * 60 * 1000; // 多空比走势显示最近 2 小时
  const LS_SPARK_BUCKETS = 24; // 每 5 分钟一格
  const LS_CROWD_HIGH = 3; // 市场和大户多空比都 ≥ 3：多头拥挤
  const LS_CROWD_LOW = 0.5; // 市场和大户多空比都 ≤ 0.5：空头拥挤
  const OI_WINDOW_MS = 2 * 60 * 60 * 1000; // 持仓量走势显示最近 2 小时
  const OI_SPARK_BUCKETS = 24; // 每 5 分钟一格
  const OI_SIGNAL_THRESHOLD = 0.3; // 价格或持仓变化不足 0.3% 视为变化不明显（百分比）
  const KLINE_LIMIT = 96;

  const $ = (id) => document.getElementById(id);
  const els = {
    connPill: $('connPill'), connText: $('connText'), clock: $('clock'),
    feedToggle: $('feedToggle'), feedToggleText: $('feedToggleText'),
    coinBadge: $('coinBadge'), pairTitle: $('pairTitle'), pairCode: $('pairCode'),
    priceLine: $('priceLine'), lastPrice: $('lastPrice'), changePill: $('changePill'), changeAbs: $('changeAbs'),
    sparkline: $('sparkline'), sparkEmpty: $('sparkEmpty'),
    bigSpark: $('bigSpark'), bigSparkEmpty: $('bigSparkEmpty'),
    lsSpark: $('lsSpark'), lsSparkEmpty: $('lsSparkEmpty'),
    oiSpark: $('oiSpark'), oiSparkEmpty: $('oiSparkEmpty'),
    rangePosText: $('rangePosText'), rangeFill: $('rangeFill'), rangeDot: $('rangeDot'), lowPrice: $('lowPrice'), highPrice: $('highPrice'),
  };

  const FLOW_UI = {
    count: $('flowWindowCount'), shareBuy: $('shareBuy'), shareSell: $('shareSell'),
    buyShare: $('buyShareBig'), sellShare: $('sellShareBig'),
    buyMeta: $('buyMeta'), sellMeta: $('sellMeta'), buyQuote: $('buyQuote'), sellQuote: $('sellQuote'),
    netFlow: $('netFlow'),
    bigOrderMeta: $('bigOrderMeta'), bigOrderShare: $('bigOrderShare'),
  };

  // 大单统计单元格：每行一个周期，字段为笔数、合计、主动买、主动卖、买占比
  function collectBigUI(key) {
    const root = document.querySelector(`[data-big-panel="${key}"]`);
    const out = { wins: {} };
    if (!root) return out;
    for (const win of BIG_WINDOWS) {
      const row = root.querySelector(`[data-big-win="${win.key}"]`);
      if (!row) continue;
      const cell = (f) => row.querySelector(`[data-big-field="${f}"]`);
      out.wins[win.key] = {
        count: cell('count'), total: cell('total'), buy: cell('buy'), sell: cell('sell'), share: cell('share'),
      };
    }
    return out;
  }
  const BIG_UI = collectBigUI('binance');

  // 多空数据统计：市场（全部账户）与大户（前 20% 账户）两组，各两个指标
  function collectLsUI() {
    const root = document.querySelector('[data-ls-panel]');
    const out = { items: {} };
    if (!root) return out;
    for (const key of ['marketAccount', 'marketTaker', 'topPos', 'topAcc']) {
      const item = root.querySelector(`[data-ls-item="${key}"]`);
      if (!item) continue;
      const f = (name) => item.querySelector(`[data-ls-field="${name}"]`);
      out.items[key] = { val: f('val'), chg: f('chg'), barLong: f('barLong'), barShort: f('barShort'), footA: f('footA'), footB: f('footB') };
    }
    out.diverge = $('lsDiverge');
    out.crowd = $('lsCrowd');
    out.updated = $('lsUpdated');
    return out;
  }
  const LS_UI = collectLsUI();

  // 持仓量：美元价值、币数、近 1 小时 / 2 小时变化、价格 vs 持仓信号
  function collectOiUI() {
    const out = {};
    if (!document.querySelector('[data-oi-panel]')) return out;
    out.updated = $('oiUpdated');
    out.value = $('oiValue');
    out.chg1h = $('oiChg1h');
    out.coins = $('oiCoins');
    out.chg2h = $('oiChg2h');
    out.signal = $('oiSignal');
    out.trend = $('oiTrend');
    return out;
  }
  const OI_UI = collectOiUI();

  const state = {
    symbol: SYMBOLS[0],
    seq: 0,
    seedRetryTimer: 0,
    streamTimer: 0,
    tickerTimer: 0,
    klineTimer: 0,
    pollBusy: false,
    tickerBusy: false,
    klineBusy: false,
    failCount: 0,
    paused: false,
    hidden: false,
    binLastId: 0,
    flowAnchor: 0,
    binBig: [],
    status: 'connecting',
    clockOffset: 0,
    timeSynced: false,
    trades: [],
    ticker: null,
    price: null,
    klines: [],
    got: { ticker: false, trades: false, klines: false },
    sparkRaf: 0,
    bigSparkKey: '',
    bigSparkAnchor: 0,
    bigSparkReady: false,
    ls: { marketAcc: [], topPos: [], topAcc: [], taker: [], loaded: false, updated: 0 },
    lsBusy: false,
    lsTimer: 0,
    lsSparkKey: '',
    oi: { rows: [], loaded: false, updated: 0 },
    oiBusy: false,
    oiTimer: 0,
    oiSparkKey: '',
    tab: 'decision',
    techTimer: 0,
  };

  /* ---------- 格式化 ---------- */
  const pad2 = (n) => String(n).padStart(2, '0');
  const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
  const serverNow = () => Date.now() + state.clockOffset;

  function formatClock(ms, withMs = false) {
    if (!Number.isFinite(ms)) return '--:--:--';
    const d = new Date(ms + 8 * 3600 * 1000);
    const base = `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
    return withMs ? `${base}.${String(d.getUTCMilliseconds()).padStart(3, '0')}` : base;
  }
  function formatInt(n) { return Math.round(n).toLocaleString('en-US'); }
  function formatPrice(v) {
    const dec = state.symbol.decimals;
    return v.toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec });
  }
  function compactNumber(v, fixedSmall = false) {
    const a = Math.abs(v);
    if (a >= 1e8) return `${(a / 1e8).toFixed(2)}亿`;
    if (a >= 1e4) return `${(a / 1e4).toFixed(2)}万`;
    return a.toLocaleString('en-US', fixedSmall
      ? { minimumFractionDigits: 2, maximumFractionDigits: 2 }
      : { maximumFractionDigits: 2 });
  }
  function compactUSDT(v, signed = false) {
    const sign = v < 0 ? '-' : (signed && v > 0 ? '+' : '');
    return `${sign}$${compactNumber(v, true)}`;
  }

  /* ---------- 技术分析模块（tech.js） ---------- */
  const TECH = window.TechModule ? window.TechModule({
    state,
    $,
    serverNow,
  }) : null;

  /* ---------- 交易信号引擎（signals.js） ---------- */
  const SIGNALS = window.SignalsModule ? window.SignalsModule({
    state,
    $,
    serverNow,
    canRun: () => !state.paused && !state.hidden,
  }) : null;

  /* ---------- 连接状态 ---------- */
  function setConn(status, text) {
    setSettingsConn(text);
    state.status = status;
    els.connPill.dataset.state = status;
    els.connText.textContent = text;
    document.body.dataset.conn = status;
  }

  /* ---------- 交易对 ---------- */
  function updateSymbolUI() {
    const s = state.symbol;
    els.coinBadge.textContent = s.glyph;
    els.coinBadge.dataset.theme = s.theme;
    els.pairTitle.innerHTML = `${s.base}<span class="slash">/</span>USDT`;
    els.pairCode.textContent = `${s.sym} 永续`;
  }

  /* ---------- 页面重置 ---------- */
  function clearSpark() {
    const c = els.sparkline;
    if (!c) return;
    const ctx = c.getContext('2d');
    if (!ctx) return;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.restore();
  }

  function resetPanelsUI() {
    state.price = null;
    els.lastPrice.textContent = '—';
    els.priceLine.className = 'price-line neutral';
    els.changePill.textContent = '—';
    els.changePill.className = 'change-pill neutral';
    els.changeAbs.textContent = '等待数据';
    els.rangeFill.style.width = '0%';
    els.rangeDot.style.left = '0%';
    els.rangePosText.textContent = '—';
    els.lowPrice.textContent = '—';
    els.highPrice.textContent = '—';
    clearSpark();
    els.sparkEmpty.hidden = false;
    els.sparkEmpty.textContent = '等待走势数据…';

    resetFlowUI(FLOW_UI);
    resetBigUI(BIG_UI);
    resetLongShortUI();
    resetOiUI();
    if (TECH) TECH.reset();
  }

  function resetFlowUI(ui) {
    ui.count.textContent = '0';
    ui.buyShare.textContent = '—';
    ui.sellShare.textContent = '—';
    ui.buyMeta.textContent = '— 笔';
    ui.sellMeta.textContent = '— 笔';
    ui.buyQuote.textContent = '—';
    ui.sellQuote.textContent = '—';
    ui.shareBuy.style.width = '0%';
    ui.shareSell.style.width = '0%';
    ui.netFlow.textContent = '—';
    ui.netFlow.className = '';
    ui.bigOrderMeta.textContent = '— 笔 · 单笔 ≥ $5 万';
    ui.bigOrderShare.textContent = '—';
  }

  function resetBigUI(ui) {
    for (const win of BIG_WINDOWS) {
      const c = ui.wins[win.key];
      if (!c) continue;
      c.count.textContent = '—';
      c.total.textContent = '—';
      c.buy.textContent = '—';
      c.sell.textContent = '—';
      c.share.textContent = '—';
    }
    clearBigSpark();
  }

  function clearBigSpark() {
    state.bigSparkKey = '';
    const c = els.bigSpark;
    if (c) {
      const ctx = c.getContext('2d');
      if (ctx) {
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, c.width, c.height);
        ctx.restore();
      }
    }
    if (els.bigSparkEmpty) { els.bigSparkEmpty.hidden = false; els.bigSparkEmpty.textContent = '等待大单数据…'; }
  }

  /* ---------- 行情渲染 ---------- */
  function updatePriceDerived() {
    const t = state.ticker;
    if (state.price == null) return;
    if (t && t.open > 0) {
      const abs = state.price - t.open;
      const pct = (abs / t.open) * 100;
      els.changePill.textContent = `${pct > 0 ? '+' : ''}${pct.toFixed(2)}%`;
      els.changePill.className = `change-pill ${pct > 0.0001 ? 'up' : pct < -0.0001 ? 'down' : 'neutral'}`;
      els.changeAbs.textContent = `${abs >= 0 ? '+' : '-'}$${Math.abs(abs).toLocaleString('en-US', {
        minimumFractionDigits: state.symbol.decimals, maximumFractionDigits: state.symbol.decimals,
      })}`;
    }
    if (t && t.high > t.low) {
      const pos = Math.max(0, Math.min(1, (state.price - t.low) / (t.high - t.low)));
      els.rangeFill.style.width = `${(pos * 100).toFixed(2)}%`;
      els.rangeDot.style.left = `${(pos * 100).toFixed(2)}%`;
      els.rangePosText.textContent = `位于区间 ${Math.round(pos * 100)}%`;
    }
  }

  function setPrice(price, direction, fromTicker) {
    state.price = price;
    els.lastPrice.textContent = formatPrice(price);
    els.priceLine.className = `price-line ${direction === 'up' ? 'up' : direction === 'down' ? 'down' : 'neutral'}`;
    if (fromTicker) {
      els.changePill.textContent = '—';
      els.changeAbs.textContent = '等待数据';
    }
    updatePriceDerived();
  }

  function applyTicker(t) {
    if (!t) return;
    const tick = {
      open: num(t.o ?? t.openPrice), high: num(t.h ?? t.highPrice), low: num(t.l ?? t.lowPrice),
      last: num(t.c ?? t.lastPrice),
    };
    if (!(tick.open > 0) || !(tick.last > 0) || !(tick.high >= tick.low)) return;
    // 首次拿到行情时校准本机时间，保证 15 分钟窗口与交易所时间一致
    const closeTime = num(t.closeTime);
    if (!state.timeSynced && closeTime > 0) {
      const diff = closeTime - Date.now();
      if (Math.abs(diff) < 60000) state.clockOffset = diff;
      state.timeSynced = true;
    }
    state.ticker = tick;
    state.got.ticker = true;
    els.lowPrice.textContent = formatPrice(tick.low);
    els.highPrice.textContent = formatPrice(tick.high);
    // 价格由 24h 行情每 5 秒更新；逐笔成交每 5 分钟拉取一次，不再用来刷新价格
    const prev = state.price;
    const dir = prev == null ? 'neutral' : tick.last > prev ? 'up' : tick.last < prev ? 'down' : 'neutral';
    setPrice(tick.last, dir, false);
    if (state.klines.length) updateSparkLast({ time: serverNow(), price: tick.last });
    // 统计文字随价格一起滚动更新（原来靠每 250 毫秒的定时器）
    if (state.got.trades) updateStats();
    if (SIGNALS) SIGNALS.touch();
  }

  function applyKlines(rows) {
    if (!Array.isArray(rows)) return;
    const pts = rows
      .map((k) => ({ t: num(k[0]), p: num(k[4]) }))
      .filter((x) => x.t > 0 && x.p > 0);
    if (pts.length < 2) return;
    if (state.price != null) {
      const bucket = Math.floor(serverNow() / SPARK_INTERVAL_MS) * SPARK_INTERVAL_MS;
      const last = pts[pts.length - 1];
      if (bucket >= last.t && bucket - last.t < SPARK_INTERVAL_MS) last.p = state.price;
    }
    state.klines = pts;
    state.got.klines = true;
    els.sparkEmpty.hidden = true;
    requestSparkDraw();
  }

  /* ---------- 成交数据 ---------- */
  // 把成交按时间倒序保存，并丢弃超过 15 分钟的旧成交
  // 大单只保留最近 2 小时，按时间倒序
  // 把达到大单门槛的成交并入列表，按编号去重
  // 首次打开（或继续）时用完整的 2 小时成交替换当前数据：最近 15 分钟进主动买卖，达到门槛的进大单
  // 增量：只把编号更新的成交追加进窗口（大单同步追加），按编号去重
  /* ---------- 统计面板 ---------- */
  // 大单统计：按 5 分钟、15 分钟、2 小时三个窗口汇总笔数、金额、主动买卖金额和买占比
  /* ---------- 走势图 ---------- */
  function updateSparkLast(t) {
    if (!state.klines.length) return;
    const bucket = Math.floor(t.time / SPARK_INTERVAL_MS) * SPARK_INTERVAL_MS;
    const last = state.klines[state.klines.length - 1];
    if (bucket > last.t) {
      state.klines.push({ t: bucket, p: t.price });
      if (state.klines.length > KLINE_LIMIT + 4) state.klines.shift();
    } else if (bucket === last.t) {
      last.p = t.price;
    } else {
      return;
    }
    requestSparkDraw();
  }

  function requestSparkDraw() {
    if (state.sparkRaf) return;
    state.sparkRaf = requestAnimationFrame(() => {
      state.sparkRaf = 0;
      drawSparkline();
    });
  }

  function drawSparkline() {
    const canvas = els.sparkline;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!w || !h) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cw = Math.round(w * dpr);
    const ch = Math.round(h * dpr);
    if (canvas.width !== cw || canvas.height !== ch) { canvas.width = cw; canvas.height = ch; }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const pts = state.klines;
    if (pts.length < 2) return;
    let min = Infinity, max = -Infinity;
    for (const p of pts) { if (p.p < min) min = p.p; if (p.p > max) max = p.p; }
    if (!(max > min)) { max += 1; min -= 1; }
    const span = max - min;
    const lo = min - span * 0.12;
    const hi = max + span * 0.12;
    const padX = 7, top = 8, bottom = 8;
    const x = (i) => padX + (i / (pts.length - 1)) * (w - padX * 2);
    const y = (p) => top + ((hi - p) / (hi - lo)) * (h - top - bottom);

    const fill = ctx.createLinearGradient(0, top, 0, h);
    fill.addColorStop(0, 'rgba(240, 185, 11, 0.24)');
    fill.addColorStop(1, 'rgba(240, 185, 11, 0)');
    ctx.beginPath();
    ctx.moveTo(x(0), y(pts[0].p));
    for (let i = 1; i < pts.length; i++) ctx.lineTo(x(i), y(pts[i].p));
    ctx.lineTo(x(pts.length - 1), h);
    ctx.lineTo(x(0), h);
    ctx.closePath();
    ctx.fillStyle = fill;
    ctx.fill();

    ctx.beginPath();
    ctx.moveTo(x(0), y(pts[0].p));
    for (let i = 1; i < pts.length; i++) ctx.lineTo(x(i), y(pts[i].p));
    ctx.strokeStyle = '#f0b90b';
    ctx.lineWidth = 1.8;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.shadowColor = 'rgba(240, 185, 11, 0.4)';
    ctx.shadowBlur = 8;
    ctx.stroke();
    ctx.shadowBlur = 0;

    const lx = x(pts.length - 1);
    const ly = y(pts[pts.length - 1].p);
    ctx.beginPath();
    ctx.setLineDash([3, 4]);
    ctx.moveTo(lx, top);
    ctx.lineTo(lx, h - 2);
    ctx.strokeStyle = 'rgba(240, 185, 11, 0.16)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.beginPath();
    ctx.arc(lx, ly, 6, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(240, 185, 11, 0.18)';
    ctx.fill();
    ctx.beginPath();
    ctx.arc(lx, ly, 2.6, 0, Math.PI * 2);
    ctx.fillStyle = '#ffe08a';
    ctx.fill();
  }

  /* ---------- 大单成交额走势 ---------- */
  // 最近 2 小时按 5 分钟分桶（对齐整点 5 分钟时间格），每格累加大单成交额
  // 画法与实时价格的迷你走势图一致：折线 + 浅色填充 + 端点标记
  function drawBigSpark(sums) {
    const canvas = els.bigSpark;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!w || !h) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cw = Math.round(w * dpr);
    const ch = Math.round(h * dpr);
    if (canvas.width !== cw || canvas.height !== ch) { canvas.width = cw; canvas.height = ch; }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    let max = 0;
    for (const v of sums) if (v > max) max = v;
    if (!(max > 0)) {
      els.bigSparkEmpty.hidden = false;
      els.bigSparkEmpty.textContent = '近 2 小时暂无大单…';
      return;
    }
    els.bigSparkEmpty.hidden = true;

    const padX = 7, top = 8, bottom = 4;
    const hi = max * 1.15;
    const x = (i) => padX + (i / (sums.length - 1)) * (w - padX * 2);
    const y = (v) => top + ((hi - v) / hi) * (h - top - bottom);

    const fill = ctx.createLinearGradient(0, top, 0, h);
    fill.addColorStop(0, 'rgba(240, 185, 11, 0.24)');
    fill.addColorStop(1, 'rgba(240, 185, 11, 0)');
    ctx.beginPath();
    ctx.moveTo(x(0), y(sums[0]));
    for (let i = 1; i < sums.length; i++) ctx.lineTo(x(i), y(sums[i]));
    ctx.lineTo(x(sums.length - 1), h);
    ctx.lineTo(x(0), h);
    ctx.closePath();
    ctx.fillStyle = fill;
    ctx.fill();

    ctx.beginPath();
    ctx.moveTo(x(0), y(sums[0]));
    for (let i = 1; i < sums.length; i++) ctx.lineTo(x(i), y(sums[i]));
    ctx.strokeStyle = '#f0b90b';
    ctx.lineWidth = 1.8;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.shadowColor = 'rgba(240, 185, 11, 0.4)';
    ctx.shadowBlur = 8;
    ctx.stroke();
    ctx.shadowBlur = 0;

    const lx = x(sums.length - 1);
    const ly = y(sums[sums.length - 1]);
    ctx.beginPath();
    ctx.setLineDash([3, 4]);
    ctx.moveTo(lx, top);
    ctx.lineTo(lx, h - 2);
    ctx.strokeStyle = 'rgba(240, 185, 11, 0.16)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.beginPath();
    ctx.arc(lx, ly, 6, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(240, 185, 11, 0.18)';
    ctx.fill();
    ctx.beginPath();
    ctx.arc(lx, ly, 2.6, 0, Math.PI * 2);
    ctx.fillStyle = '#ffe08a';
    ctx.fill();
  }

  /* ---------- 多空数据统计 ---------- */
  // 交易所多空比：longAccount / shortAccount 为多空占比，longShortRatio 为多空比
  // 主动买卖量比：buyVol / sellVol 为主动买、主动卖成交量
  // 取离目标时间最近的一格（5 分钟数据，允许偏差 15 分钟）
  function lsPointBefore(rows, target) {
    let best = null, bestDiff = Infinity;
    for (const r of rows) {
      const d = Math.abs(r.t - target);
      if (d < bestDiff) { best = r; bestDiff = d; }
    }
    return bestDiff <= 15 * 60 * 1000 ? best : null;
  }

  function setLsChg(el, text, dir) {
    if (!el) return;
    el.textContent = text;
    el.className = `ls-chg${dir > 0 ? ' up' : dir < 0 ? ' down' : ''}`;
  }

  function lsSigned(v, digits) {
    return `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(digits)}`;
  }

  function renderLsRatio(ui, rows) {
    if (!ui) return;
    const last = rows.length ? rows[rows.length - 1] : null;
    if (!last) {
      ui.val.textContent = '—';
      setLsChg(ui.chg, '—', 0);
      ui.barLong.style.width = '0%';
      ui.barShort.style.width = '0%';
      ui.footA.textContent = '—';
      ui.footB.textContent = '—';
      return;
    }
    ui.val.textContent = last.ratio.toFixed(2);
    ui.barLong.style.width = `${(last.long * 100).toFixed(2)}%`;
    ui.barShort.style.width = `${(last.short * 100).toFixed(2)}%`;
    ui.footA.textContent = `${(last.long * 100).toFixed(1)}%`;
    ui.footB.textContent = `${(last.short * 100).toFixed(1)}%`;
    const old = lsPointBefore(rows, last.t - 60 * 60 * 1000);
    if (old) {
      const d = last.ratio - old.ratio;
      setLsChg(ui.chg, `近 1 小时 ${lsSigned(d, 2)}`, Math.abs(d) < 0.005 ? 0 : d);
    } else {
      setLsChg(ui.chg, '近 1 小时 —', 0);
    }
  }

  function renderLsTaker(ui, rows) {
    if (!ui) return;
    const last = rows.length ? rows[rows.length - 1] : null;
    if (!last) {
      ui.val.textContent = '—';
      setLsChg(ui.chg, '—', 0);
      ui.barLong.style.width = '0%';
      ui.barShort.style.width = '0%';
      ui.footA.textContent = '—';
      ui.footB.textContent = '—';
      return;
    }
    ui.val.textContent = `${(last.share * 100).toFixed(1)}%`;
    ui.barLong.style.width = `${(last.share * 100).toFixed(2)}%`;
    ui.barShort.style.width = `${((1 - last.share) * 100).toFixed(2)}%`;
    ui.footA.textContent = last.ratio.toFixed(2);
    ui.footB.textContent = `${((1 - last.share) * 100).toFixed(1)}%`;
    const old = lsPointBefore(rows, last.t - 60 * 60 * 1000);
    if (old) {
      const pp = (last.share - old.share) * 100;
      setLsChg(ui.chg, `近 1 小时 ${lsSigned(pp, 1)}%`, Math.abs(pp) < 0.05 ? 0 : pp);
    } else {
      setLsChg(ui.chg, '近 1 小时 —', 0);
    }
  }

  // 大户持仓多空比 − 市场账户多空比：方向参考；以及人群拥挤度
  function renderLsSignal(marketRatio, topRatio) {
    if (!LS_UI.diverge || !LS_UI.crowd) return;
    if (!(marketRatio > 0) || !(topRatio > 0)) {
      LS_UI.diverge.textContent = '—';
      LS_UI.diverge.className = '';
      LS_UI.crowd.textContent = '—';
      LS_UI.crowd.className = '';
      return;
    }
    const diff = topRatio - marketRatio;
    const dir = diff > 0.15 ? 1 : diff < -0.15 ? -1 : 0;
    const word = dir > 0 ? '大户按持仓比散户更偏多' : dir < 0 ? '大户按持仓比散户更偏空' : '大户与散户方向接近';
    LS_UI.diverge.textContent = `${word}（${lsSigned(diff, 2)}）`;
    LS_UI.diverge.className = dir > 0 ? 'up' : dir < 0 ? 'down' : '';
    const crowdedLong = marketRatio >= LS_CROWD_HIGH && topRatio >= LS_CROWD_HIGH;
    const crowdedShort = marketRatio <= LS_CROWD_LOW && topRatio <= LS_CROWD_LOW;
    LS_UI.crowd.textContent = crowdedLong ? '多头拥挤' : crowdedShort ? '空头拥挤' : '无明显拥挤';
    LS_UI.crowd.className = crowdedLong || crowdedShort ? 'warn' : '';
  }

  function clearLsSpark() {
    state.lsSparkKey = '';
    const c = els.lsSpark;
    if (c) {
      const ctx = c.getContext('2d');
      if (ctx) {
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, c.width, c.height);
        ctx.restore();
      }
    }
    if (els.lsSparkEmpty) { els.lsSparkEmpty.hidden = false; els.lsSparkEmpty.textContent = '等待多空数据…'; }
  }

  function resetLongShortUI() {
    state.ls = { marketAcc: [], topPos: [], topAcc: [], taker: [], loaded: false, updated: 0 };
    state.lsBusy = false;
    const ui = LS_UI.items;
    for (const key of Object.keys(ui)) {
      const it = ui[key];
      if (!it) continue;
      it.val.textContent = '—';
      it.chg.textContent = '—';
      it.chg.className = 'ls-chg';
      it.barLong.style.width = '0%';
      it.barShort.style.width = '0%';
      it.footA.textContent = '—';
      it.footB.textContent = '—';
    }
    if (LS_UI.diverge) { LS_UI.diverge.textContent = '—'; LS_UI.diverge.className = ''; }
    if (LS_UI.crowd) { LS_UI.crowd.textContent = '—'; LS_UI.crowd.className = ''; }
    if (LS_UI.updated) LS_UI.updated.textContent = '等待数据';
    clearLsSpark();
  }

  // 最近 2 小时共 24 格（每 5 分钟一格），市场账户与大户持仓两条线对齐同一时间格
  function lsSparkPoints(marketRows, topRows) {
    const step = LS_WINDOW_MS / LS_SPARK_BUCKETS;
    const market = new Map();
    const top = new Map();
    for (const r of marketRows) market.set(r.t, r.ratio);
    for (const r of topRows) top.set(r.t, r.ratio);
    const ts = [...new Set([...market.keys(), ...top.keys()])].sort((a, b) => a - b);
    if (!ts.length) return [];
    const end = ts[ts.length - 1];
    const start = end - LS_WINDOW_MS + step;
    const pts = [];
    for (const t of ts) {
      if (t < start || t > end) continue;
      pts.push({ t, market: market.has(t) ? market.get(t) : null, top: top.has(t) ? top.get(t) : null });
    }
    return pts;
  }

  function updateLsSpark() {
    if (!els.lsSpark) return;
    if (!state.ls.loaded) { clearLsSpark(); return; }
    const pts = lsSparkPoints(state.ls.marketAcc, state.ls.topPos);
    const key = pts.map((p) => `${p.t}:${p.market == null ? '' : Math.round(p.market * 1e4)}:${p.top == null ? '' : Math.round(p.top * 1e4)}`).join(',');
    if (key === state.lsSparkKey) return;
    state.lsSparkKey = key;
    drawLsSpark(pts);
  }

  // 大户持仓多空比：琥珀实线 + 浅填充（和页面其他走势图一致）；市场账户多空比：蓝色虚线
  function drawLsSpark(pts) {
    const canvas = els.lsSpark;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!w || !h) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cw = Math.round(w * dpr);
    const ch = Math.round(h * dpr);
    if (canvas.width !== cw || canvas.height !== ch) { canvas.width = cw; canvas.height = ch; }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    let min = Infinity, max = -Infinity;
    for (const p of pts) {
      for (const v of [p.market, p.top]) {
        if (v == null) continue;
        if (v < min) min = v;
        if (v > max) max = v;
      }
    }
    if (!(max > 0) || pts.length < 2) {
      els.lsSparkEmpty.hidden = false;
      els.lsSparkEmpty.textContent = pts.length < 2 ? '多空数据不足…' : '等待多空数据…';
      return;
    }
    els.lsSparkEmpty.hidden = true;

    const span = Math.max(max - min, max * 0.05);
    const lo = min - span * 0.18;
    const hi = max + span * 0.18;
    const padX = 7, top = 8, bottom = 6;
    const x = (i) => padX + (i / (pts.length - 1)) * (w - padX * 2);
    const y = (v) => top + ((hi - v) / (hi - lo)) * (h - top - bottom);

    const topLine = [];
    const mktLine = [];
    pts.forEach((p, i) => {
      if (p.top != null) topLine.push({ x: x(i), y: y(p.top) });
      if (p.market != null) mktLine.push({ x: x(i), y: y(p.market) });
    });

    if (topLine.length >= 2) {
      const fill = ctx.createLinearGradient(0, top, 0, h);
      fill.addColorStop(0, 'rgba(240, 185, 11, 0.20)');
      fill.addColorStop(1, 'rgba(240, 185, 11, 0)');
      ctx.beginPath();
      ctx.moveTo(topLine[0].x, topLine[0].y);
      for (let i = 1; i < topLine.length; i++) ctx.lineTo(topLine[i].x, topLine[i].y);
      ctx.lineTo(topLine[topLine.length - 1].x, h);
      ctx.lineTo(topLine[0].x, h);
      ctx.closePath();
      ctx.fillStyle = fill;
      ctx.fill();

      ctx.beginPath();
      ctx.moveTo(topLine[0].x, topLine[0].y);
      for (let i = 1; i < topLine.length; i++) ctx.lineTo(topLine[i].x, topLine[i].y);
      ctx.strokeStyle = '#f0b90b';
      ctx.lineWidth = 1.8;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.shadowColor = 'rgba(240, 185, 11, 0.4)';
      ctx.shadowBlur = 8;
      ctx.stroke();
      ctx.shadowBlur = 0;
    }

    if (mktLine.length >= 2) {
      ctx.beginPath();
      ctx.moveTo(mktLine[0].x, mktLine[0].y);
      for (let i = 1; i < mktLine.length; i++) ctx.lineTo(mktLine[i].x, mktLine[i].y);
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = '#5aa9ff';
      ctx.lineWidth = 1.5;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.stroke();
      ctx.setLineDash([]);
    }

    const lastIdx = pts.length - 1;
    if (pts[lastIdx].market != null) {
      ctx.beginPath();
      ctx.arc(x(lastIdx), y(pts[lastIdx].market), 2.2, 0, Math.PI * 2);
      ctx.fillStyle = '#5aa9ff';
      ctx.fill();
    }
    if (pts[lastIdx].top != null) {
      ctx.beginPath();
      ctx.arc(x(lastIdx), y(pts[lastIdx].top), 5.5, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(240, 185, 11, 0.18)';
      ctx.fill();
      ctx.beginPath();
      ctx.arc(x(lastIdx), y(pts[lastIdx].top), 2.6, 0, Math.PI * 2);
      ctx.fillStyle = '#ffe08a';
      ctx.fill();
    }
  }

  function renderLongShort() {
    const ui = LS_UI.items;
    renderLsRatio(ui.marketAccount, state.ls.marketAcc);
    renderLsTaker(ui.marketTaker, state.ls.taker);
    renderLsRatio(ui.topPos, state.ls.topPos);
    renderLsRatio(ui.topAcc, state.ls.topAcc);
    const ma = state.ls.marketAcc;
    const tp = state.ls.topPos;
    renderLsSignal(ma.length ? ma[ma.length - 1].ratio : 0, tp.length ? tp[tp.length - 1].ratio : 0);
    if (LS_UI.updated) LS_UI.updated.textContent = state.ls.updated ? `更新至 ${formatClock(state.ls.updated).slice(0, 5)}` : '等待数据';
    updateLsSpark();
  }

  function applyLongShort(data) {
    state.ls.marketAcc = data.marketAcc;
    state.ls.topPos = data.topPos;
    state.ls.topAcc = data.topAcc;
    state.ls.taker = data.taker;
    state.ls.loaded = true;
    state.ls.updated = Math.max(
      data.marketAcc[data.marketAcc.length - 1].t,
      data.topPos[data.topPos.length - 1].t,
    );
    renderLongShort();
    if (SIGNALS) SIGNALS.touch();
  }

  /* ---------- 持仓量（未平仓合约） ---------- */
  // 持仓量历史：sumOpenInterest 为币数，sumOpenInterestValue 为美元价值
  // 15 分钟 K 线：取开盘时间不晚于 t 的最后一根收盘价
  function oiPriceAt(t) {
    let p = 0;
    for (const k of state.klines) {
      if (k.t <= t && k.p > 0) p = k.p;
    }
    return p;
  }

  function setOiChg(el, text, pct) {
    if (!el) return;
    el.textContent = text;
    el.className = `oi-chg${Math.abs(pct) < 0.005 ? '' : pct > 0 ? ' up' : ' down'}`;
  }

  // 价格 vs 持仓：用最近 1 小时的价格涨跌和持仓量涨跌判断四种情况
  function renderOiSignal(rows) {
    if (!OI_UI.signal || !OI_UI.trend) return;
    const last = rows.length ? rows[rows.length - 1] : null;
    const old = last ? lsPointBefore(rows, last.t - 60 * 60 * 1000) : null;
    const p0 = last ? oiPriceAt(last.t - 60 * 60 * 1000) : 0;
    const p1 = last ? oiPriceAt(last.t) : 0;
    if (!last || !old || !(p0 > 0) || !(p1 > 0)) {
      OI_UI.signal.textContent = '—';
      OI_UI.signal.className = '';
      OI_UI.trend.textContent = '—';
      OI_UI.trend.className = '';
      return;
    }
    const pPct = (p1 / p0 - 1) * 100;
    const oPct = (last.usd / old.usd - 1) * 100;
    OI_UI.trend.textContent = `价 ${lsSigned(pPct, 1)}% · 仓 ${lsSigned(oPct, 1)}%`;
    OI_UI.trend.className = '';
    const T = OI_SIGNAL_THRESHOLD;
    const pDir = pPct >= T ? 1 : pPct <= -T ? -1 : 0;
    const oDir = oPct >= T ? 1 : oPct <= -T ? -1 : 0;
    if (!pDir || !oDir) {
      OI_UI.signal.textContent = '变化不明显';
      OI_UI.signal.className = '';
      return;
    }
    let word, cls;
    if (pDir > 0 && oDir > 0) { word = '新多进场'; cls = 'up'; }
    else if (pDir > 0 && oDir < 0) { word = '空头回补'; cls = 'warn'; }
    else if (pDir < 0 && oDir > 0) { word = '新空进场'; cls = 'down'; }
    else { word = '多头离场'; cls = 'warn'; }
    OI_UI.signal.textContent = word;
    OI_UI.signal.className = cls;
  }

  function clearOiSpark() {
    state.oiSparkKey = '';
    const c = els.oiSpark;
    if (c) {
      const ctx = c.getContext('2d');
      if (ctx) {
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, c.width, c.height);
        ctx.restore();
      }
    }
    if (els.oiSparkEmpty) { els.oiSparkEmpty.hidden = false; els.oiSparkEmpty.textContent = '等待持仓量数据…'; }
  }

  function resetOiUI() {
    state.oi = { rows: [], loaded: false, updated: 0 };
    state.oiBusy = false;
    if (OI_UI.value) OI_UI.value.textContent = '—';
    if (OI_UI.coins) OI_UI.coins.textContent = '—';
    if (OI_UI.chg1h) setOiChg(OI_UI.chg1h, '—', 0);
    if (OI_UI.chg2h) { OI_UI.chg2h.textContent = '—'; OI_UI.chg2h.className = ''; }
    if (OI_UI.signal) { OI_UI.signal.textContent = '—'; OI_UI.signal.className = ''; }
    if (OI_UI.trend) { OI_UI.trend.textContent = '—'; OI_UI.trend.className = ''; }
    if (OI_UI.updated) OI_UI.updated.textContent = '等待数据';
    clearOiSpark();
  }

  // 最近 2 小时共 24 格（每 5 分钟一格）
  function oiSparkPoints(rows) {
    if (!rows.length) return [];
    const end = rows[rows.length - 1].t;
    const start = end - OI_WINDOW_MS + OI_WINDOW_MS / OI_SPARK_BUCKETS;
    return rows.filter((r) => r.t >= start && r.t <= end).map((r) => ({ t: r.t, usd: r.usd }));
  }

  function updateOiSpark() {
    if (!els.oiSpark) return;
    if (!state.oi.loaded) { clearOiSpark(); return; }
    const pts = oiSparkPoints(state.oi.rows);
    const key = pts.map((p) => `${p.t}:${Math.round(p.usd)}`).join(',');
    if (key === state.oiSparkKey) return;
    state.oiSparkKey = key;
    drawOiSpark(pts);
  }

  // 持仓量走势：紫色实线 + 浅填充，和页面其他走势图一致
  function drawOiSpark(pts) {
    const canvas = els.oiSpark;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!w || !h) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cw = Math.round(w * dpr);
    const ch = Math.round(h * dpr);
    if (canvas.width !== cw || canvas.height !== ch) { canvas.width = cw; canvas.height = ch; }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    let min = Infinity, max = -Infinity;
    for (const p of pts) {
      if (p.usd < min) min = p.usd;
      if (p.usd > max) max = p.usd;
    }
    if (!(max > 0) || pts.length < 2) {
      els.oiSparkEmpty.hidden = false;
      els.oiSparkEmpty.textContent = pts.length < 2 ? '持仓量数据不足…' : '等待持仓量数据…';
      return;
    }
    els.oiSparkEmpty.hidden = true;

    const span = Math.max(max - min, max * 0.001);
    const lo = min - span * 0.18;
    const hi = max + span * 0.18;
    const padX = 7, top = 8, bottom = 6;
    const x = (i) => padX + (i / (pts.length - 1)) * (w - padX * 2);
    const y = (v) => top + ((hi - v) / (hi - lo)) * (h - top - bottom);

    ctx.beginPath();
    pts.forEach((p, i) => { const px = x(i), py = y(p.usd); if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py); });
    ctx.lineTo(x(pts.length - 1), h);
    ctx.lineTo(x(0), h);
    ctx.closePath();
    const fill = ctx.createLinearGradient(0, top, 0, h);
    fill.addColorStop(0, 'rgba(166, 107, 255, 0.20)');
    fill.addColorStop(1, 'rgba(166, 107, 255, 0)');
    ctx.fillStyle = fill;
    ctx.fill();

    ctx.beginPath();
    pts.forEach((p, i) => { const px = x(i), py = y(p.usd); if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py); });
    ctx.strokeStyle = '#a66bff';
    ctx.lineWidth = 1.8;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.shadowColor = 'rgba(166, 107, 255, 0.45)';
    ctx.shadowBlur = 8;
    ctx.stroke();
    ctx.shadowBlur = 0;

    const lx = x(pts.length - 1);
    const ly = y(pts[pts.length - 1].usd);
    ctx.beginPath();
    ctx.arc(lx, ly, 5.5, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(166, 107, 255, 0.20)';
    ctx.fill();
    ctx.beginPath();
    ctx.arc(lx, ly, 2.6, 0, Math.PI * 2);
    ctx.fillStyle = '#d3b3ff';
    ctx.fill();
  }

  function renderOi() {
    if (!OI_UI.value) return;
    const rows = state.oi.rows;
    const last = rows.length ? rows[rows.length - 1] : null;
    if (!last) {
      OI_UI.value.textContent = '—';
      OI_UI.coins.textContent = '—';
      setOiChg(OI_UI.chg1h, '—', 0);
      OI_UI.chg2h.textContent = '—';
      OI_UI.chg2h.className = '';
      OI_UI.updated.textContent = '等待数据';
    } else {
      OI_UI.value.textContent = compactUSDT(last.usd);
      OI_UI.coins.textContent = `${formatInt(last.coins)} SOL`;
      const old1 = lsPointBefore(rows, last.t - 60 * 60 * 1000);
      if (old1) {
        const pct = (last.usd / old1.usd - 1) * 100;
        setOiChg(OI_UI.chg1h, `近 1 小时 ${lsSigned(pct, 2)}%`, pct);
      } else {
        setOiChg(OI_UI.chg1h, '近 1 小时 —', 0);
      }
      const old2 = lsPointBefore(rows, last.t - OI_WINDOW_MS);
      if (old2) {
        const pct = (last.usd / old2.usd - 1) * 100;
        OI_UI.chg2h.textContent = `${lsSigned(pct, 2)}%`;
        OI_UI.chg2h.className = Math.abs(pct) < 0.005 ? '' : pct > 0 ? 'up' : 'down';
      } else {
        OI_UI.chg2h.textContent = '—';
        OI_UI.chg2h.className = '';
      }
      OI_UI.updated.textContent = state.oi.updated ? `更新至 ${formatClock(state.oi.updated).slice(0, 5)}` : '等待数据';
    }
    renderOiSignal(rows);
    updateOiSpark();
  }

  function applyOi(data) {
    state.oi.rows = data.rows;
    state.oi.loaded = true;
    state.oi.updated = data.rows[data.rows.length - 1].t;
    renderOi();
    if (SIGNALS) SIGNALS.touch();
  }

  /* ---------- Binance 接口 ---------- */
  /* ---------- 数据连接状态 ---------- */
  // 分页拉取最近一段时间（主动买卖用 15 分钟，大单统计用 2 小时）的完整成交（aggTrades 每次最多 1000 笔）。
  // 只要没拉全就抛错，保留上一次的窗口数据，等重试，绝不用残缺数据覆盖。
  // 增量：从上次记住的编号往后取 Binance 新增成交（fromId 每次最多 1000 笔）
  // 增量更新 Binance 的成交流：失败时保留旧数据，下一轮（10 秒后）从同一编号继续补
  // 每 10 秒跑一次：只发一个（或几个）小请求，只取新增成交
  // 多空数据：一次拉四个接口（市场账户多空比、大户持仓多空比、大户账户多空比、主动买卖量比）
  // 用 Binance 网页端接口（bapi），数据与 fapi 的 /futures/data 一致，且允许浏览器直接读取
  /* ---------- 启动数据拉取 ---------- */
  /* ---------- 暂停 / 继续 ---------- */
  function setToggleUI(paused) {
    els.feedToggle.dataset.state = paused ? 'paused' : 'running';
    els.feedToggle.setAttribute('aria-pressed', paused ? 'true' : 'false');
    els.feedToggle.title = paused ? '继续更新数据' : '暂停数据更新';
    els.feedToggleText.textContent = paused ? '继续' : '暂停';
  }

  /* ---------- 后端数据接收（服务端统一采集，本页只渲染） ---------- */
  // 数据来自浏览器内的数据引擎（js/engine.js），不再经过服务器
  let lastEventAt = 0;

  function syncClock(ts) {
    if (ts > 0) state.clockOffset = ts - Date.now();
    state.timeSynced = true;
  }

  // 主动买卖力量：直接显示后端统计的 15 分钟结果
  function renderFlow(ui, flow, big15, ready) {
    const totalQuote = flow.buyQuote + flow.sellQuote;
    const hasQuote = totalQuote > 0;
    const buyShare = hasQuote ? flow.buyQuote / totalQuote : 0;
    const sellShare = hasQuote ? flow.sellQuote / totalQuote : 0;

    ui.count.textContent = formatInt(flow.count);
    ui.buyShare.textContent = hasQuote ? `${(buyShare * 100).toFixed(1)}%` : '—';
    ui.sellShare.textContent = hasQuote ? `${(sellShare * 100).toFixed(1)}%` : '—';
    ui.buyMeta.textContent = hasQuote ? `${formatInt(flow.buyCount)} 笔` : '— 笔';
    ui.sellMeta.textContent = hasQuote ? `${formatInt(flow.sellCount)} 笔` : '— 笔';
    ui.buyQuote.textContent = hasQuote ? compactUSDT(flow.buyQuote) : '—';
    ui.sellQuote.textContent = hasQuote ? compactUSDT(flow.sellQuote) : '—';
    ui.shareBuy.style.width = hasQuote ? `${(buyShare * 100).toFixed(2)}%` : '0%';
    ui.shareSell.style.width = hasQuote ? `${(sellShare * 100).toFixed(2)}%` : '0%';

    const net = flow.buyQuote - flow.sellQuote;
    ui.netFlow.textContent = hasQuote ? compactUSDT(net, true) : '—';
    ui.netFlow.className = !hasQuote ? '' : net > 0 ? 'up' : net < 0 ? 'down' : '';

    // 大额订单占比：最近 15 分钟大单成交额 ÷ 同期全部成交额（后端已算好）
    const bigCount = big15 ? big15.count : 0;
    const bigShare = big15 ? big15.shareOfAll15m : null;
    ui.bigOrderMeta.textContent = ready && hasQuote ? `${formatInt(bigCount)} 笔 · 单笔 ≥ $5 万` : '— 笔 · 单笔 ≥ $5 万';
    ui.bigOrderShare.textContent = ready && hasQuote && bigShare != null ? `${(bigShare * 100).toFixed(1)}%` : '—';
  }

  // 大单统计：5 分钟、15 分钟、2 小时三个窗口（后端已汇总）
  function renderBig(ui, big, ready) {
    for (const win of BIG_WINDOWS) {
      const c = ui.wins[win.key];
      if (!c) continue;
      const w = big ? big[win.key] : null;
      if (!ready || !w) {
        c.count.textContent = '—'; c.total.textContent = '—'; c.buy.textContent = '—'; c.sell.textContent = '—'; c.share.textContent = '—';
        continue;
      }
      c.count.textContent = formatInt(w.count);
      c.total.textContent = compactUSDT(w.total);
      c.buy.textContent = compactUSDT(w.buy);
      c.sell.textContent = compactUSDT(w.sell);
      c.share.textContent = w.total > 0 ? `${((w.buy / w.total) * 100).toFixed(1)}%` : '—';
    }
    state.bigSparkReady = ready;
    updateBigSpark();
  }

  function updateStats() {
    if (!state.got.trades || !state.flow) return;
    renderFlow(FLOW_UI, state.flow, state.big ? state.big['15m'] : null, true);
    renderBig(BIG_UI, state.big, true);
  }

  function updateBigSpark() {
    if (!els.bigSpark) return;
    if (!state.bigSparkReady || !Array.isArray(state.bigSpark)) { clearBigSpark(); return; }
    const sums = state.bigSpark.map((b) => b.buy + b.sell);
    const key = sums.map((v) => Math.round(v)).join(',');
    if (key === state.bigSparkKey) return;
    state.bigSparkKey = key;
    drawBigSpark(sums);
  }

  /* ---------- CVD 与 CVD 差值 ---------- */
  const cvdEls = {
    line: $('cvdLine'), delta: $('cvdDelta'), empty: $('cvdEmpty'), updated: $('cvdUpdated'),
    cum: $('cvdValue'), w5: $('cvdW5'), w15: $('cvdW15'), w60: $('cvdW60'),
  };
  function prepCanvas(canvas) {
    if (!canvas) return null;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return null;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cw = Math.round(w * dpr), ch = Math.round(h * dpr);
    if (canvas.width !== cw || canvas.height !== ch) { canvas.width = cw; canvas.height = ch; }
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    return { ctx, w, h };
  }
  function setSignedText(el, v) {
    el.textContent = compactUSDT(v, true);
    el.className = v > 0 ? 'up' : v < 0 ? 'down' : '';
  }
  function clearCvd() {
    state.cvd = null;
    if (cvdEls.cum) { cvdEls.cum.textContent = '—'; cvdEls.cum.className = ''; }
    for (const el of [cvdEls.w5, cvdEls.w15, cvdEls.w60]) if (el) { el.textContent = '—'; el.className = ''; }
    if (cvdEls.updated) cvdEls.updated.textContent = '等待数据';
    for (const c of [cvdEls.line, cvdEls.delta]) {
      const p = prepCanvas(c);
      if (p) p.ctx.clearRect(0, 0, p.w, p.h);
    }
    if (cvdEls.empty) { cvdEls.empty.hidden = false; cvdEls.empty.textContent = '等待成交数据…'; }
  }
  function drawCvdLine(series) {
    const p = prepCanvas(cvdEls.line);
    if (!p) return;
    const { ctx, w, h } = p;
    const vals = series.map((b) => b.cvd);
    let lo = Math.min(0, ...vals), hi = Math.max(0, ...vals);
    const span = (hi - lo) || 1;
    lo -= span * 0.08; hi += span * 0.08;
    const padX = 7, top = 6, bottom = 6;
    const x = (i) => padX + (i / (vals.length - 1)) * (w - padX * 2);
    const y = (v) => top + ((hi - v) / (hi - lo)) * (h - top - bottom);
    // 零线
    ctx.strokeStyle = 'rgba(148, 170, 200, 0.28)';
    ctx.setLineDash([3, 3]);
    ctx.beginPath(); ctx.moveTo(padX, y(0)); ctx.lineTo(w - padX, y(0)); ctx.stroke();
    ctx.setLineDash([]);
    const last = vals[vals.length - 1];
    const color = last >= 0 ? '#0ecb81' : '#f6465d';
    // 零线与曲线之间的填充
    ctx.beginPath();
    ctx.moveTo(x(0), y(0));
    for (let i = 0; i < vals.length; i++) ctx.lineTo(x(i), y(vals[i]));
    ctx.lineTo(x(vals.length - 1), y(0));
    ctx.closePath();
    ctx.fillStyle = last >= 0 ? 'rgba(14, 203, 129, 0.16)' : 'rgba(246, 70, 93, 0.16)';
    ctx.fill();
    // 曲线
    ctx.beginPath();
    ctx.moveTo(x(0), y(vals[0]));
    for (let i = 1; i < vals.length; i++) ctx.lineTo(x(i), y(vals[i]));
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.8;
    ctx.lineJoin = 'round';
    ctx.stroke();
    // 末端圆点
    ctx.beginPath();
    ctx.arc(x(vals.length - 1), y(last), 3, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
  }
  function drawCvdDelta(series) {
    const p = prepCanvas(cvdEls.delta);
    if (!p) return;
    const { ctx, w, h } = p;
    const deltas = series.map((b) => b.delta);
    const max = Math.max(...deltas.map((v) => Math.abs(v)));
    if (!(max > 0)) return;
    const padX = 7, pad = 4;
    const mid = h / 2;
    const scale = (h / 2 - pad) / max;
    const slot = (w - padX * 2) / deltas.length;
    const bw = Math.max(2, slot * 0.62);
    ctx.strokeStyle = 'rgba(148, 170, 200, 0.28)';
    ctx.beginPath(); ctx.moveTo(padX, mid); ctx.lineTo(w - padX, mid); ctx.stroke();
    deltas.forEach((v, i) => {
      if (!v) return;
      const bh = Math.max(1, Math.abs(v) * scale);
      const x0 = padX + i * slot + (slot - bw) / 2;
      ctx.fillStyle = v > 0 ? '#0ecb81' : '#f6465d';
      ctx.fillRect(x0, v > 0 ? mid - bh : mid, bw, bh);
    });
  }
  function renderCvd() {
    const c = state.cvd;
    if (!c || !Array.isArray(c.series) || !c.series.length) { clearCvd(); return; }
    const hasTrades = c.series.some((b) => b.buy + b.sell > 0);
    if (!hasTrades) { clearCvd(); return; }
    setSignedText(cvdEls.cum, c.cvd);
    cvdEls.cum.className = c.cvd > 0 ? 'up' : c.cvd < 0 ? 'down' : '';
    setSignedText(cvdEls.w5, c.windows['5m']);
    setSignedText(cvdEls.w15, c.windows['15m']);
    setSignedText(cvdEls.w60, c.windows['1h']);
    if (cvdEls.updated) cvdEls.updated.textContent = `更新至 ${formatClock(serverNow()).slice(0, 5)}`;
    if (cvdEls.empty) cvdEls.empty.hidden = true;
    drawCvdLine(c.series);
    drawCvdDelta(c.series);
  }

  /* ---------- 连接与推送 ---------- */
  // 收到后端推送后，把数据交给各个面板渲染
  function onServerData(snap) {
    lastEventAt = Date.now();
    if (state.paused) return;
    syncClock(snap.ts);
    const src = snap.sources || {};
    if (src.ticker && src.ticker.fails >= 4) setConn('offline', '行情中断 · 接口重试中');
    else if ((src.trades && src.trades.fails >= 2) || (src.longShort && src.longShort.fails >= 2) || (src.openInterest && src.openInterest.fails >= 2)) {
      setConn('connecting', '衍生数据更新中断 · 自动重试中');
    } else if (snap.coverage && snap.coverage.longShortGaps > 0) {
      setConn('connecting', '多空比采样存在缺口');
    } else if (snap.coverage && snap.coverage.tradesComplete === false) {
      setConn('connecting', snap.coverage.tradesUpdatedAt ? '成交数据完整性待确认' : '正在恢复成交数据');
    } else if (snap.coverage && snap.coverage.persistenceAvailable === false) {
      setConn('live', '实时连接 · 本机断点存储不可用');
    } else setConn('live', '实时连接');

    if (snap.price) applyTicker({ o: snap.price.open, h: snap.price.high, l: snap.price.low, c: snap.price.last });
    if (snap.flow) {
      state.flow = snap.flow;
      state.big = snap.big;
      state.bigSpark = snap.bigSpark;
      state.flowAnchor = snap.ts;
      state.got.trades = true;
      updateStats();
    }
    if (Array.isArray(snap.spark) && snap.spark.length) applyKlines(snap.spark.map((x) => [x.t, 0, 0, 0, x.c]));
    if (snap.longShort && snap.longShort.marketAcc && snap.longShort.marketAcc.length) applyLongShort(snap.longShort);
    if (snap.openInterest && Array.isArray(snap.openInterest.rows) && snap.openInterest.rows.length) applyOi(snap.openInterest);
    if (snap.cvd) { state.cvd = snap.cvd; renderCvd(); }
    if (snap.tech && TECH) TECH.setData(snap.tech);
    if (SIGNALS) SIGNALS.touch();
  }

  function connectStream() {
    if (state.paused) return;
    lastEventAt = Date.now();
    RadarEngine.start((type, snap) => { lastEventAt = Date.now(); onServerData(snap); });
  }

  function closeStream() {
    RadarEngine.stop();
  }

  function pauseFeed() {
    if (state.paused) return;
    state.paused = true;
    closeStream();
    setConn('paused', '已暂停');
    setToggleUI(true);
    if (SIGNALS) SIGNALS.setSuspended(true);
  }

  function resumeFeed() {
    if (!state.paused) return;
    state.paused = false;
    setToggleUI(false);
    setConn('connecting', '正在连接');
    if (SIGNALS) { SIGNALS.onResume(); SIGNALS.setSuspended(false); }
    connectStream();
  }

  function toggleFeed() {
    if (state.paused) resumeFeed();
    else pauseFeed();
  }

  function startFeed(sym) {
    state.symbol = sym;
    state.paused = false;
    state.flow = null;
    state.big = null;
    state.bigSpark = null;
    state.flowAnchor = 0;
    state.ticker = null;
    state.price = null;
    state.klines = [];
    state.got = { ticker: false, trades: false, klines: false };
    state.timeSynced = false;
    state.clockOffset = 0;
    setToggleUI(false);
    updateSymbolUI();
    resetPanelsUI();
    clearCvd();
    if (SIGNALS) SIGNALS.resetRuntime();
    if (TECH) TECH.reset();
    setConn('connecting', '正在连接');
    closeStream();
    connectStream();
  }

  function init() {
    bindEvents();
    initTabs();
    startFeed(SYMBOLS[0]);

    els.clock.textContent = formatClock(serverNow());
    setInterval(() => {
      if (document.hidden) return;
      els.clock.textContent = formatClock(serverNow());
      if (TECH) TECH.onTick();
    }, 5000);
    // 切到后台时断开连接，切回来时重新连接（服务端会立即推送完整快照）
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) { state.hidden = true; closeStream(); return; }
      state.hidden = false;
      if (state.paused) return;
      if (SIGNALS) SIGNALS.onResume();
      connectStream();
    });
    const redrawCharts = () => {
      redrawMarketCharts();
    };
    window.addEventListener('resize', redrawCharts);
    if ('ResizeObserver' in window) {
      const ro = new ResizeObserver(redrawCharts);
      ro.observe(els.sparkline.parentElement);
      if (els.bigSpark) ro.observe(els.bigSpark.parentElement);
      if (els.lsSpark) ro.observe(els.lsSpark.parentElement);
      if (els.oiSpark) ro.observe(els.oiSpark.parentElement);
    }
  }

  /* ---------- 页面栏目（选项卡） ---------- */
  const TABS = ['decision', 'market', 'report', 'whales', 'settings'];
  function tabFromHash() {
    const m = /^#\/([a-z-]+)/.exec(location.hash || '');
    let t = m ? m[1] : '';
    if (t === 'technical') t = 'market';   // 旧链接：技术分析已并入市场数据与决策中心
    return TABS.includes(t) ? t : 'decision';
  }
  // 市场数据面板在隐藏时画布宽度为 0，切回来时重置缓存键并重画
  function redrawMarketCharts() {
    if (state.klines.length) requestSparkDraw();
    if (state.bigSparkReady) { state.bigSparkKey = ''; updateBigSpark(); }
    if (state.ls.loaded) { state.lsSparkKey = ''; updateLsSpark(); }
    if (state.oi.loaded) { state.oiSparkKey = ''; updateOiSpark(); }
    if (state.cvd) renderCvd();
  }
  // 巨鲸脚本只在第一次打开巨鲸页时加载，首屏不用下载它
  let whalesLoaded = false;
  function ensureWhales() {
    if (whalesLoaded) return;
    whalesLoaded = true;
    const s = document.createElement('script');
    s.src = 'whales.js?v=20261231e';
    s.async = true;
    document.head.appendChild(s);
  }
  function setTab(tab, opts) {
    if (!TABS.includes(tab)) tab = 'decision';
    const changed = state.tab !== tab;
    state.tab = tab;
    for (const t of TABS) {
      const panel = $('panel-' + t);
      const btn = document.querySelector(`.tab-item[data-tab="${t}"]`);
      if (panel) panel.hidden = t !== tab;
      if (btn) {
        btn.classList.toggle('is-active', t === tab);
        if (t === tab) btn.setAttribute('aria-current', 'page'); else btn.removeAttribute('aria-current');
      }
    }
    if (changed && tab === 'market') redrawMarketCharts();
    if (tab === 'whales' || tab === 'settings') ensureWhales();
    if (tab === 'settings') renderSettings();
    if ((tab === 'market' || tab === 'decision') && TECH) TECH.onShow();
    if (changed && !(opts && opts.initial)) window.scrollTo(0, 0);
  }
  function initTabs() {
    setTab(tabFromHash(), { initial: true });
    window.addEventListener('hashchange', () => setTab(tabFromHash()));
  }

  /* ---------- 设置页 ---------- */
  const SETTINGS_KEY = 'solradar.settings.v1';
  const SIGNAL_STORE_KEY = 'solradar.signals.v1';
  const WHALE_SNAP_KEY = 'solradar.whales.snapshot';
  const WHALE_PREFS_KEY = 'solradar.whales.prefs';
  const WHALE_QUOTA_STORE = 'solradar.whales.quota';
  const WHALE_KEY_STORE = 'solradar.whales.key';
  const HL_ACCOUNT_STORE = 'solradar.hyperliquid.accounts';
  const HL_SNAPSHOT_STORE = 'solradar.hyperliquid.snapshots';
  const HL_FILLS_STORE = 'solradar.hyperliquid.fills.v1';
  const CACHE_PREFIX = 'radar-pwa-';
  // 本机数据条目（不含 TraderSpy 密钥，密钥在“数据源与密钥”里单独清除）
  const DATA_ITEMS = [
    { id: 'signals', label: '信号记录', keys: [SIGNAL_STORE_KEY] },
    { id: 'snapshot', label: 'TraderSpy 巨鲸快照', keys: [WHALE_SNAP_KEY] },
    { id: 'hyperliquid', label: 'Hyperliquid 账户、持仓快照与成交', keys: [HL_ACCOUNT_STORE, HL_SNAPSHOT_STORE, HL_FILLS_STORE] },
    { id: 'derivatives', label: 'Binance 衍生数据断点与历史缓存', idb: true },
    { id: 'whalePrefs', label: '巨鲸偏好与额度', keys: [WHALE_PREFS_KEY, WHALE_QUOTA_STORE] },
    { id: 'settings', label: '应用偏好', keys: [SETTINGS_KEY] },
    { id: 'offline', label: '离线应用文件', cache: true },
  ];
  const CACHE_CLEAN_IDS = ['signals', 'snapshot', 'hyperliquid', 'derivatives', 'offline'];   // “清理缓存与记录”包含的条目

  function readSettings() {
    try { return JSON.parse(localStorage.getItem(SETTINGS_KEY)) || {}; } catch (e) { return {}; }
  }
  function writeSettings(v) {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(v)); } catch (e) { /* 无痕模式等 */ }
  }
  function setSettingsConn(text) {
    const el = $('stBinance');
    if (el) el.textContent = text;
  }
  function maskedKeyStatus() {
    let raw = null;
    try { raw = localStorage.getItem(WHALE_KEY_STORE); } catch (e) { raw = null; }
    if (!raw) return '未保存';
    let key = '';
    try { key = String(JSON.parse(raw) || ''); } catch (e) { key = ''; }
    return key ? '已保存（尾号 ' + key.slice(-6) + '）' : '未保存';
  }
  function fmtBytes(n) {
    if (!n) return '无';
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1048576).toFixed(2) + ' MB';
  }
  // localStorage 按 UTF-16 计，每个字符约 2 字节
  function keysBytes(keys) {
    let n = 0;
    for (const k of keys) {
      let v = null;
      try { v = localStorage.getItem(k); } catch (e) { v = null; }
      if (v) n += (k.length + v.length) * 2;
    }
    return n;
  }
  async function offlineCacheInfo() {
    if (!('caches' in window)) return null;
    const names = (await caches.keys()).filter((n) => n.startsWith(CACHE_PREFIX));
    let files = 0;
    for (const n of names) files += (await (await caches.open(n)).keys()).length;
    return { names, files };
  }
  function removeKeys(keys) {
    for (const k of keys) { try { localStorage.removeItem(k); } catch (e) { /* ignore */ } }
  }
  async function clearOfflineCaches() {
    const info = await offlineCacheInfo();
    if (!info) return;
    await Promise.all(info.names.map((n) => caches.delete(n)));
  }
  async function clearDataItems(items) {
    for (const it of items) {
      if (it.cache) await clearOfflineCaches();
      else if (it.idb) await RadarEngine.clearPersistentData();
      else removeKeys(it.keys);
    }
  }
  function finishClean(msg) {
    $('stCacheMsg').textContent = msg;
    setTimeout(() => location.reload(), 600);   // 刷新后内存中的记录也一并清空
  }
  async function renderLocalData() {
    const box = $('stDataRows');
    if (!box) return;
    box.innerHTML = DATA_ITEMS.map((it) => {
      const size = it.cache ? '计算中…' : it.idb ? 'IndexedDB（本机）' : fmtBytes(keysBytes(it.keys));
      return '<div class="st-row"><span>' + it.label + '</span><span class="st-row-end"><b data-size="' + it.id + '">' + size +
        '</b><button class="st-mini" type="button" data-clear="' + it.id + '">清除</button></span></div>';
    }).join('');
    const info = await offlineCacheInfo().catch(() => null);
    const el = box.querySelector('[data-size="offline"]');
    if (el) el.textContent = info ? (info.files ? info.files + ' 个文件' : '无') : '不可用';
  }
  function renderSettings() {
    setSettingsConn(els.connText ? els.connText.textContent : '—');
    $('stKey').textContent = maskedKeyStatus();
    $('stCurVer').textContent = APP_VERSION;
    showUpdateResultOnce();
    const storageEl = $('stStorage');
    if (navigator.storage && navigator.storage.estimate) {
      navigator.storage.estimate().then((e) => {
        const mb = (e.usage || 0) / 1048576;
        storageEl.textContent = mb < 0.1 ? '不足 0.1 MB' : mb.toFixed(1) + ' MB';
      }).catch(() => { storageEl.textContent = '不可用'; });
    } else {
      storageEl.textContent = '不可用';
    }
    renderLocalData();
  }
  async function clearItem(id) {
    const item = DATA_ITEMS.find((i) => i.id === id);
    if (!item) return;
    const extra = item.cache ? '离线文件删除后，下次离线打开前需要先联网加载一次。' : '';
    if (!confirm('清除「' + item.label + '」？此操作不可撤销。' + extra)) return;
    await clearDataItems([item]);
    finishClean('已清除「' + item.label + '」，正在刷新…');
  }
  async function cleanCache() {
    if (!confirm('清理信号记录、巨鲸快照、Binance 衍生数据缓存、多交易所历史数据和离线文件？会保留 TraderSpy 密钥和应用偏好。此操作不可撤销。')) return;
    await clearDataItems(DATA_ITEMS.filter((i) => CACHE_CLEAN_IDS.includes(i.id)));
    finishClean('已清理缓存与记录，正在刷新…');
  }
  async function cleanAll() {
    const typed = prompt('这会删除 TraderSpy 密钥、显示设置和全部本机数据，且不可撤销。\n请输入“清除”确认：');
    if (typed !== '清除') { $('stCacheMsg').textContent = '未确认，已取消。'; return; }
    await clearDataItems(DATA_ITEMS);
    removeKeys([WHALE_KEY_STORE]);
    finishClean('已清除全部本机数据，正在刷新…');
  }
  /* ---------- 版本更新 ---------- */
  const APP_VERSION = '20270102a';   // 发布新版本时同时修改：这里、sw.js 的 CACHE、version.json
  const VERSION_FILE = 'version.json';
  let remoteVersion = null;

  // Service Worker 的作用域就是站点根目录，比 location 更可靠（地址没有结尾斜杠也不会拼错）
  async function siteBase() {
    if ('serviceWorker' in navigator) {
      try {
        const reg = await navigator.serviceWorker.getRegistration();
        if (reg && reg.scope) return reg.scope;
      } catch (e) { /* 忽略，退回到当前页面地址 */ }
    }
    return new URL('./', location.href).href;
  }
  async function checkForUpdate() {
    const msg = $('stUpdateMsg');
    const btn = $('stCheckUpdate');
    btn.disabled = true;
    msg.textContent = '正在检查…';
    try {
      const base = await siteBase();
      const res = await fetch(new URL(VERSION_FILE + '?ts=' + Date.now(), base).href, { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      if (!data || typeof data.version !== 'string' || !data.version) throw new Error('版本文件格式不对');
      remoteVersion = data.version;
      $('stNewVer').textContent = remoteVersion;
      if (remoteVersion === APP_VERSION) {
        msg.textContent = '已是最新版本。';
        $('stApplyUpdate').disabled = true;
      } else {
        msg.textContent = '发现新版本 ' + remoteVersion + '，可以更新。';
        $('stApplyUpdate').disabled = false;
      }
    } catch (e) {
      remoteVersion = null;
      $('stNewVer').textContent = '获取失败';
      $('stApplyUpdate').disabled = true;
      msg.textContent = (navigator.onLine === false)
        ? '当前离线，无法检查更新。'
        : '无法获取网站版本信息（' + e.message + '）。请确认网站已经发布。';
    } finally {
      btn.disabled = false;
    }
  }
  // 等待新的 Service Worker 接管页面（它会 skipWaiting + claim）；超时则直接刷新
  function waitForNewWorker(reg) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 20000);
      navigator.serviceWorker.addEventListener('controllerchange', () => { clearTimeout(timer); resolve(true); }, { once: true });
      reg.update().then(() => {
        // 没有新的 sw.js 时不会有 controllerchange，直接刷新即可
        if (!reg.installing && !reg.waiting) { clearTimeout(timer); resolve(true); }
      }).catch(() => { clearTimeout(timer); resolve(false); });
    });
  }
  async function applyUpdate() {
    if (!remoteVersion || remoteVersion === APP_VERSION) return;
    if (!confirm('更新到 ' + remoteVersion + '？\n程序文件会重新下载；密钥、设置和本机记录都会保留。页面将刷新。')) return;
    const msg = $('stUpdateMsg');
    $('stApplyUpdate').disabled = true;
    $('stCheckUpdate').disabled = true;
    msg.textContent = '正在下载新版本…';
    try {
      if ('serviceWorker' in navigator) {
        const reg = await navigator.serviceWorker.getRegistration();
        if (reg) await waitForNewWorker(reg);
      }
      writeSettings(Object.assign(readSettings(), { updatingTo: remoteVersion }));
      msg.textContent = '正在刷新…';
      setTimeout(() => location.reload(), 300);
    } catch (e) {
      msg.textContent = '更新失败：' + e.message;
      $('stCheckUpdate').disabled = false;
      $('stApplyUpdate').disabled = false;
    }
  }
  // 刷新之后显示一次更新结果
  function showUpdateResultOnce() {
    const s = readSettings();
    if (!s.updatingTo) return;
    const target = s.updatingTo;
    delete s.updatingTo;
    writeSettings(s);
    $('stUpdateMsg').textContent = target === APP_VERSION
      ? '已更新到 ' + APP_VERSION + '。'
      : '网站版本是 ' + target + '，本机仍为 ' + APP_VERSION + '。网站可能还在发布中，稍后再检查。';
  }

  function bindSettings() {
    // 保存/清除密钥的按钮在本页：操作后刷新本页的密钥状态
    for (const id of ['whSaveKey', 'whForgetKey']) {
      const el = $(id);
      if (el) el.addEventListener('click', () => setTimeout(renderSettings, 0));
    }
    $('stDataRows').addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-clear]');
      if (b) clearItem(b.dataset.clear);
    });
    $('stCheckUpdate').addEventListener('click', checkForUpdate);
    $('stApplyUpdate').addEventListener('click', applyUpdate);
    $('stCleanCache').addEventListener('click', cleanCache);
    $('stCleanAll').addEventListener('click', cleanAll);
  }

  /* ---------- 事件 ---------- */
  function bindEvents() {
    els.feedToggle.addEventListener('click', toggleFeed);
    if (TECH) TECH.bind();
    bindSettings();
  }

  init();
})();
