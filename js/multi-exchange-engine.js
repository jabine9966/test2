/* 独立的 Hyperliquid + Bybit + OKX SOL 永续综合衍生数据引擎。
 * 不读取或修改 RadarEngine / Binance 状态。所有成交额、OI 统一换算为 USDT。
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
    maxTrades: 60000
  };
  const state = {
    active: false, timers: [], trades: [], seen: new Set(), oi: [],
    latest: { sources: {}, oi: null, funding: null, ratio: null },
    contract: { ctVal: 1, ctValCcy: 'SOL', ready: false }, startedAt: 0, lastOiBucket: 0,
    failures: {}, lastRender: 0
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
  function addTrade(venue, id, ts, px, qty, side, quoteOverride) {
    const time = n(ts), price = n(px), size = n(qty);
    if (!(time > 0 && price > 0 && size > 0)) return;
    const key = venue + ':' + String(id || (time + ':' + price + ':' + size + ':' + side));
    if (state.seen.has(key)) return;
    state.seen.add(key);
    const quote = quoteOverride != null ? n(quoteOverride) : price * size;
    if (!(quote > 0)) return;
    state.trades.push({ key, t: time, usd: quote, buy: side === 'buy', venue });
  }
  function prune() {
    const cutoff = Date.now() - CFG.windowMs;
    state.trades = state.trades.filter(x => x.t >= cutoff).sort((a,b) => a.t-b.t);
    if (state.trades.length > CFG.maxTrades) state.trades.splice(0, state.trades.length-CFG.maxTrades);
    if (state.seen.size > CFG.maxTrades * 2) state.seen = new Set(state.trades.map(x => x.key));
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
    rows.forEach(x => addTrade('Hyperliquid', x.tid || (x.time + ':' + x.px + ':' + x.sz), x.time, x.px, x.sz, x.side === 'B' ? 'buy' : 'sell'));
    markSource('hyperliquidTrades', true);
  }
  async function pollBybitTrades() {
    const d = await json(CFG.bybit + '/v5/market/recent-trade?category=linear&symbol=' + CFG.symbol + '&limit=1000');
    const rows = d.result && d.result.list;
    if (!Array.isArray(rows)) throw new Error('Invalid Bybit trades');
    rows.forEach(x => addTrade('Bybit', x.execId, x.time, x.price, x.size, String(x.side).toLowerCase() === 'buy' ? 'buy' : 'sell'));
    markSource('bybitTrades', true);
  }
  async function pollOkxTrades() {
    if (!state.contract.ready || !(state.contract.ctVal > 0)) await loadOkxContract();
    const d = await json(CFG.okx + '/market/trades?instId=' + CFG.okxId + '&limit=500');
    if (!Array.isArray(d.data)) throw new Error('Invalid OKX trades');
    d.data.forEach(x => {
      const sz = n(x.sz), px = n(x.px);
      const quote = state.contract.ctValCcy === 'USDT' || state.contract.ctValCcy === 'USD'
        ? sz * state.contract.ctVal
        : sz * state.contract.ctVal * px;
      addTrade('OKX', x.tradeId, x.ts, px, sz, String(x.side).toLowerCase(), quote);
    });
    markSource('okxTrades', true);
  }
  async function pollTrades() {
    const results = await Promise.allSettled([pollHyperliquidTrades(), pollBybitTrades(), pollOkxTrades()]);
    const names = ['Hyperliquid', 'Bybit', 'OKX'];
    results.forEach((r,i) => { if (r.status === 'rejected') markSource(names[i].toLowerCase() + 'Trades', false, r.reason); });
    prune();
    render();
  }
  async function pollOi() {
    const tasks = await Promise.allSettled([
      hlPost({ type: 'metaAndAssetCtxs' }),
      json(CFG.bybit + '/v5/market/tickers?category=linear&symbol=' + CFG.symbol),
      json(CFG.bybit + '/v5/market/open-interest?category=linear&symbol=' + CFG.symbol + '&intervalTime=5min&limit=2'),
      json(CFG.okx + '/public/open-interest?instType=SWAP&instId=' + CFG.okxId),
      json(CFG.okx + '/public/mark-price?instType=SWAP&instId=' + CFG.okxId)
    ]);
    const get = i => tasks[i].status === 'fulfilled' ? tasks[i].value : null;
    let total = 0, base = 0, count = 0;
    const hl = get(0);
    if (hl && hl[0] && Array.isArray(hl[0].universe) && Array.isArray(hl[1])) {
      const ix = hl[0].universe.findIndex(x => x.name === 'SOL');
      const ctx = ix >= 0 ? hl[1][ix] : null;
      if (ctx) {
        const q = n(ctx.openInterest), p = n(ctx.markPx);
        total += q * p; base += q; count++; markSource('hyperliquidOi', true);
      } else markSource('hyperliquidOi', false, 'SOL perpetual not found');
    } else markSource('hyperliquidOi', false, tasks[0].reason || 'Invalid payload');
    const bt = get(1), bo = get(2);
    const bPrice = bt && bt.result && bt.result.list && bt.result.list[0] ? n(bt.result.list[0].markPrice || bt.result.list[0].lastPrice) : 0;
    const bRows = bo && bo.result && bo.result.list;
    if (bRows && bRows.length && bPrice > 0) {
      const q = n(bRows[0].openInterest);
      total += q * bPrice; base += q; count++; markSource('bybitOi', true);
    } else markSource('bybitOi', false, tasks[1].reason || tasks[2].reason || 'Missing mark/OI');
    const oo = get(3), om = get(4);
    const oRow = oo && oo.data && oo.data[0], mRow = om && om.data && om.data[0];
    const op = mRow ? n(mRow.markPx) : 0;
    if (oRow && op > 0) {
      const q = n(oRow.oiCcy);
      total += q * op; base += q; count++; markSource('okxOi', true);
    } else markSource('okxOi', false, tasks[3].reason || tasks[4].reason || 'Missing mark/OI');
    if (count === 3) {
      const now = Date.now(), bucket = Math.floor(now / 300000) * 300000;
      state.latest.oi = { usd: total, coins: base, venues: count, updatedAt: now };
      if (!state.lastOiBucket || bucket > state.lastOiBucket) {
        state.oi.push({ t: bucket, usd: total, coins: base, venues: count });
        state.lastOiBucket = bucket;
        state.oi = state.oi.slice(-25);
      }
    } else { state.latest.oi = null; }
    render();
  }
  async function pollFunding() {
    const results = await Promise.allSettled([
      hlPost({ type: 'metaAndAssetCtxs' }),
      json(CFG.bybit + '/v5/market/tickers?category=linear&symbol=' + CFG.symbol),
      json(CFG.okx + '/public/funding-rate?instId=' + CFG.okxId)
    ]);
    const rates = [];
    const h = results[0].status === 'fulfilled' ? results[0].value : null;
    if (h && h[0] && h[1]) {
      const i = h[0].universe.findIndex(x => x.name === 'SOL');
      if (i >= 0 && h[1][i]) rates.push({ venue:'Hyperliquid', rate:n(h[1][i].funding) });
      markSource('hyperliquidFunding', i >= 0, i >= 0 ? '' : 'SOL funding unavailable');
    } else markSource('hyperliquidFunding', false, results[0].reason || 'Invalid payload');
    const b = results[1].status === 'fulfilled' ? results[1].value.result?.list?.[0] : null;
    if (b && b.fundingRate != null) { rates.push({venue:'Bybit',rate:n(b.fundingRate)}); markSource('bybitFunding',true); }
    else markSource('bybitFunding',false,results[1].reason || 'Funding unavailable');
    const o = results[2].status === 'fulfilled' ? results[2].value.data?.[0] : null;
    if (o && o.fundingRate != null) { rates.push({venue:'OKX',rate:n(o.fundingRate)}); markSource('okxFunding',true); }
    else markSource('okxFunding',false,results[2].reason || 'Funding unavailable');
    // 各交易所结算周期和费率定义可能不同，不计算误导性的跨平台简单均值。
    state.latest.funding = { rates, average: null, updatedAt: Date.now() };
    render();
  }
  async function pollRatio() {
    try {
      const d = await json(CFG.bybit + '/v5/market/account-ratio?category=linear&symbol=' + CFG.symbol + '&period=5min&limit=2');
      const rows = d.result && d.result.list;
      if (Array.isArray(rows) && rows.length) {
        const x = rows[0]; state.latest.ratio = { long:n(x.buyRatio), short:n(x.sellRatio), ratio:n(x.buyRatio)/Math.max(n(x.sellRatio),1e-9), t:n(x.timestamp) };
        markSource('bybitAccountRatio',true);
      } else markSource('bybitAccountRatio',false,'No account ratio rows');
    } catch(e) { markSource('bybitAccountRatio',false,e); }
    render();
  }
  function aggregate(now) {
    const from = now - CFG.windowMs, buckets = Array.from({length:24},(_,i)=>({t:from+i*300000,buy:0,sell:0}));
    let buy15=0,sell15=0,buy5=0,sell5=0,buy60=0,sell60=0,buyBig=0,sellBig=0,bigCount=0;\n    const bigBuckets = new Array(24).fill(0);
    for (const x of state.trades) {
      if (x.t < from) continue;
      const ix = Math.max(0,Math.min(23,Math.floor((x.t-from)/300000)));
      if(x.buy)buckets[ix].buy+=x.usd;else buckets[ix].sell+=x.usd;
      if(x.t>=now-900000){if(x.buy)buy15+=x.usd;else sell15+=x.usd;}
      if(x.t>=now-300000){if(x.buy)buy5+=x.usd;else sell5+=x.usd;}
      if(x.t>=now-3600000){if(x.buy)buy60+=x.usd;else sell60+=x.usd;}
      if(x.usd>=CFG.bigUsd){bigCount++;bigBuckets[ix]+=x.usd;if(x.buy)buyBig+=x.usd;else sellBig+=x.usd;}
    }
    let cum=0;
    const series=buckets.map(b=>{const delta=b.buy-b.sell;cum+=delta;return {...b,delta,cvd:cum};});
    const wins = {};
    for(const [k,ms] of [['5m',300000],['15m',900000],['2h',CFG.windowMs]]){
      const xs=state.trades.filter(x=>x.t>=now-ms&&x.usd>=CFG.bigUsd);
      const b=xs.filter(x=>x.buy).reduce((s,x)=>s+x.usd,0),s=xs.filter(x=>!x.buy).reduce((v,x)=>v+x.usd,0);
      wins[k]={count:xs.length,total:b+s,buy:b,sell:s,share:b+s?b/(b+s):null};
    }
    return {series,cvd:cum,windows:{'5m':buy5-sell5,'15m':buy15-sell15,'1h':buy60-sell60},flow:{buy:buy15,sell:sell15,count:state.trades.filter(x=>x.t>=now-900000).length},big:{count:bigCount,buy:buyBig,sell:sellBig,wins,series:bigBuckets}};
  }
  const fmt = v => {
    if(v==null||!Number.isFinite(v))return '—';
    const a=Math.abs(v);return a>=1e9?(v/1e9).toFixed(2)+'B':a>=1e6?(v/1e6).toFixed(2)+'M':a>=1e3?(v/1e3).toFixed(2)+'K':v.toFixed(2);
  };
  const money = v => v==null?'—':(v<0?'-':'')+'$'+fmt(Math.abs(v));
  function lineSvg(values, color) {
    if(!values.length)return '';
    const max=Math.max(1,...values.map(Math.abs)),w=680,h=118,p=8;
    const points=values.map((v,i)=>(p+i/(Math.max(1,values.length-1))*(w-2*p))+','+(h/2-v/max*(h/2-p))).join(' ');
    return '<svg viewBox="0 0 '+w+' '+h+'" role="img" aria-label="两小时走势"><line x1="8" y1="'+(h/2)+'" x2="'+(w-8)+'" y2="'+(h/2)+'" stroke="rgba(148,170,200,.25)" stroke-dasharray="4 4"/><polyline points="'+points+'" fill="none" stroke="'+color+'" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  }
  function render() {
    if(!qs('mxOiValue'))return;
    const now=Date.now(),a=aggregate(now),oi=state.latest.oi,coverage=now-state.startedAt;
    const set=(id,v)=>{const e=qs(id);if(e)e.textContent=v;};
    set('mxUpdated', '已接入 '+Object.values(state.latest.sources).filter(x=>x.ok).length+' 项 · '+(state.startedAt?new Date(state.startedAt).toLocaleTimeString('zh-CN',{hour12:false}):'—'));
    set('mxOiValue',oi?money(oi.usd):'等待三家数据齐全');set('mxOiCoins',oi?fmt(oi.coins)+' SOL':'—');
    const pct=(a,b)=>b>0?(a/b-1)*100:null;
    const old1=state.oi.find(x=>x.t<=now-3600000),old2=state.oi[0];
    set('mxOi1h',oi&&old1?((pct(oi.usd,old1.usd)>0?'+':'')+pct(oi.usd,old1.usd).toFixed(2)+'%'):'样本累积中');
    set('mxOi2h',oi&&old2&&now-old2.t>=100*60*1000?((pct(oi.usd,old2.usd)>0?'+':'')+pct(oi.usd,old2.usd).toFixed(2)+'%'):'尚未覆盖完整 2 小时');
    const oiSeries=state.oi.map(x=>x.usd);
    const oic=qs('mxOiChart');if(oic)oic.innerHTML=lineSvg(oiSeries,'#b48cff');
    set('mxOiCoverage',state.oi.length+' 个采样点 · 5 分钟采样；仅在三家 OI 数据齐全时计入综合值');
    set('mxCvdValue',coverage>=CFG.windowMs?money(a.cvd):'样本未满 2 小时');set('mxCvd5',coverage>=300000?money(a.windows['5m']):'采样中');set('mxCvd15',coverage>=900000?money(a.windows['15m']):'采样中');set('mxCvd60',coverage>=3600000?money(a.windows['1h']):'采样中');
    const cv=qs('mxCvdChart');if(cv)cv.innerHTML=lineSvg(a.series.map(x=>x.cvd),'#d2dbe7');
    const bars=qs('mxCvdBars');if(bars){const m=Math.max(1,...a.series.map(x=>Math.abs(x.delta)));bars.innerHTML=a.series.map(x=>'<i style="height:'+Math.max(2,Math.abs(x.delta)/m*54)+'px;background:'+(x.delta>=0?'#0ecb81':'#f6465d')+'"></i>').join('');}
    const total=a.flow.buy+a.flow.sell,bs=total?a.flow.buy/total:0;
    const flowReady=coverage>=900000;
    set('mxFlowCount',flowReady?String(a.flow.count):'样本未满 15 分钟');set('mxBuyShare',flowReady?(bs*100).toFixed(1)+'%':'—');set('mxSellShare',flowReady?((1-bs)*100).toFixed(1)+'%':'—');
    set('mxBuyUsd',flowReady?money(a.flow.buy):'—');set('mxSellUsd',flowReady?money(a.flow.sell):'—');set('mxNetUsd',flowReady?money(a.flow.buy-a.flow.sell):'—');
    const fill=qs('mxFlowBuy');if(fill)fill.style.width=flowReady?(bs*100)+'%':'0%';
    set('mxBigCount',coverage>=CFG.windowMs?String(a.big.count):'2h 样本采集中');set('mxBigBuy',coverage>=CFG.windowMs?money(a.big.buy):'—');set('mxBigSell',coverage>=CFG.windowMs?money(a.big.sell):'—');\n    const mb=qs('mxBigChart');if(mb)mb.innerHTML=lineSvg(a.big.series,'#f0b90b');
    for(const k of ['5m','15m','2h']){const w=a.big.wins[k],ready=coverage>=(k==='5m'?300000:k==='15m'?900000:CFG.windowMs);for(const f of ['count','total','buy','sell','share']){const e=qs('mxBig'+k+f);if(e)e.textContent=!ready?'采样中':f==='count'?String(w.count):f==='share'?(w.share==null?'—':(w.share*100).toFixed(1)+'%'):money(w[f]);}}
    set('mxTakerRatio',flowReady&&total?(a.flow.buy/Math.max(a.flow.sell,1e-9)).toFixed(3):'采样中');
    const r=state.latest.ratio;set('mxBybitRatio',r?(r.ratio.toFixed(3)+'（多/空）'):'Bybit 数据等待中');
    set('mxLongShare',r?(r.long*100).toFixed(1)+'%':'—');set('mxShortShare',r?(r.short*100).toFixed(1)+'%':'—');
    const f=state.latest.funding;set('mxFundingAvg',f&&f.rates.length?'分别列示':'—');
    set('mxFundingRows',f&&f.rates.length?f.rates.map(x=>x.venue+' '+(x.rate*100).toFixed(4)+'%').join(' · '):'等待资金费率数据');
    set('mxTradeCoverage',state.startedAt?'成交样本已连续采集约 '+Math.floor(coverage/60000)+' 分钟；各统计窗口未满前显示“采样中”，不补造启动前成交':'等待启动');
    set('mxSourceStatus',Object.entries(state.latest.sources).map(([k,v])=>k+':'+(v.ok?'正常':'异常')).join(' · ')||'正在连接');
  }
  function start() {
    if(state.active)return;
    state.active=true;state.startedAt=Date.now();state.trades=[];state.seen.clear();state.oi=[];state.lastOiBucket=0;state.latest.oi=null;
    Promise.allSettled([loadOkxContract()]).then(()=>pollTrades());
    pollOi();pollFunding();pollRatio();
    state.timers=[setInterval(pollTrades,CFG.tradePollMs),setInterval(pollOi,CFG.oiPollMs),setInterval(pollFunding,CFG.fundingPollMs),setInterval(pollRatio,CFG.ratioPollMs)];
  }
  function stop() { state.active=false;state.timers.forEach(clearInterval);state.timers=[]; }
  window.RadarMultiExchange={start,stop,state,render};
})();
