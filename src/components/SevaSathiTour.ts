import atlas0 from '../assets/moogdy-motion-0.webp';
import atlas1 from '../assets/moogdy-motion-1.webp';
import atlas2 from '../assets/moogdy-motion-2.webp';
import atlas3 from '../assets/moogdy-motion-3.webp';
import './sevaSathiTour.css';
import { startMoogdyPieAssembly, warmMoogdyPie } from './MoogdyPieAssembly';

// The existing public-home mount point is retained; the guide makes no API or data changes.
const INTRO_KEY = 'cisf-moogdy-intro-v1';
const PAUSE_KEY = 'cisf-moogdy-pause-v1';
const CLIPS = ['walk0','walk1','walk2','walk3','walk4','walk5','walk6','walk7','idle','wave','point','pointleft','climb','climbup','recover','drop'] as const;
type Clip = typeof CLIPS[number];
type Point = { x: number; y: number };
type Motion = { from: Point; to: Point; clip: Clip; elapsed: number; duration: number; done: () => void; ropeX?: number };
type Stop = { key: string; title: string; message: string };
const STOPS: Stop[] = [
  { key: 'developer', title: 'Meet the developer', message: 'Designed and developed by ASI/Min Pawan Kumar Choubey.' },
  { key: 'updated', title: 'Medical data updated', message: 'See when the medical register was last updated.' },
  { key: 'chart', title: 'Build the claim chart', message: 'See the current claim distribution.' },
  { key: 'claim', title: 'Check your medical claim', message: 'Tap Check Claim Status to track your claim. No login required.' },
  { key: 'form', title: 'Download medical claim form', message: 'Get your medical claim form as a free PDF right here.' },
  { key: 'help', title: 'Need a little help?', message: 'Use the User Guide or contact Helpline & Support.' },
];
const clamp = (v: number, low: number, high: number) => Math.max(low, Math.min(v, Math.max(low, high)));
const ease = (v: number) => v * v * (3 - 2 * v);
const mix = (a: number, b: number, f: number) => a + (b - a) * f;
const make = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string) => {
  const el = document.createElement(tag); el.className = cls; return el;
};
const sessionGet = (key: string) => { try { return sessionStorage.getItem(key); } catch { return null; } };
const sessionSet = (key: string, value: string) => { try { sessionStorage.setItem(key, value); } catch { /* private browsing */ } };
let introSeen = false;

