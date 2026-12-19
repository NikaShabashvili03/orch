// Browser-side code of the dashboard (vanilla JS). Kept as one string so it ships in any bundle.
// Rule for editing: no backticks and no dollar-brace in here (it lives inside a template string).
export const CLIENT = String.raw`
(function(){
'use strict';
var T=new URLSearchParams(location.search).get('t')||'';
var BT=String.fromCharCode(96);
var $=function(s,r){return (r||document).querySelector(s)};
var esc=function(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})};
function api(p,params){var q=new URLSearchParams(params||{});q.set('t',T);return fetch(p+'?'+q.toString(),{cache:'no-store'}).then(function(r){if(!r.ok)throw new Error(r.status);return r.json()})}
var fmtTok=function(n){n=n||0;return n>=1e6?(n/1e6).toFixed(1)+'M':n>=1e3?(n/1e3).toFixed(n>=1e4?0:1)+'k':String(n)};
var fmtDur=function(ms){var s=Math.round((ms||0)/1000);if(s<60)return s+'s';var m=Math.floor(s/60);if(m<60)return m+'m '+('0'+(s%60)).slice(-2)+'s';return Math.floor(m/60)+'h '+('0'+(m%60)).slice(-2)+'m'};
var fmtDate=function(v){var d=new Date(v);return isNaN(d)?String(v||''):d.toLocaleString([], {month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'})};
var inTime=function(iso){var ms=Date.parse(iso)-Date.now();if(!(ms>0))return 'reset';var m=Math.round(ms/60000);return m<60?'in '+m+'m':m<2880?'in '+Math.floor(m/60)+'h '+(m%60)+'m':'in '+Math.round(m/1440)+'d'};
function agentOf(name){name=String(name||'').toLowerCase();if(/gemini|agy/.test(name))return 'gemini';if(/gpt|codex|luna|openai/.test(name))return 'codex';if(/claude|opus|sonnet|haiku|fable/.test(name))return 'claude';return ''}
var AGC={gemini:'--gemini',codex:'--codex',claude:'--claude'};
var css=function(v){return getComputedStyle(document.documentElement).getPropertyValue(v).trim()};
var agColor=function(a){return css(AGC[agentOf(a)]||'--accent')};
var pill=function(s,label){return '<span class="pill '+esc(s)+'">'+esc(label||s)+'</span>'};
var agTag=function(a,m){var k=agentOf(a)||agentOf(m);return '<span class="ag '+k+'">'+esc(m||a||'-')+'</span>'};

var cur='workflows';
function setTheme(t){document.documentElement.setAttribute('data-theme',t);try{localStorage.setItem('orc-theme',t)}catch(e){}$('#theme').textContent=t==='dark'?'Light':'Dark';if(cur==='vault')drawSoon();if(cur==='stats')loadStats()}
var saved=null;try{saved=localStorage.getItem('orc-theme')}catch(e){}
$('#theme').onclick=function(){setTheme(document.documentElement.getAttribute('data-theme')==='dark'?'light':'dark')};

var loaders={workflows:loadWorkflows,vault:loadVault,stats:loadStats,limits:loadLimits,diffs:loadDiffs};
function show(tab){cur=tab;document.querySelectorAll('nav button').forEach(function(b){b.classList.toggle('on',b.dataset.tab===tab)});document.querySelectorAll('.page,.split').forEach(function(p){p.classList.toggle('on',p.id==='p-'+tab)});try{history.replaceState(null,'','?t='+T+'#'+tab)}catch(e){}loaders[tab]()}
document.querySelectorAll('nav button').forEach(function(b){b.onclick=function(){show(b.dataset.tab)}});

var es=null,debounce={};
function connect(){
  es=new EventSource('/api/events?t='+encodeURIComponent(T));
  es.addEventListener('hello',function(){$('#dot').classList.add('on');$('#livet').textContent='live'});
  es.addEventListener('change',function(e){
    var d={};try{d=JSON.parse(e.data)}catch(x){}
    (d.kinds||[]).forEach(function(k){
      var hit=k==='workflows'?(cur==='workflows'||cur==='diffs'):k==='vault'?cur==='vault':k==='diffs'?cur==='diffs':k==='usage'?(cur==='stats'||cur==='limits'):false;
      if(hit){clearTimeout(debounce[cur]);debounce[cur]=setTimeout(function(){loaders[cur](true)},120)}
    });
    $('#livet').textContent='updated '+new Date().toLocaleTimeString();
  });
  es.onerror=function(){$('#dot').classList.remove('on');$('#livet').textContent='offline'};
}

// ── workflows ──
var wfs=[],wfSel=null,pendingNote=null;
function loadWorkflows(){return api('/api/workflows').then(function(d){wfs=d.workflows;if(!wfSel||!wfs.some(function(w){return w.id===wfSel}))wfSel=wfs[0]&&wfs[0].id;renderWfList();renderWf()}).catch(function(){})}
function renderWfList(){
  var el=$('#wf-list');
  if(!wfs.length){el.innerHTML='<div class="empty">No workflows yet.<br>Run a task in orc.</div>';return}
  el.innerHTML=wfs.map(function(w){var title=w.current?w.task:(w.name||w.task||'(task)');
    return '<div class="item'+(w.id===wfSel?' on':'')+'" data-id="'+esc(w.id)+'"><div class="t">'+esc(title)+'</div><div class="m">'+pill(w.status)+'<span>'+(w.steps||[]).length+' steps</span><span>'+esc(w.current?'current':fmtDate(w.created))+'</span></div></div>'}).join('');
  el.querySelectorAll('.item').forEach(function(i){i.onclick=function(){wfSel=i.dataset.id;renderWfList();renderWf()}});
}
function renderWf(){
  var w=wfs.filter(function(x){return x.id===wfSel})[0],el=$('#wf-detail');
  if(!w){el.innerHTML='<div class="empty">Select a workflow.</div>';return}
  var h='<h2>'+esc(w.task||w.name)+'</h2><div class="mute">'+esc(w.summary||'')+'</div>';
  var kv=[['status',pill(w.status)],['mode',esc(w.mode||'-')],['tokens',fmtTok(w.tokens)]];
  if(w.current){kv.push(['time',fmtDur(w.ms)],['agent calls',w.calls+(w.failedCalls?' ('+w.failedCalls+' failed)':'')],['fix rounds',w.fixRounds])}
  else kv.push(['started',esc(fmtDate(w.created))]);
  h+='<div class="kv">'+kv.map(function(p){return '<div><b>'+p[1]+'</b><span>'+p[0]+'</span></div>'}).join('')+'</div>';
  h+='<h3>Plan</h3><div class="card" style="padding:0"><table><tr><th>#</th><th>Step</th><th>Agent · model</th><th>Status</th></tr>'+(w.steps||[]).map(function(s){
    return '<tr><td class="mono">'+esc(s.id)+'</td><td><b>'+esc(s.title)+'</b>'+(s.summary?'<div class="mute" style="font-size:12.5px">'+esc(s.summary)+'</div>':'')+(s.files&&s.files.length?'<div class="mono mute">'+s.files.map(esc).join(', ')+'</div>':'')+'</td><td>'+agTag(s.agent,s.model||s.agent)+(s.effort?' <span class="mute">· '+esc(s.effort)+'</span>':'')+'</td><td>'+pill(s.status)+'</td></tr>'}).join('')+'</table></div>';
  if(w.byAgent){h+='<h3>By agent</h3><div class="card" style="padding:0"><table><tr><th>Agent</th><th class="n">Calls</th><th class="n">Tokens</th><th class="n">Time</th></tr>'+Object.keys(w.byAgent).map(function(a){var v=w.byAgent[a];return '<tr><td>'+agTag(a,a)+'</td><td class="n">'+v.calls+'</td><td class="n">'+fmtTok(v.tokens)+'</td><td class="n">'+fmtDur(v.ms)+'</td></tr>'}).join('')+'</table></div>'}
  if(w.reviews&&w.reviews.length)h+='<h3>Review / fix rounds</h3><div class="card"><ul>'+w.reviews.map(function(r){return '<li>'+esc(r)+'</li>'}).join('')+'</ul></div>';
  if(w.note)h+='<p class="mute">Vault note: <a href="#" id="opennote" style="color:var(--accent)">'+esc(w.note)+'</a></p>';
  el.innerHTML=h;
  var on=$('#opennote');if(on)on.onclick=function(e){e.preventDefault();pendingNote=w.note+'.md';show('vault')};
}

// ── markdown ──
function inline(s){
  s=esc(s);
  s=s.replace(/\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/g,function(m,t,a){return '<a data-wl="'+t.split('#')[0]+'">'+(a||t)+'</a>'});
  s=s.replace(new RegExp(BT+'([^'+BT+']+)'+BT,'g'),'<code>$1</code>').replace(/\*\*([^*]+)\*\*/g,'<b>$1</b>').replace(/(^|[^*])\*([^*\s][^*]*)\*/g,'$1<i>$2</i>');
  return s;
}
function md(text){
  var fm='',m=/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if(m){text=text.slice(m[0].length);fm='<div class="fm mono">'+esc(m[1]).replace(/\n/g,'<br>')+'</div>'}
  var out=[],lines=text.split(/\r?\n/),i=0,list=false;
  var close=function(){if(list){out.push('</ul>');list=false}};
  while(i<lines.length){
    var l=lines[i];
    if(l.indexOf(BT+BT+BT)===0){close();var code=[];i++;while(i<lines.length&&lines[i].indexOf(BT+BT+BT)!==0){code.push(lines[i]);i++}i++;out.push('<pre><code>'+esc(code.join('\n'))+'</code></pre>');continue}
    var h=/^(#{1,4})\s+(.*)$/.exec(l);
    if(h){close();out.push('<h'+h[1].length+'>'+inline(h[2])+'</h'+h[1].length+'>')}
    else if(/^\s*[-*]\s+/.test(l)){if(!list){out.push('<ul>');list=true}out.push('<li>'+inline(l.replace(/^\s*[-*]\s+/,''))+'</li>')}
    else if(/^>\s?/.test(l)){close();out.push('<blockquote>'+inline(l.replace(/^>\s?/,''))+'</blockquote>')}
    else if(!l.trim()){close()}
    else{close();out.push('<p>'+inline(l)+'</p>')}
    i++;
  }
  close();return fm+out.join('\n');
}

// ── vault graph ──
var G={nodes:[],edges:[],byId:{},sel:null,hover:null,zoom:1,ox:0,oy:0,alpha:1,drag:null,pan:null,moved:false},raf=0;
var TYPE_COL={task:'--accent',knowledge:'--claude',index:'--text',file:'--codex',agent:'--gemini',daily:'--mute',weekly:'--warn'};
function loadVault(){return api('/api/vault/graph').then(function(g){
  var old=G.byId;G.nodes=g.nodes.map(function(n){var o=old[n.id];n.x=o?o.x:(Math.random()-.5)*400;n.y=o?o.y:(Math.random()-.5)*400;n.vx=0;n.vy=0;return n});
  G.byId={};G.nodes.forEach(function(n){G.byId[n.id]=n});
  G.edges=g.edges.map(function(e){return {a:G.byId[e.from],b:G.byId[e.to]}}).filter(function(e){return e.a&&e.b});
  G.sel=G.sel?G.byId[G.sel.id]||null:null;
  G.alpha=old&&Object.keys(old).length?.4:1;$('#gempty').style.display=G.nodes.length?'none':'block';
  if(pendingNote){var p=pendingNote;pendingNote=null;openNote(p)}
  loop();
}).catch(function(){})}
function nodeR(n){return 4+Math.min(10,Math.sqrt(n.degree||0)*2)}
function tick(){
  var N=G.nodes,i,j,a,b,dx,dy,d2,d,f;if(G.alpha<0.005){if(!G.fitted&&G.nodes.length){G.fitted=true;fit()}return false}
  for(i=0;i<N.length;i++){a=N[i];for(j=i+1;j<N.length;j++){b=N[j];dx=a.x-b.x;dy=a.y-b.y;d2=dx*dx+dy*dy+.01;if(d2>90000)continue;f=900/d2*G.alpha;d=Math.sqrt(d2);a.vx+=dx/d*f;a.vy+=dy/d*f;b.vx-=dx/d*f;b.vy-=dy/d*f}}
  G.edges.forEach(function(e){dx=e.b.x-e.a.x;dy=e.b.y-e.a.y;d=Math.sqrt(dx*dx+dy*dy)||1;f=(d-70)*0.02*G.alpha;e.a.vx+=dx/d*f;e.a.vy+=dy/d*f;e.b.vx-=dx/d*f;e.b.vy-=dy/d*f});
  N.forEach(function(n){n.vx-=n.x*0.004*G.alpha;n.vy-=n.y*0.004*G.alpha;if(G.drag===n){n.vx=n.vy=0;return}n.vx*=.82;n.vy*=.82;n.x+=n.vx;n.y+=n.vy});
  G.alpha*=.985;return true;
}
function matches(n){var q=$('#gq').value.trim().toLowerCase();return !!q&&(n.title.toLowerCase().indexOf(q)>=0||n.id.toLowerCase().indexOf(q)>=0)}
function fit(){var c=$("#gc"),W=c.clientWidth,H=c.clientHeight;if(!W||!H)return;var x0=1e9,x1=-1e9,y0=1e9,y1=-1e9;G.nodes.forEach(function(n){x0=Math.min(x0,n.x);x1=Math.max(x1,n.x);y0=Math.min(y0,n.y);y1=Math.max(y1,n.y)});G.zoom=Math.max(.3,Math.min(2.2,Math.min(W/(x1-x0+120),H/(y1-y0+120))));G.ox=-(x0+x1)/2*G.zoom;G.oy=-(y0+y1)/2*G.zoom}
function draw(){
  var c=$('#gc'),x=c.getContext('2d'),W=c.clientWidth,H=c.clientHeight,dpr=window.devicePixelRatio||1;
  if(!W||!H)return;
  if(c.width!==Math.round(W*dpr)||c.height!==Math.round(H*dpr)){c.width=Math.round(W*dpr);c.height=Math.round(H*dpr)}
  x.setTransform(dpr,0,0,dpr,0,0);x.clearRect(0,0,W,H);
  x.translate(W/2+G.ox,H/2+G.oy);x.scale(G.zoom,G.zoom);
  var focus=G.sel||G.hover,nb={};if(focus){nb[focus.id]=1;G.edges.forEach(function(e){if(e.a===focus)nb[e.b.id]=1;if(e.b===focus)nb[e.a.id]=1})}
  x.lineWidth=1/G.zoom;
  var line=css('--line'),acc=css('--accent');
  G.edges.forEach(function(e){var on=focus&&(e.a===focus||e.b===focus);x.strokeStyle=on?acc:line;x.globalAlpha=focus&&!on?.35:1;x.beginPath();x.moveTo(e.a.x,e.a.y);x.lineTo(e.b.x,e.b.y);x.stroke()});
  x.globalAlpha=1;var hasQ=$('#gq').value.trim();
  G.nodes.forEach(function(n){var r=nodeR(n),hit=matches(n);x.globalAlpha=(focus&&!nb[n.id])||(hasQ&&!hit)?.25:1;x.fillStyle=css(TYPE_COL[n.type]||'--mute');x.beginPath();x.arc(n.x,n.y,r,0,7);x.fill();
    if(n===G.sel||hit){x.lineWidth=2/G.zoom;x.strokeStyle=acc;x.stroke()}});
  x.globalAlpha=1;x.fillStyle=css('--text');x.font=(11/Math.max(G.zoom,.6))+'px system-ui';x.textAlign='center';
  G.nodes.forEach(function(n){if(n===G.sel||n===G.hover||(G.zoom>1.1&&(n.degree>2||(focus&&nb[n.id])))||(hasQ&&matches(n))){x.fillText(n.title.slice(0,40),n.x,n.y-nodeR(n)-4/G.zoom)}});
}
function loop(){cancelAnimationFrame(raf);var step=function(){var moving=tick();draw();if(moving||G.drag)raf=requestAnimationFrame(step)};step()}
function drawSoon(){requestAnimationFrame(draw)}
function toWorld(ev){var c=$('#gc'),r=c.getBoundingClientRect();return {x:(ev.clientX-r.left-r.width/2-G.ox)/G.zoom,y:(ev.clientY-r.top-r.height/2-G.oy)/G.zoom}}
function pick(ev){var p=toWorld(ev),best=null,bd=1e9;G.nodes.forEach(function(n){var d=Math.hypot(n.x-p.x,n.y-p.y);if(d<nodeR(n)+4/G.zoom&&d<bd){bd=d;best=n}});return best}
(function(){var c=$('#gc');
  c.onmousedown=function(e){var n=pick(e);G.moved=false;if(n){G.drag=n;G.alpha=Math.max(G.alpha,.3);loop()}else G.pan={x:e.clientX,y:e.clientY,ox:G.ox,oy:G.oy}};
  window.addEventListener('mousemove',function(e){if(cur!=='vault')return;if(G.drag){var p=toWorld(e);G.drag.x=p.x;G.drag.y=p.y;G.moved=true;G.alpha=Math.max(G.alpha,.2)}else if(G.pan){G.ox=G.pan.ox+e.clientX-G.pan.x;G.oy=G.pan.oy+e.clientY-G.pan.y;G.moved=true;draw()}else if(e.target===c){var h=pick(e);if(h!==G.hover){G.hover=h;c.style.cursor=h?'pointer':'default';draw()}}});
  window.addEventListener('mouseup',function(){if(G.drag&&!G.moved){selectNode(G.drag)}G.drag=null;G.pan=null});
  c.onwheel=function(e){e.preventDefault();var f=e.deltaY<0?1.12:1/1.12,z=Math.max(.2,Math.min(5,G.zoom*f)),r=c.getBoundingClientRect(),mx=e.clientX-r.left-r.width/2,my=e.clientY-r.top-r.height/2;G.ox=mx-(mx-G.ox)*(z/G.zoom);G.oy=my-(my-G.oy)*(z/G.zoom);G.zoom=z;draw()};
  window.addEventListener('resize',function(){if(cur==='vault')draw()});
  $('#gq').oninput=function(){draw();searchVault()};
})();
function selectNode(n){G.sel=n;draw();openNote(n.id)}
function openNote(p){return api('/api/vault/note',{path:p}).then(function(d){var el=$('#note');el.innerHTML='<div class="mute mono" style="margin-bottom:8px">'+esc(d.path)+'</div><div class="md">'+md(d.text)+'</div>';el.scrollTop=0;if(G.byId[p]&&G.sel!==G.byId[p]){G.sel=G.byId[p];draw()}
  el.querySelectorAll('a[data-wl]').forEach(function(a){a.onclick=function(){var t=a.dataset.wl.toLowerCase(),hit=G.nodes.filter(function(n){var id=n.id.replace(/\.md$/,'').toLowerCase();return id===t||id.split('/').pop()===t.split('/').pop()})[0];if(hit)selectNode(hit)}})}).catch(function(){$('#note').innerHTML='<div class="empty">Could not open the note.</div>'})}
var sTimer=0;
function searchVault(){clearTimeout(sTimer);sTimer=setTimeout(function(){var q=$('#gq').value.trim(),box=$('#ghits');if(!q){box.style.display='none';return}
  api('/api/vault/search',{q:q}).then(function(d){box.style.display=d.hits.length?'block':'none';box.innerHTML=d.hits.map(function(h){return '<div data-p="'+esc(h.path)+'"><b>'+esc(h.path.replace(/\.md$/,''))+'</b><span class="mute"> :'+h.line+'</span><br><span class="mute">'+esc(h.text.slice(0,110))+'</span></div>'}).join('');
    box.querySelectorAll('div').forEach(function(d){d.onclick=function(){box.style.display='none';var n=G.byId[d.dataset.p];if(n)selectNode(n);else openNote(d.dataset.p)}})})},200)}

// ── stats ──
var statScope='project';
function barChart(rows,opts){
  var W=340,rh=26,H=rows.length*rh+4,max=Math.max.apply(null,rows.map(function(r){return r.v}).concat([1])),s='<svg viewBox="0 0 '+W+' '+H+'" width="100%" role="img">';
  rows.forEach(function(r,i){var y=i*rh+2,w=Math.max(1,(W-215)*r.v/max);s+='<text x="0" y="'+(y+14)+'">'+esc(String(r.key).slice(0,16))+'</text><rect x="112" y="'+y+'" width="'+w+'" height="18" rx="3" fill="'+agColor(r.key)+'"/><text x="'+(156+w)+'" y="'+(y+14)+'" style="fill:var(--text)">'+esc(opts.fmt(r.v))+'</text>'});
  return s+'</svg>';
}
function dayChart(days){
  if(!days.length)return '';var W=620,H=170,P=34,bw=Math.max(6,Math.min(34,(W-P)/days.length-4)),max=Math.max.apply(null,days.map(function(d){return d.in+d.out}).concat([1])),s='<svg viewBox="0 0 '+W+' '+(H+22)+'" width="100%" role="img">';
  s+='<text x="0" y="10">'+fmtTok(max)+'</text><line x1="'+P+'" x2="'+W+'" y1="'+H+'" y2="'+H+'" stroke="'+css('--line')+'"/>';
  days.forEach(function(d,i){var x=P+i*((W-P)/days.length)+2,hi=(H-14)*d.in/max,ho=(H-14)*d.out/max;
    s+='<rect x="'+x+'" y="'+(H-hi)+'" width="'+bw+'" height="'+hi+'" fill="'+css('--accent')+'"><title>'+esc(d.key)+' in '+fmtTok(d.in)+' · '+d.calls+' calls</title></rect><rect x="'+x+'" y="'+(H-hi-ho)+'" width="'+bw+'" height="'+ho+'" fill="'+css('--claude')+'" opacity=".8"><title>'+esc(d.key)+' out '+fmtTok(d.out)+'</title></rect>';
    if(days.length<=14||i%Math.ceil(days.length/10)===0)s+='<text x="'+x+'" y="'+(H+14)+'">'+esc(d.key.slice(5))+'</text>'});
  return s+'</svg><div class="legend"><span><i style="background:var(--accent)"></i>input</span><span><i style="background:var(--claude)"></i>output</span></div>';
}
function loadStats(){return api('/api/stats',{scope:statScope,days:30}).then(function(d){
  var t=d.total,el=$('#p-stats');
  var h='<div style="display:flex;gap:10px;align-items:center;margin-bottom:12px"><h2 style="margin:0">Last '+d.windowDays+' days</h2><select id="scope"><option value="project">this project</option><option value="all">all projects</option></select></div>';
  if(!t.calls){el.innerHTML=h+'<div class="empty">No calls recorded yet.</div>';$('#scope').value=statScope;$('#scope').onchange=function(){statScope=this.value;loadStats()};return}
  var tk=function(r){return {key:r.key,v:r.in+r.out}};
  h+='<div class="kv card" style="gap:34px"><div><b>'+t.calls+'</b><span>calls</span></div><div><b>'+fmtTok(t.in+t.out)+'</b><span>tokens</span></div><div><b>'+fmtTok(t.in)+'</b><span>input</span></div><div><b>'+fmtTok(t.out)+'</b><span>output</span></div><div><b>'+fmtDur(t.ms)+'</b><span>agent time</span></div><div><b>'+t.failed+'</b><span>failed</span></div></div>';
  h+='<div class="card" style="max-width:760px"><h2>Tokens per day</h2>'+dayChart(d.days)+'</div><div class="grid">';
  h+='<div class="card"><h2>Tokens per agent</h2>'+barChart(d.agents.map(tk),{fmt:fmtTok})+'</div>';
  h+='<div class="card"><h2>Tokens per model</h2>'+barChart(d.models.slice(0,10).map(tk),{fmt:fmtTok})+'</div>';
  h+='<div class="card"><h2>Time per agent</h2>'+barChart(d.agents.map(function(r){return {key:r.key,v:r.ms}}),{fmt:fmtDur})+'</div></div>';
  h+='<div class="card" style="padding:0"><table><tr><th>Model</th><th class="n">Calls</th><th class="n">In</th><th class="n">Out</th><th class="n">Cached</th><th class="n">Time</th><th class="n">Failed</th></tr>'+d.models.map(function(r){return '<tr><td>'+agTag(r.key,r.key)+'</td><td class="n">'+r.calls+'</td><td class="n">'+fmtTok(r.in)+'</td><td class="n">'+fmtTok(r.out)+'</td><td class="n">'+fmtTok(r.cached)+'</td><td class="n">'+fmtDur(r.ms)+'</td><td class="n">'+r.failed+'</td></tr>'}).join('')+'</table></div>';
  el.innerHTML=h;$('#scope').value=statScope;$('#scope').onchange=function(){statScope=this.value;loadStats()};
}).catch(function(){})}

// ── limits ──
function loadLimits(){return api('/api/limits').then(function(d){var el=$('#p-limits');
  if(!d.agents.length){el.innerHTML='<div class="empty">No limit data yet. Run /usage in orc to read it from the agents.</div>';return}
  el.innerHTML='<h2>Subscription limits</h2><div class="grid">'+d.agents.map(function(a){
    return '<div class="card"><h2>'+agTag(a.agent,a.agent)+(a.plan?' <span class="mute">· '+esc(a.plan)+'</span>':'')+(a.limitedUntil?' '+pill('failed','limited '+inTime(a.limitedUntil)):'')+'</h2>'+
    (a.windows.length?a.windows.map(function(w){var p=Math.round(w.usedPercent);return '<div style="margin:10px 0"><div style="display:flex;justify-content:space-between"><span>'+esc(w.name)+'</span><span class="mono">'+p+'%</span></div><div class="bar"><i class="'+(p>=90?'hi':p>=70?'mid':'')+'" style="width:'+Math.min(100,p)+'%"></i></div><div class="mute" style="font-size:12px;margin-top:2px">'+(w.stale?'window reset':w.resetsAt?'resets '+inTime(w.resetsAt)+' · '+esc(fmtDate(w.resetsAt)):'')+'</div></div>'}).join(''):'<div class="mute">no windows reported</div>')+
    '<div class="mute" style="font-size:12px">updated '+(a.updated?esc(fmtDate(a.updated)):'never')+'</div></div>'}).join('')+'</div>';
}).catch(function(){})}

// ── diffs ──
var dif={tasks:[],sel:null,stage:null,file:null};
function loadDiffs(){return api('/api/diffs').then(function(d){dif.tasks=d.tasks;if(dif.sel==null||dif.sel>=dif.tasks.length)dif.sel=0;renderDiffList();selectStage(dif.stage||'all')}).catch(function(){})}
function renderDiffList(){var el=$('#df-list');if(!dif.tasks.length){el.innerHTML='<div class="empty">No checkpoints yet.</div>';$('#df-detail').innerHTML='';return}
  el.innerHTML=dif.tasks.map(function(t,i){return '<div class="item'+(i===dif.sel?' on':'')+'" data-i="'+i+'"><div class="t">'+esc(t.title)+'</div><div class="m"><span>'+esc(fmtDate(t.time))+'</span><span>'+t.stages.length+' stages</span></div></div>'}).join('');
  el.querySelectorAll('.item').forEach(function(i){i.onclick=function(){dif.sel=+i.dataset.i;dif.stage='all';dif.file=null;renderDiffList();selectStage('all')}})}
function stagesOf(t){return [{label:'whole task',from:t.base,to:t.head,key:'all'}].concat(t.stages.map(function(s,i){return {label:s.label,from:s.from,to:s.to,key:'s'+i}}))}
function selectStage(key){var t=dif.tasks[dif.sel];if(!t)return;dif.stage=key;var st=stagesOf(t),s=st.filter(function(x){return x.key===key})[0]||st[0];
  var el=$('#df-detail');el.innerHTML='<div class="tabs2">'+st.map(function(x){return '<button data-k="'+x.key+'" class="'+(x.key===s.key?'on':'')+'">'+esc(x.label)+'</button>'}).join('')+'</div><div id="df-files"></div><div id="df-text"></div>';
  el.querySelectorAll('.tabs2 button').forEach(function(b){b.onclick=function(){dif.file=null;selectStage(b.dataset.k)}});
  api('/api/diff/files',{from:s.from,to:s.to}).then(function(d){var f=$('#df-files');if(!d.files.length){f.innerHTML='<div class="empty">No file changes.</div>';return}
    f.innerHTML=d.files.map(function(x){return '<div class="frow"><span class="pill">'+esc(x.status)+'</span><span class="mono" style="flex:1">'+esc(x.file)+'</span><span class="add mono">+'+x.added+'</span><span class="del mono">-'+x.deleted+'</span></div>'}).join('');
    var rows=f.querySelectorAll('.frow');
    rows.forEach(function(r,i){r.onclick=function(){rows.forEach(function(q){q.classList.remove('on')});r.classList.add('on');showDiff(s,d.files[i])}});
    var k=d.files.filter(function(x){return x.file===dif.file})[0]||d.files[0];rows[d.files.indexOf(k)].click()})}
function showDiff(s,f){dif.file=f.file;if(f.binary){$('#df-text').innerHTML='<div class="mute">binary file</div>';return}
  api('/api/diff/text',{from:s.from,to:s.to,file:f.file}).then(function(d){$('#df-text').innerHTML='<div class="diff">'+d.text.split('\n').map(function(l){var c=/^(diff |index |--- |\+\+\+ )/.test(l)?'f':l[0]==='@'?'h':l[0]==='+'?'a':l[0]==='-'?'d':'';return '<div class="'+c+'">'+esc(l)+'</div>'}).join('')+'</div>'})}

// ── boot ──
setTheme(new URLSearchParams(location.search).get('theme')||saved||(matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'));
api('/api/info').then(function(i){$('#proj').textContent=i.cwd}).catch(function(){$('#proj').textContent='token rejected'});
connect();
window.addEventListener('hashchange',function(){var h=location.hash.slice(1);if(loaders[h]&&h!==cur)show(h)});
var first=(location.hash||'').slice(1);show(loaders[first]?first:'workflows');
})();
`;
