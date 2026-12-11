// AFTERMARKET Long Tail terminal. All provider strings are rendered with
// textContent; no HTML from the API is ever injected.
(function(){
'use strict';
const C=window.LTCharts,F=C.fmtNum;
const $=id=>document.getElementById(id);
const VIEWS={observatory:'Long Tail Observatory',fingerprint:'Market Fingerprint',dislocation:'Dislocation Engine',evidence:'Evidence Inspector'};
const seals={};
const state={pools:[],store:null};

async function api(path,init={}){
  const r=await fetch(path,{...init,headers:{accept:'application/json',...(init.headers||{})}});
  const body=await r.json().catch(()=>({error:'Unreadable response'}));
  if(!r.ok)throw Error(body.error||('HTTP '+r.status));
  return body;
}
function node(tag,text,cls){const n=document.createElement(tag);if(text!==undefined&&text!==null)n.textContent=text;if(cls)n.className=cls;return n;}
function busy(id,on){const s=$(id);s.classList.toggle('is-busy',on);s.querySelectorAll('button').forEach(b=>b.disabled=on);}
function error(where,e){const k=$(where);k.replaceChildren(node('p','Unavailable: '+e.message,'lt-error'));}
function kpis(id,items){
  const k=$(id);k.replaceChildren();
  for(const [label,value,sub] of items){const d=node('div',null,'lt-kpi');d.append(node('small',label),node('strong',value));if(sub)d.append(node('span',sub));k.append(d);}
}
function table(id,cols,rows,{onRow}={}){
  const t=$(id);t.replaceChildren();
  const head=node('thead'),tr=node('tr');for(const c of cols){const th=node('th',c.label);if(c.num)th.className='num';th.scope='col';tr.append(th);}head.append(tr);t.append(head);
  const body=node('tbody');
  for(const r of rows){
    const row=node('tr');
    for(const c of cols){const v=c.get(r);const td=node('td');if(v instanceof Node)td.append(v);else td.textContent=v??'—';if(c.num)td.className='num';row.append(td);}
    if(onRow){row.tabIndex=0;row.classList.add('clickable');row.addEventListener('click',()=>onRow(r));row.addEventListener('keydown',e=>{if(e.key==='Enter')onRow(r);});}
    body.append(row);
  }
  if(!rows.length){const row=node('tr'),td=node('td','No rows.');td.colSpan=cols.length;row.append(td);body.append(row);}
  t.append(body);
}
function meta(id,d){
  const m=$(id);m.replaceChildren();
  m.append(node('span','Seal '+d.seal.slice(0,16)+'…'),node('span','Generated '+C.fmtFull(Date.parse(d.generatedAt))),node('span',d.sources.length+' provider receipts'),node('span',d.method));
  const a=node('a','Inspect evidence');a.href='#evidence';m.append(a);
  m.append(node('span',d.scope,'scope'));
}
function remember(kind,d){seals[kind]={kind,method:d.method,seal:d.seal,generatedAt:d.generatedAt,sources:d.sources};}
const ago=h=>h===null?'—':h<1?Math.round(h*60)+'m':h<48?h.toFixed(1)+'h':(h/24).toFixed(1)+'d';
const pctTxt=v=>v===null||v===undefined?'—':(v>0?'+':'')+v.toFixed(2)+'%';

// ── Navigation ──────────────────────────────────────────────────────────────
function show(view){
  if(!VIEWS[view])view='observatory';
  for(const v of Object.keys(VIEWS))$(v).hidden=v!==view;
  document.querySelectorAll('.lt-nav a').forEach(a=>a.setAttribute('aria-current',String(a.dataset.view===view)));
  $('crumb').textContent=VIEWS[view];C.hideTip();window.scrollTo(0,0);
  if(view==='evidence')loadEvidence();
  // Charts measured while hidden re-render at their visible width.
  requestAnimationFrame(()=>$(view).querySelectorAll('.chart').forEach(c=>c._render&&c._render()));
}
window.addEventListener('hashchange',()=>show(location.hash.slice(1)));
document.addEventListener('keydown',e=>{
  if(e.target.closest('input,select,textarea')||e.metaKey||e.ctrlKey||e.altKey)return;
  const i=['1','2','3','4'].indexOf(e.key);if(i>=0){location.hash=Object.keys(VIEWS)[i];}
});

// ── Theme (browser-local preference) ───────────────────────────────────────
function theme(t){document.documentElement.dataset.theme=t;$('theme').textContent=t==='dark'?'Light':'Dark';$('theme').setAttribute('aria-label','Switch to '+(t==='dark'?'light':'dark')+' mode');try{localStorage.setItem('lt-theme',t);}catch{}document.querySelectorAll('.chart').forEach(c=>c._render&&c._render());}
$('theme').addEventListener('click',()=>theme(document.documentElement.dataset.theme==='dark'?'light':'dark'));

// ── Provider status ────────────────────────────────────────────────────────
async function health(){
  try{const h=await api('/api/health');const b=h.provider.budget;
    $('provider').replaceChildren(node('small','Provider'),node('strong',h.provider.keyConfigured?'CoinGecko Pro · live':'Live provider not configured'),node('span',b?b.usedToday+' / '+b.perDay+' requests today (this instance)':'history from stored observations'));
    $('foot-status').textContent=h.store?'Persistent store · '+h.store.kind+' · payloads '+h.store.payloads:'No persistent store';
  }catch(e){$('provider').replaceChildren(node('small','Provider'),node('strong','Unavailable'),node('span',e.message));}
}

// ── 01 Observatory ─────────────────────────────────────────────────────────
async function observatory(){
  busy('obs-form',true);
  try{
    const d=await api('/api/observatory?network='+encodeURIComponent($('obs-network').value));remember('observatory',d);
    state.pools=d.pools;
    kpis('obs-kpis',[
      ['Pools observed',String(d.universe.pools),d.universe.newPools+' new · '+d.universe.trendingPools+' trending'],
      ['Total reserve',F(d.universe.totalReserveUsd,'usd'),d.universe.reserveKnown+' with known reserve'],
      ['Median reserve',F(d.liquidity.p50,'usd'),'p10 '+F(d.liquidity.p10,'usd')+' · p90 '+F(d.liquidity.p90,'usd')],
      ['Venue HHI',d.venues.hhi===null?'—':d.venues.hhi.toFixed(3),d.venues.hhi>0.25?'concentrated':'distributed'],
      ['Observed at',C.fmtFull(Date.parse(d.observedAt)).slice(11),d.networkName]
    ]);
    C.scatter($('obs-scatter'),{height:300,xLabel:'pool age',yLabel:'reserve (USD)',yUnit:'usd',
      points:d.pools.map(p=>({x:p.ageHours,y:p.reserveUsd,shape:p.source==='trending'?'diamond':'circle',label:p.name,data:p,
        tip:[[null,p.name],['Venue',p.dex],['Age',ago(p.ageHours)],['Reserve',F(p.reserveUsd,'usd')],['24h volume',F(p.volume24hUsd,'usd')],['Turnover',F(p.turnover,'x')],['Buy share',p.buyShare===null?'—':(p.buyShare*100).toFixed(0)+'%'],['Source',p.source]]})),
      onClick:p=>openFingerprint('pool:'+p.data.network+':'+p.data.address)});
    C.vbars($('obs-bands'),{height:300,unit:'x',rows:d.ageBands.map(b=>({label:b.label,value:b.medianTurnover,note:b.pools?'n='+b.pools:'',
      tip:[[null,'Age '+b.label],['Pools',String(b.pools)],['Median turnover',F(b.medianTurnover,'x')],['Median reserve',F(b.medianReserveUsd,'usd')],['Traded last hour',b.activeLastHourPct===null?'—':b.activeLastHourPct.toFixed(0)+'%'],['Median buy share',b.medianBuyShare===null?'—':(b.medianBuyShare*100).toFixed(0)+'%']]}))});
    $('obs-hhi').textContent='Herfindahl index '+(d.venues.hhi??0).toFixed(3)+' · 1.0 = one venue holds all reserve';
    C.hbars($('obs-venues'),{unit:'pct',rows:d.venues.top.map(v=>({label:v.dex,value:v.sharePct/100,tip:[[null,v.dex],['Reserve',F(v.reserveUsd,'usd')],['Share',v.sharePct.toFixed(1)+'%']]}))});
    C.hbars($('obs-liq'),{rows:d.liquidity.bands.map(b=>({label:b.band,value:b.pools}))});
    table('obs-table',[
      {label:'Pool',get:p=>p.name},{label:'Venue',get:p=>p.dex},{label:'Source',get:p=>p.source},
      {label:'Age',num:true,get:p=>ago(p.ageHours)},{label:'Reserve',num:true,get:p=>F(p.reserveUsd,'usd')},
      {label:'24h volume',num:true,get:p=>F(p.volume24hUsd,'usd')},{label:'Turnover',num:true,get:p=>F(p.turnover,'x')},
      {label:'1h',num:true,get:p=>pctTxt(p.change1hPct)},{label:'Buys / sells 24h',num:true,get:p=>p.buys24h===null?'—':p.buys24h+' / '+p.sells24h},
      {label:'FDV ÷ reserve',num:true,get:p=>F(p.fdvToLiquidity,'x')}
    ],d.pools.slice(0,60),{onRow:p=>openFingerprint('pool:'+p.network+':'+p.address)});
    meta('obs-meta',d);
    suggest();
  }catch(e){error('obs-kpis',e);}finally{busy('obs-form',false);health();}
  observatoryHistory();
}

// Persistent observatory history (stored observations only).
const STATE_MARK={active:'● active',dormant:'◐ dormant','activity-unknown':'◌ activity unknown',depleted:'○ depleted',unobserved:'? unobserved'};
async function observatoryHistory(){
  try{
    const d=await api('/api/history/observatory?network='+encodeURIComponent($('obs-network').value||'solana'));
    const c=d.coverage,sv=d.survival;
    kpis('obsh-kpis',[
      ['Stored observations',F(c.observations),c.pools+' pools · last '+d.window.hours+'h'],
      ['Survival cohort',String(sv.cohort),'pools tracked from first observation'],
      ...sv.horizons.map(h=>[h.horizonHours+'h survival',h.survivalPct===null?'—':h.survivalPct.toFixed(0)+'%',h.observed+' observed · '+h.unobserved+' unobserved · '+(h.pending+h['not-mature'])+' pending'])
    ]);
    $('obsh-def').textContent='Survival = '+sv.definitions.survival+' · active share = '+sv.definitions.activeShare+' · unobserved = '+sv.definitions.unobserved+' · activity unknown = '+sv.definitions.activityUnknown;
    table('obsh-survival',[{label:'Horizon',get:h=>h.horizonHours+'h ±'+h.toleranceMinutes+'m'},{label:STATE_MARK.active,num:true,get:h=>String(h.active)},{label:STATE_MARK.dormant,num:true,get:h=>String(h.dormant)},
      {label:STATE_MARK['activity-unknown'],num:true,get:h=>String(h['activity-unknown']??0)},{label:STATE_MARK.depleted,num:true,get:h=>String(h.depleted)},{label:STATE_MARK.unobserved,num:true,get:h=>String(h.unobserved)},{label:'Pending / not mature',num:true,get:h=>(h.pending+h['not-mature'])+''},
      {label:'Survival',num:true,get:h=>h.survivalPct===null?'—':h.survivalPct.toFixed(1)+'% ('+h.denominators.survival.numerator+'/'+h.denominators.survival.denominator+')'},
      {label:'Active share',num:true,get:h=>h.activePct===null?'—':h.activePct.toFixed(1)+'% ('+h.denominators.active.numerator+'/'+h.denominators.active.denominator+')'},{label:'Median reserve change',num:true,get:h=>h.reserveChangePct.median===null?'—':pctTxt(h.reserveChangePct.median)+' (n='+h.reserveChangePct.pools+')'}],sv.horizons);
    const m=d.migration;
    C.line($('obsh-migration'),{height:260,unit:null,gapMs:2*3600000,emptyText:'Fewer than two stored hourly snapshots yet.',
      series:m.dexes.map(dex=>({name:dex,points:m.series.map(x=>[Date.parse(x.hour),x.sharePct[dex]])}))});
    C.vbars($('obsh-dev'),{height:260,unit:'usd',rows:d.development.map(b=>({label:b.ageHours[0]+'–'+b.ageHours[1]+'h',value:b.medianReserveUsd,note:b.observations?'n='+b.observations:'',
      tip:[[null,'Age '+b.ageHours[0]+'–'+b.ageHours[1]+'h'],['Observations',String(b.observations)],['Pools',String(b.pools)],['Median reserve',F(b.medianReserveUsd,'usd')],['Median 24h volume',F(b.medianVolume24hUsd,'usd')],['Traded last hour',b.activePct===null?'—':b.activePct.toFixed(0)+'%']]}))});
    meta('obsh-meta',d);remember('observatory-history',d);
  }catch(e){error('obsh-kpis',e);}
}

// ── 02 Fingerprint ─────────────────────────────────────────────────────────
function suggest(){
  const dl=$('fp-suggest');dl.replaceChildren();
  for(const v of ['coin:nvidia-xstock','coin:tesla-xstock','coin:nvidia-bstocks','coin:solana','coin:bitcoin'])dl.append(Object.assign(document.createElement('option'),{value:v}));
  for(const p of state.pools.slice(0,20)){const o=document.createElement('option');o.value='pool:'+p.network+':'+p.address;o.label=p.name+' · '+p.dex;dl.append(o);}
}
function openFingerprint(ref){location.hash='fingerprint';$('fp-a').value=ref;fingerprint();}
async function fingerprint(){
  const a=$('fp-a').value.trim(),b=$('fp-b').value.trim();if(!a)return;
  busy('fp-form',true);
  try{
    const d=await api('/api/fingerprint?a='+encodeURIComponent(a)+(b?'&b='+encodeURIComponent(b):'')+'&hours='+$('fp-hours').value);remember('fingerprint',d);
    const [A,B]=d.markets;
    const ids=$('fp-ids');ids.replaceChildren();
    d.markets.forEach((m,i)=>{const c=node('div',null,'lt-fp-id s'+(i+1));c.append(node('small',i?'Market B':'Market A'),node('strong',m.label),node('code',m.fingerprintId??'insufficient data'),node('span',(m.kind==='pool'?m.network+' · '+m.venue+' · reserve '+F(m.reserveUsd,'usd'):'aggregate CoinGecko price')+' · '+(m.profile.coverage?m.profile.coverage.candles+' of '+m.profile.coverage.spanHours+' hours, '+m.profile.coverage.missingHours+' missing'+(m.profile.coverage.conflictingHours?', '+m.profile.coverage.conflictingHours+' conflicting excluded':''):'')));ids.append(c);});
    $('fp-price-title').textContent=A.label+(A.kind==='pool'?' · hourly OHLC':' · hourly price');
    $('fp-price-sub').textContent=A.kind==='pool'?'Candles with separate volume pane · crosshair shows OHLCV':'Aggregate price; provider supplies no per-hour OHLC or volume for coins';
    C.candles($('fp-price'),{rows:A.candles,volumeNode:$('fp-volume'),height:320});
    $('fp-volume').hidden=A.kind!=='pool';
    const index=m=>{const first=B?Math.max(A.candles[0][0],B.candles[0][0]):m.candles[0][0];const base=m.candles.find(k=>k[0]>=first);return m.candles.filter(k=>k[0]>=first).map(k=>[k[0],k[4]/base[4]*100]);};
    C.line($('fp-index'),{height:260,unit:null,baseline:100,series:d.markets.map((m,i)=>({name:(i?'B · ':'A · ')+m.label,points:index(m)}))});
    const cmp=d.comparison;
    C.hbars($('fp-dims'),{diverging:true,unit:null,emptyText:'Add Market B to compare dimensions.',rows:cmp?cmp.dimensions.filter(x=>x.scaledDelta!==null).map(x=>({label:x.label,value:x.scaledDelta,tip:[[null,x.label],['A',F(x.a)],['B',F(x.b)],['Scaled Δ',F(x.scaledDelta)]]})):[]});
    $('fp-compare').textContent=cmp?('Return correlation '+F(cmp.returnCorrelation)+' · beta A→B '+F(cmp.betaAtoB)+' · profile similarity '+F(cmp.profileSimilarity)+' · '+cmp.sharedCandles+' shared hours, '+cmp.alignedHours+' aligned returns · dimensions re-measured on shared hours'):'Single market';
    const fmtDim=(k,v)=>v===null||v===undefined?'—':['maxDrawdown','periodReturn','volatility24h','upHourShare'].includes(k)?F(v,'pct'):F(v);
    const rows=d.dimensions.map(x=>({key:x.key,label:x.label,a:A.profile.metrics?.[x.key],b:B?.profile.metrics?.[x.key],scale:x.scale}));
    const liq=[['volumeGini','Hourly volume Gini'],['top10PctHoursVolumeShare','Volume share of busiest 10% hours'],['amihudPerMillionUsd','Amihud illiquidity (|r| per $1M)'],['medianIntrahourRange','Median intrahour range']];
    for(const [k,l] of liq)rows.push({key:k,label:l,a:A.profile.liquidity?.[k],b:B?.profile.liquidity?.[k],scale:null});
    table('fp-table',[{label:'Dimension',get:r=>r.label},{label:'A',num:true,get:r=>fmtDim(r.key,r.a)},...(B?[{label:'B',num:true,get:r=>fmtDim(r.key,r.b)}]:[]),{label:'Scale',num:true,get:r=>r.scale===null?'n/a':String(r.scale)}],rows);
    meta('fp-meta',d);
  }catch(e){error('fp-ids',e);}finally{busy('fp-form',false);health();}
}
let searchTimer;
$('coin-search').addEventListener('input',e=>{
  clearTimeout(searchTimer);const q=e.target.value.trim();if(q.length<2){$('coin-results').replaceChildren();return;}
  searchTimer=setTimeout(async()=>{try{const d=await api('/api/search?q='+encodeURIComponent(q));const ul=$('coin-results');ul.replaceChildren();
    for(const c of d.coins){const li=node('li');const a=node('button',c.name+' ('+c.symbol+')','chip');a.type='button';a.title='Use coin:'+c.id;
      a.addEventListener('click',()=>{const t=$('fp-a').value?$('fp-b'):$('fp-a');t.value='coin:'+c.id;$('dl-coin').value=c.id;});li.append(a);ul.append(li);}
  }catch(err){$('coin-results').replaceChildren(node('li',err.message));}},300);
});

// ── 03 Dislocation ─────────────────────────────────────────────────────────
async function dislocation(){
  busy('dl-form',true);
  try{
    const th=Number($('dl-th').value)||50;
    const d=await api('/api/dislocation?coin='+encodeURIComponent($('dl-coin').value.trim())+'&threshold='+th);remember('dislocation',d);
    const s=d.summary;
    kpis('dl-kpis',[
      [d.name+' reference',d.reference.status==='available'?F(d.referenceUsd,'usd'):'Unavailable',d.reference.status==='available'?'venue-capped weighted median · '+d.reference.distinctVenues+' venues':d.reference.reason],
      ['P10–P90 dispersion',F(s.dispersionP10P90Bps,'bps'),'max |dev| '+F(s.maxAbsDeviationBps,'bps')],
      ['Dislocated venues',String(s.dislocated),F(s.dislocatedVolumeSharePct/100,'pct')+' of eligible volume'],
      ['DEX vs CEX',F(s.cexVsDexBps,'bps'),d.segments.dex.venues+' DEX · '+d.segments.cex.venues+' CEX tickers'],
      ['Cross-chain spread',F(s.crossChainSpreadBps,'bps'),s.comparableChains+' comparable chains']
    ]);
    const elig=d.venues.filter(v=>v.state!=='excluded');
    C.hbars($('dl-venues'),{diverging:true,unit:'bps',threshold:d.thresholdBps,maxRows:30,
      rows:elig.map(v=>({label:v.venue+' · '+v.pair,value:v.deviationBps,cls:v.state==='dislocated'?(v.deviationBps>=0?'pos strong':'neg strong'):undefined,
        tip:[[null,v.venue+' '+v.pair],['Price',F(v.priceUsd,'usd')],['Deviation',F(v.deviationBps,'bps')],['Robust z',F(v.robustZ)],['24h volume',F(v.volume24hUsd,'usd')],['Spread',v.spreadPct===null?'—':v.spreadPct.toFixed(3)+'%'],['State',v.state],['Observed',v.observedAt?C.fmtFull(Date.parse(v.observedAt)):'—']]}))});
    C.hbars($('dl-chains'),{diverging:true,unit:'bps',emptyText:'No chain with a qualifying pool.',rows:d.chains.filter(c=>!c.exclusion).map(c=>({label:c.network,value:c.deviationBps,
      tip:[[null,c.network],['Price',F(c.priceUsd,'usd')],['Deviation',F(c.deviationBps,'bps')],['Qualifying pools',c.qualifyingPools+' of '+c.pools],['Reserve',F(c.reserveUsd,'usd')],['Top pool',c.topPool?.name??'—']]}))});
    const excluded=[...d.venues.filter(v=>v.state==='excluded').map(v=>({what:v.venue+' · '+v.pair,why:v.exclusion})),...d.chains.filter(c=>c.exclusion).map(c=>({what:'chain '+c.network,why:c.exclusion+' (observed '+F(c.priceUsd,'usd')+')'})),...d.missing.map(m=>({what:'chain '+m.network,why:m.reason}))];
    table('dl-excluded',[{label:'Quote',get:r=>r.what},{label:'Reason',get:r=>r.why}],excluded);
    table('dl-table',[{label:'Venue',get:v=>v.venue},{label:'Type',get:v=>v.type.toUpperCase()},{label:'Pair',get:v=>v.pair},{label:'Price',num:true,get:v=>F(v.priceUsd,'usd')},
      {label:'Deviation',num:true,get:v=>F(v.deviationBps,'bps')},{label:'Robust z',num:true,get:v=>F(v.robustZ)},{label:'24h volume',num:true,get:v=>F(v.volume24hUsd,'usd')},
      {label:'Spread',num:true,get:v=>v.spreadPct===null?'—':v.spreadPct.toFixed(3)+'%'},{label:'+2% depth',num:true,get:v=>F(v.depthUp2PctUsd,'usd')},{label:'State',get:v=>{const b=node('span',v.state==='dislocated'?'▲▼ dislocated':v.state==='excluded'?'○ excluded':v.state==='unassessed'?'◌ unassessed':'● aligned','state '+v.state);return b;}}],d.venues);
    meta('dl-meta',d);
    const ref=d.reference;
    $('dl-ref-state').textContent=ref.agreement==='consistent'?'✓ consistent with provider aggregate':ref.agreement==='reference-disagreement'?'⚠ disagrees with provider aggregate':'○ aggregate unavailable';
    const dl=$('dl-ref');dl.replaceChildren();
    for(const [k,v] of [['Method',ref.method],['Weight cap',ref.capSharePct+'% per venue identity'],['Eligible markets',String(ref.eligible)],['Distinct venues',ref.distinctVenues+' (minimum '+ref.requiredVenues+')'],['Largest venue weight',ref.maxVenueSharePct===null?'—':ref.maxVenueSharePct.toFixed(2)+'%'],['Status',ref.status+(ref.reason?' · '+ref.reason:'')],['Reference',F(d.referenceUsd,'usd')],['Provider aggregate',F(ref.aggregateUsd,'usd')],['Agreement',F(ref.agreementBps,'bps')]])dl.append(node('dt',k),node('dd',v));
    const ul=$('dl-rules');ul.replaceChildren();for(const r of ref.rules)ul.append(node('li',r));
    table('dl-class',[{label:'Classification',get:r=>r[0]},{label:'Tickers',num:true,get:r=>String(r[1])}],Object.entries(d.classifications).sort((a,b)=>b[1]-a[1]));
  }catch(e){error('dl-kpis',e);}finally{busy('dl-form',false);health();}
  dislocationHistory($('dl-coin').value.trim());
}
async function dislocationHistory(coin){
  try{
    const th=Number($('dl-th').value)||50;
    const d=await api('/api/history/dislocation?coin='+encodeURIComponent(coin)+'&threshold='+th+'&hours=168');
    const wl=state.store?.watchlist?.coins??[];
    $('dlh-lede').textContent=d.snapshots?d.snapshots+' stored snapshots of '+coin+' from '+C.fmtFull(Date.parse(d.first))+' to '+C.fmtFull(Date.parse(d.last))+'.':coin+' has no stored snapshots'+(wl.length?' (collection watchlist: '+wl.join(', ')+')':'')+'.';
    const s=d.summary;
    kpis('dlh-kpis',[['Snapshots',String(d.snapshots),'last 7 days'],['Median dispersion',F(s.medianDispersionBps,'bps'),'p90 '+F(s.p90DispersionBps,'bps')],
      ['Persistent venues',String(s.persistentVenues),'≥3 consecutive snapshots beyond ±'+d.thresholdBps+' bps'],['Converging venues',String(s.convergingVenues),'AR(1) half-life estimable'],['Anomalies',String(s.anomalies),'robust z or |dev| triggers']]);
    C.line($('dlh-disp'),{height:240,unit:'bps',gapMs:3*3600000,emptyText:'Fewer than two stored snapshots yet.',series:[{name:'P10–P90 dispersion',points:d.dispersion.map(x=>[Date.parse(x.at),x.dispersionBps])},{name:'Max |deviation|',points:d.dispersion.map(x=>[Date.parse(x.at),x.maxAbsBps])}]});
    $('dlh-def').textContent=d.definitions.persistence;
    table('dlh-venues',[{label:'Venue',get:v=>v.venue+' · '+v.pair},{label:'Type',get:v=>v.type.toUpperCase()+' · '+v.classification},{label:'Obs.',num:true,get:v=>v.eligibleObservations+'/'+v.observations},
      {label:'Median dev.',num:true,get:v=>F(v.medianDeviationBps,'bps')},{label:'Longest run',num:true,get:v=>String(v.longestRunSnapshots)},{label:'Half-life',num:true,get:v=>v.halfLifeHours===null?(v.reason||'—'):v.halfLifeHours.toFixed(1)+'h'}],d.venues.slice(0,30));
    table('dlh-anoms',[{label:'Observed',get:a=>C.fmtFull(Date.parse(a.at)).slice(5)},{label:'Venue',get:a=>a.venue+' · '+a.pair},{label:'Deviation',num:true,get:a=>F(a.deviationBps,'bps')},{label:'Trigger',get:a=>a.trigger}],d.anomalies.slice(0,30),
      {onRow:a=>{location.hash='evidence';receipt(a.receiptId);}});
    meta('dlh-meta',d);remember('dislocation-history',d);
  }catch(e){error('dlh-kpis',e);}
}
async function equities(){
  $('eq-load').disabled=true;
  try{
    const d=await api('/api/equities');remember('equities',d);
    kpis('eq-kpis',[['Tokenized stocks',String(d.tokens),d.underlyings+' underlying names'],['Multi-wrapper names',String(d.multiWrapper),'priced by 2+ issuers'],
      ['Median apparent dispersion',F(d.medianDispersionBps,'bps'),'unit ratios unverified · not a dislocation'],['Largest wrapper',d.wrappers[0]?.wrapper??'—',F(d.wrappers[0]?.marketCapUsd,'usd')+' market cap'],['Premium to listing','Unavailable','no authorized equity price source']]);
    const multi=d.items.filter(u=>u.dispersionBps!==null).slice(0,20);
    const detail=u=>{
      $('eq-detail-h').textContent=u.underlying+' wrappers';$('eq-detail-sub').textContent='bps from median wrapper price '+F(u.medianPriceUsd,'usd')+' · '+u.dispersionBasis+' · click a wrapper to measure its venues';
      C.hbars($('eq-detail'),{diverging:true,unit:'bps',rows:u.issues.filter(i=>i.deviationBps!==null&&i.compared).map(i=>({label:i.wrapper+' · '+i.symbol.toUpperCase(),value:i.deviationBps,id:i.id,
        tip:[[null,i.name],['Price',F(i.priceUsd,'usd')],['Deviation',F(i.deviationBps,'bps')],['Market cap',F(i.marketCapUsd,'usd')],['24h volume',F(i.volume24hUsd,'usd')],['Updated',i.lastUpdated?C.fmtFull(Date.parse(i.lastUpdated)):'—']]})),
        onClick:r=>{$('dl-coin').value=r.id;dislocation();window.scrollTo({top:0,behavior:'smooth'});}});
    };
    C.hbars($('eq-chart'),{unit:'bps',rows:multi.map(u=>({label:u.underlying,value:u.dispersionBps,u,tip:[[null,u.underlying],['Wrappers',String(u.pricedWrappers)],['Apparent dispersion',F(u.dispersionBps,'bps')],['Market cap',F(u.marketCapUsd,'usd')],['Volume HHI',F(u.volumeHhi)]]})),onClick:r=>detail(r.u)});
    if(multi[0])detail(multi[0]);
    table('eq-table',[{label:'Underlying',get:u=>u.underlying},{label:'Wrappers',get:u=>u.issues.map(i=>i.wrapper).join(', ')},{label:'Median price',num:true,get:u=>F(u.medianPriceUsd,'usd')},
      {label:'Apparent dispersion',num:true,get:u=>F(u.dispersionBps,'bps')},{label:'Market cap',num:true,get:u=>F(u.marketCapUsd,'usd')},{label:'24h volume',num:true,get:u=>F(u.volume24hUsd,'usd')},{label:'Volume HHI',num:true,get:u=>F(u.volumeHhi)},{label:'Class',get:u=>u.shareClass},
      {label:'Excluded wrappers',get:u=>{const f=u.issues.filter(i=>i.exclusion);return f.length?f.map(i=>(i.compatibility==='unit-mismatch'?'⇄ '+i.symbol.toUpperCase()+' unit ×'+F(i.unitRatio)+' unverified':i.compatibility==='unexplained-divergence'?'⚠ '+i.symbol.toUpperCase()+' unexplained':'○ '+i.symbol.toUpperCase()+' '+i.exclusion)).join(', '):'';}}],d.items.slice(0,40),{onRow:detail});
  }catch(e){error('eq-kpis',e);}finally{$('eq-load').disabled=false;health();}
  try{
    const h=await api('/api/history/equities?hours=168');
    $('eqh-sub').textContent=h.snapshots+' stored snapshots · '+F(h.observations)+' observations · suspicions only, never applied';
    table('eqh-events',[{label:'Wrapper',get:e=>e.id},{label:'Issuer · class',get:e=>e.group},{label:'Between',get:e=>C.fmtFull(Date.parse(e.from)).slice(5)+' → '+C.fmtFull(Date.parse(e.to)).slice(5)},
      {label:'Unit ratio',num:true,get:e=>F(e.unitBefore)+' → '+F(e.unitAfter)},{label:'Interpretation',get:e=>e.interpretation}],h.events);
  }catch(e){$('eqh-sub').textContent='History unavailable: '+e.message;}
}

// ── 04 Evidence ────────────────────────────────────────────────────────────
async function loadStore(){
  try{
    const d=await api('/api/store');state.store=d;const c=d.counts;
    // Verified only when the tail and every gap are authenticated; a consistent
    // chain without that is labelled unverified, never verified.
    const ch=d.chain;
    kpis('ev-store',[['Receipt chain',ch.verified?'✓ verified':ch.ok?'○ tail unverified':'✗ broken',
      ch.verified?ch.checked+' links · tail checkpointed':ch.ok?ch.checked+' links · '+(ch.legacy?ch.legacy.note:ch.tail?.reason??'tail not authenticated'):'at seq '+(ch.brokenAt??'—')+': '+ch.reason],
      ['Receipts',F(c.receipts),c.sealed+' payloads sealed'],['Observations',F(c.pool_obs+c.venue_obs+c.equity_obs),c.pool_obs+' pool · '+c.venue_obs+' venue · '+c.equity_obs+' equity'],
      ['Conflicts',String(c.conflicts),'same key, different content'],['Coverage',c.first_receipt?C.fmtFull(Date.parse(c.first_receipt)).slice(5,16):'—','to '+(c.last_receipt?C.fmtFull(Date.parse(c.last_receipt)).slice(5):'—')]]);
    $('ev-policy').textContent=d.policy;
    table('ev-runs',[{label:'Started',get:r=>C.fmtFull(Date.parse(r.started_at)).slice(5)},{label:'Task',get:r=>r.kind},{label:'Origin',get:r=>r.origin},{label:'Status',get:r=>(r.status==='ok'?'● ':r.status==='failed'?'✗ ':'◐ ')+r.status},
      {label:'Rows',num:true,get:r=>String(r.rows)},{label:'Duplicates',num:true,get:r=>String(r.duplicates)},{label:'Conflicts',num:true,get:r=>String(r.conflicts)},{label:'Error',get:r=>r.error||''}],d.runs);
  }catch(e){error('ev-store',e);}
  try{
    const a=await api('/api/analyses');
    table('ev-analyses',[{label:'Kind',get:x=>x.kind},{label:'Generated',get:x=>C.fmtFull(Date.parse(x.generatedAt)).slice(5)},{label:'Seal',get:x=>node('code',x.seal.slice(0,16)+'…')},{label:'Receipts',num:true,get:x=>String(x.receipts)},
      {label:'Recompute',get:x=>{const b=node('button','Recompute','ghost small');b.type='button';const out=node('span','','recompute');b.addEventListener('click',async ev=>{ev.stopPropagation();b.disabled=true;out.textContent='…';
        try{const r=await api('/api/evidence/recompute/'+x.seal);out.textContent=r.status==='reproduced'?' ✓ reproduced':r.status==='not-reproducible'?' ○ not reproducible: '+r.unavailable[0].reason:' ✗ '+r.status;}catch(err){out.textContent=' ✗ '+err.message;}finally{b.disabled=false;}});
        const w=node('span');w.append(b,out);return w;}}],a.analyses);
  }catch(e){$('ev-analyses').replaceChildren(node('caption','Stored analyses unavailable: '+e.message));}
}
async function loadEvidence(){
  loadStore();
  table('ev-seals',[{label:'Experience',get:s=>s.kind},{label:'Method',get:s=>s.method},{label:'Seal (SHA-256)',get:s=>node('code',s.seal)},{label:'Receipts',num:true,get:s=>String(s.sources.length)},{label:'Generated',get:s=>C.fmtFull(Date.parse(s.generatedAt))}],Object.values(seals),
    {onRow:s=>{const id=s.sources[0]?.id;if(id)receipt(id);}});
  try{
    const d=await api('/api/evidence');$('ev-count').textContent=d.receipts.length+(d.persistent?' most recent stored receipts':' retained this session');
    table('ev-table',[{label:'Seq',num:true,get:r=>r.seq?String(r.seq):'—'},{label:'Received',get:r=>C.fmtFull(Date.parse(r.receivedAt)).slice(5)},{label:'Resource',get:r=>node('code',r.resource.replace('/api/v3',''))},{label:'Bytes',num:true,get:r=>F(r.bytes)},
      {label:'Payload',get:r=>r.payloadState??'memory'},{label:'SHA-256',get:r=>node('code',r.sha256.slice(0,12)+'…')}],d.receipts,{onRow:r=>receipt(r.id)});
  }catch(e){error('ev-count',e);}
}
async function receipt(id){
  try{
    const d=await api('/api/evidence/'+id);const r=d.receipt;
    $('ev-verified').textContent=d.verified===true?'✓ payload hash verified':d.verified===false?'✗ payload verification failed':'○ payload unavailable';$('ev-verified').className=d.verified===true?'ok':d.verified===false?'bad':'';
    const dl=$('ev-receipt');dl.replaceChildren();
    for(const [k,v] of [['Receipt',r.id],['Chain position',r.seq?String(r.seq):'—'],['Chain link',r.chain??'—'],['Provider',r.provider],['Origin',r.origin],['Resource',r.resource],['Requested',r.requestedAt],['Received',r.receivedAt],['HTTP status',String(r.status)],['Bytes',String(r.bytes)],['SHA-256',r.sha256],['Payload',r.payloadState??'in memory'],['Attribution','Powered by CoinGecko']]){dl.append(node('dt',k),node('dd',v));}
    $('ev-payload').textContent=d.payloadExcerpt===null?(d.reason||'Payload unavailable.'):d.payloadExcerpt+(d.truncated?'\n… truncated ('+d.payloadBytes+' bytes total)':'');
  }catch(e){$('ev-payload').textContent='Unavailable: '+e.message;}
}

// ── Boot ───────────────────────────────────────────────────────────────────
async function boot(){
  let saved='dark';try{saved=localStorage.getItem('lt-theme')||'dark';}catch{}theme(saved);
  const nets=await api('/api/networks').catch(()=>({networks:[{id:'solana',name:'Solana'}]}));
  for(const n of nets.networks){const o=document.createElement('option');o.value=n.id;o.textContent=n.name;$('obs-network').append(o);}
  $('obs-form').addEventListener('submit',e=>{e.preventDefault();observatory();});
  $('fp-form').addEventListener('submit',e=>{e.preventDefault();fingerprint();});
  $('dl-form').addEventListener('submit',e=>{e.preventDefault();dislocation();});
  $('eq-load').addEventListener('click',equities);
  $('ev-refresh').addEventListener('click',loadEvidence);
  $('obsh-load').addEventListener('click',observatoryHistory);
  api('/api/store').then(d=>{state.store=d;}).catch(()=>{});
  show(location.hash.slice(1)||'observatory');
  health();
  observatory();
}
boot();
})();
