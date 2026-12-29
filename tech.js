/* 技术分析模块（只负责渲染）：指标与关键价位由后端计算，这里只接收快照并显示。 */
(function () {
  'use strict';

  const TFS = ['5m', '15m', '30m', '1h', '4h'];
  const TF_MIN = { '5m': 5, '15m': 15, '30m': 30, '1h': 60, '4h': 240 };

  function fmtFixed(v, digits = 2) {
    if (v == null || !Number.isFinite(v)) return '—';
    return v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  }
  function fmtPct(v, digits = 2, withPlus = true) {
    if (v == null || !Number.isFinite(v)) return '—';
    return `${withPlus && v > 0 ? '+' : ''}${v.toFixed(digits)}%`;
  }
  function fmtUtcHms(ms) { return new Date(ms).toISOString().slice(11, 19) + ' UTC'; }
  function fmtUtcMdHm(ms) { return new Date(ms).toISOString().slice(5, 16).replace('T', ' ') + ' UTC'; }

  window.TechModule = function (ctx) {
    const state = ctx.state;
    const $ = ctx.$;
    const serverNow = ctx.serverNow;

    state.tech = { tf: '15m', snap: null, loaded: false, updatedAt: 0 };
    const q = (id) => $(id);

    function fmtAgo(ms) {
      const s = Math.max(0, Math.round((serverNow() - ms) / 1000));
      return s < 5 ? '刚刚' : s < 60 ? `${s} 秒前` : s < 3600 ? `${Math.floor(s / 60)} 分钟前` : `${Math.floor(s / 3600)} 小时前`;
    }

    function renderSnapshot(snap) {
      const tf = state.tech.tf;
      const g = snap.states ? snap.states[tf] : null;
      const price = snap.price;
      const kicker = q('indKicker');
      if (kicker) kicker.textContent = `SNAPSHOT · ${tf.toUpperCase()}`;
      const m = snap.meta ? snap.meta[tf] : null;
      let badge = '等待数据', badgeCls = '';
      if (m && m.count) {
        const barMs = TF_MIN[tf] * 60000;
        badge = m.count < 60 ? 'OFFLINE' : (snap.now - m.lastCloseTime <= barMs * 2.2 ? 'LIVE' : 'STALE');
        badgeCls = badge === 'LIVE' ? ' is-live' : badge === 'STALE' ? ' is-stale' : '';
      }
      const bd = q('indBadge');
      if (bd) { bd.textContent = badge; bd.className = `chip-soft tech-badge${badgeCls}`; }
      const b = (id, text, cls) => { const el = q(id); if (el) { el.textContent = text; el.className = 'mono' + (cls ? ' ' + cls : ''); } };
      const n = (id, text) => { const el = q(id); if (el) el.textContent = text || ''; };
      if (!g) {
        b('indEma9', '—'); b('indEma21', '—'); b('indEma50', '—'); b('indEma200', '—');
        b('indAdx', '—'); n('indAdxNote', ''); b('indEmaPos', '—');
        b('indRsi', '—'); n('indRsiNote', ''); b('indMacdLine', '—'); b('indMacdSignal', '—'); b('indMacdHist', '—'); n('indMacdNote', '');
        b('indAtr', '—'); n('indAtrNote', ''); b('indBbU', '—'); b('indBbM', '—'); b('indBbL', '—'); b('indBbPct', '—');
        b('indVwap', '—'); n('indVwapNote', ''); b('indSwingH', '—'); b('indSwingL', '—'); b('indRange', '—');
        n('indNote', 'K 线未就绪：等待该周期的 K 线数据。');
        return;
      }
      b('indEma9', fmtFixed(g.ema9, 2)); b('indEma21', fmtFixed(g.ema21, 2)); b('indEma50', fmtFixed(g.ema50, 2)); b('indEma200', fmtFixed(g.ema200, 2));
      b('indAdx', g.adx == null ? '—' : g.adx.toFixed(2));
      n('indAdxNote', g.pdi != null && g.mdi != null ? `+DI ${g.pdi.toFixed(1)} / −DI ${g.mdi.toFixed(1)}` : '');
      if (g.ema21 != null) b('indEmaPos', g.close >= g.ema21 ? '价格 ≥ EMA21' : '价格 < EMA21', g.close >= g.ema21 ? 'pos' : 'neg'); else b('indEmaPos', '—');
      if (g.rsi != null) b('indRsi', g.rsi.toFixed(2), g.rsi >= 70 ? 'pos' : g.rsi <= 30 ? 'neg' : ''); else b('indRsi', '—');
      n('indRsiNote', g.prevRsi != null ? `前值 ${g.prevRsi.toFixed(2)}` : '');
      b('indMacdLine', g.macdLine == null ? '—' : g.macdLine.toFixed(4));
      b('indMacdSignal', g.macdSignal == null ? '—' : g.macdSignal.toFixed(4));
      if (g.macdHist != null) b('indMacdHist', `${g.macdHist >= 0 ? '+' : ''}${g.macdHist.toFixed(4)}`, g.macdHist >= 0 ? 'pos' : 'neg'); else b('indMacdHist', '—');
      n('indMacdNote', g.prevMacdHist != null ? `前值 ${g.prevMacdHist >= 0 ? '+' : ''}${g.prevMacdHist.toFixed(4)}` : '');
      b('indAtr', fmtFixed(g.atr, 4));
      n('indAtrNote', g.atr != null && g.close > 0 ? `占收盘价 ${fmtPct((g.atr / g.close) * 100, 2, false)}` : '');
      b('indBbU', fmtFixed(g.bbUpper, 2)); b('indBbM', fmtFixed(g.bbMid, 2)); b('indBbL', fmtFixed(g.bbLower, 2));
      b('indBbPct', g.bbWidthPct == null ? '—' : `${g.bbWidthPct.toFixed(1)}%`);
      b('indVwap', fmtFixed(g.vwap, 2));
      n('indVwapNote', price != null && g.vwap != null && g.vwap > 0 ? `现价相对 VWAP ${fmtPct((price / g.vwap - 1) * 100, 2, true)}` : '');
      b('indSwingH', fmtFixed(g.swingHigh, 2)); b('indSwingL', fmtFixed(g.swingLow, 2));
      b('indRange', g.rangeHigh != null && g.rangeLow != null ? `${fmtFixed(g.rangeHigh, 2)} / ${fmtFixed(g.rangeLow, 2)}` : '—');
      n('indNote', `指标随所选周期 K 线更新；交易信号只使用已收盘 K 线的指标，避免盘中重绘。分类判断：${g.summary || '—'}。`);
    }

    function renderLevels(snap) {
      const setRef = (id, v) => { const el = q(id); if (el) el.textContent = fmtFixed(v, 2); };
      setRef('refDayHigh', snap.dayHigh); setRef('refDayLow', snap.dayLow);
      setRef('refPrevDayHigh', snap.prevDayHigh); setRef('refPrevDayLow', snap.prevDayLow); setRef('refLast', snap.price);
      const body = q('techLevelsBody');
      if (body) {
        const rows = snap.keyLevels || [];
        if (!rows.length) body.innerHTML = '<tr><td class="empty-cell" colspan="5">暂无关键价位（需要 1h K 线数据）。</td></tr>';
        else body.innerHTML = rows.map((k) => {
          const isSup = k.kind === 'SUPPORT';
          const cls = k.distancePct > 0 ? 'pos' : k.distancePct < 0 ? 'neg' : '';
          return `<tr><td><span class="mini-tag ${isSup ? 'is-support' : 'is-resistance'}">${isSup ? '支撑' : '阻力'}</span></td><td class="mono"><b>${fmtFixed(k.price, 2)}</b></td><td class="${cls}">${fmtPct(k.distancePct, 2, true)}</td><td>${k.source}</td><td>${k.strength}</td></tr>`;
        }).join('');
      }
      const foot = q('techLevelsFoot');
      if (foot) foot.textContent = `关键价位用于选择限价入场区、止损位置与判断目标空间是否被压制；它们是滚动更新的参考区，不是保证生效的“神奇价位”。周期数据更新：${fmtUtcMdHm(snap.updatedAt)}（快照时间 ${fmtUtcHms(snap.now)}）。`;
    }

    function renderFooter() {
      const tf = state.tech.tf;
      const m = state.tech.snap && state.tech.snap.meta ? state.tech.snap.meta[tf] : null;
      const n = m ? m.count : 0;
      const src = q('techFootSource');
      if (src) src.textContent = state.tech.loaded
        ? `数据源：本站后端（Binance 永续 K 线，每 1 分钟刷新）· 更新 ${fmtAgo(state.tech.updatedAt)} · ${tf} K 线数 ${n}`
        : '数据源：等待 K 线数据';
    }

    function renderAll() {
      const snap = state.tech.snap;
      if (!snap) { renderSnapshot({ states: {}, price: null, now: 0, meta: {} }); renderFooter(); return; }
      renderSnapshot(snap);
      renderLevels(snap);
      renderFooter();
    }

    // 后端推送快照时调用
    function setData(snap) {
      state.tech.snap = snap;
      state.tech.loaded = true;
      state.tech.updatedAt = snap.updatedAt || snap.now;
      if (state.tab === 'technical') renderAll();
    }

    function reset() {
      state.tech.snap = null;
      state.tech.loaded = false;
      state.tech.updatedAt = 0;
      renderAll();
    }

    function onShow() { renderAll(); }

    function bind() {
      const tfWrap = q('techTf');
      if (tfWrap) tfWrap.addEventListener('click', (ev) => {
        const btn = ev.target.closest('[data-tech-tf]');
        if (!btn) return;
        const tf = btn.dataset.techTf;
        if (!TFS.includes(tf) || tf === state.tech.tf) return;
        state.tech.tf = tf;
        tfWrap.querySelectorAll('[data-tech-tf]').forEach((b) => {
          const on = b.dataset.techTf === tf;
          b.classList.toggle('is-active', on);
          b.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        renderAll();
      });
    }

    return { setData, reset, bind, onShow, onTick: renderFooter, renderAll };
  };
})();
