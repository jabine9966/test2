/* Hyperliquid SOL whale discovery and tracking. Public, read-only, bounded browser collector. */
(() => {
  'use strict';
  const API = 'https://api.hyperliquid.xyz/info';
  const LEADERBOARD = 'https://stats-data.hyperliquid.xyz/Mainnet/leaderboard';
  const DB_NAME = 'solradar-hl-whales-v2';
  const DB_VERSION = 1;
  const LEGACY_KEY = 'solradar.hyperliquid.accounts';
  const SNAP_KEY = 'solradar.hyperliquid.snapshots';
  const FILL_KEY = 'solradar.hyperliquid.fills.v1';
  const THRESHOLD = 500000;
  const MAX_TRACKED = 30;
  const SNAPSHOT_LIMIT = 1200;
  const SNAPSHOT_RETENTION = 48 * 60 * 60 * 1000;
  const FILL_RETENTION = 2 * 60 * 60 * 1000; // 仅保留最近 2 小时，供下方实时交易统计图使用
  const LEADERBOARD_REFRESH = 12 * 60 * 60 * 1000;
  const DISCOVERY_DELAY = 300; // about 200 account checks/minute
  const POSITION_INTERVAL = 30 * 1000;
  const FILL_INTERVAL = 2 * 60 * 1000;
  const windows = [['8h',28800000],['4h',14400000],['2h',7200000],['15m',900000]];
  const $ = id => document.getElementById(id);
  const panel = $('panel-whales');
  if (!panel || !$('hlRefresh') || !$('hlDiscover')) return;

  const read = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch (_) { return fallback; } };
  const write = (key, value) => {
    try { localStorage.setItem(key, JSON.stringify(value)); return true; }
    catch (_) { $('hlMsg').textContent = '本机存储空间不足，部分历史记录未能保存。'; return false; }
  };
  const esc = value => String(value == null ? '' : value).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const money = n => Number.isFinite(Number(n)) ? (Number(n) < 0 ? '-$' : '$') + Math.abs(Number(n)).toLocaleString('en-US',{maximumFractionDigits:0}) : '—';
  const signed = n => !Number.isFinite(Number(n)) ? '—' : (Number(n) > 0 ? '+' : '') + money(Number(n));
  const clock = t => new Date(t).toLocaleString('zh-CN',{hour12:false});
  const validAddress = a => /^0x[0-9a-f]{40}$/i.test(String(a || ''));
  let dbPromise = null, addresses = [], cursor = 0, manual = [], busyDiscovery = false, busyPositions = false, busyFills = false;
  let discoveryTimer = null, failures = 0, leaderboardRefreshBusy = false;
  let snapshots = read(SNAP_KEY, {}), fillCache = read(FILL_KEY, {});
  let lastLeaderboard = 0, initialized = false;

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      if (!window.indexedDB) { reject(new Error('当前浏览器不支持 IndexedDB，无法保存完整候选地址池。')); return; }
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', {keyPath:'key'});
        if (!db.objectStoreNames.contains('candidates')) db.createObjectStore('candidates', {keyPath:'address'});
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('IndexedDB 打开失败'));
    });
    return dbPromise;
  }
  async function dbGet(store, key) {
    const db = await openDb();
    return new Promise((resolve,reject) => {
      const req = db.transaction(store,'readonly').objectStore(store).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async function dbPut(store, value) {
    const db = await openDb();
    return new Promise((resolve,reject) => {
      const tx = db.transaction(store,'readwrite');
      tx.objectStore(store).put(value);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('IndexedDB 写入中断'));
    });
  }
  async function dbDelete(store, key) {
    const db = await openDb();
    return new Promise((resolve,reject) => {
      const tx = db.transaction(store,'readwrite');
      tx.objectStore(store).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
  async function dbAll(store) {
    const db = await openDb();
    return new Promise((resolve,reject) => {
      const req = db.transaction(store,'readonly').objectStore(store).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }
  const metaGet = async (key, fallback) => {
    const row = await dbGet('meta', key);
    return row && row.value !== undefined ? row.value : fallback;
  };
  const metaSet = (key, value) => dbPut('meta', {key,value});

  async function post(body) {
    const response = await fetch(API, {
      method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify(body), cache:'no-store'
    });
    if (!response.ok) throw new Error('Hyperliquid HTTP ' + response.status);
    return response.json();
  }
  function status(message, state) {
    $('hlStatus').textContent = message;
    $('hlStatus').dataset.state = state || 'idle';
  }
  function positionOf(accountState) {
    const rows = (accountState && Array.isArray(accountState.assetPositions) ? accountState.assetPositions : [])
      .map(x => x.position || x)
      .filter(p => String(p.coin || '').toUpperCase() === 'SOL');
    if (!rows.length) return null;
    let best = null;
    for (const p of rows) {
      const size = Math.abs(Number(p.szi || 0));
      const px = Number(p.markPx || p.entryPx || 0);
      const value = Math.abs(Number(p.positionValue || (size * px) || 0));
      if (!best || value > best.notional) {
        best = {
          notional:value,
          side:Number(p.szi || 0) < 0 ? 'SHORT' : (size > 0 ? 'LONG' : 'FLAT'),
          entry:Number(p.entryPx || 0),
          lev:p.leverage && p.leverage.value != null ? Number(p.leverage.value) : null,
          upnl:Number(p.unrealizedPnl || 0)
        };
      }
    }
    return best && best.notional > 0 ? best : null;
  }
  function signedExposure(position) {
    if (!position || !(position.notional > 0)) return 0;
    return position.side === 'SHORT' ? -position.notional : position.notional;
  }
  function snapshot(address, position, now) {
    const history = snapshots[address] || [];
    history.push({ts:now, notional:position ? position.notional : 0, signedNotional:signedExposure(position), side:position ? position.side : 'FLAT'});
    snapshots[address] = history.filter(x => x.ts > now - SNAPSHOT_RETENTION).slice(-SNAPSHOT_LIMIT);
  }
  function delta(address, now, ms, current) {
    const history = snapshots[address] || [];
    const base = history.filter(x => x.ts <= now - ms).slice(-1)[0];
    return base ? current - Number(base.signedNotional || 0) : null;
  }
  function fillAction(rawDir, side) {
    const raw = String(rawDir || '').trim();
    const key = raw.toLowerCase().replace(/[_-]+/g,' ').replace(/\\s+/g,' ');
    const known = {
      'open long':{key:'openLong',label:'开多'},
      'close long':{key:'closeLong',label:'平多'},
      'open short':{key:'openShort',label:'开空'},
      'close short':{key:'closeShort',label:'平空'},
      'long > short':{key:'',label:'多转空'},
      'short > long':{key:'',label:'空转多'}
    };
    if (known[key]) return known[key];
    if (/liquidat|liquidation/i.test(raw)) return {key:'',label:'强平'};
    if (key === 'buy' || (!raw && side === 'B')) return {key:'',label:'买入（开平未识别）'};
    if (key === 'sell' || (!raw && side === 'A')) return {key:'',label:'卖出（开平未识别）'};
    return {key:'',label:raw || '未知操作'};
  }
  function normalizeFill(address, fill) {
    const action = fillAction(fill.dir,fill.side);
    return {
      id:String(fill.tid || fill.hash || [fill.time,fill.coin,fill.dir,fill.sz,fill.px,fill.oid].join('|')),
      address, time:Number(fill.time || 0), dir:action.label, action:action.key,
      sz:Math.abs(Number(fill.sz || 0)), px:Number(fill.px || 0), closedPnl:Number(fill.closedPnl || 0)
    };
  }
  function renderTradeChart(fills, now) {
    const chart = $('hlTradeChart');
    if (!chart) return;
    const bucketMs = 5 * 60 * 1000;
    const count = 24;
    const end = Math.floor(now / bucketMs) * bucketMs;
    const start = end - (count - 1) * bucketMs;
    const series = [
      {key:'openLong',label:'开多',className:'hl-line-open-long'},
      {key:'openShort',label:'开空',className:'hl-line-open-short'},
      {key:'closeLong',label:'平多',className:'hl-line-close-long'},
      {key:'closeShort',label:'平空',className:'hl-line-close-short'}
    ];
    const points = Object.fromEntries(series.map(s => [s.key,Array(count).fill(0)]));
    fills.forEach(fill => {
      const index = Math.floor((fill.time - start) / bucketMs);
      if (fill.action && points[fill.action] && index >= 0 && index < count) {
        points[fill.action][index] += Math.abs(Number(fill.sz) * Number(fill.px));
      }
    });
    const totals = series.map(s => points[s.key].reduce((a,b) => a+b,0));
    const max = Math.max(1,...series.flatMap(s => points[s.key]));
    const width = 760, height = 218, left = 66, right = 14, top = 12, bottom = 34;
    const plotW = width-left-right, plotH = height-top-bottom;
    const x = i => left + i * plotW / (count-1);
    const y = v => top + plotH - (v/max)*plotH;
    const compact = n => n >= 1000000 ? (n/1000000).toFixed(1)+'M' : n >= 1000 ? (n/1000).toFixed(0)+'k' : n.toFixed(0);
    const grid = Array.from({length:4},(_,i) => {
      const value=max*(3-i)/3, yy=top+i*plotH/3;
      return '<line class="hl-chart-grid" x1="'+left+'" y1="'+yy+'" x2="'+(width-right)+'" y2="'+yy+'"/><text class="hl-chart-axis" x="'+(left-8)+'" y="'+(yy+3)+'" text-anchor="end">'+compact(value)+'</text>';
    }).join('');
    const xLabels = [0,6,12,18,23].map(i => {
      const label=new Date(start+i*bucketMs).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false});
      return '<text class="hl-chart-axis" x="'+x(i)+'" y="'+(height-8)+'" text-anchor="middle">'+label+'</text>';
    }).join('');
    const lines = series.map(s => {
      const path=points[s.key].map((v,i)=>(i?'L':'M')+x(i).toFixed(1)+','+y(v).toFixed(1)).join(' ');
      return '<path class="hl-chart-line '+s.className+'" d="'+path+'"/>';
    }).join('');
    const legend = series.map((s,i) =>
      '<span class="hl-chart-legend-item"><i class="'+s.className+'"></i>'+s.label+' <b>'+money(totals[i])+'</b></span>'
    ).join('');
    chart.innerHTML = '<div class="hl-chart-legend">'+legend+'</div><svg class="hl-trade-svg" viewBox="0 0 '+width+' '+height+'" role="img" aria-label="最近两小时开多、开空、平多、平空每五分钟成交额折线图">'+grid+lines+xLabels+'</svg><p class="hl-chart-caption">每 5 分钟成交额（USDT），按实际成交方向分类；最近 2 小时滚动统计。</p>';
    const meta=$('hlTradeChartMeta');
    if(meta) meta.textContent = fills.length+' 笔成交 · '+new Date(now).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false})+' 更新';
  }
  async function loadCandidates() {
    const rows = await dbAll('candidates');
    const cutoff = Date.now() - 48 * 60 * 60 * 1000;
    return rows.filter(x => Number(x.notional) > THRESHOLD && Number(x.updatedAt) >= cutoff)
      .sort((a,b) => Number(b.notional) - Number(a.notional));
  }
  function updateProgress() {
    const total = addresses.length;
    const done = Math.min(cursor,total);
    const pct = total ? Math.floor(done / total * 100) : 0;
    $('hlCandidateTotal').textContent = total.toLocaleString('en-US');
    $('hlScanned').textContent = done.toLocaleString('en-US');
    $('hlProgress').textContent = total
      ? '公开排行榜筛选进度：' + done.toLocaleString('en-US') + ' / ' + total.toLocaleString('en-US') + '（' + pct + '%） · 失败 ' + failures
      : '尚未载入排行榜候选地址。';
  }
  async function render() {
    const qualified = await loadCandidates();
    const top = qualified.slice(0,MAX_TRACKED);
    $('hlTracked').textContent = String(top.length);
    $('hlWhales').textContent = String(qualified.length);
    $('hlLong').textContent = money(top.filter(x => x.side === 'LONG').reduce((sum,x) => sum + Number(x.notional),0));
    $('hlShort').textContent = money(top.filter(x => x.side === 'SHORT').reduce((sum,x) => sum + Number(x.notional),0));
    $('hlPositions').innerHTML = top.length ? top.map((r,index) => {
      const signedNow = signedExposure(r);
      const changes = windows.map(w => delta(r.address,Date.now(),w[1],signedNow));
      return '<tr><td class="mono">' + (index+1) + '</td><td class="mono" title="' + esc(r.address) + '">' +
        esc(r.address.slice(0,8) + '…' + r.address.slice(-6)) + '</td><td><span class="wh-side ' +
        (r.side === 'LONG' ? 'is-long' : 'is-short') + '">' + (r.side === 'LONG' ? '做多' : '做空') +
        '</span></td><td class="mono">' + money(r.notional) + '</td><td class="mono">' +
        (r.entry ? r.entry : '—') + '</td><td class="mono">' + (r.lev ? r.lev + 'x' : '—') +
        '</td><td class="mono">' + signed(r.upnl) + '</td>' + changes.map(v =>
          '<td class="mono ' + (v === null ? '' : v >= 0 ? 'pos' : 'neg') + '">' + (v === null ? '基线不足' : signed(v)) + '</td>'
        ).join('') + '</tr>';
    }).join('') : '<tr><td class="empty-cell" colspan="11">正在从 Hyperliquid 候选账户中筛选 SOL 永续巨鲸；当前尚无达到门槛的已验证账户。</td></tr>';

    const addressesInTop = new Set(top.map(x => x.address));
    const fills = Object.values(fillCache).flatMap(x => x.rows || [])
      .filter(x => addressesInTop.has(x.address))
      .sort((a,b) => b.time - a.time).slice(0,100);
    $('hlFillCount').textContent = fills.length + ' 笔（最多显示 100 笔）';
    $('hlFills').innerHTML = fills.length ? fills.map(f =>
      '<tr><td>' + clock(f.time) + '</td><td class="mono">' +
      esc(f.address.slice(0,8) + '…' + f.address.slice(-5)) + '</td><td>' + esc(f.dir) +
      '</td><td class="mono">' + f.sz + '</td><td class="mono">' + f.px +
      '</td><td class="mono">' + money(f.sz*f.px) + '</td><td class="mono">' + signed(f.closedPnl) +
      '</td></tr>'
    ).join('') : '<tr><td class="empty-cell" colspan="7">当前前 30 名账户最近 8 小时暂无已采集的 SOL 成交记录。</td></tr>';
    renderTradeChart(fills.filter(f => f.time >= Date.now()-2*60*60*1000),Date.now());
    updateProgress();
  }
  async function loadLeaderboard(force) {
    const savedAt = await metaGet('leaderboardAt',0);
    const savedAddresses = await metaGet('addresses',[]);
    if (!force && Array.isArray(savedAddresses) && savedAddresses.length && Date.now()-savedAt < LEADERBOARD_REFRESH) {
      addresses = savedAddresses;
      cursor = await metaGet('cursor',0);
      lastLeaderboard = savedAt;
      return;
    }
    status('正在读取 Hyperliquid 公开排行榜…','busy');
    $('hlMsg').textContent = '正在下载公开候选地址清单。该排行榜不是全市场完整账户名单。';
    const response = await fetch(LEADERBOARD,{method:'GET',cache:'no-store'});
    if (!response.ok) throw new Error('排行榜 HTTP ' + response.status);
    const payload = await response.json();
    const rows = Array.isArray(payload.leaderboardRows) ? payload.leaderboardRows : [];
    const seen = new Set();
    const sorted = rows.filter(row => validAddress(row.ethAddress))
      .sort((a,b) => Number(b.accountValue || 0) - Number(a.accountValue || 0));
    addresses = [];
    for (const row of sorted) {
      const address = row.ethAddress.toLowerCase();
      if (!seen.has(address)) { seen.add(address); addresses.push(address); }
    }
    manual = (await metaGet('manual',[])).filter(validAddress);
    for (const address of manual) if (!seen.has(address)) { seen.add(address); addresses.push(address); }
    cursor = 0;
    lastLeaderboard = Date.now();
    await metaSet('addresses',addresses);
    await metaSet('cursor',cursor);
    await metaSet('leaderboardAt',lastLeaderboard);
    await metaSet('failures',0);
    failures = 0;
    $('hlMsg').textContent = '已载入 ' + addresses.length.toLocaleString('en-US') + ' 个公开候选地址，开始逐个验证 SOL 永续仓位。';
    updateProgress();
  }
  async function addManualAddress(address) {
    const list = await metaGet('manual',[]);
    if (!list.includes(address)) list.push(address);
    manual = list.slice(-200);
    await metaSet('manual',manual);
    if (!addresses.includes(address)) {
      addresses.push(address);
      await metaSet('addresses',addresses);
    }
    $('hlAddress').value = '';
    $('hlMsg').textContent = '已加入候选池，将按 SOL 永续实际名义价值参与前 30 名排序。';
    updateProgress();
    scheduleDiscovery(0);
  }
  function scheduleDiscovery(delay) {
    if (discoveryTimer) clearTimeout(discoveryTimer);
    discoveryTimer = setTimeout(discoveryStep, delay == null ? DISCOVERY_DELAY : delay);
  }
  async function discoveryStep() {
    if (busyDiscovery) return;
    if (document.hidden || panel.hidden) { scheduleDiscovery(2000); return; }
    if (!addresses.length || cursor >= addresses.length) {
      await metaSet('cursor',cursor);
      status('候选池筛选完成','live');
      $('hlMsg').textContent = '本轮公开排行榜候选账户已完成筛选。当前排名仅代表公开排行榜候选池，不代表 Hyperliquid 全市场全部账户。';
      updateProgress();
      return;
    }
    busyDiscovery = true;
    const address = addresses[cursor];
    try {
      const state = await post({type:'clearinghouseState',user:address});
      const p = positionOf(state);
      if (p && p.notional > THRESHOLD) {
        await dbPut('candidates',{address,notional:p.notional,side:p.side,entry:p.entry,lev:p.lev,upnl:p.upnl,updatedAt:Date.now()});
      } else {
        await dbDelete('candidates',address);
      }
    } catch (error) {
      failures += 1;
      await metaSet('failures',failures);
    }
    cursor += 1;
    if (cursor % 20 === 0 || cursor >= addresses.length) await metaSet('cursor',cursor);
    if (cursor % 10 === 0) await render();
    busyDiscovery = false;
    scheduleDiscovery(DISCOVERY_DELAY);
  }
  async function mapLimit(items, limit, fn) {
    let index = 0;
    const workers = Array.from({length:Math.min(limit,items.length)},async () => {
      while (index < items.length) {
        const item = items[index++];
        try { await fn(item); } catch (_) { failures += 1; }
      }
    });
    await Promise.all(workers);
  }
  async function scanTopPositions() {
    if (busyPositions || document.hidden || panel.hidden) return;
    busyPositions = true;
    try {
      const top = (await loadCandidates()).slice(0,MAX_TRACKED);
      if (!top.length) { await render(); return; }
      const now = Date.now();
      await mapLimit(top,5,async row => {
        const state = await post({type:'clearinghouseState',user:row.address});
        const p = positionOf(state);
        snapshot(row.address,p,now);
        if (p && p.notional > THRESHOLD) {
          await dbPut('candidates',{address:row.address,notional:p.notional,side:p.side,entry:p.entry,lev:p.lev,upnl:p.upnl,updatedAt:now});
        } else {
          await dbDelete('candidates',row.address);
        }
      });
      write(SNAP_KEY,snapshots);
      status('持仓已更新 ' + clock(now),'live');
      $('hlMsg').textContent = '前 30 名持仓每 30 秒校验；成交每 2 分钟增量查询。当前只追踪符合 SOL 永续名义价值门槛的账户。';
      await render();
    } catch (error) {
      status('持仓更新失败','error');
      $('hlMsg').textContent = 'Hyperliquid 持仓查询失败：' + error.message;
    } finally { busyPositions = false; }
  }
  async function scanFills() {
    if (busyFills || document.hidden || panel.hidden) return;
    busyFills = true;
    try {
      const top = (await loadCandidates()).slice(0,MAX_TRACKED);
      const now = Date.now();
      await mapLimit(top,4,async row => {
        const cached = fillCache[row.address] || {cursor:0,rows:[]};
        const startTime = cached.cursor > 0 ? Math.max(now-FILL_RETENTION,cached.cursor-60000) : now-FILL_RETENTION;
        const history = await post({type:'userFillsByTime',user:row.address,startTime,endTime:now});
        const incoming = Array.isArray(history) ? history.filter(f => String(f.coin || '').toUpperCase() === 'SOL')
          .map(f => normalizeFill(row.address,f)).filter(f => f.time >= now-FILL_RETENTION && f.time > 0) : [];
        const byId = new Map((cached.rows || []).map(f => [f.id,f]));
        for (const fill of incoming) byId.set(fill.id,fill);
        const merged = Array.from(byId.values()).filter(f => f.time >= now-FILL_RETENTION)
          .sort((a,b) => a.time-b.time).slice(-300);
        const nextCursor = Array.isArray(history) && history.length >= 2000 && history.length
          ? Math.max(...history.map(f => Number(f.time || 0))) + 1 : now;
        fillCache[row.address] = {cursor:nextCursor,rows:merged};
      });
      write(FILL_KEY,fillCache);
      await render();
    } catch (error) {
      $('hlMsg').textContent = '成交记录更新失败：' + error.message;
    } finally { busyFills = false; }
  }
  async function init() {
    if (initialized || panel.hidden) return;
    initialized = true;
    try {
      await openDb();
      manual = await metaGet('manual',[]);
      const legacy = read(LEGACY_KEY,[]).filter(validAddress).map(x => x.toLowerCase());
      for (const address of legacy) if (!manual.includes(address)) manual.push(address);
      await metaSet('manual',manual.slice(-200));
      try {
        await loadLeaderboard(false);
      } catch (leaderboardError) {
        addresses = Array.from(new Set(manual));
        cursor = 0;
        await metaSet('addresses',addresses);
        await metaSet('cursor',cursor);
        $('hlMsg').textContent = '无法读取公开排行榜：' + leaderboardError.message + '。当前先扫描已保存的手动候选地址；可稍后重试排行榜。';
      }
      for (const address of manual) if (!addresses.includes(address)) addresses.push(address);
      await metaSet('addresses',addresses);
      cursor = await metaGet('cursor',cursor);
      failures = await metaGet('failures',0);
      await render();
      status('候选池已载入','live');
      $('hlMsg').textContent = '候选池已载入。首次完整筛选需要较长时间；页面保持打开时持续扫描，离开后会保存进度并在下次打开时继续。';
      scanTopPositions();
      scanFills();
      scheduleDiscovery(0);
    } catch (error) {
      initialized = false;
      status('初始化失败','error');
      $('hlMsg').textContent = '无法初始化 Hyperliquid 候选筛选：' + error.message + '。请检查浏览器本地存储权限。';
    }
  }
  $('hlAdd').addEventListener('click',async () => {
    const address = $('hlAddress').value.trim().toLowerCase();
    if (!validAddress(address)) { $('hlMsg').textContent = '地址格式错误：需要 0x 开头的 42 位地址。'; return; }
    try { await init(); await addManualAddress(address); } catch (error) { $('hlMsg').textContent = error.message; }
  });
  $('hlAddress').addEventListener('keydown',event => { if (event.key === 'Enter') $('hlAdd').click(); });
  $('hlDiscover').addEventListener('click',async () => {
    try {
      await init();
      await loadLeaderboard(true);
      status('开始筛选候选池','busy');
      scheduleDiscovery(0);
    } catch (error) {
      status('排行榜读取失败','error');
      $('hlMsg').textContent = '无法读取 Hyperliquid 公开排行榜：' + error.message + '。可手动补充已知地址。';
    }
  });
  $('hlRefresh').addEventListener('click',() => { scanTopPositions(); scanFills(); });
  document.addEventListener('visibilitychange',() => {
    if (!document.hidden && !panel.hidden) {
      init().then(() => { scanTopPositions(); scanFills(); scheduleDiscovery(0); });
    }
  });
  window.addEventListener('hashchange',() => {
    if (location.hash === '#/whales') {
      init().then(() => { scanTopPositions(); scanFills(); scheduleDiscovery(0); });
    }
  });
  setInterval(scanTopPositions,POSITION_INTERVAL);
  setInterval(scanFills,FILL_INTERVAL);
  setInterval(async () => {
    if (!initialized || document.hidden || panel.hidden || cursor < addresses.length || leaderboardRefreshBusy) return;
    if (Date.now() - lastLeaderboard < LEADERBOARD_REFRESH) return;
    leaderboardRefreshBusy = true;
    try { await loadLeaderboard(true); scheduleDiscovery(0); }
    catch (error) { $('hlMsg').textContent = '排行榜定期更新失败：' + error.message; }
    finally { leaderboardRefreshBusy = false; }
  },60 * 60 * 1000);
  $('hlTracked').textContent = '0';
  $('hlWhales').textContent = '0';
  status('等待进入巨鲸页面…','idle');
  if (location.hash === '#/whales' || !panel.hidden) init();
})();