export function mountSevaSathiTour(root: HTMLElement): () => void {
  const layer = make('div', 'ss-tour-layer');
  layer.setAttribute('data-seva-sathi-layer', '');
  layer.setAttribute('data-moogdy', '3d');
  const rope = make('div', 'ss-tour-rope');
  const ring = make('div', 'ss-tour-ring');
  const figure = make('div', 'ss-tour-figure');
  const canvas = make('canvas', 'ss-tour-avatar');
  canvas.width = 128; canvas.height = 138;
  figure.setAttribute('aria-hidden', 'true');
  const effort = make('span', 'ss-tour-effort');
  const nameplate = make('span', 'ss-tour-nameplate');
  nameplate.textContent = 'Moogdy';
  figure.append(canvas, effort, nameplate);
  const bubble = make('div', 'ss-tour-bubble');
  bubble.setAttribute('role', 'status'); bubble.setAttribute('aria-live', 'polite');
  const title = make('strong', 'ss-tour-title');
  const message = make('span', 'ss-tour-message');
  bubble.append(title, message);
  const control = make('button', 'ss-tour-control');
  control.type = 'button';
  const ns = 'http://www.w3.org/2000/svg';
  const arrowSvg = document.createElementNS(ns, 'svg');
  arrowSvg.setAttribute('class','ss-tour-arrow'); arrowSvg.setAttribute('aria-hidden','true');
  const arrow = document.createElementNS(ns,'path');
  arrow.setAttribute('fill','none'); arrow.setAttribute('stroke','#eab52e'); arrow.setAttribute('stroke-width','3');
  arrow.setAttribute('stroke-linecap','round');
  const arrowHead = document.createElementNS(ns,'path'); arrowHead.setAttribute('fill','#eab52e');
  arrowSvg.append(arrow, arrowHead);
  layer.append(rope,ring,arrowSvg,figure,bubble,control);
  document.body.append(layer);

  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const ctx = canvas.getContext('2d', { alpha: true });
  if (!ctx) { layer.remove(); return () => {}; }
  // Sprite sheets are local transparent WebP renders of the approved articulated 3D model.
  // Decode them once; the browser does not run a heavyweight WebGL renderer or replay the mock page GIF.
  const sheets = [atlas0,atlas1,atlas2,atlas3].map(url => { const img = new Image(); img.decoding='async'; img.src=url; return img; });
  warmMoogdyPie();
  let pieTried=false, pieCancel:(()=>void)|null=null;
  let disposed = false, paused = reduced.matches || sessionGet(PAUSE_KEY)==='1';
  let interrupted = false, guided = !introSeen && sessionGet(INTRO_KEY)!=='1';
  let step = 0, patrolCounter = 0, visibleCounter = 0;
  let raf = 0, last = 0, wait = 0, busyUntil = 0, ownScrollUntil = 0;
  let motion: Motion | null = null, next: (()=>void) | null = null;
  let focusTarget: HTMLElement | null = null, activeClip: Clip = 'idle', phase = 0;
  let frameKey = '', dimensions = { w: 126, h: 136 };
  let pos: Point = { x: Math.min(160, innerWidth*.25), y: Math.min(205, innerHeight*.42) };
  const bounds = () => {
    dimensions = { w: innerWidth < 600 ? 88 : 126, h: innerWidth < 600 ? 95 : 136 };
    figure.style.width = dimensions.w+'px'; figure.style.height = dimensions.h+'px';
  };
  const safe = (p: Point): Point => ({
    x: clamp(p.x, dimensions.w*.5+5, innerWidth-dimensions.w*.5-5),
    y: clamp(p.y, dimensions.h+5, innerHeight-46),
  });
  const place = () => {
    pos=safe(pos); figure.style.transform = 'translate3d('+Math.round(pos.x-dimensions.w/2)+'px,'+Math.round(pos.y-dimensions.h)+'px,0)';
  };
  const draw = (clip: Clip, cycle: number) => {
    const id = CLIPS.indexOf(clip), row = id%4, col = Math.floor(((cycle%1+1)%1)*12)%12;
    const pic = sheets[Math.floor(id/4)];
    if (!pic.complete || !pic.naturalWidth) {
      if (clip!=='idle' && sheets[2].complete && sheets[2].naturalWidth) draw('idle',0);
      return;
    }
    const key=clip+':'+col;
    if (key===frameKey) return;
    frameKey=key;
    ctx.clearRect(0,0,128,138);
    ctx.drawImage(pic,col*128,row*138,128,138,0,0,128,138);
    figure.classList.add('ss-tour-ready');
    figure.dataset.motion=clip;
  };
  const clearHint = () => {
    layer.classList.remove('ss-tour-settled');
    focusTarget=null; title.textContent=''; message.textContent='';ring.hidden=true;arrowSvg.style.display='none';
    arrow.setAttribute('d',''); arrowHead.setAttribute('d','');
  };
  const showEffort = (s:string) => { effort.textContent=s; effort.hidden=!s; };
  const hideRope = () => { rope.hidden=true; showEffort(''); };
  const updateControl = () => {
    control.textContent = paused ? '▶ Moogdy · Resume' : 'Ⅱ Moogdy · Pause';
    control.setAttribute('aria-label',paused?'Resume Moogdy tour guide':'Pause Moogdy tour guide');
    control.setAttribute('aria-pressed',String(paused));
  };
  const targetFor = (stop: Stop): HTMLElement | null => {
    if(stop.key!=='help') return root.querySelector<HTMLElement>('[data-seva-sathi="'+stop.key+'"]');
    const options = Array.from(root.querySelectorAll<HTMLElement>('button,a'));
    return options.find(e=>e.textContent?.trim().startsWith('Helpline & Support')) ||
      options.find(e=>e.textContent?.trim()==='User Guide') || null;
  };
  const visible = (el: HTMLElement | null): el is HTMLElement => {
    if(!el?.isConnected) return false;
    const r=el.getBoundingClientRect();
    return r.width>0 && r.height>0 && r.top>=5 && r.bottom<=innerHeight-40 && r.left>=0 && r.right<=innerWidth;
  };
  const anchor = (el: HTMLElement): Point => {
    const r=el.getBoundingClientRect(), w=dimensions.w, h=dimensions.h;
    // Prefer standing beside the target; for full-width mobile buttons, stand above it.
    if(r.left > w+16) return safe({x:r.left-w*.47-12,y:r.bottom+6});
    if(innerWidth-r.right > w+16) return safe({x:r.right+w*.47+12,y:r.bottom+6});
    if(r.top > h+30) return safe({x:r.left + w*.55,y:r.top-16});
    return safe({x:r.left+w*.55,y:r.bottom+h+12});
  };
  const layoutHint = () => {
    const r = focusTarget && visible(focusTarget) ? focusTarget.getBoundingClientRect() : null;
    const vw=innerWidth,vh=innerHeight,w=Math.min(vw-24,vw<600?218:270);
    bubble.style.width=w+'px';
    const h=bubble.offsetHeight || 100, fh=dimensions.h;
    const points=[
      {x:pos.x+dimensions.w*.30+10,y:pos.y-fh*.88},
      {x:pos.x-dimensions.w*.30-w-10,y:pos.y-fh*.88},
      {x:pos.x-w/2,y:pos.y-fh-h-12},
      {x:pos.x-w/2,y:pos.y+8},
    ].map(p=>({x:clamp(p.x,12,vw-w-12),y:clamp(p.y,8,vh-h-50)}));
    const overlap = (p:Point,q:{left:number;top:number;right:number;bottom:number})=>
      Math.max(0,Math.min(p.x+w,q.right)-Math.max(p.x,q.left))*Math.max(0,Math.min(p.y+h,q.bottom)-Math.max(p.y,q.top));
    const f={left:pos.x-dimensions.w*.29,right:pos.x+dimensions.w*.29,top:pos.y-fh*.87,bottom:pos.y-10};
    points.sort((a,b)=>(overlap(a,f)+(r?overlap(a,r)*4:0))-(overlap(b,f)+(r?overlap(b,r)*4:0)));
    const p=points[0];
    bubble.style.transform='translate3d('+Math.round(p.x)+'px,'+Math.round(p.y)+'px,0)';
    if(!r){ring.hidden=true;arrowSvg.style.display='none';return;}
    ring.hidden=false;
    Object.assign(ring.style,{left:Math.max(2,r.left-3)+'px',top:Math.max(2,r.top-3)+'px',width:Math.min(vw-4,r.width+6)+'px',height:r.height+6+'px'});
    const tx=clamp(r.left+r.width*.5,12,vw-12), ty=p.y+h/2<r.top?r.top-5:r.bottom+5;
    const sx=clamp(tx,p.x+10,p.x+w-10),sy=ty>p.y+h/2?p.y+h:p.y;
    const dx=tx-sx,dy=ty-sy,len=Math.hypot(dx,dy);
    if(len<14){arrowSvg.style.display='none';return;}
    arrowSvg.style.display='block';
    arrow.setAttribute('d','M'+sx+' '+sy+' Q'+sx+' '+((sy+ty)/2)+' '+tx+' '+ty);
    const ax=tx-9*dx/len,ay=ty-9*dy/len,bx=4*dy/len,by=-4*dx/len;
    arrowHead.setAttribute('d','M'+tx+' '+ty+' L'+(ax+bx)+' '+(ay+by)+' L'+(ax-bx)+' '+(ay-by)+' Z');
  };
  const hold = (ms:number, done:()=>void) => { wait=ms; next=done; };
  const hint = (heading:string, text:string, target:HTMLElement|null, done:()=>void, duration=3900) => {
    motion=null; hideRope(); focusTarget=target; title.textContent=heading; message.textContent=text;
    layer.classList.add('ss-tour-settled'); layoutHint();
    activeClip=target && target.getBoundingClientRect().left+target.getBoundingClientRect().width/2<pos.x?'pointleft':'point';
    hold(duration,done);
  };
  const direction = (dx:number,dy:number): Clip => {
    const angle=Math.atan2(dx,dy);
    return CLIPS[(Math.round(angle/(Math.PI/4))+8)%8];
  };
  const move = (to:Point, done:()=>void, clip?:Clip, ropeX?:number) => {
    clearHint();
    const end=safe(to),dx=end.x-pos.x,dy=end.y-pos.y,dist=Math.hypot(dx,dy);
    const c=clip || direction(dx,dy);
    if(dist<5 && !clip){done();return;}
    const duration=reduced.matches?140:c==='drop'||c==='recover'?690:clamp(dist/(c.startsWith('climb') ? .10 : innerWidth<600 ? .10 : .15),680,4600);
    if(c.startsWith('climb') && ropeX!==undefined && !reduced.matches){
      rope.hidden=false;rope.style.left=ropeX+'px';rope.style.top=Math.max(8,Math.min(pos.y,end.y)-dimensions.h-12)+'px';
      rope.style.height=Math.max(42,Math.abs(dy)+dimensions.h+14)+'px';
      showEffort(c==='climb'?'Phew! Down we go!':'Back on patrol!');
    }else{hideRope();if(c==='recover')showEffort('Oops!');if(c==='drop')showEffort('Whoa!');}
    motion={from:{...pos},to:end,clip:c,elapsed:0,duration,done,ropeX};
    activeClip=c;phase=0;next=null;wait=0;
  };
  const stopPie = () => {
    const cancel=pieCancel;pieCancel=null;
    if(cancel)cancel();
    figure.style.visibility='';
  };
  const visit = (stop:Stop, el:HTMLElement, done:()=>void) => {
    if(stop.key==='chart'){
      if(pieTried||reduced.matches||!visible(el)){done();return;}
      move(anchor(el),()=>{
        if(!visible(el)||!el.dataset.moogdyPie){done();return;}
        clearHint();hideRope();
        const cancel=startMoogdyPieAssembly(el,()=>{
          pieCancel=null;figure.style.visibility='';activeClip='idle';done();
        });
        if(!cancel){pieTried=true;done();return;}
        pieTried=true;pieCancel=cancel;figure.style.visibility='hidden';activeClip='idle';
      });
      return;
    }
    const finish=()=>{
      hideRope();
      if(visible(el)) hint(stop.title,stop.message,el,done); else done();
    };
    if(stop.key==='claim'&&!reduced.matches&&innerHeight>340){
      // Reach the dashboard ledge, descend the visible rope using independent grips and boot poses,
      // then dismount with bent knees before approaching the real claim control.
      const rx=innerWidth-dimensions.w*.25-5, cx=rx-dimensions.w*.24;
      const top=safe({x:cx,y:Math.max(dimensions.h+22,innerHeight*.30)});
      const bottom=safe({x:cx,y:Math.max(top.y+90,Math.min(innerHeight-76,anchor(el).y+65))});
      move(top,()=>move(bottom,()=>move(safe({x:bottom.x-dimensions.w*.36,y:bottom.y}),()=>move(anchor(el),finish),'drop'),'climb',rx));
    }else move(anchor(el),finish);
  };
  const patrol = () => {
    guided=false;
    const found=STOPS.filter(stop=>stop.key!=='chart'||(!pieTried&&!reduced.matches)).map(stop=>({stop,el:targetFor(stop)})).filter(x=>visible(x.el));
    const chartStop=found.find(item=>item.stop.key==='chart');
    if(chartStop){visit(chartStop.stop,chartStop.el!,patrol);return;}
    // Patrol remains active after the guided tour, including on smaller viewports.
    // Do not impose repeated page scrolling; use the page sections the visitor is currently viewing.
    const patrolTurn=patrolCounter++;
    if(found.length && (patrolTurn%3===0)){
      const item=found[visibleCounter++%found.length];
      visit(item.stop,item.el!,patrol);return;
    }
    const right=pos.x<innerWidth*.52;
    const rx=right?innerWidth-dimensions.w*.25-5:14+dimensions.w*.52;
    const end=safe({x:right?innerWidth-dimensions.w*.64:dimensions.w*.64,y:innerHeight*(patrolCounter%2?.73:.36)});
    if(!reduced.matches && patrolCounter%6===2 && innerHeight>380 && right){
      const cx=rx-dimensions.w*.24, start=safe({x:cx,y:innerHeight*.72}), top=safe({x:cx,y:innerHeight*.30});
      move(start,()=>move(top,()=>{hideRope();hold(700,patrol);},'climbup',rx));return;
    }
    move(end,()=>{
      if(!reduced.matches && patrolCounter%5===2){
        move(safe({x:pos.x+(right?-24:24),y:pos.y}),()=>{hideRope();hold(850,patrol);},'recover');
      }else{activeClip='idle';hold(900,patrol);}
    });
  };
  const guideNext = () => {
    clearHint();
    if(!guided || step>=STOPS.length){guided=false;patrol();return;}
    const stop=STOPS[step++],el=targetFor(stop);
    if(!el?.isConnected||(stop.key==='chart'&&(pieTried||reduced.matches))){guideNext();return;}
    if(visible(el)){visit(stop,el,guideNext);return;}
    if(interrupted||reduced.matches){guideNext();return;}
    // This one-time tour may bring the next section into view only while the visitor is idle.
    // Any actual input aborts auto-scroll and switches to non-disruptive visible-area patrol.
    ownScrollUntil=performance.now()+1050;
    el.scrollIntoView({behavior:'smooth',block:'center',inline:'nearest'});
    activeClip='idle';
    hold(850,()=>{ownScrollUntil=0;if(visible(el))visit(stop,el,guideNext);else guideNext();});
  };
  const begin = () => {
    clearHint();hideRope();motion=null;next=null;wait=0;
    if(guided && !introSeen && sessionGet(INTRO_KEY)!=='1'){
      introSeen=true;sessionSet(INTRO_KEY,'1');
      hint("Hi, I'm Moogdy!","I'm tour guide for this page. Come with me!",null,guideNext,3700);
      activeClip='wave';
    }else if(guided) guideNext(); else patrol();
  };
  const stopAutoScroll=()=>{
    if(ownScrollUntil){ownScrollUntil=0;window.scrollTo({top:scrollY,left:scrollX,behavior:'auto'});}
  };
  const interrupt=()=>{
    if(paused||disposed)return;
    stopPie();
    interrupted=true; guided=false; busyUntil=performance.now()+3200;
    stopAutoScroll(); motion=null; next=null; wait=0;clearHint();hideRope();activeClip='idle';
  };
  const onInput=(event:Event)=>{
    if(event.target instanceof Node && control.contains(event.target))return;
    interrupt();
  };
  const onKey=(event:KeyboardEvent)=>{
    if(event.key==='Escape'&&!paused){togglePause();return;}
    if(['Tab','Enter',' ','ArrowDown','ArrowUp','PageDown','PageUp','Home','End'].includes(event.key)||event.key.length===1)onInput(event);
  };
  const onScroll=()=>{
    if(performance.now()<ownScrollUntil)return;
    interrupt();
  };
  const onResize=()=>{
    bounds();place(); if(paused){draw('idle',0);return;}
    interrupt();
  };
  const tick=(time:number)=>{
    raf=0;if(disposed||paused||document.hidden)return;
    const dt=last?Math.min(80,Math.max(0,time-last)):0;last=time;
    if(pieCancel){raf=requestAnimationFrame(tick);return;}
    if(time<busyUntil){
      draw('idle',0);place();raf=requestAnimationFrame(tick);return;
    }
    if(busyUntil){busyUntil=0;patrol();}
    if(motion){
      const m=motion;m.elapsed+=dt;const u=clamp(m.elapsed/m.duration,0,1),e=ease(u);
      pos={x:mix(m.from.x,m.to.x,e),y:mix(m.from.y,m.to.y,e)};
      phase=m.clip==='drop'||m.clip==='recover'?Math.min(.99,u):e*Math.hypot(m.to.x-m.from.x,m.to.y-m.from.y)/(dimensions.h*.37);
      activeClip=m.clip;place();draw(activeClip,reduced.matches?0:phase);
      if(u>=1){motion=null;hideRope();activeClip='idle';m.done();}
    }else{
      phase+=dt/(activeClip==='wave'?1250:2000);draw(activeClip,reduced.matches?0:phase);
      if(focusTarget&&!visible(focusTarget))clearHint();
      if(wait>0){wait-=dt;if(wait<=0&&next){const cb=next;next=null;cb();}}
      else if(!next){patrol();}
    }
    raf=requestAnimationFrame(tick);
  };
  const startFrame=()=>{if(!raf&&!paused&&!document.hidden&&!disposed){last=0;raf=requestAnimationFrame(tick);}};
  const togglePause=()=>{
    paused=!paused;sessionSet(PAUSE_KEY,paused?'1':'0');updateControl();
    if(paused){stopPie();cancelAnimationFrame(raf);raf=0;stopAutoScroll();motion=null;next=null;wait=0;clearHint();hideRope();draw('idle',0);}
    else{busyUntil=0;begin();startFrame();}
  };
  const onVisibility=()=>{
    if(document.hidden){stopPie();cancelAnimationFrame(raf);raf=0;last=0;stopAutoScroll();}
    else{last=0;startFrame();}
  };
  const onPreference=()=>{if(reduced.matches&&!paused)togglePause();};
  control.addEventListener('click',togglePause);
  window.addEventListener('pointerdown',onInput,{capture:true,passive:true});
  window.addEventListener('touchstart',onInput,{capture:true,passive:true});
  window.addEventListener('wheel',onInput,{capture:true,passive:true});
  window.addEventListener('keydown',onKey);
  window.addEventListener('scroll',onScroll,{passive:true});
  window.addEventListener('resize',onResize,{passive:true});
  document.addEventListener('visibilitychange',onVisibility);
  reduced.addEventListener('change',onPreference);
  bounds();place();hideRope();updateControl();
  // Do not begin moving until the idle atlas is decoded; on failure keep the existing portal usable.
  const ready=()=>{if(disposed)return;draw('idle',0);if(!paused){begin();startFrame();}};
  let loaded=false;const loadOnce=()=>{if(!loaded){loaded=true;ready();}};
  sheets[2].addEventListener('load',loadOnce,{once:true});
  if(sheets[2].complete&&sheets[2].naturalWidth)loadOnce();
  return()=>{
    disposed=true;stopPie();cancelAnimationFrame(raf);raf=0;stopAutoScroll();
    sheets[2].removeEventListener('load',loadOnce);
    control.removeEventListener('click',togglePause);
    window.removeEventListener('pointerdown',onInput,true);window.removeEventListener('touchstart',onInput,true);
    window.removeEventListener('wheel',onInput,true);window.removeEventListener('keydown',onKey);
    window.removeEventListener('scroll',onScroll);window.removeEventListener('resize',onResize);
    document.removeEventListener('visibilitychange',onVisibility);reduced.removeEventListener('change',onPreference);
    layer.remove();
  };
}
