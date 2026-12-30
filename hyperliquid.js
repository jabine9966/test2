/* Hyperliquid public account monitor — incremental, bounded, read-only browser integration. */
(() => {
  'use strict';
  const API = 'https://api.hyperliquid.xyz/info';
  const KEY = 'solradar.hyperliquid.accounts';
  const SNAP = 'solradar.hyperliquid.snapshots';
  const FILL_KEY = 'solradar.hyperliquid.fills.v1';
  const MAX_ACCOUNTS = 20, MAX_SNAPSHOTS_PER_ACCOUNT = 600, MAX_FILLS_PER_ACCOUNT = 300;
  const LOOKBACK_MS = 8 * 60 * 60 * 1000, SNAPSHOT_RETENTION_MS = 48 * 60 * 60 * 1000;
  const SCAN_INTERVAL_MS = 3 * 60 * 1000;
  const windows = [['8h',28800000],['4h',14400000],['2h',7200000],['15m',900000]];
  const $ = id => document.getElementById(id), panel = $('panel-whales');
  if (!panel || !$('hlRefresh')) return;
  const read = (k,d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
  const write = (k,v) => { try { localStorage.setItem(k,JSON.stringify(v)); } catch { $('hlMsg').textContent = '本机存储空间不足，部分历史记录未能保存。'; } };
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const money = n => Number.isFinite(n) ? (n < 0 ? '-$' : '$') + Math.abs(n).toLocaleString('en-US',{maximumFractionDigits:0}) : '—';
  const signed = n => !Number.isFinite(n) ? '—' : (n > 0 ? '+' : '') + money(n);
  const time = t => new Date(t).toLocaleString('zh-CN',{hour12:false});
  let accounts = read(KEY,[]).filter(x=>/^0x[0-9a-f]{40}$/i.test(x)).slice(0,MAX_ACCOUNTS);
  let snapshots = read(SNAP,{}), fillCache = read(FILL_KEY,{}), busy = false;
  async function post(body) {
    const r = await fetch(API,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),cache:'no-store'});
    if (!r.ok) throw new Error('HTTP '+r.status);
    return r.json();
  }
  function status(msg,state='idle') {
    $('hlStatus').textContent=msg; $('hlStatus').dataset.state=state;
    const s=$('stHyperliquid'); if(s)s.textContent=msg;
  }
  function traderSpyCandidates() {
    try {
      const s=JSON.parse(localStorage.getItem('solradar.whales.snapshot')||'null');
      const rows=s&&s.positions&&Array.isArray(s.positions.data)?s.positions.data:[];
      return rows.flatMap(p=>[p.wallet,p.address,p.user,p.topTraderId,p.traderUrl,p.traderName]
        .filter(v=>typeof v==='string').map(v=>(v.match(/0x[0-9a-fA-F]{40}/)||[])[0])).filter(Boolean);
    } catch { return []; }
  }
  function delta(addr,now,ms,current) {
    const hist=(snapshots[addr]||[]).filter(x=>x.ts<=now-ms);
    return hist.length?current-hist[hist.length-1].notional:null;
  }
  function normalizeFill(address,f) {
    return {id:String(f.tid||f.hash||[f.time,f.coin,f.dir,f.sz,f.px,f.oid].join('|')),address,
      time:Number(f.time||0),dir:f.dir||(f.side==='B'?'买入':'卖出'),
      sz:Math.abs(Number(f.sz||0)),px:Number(f.px||0),closedPnl:Number(f.closedPnl||0)};
  }
  function render(rows) {
    const q=rows.filter(r=>r.notional>500000);
    $('hlTracked').textContent=String(accounts.length); $('hlWhales').textContent=String(q.length);
    $('hlLong').textContent=money(q.filter(r=>r.side==='LONG').reduce((a,r)=>a+r.notional,0));
    $('hlShort').textContent=money(q.filter(r=>r.side==='SHORT').reduce((a,r)=>a+r.notional,0));
    $('hlPositions').innerHTML=q.length?q.map(r=>'<tr><td class="mono" title="'+esc(r.address)+'">'+esc(r.address.slice(0,8)+'…'+r.address.slice(-6))+'</td><td><span class="wh-side '+(r.side==='LONG'?'is-long':'is-short')+'">'+(r.side==='LONG'?'做多':'做空')+'</span></td><td class="mono">'+money(r.notional)+'</td><td class="mono">'+esc(r.entry)+'</td><td class="mono">'+esc(r.lev)+'</td><td class="mono">'+signed(r.upnl)+'</td>'+r.changes.map(v=>'<td class="mono">'+(v===null?'基线不足':signed(v))+'</td>').join('')+'</tr>').join(''):'<tr><td class="empty-cell" colspan="10">当前没有达到严格大于 500,000 USDT 的 SOL 永续持仓。</td></tr>';
    const fills=Object.values(fillCache).flatMap(x=>x.rows||[]).sort((a,b)=>b.time-a.time).slice(0,100);
    $('hlFillCount').textContent=fills.length+' 笔（最多显示 100 笔）';
    $('hlFills').innerHTML=fills.length?fills.map(f=>'<tr><td>'+time(f.time)+'</td><td class="mono">'+esc(f.address.slice(0,8)+'…'+f.address.slice(-5))+'</td><td>'+esc(f.dir)+'</td><td class="mono">'+f.sz+'</td><td class="mono">'+f.px+'</td><td class="mono">'+money(f.sz*f.px)+'</td><td class="mono">'+signed(f.closedPnl)+'</td></tr>').join(''):'<tr><td class="empty-cell" colspan="7">最近 8 小时没有返回 SOL 成交记录。</td></tr>';
  }
  async function scan() {
    if(busy)return;
    if(!accounts.length){status('待添加地址');$('hlMsg').textContent='尚无账户地址。请添加钱包地址，或尝试从 TraderSpy 缓存导入可识别地址。';render([]);return;}
    busy=true;$('hlRefresh').disabled=true;status('正在扫描…','busy');
    const now=Date.now(),rows=[],errors=[];
    try {
      for(const address of accounts){
        try {
          const cached=fillCache[address]||{cursor:0,rows:[]};
          const startTime=cached.cursor>0?Math.max(now-LOOKBACK_MS,cached.cursor-60000):now-LOOKBACK_MS;
          const [accountState,history]=await Promise.all([
            post({type:'clearinghouseState',user:address}),
            post({type:'userFillsByTime',user:address,startTime,endTime:now})
          ]);
          const positions=(accountState.assetPositions||[]).map(x=>x.position||x).filter(p=>String(p.coin||'').toUpperCase()==='SOL');
          let notional=0,side='—',entry='—',lev='—',upnl=0;
          for(const p of positions){
            const value=Math.abs(Number(p.positionValue||0));
            if(value>notional){notional=value;side=Number(p.szi)<0?'SHORT':'LONG';entry=p.entryPx||'—';lev=p.leverage&&p.leverage.value?p.leverage.value+'x':'—';upnl=Number(p.unrealizedPnl||0);}
          }
          const hist=snapshots[address]||[],changes=windows.map(w=>delta(address,now,w[1],notional));
          hist.push({ts:now,notional,side});
          snapshots[address]=hist.filter(x=>x.ts>now-SNAPSHOT_RETENTION_MS).slice(-MAX_SNAPSHOTS_PER_ACCOUNT);
          rows.push({address,notional,side,entry,lev,upnl,changes});
          const incoming=Array.isArray(history)?history.filter(f=>String(f.coin||'').toUpperCase()==='SOL')
            .map(f=>normalizeFill(address,f)).filter(f=>f.time>=now-LOOKBACK_MS&&f.time>0):[];
          const byId=new Map((cached.rows||[]).map(f=>[f.id,f]));
          for(const fill of incoming)byId.set(fill.id,fill);
          const merged=[...byId.values()].filter(f=>f.time>=now-LOOKBACK_MS).sort((a,b)=>a.time-b.time).slice(-MAX_FILLS_PER_ACCOUNT);
          fillCache[address]={cursor:now,rows:merged};
        }catch(e){errors.push(address.slice(0,8)+': '+e.message);}
      }
      write(SNAP,snapshots);write(FILL_KEY,fillCache);render(rows);
      if(errors.length){status('部分成功','error');$('hlMsg').textContent='扫描完成，但 '+errors.length+' 个地址失败：'+errors.slice(0,3).join('；');}
      else{status('已更新 '+time(now),'live');$('hlMsg').textContent='已查询 '+rows.length+' 个地址。成交首次补齐最近 8 小时，之后按时间游标增量拉取并去重；每地址最多保留 300 笔近 8 小时成交和 600 条持仓快照。';}
    }catch(e){status('连接失败','error');$('hlMsg').textContent='Hyperliquid 请求失败：'+e.message;}
    finally{busy=false;$('hlRefresh').disabled=false;}
  }
  $('hlAdd').addEventListener('click',()=>{
    const a=$('hlAddress').value.trim().toLowerCase();
    if(!/^0x[0-9a-f]{40}$/.test(a)){$('hlMsg').textContent='地址格式错误：需要 0x 开头的 42 位地址。';return;}
    if(!accounts.includes(a)){accounts.push(a);accounts=accounts.slice(-MAX_ACCOUNTS);write(KEY,accounts);}
    $('hlAddress').value='';scan();
  });
  $('hlAddress').addEventListener('keydown',e=>{if(e.key==='Enter')$('hlAdd').click()});
  $('hlRefresh').addEventListener('click',scan);
  const importBtn=document.createElement('button');importBtn.className='wh-btn';importBtn.type='button';importBtn.textContent='从 TraderSpy 导入候选地址';
  $('hlRefresh').insertAdjacentElement('afterend',importBtn);
  importBtn.addEventListener('click',()=>{
    const found=traderSpyCandidates();
    accounts=Array.from(new Set(accounts.concat(found.map(x=>x.toLowerCase())))).slice(-MAX_ACCOUNTS);
    write(KEY,accounts);
    $('hlMsg').textContent=found.length?'识别到 '+found.length+' 个候选地址，当前跟踪 '+accounts.length+' 个。':'TraderSpy 缓存中未发现钱包地址字段，请手动添加。';
    scan();
  });
  $('hlTracked').textContent=String(accounts.length);status('待扫描');render([]);
  if(accounts.length)scan();
  setInterval(()=>{if(!panel.hidden&&!document.hidden)scan()},SCAN_INTERVAL_MS);
  window.addEventListener('hashchange',()=>{if(location.hash==='#/whales')scan()});
})();
