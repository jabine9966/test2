/* Analysis report: reads existing page data and local snapshots only; no new market-data requests. */
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const KEYS = {signals:'solradar.signals.v1',whales:'solradar.whales.snapshot',hlSnapshots:'solradar.hyperliquid.snapshots',hlFills:'solradar.hyperliquid.fills.v1'};
  const val = id => $(id) ? String($(id).textContent || '').trim() : '—';
  const json = key => { try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch (_) { return null; } };
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const n = s => {
    s=String(s == null ? '' : s).replace(/,/g,'').replace(/[−–]/g,'-');
    if (!s || /^(—|-|等待|不可用|基线不足)/.test(s)) return null;
    const m=s.match(/[+-]?\d+(?:\.\d+)?/); if(!m) return null;
    let x=Number(m[0]); if(/亿/.test(s))x*=1e8; else if(/万/.test(s))x*=1e4;
    return Number.isFinite(x)?x:null;
  };
  const percent = s => { const m=String(s||'').match(/([+-]?\d+(?:\.\d+)?)\s*%/); return m?Number(m[1]):null; };
  const price = x => Number.isFinite(x)?x.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:4}):'—';
  const time = x => new Date(x).toLocaleString('zh-CN',{hour12:false});
  const rows = id => $(id)?Array.from($(id).querySelectorAll('tr')).map(tr=>Array.from(tr.querySelectorAll('th,td')).map(td=>td.textContent.trim())):[];
  const ls = key => {
    const root=document.querySelector('[data-ls-item="'+key+'"]'); if(!root)return null;
    const get=k=>root.querySelector('[data-ls-field="'+k+'"]')?.textContent.trim()||'—';
    return {value:get('val'),change:get('chg'),long:get('footA'),short:get('footB')};
  };
  async function hlDb() {
    if(!indexedDB)return [];
    try {
      if(typeof indexedDB.databases==='function') {
        const list=await indexedDB.databases();
        if(!list.some(x=>x.name==='solradar-hl-whales-v2'))return [];
      } else return [];
    } catch (_) { return []; }
    return new Promise(resolve=>{
      let done=false; const finish=x=>{if(!done){done=true;resolve(x||[]);}};
      try{
        const req=indexedDB.open('solradar-hl-whales-v2',1);
        req.onerror=()=>finish([]); req.onblocked=()=>finish([]);
        req.onsuccess=()=>{
          const db=req.result;
          if(!db.objectStoreNames.contains('candidates')){db.close();finish([]);return;}
          try{const r=db.transaction('candidates','readonly').objectStore('candidates').getAll();
            r.onsuccess=()=>{const x=r.result||[];db.close();finish(x);};
            r.onerror=()=>{db.close();finish([]);};
          }catch(_){db.close();finish([]);}
        };
      }catch(_){finish([]);}
    });
  }
  function market() {
    const ids=['indEma9','indEma21','indEma50','indEma200','indAdx','indEmaPos','indRsi','indMacdLine','indMacdSignal','indMacdHist','indAtr','indBbU','indBbM','indBbL','indBbPct','indVwap','indSwingH','indSwingL','indRange'];
    const ind=Object.fromEntries(ids.map(k=>[k,val(k)]));
    return {
      price:n(val('lastPrice')),priceText:val('lastPrice'),change:val('changePill'),changeAbs:val('changeAbs'),
      low:val('lowPrice'),high:val('highPrice'),range:val('rangePosText'),tf:val('indKicker'),ind,
      oi:{value:val('oiValue'),h1:val('oiChg1h'),h2:val('oiChg2h'),signal:val('oiSignal'),trend:val('oiTrend'),updated:val('oiUpdated')},
      cvd:{value:val('cvdValue'),m5:val('cvdW5'),m15:val('cvdW15'),h1:val('cvdW60'),updated:val('cvdUpdated')},
      flow:{count:val('flowWindowCount'),buyShare:val('buyShareBig'),sellShare:val('sellShareBig'),net:val('netFlow'),buy:val('buyQuote'),sell:val('sellQuote'),big:val('bigOrderMeta'),bigShare:val('bigOrderShare')},
      ls:{market:ls('marketAccount'),taker:ls('marketTaker'),topPos:ls('topPos'),topAcc:ls('topAcc')},
      lsUpdated:val('lsUpdated'),diverge:val('lsDiverge'),crowd:val('lsCrowd'),techUpdated:val('techFootSource'),
      levels:rows('techLevelsBody')
    };
  }
  function analyse(m,hl) {
    let score=0; const why=[];
    const e9=n(m.ind.indEma9),e21=n(m.ind.indEma21),e50=n(m.ind.indEma50),e200=n(m.ind.indEma200);
    const rsi=n(m.ind.indRsi),macd=n(m.ind.indMacdHist),atr=n(m.ind.indAtr);
    if([e9,e21,e50,e200].every(Number.isFinite)){
      if(e9>e21&&e21>e50&&e50>e200){score+=2;why.push('EMA 9/21/50/200 多头排列（+2）');}
      else if(e9<e21&&e21<e50&&e50<e200){score-=2;why.push('EMA 9/21/50/200 空头排列（−2）');}
      else why.push('EMA 均线未形成完整同向排列（0）');
    }else why.push('EMA 数据不完整，未计分');
    if(macd!=null&&macd!==0){score+=macd>0?1:-1;why.push('MACD 柱'+(macd>0?'为正（+1）':'为负（−1）'));}
    else why.push('MACD 柱无明确方向或缺失');
    if(rsi!=null){
      if(rsi>=55&&rsi<72){score++;why.push('RSI 偏强且未明显过热（+1）');}
      else if(rsi<=45&&rsi>28){score--;why.push('RSI 偏弱且未明显超卖（−1）');}
      else why.push(rsi>=72?'RSI 偏热，不追多':'RSI 中性或偏低，不单独计分');
    }else why.push('RSI 缺失');
    const cvd=n(m.cvd.value),flow=n(m.flow.net);
    if(cvd!=null&&cvd!==0){score+=cvd>0?1:-1;why.push('2小时 CVD '+(cvd>0?'为正（+1）':'为负（−1）'));}
    else if(flow!=null&&flow!==0){score+=flow>0?1:-1;why.push('15分钟主动净流 '+(flow>0?'为正（+1）':'为负（−1）'));}
    else why.push('CVD/主动净流未提供明确方向');
    const oiParts=String(m.oi.trend||'').split('·');
    const price1h=percent(oiParts[0]),oi1h=percent(oiParts[1]);
    if(price1h!=null&&oi1h!=null&&Math.abs(oi1h)>=0.3&&Math.abs(price1h)>=0.3){
      if(price1h*oi1h>0){score+=price1h>0?1:-1;why.push('近1小时价格与 OI 同向变化（'+(price1h>0?'+1':'−1')+'）');}
      else why.push('近1小时价格与 OI 反向变化，可能存在回补/减仓（0）');
    }else why.push('近1小时价格/OI变化不足或缺失，未计分');
    const longs=hl.filter(x=>String(x.side||'').toUpperCase()==='LONG').reduce((s,x)=>s+(Number(x.notional)||0),0);
    const shorts=hl.filter(x=>String(x.side||'').toUpperCase()==='SHORT').reduce((s,x)=>s+(Number(x.notional)||0),0);
    if(longs+shorts>0){const ratio=(longs-shorts)/(longs+shorts);if(Math.abs(ratio)>=.25){score+=ratio>0?1:-1;why.push('Hyperliquid 前30多空名义价值偏向'+(ratio>0?'多头（+1）':'空头（−1）'));}else why.push('Hyperliquid 前30多空名义价值接近平衡');}
    else why.push('Hyperliquid 前30持仓未加载，未计分');
    const bias=score>=3?'偏多':score<=-3?'偏空':'震荡/分歧';
    const forecast=bias==='偏多'
      ?'基准情景偏向上行。若价格守住 EMA21 且主动买入/CVD未转弱，才考虑回踩后的延续；若有效跌破 EMA21 并伴随 OI、CVD转弱，偏多判断失效。'
      :bias==='偏空'?'基准情景偏向下行。若反抽 EMA21 受阻且主动卖出/CVD维持弱势，才考虑反弹后的延续；若重新站回 EMA21 且资金流转强，偏空判断失效。'
      :'当前证据不足以建立高置信度单边方向，优先按区间震荡/等待突破处理。突破关键位并得到 OI、CVD或主动成交确认后，才升级为趋势交易。';
    let order=null,reason='';
    if(Number.isFinite(m.price)&&Number.isFinite(e21)&&Number.isFinite(atr)&&atr>0&&Math.abs(score)>=3&&Math.abs(m.price-e21)<=atr*1.5){
      if(score>=3&&!(rsi!=null&&rsi>=72)){
        const low=e21-.15*atr,high=e21+.10*atr,stop=low-1.2*atr,risk=high-stop;
        order={side:'买入开多（限价区间）',low,high,stop,tp1:high+1.5*risk,tp2:high+2.5*risk,invalid:'15分钟收盘有效跌破止损价，或价格与资金流同步转弱。'};
      }else if(score<=-3&&!(rsi!=null&&rsi<=28)){
        const low=e21-.10*atr,high=e21+.15*atr,stop=high+1.2*atr,risk=stop-low;
        order={side:'卖出开空（限价区间）',low,high,stop,tp1:low-1.5*risk,tp2:low-2.5*risk,invalid:'15分钟收盘有效突破止损价，或价格与资金流同步转强。'};
      }else reason='RSI 已处于极端区，避免追单；等待 RSI 回归后重新确认。';
    }else if(Math.abs(score)<3)reason='方向评分未达到 ±3，不生成方向性限价单。';
    else if(!Number.isFinite(m.price)||!Number.isFinite(e21)||!Number.isFinite(atr)||atr<=0)reason='最新价、EMA21 或 ATR 缺失，无法可靠计算入场和止损。';
    else reason='现价距离 EMA21 超过 1.5 ATR，不追价；等待回踩/反抽后重新生成。';
    return {score,bias,why,forecast,order,reason,atr,rsi,e21,longs,shorts};
  }
  async function generate() {
    const m=market(),whale=json(KEYS.whales),signal=json(KEYS.signals),snap=json(KEYS.hlSnapshots)||{},fills=json(KEYS.hlFills)||{};
    const db=await hlDb(),qualified=db.filter(x=>Number(x.notional)>500000).sort((a,b)=>Number(b.notional)-Number(a.notional)).slice(0,30);
    const hlPositionRows=rows('hlPositions').filter(r=>r.length>3&&/^\d+$/.test(r[0]));
    let hl=hlPositionRows.map(r=>({side:/做多/.test(r[2])?'LONG':'SHORT',notional:n(r[3])||0}));
    if(!hl.length)hl=qualified.map(x=>({side:x.side,notional:Number(x.notional)||0}));
    const fillRows=rows('hlFills').filter(r=>r.length>3&&r[0]&&!/暂无|等待/.test(r.join(' ')));
    let eliteRows=rows('whEliteBody').filter(r=>r.length>3&&/^\d+$/.test(r[0]));
    if(!eliteRows.length&&whale?.elite?.leaders?.length) eliteRows=whale.elite.leaders.slice(0,10).map((x,i)=>{
      const met=x.metrics||{};
      return [x.rank??i+1,x.traderName||x.topTraderId||'—',x.source||'—',x.score??'—',met.effectiveRoi??met.currentRoi??met.avgClosedRoi??'—',met.realizedPnl??met.leaderboardPnl??'—',met.effectiveWinRate??met.closedWinRate??'—'];
    });
    const cachedFills=Object.values(fills).flatMap(x=>Array.isArray(x.rows)?x.rows:[]).sort((a,b)=>Number(b.time)-Number(a.time)).slice(0,20);
    const signals=signal&&Array.isArray(signal.records)?signal.records:[];
    const a=analyse(m,hl);
    const coverage=[
      ['最新价格',m.price!=null],['技术指标',n(m.ind.indEma21)!=null&&n(m.ind.indAtr)!=null],
      ['OI/CVD',m.oi.value!=='—'||m.cvd.value!=='—'],['主动买卖',m.flow.net!=='—'],
      ['多空统计',!!(m.ls.market&&m.ls.market.value!=='—')],['Hyperliquid持仓',hl.length>0],
      ['TraderSpy聪明钱',!!(whale&&whale.ts)]
    ];
    const ok=coverage.filter(x=>x[1]).length;
    const tbl=data=>'<div class="report-table-wrap"><table><tbody>'+data.map(r=>'<tr><th>'+esc(r[0])+'</th><td>'+esc(r[1])+'</td></tr>').join('')+'</tbody></table></div>';
    const dataTable=(head,data)=>'<div class="report-table-wrap"><table><thead><tr>'+head.map(x=>'<th>'+esc(x)+'</th>').join('')+'</tr></thead><tbody>'+(data.length?data.map(row=>'<tr>'+row.map(x=>'<td>'+esc(x)+'</td>').join('')+'</tr>').join(''):'<tr><td colspan="'+head.length+'">暂无已加载记录</td></tr>')+'</tbody></table></div>';
    const order=a.order
      ?'<div class="report-order"><b class="report-order-title">'+esc(a.order.side)+'</b><div class="report-order-grid">'+
       '<div><span>限价区间</span><b>'+price(a.order.low)+' – '+price(a.order.high)+'</b></div>'+
       '<div><span>止损触发价</span><b>'+price(a.order.stop)+'</b></div>'+
       '<div><span>止盈一档（约1.5R）</span><b>'+price(a.order.tp1)+'</b></div>'+
       '<div><span>止盈二档（约2.5R）</span><b>'+price(a.order.tp2)+'</b></div></div>'+
       '<p>失效条件：'+esc(a.order.invalid)+'</p><p>执行：在区间内分批挂限价单，不追价；未成交不补市价单。仓位数量按「允许亏损 USDT ÷ |入场均价−止损价|」计算。未读取账户权益，因此不虚构数量和杠杆。</p></div>'
      :'<div class="report-no-order"><b>当前不生成可执行方向性限价单</b><p>'+esc(a.reason)+'</p><p>等待价格、技术面和资金数据出现同向确认。</p></div>';
    const whaleMarket=whale&&whale.market?whale.market:null;
    const levelRows=m.levels.filter(r=>r.length>1&&!/等待/.test(r.join(' '))).slice(0,10);
    const source=[['Binance行情',val('connText')],['OI',m.oi.updated],['CVD',m.cvd.updated],['多空统计',m.lsUpdated],['技术指标',m.techUpdated],['TraderSpy',val('whUpdated')],['Hyperliquid',val('hlStatus')]];
    const recent=signals.slice(0,3).map(x=>x&&(x.text||x.title||x.label||x.reason)).filter(Boolean);
    const html='<div class="report-meta"><span>生成时间：'+esc(time(Date.now()))+'</span><span>数据覆盖：'+ok+'/'+coverage.length+' 项</span><span>指标周期：'+esc(m.tf)+'</span></div>'+
      '<section class="report-section"><h3>一、行情概览</h3><div class="report-metrics">'+
      '<div><span>最新价</span><b>$'+esc(m.priceText)+'</b></div><div><span>24h涨跌</span><b>'+esc(m.change)+' '+esc(m.changeAbs)+'</b></div>'+
      '<div><span>24h区间</span><b>'+esc(m.low)+' – '+esc(m.high)+'</b></div><div><span>综合倾向</span><b>'+esc(a.bias)+' · '+a.score+'/7</b></div></div><p>当前价格在24小时区间的位置：'+esc(m.range)+'。评分是规则化方向参考，不代表概率或历史胜率。</p></section>'+
      '<section class="report-section"><h3>二、技术面与关键价位</h3>'+tbl([
      ['EMA 9/21/50/200',[m.ind.indEma9,m.ind.indEma21,m.ind.indEma50,m.ind.indEma200].join(' / ')],['ADX 14',m.ind.indAdx+' · '+m.ind.indEmaPos],
      ['RSI 14',m.ind.indRsi],['MACD线/信号/柱',m.ind.indMacdLine+' / '+m.ind.indMacdSignal+' / '+m.ind.indMacdHist],
      ['ATR 14',m.ind.indAtr],['BOLL上/中/下',m.ind.indBbU+' / '+m.ind.indBbM+' / '+m.ind.indBbL],['VWAP 24h',m.ind.indVwap],['摆动高/低',m.ind.indSwingH+' / '+m.ind.indSwingL]
      ])+'<p>关键价位：</p><ul>'+(levelRows.length?levelRows.map(r=>'<li>'+esc(r.join(' · '))+'</li>').join(''):'<li>暂无已加载关键价位。</li>')+'</ul></section>'+
      '<section class="report-section"><h3>三、资金流与衍生品</h3>'+tbl([
      ['OI当前值',m.oi.value],['OI 1h/2h变化',m.oi.h1+' / '+m.oi.h2],['OI解读',m.oi.signal+'；'+m.oi.trend],
      ['CVD 2h',m.cvd.value],['CVD 5m/15m/1h',m.cvd.m5+' / '+m.cvd.m15+' / '+m.cvd.h1],
      ['主动买/卖占比',m.flow.buyShare+' / '+m.flow.sellShare],['主动净流15m',m.flow.net],['主动买/卖成交额',m.flow.buy+' / '+m.flow.sell],
      ['大单统计',m.flow.big+'；成交额占比 '+m.flow.bigShare],['市场账户多空比',m.ls.market?.value||'—'],
      ['大户持仓多空比',m.ls.topPos?.value||'—'],['大户vs散户',m.diverge],['人群拥挤度',m.crowd]
      ])+'<p>若价格上涨但 OI 下行，可能包含空头回补或减仓，不应直接认定为新增多头；CVD和大额成交反映市场级主动交易，不代表已识别具体账户。</p></section>'+
      '<section class="report-section"><h3>四、巨鲸与聪明钱</h3><div class="report-metrics">'+
      '<div><span>Hyperliquid前30账户</span><b>'+hl.length+' 个</b></div><div><span>多头/空头名义价值</span><b>$'+Math.round(a.longs).toLocaleString('en-US')+' / $'+Math.round(a.shorts).toLocaleString('en-US')+'</b></div>'+
      '<div><span>候选池合格缓存</span><b>'+qualified.length+' 个</b></div><div><span>TraderSpy快照</span><b>'+(whale&&whale.ts?esc(time(whale.ts)):'暂无')+'</b></div></div>'+
      '<p>TraderSpy总览：'+esc(whaleMarket?('当前持仓 '+(whaleMarket.openPositions??'—')+'；已实现盈亏 '+(whaleMarket.realizedPnl??'—')+'；胜率 '+(whaleMarket.winRate??'—')):'尚无已保存的聪明钱总览')+'。</p>'+
      '<h4>Hyperliquid 前30持仓明细</h4>'+dataTable(['排名','钱包','方向','名义价值','开仓价','杠杆','未实现盈亏','8h','4h','2h','15m'],hlPositionRows.length?hlPositionRows:qualified.map((x,i)=>[i+1,String(x.address||''),x.side==='LONG'?'做多':'做空','$'+Number(x.notional||0).toLocaleString('en-US'),x.entry||'—',x.lev?x.lev+'x':'—',x.upnl??'—','—','—','—','—']))+
      '<h4>Hyperliquid 最近成交明细（最多20笔）</h4>'+dataTable(['时间','钱包','操作','数量','成交价','成交额','已实现盈亏'],fillRows.length?fillRows.slice(0,20):cachedFills.map(x=>[time(Number(x.time)),String(x.address||''),x.dir||'—',x.sz??'—',x.px??'—','$'+(Number(x.sz||0)*Number(x.px||0)).toLocaleString('en-US',{maximumFractionDigits:0}),x.closedPnl??'—']))+
      '<h4>TraderSpy 精英榜（页面已加载记录）</h4>'+dataTable(['排名','交易员','交易所','SmartScore','ROI','盈亏','胜率'],eliteRows)+
      '<p>Hyperliquid成交表读取 '+fillRows.length+' 行；本机成交缓存 '+Object.values(fills).reduce((s,x)=>s+(Array.isArray(x.rows)?x.rows.length:0),0)+' 笔，持仓快照覆盖 '+Object.keys(snap).length+' 个地址。账户级数据只覆盖已发现候选池，不代表全市场完整账户。</p></section>'+
      '<section class="report-section"><h3>五、综合分析与行情预判</h3><p><b>当前倾向：'+esc(a.bias)+'（评分 '+a.score+'/7）</b></p><ul>'+a.why.map(x=>'<li>'+esc(x)+'</li>').join('')+'</ul><p>'+esc(a.forecast)+'</p><p>若市场或大户多空比极端拥挤，应防范反向挤仓；任何方向都需要价格与成交/OI确认。</p></section>'+
      '<section class="report-section"><h3>六、交易计划与限价单指令</h3>'+order+'</section>'+
      '<section class="report-section"><h3>七、近期交易信号</h3>'+(recent.length?'<ul>'+recent.map(x=>'<li>'+esc(x)+'</li>').join('')+'</ul>':'<p>暂无可读取的近期信号记录。</p>')+'</section>'+
      '<section class="report-section"><h3>八、数据质量与限制</h3>'+tbl(source)+'<p>数据覆盖 '+ok+'/'+coverage.length+' 项；已加载：'+coverage.filter(x=>x[1]).map(x=>x[0]).join('、')+'；缺失：'+coverage.filter(x=>!x[1]).map(x=>x[0]).join('、')+'。</p><p>报告为浏览器端规则化分析，基于生成时页面已加载的数据和本机快照，不调用外部大模型。不同数据源更新时间不同，空值不作推断。交易计划为条件式参考，不会自动下单；请核对盘口、滑点、资金费率、账户权益和风险限额。</p></section>';
    $('reportContent').innerHTML=html;
    $('reportStatus').textContent='报告已生成 · '+time(Date.now())+' · 数据覆盖 '+ok+'/'+coverage.length;
    $('reportCopy').hidden=false;
  }
  $('reportGenerate')?.addEventListener('click',async ev=>{
    const b=ev.currentTarget;b.disabled=true;b.textContent='正在读取数据…';
    try{await generate();}catch(e){$('reportContent').textContent='报告生成失败：'+e.message;}
    finally{b.disabled=false;b.textContent='重新生成报告';}
  });
  $('reportCopy')?.addEventListener('click',async()=>{
    try{await navigator.clipboard.writeText($('reportContent').innerText);$('reportStatus').textContent='报告文本已复制。';}
    catch(_){$('reportStatus').textContent='浏览器不允许自动复制，请长按选择报告文本。';}
  });
})();