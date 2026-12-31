/* 独立的 Hyperliquid + Bybit + OKX SOL 永续综合衍生数据引擎。
 * 历史回补 + 实时增量 + IndexedDB 持久化；不读取或修改 Binance 引擎状态。
 * 真实逐笔成交只用于 CVD/主动买卖/大额统计，K线绝不代替逐笔成交。
 */
(() => {
  'use strict';
  const CFG = {
    hl: 'https://api.hyperliquid.xyz/info',
    bybit: 'https://api.bybit.com',
    okx: 'https://www.okx.com/api/v5',
    symbol: 'SOLUSDT',
    okxId: 'SOL-USDT-SWAP',
    bigUsd: 50000,
    tradePollMs: 5000,
    oiPollMs: 60000,
    fundingPollMs: 60000,
    ratioPollMs: 300000,
    windowMs: 2 * 60 * 60 * 1000,
    maxTrades: 60000,
    maxOi: 2400,
    dbName: 'radar-multi-exchange-v1',
    dbVersion: 1,
    okxBackfillPages: 40
  };
  const state = {
    active: false, timers: [], trades: [], seen: new Set(), oi: [],
    latest: { sources: {}, oi: null, funding: null, ratio: null },
    contract: { ctVal: 1, ctValCcy: 'SOL', ready: false },
    startedAt: 0, lastOiBucket: 0, failures: {}, lastRender: 0,
    backfill: { okxTrades: '等待', bybitOi: '等待', okxOi: '等待' },
    db: null, dbFailed: false, tradeBusy: false, oiBusy: false,
    hlWs: null, hlReconnectTimer: 0, hlPingTimer: 0
  };
  const n = v => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
  const qs = id => document.getElementById(id);
  async function json(url, options) {
    const res = await fetch(url, { ...options, cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    if (data && data.code != null && String(data.code) !== '0') throw new Error(data.msg || 'API error ' + data.code);
    if (data && data.retCode != null && data.retCode !== 0) throw new Error(data.retMsg || 'Bybit error');
    return data;
  }
  const hlPost = body => json(CFG.hl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  function markSource(name, ok, err) {
    state.latest.sources[name] = { ok, at: Date.now(), error: ok ? '' : String(err && err.message || err || 'request failed') };
    state.failures[name] = ok ? 0 : (state.failures[name] || 0) + 1;
  }
  function openDb() {
    if (state.db) return Promise.resolve(state.db);
    if (state.dbFailed || !('indexedDB' in window)) return Promise.resolve(null);
    return new Promise(resolve => {
      const req = indexedDB.open(CFG.dbName, CFG.dbVersion);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('trades')) db.createObjectStore('trades', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('oi')) db.createObjectStore('oi', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
      };
      req.onsuccess = () => { state.db = req.result; resolve(state.db); };
      req.onerror = () => { state.dbFailed = true; resolve(null); };
      req.onblocked = () => { state.dbFailed = true; resolve(null); };
    });
  }
  function dbRequest(store, mode, action) {
    return openDb().then(db => new Promise(resolve => {
      if (!db) return resolve(null);
      const tx = db.transaction(store, mode), objectStore = tx.objectStore(store);
      let req;
      try { req = action(objectStore); } catch (e) { return resolve(null); }
      if (req) { req.onsuccess = () => resolve(req.result); req.onerror = () => resolve(null); }
      else { tx.oncomplete = () => resolve(true); tx.onerror = () => resolve(null); }
    }));
  }
  async function dbPutMany(store, rows) {
    if (!rows.length) return;
    const db = await openDb(); if (!db) return;
    await new Promise(resolve => {
      const tx = db.transaction(store, 'readwrite'), os = tx.objectStore(store);
      rows.forEach(x => os.put(x));
      tx.oncomplete = resolve; tx.onerror = resolve; tx.onabort = resolve;
    });
  }
  async function dbMetaGet(key) {
    const row = await dbRequest('meta', 'readonly', os => os.get(key));
    return row ? row.value : null;
  }
  async function dbMetaSet(key, value) {
    const db = await openDb(); if (!db) return;
    await new Promise(resolve => {
      const tx = db.transaction('meta', 'readwrite');
      tx.objectStore('meta').put({ key, value });
      tx.oncomplete = resolve; tx.onerror = resolve; tx.onabort = resolve;
    });
  }
  async function loadStoredRows(store, cutoff) {
    const db = await openDb(); if (!db) return [];
    return new Promise(resolve => {
      const out = [], tx = db.transaction(store, 'readonly'), req = tx.objectStore(store).openCursor();
      req.onsuccess = () => {
        const cur = req.result;
        if (!cur) return resolve(out);
        if (n(cur.value.t) >= cutoff) out.push(cur.value);
        cur.continue();
      };
      req.onerror = () => resolve([]);
    });
  }
  function addTrade(venue, id, ts, px, qty, side, quoteOverride) {
    const time = n(ts), price = n(px), size = n(qty);
    if (!(time > 0 && price > 0 && size > 0)) return null;
    const key = venue + ':' + String(id || (time + ':' + price + ':' + size + ':' + side));
    if (state.seen.has(key)) return null;
    const quote = quoteOverride != null ? n(quoteOverride) : price * size;
    if (!(quote > 0)) return null;
    state.seen.add(key);
    const row = { key, t: time, usd: quote, buy: side === 'buy', venue };
    state.trades.push(row);
    return row;
  }
  function addOi(venue, ts, coins, usd) {
    const t = Math.floor(n(ts) / 300000) * 300000, q = n(coins);
    if (!(t > 0 && q > 0)) return null;
    const key = venue + ':' + t;
    const row = { key, venue, t, coins: q, usd: usd == null ? null : n(usd) };
    const ix = state.oi.findIndex(x => x.key === key);
    if (ix >= 0) state.oi[ix] = row; else state.oi.push(row);
    return row;
  }
  function prune() {
    const cutoff = Date.now() - CFG.windowMs - 5 * 60 * 1000;
    state.trades = state.trades.filter(x => x.t >= cutoff).sort((a,b) => a.t-b.t);
    state.oi = state.oi.filter(x => x.t >= cutoff).sort((a,b) => a.t-b.t);
    if (state.trades.length > CFG.maxTrades) state.trades.splice(0, state.trades.length-CFG.maxTrades);
    if (state.oi.length > CFG.maxOi) state.oi.splice(0, state.oi.length-CFG.maxOi);
    if (state.seen.size > CFG.maxTrades * 2) state.seen = new Set(state.trades.map(x => x.key));
  }
  async function cleanupDb() {
    const db = await openDb(); if (!db) return;
    const cutoff = Date.now() - CFG.windowMs - 5 * 60 * 1000;
    for (const [store, max] of [['trades', CFG.maxTrades], ['oi', CFG.maxOi]]) {
      await new Promise(resolve => {
        const tx = db.transaction(store, 'readwrite'), os = tx.objectStore(store), req = os.openCursor(), rows = [];
        req.onsuccess = () => {
          const cur = req.result;
          if (!cur) {
            rows.sort((a,b) => a.t-b.t);
            const excess = Math.max(0, rows.length-max);
            for (let i=0; i<rows.length; i++) if (rows[i].t < cutoff || i < excess) os.delete(rows[i].key);
            return;
          }
          rows.push({ key: cur.primaryKey, t: n(cur.value.t) });
          cur.continue();
        };
        tx.oncomplete = tx.onerror = tx.onabort = resolve;
      });
    }
  }
  async function loadPersisted() {
    const cutoff = Date.now() - CFG.windowMs - 5 * 60 * 1000;
    const [trades, oi] = await Promise.all([loadStoredRows('trades', cutoff), loadStoredRows('oi', cutoff)]);
    state.trades = trades.sort((a,b) => a.t-b.t);
    state.seen = new Set(state.trades.map(x => x.key));
    state.oi = oi.sort((a,b) => a.t-b.t);
    state.startedAt = state.trades.length ? state.trades[0].t : Date.now();
    state.lastOiBucket = state.oi.reduce((m,x)=>Math.max(m,x.t),0);
    prune();
    await cleanupDb();
  }
  async function loadOkxContract() {
    const d = await json(CFG.okx + '/public/instruments?instType=SWAP&instId=' + CFG.okxId);
    const row = d.data && d.data[0];
    if (!row) throw new Error('OKX contract metadata missing');
    state.contract = { ctVal: n(row.ctVal), ctValCcy: row.ctValCcy || '', ready: true };
    if (!(state.contract.ctVal > 0)) throw new Error('Invalid OKX contract multiplier');
    markSource('okxMeta', true);
  }
  async function pollHyperliquidTrades() {
    const rows = await hlPost({ type: 'recentTrades', coin: 'SOL' });
    if (!Array.isArray(rows)) throw new Error('Invalid Hyperliquid trades');
    const added = [];
    rows.forEach(x => { const r = addTrade('Hyperliquid', x.tid || (x.time + ':' + x.px + ':' + x.sz), x.time, x.px, x.sz, x.side === 'B' ? 'buy' : 'sell'); if (r) added.push(r); });
    await dbPutMany('trades', added);
    markSource('hyperliquidTrades', true);
  }
  async function pollBybitTrades() {
    const d = await json(CFG.bybit + '/v5/market/recent-trade?category=linear&symbol=' + CFG.symbol + '&limit=1000');
    const rows = d.result && d.result.list;
    if (!Array.isArray(rows)) throw new Error('Invalid Bybit trades');
    const added = [];
    rows.forEach(x => { const r = addTrade('Bybit', x.execId, x.time, x.price, x.size, String(x.side).toLowerCase() === 'buy' ? 'buy' : 'sell'); if (r) added.push(r); });
    await dbPutMany('trades', added);
    markSource('bybitTrades', true);
  }
  async function pollOkxTrades() {
    if (!state.contract.ready) await loadOkxContract();
    const d = await json(CFG.okx + '/market/trades?instId=' + CFG.okxId + '&limit=500');
    if (!Array.isArray(d.data)) throw new Error('Invalid OKX trades');
    const added = [];
    d.data.forEach(x => {
      const sz = n(x.sz), px = n(x.px);
      const quote = state.contract.ctValCcy === 'USDT' || state.contract.ctValCcy === 'USD' ? sz * state.contract.ctVal : sz * state.contract.ctVal * px;
      const r = addTrade('OKX', x.tradeId, x.ts, px, sz, String(x.side).toLowerCase(), quote); if (r) added.push(r);
    });
    await dbPutMany('trades', added);
    markSource('okxTrades', true);
  }
  async function backfillOkxTrades() {
    const last = await dbMetaGet('okxTradesBackfillAt');
    if (last && Date.now() - n(last) < 60 * 60 * 1000) { state.backfill.okxTrades = '已回补（1小时内不重复）'; return; }
    if (!state.contract.ready) await loadOkxContract();
    const cutoff = Date.now() - CFG.windowMs;
    let after = '', pages = 0, oldest = Infinity, reached = false, addedTotal = 0;
    state.backfill.okxTrades = '回补中';
    while (pages < CFG.okxBackfillPages) {
      const url = CFG.okx + '/market/history-trades?instId=' + CFG.okxId + '&type=1&limit=100' + (after ? '&after=' + encodeURIComponent(after) : '');
      const d = await json(url), rows = d.data;
      if (!Array.isArray(rows) || !rows.length) { reached = true; break; }
      const added = [];
      for (const x of rows) {
        const t = n(x.ts); oldest = Math.min(oldest, t);
        const sz = n(x.sz), px = n(x.px);
        const quote = state.contract.ctValCcy === 'USDT' || state.contract.ctValCcy === 'USD' ? sz * state.contract.ctVal : sz * state.contract.ctVal * px;
        const r = addTrade('OKX', x.tradeId, t, px, sz, String(x.side).toLowerCase(), quote); if (r) added.push(r);
      }
      addedTotal += added.length;
      await dbPutMany('trades', added);
      pages++;
      const lastRow = rows[rows.length - 1];
      if (n(lastRow.ts) <= cutoff) { reached = true; break; }
      const next = String(lastRow.tradeId || '');
      if (!next || next === after || rows.length < 100) { reached = false; break; }
      after = next;
      await new Promise(resolve => setTimeout(resolve, 120));
    }
    await dbMetaSet('okxTradesBackfillAt', Date.now());
    state.backfill.okxTrades = reached ? '已覆盖最近2小时' : '部分回补（达到分页上限）';
    state.backfill.okxTradesDetail = { pages, oldest, added: addedTotal, complete: reached };
    markSource('okxHistoryTrades', true);
  }
  async function backfillBybitOi() {
    const last = await dbMetaGet('bybitOiBackfillAt');
    if (last && Date.now() - n(last) < 60 * 60 * 1000) { state.backfill.bybitOi = '已回补（1小时内不重复）'; return; }
    const end = Date.now(), start = end - CFG.windowMs;
    const d = await json(CFG.bybit + '/v5/market/open-interest?category=linear&symbol=' + CFG.symbol + '&intervalTime=5min&startTime=' + start + '&endTime=' + end + '&limit=200');
    const rows = d.result && d.result.list;
    if (!Array.isArray(rows)) throw new Error('Bybit historical OI payload invalid');
    const added = [];
    rows.forEach(x => { const r = addOi('Bybit', x.timestamp, x.openInterest, null); if (r) added.push(r); });
    await dbPutMany('oi', added);
    await dbMetaSet('bybitOiBackfillAt', Date.now());
    state.backfill.bybitOi = rows.length ? '已回补 ' + rows.length + ' 点' : '接口无历史记录';
    markSource('bybitHistoryOi', true);
  }
  async function backfillOkxOi() {
    const last = await dbMetaGet('okxOiBackfillAt');
    if (last && Date.now() - n(last) < 60 * 60 * 1000) { state.backfill.okxOi = '已回补（1小时内不重复）'; return; }
    const url = CFG.okx + '/rubik/stat/contracts/open-interest-history?instId=' + CFG.okxId + '&period=5m&limit=100';
    const d = await json(url), rows = d.data;
    if (!Array.isArray(rows)) throw new Error('OKX historical OI payload invalid');
    const added = [];
    rows.forEach(x => {
      const ts = Array.isArray(x) ? x[0] : x.ts;
      const oiCcy = Array.isArray(x) ? x[2] : (x.oiCcy || x.oi);
      const r = addOi('OKX', ts, oiCcy, null); if (r) added.push(r);
    });
    await dbPutMany('oi', added);
    await dbMetaSet('okxOiBackfillAt', Date.now());
    state.backfill.okxOi = rows.length ? '已回补 ' + rows.length + ' 点' : '接口无历史记录';
    markSource('okxHistoryOi', true);
  }
  async function pollTrades() {
    if (state.tradeBusy) return;
    state.tradeBusy = true;
    try {
      const tasks = [pollBybitTrades(), pollOkxTrades()];
      if (!state.hlWs || state.hlWs.readyState !== 1) tasks.push(pollHyperliquidTrades());
      const results = await Promise.allSettled(tasks);
      const names = tasks.length === 3 ? ['bybitTrades', 'okxTrades', 'hyperliquidTrades'] : ['bybitTrades', 'okxTrades'];
      results.forEach((r,i) => { if (r.status === 'rejected') markSource(names[i], false, r.reason); });
      prune(); render();
    } finally { state.tradeBusy = false; }
  }
  async function pollOi() {
    if (state.oiBusy) return;
    state.oiBusy = true;
    try {
      const tasks = await Promise.allSettled([
        hlPost({ type: 'metaAndAssetCtxs' }),
        json(CFG.bybit + '/v5/market/tickers?category=linear&symbol=' + CFG.symbol),
        json(CFG.bybit + '/v5/market/open-interest?category=linear&symbol=' + CFG.symbol + '&intervalTime=5min&limit=2'),
        json(CFG.okx + '/public/open-interest?instType=SWAP&instId=' + CFG.okxId),
        json(CFG.okx + '/public/mark-price?instType=SWAP&instId=' + CFG.okxId)
      ]);
      const get = i => tasks[i].status === 'fulfilled' ? tasks[i].value : null;
      const now = Date.now(), bucket = Math.floor(now / 300000) * 300000, rows = [];
      let total = 0, base = 0, count = 0;
      const hl = get(0);
      if (hl && hl[0] && Array.isArray(hl[0].universe) && Array.isArray(hl[1])) {
        const ix = hl[0].universe.findIndex(x => x.name === 'SOL'), ctx = ix >= 0 ? hl[1][ix] : null;
        if (ctx) { const q=n(ctx.openInterest),p=n(ctx.markPx),u=q*p; total+=u;base+=q;count++;rows.push(addOi('Hyperliquid',bucket,q,u));markSource('hyperliquidOi',true); }
        else markSource('hyperliquidOi',false,'SOL perpetual not found');
      } else markSource('hyperliquidOi',false,tasks[0].reason || 'Invalid payload');
      const bt=get(1),bo=get(2),bPrice=bt?.result?.list?.[0]?n(bt.result.list[0].markPrice||bt.result.list[0].lastPrice):0,bRows=bo?.result?.list;
      if(bRows?.length&&bPrice>0){const q=n(bRows[0].openInterest),u=q*bPrice;total+=u;base+=q;count++;rows.push(addOi('Bybit',bucket,q,u));markSource('bybitOi',true);}
      else markSource('bybitOi',false,tasks[1].reason||tasks[2].reason||'Missing mark/OI');
      const oo=get(3),om=get(4),oRow=oo?.data?.[0],mRow=om?.data?.[0],op=mRow?n(mRow.markPx):0;
      if(oRow&&op>0){const q=n(oRow.oiCcy),u=q*op;total+=u;base+=q;count++;rows.push(addOi('OKX',bucket,q,u));markSource('okxOi',true);}
      else markSource('okxOi',false,tasks[3].reason||tasks[4].reason||'Missing mark/OI');
      const valid=rows.filter(Boolean);await dbPutMany('oi',valid);
      if(count===3)state.latest.oi={usd:total,coins:base,venues:count,updatedAt:now};
      else state.latest.oi={usd:total,coins:base,venues:count,updatedAt:now,partial:true};
      state.oi=state.oi.filter(x=>x.t!==bucket||!valid.some(v=>v.venue===x.venue)).concat(valid);
      prune();render();
    } finally { state.oiBusy=false; }
  }
  async function pollFunding() {
    const results=await Promise.allSettled([
      hlPost({type:'metaAndAssetCtxs'}),
      json(CFG.bybit+'/v5/market/tickers?category=linear&symbol='+CFG.symbol),
      json(CFG.okx+'/public/funding-rate?instId='+CFG.okxId)
    ]);
    const rates=[],h=results[0].status==='fulfilled'?results[0].value:null;
    if(h&&h[0]&&h[1]){const i=h[0].universe.findIndex(x=>x.name==='SOL');if(i>=0&&h[1][i])rates.push({venue:'Hyperliquid',rate:n(h[1][i].funding)});markSource('hyperliquidFunding',i>=0,i>=0?'':'SOL funding unavailable');}
    else markSource('hyperliquidFunding',false,results[0].reason||'Invalid payload');
    const b=results[1].status==='fulfilled'?results[1].value.result?.list?.[0]:null;
    if(b&&b.fundingRate!=null){rates.push({venue:'Bybit',rate:n(b.fundingRate)});markSource('bybitFunding',true);}else markSource('bybitFunding',false,results[1].reason||'Funding unavailable');
    const o=results[2].status==='fulfilled'?results[2].value.data?.[0]:null;
    if(o&&o.fundingRate!=null){rates.push({venue:'OKX',rate:n(o.fundingRate)});markSource('okxFunding',true);}else markSource('okxFunding',false,results[2].reason||'Funding unavailable');
    state.latest.funding={rates,average:null,updatedAt:Date.now()};render();
  }
  async function pollRatio() {
    try{
      const d=await json(CFG.bybit+'/v5/market/account-ratio?category=linear&symbol='+CFG.symbol+'&period=5min&limit=2'),rows=d.result&&d.result.list;
      if(Array.isArray(rows)&&rows.length){const x=rows[0];state.latest.ratio={long:n(x.buyRatio),short:n(x.sellRatio),ratio:n(x.buyRatio)/Math.max(n(x.sellRatio),1e-9),t:n(x.timestamp)};markSource('bybitAccountRatio',true);}
      else markSource('bybitAccountRatio',false,'No account ratio rows');
    }catch(e){markSource('bybitAccountRatio',false,e);}
    render();
  }
  function venueCoverage(now) {
    const out={};
    for(const venue of ['Hyperliquid','Bybit','OKX']){
      const xs=state.trades.filter(x=>x.venue===venue&&x.t<=now);
      let maxGap=0;for(let i=1;i<xs.length;i++)maxGap=Math.max(maxGap,xs[i].t-xs[i-1].t);
      out[venue]={oldest:xs.length?xs[0].t:0,latest:xs.length?xs[xs.length-1].t:0,count:xs.length,maxGap};
    }
    return out;
  }
  function aggregate(now) {
    const from=now-CFG.windowMs,buckets=Array.from({length:24},(_,i)=>({t:from+i*300000,buy:0,sell:0}));
    let buy15=0,sell15=0,buy5=0,sell5=0,buy60=0,sell60=0,buyBig=0,sellBig=0,bigCount=0;
    const bigBuckets=new Array(24).fill(0);
    for(const x of state.trades){
      if(x.t<from)continue;
      const ix=Math.max(0,Math.min(23,Math.floor((x.t-from)/300000)));
      if(x.buy)buckets[ix].buy+=x.usd;else buckets[ix].sell+=x.usd;
      if(x.t>=now-900000){if(x.buy)buy15+=x.usd;else sell15+=x.usd;}
      if(x.t>=now-300000){if(x.buy)buy5+=x.usd;else sell5+=x.usd;}
      if(x.t>=now-3600000){if(x.buy)buy60+=x.usd;else sell60+=x.usd;}
      if(x.usd>=CFG.bigUsd){bigCount++;bigBuckets[ix]+=x.usd;if(x.buy)buyBig+=x.usd;else sellBig+=x.usd;}
    }
    let cum=0;const series=buckets.map(b=>{const delta=b.buy-b.sell;cum+=delta;return {...b,delta,cvd:cum};});
    const wins={};
    for(const [k,ms] of [['5m',300000],['15m',900000],['2h',CFG.windowMs]]){
      const xs=state.trades.filter(x=>x.t>=now-ms&&x.usd>=CFG.bigUsd);
      const b=xs.filter(x=>x.buy).reduce((s,x)=>s+x.usd,0),s=xs.filter(x=>!x.buy).reduce((v,x)=>v+x.usd,0);
      wins[k]={count:xs.length,total:b+s,buy:b,sell:s,share:b+s?b/(b+s):null};
    }
    return {series,cvd:cum,windows:{'5m':buy5-sell5,'15m':buy15-sell15,'1h':buy60-sell60},flow:{buy:buy15,sell:sell15,count:state.trades.filter(x=>x.t>=now-900000).length},big:{count:bigCount,buy:buyBig,sell:sellBig,wins,series:bigBuckets}};
  }
  function oiBuckets() {
    const map=new Map();
    for(const x of state.oi){if(!map.has(x.t))map.set(x.t,{t:x.t,coins:0,venues:0,byVenue:{}});const b=map.get(x.t);if(!b.byVenue[x.venue]){b.coins+=x.coins;b.venues++;b.byVenue[x.venue]=x.coins;}}
    return [...map.values()].sort((a,b)=>a.t-b.t);
  }
  const fmt=v=>{if(v==null||!Number.isFinite(v))return '—';const a=Math.abs(v);return a>=1e9?(v/1e9).toFixed(2)+'B':a>=1e6?(v/1e6).toFixed(2)+'M':a>=1e3?(v/1e3).toFixed(2)+'K':v.toFixed(2);};
  const money=v=>v==null?'—':(v<0?'-':'')+'$'+fmt(Math.abs(v));
  function lineSvg(values,color){if(!values.length)return '';const max=Math.max(1,...values.map(Math.abs)),w=680,h=118,p=8;const points=values.map((v,i)=>(p+i/(Math.max(1,values.length-1))*(w-2*p))+','+(h/2-v/max*(h/2-p))).join(' ');return '<svg viewBox="0 0 '+w+' '+h+'" role="img" aria-label="历史走势"><line x1="8" y1="'+(h/2)+'" x2="'+(w-8)+'" y2="'+(h/2)+'" stroke="rgba(148,170,200,.25)" stroke-dasharray="4 4"/><polyline points="'+points+'" fill="none" stroke="'+color+'" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';}
  function render(){
    if(!qs('mxOiValue'))return;
    const now=Date.now(),a=aggregate(now),oi=state.latest.oi,cov=venueCoverage(now),oiRows=oiBuckets();
    const set=(id,v)=>{const e=qs(id);if(e)e.textContent=v;};
    const sourceNames=['Hyperliquid','Bybit','OKX'];
    const recentVenueCount=sourceNames.filter(v=>cov[v].latest>=now-90000).length;
    set('mxUpdated','实时源 '+Object.values(state.latest.sources).filter(x=>x.ok).length+' 项 · 历史记录 '+state.trades.length+' 笔');
    set('mxOiValue',oi?money(oi.usd)+(oi.venues<3?'（'+oi.venues+'/3 部分）':''):'等待 OI 数据');
    set('mxOiCoins',oi?fmt(oi.coins)+' SOL':'—');
    const pct=(x,y)=>y>0?(x/y-1)*100:null;
    const currentOi=oiRows[oiRows.length-1];
    function oiChange(ms){
      if(!currentOi)return null;
      const target=currentOi.t-ms,base=oiRows.filter(x=>x.t<=target).pop();
      if(!base)return null;
      const common=Object.keys(base.byVenue).filter(v=>currentOi.byVenue[v]!=null);
      if(!common.length)return null;
      const oldV=common.reduce((s,v)=>s+base.byVenue[v],0),newV=common.reduce((s,v)=>s+currentOi.byVenue[v],0);
      return {pct:pct(newV,oldV),count:common.length};
    }
    const c1=oiChange(3600000),c2=oiChange(CFG.windowMs);
    set('mxOi1h',c1&&c1.pct!=null?(c1.pct>0?'+':'')+c1.pct.toFixed(2)+'%（'+c1.count+'家）':'历史基线不足');
    set('mxOi2h',c2&&c2.pct!=null?(c2.pct>0?'+':'')+c2.pct.toFixed(2)+'%（'+c2.count+'家）':'历史基线不足');
    const oic=qs('mxOiChart');if(oic)oic.innerHTML=lineSvg(oiRows.map(x=>x.coins),'#b48cff');
    const oiVenueCoverage=currentOi?currentOi.venues:0;
    set('mxOiCoverage','历史 OI：Bybit '+state.backfill.bybitOi+'；OKX '+state.backfill.okxOi+'；Hyperliquid 官方接口无历史 OI，仅从本机开始留存。图线为每个时间点实际可用交易所 SOL 数量合计，覆盖 '+oiVenueCoverage+'/3。');
    const covered=(v,ms)=>cov[v].oldest>0&&cov[v].oldest<=now-ms+30000&&cov[v].latest>=now-90000&&cov[v].maxGap<=90000;
    const full2h=sourceNames.every(v=>covered(v,CFG.windowMs));
    const full1h=sourceNames.every(v=>covered(v,3600000));
    const full15=sourceNames.every(v=>covered(v,900000));
    const full5=sourceNames.every(v=>covered(v,300000));
    set('mxCvdValue',full2h?money(a.cvd):'覆盖不完整（'+sourceNames.filter(v=>covered(v,CFG.windowMs)).length+'/3 家完整）');
    set('mxCvd5',full5?money(a.windows['5m']):'部分来源/等待成交');
    set('mxCvd15',full15?money(a.windows['15m']):'部分来源/等待成交');
    set('mxCvd60',full1h?money(a.windows['1h']):'覆盖不完整');
    const cv=qs('mxCvdChart');if(cv)cv.innerHTML=lineSvg(a.series.map(x=>x.cvd),'#d2dbe7');
    const bars=qs('mxCvdBars');if(bars){const m=Math.max(1,...a.series.map(x=>Math.abs(x.delta)));bars.innerHTML=a.series.map(x=>'<i style="height:'+Math.max(2,Math.abs(x.delta)/m*54)+'px;background:'+(x.delta>=0?'#0ecb81':'#f6465d')+'"></i>').join('');}
    const total=a.flow.buy+a.flow.sell,bs=total?a.flow.buy/total:0,flowReady=full15;
    set('mxFlowCount',flowReady?String(a.flow.count):'15m 覆盖不完整（新鲜源 '+recentVenueCount+'/3）');
    set('mxBuyShare',flowReady?(bs*100).toFixed(1)+'%':'—');set('mxSellShare',flowReady?((1-bs)*100).toFixed(1)+'%':'—');
    set('mxBuyUsd',flowReady?money(a.flow.buy):'—');set('mxSellUsd',flowReady?money(a.flow.sell):'—');set('mxNetUsd',flowReady?money(a.flow.buy-a.flow.sell):'—');
    const fill=qs('mxFlowBuy');if(fill)fill.style.width=flowReady?(bs*100)+'%':'0%';
    set('mxBigCount',full2h?String(a.big.count):'2h 覆盖不完整');set('mxBigBuy',full2h?money(a.big.buy):'—');set('mxBigSell',full2h?money(a.big.sell):'—');
    const mb=qs('mxBigChart');if(mb)mb.innerHTML=lineSvg(a.big.series,'#f0b90b');
    for(const k of ['5m','15m','2h']){
      const w=a.big.wins[k],ready=k==='2h'?full2h:k==='15m'?full15:full5;
      for(const f of ['count','total','buy','sell','share']){const e=qs('mxBig'+k+f);if(e)e.textContent=!ready?'覆盖不完整':f==='count'?String(w.count):f==='share'?(w.share==null?'—':(w.share*100).toFixed(1)+'%'):money(w[f]);}
    }
    set('mxTakerRatio',flowReady&&total?(a.flow.buy/Math.max(a.flow.sell,1e-9)).toFixed(3):'覆盖不完整');
    const r=state.latest.ratio;set('mxBybitRatio',r?(r.ratio.toFixed(3)+'（多/空）'):'Bybit 数据等待中');
    set('mxLongShare',r?(r.long*100).toFixed(1)+'%':'—');set('mxShortShare',r?(r.short*100).toFixed(1)+'%':'—');
    const f=state.latest.funding;set('mxFundingAvg',f&&f.rates.length?'分别列示':'—');
    set('mxFundingRows',f&&f.rates.length?f.rates.map(x=>x.venue+' '+(x.rate*100).toFixed(4)+'%').join(' · '):'等待资金费率数据');
    set('mxTradeCoverage','逐笔历史回补：OKX '+state.backfill.okxTrades+'；Bybit 仅公开接口最近最多 1,000 笔；Hyperliquid 使用 WebSocket 实时推送及订阅初始快照，断线时 REST 兜底。两者均不代表任意历史区间完整回补。当前各源覆盖：HL '+(cov.Hyperliquid.oldest?new Date(cov.Hyperliquid.oldest).toLocaleTimeString('zh-CN',{hour12:false}):'无')+' 起；Bybit '+(cov.Bybit.oldest?new Date(cov.Bybit.oldest).toLocaleTimeString('zh-CN',{hour12:false}):'无')+' 起；OKX '+(cov.OKX.oldest?new Date(cov.OKX.oldest).toLocaleTimeString('zh-CN',{hour12:false}):'无')+' 起。完整 2h 指标只有三家均覆盖且窗口内最大成交时间缺口不超过 90 秒时才显示。历史成交与 OI 保存在本机 IndexedDB，保留最近 2 小时加 5 分钟余量；成交上限 60,000 条，OI 上限 2,400 点。');
    set('mxSourceStatus',Object.entries(state.latest.sources).map(([k,v])=>k+':'+(v.ok?'正常':'异常')).join(' · ')||'正在连接');
  }
  function connectHlWs(){
    if(!state.active || state.hlWs && (state.hlWs.readyState===0 || state.hlWs.readyState===1))return;
    try{
      const ws=new WebSocket('wss://api.hyperliquid.xyz/ws');state.hlWs=ws;
      ws.onopen=()=>{
        if(state.hlWs!==ws)return;
        ws.send(JSON.stringify({method:'subscribe',subscription:{type:'trades',coin:'SOL'}}));
        markSource('hyperliquidTrades',true);render();
        clearInterval(state.hlPingTimer);
        state.hlPingTimer=setInterval(()=>{if(ws.readyState===1)ws.send(JSON.stringify({method:'ping'}));},30000);
      };
      ws.onmessage=async ev=>{
        let msg;try{msg=JSON.parse(ev.data);}catch(e){return;}
        if(msg.channel!=='trades'||!Array.isArray(msg.data))return;
        const added=[];
        msg.data.forEach(x=>{if(x.coin!=='SOL')return;const r=addTrade('Hyperliquid',x.tid||x.hash,x.time,x.px,x.sz,x.side==='B'?'buy':'sell');if(r)added.push(r);});
        if(added.length){await dbPutMany('trades',added);prune();}
        markSource('hyperliquidTrades',true);render();
      };
      ws.onerror=()=>{try{ws.close();}catch(e){}};
      ws.onclose=()=>{
        if(state.hlWs===ws)state.hlWs=null;
        clearInterval(state.hlPingTimer);state.hlPingTimer=0;
        markSource('hyperliquidTrades',false,'WebSocket disconnected; REST fallback active');render();
        if(state.active){clearTimeout(state.hlReconnectTimer);state.hlReconnectTimer=setTimeout(connectHlWs,3000);}
      };
    }catch(e){state.hlWs=null;markSource('hyperliquidTrades',false,e);}
  }
  async function initialize(){
    await loadPersisted();
    connectHlWs();
    const tasks=await Promise.allSettled([loadOkxContract(),backfillBybitOi(),backfillOkxOi()]);
    if(tasks[0].status==='rejected')markSource('okxMeta',false,tasks[0].reason);
    if(tasks[1].status==='rejected'){state.backfill.bybitOi='回补失败';markSource('bybitHistoryOi',false,tasks[1].reason);}
    if(tasks[2].status==='rejected'){state.backfill.okxOi='回补失败';markSource('okxHistoryOi',false,tasks[2].reason);}
    try{await backfillOkxTrades();}catch(e){state.backfill.okxTrades='回补失败';markSource('okxHistoryTrades',false,e);}
    await pollTrades();
    await Promise.allSettled([pollOi(),pollFunding(),pollRatio()]);
    render();
  }
  function start(){
    if(state.active)return;
    state.active=true;state.startedAt=Date.now();
    initialize().catch(e=>{markSource('initialization',false,e);render();});
    state.timers=[
      setInterval(pollTrades,CFG.tradePollMs),
      setInterval(pollOi,CFG.oiPollMs),
      setInterval(pollFunding,CFG.fundingPollMs),
      setInterval(pollRatio,CFG.ratioPollMs),
      setInterval(() => { prune(); cleanupDb(); }, 5 * 60 * 1000)
    ];
  }
  function stop(){state.active=false;state.timers.forEach(clearInterval);state.timers=[];clearTimeout(state.hlReconnectTimer);state.hlReconnectTimer=0;clearInterval(state.hlPingTimer);state.hlPingTimer=0;if(state.hlWs){const ws=state.hlWs;state.hlWs=null;try{ws.close();}catch(e){}}}
  async function clearStorage(){
    stop();
    if(state.db){state.db.close();state.db=null;}
    await new Promise(resolve=>{const req=indexedDB.deleteDatabase(CFG.dbName);req.onsuccess=req.onerror=req.onblocked=resolve;});
  }
  window.RadarMultiExchange={start,stop,state,render,clearStorage};
})();