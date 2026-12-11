// AFTERMARKET Long Tail chart library: dependency-free SVG, right-hand value
// scales, crosshair readouts and hover tooltips. Plots observations only:
// lines break at gaps and missing values are never interpolated.
(function(){
'use strict';
const NS='http://www.w3.org/2000/svg';
const css=name=>getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const el=(tag,attrs={},parent)=>{const n=document.createElementNS(NS,tag);for(const [k,v] of Object.entries(attrs))if(v!==undefined&&v!==null)n.setAttribute(k,v);if(parent)parent.appendChild(n);return n;};
const tip=()=>document.getElementById('tip');
function showTip(html,x,y){const t=tip();t.replaceChildren();for(const [k,v] of html){const row=document.createElement('div');if(k===null){row.className='tip-title';row.textContent=v;}else{const a=document.createElement('span');a.textContent=k;const b=document.createElement('strong');b.textContent=v;row.append(a,b);}t.appendChild(row);}t.hidden=false;const w=t.offsetWidth,h=t.offsetHeight;t.style.left=Math.min(window.innerWidth-w-8,x+14)+'px';t.style.top=Math.max(8,Math.min(window.innerHeight-h-8,y-h-10))+'px';}
function hideTip(){tip().hidden=true;}
const nf=(d=2)=>new Intl.NumberFormat('en-US',{maximumFractionDigits:d});
function fmtNum(v,unit){
  if(v===null||v===undefined||!Number.isFinite(v))return '—';
  const a=Math.abs(v);
  if(unit==='usd'){if(a>=1e9)return '$'+nf(2).format(v/1e9)+'B';if(a>=1e6)return '$'+nf(2).format(v/1e6)+'M';if(a>=1e3)return '$'+nf(1).format(v/1e3)+'k';if(a>=1)return '$'+nf(2).format(v);if(a===0)return '$0';return '$'+v.toPrecision(3);}
  if(unit==='bps')return (v>0?'+':'')+nf(1).format(v)+' bps';
  if(unit==='pct')return nf(1).format(v*100)+'%';
  if(unit==='x')return nf(2).format(v)+'×';
  if(a>=1e6)return nf(2).format(v/1e6)+'M';if(a>=1e3)return nf(1).format(v/1e3)+'k';if(a>=1)return nf(2).format(v);if(a===0)return '0';return v.toPrecision(3);
}
function niceTicks(min,max,count=5){
  if(min===max){min-=1;max+=1;}
  const span=max-min,step0=span/count,mag=10**Math.floor(Math.log10(step0)),err=step0/mag;
  const step=(err>=7.5?10:err>=3.5?5:err>=1.5?2:1)*mag;
  const out=[];for(let v=Math.ceil(min/step)*step;v<=max+step*1e-9;v+=step)out.push(+v.toPrecision(12));
  return out;
}
function logTicks(min,max){const out=[];for(let e=Math.floor(Math.log10(min));e<=Math.ceil(Math.log10(max));e++)out.push(10**e);return out.filter(v=>v>=min/1.0001&&v<=max*1.0001);}
const fmtTime=(t,span)=>{const d=new Date(t);return span>3*86400000?d.toLocaleDateString('en-US',{month:'short',day:'numeric',timeZone:'UTC'}):d.toLocaleTimeString('en-US',{hour:'2-digit',minute:'2-digit',hour12:false,timeZone:'UTC'});};
const fmtFull=t=>new Date(t).toISOString().slice(0,16).replace('T',' ')+' UTC';

function frame(node,{height,padL=8,padR=64,padT=12,padB=26}){
  node.replaceChildren();
  const w=Math.max(260,node.clientWidth||600),h=height||node.clientHeight||260;
  const svg=el('svg',{viewBox:`0 0 ${w} ${h}`,width:w,height:h,class:'lt-svg'},node);
  return {svg,w,h,x0:padL,x1:w-padR,y0:padT,y1:h-padB};
}
function empty(node,msg){node.replaceChildren();const p=document.createElement('p');p.className='chart-empty';p.textContent=msg;node.appendChild(p);}
function remember(node,fn,args){node._render=()=>fn(node,args);if(!node._ro){node._ro=new ResizeObserver(()=>{clearTimeout(node._t);node._t=setTimeout(()=>node._render&&node._render(),80);});node._ro.observe(node);}}

// Time series with right-hand scale, crosshair and last-value tags.
function line(node,args){
  remember(node,line,args);
  const {series,unit,height,gapMs=3600000,baseline=null}=args;
  const all=series.flatMap(s=>s.points.filter(p=>Number.isFinite(p[1])));
  if(all.length<2)return empty(node,args.emptyText||'No observations to plot.');
  const f=frame(node,{height});
  const tmin=Math.min(...all.map(p=>p[0])),tmax=Math.max(...all.map(p=>p[0]));
  let vmin=Math.min(...all.map(p=>p[1])),vmax=Math.max(...all.map(p=>p[1]));
  if(baseline!==null){vmin=Math.min(vmin,baseline);vmax=Math.max(vmax,baseline);}
  const pad=(vmax-vmin)*.06||Math.abs(vmax)*.02||1;vmin-=pad;vmax+=pad;
  const X=t=>f.x0+(t-tmin)/(tmax-tmin||1)*(f.x1-f.x0),Y=v=>f.y1-(v-vmin)/(vmax-vmin)*(f.y1-f.y0);
  const g=el('g',{class:'grid'},f.svg);
  for(const v of niceTicks(vmin,vmax,5)){el('line',{x1:f.x0,x2:f.x1,y1:Y(v),y2:Y(v)},g);el('text',{x:f.x1+8,y:Y(v)+4,class:'axis'},f.svg).textContent=fmtNum(v,unit==='bps'?null:unit);}
  for(const t of niceTicks(tmin,tmax,Math.max(2,Math.floor((f.x1-f.x0)/110))))if(t>=tmin&&t<=tmax){el('line',{x1:X(t),x2:X(t),y1:f.y0,y2:f.y1},g);el('text',{x:X(t),y:f.h-8,class:'axis','text-anchor':'middle'},f.svg).textContent=fmtTime(t,tmax-tmin);}
  if(baseline!==null)el('line',{x1:f.x0,x2:f.x1,y1:Y(baseline),y2:Y(baseline),class:'baseline'},f.svg);
  const used=[];
  series.forEach((s,i)=>{
    let d='';let prev=null;
    for(const [t,v] of s.points){if(!Number.isFinite(v)){prev=null;continue;}d+=(prev===null||t-prev>gapMs?'M':'L')+X(t).toFixed(1)+' '+Y(v).toFixed(1);prev=t;}
    el('path',{d,class:'series',stroke:s.color||css('--c'+(i+1)),fill:'none'},f.svg);
    const last=s.points.filter(p=>Number.isFinite(p[1])).at(-1);
    if(last)used.push({y:Y(last[1]),v:last[1],color:s.color||css('--c'+(i+1))});
  });
  // Last-value tags: sorted by value position and spaced 20px apart so none overlap.
  used.sort((a,b)=>a.y-b.y);
  for(let k=1;k<used.length;k++)if(used[k].y-used[k-1].y<20)used[k].y=used[k-1].y+20;
  const over=used.length?used.at(-1).y-(f.y1+9):0;if(over>0)for(const u of used)u.y-=over;
  for(const u of used){const tg=el('g',{class:'c-tag'},f.svg);el('rect',{x:f.x1+2,y:u.y-9,width:60,height:18,rx:3,fill:u.color},tg);el('text',{x:f.x1+8,y:u.y+4},tg).textContent=fmtNum(u.v,unit==='bps'?null:unit);}
  crosshair(f,node,{tmin,tmax,X,Y,series,unit});
}
function crosshair(f,node,{tmin,tmax,X,series,unit,extra}){
  const v=el('line',{class:'crosshair',y1:f.y0,y2:f.y1,x1:f.x0,x2:f.x0,visibility:'hidden'},f.svg);
  const hit=el('rect',{x:f.x0,y:f.y0,width:f.x1-f.x0,height:f.y1-f.y0,fill:'transparent',class:'hit'},f.svg);
  const times=[...new Set(series.flatMap(s=>s.points.map(p=>p[0])))].sort((a,b)=>a-b);
  const move=e=>{
    const r=f.svg.getBoundingClientRect(),sx=(e.clientX-r.left)*f.w/r.width;
    const t=tmin+(sx-f.x0)/(f.x1-f.x0)*(tmax-tmin);
    let best=times[0];for(const x of times)if(Math.abs(x-t)<Math.abs(best-t))best=x;
    v.setAttribute('x1',X(best));v.setAttribute('x2',X(best));v.setAttribute('visibility','visible');
    const rows=[[null,fmtFull(best)]];
    for(const s of series){const p=s.points.find(p=>p[0]===best);rows.push([s.name,p&&Number.isFinite(p[1])?fmtNum(p[1],unit):'not observed']);}
    if(extra)rows.push(...extra(best));
    showTip(rows,e.clientX,e.clientY);
  };
  hit.addEventListener('pointermove',move);hit.addEventListener('pointerleave',()=>{hideTip();v.setAttribute('visibility','hidden');});
}

// OHLC candles with a separate volume pane (never a second y-axis).
function candles(node,args){
  remember(node,candles,args);
  const {rows,volumeNode,height}=args;
  const ok=rows.filter(k=>[k[1],k[2],k[3],k[4]].every(Number.isFinite));
  if(ok.length<2){if(volumeNode)volumeNode.replaceChildren();return line(node,{...args,series:[{name:'Price',points:rows.map(k=>[k[0],k[4]])}],unit:'usd'});}
  const f=frame(node,{height});
  const tmin=ok[0][0],tmax=ok.at(-1)[0];
  let vmin=Math.min(...ok.map(k=>k[3])),vmax=Math.max(...ok.map(k=>k[2]));const pad=(vmax-vmin)*.05||vmax*.02;vmin-=pad;vmax+=pad;
  const X=t=>f.x0+(t-tmin)/(tmax-tmin||1)*(f.x1-f.x0),Y=v=>f.y1-(v-vmin)/(vmax-vmin)*(f.y1-f.y0);
  const g=el('g',{class:'grid'},f.svg);
  for(const v of niceTicks(vmin,vmax,5)){el('line',{x1:f.x0,x2:f.x1,y1:Y(v),y2:Y(v)},g);el('text',{x:f.x1+8,y:Y(v)+4,class:'axis'},f.svg).textContent=fmtNum(v,'usd');}
  for(const t of niceTicks(tmin,tmax,Math.max(2,Math.floor((f.x1-f.x0)/110))))if(t>=tmin&&t<=tmax)el('text',{x:X(t),y:f.h-8,class:'axis','text-anchor':'middle'},f.svg).textContent=fmtTime(t,tmax-tmin);
  const bw=Math.max(1,(f.x1-f.x0)/ok.length*.62);
  for(const [t,o,h,l,c] of ok){const up=c>=o;const cls=up?'up':'down';el('line',{x1:X(t),x2:X(t),y1:Y(h),y2:Y(l),class:'wick '+cls},f.svg);el('rect',{x:X(t)-bw/2,y:Y(Math.max(o,c)),width:bw,height:Math.max(1,Math.abs(Y(o)-Y(c))),class:'body '+cls},f.svg);}
  const last=ok.at(-1);const tg=el('g',{class:'c-tag'},f.svg);el('rect',{x:f.x1+2,y:Y(last[4])-9,width:60,height:18,rx:3,class:last[4]>=last[1]?'up':'down'},tg);el('text',{x:f.x1+8,y:Y(last[4])+4},tg).textContent=fmtNum(last[4],'usd');
  const byT=new Map(ok.map(k=>[k[0],k]));
  crosshair(f,node,{tmin,tmax,X,Y,series:[{name:'Close',points:ok.map(k=>[k[0],k[4]])}],unit:'usd',extra:t=>{const k=byT.get(t);return k?[['Open',fmtNum(k[1],'usd')],['High',fmtNum(k[2],'usd')],['Low',fmtNum(k[3],'usd')],['Volume',fmtNum(k[5],'usd')]]:[];}});
  if(volumeNode){
    const vf=frame(volumeNode,{height:90,padT:6,padB:6});
    const vols=ok.map(k=>k[5]).filter(Number.isFinite);const vm=Math.max(...vols,1);
    const VY=v=>vf.y1-v/vm*(vf.y1-vf.y0);
    el('text',{x:vf.x1+8,y:vf.y0+10,class:'axis'},vf.svg).textContent=fmtNum(vm,'usd');
    for(const [t,o,,,c,v] of ok)if(Number.isFinite(v))el('rect',{x:X(t)-bw/2,y:VY(v),width:bw,height:Math.max(0,vf.y1-VY(v)),class:'vol '+(c>=o?'up':'down')},vf.svg);
  }
}

// Scatter with optional log axes; shape carries category, not colour alone.
function scatter(node,args){
  remember(node,scatter,args);
  const {points,xLabel,yLabel,xUnit,yUnit,onClick,height}=args;
  const pts=points.filter(p=>Number.isFinite(p.x)&&Number.isFinite(p.y)&&p.x>0&&p.y>0);
  if(pts.length<2)return empty(node,'Too few observations with known age and reserve.');
  const f=frame(node,{height,padL:8,padB:34});
  const lx=Math.log10,xmin=Math.min(...pts.map(p=>p.x))/1.3,xmax=Math.max(...pts.map(p=>p.x))*1.3,ymin=Math.min(...pts.map(p=>p.y))/1.5,ymax=Math.max(...pts.map(p=>p.y))*1.5;
  const X=v=>f.x0+(lx(v)-lx(xmin))/(lx(xmax)-lx(xmin))*(f.x1-f.x0),Y=v=>f.y1-(lx(v)-lx(ymin))/(lx(ymax)-lx(ymin))*(f.y1-f.y0);
  const g=el('g',{class:'grid'},f.svg);
  for(const v of logTicks(ymin,ymax)){el('line',{x1:f.x0,x2:f.x1,y1:Y(v),y2:Y(v)},g);el('text',{x:f.x1+8,y:Y(v)+4,class:'axis'},f.svg).textContent=fmtNum(v,yUnit);}
  for(const v of logTicks(xmin,xmax)){el('line',{x1:X(v),x2:X(v),y1:f.y0,y2:f.y1},g);el('text',{x:X(v),y:f.y1+16,class:'axis','text-anchor':'middle'},f.svg).textContent=v<1?Math.round(v*60)+'m':v<48?v+'h':Math.round(v/24)+'d';}
  el('text',{x:f.x0,y:f.h-4,class:'axis label'},f.svg).textContent=xLabel;
  el('text',{x:f.x1,y:f.y0-2,class:'axis label','text-anchor':'end'},f.svg).textContent=yLabel;
  for(const p of pts){
    const x=X(p.x),y=Y(p.y);const s=p.shape==='diamond'?el('path',{d:`M${x} ${y-6}L${x+6} ${y}L${x} ${y+6}L${x-6} ${y}Z`,class:'dot alt'},f.svg):el('circle',{cx:x,cy:y,r:4.5,class:'dot'},f.svg);
    s.setAttribute('tabindex','0');s.setAttribute('role','button');s.setAttribute('aria-label',p.label);
    const show=e=>showTip(p.tip,e.clientX??x,e.clientY??y);
    s.addEventListener('pointerenter',show);s.addEventListener('pointermove',show);s.addEventListener('pointerleave',hideTip);
    s.addEventListener('focus',()=>{const r=s.getBoundingClientRect();showTip(p.tip,r.right,r.top);});s.addEventListener('blur',hideTip);
    if(onClick){s.addEventListener('click',()=>onClick(p));s.addEventListener('keydown',e=>{if(e.key==='Enter')onClick(p);});}
  }
}

// Horizontal bars; diverging mode puts zero in the middle and marks threshold.
function hbars(node,args){
  remember(node,hbars,args);
  const {rows,unit,diverging,threshold,onClick,maxRows=24}=args;
  const list=rows.filter(r=>Number.isFinite(r.value)).slice(0,maxRows);
  if(!list.length)return empty(node,args.emptyText||'No comparable observations.');
  const rowH=24,labelW=Math.min(190,Math.max(90,(node.clientWidth||600)*.32));
  const f=frame(node,{height:list.length*rowH+34,padL:labelW,padR:88,padT:8,padB:24});
  const ext=Math.max(...list.map(r=>Math.abs(r.value)),threshold||0)*1.08||1;
  const lo=diverging?-ext:0,hi=ext;
  const X=v=>f.x0+(v-lo)/(hi-lo)*(f.x1-f.x0);
  const g=el('g',{class:'grid'},f.svg);
  for(const v of niceTicks(lo,hi,diverging?6:4)){el('line',{x1:X(v),x2:X(v),y1:f.y0,y2:f.y1},g);el('text',{x:X(v),y:f.h-6,class:'axis','text-anchor':'middle'},f.svg).textContent=fmtNum(v,unit==='bps'?null:unit);}
  if(diverging){el('line',{x1:X(0),x2:X(0),y1:f.y0,y2:f.y1,class:'baseline'},f.svg);if(threshold)for(const t of [-threshold,threshold])el('line',{x1:X(t),x2:X(t),y1:f.y0,y2:f.y1,class:'threshold'},f.svg);}
  list.forEach((r,i)=>{
    const y=f.y0+i*rowH+4,h=rowH-8;
    const label=el('text',{x:f.x0-8,y:y+h/2+4,class:'bar-label','text-anchor':'end'},f.svg);label.textContent=r.label.length>28?r.label.slice(0,27)+'…':r.label;
    const a=X(Math.min(0,r.value)),b=X(Math.max(0,r.value));
    const cls='bar '+(r.cls||(diverging?(r.value>=0?'pos':'neg'):'seq'));
    const bar=el('rect',{x:a,y,width:Math.max(1,b-a),height:h,rx:2,class:cls},f.svg);
    const inside=diverging&&r.value<0&&a-70<f.x0;
    el('text',{x:inside?b+6:diverging?(r.value>=0?b+6:a-6):b+6,y:y+h/2+4,class:'bar-value','text-anchor':diverging&&r.value<0&&!inside?'end':'start'},f.svg).textContent=(diverging?(r.value>=0?'▲ ':'▼ '):'')+fmtNum(r.value,unit);
    const hit=el('rect',{x:0,y:y-3,width:f.w,height:rowH,fill:'transparent',class:'hit'+(onClick?' clickable':'')},f.svg);
    hit.addEventListener('pointermove',e=>showTip(r.tip||[[null,r.label],['Value',fmtNum(r.value,unit)]],e.clientX,e.clientY));
    hit.addEventListener('pointerleave',hideTip);
    if(onClick)hit.addEventListener('click',()=>onClick(r));
  });
}

// Vertical bars for ordered categories; null renders as an explicit gap label.
function vbars(node,args){
  remember(node,vbars,args);
  const {rows,unit,height}=args;
  if(!rows.length)return empty(node,'No observations.');
  const f=frame(node,{height,padB:30});
  const vals=rows.map(r=>r.value).filter(Number.isFinite);const vmax=Math.max(...vals,0)*1.1||1;
  const Y=v=>f.y1-v/vmax*(f.y1-f.y0);const slot=(f.x1-f.x0)/rows.length,bw=Math.min(56,slot*.6);
  const g=el('g',{class:'grid'},f.svg);
  for(const v of niceTicks(0,vmax,4)){el('line',{x1:f.x0,x2:f.x1,y1:Y(v),y2:Y(v)},g);el('text',{x:f.x1+8,y:Y(v)+4,class:'axis'},f.svg).textContent=fmtNum(v,unit);}
  rows.forEach((r,i)=>{
    const cx=f.x0+slot*(i+.5);
    el('text',{x:cx,y:f.y1+18,class:'axis','text-anchor':'middle'},f.svg).textContent=r.label;
    if(!Number.isFinite(r.value)){
      // Explicit gap marker: full word when the slot fits it, otherwise a "?" glyph with the word as an accessible title.
      const t=el('text',{x:cx,y:f.y1-6,class:'axis muted','text-anchor':'middle'},f.svg);t.textContent=slot>=78?'unobserved':'?';
      el('title',{},t).textContent='unobserved';
      const hit=el('rect',{x:cx-slot/2,y:f.y0,width:slot,height:f.y1-f.y0,fill:'transparent',class:'hit'},f.svg);
      hit.addEventListener('pointermove',e=>showTip([[null,r.label],['State','unobserved']],e.clientX,e.clientY));hit.addEventListener('pointerleave',hideTip);
      return;}
    el('rect',{x:cx-bw/2,y:Y(r.value),width:bw,height:Math.max(1,f.y1-Y(r.value)),rx:3,class:'bar seq'},f.svg);
    if(r.note)el('text',{x:cx,y:Y(r.value)-6,class:'bar-value','text-anchor':'middle'},f.svg).textContent=r.note;
    const hit=el('rect',{x:cx-slot/2,y:f.y0,width:slot,height:f.y1-f.y0,fill:'transparent',class:'hit'},f.svg);
    hit.addEventListener('pointermove',e=>showTip(r.tip||[[null,r.label],['Value',fmtNum(r.value,unit)]],e.clientX,e.clientY));hit.addEventListener('pointerleave',hideTip);
  });
}

window.LTCharts={line,candles,scatter,hbars,vbars,fmtNum,fmtFull,hideTip};
})();
