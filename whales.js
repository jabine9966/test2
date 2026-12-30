/* 巨鲸与聪明钱（TraderSpy API）——自包含模块，密钥、偏好与快照只保存在本机浏览器 */
(() => {
  'use strict';

  const API_BASE = 'https://api.traderspy.app/v1';
  const STORE = {
    key: 'solradar.whales.key',
    prefs: 'solradar.whales.prefs',
    quota: 'solradar.whales.quota',
    snap: 'solradar.whales.snapshot',
  };
  const CALLS_PER_REFRESH = 3; // 汇总 + 精英榜 + SOL 持仓
  const AUTO_RESERVE_RATIO = 0.2; // 自动刷新至少保留 20% 的每日额度
  const AUTOS = [0, 15, 30, 60, 120];
  const DEFAULT_LIMIT = 300; // 免费版每天 300 次，实际以接口返回的 X-RateLimit-Limit 为准
  const RATE_FAST_MS = 30 * 1000; // 同一轮刷新内遇到每分钟频率限制时的等待
  const MAX_POS_ROWS = 25;
  const SOURCE_LABEL = { binance: 'Binance', hyperliquid: 'Hyperliquid', bybit: 'Bybit', okx: 'OKX', all: '全部' };

  const $ = (id) => document.getElementById(id);
  const panel = $('panel-whales');
  if (!panel || !$('whRefresh')) return;

  const E = {
    setup: $('whSetup'), keyInput: $('whKeyInput'), saveKey: $('whSaveKey'),
    badge: $('whConnBadge'), autoSel: $('whAutoSel'),
    remaining: $('whRemaining'), limit: $('whLimit'), updated: $('whUpdated'), refresh: $('whRefresh'), forget: $('whForgetKey'), msg: $('whMsg'),
    totalPos: $('whTotalPos'), openPos: $('whOpenPos'), closed: $('whClosed'), pnl: $('whPnl'), avgRoi: $('whAvgRoi'), winRate: $('whWinRate'),
    exchanges: $('whExchanges'), eliteBody: $('whEliteBody'), eliteChip: $('whEliteChip'),
    posBody: $('whPosBody'), posChip: $('whPosChip'),
  };

  /* ---------- 本机存储 ---------- */
  function readStore(k, fallback) {
    try { const raw = localStorage.getItem(k); return raw ? JSON.parse(raw) : fallback; } catch (e) { return fallback; }
  }
  function writeStore(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* 无痕模式等 */ } }
  function removeStore(k) { try { localStorage.removeItem(k); } catch (e) { /* ignore */ } }

  function nextUtcMidnight() {
    const now = new Date();
    return Math.floor(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1) / 1000);
  }
  const keyTail = (k) => String(k || '').slice(-6);

  const prefs = readStore(STORE.prefs, {}) || {};
  const savedSnap = readStore(STORE.snap, null);
  const state = {
    key: String(readStore(STORE.key, '') || ''),
    autoMin: AUTOS.includes(Number(prefs.autoMin)) ? Number(prefs.autoMin) : 30,
    quota: { limit: DEFAULT_LIMIT, remaining: DEFAULT_LIMIT, reset: nextUtcMidnight(), tail: '', known: false },
    snap: savedSnap && typeof savedSnap === 'object' && typeof savedSnap.ts === 'number' ? savedSnap : null,
    busy: false,
    authFail: false,
    budgetWarned: false,
  };

  (function loadQuota() {
    const q = readStore(STORE.quota, null);
    if (!q || typeof q !== 'object') return;
    if (q.tail !== keyTail(state.key)) return; // 换了密钥就重新读
    state.quota = {
      limit: Number(q.limit) > 0 ? Number(q.limit) : DEFAULT_LIMIT,
      remaining: Number.isFinite(Number(q.remaining)) ? Math.max(0, Number(q.remaining)) : DEFAULT_LIMIT,
      reset: Number(q.reset) > 0 ? Number(q.reset) : nextUtcMidnight(),
      tail: q.tail,
      known: !!q.known,
    };
    resetDaily();
  })();

  function savePrefs() { writeStore(STORE.prefs, { autoMin: state.autoMin }); }
  function saveQuota() { writeStore(STORE.quota, state.quota); }
  function resetDaily() {
    if (Date.now() / 1000 >= state.quota.reset) {
      state.quota.remaining = state.quota.limit;
      state.quota.reset = nextUtcMidnight();
      state.budgetWarned = false;
      saveQuota();
    }
  }
  // 自动刷新可用的余量：每天额度里留 20% 不给自动刷新
  const autoFloor = () => Math.ceil(state.quota.limit * AUTO_RESERVE_RATIO);

  /* ---------- 格式化 ---------- */
  const pad2 = (n) => String(n).padStart(2, '0');
  const has = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
  function pick() {
    for (let i = 0; i < arguments.length; i++) {
      const v = arguments[i];
      if (v !== null && v !== undefined && v !== '') return v;
    }
    return null;
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function fmtInt(v) { return has(v) ? Math.round(Number(v)).toLocaleString('en-US') : '—'; }
  function fmtCompact(v, signed) {
    if (!has(v)) return '—';
    const n = Number(v), a = Math.abs(n);
    const sign = n < 0 ? '-' : (signed && n > 0 ? '+' : '');
    if (a >= 1e8) return `${sign}$${(a / 1e8).toFixed(2)}亿`;
    if (a >= 1e4) return `${sign}$${(a / 1e4).toFixed(2)}万`;
    return `${sign}$${a.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
  function fmtPrice(v) {
    if (!has(v)) return '—';
    const n = Number(v), a = Math.abs(n);
    const max = a >= 100 ? 2 : a >= 1 ? 4 : 6;
    return n.toLocaleString('en-US', { minimumFractionDigits: Math.min(2, max), maximumFractionDigits: max });
  }
  function fmtPct(v, signed) {
    if (!has(v)) return '—';
    const n = Number(v);
    return `${signed && n > 0 ? '+' : ''}${n.toFixed(2)}%`;
  }
  function fmtTime(ms) {
    if (!ms) return '—';
    const d = new Date(ms + 8 * 3600 * 1000);
    return `${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
  }
  function fmtClock(ms) {
    if (!ms) return '—';
    const d = new Date(ms + 8 * 3600 * 1000);
    return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
  }
  function toMs(v) {
    if (v === null || v === undefined || v === '') return 0;
    if (typeof v === 'number') return v < 1e12 ? v * 1000 : v;
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : 0;
  }
  function sourceLabel(s) {
    const k = String(s || '').toLowerCase();
    return SOURCE_LABEL[k] || (s ? String(s) : '—');
  }
  function posClass(v) { return has(v) ? (Number(v) > 0 ? 'pos' : Number(v) < 0 ? 'neg' : '') : ''; }
  function shorten(s, n) {
    const t = String(s || '');
    const max = n || 16;
    if (t.length <= max) return t;
    return `${t.slice(0, Math.max(4, max - 8))}…${t.slice(-4)}`;
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /* ---------- TraderSpy API 客户端 ---------- */
  class ApiError extends Error {
    constructor(message, kind) { super(message); this.kind = kind || 'error'; }
  }

  function readQuota(headers) {
    const num = (name) => {
      const raw = headers.get(name);
      if (raw === null || raw === '') return null;
      const n = Number(raw);
      return Number.isFinite(n) ? n : null;
    };
    const lim = num('x-ratelimit-limit');
    const rem = num('x-ratelimit-remaining');
    const rst = num('x-ratelimit-reset');
    if (lim !== null && lim > 0) state.quota.limit = lim;
    if (rem !== null && rem >= 0) state.quota.remaining = rem;
    if (rst !== null && rst > 0) state.quota.reset = rst;
    if (lim !== null || rem !== null) state.quota.known = true;
    state.quota.tail = keyTail(state.key);
    saveQuota();
  }

  async function apiGet(path) {
    resetDaily();
    if (state.quota.remaining <= 0) throw new ApiError('TraderSpy 今日额度已用完。', 'quota');
    state.quota.remaining = Math.max(0, state.quota.remaining - 1); // 先扣再请求，失败也不会超额
    let res;
    try {
      res = await fetch(`${API_BASE}${path}`, {
        headers: { authorization: `Bearer ${state.key}`, accept: 'application/json' },
        cache: 'no-store',
      });
    } catch (e) {
      saveQuota();
      throw new ApiError('连接不上 TraderSpy，请检查网络后再试。', 'network');
    }
    readQuota(res.headers);
    if (res.ok) {
      try { return await res.json(); } catch (e) { throw new ApiError('TraderSpy 返回了无法识别的内容。', 'upstream'); }
    }
    let detail = '';
    let code = '';
    try {
      const body = await res.json();
      const err = body && (body.error || body);
      if (err) {
        code = String(err.code || err.type || err.error || '');
        detail = String(err.message || err.error_description || err.error || '');
      }
    } catch (e) { /* ignore */ }
    if (res.status === 401 || res.status === 403) throw new ApiError('TraderSpy 密钥无效或已失效。', 'auth');
    if (res.status === 429) {
      const retry = Number(res.headers.get('retry-after'));
      if (/daily/i.test(code) || (Number.isFinite(retry) && retry > 90)) {
        state.quota.remaining = 0;
        saveQuota();
        throw new ApiError('TraderSpy 今日额度已用完。', 'quota');
      }
      const wait = Number.isFinite(retry) && retry > 0 ? retry : 20;
      const err2 = new ApiError(`TraderSpy 限制了请求频率（每分钟最多 10 次），等 ${wait} 秒后重试。`, 'rate');
      err2.retryAfter = wait;
      throw err2;
    }
    throw new ApiError(`TraderSpy 返回错误（${res.status}）${detail ? `：${detail}` : ''}`, 'upstream');
  }

  /* ---------- 取数 ---------- */
  const JOBS = [
    ['market', '/smart-money/stats?source=all&period=24h', 0],
    ['elite', '/smart-money/traders/elite', 0],
    ['positions', '/smart-money/positions?symbol=SOL&status=open&source=all&limit=50', 0],
  ];

  function setMsg(text, kind) {
    E.msg.textContent = text || '';
    E.msg.dataset.kind = kind || '';
    const mirror = $('stKeyMsg');   // 密钥已搬到设置页，提示同步显示在那里
    if (mirror) mirror.textContent = text || '';
  }

  async function refresh(manual) {
    if (state.busy) return;
    resetDaily();
    if (!state.key) {
      setMsg('请先到「设置」页填入 TraderSpy 密钥。', 'warn');
      E.setup.hidden = false;
      if (manual) E.keyInput.focus();
      return;
    }
    if (state.quota.remaining < CALLS_PER_REFRESH) {
      setMsg(`今日额度已用完（剩余 ${state.quota.remaining} / ${state.quota.limit} 次），UTC 0 点后恢复。`, 'warn');
      renderControls();
      return;
    }

    state.busy = true;
    state.authFail = false;
    renderControls();
    setMsg('正在读取 TraderSpy 数据…', 'info');

    const got = {};
    const errs = [];
    try {
      for (const [slot, path] of JOBS) {
        let attempt = 0;
        for (;;) {
          try {
            got[slot] = await apiGet(path);
            break;
          } catch (e) {
            if (e && e.kind === 'rate' && attempt < 2) {
              attempt += 1;
              setMsg(`请求太快，等 ${e.retryAfter || 20} 秒后继续…`, 'info');
              await sleep((e.retryAfter || 20) * 1000 + 500);
              continue;
            }
            throw e;
          }
        }
        await sleep(150); // 免费版每分钟最多 10 次，3 次请求之间稍作间隔
      }
    } catch (e) {
      errs.push(e && e.message ? e.message : String(e));
      if (e && e.kind === 'auth') state.authFail = true;
    }

    state.busy = false;
    const prev = state.snap || {};
    const fresh = Object.keys(got).length > 0;
    if (state.authFail) {
      setMsg('TraderSpy 密钥无效或已失效。请到 traderspy.app/api 重新生成，然后在「设置」页替换密钥。', 'error');
      E.setup.hidden = false;
    } else if (fresh) {
      state.snap = {
        ts: Date.now(),
        market: got.market || prev.market || null,
        elite: got.elite || prev.elite || null,
        positions: got.positions || prev.positions || null,
        partial: errs.length > 0,
      };
      writeStore(STORE.snap, state.snap);
      state.budgetWarned = false;
    }
    if (fresh && errs.length) {
      setMsg(`已更新，但有部分数据没取到：${errs[0]}（今日剩余 ${state.quota.remaining} 次）`, 'warn');
    } else if (fresh) {
      setMsg(`已更新：聪明钱总览、精英榜、SOL 巨鲸持仓。本次用 ${CALLS_PER_REFRESH} 次，今日剩余 ${state.quota.remaining}/${state.quota.limit} 次。`, 'ok');
    } else if (errs.length) {
      setMsg(errs[0], 'error');
    }
    renderAll();
  }

  /* ---------- 渲染 ---------- */
  function renderBadge() {
    let text = '未设置密钥', st = 'idle';
    if (state.busy) { text = '读取中…'; st = 'busy'; }
    else if (state.key && state.authFail) { text = '密钥无效'; st = 'error'; }
    else if (state.key && state.snap && state.snap.ts) { text = state.snap.partial ? '已连接 · 部分数据' : '已连接'; st = 'live'; }
    else if (state.key) { text = '已保存密钥'; st = 'idle'; }
    E.badge.textContent = text;
    E.badge.dataset.state = st;
  }

  function renderControls() {
    E.setup.hidden = !!state.key;
    E.forget.disabled = !state.key || state.busy;
    E.refresh.disabled = state.busy;
    E.refresh.textContent = state.busy ? '读取中…' : '立即刷新';
    E.remaining.textContent = String(state.quota.remaining);
    E.limit.textContent = String(state.quota.limit);
    E.autoSel.value = String(state.autoMin);
    E.updated.textContent = state.snap && state.snap.ts ? fmtClock(state.snap.ts) : '—';
    renderBadge();
  }

  function renderOverview() {
    const m = state.snap && state.snap.market;
    const setVal = (el, text, cls) => { el.textContent = text; el.className = cls || ''; };
    if (!m || typeof m !== 'object') {
      setVal(E.totalPos, '—'); setVal(E.openPos, '—'); setVal(E.closed, '—');
      setVal(E.pnl, '—'); setVal(E.avgRoi, '—'); setVal(E.winRate, '—');
      E.exchanges.innerHTML = '<span class="wh-hint">尚无数据。在「设置」页填入密钥后点击「立即刷新」。</span>';
      return;
    }
    setVal(E.totalPos, fmtInt(m.totalPositions));
    setVal(E.openPos, fmtInt(m.openPositions));
    setVal(E.closed, fmtInt(m.closedInPeriod));
    setVal(E.pnl, fmtCompact(m.realizedPnl, true), has(m.realizedPnl) ? posClass(m.realizedPnl) : '');
    setVal(E.avgRoi, fmtPct(m.avgRoi, true), has(m.avgRoi) ? posClass(m.avgRoi) : '');
    setVal(E.winRate, fmtPct(m.winRate, false));
    const by = m.byExchange && typeof m.byExchange === 'object' ? m.byExchange : null;
    if (!by || !Object.keys(by).length) {
      E.exchanges.innerHTML = '<span class="wh-hint">没有分交易所数据。</span>';
      return;
    }
    E.exchanges.innerHTML = Object.keys(by).map((k) => {
      const v = by[k] || {};
      return `<span class="wh-ex"><b>${esc(sourceLabel(k))}</b> 当前 ${esc(fmtInt(v.openPositions))} · 共 ${esc(fmtInt(v.totalPositions))}</span>`;
    }).join('');
  }

  function normalizeLeader(l, i) {
    const m = (l && (l.metrics || {})) || {};
    return {
      rank: pick(l && l.rank, i + 1),
      name: String(pick(l && l.traderName, l && l.topTraderId, `交易员 ${i + 1}`)),
      source: pick(l && l.source, ''),
      score: pick(l && l.score),
      roi: pick(m.effectiveRoi, m.currentRoi, m.avgClosedRoi, m.exchangeRoi30d),
      pnl: pick(m.realizedPnl, m.leaderboardPnl, m.realizedPnl30d),
      winRate: pick(m.effectiveWinRate, m.closedWinRate, m.winRate30d),
      url: String(pick(l && l.url, '')),
      rationale: Array.isArray(l && l.rationale) ? l.rationale.join('；') : '',
      openCount: m.openPositionCount,
    };
  }

  function linkOut(url, text) {
    if (!url) return esc(text);
    return `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(text)}</a>`;
  }

  function renderElite() {
    const e = state.snap && state.snap.elite;
    const leaders = e && Array.isArray(e.leaders) ? e.leaders : [];
    if (!leaders.length) {
      E.eliteChip.textContent = '等待数据';
      E.eliteBody.innerHTML = '<tr><td class="empty-cell" colspan="7">尚无数据。在「设置」页填入密钥后点击「立即刷新」。</td></tr>';
      return;
    }
    const rows = leaders.slice(0, 10).map(normalizeLeader);
    E.eliteChip.textContent = `前 ${rows.length} 位`;
    E.eliteBody.innerHTML = rows.map((r) => `<tr${r.rationale ? ` title="${esc(r.rationale)}"` : ''}>
        <td class="mono">${esc(String(r.rank))}</td>
        <td class="wh-trader-cell">${linkOut(r.url, shorten(r.name, 18))}</td>
        <td>${esc(sourceLabel(r.source))}</td>
        <td class="mono">${esc(has(r.score) ? Number(r.score).toFixed(1) : '—')}</td>
        <td class="${posClass(r.roi)}">${esc(fmtPct(r.roi, true))}</td>
        <td class="${posClass(r.pnl)}">${esc(fmtCompact(r.pnl, true))}</td>
        <td>${esc(fmtPct(r.winRate, false))}</td>
      </tr>`).join('');
  }

  function notionalOf(p) {
    if (has(p.notional)) return Math.abs(Number(p.notional));
    const px = has(p.markPrice) ? Number(p.markPrice) : (has(p.entryPrice) ? Number(p.entryPrice) : 0);
    return has(p.size) ? Math.abs(Number(p.size) * px) : null;
  }
  // 持仓接口对未平仓行不给 roi，用 未实现盈亏 ÷ 保证金 估算
  function estRoi(p) {
    if (has(p.roi)) return Number(p.roi);
    const size = Number(p.size), entry = Number(p.entryPrice), lev = Number(p.leverage), upnl = Number(p.unrealizedPnl);
    if (!(size > 0) || !(entry > 0) || !(lev > 0) || !Number.isFinite(upnl)) return null;
    return (upnl / ((size * entry) / lev)) * 100;
  }

  function normalizePosition(p) {
    const side = String(pick(p.side, '')).toUpperCase();
    return {
      trader: String(pick(p.traderName, p.topTraderId, '—')),
      url: String(pick(p.traderUrl, '')),
      source: pick(p.source, ''),
      side,
      notional: notionalOf(p),
      entry: p.entryPrice,
      mark: p.markPrice,
      lev: p.leverage,
      upnl: p.unrealizedPnl,
      roi: estRoi(p),
      open: toMs(p.openTime),
    };
  }

  function renderPositions() {
    const pos = state.snap && state.snap.positions;
    const raw = pos && Array.isArray(pos.data) ? pos.data : [];
    if (!raw.length) {
      E.posChip.textContent = '等待数据';
      E.posBody.innerHTML = '<tr><td class="empty-cell" colspan="10">尚无数据。在「设置」页填入密钥后点击「立即刷新」。</td></tr>';
      return;
    }
    const rows = raw.filter((p) => { const symbol = String(p.symbol || p.coin || p.market || 'SOL').toUpperCase(); return symbol === 'SOL' || symbol === 'SOLUSDT'; }).map(normalizePosition).filter((r) => (r.side === 'LONG' || r.side === 'SHORT') && has(r.notional) && r.notional > 500000);
    rows.sort((a, b) => (b.notional || 0) - (a.notional || 0));
    let longNotional = 0, shortNotional = 0;
    for (const r of rows) {
      if (!has(r.notional)) continue;
      if (r.side === 'SHORT') shortNotional += r.notional; else longNotional += r.notional;
    }
    const total = pos && pos.pagination && has(pos.pagination.total) ? Number(pos.pagination.total) : rows.length;
    E.posChip.textContent = `显示 ${rows.length} 条（共 ${total} 条）· 多头 ${fmtCompact(longNotional)} · 空头 ${fmtCompact(shortNotional)}`;
    const shown = rows.slice(0, MAX_POS_ROWS);
    E.posBody.innerHTML = shown.map((r) => {
      const sideCls = r.side === 'LONG' ? 'is-long' : (r.side === 'SHORT' ? 'is-short' : '');
      const sideText = r.side === 'LONG' ? '做多' : (r.side === 'SHORT' ? '做空' : '—');
      return `<tr>
        <td class="wh-trader-cell">${linkOut(r.url, shorten(r.trader, 16))}</td>
        <td>${esc(sourceLabel(r.source))}</td>
        <td><span class="wh-side ${sideCls}">${sideText}</span></td>
        <td class="mono">${esc(fmtCompact(r.notional))}</td>
        <td class="mono">${esc(fmtPrice(r.entry))}</td>
        <td class="mono">${esc(fmtPrice(r.mark))}</td>
        <td class="mono">${has(r.lev) ? `${Number(r.lev).toFixed(Number(r.lev) % 1 === 0 ? 0 : 1)}x` : '—'}</td>
        <td class="${posClass(r.upnl)}">${esc(fmtCompact(r.upnl, true))}</td>
        <td class="${posClass(r.roi)}">${esc(fmtPct(r.roi, true))}</td>
        <td class="mono">${esc(fmtTime(r.open))}</td>
      </tr>`;
    }).join('');
  }

  function renderAll() {
    renderControls();
    renderOverview();
    renderElite();
    renderPositions();
    // 通知交易信号引擎：巨鲸快照可能变了
    try { window.dispatchEvent(new CustomEvent('radar:whales')); } catch (e) { /* 忽略 */ }
  }

  /* ---------- 交互 ---------- */
  function acceptKey(raw) {
    const text = String(raw || '').trim();
    if (!text) return { error: '请先粘贴 TraderSpy API 密钥（以 tspy_ 开头）。' };
    if (/\bmcp_[A-Za-z0-9_\-]+/.test(text)) return { error: '这是 MCP 密钥。这个选项卡读取的是 TraderSpy 接口密钥（tspy_ 开头），请到 traderspy.app/api 复制。' };
    const m = /(tspy_[A-Za-z0-9_\-]+)/.exec(text);
    const key = m ? m[1] : text;
    if (!/^tspy_/.test(key)) return { error: '密钥格式不对：应以 tspy_ 开头。可以在 traderspy.app/api 里复制。' };
    return { key };
  }

  E.saveKey.addEventListener('click', () => {
    const r = acceptKey(E.keyInput.value);
    if (r.error) { setMsg(r.error, 'warn'); E.keyInput.focus(); return; }
    if (r.key !== state.key) {
      state.quota = { limit: DEFAULT_LIMIT, remaining: DEFAULT_LIMIT, reset: nextUtcMidnight(), tail: '', known: false };
      removeStore(STORE.quota);
    }
    state.key = r.key;
    state.authFail = false;
    writeStore(STORE.key, r.key);
    E.keyInput.value = '';
    setMsg('密钥已保存到本机浏览器。正在读取数据…', 'info');
    renderControls();
    refresh(false);
  });
  E.keyInput.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') E.saveKey.click(); });

  E.forget.addEventListener('click', () => {
    state.key = '';
    state.authFail = false;
    removeStore(STORE.key);
    removeStore(STORE.quota);
    state.quota = { limit: DEFAULT_LIMIT, remaining: DEFAULT_LIMIT, reset: nextUtcMidnight(), tail: '', known: false };
    setMsg('已清除本机保存的密钥。', 'info');
    renderControls();
  });

  E.refresh.addEventListener('click', () => refresh(true));

  E.autoSel.addEventListener('change', () => {
    const v = Number(E.autoSel.value);
    state.autoMin = AUTOS.includes(v) ? v : 60;
    state.budgetWarned = false;
    savePrefs();
    if (state.autoMin && state.key) tick();
  });

  /* ---------- 自动刷新 ---------- */
  function tick() {
    resetDaily();
    renderControls();
    if (state.busy || !state.key || !state.autoMin) return;
    if (panel.hidden || document.hidden) return;
    const last = state.snap && state.snap.ts ? state.snap.ts : 0;
    if (Date.now() - last < state.autoMin * 60000) return;
    // 自动刷新后仍要留下 20% 的每日额度给手动刷新
    if (state.quota.remaining - CALLS_PER_REFRESH < autoFloor()) {
      if (!state.budgetWarned) {
        state.budgetWarned = true;
        setMsg(`今日只剩 ${state.quota.remaining}/${state.quota.limit} 次，为保留余量，自动刷新已暂停；仍可手动刷新。`, 'warn');
      }
      return;
    }
    refresh(false);
  }

  window.addEventListener('hashchange', () => {
    if (/^#\/whales/.test(location.hash || '')) setTimeout(tick, 60);
  });

  setInterval(tick, 60000);
  renderAll();
  if (state.snap && state.snap.ts) {
    setMsg('已显示上次保存的数据。额度允许时会按设定的间隔自动刷新。', 'info');
  }
})();
