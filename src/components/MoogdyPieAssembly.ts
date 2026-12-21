// Presentation-only assembly of the real, already-computed chart slices. No access to the API/database.
import atlas0 from '../assets/moogdy-motion-0.webp';
import atlas1 from '../assets/moogdy-motion-1.webp';
import atlas2 from '../assets/moogdy-motion-2.webp';
import atlas3 from '../assets/moogdy-motion-3.webp';

type Pt={x:number;y:number};
type Slice={startAngle:number;endAngle:number;color:string;label:string;value:number};
type Piece=Slice&{origin:Pt;center:Pt;offset:Pt};
type Job={piece:Piece;from:Pt;pick:Pt;place:Pt;grip:Pt;start:number;walkEnd:number;liftEnd:number;carryEnd:number;end:number;finish:number};
const W=460,H=286,RX=92,RY=55,DEPTH=13,TAU=Math.PI*2;
const chart={x:230,y:151};
const clamp=(v:number)=>Math.max(0,Math.min(1,v));
const smooth=(v:number)=>{v=clamp(v);return v*v*(3-2*v);};
const mix=(a:number,b:number,t:number)=>a+(b-a)*t;
const lerp=(a:Pt,b:Pt,t:number):Pt=>({x:mix(a.x,b.x,t),y:mix(a.y,b.y,t)});
const add=(a:Pt,b:Pt):Pt=>({x:a.x+b.x,y:a.y+b.y});
const dir=(a:Pt,b:Pt)=>(Math.round(Math.atan2(b.x-a.x,b.y-a.y)/(Math.PI/4))+8)%8;
const safe=(p:Pt):Pt=>({x:Math.max(31,Math.min(W-31,p.x)),y:Math.max(91,Math.min(H-27,p.y))});
let images:HTMLImageElement[]|null=null;
function sheets(){return images??(images=[atlas0,atlas1,atlas2,atlas3].map(url=>{const i=new Image();i.src=url;return i;}));}
export function warmMoogdyPie(){sheets();}
function shade(hex:string,k:number){const n=parseInt(hex.slice(1),16);return 'rgb('+[(n>>16)&255,(n>>8)&255,n&255].map(x=>Math.round(x*k)).join(',')+')';}

export function startMoogdyPieAssembly(host:HTMLElement,done:()=>void):(()=>void)|null {
  const raw=host.dataset.moogdyPie,original=host.querySelector<SVGSVGElement>('svg');
  if(!raw||!original||host.querySelector('canvas[data-moogdy-assembly]'))return null;
  let list:Slice[];
  try{list=JSON.parse(raw);}catch{return null;}
  if(!Array.isArray(list)||!list.length||list.length>5||list.some(s=>!s||!Number.isFinite(s.startAngle)||!Number.isFinite(s.endAngle)||s.endAngle<=s.startAngle||s.endAngle-s.startAngle>TAU+.001||!/^#[0-9a-f]{6}$/i.test(s.color)||!Number.isFinite(s.value)||s.value<=0))return null;
  const pics=sheets();if(pics.some(i=>!i.complete||!i.naturalWidth))return null;
  const sources:Pt[]=[{x:378,y:82},{x:79,y:211},{x:382,y:220},{x:82,y:75},{x:205,y:53}];
  const pieces:Piece[]=list.slice().sort((a,b)=>b.value-a.value).map((s,i)=>{
    const d=s.endAngle-s.startAngle,mid=(s.startAngle+s.endAngle)/2,mag=4*Math.sin(d/2)/(3*d);
    const offset={x:mag*RX*Math.cos(mid),y:mag*RY*Math.sin(mid)};
    return {...s,origin:sources[i],center:add(chart,offset),offset};
  });
  const jobs:Job[]=[];
  let at:Pt={x:314,y:248},timer=700;
  for(const [i,p] of pieces.entries()){
    const side=p.origin.x>chart.x?1:-1;
    const pick=safe({x:p.origin.x+side*(i===0?34:24),y:p.origin.y+42});
    const grip={x:-side*(i===0?44:24),y:-37};
    const place=safe({x:p.center.x-grip.x,y:p.center.y-grip.y});
    const walkEnd=timer+Math.max(540,Math.hypot(pick.x-at.x,pick.y-at.y)*3.4);
    const liftEnd=walkEnd+290,carryEnd=liftEnd+(i===0?1150:780),end=carryEnd+380,finish=end+210;
    jobs.push({piece:p,from:at,pick,place,grip,start:timer,walkEnd,liftEnd,carryEnd,end,finish});
    at=place;timer=finish;
  }
  const finishAt=timer,totalTime=finishAt+1450;
  const canvas=document.createElement('canvas');
  canvas.dataset.moogdyAssembly='true';canvas.setAttribute('aria-hidden','true');
  const ratio=Math.max(1,Math.min(2,window.devicePixelRatio||1));
  canvas.width=Math.round(W*ratio);canvas.height=Math.round(H*ratio);
  Object.assign(canvas.style,{position:'absolute',inset:'0',width:'100%',height:'100%',pointerEvents:'none',zIndex:'2'});
  const ctx=canvas.getContext('2d');if(!ctx)return null;
  ctx.scale(ratio,ratio);
  const oldOpacity=original.style.opacity;
  let raf=0,start=0,stopped=false;
  const ellipse=(x:number,y:number,rx:number,ry:number,fill:string)=>{ctx.beginPath();ctx.ellipse(x,y,rx,ry,0,0,TAU);ctx.fillStyle=fill;ctx.fill();};
  const round=(x:number,y:number,w:number,h:number,r:number,fill:string)=>{ctx.beginPath();if(typeof ctx.roundRect==='function')ctx.roundRect(x,y,w,h,r);else ctx.rect(x,y,w,h);ctx.fillStyle=fill;ctx.fill();};
  const label=(s:string,x:number,y:number,size:number,color:string,bold=false)=>{ctx.font=(bold?'700 ':'500 ')+size+'px system-ui,sans-serif';ctx.textAlign='center';ctx.textBaseline='middle';ctx.fillStyle=color;ctx.fillText(s,x,y,340);};
  const drawPiece=(p:Piece,loc:Pt,scale:number,tilt=0,shadow=false)=>{
    ctx.save();ctx.translate(loc.x,loc.y);ctx.rotate(tilt);ctx.scale(scale,scale);ctx.translate(-p.offset.x,-p.offset.y);
    const sector=(dy:number,fill:string|CanvasGradient,edge=false)=>{
      ctx.beginPath();
      if(p.endAngle-p.startAngle>=TAU-.0001)ctx.ellipse(0,dy,RX,RY,0,0,TAU);
      else{ctx.moveTo(0,dy);ctx.ellipse(0,dy,RX,RY,0,p.startAngle,p.endAngle);ctx.closePath();}
      ctx.fillStyle=fill;ctx.fill();if(edge){ctx.lineWidth=1.2;ctx.strokeStyle='white';ctx.stroke();}
    };
    if(shadow){ctx.shadowColor='#08265335';ctx.shadowBlur=4;ctx.shadowOffsetY=3;sector(DEPTH,shade(p.color,.55));ctx.shadowColor='transparent';ctx.shadowBlur=0;ctx.shadowOffsetY=0;}
    for(let d=DEPTH;d>0;d-=2)sector(d,shade(p.color,.55+(DEPTH-d)*.012));
    const g=ctx.createLinearGradient(0,-RY,0,RY);g.addColorStop(0,p.color);g.addColorStop(1,shade(p.color,.87));sector(0,g,true);ctx.restore();
  };
  const sprite=(foot:Pt,clip:number,t:number,tilt:number)=>{
    const frame=Math.floor(t/83)%12,w=78,h=84;
    ellipse(foot.x,foot.y-1,19,4,'#12335019');
    ctx.save();ctx.translate(foot.x,foot.y-h*.45);ctx.rotate(tilt);ctx.drawImage(pics[Math.floor(clip/4)],frame*128,(clip%4)*138,128,138,-w/2,-h*.45,w,h);ctx.restore();
    round(foot.x-24,foot.y-2,48,14,7,'#082653');ctx.strokeStyle='#eab52e';ctx.lineWidth=.8;ctx.stroke();label('Moogdy',foot.x,foot.y+5,9,'white',true);
  };
  const clean=(notify:boolean)=>{
    if(stopped)return;stopped=true;cancelAnimationFrame(raf);canvas.remove();original.style.opacity=oldOpacity;delete host.dataset.moogdyAssembling;if(notify)done();
  };
  const draw=(now:number)=>{
    if(stopped)return;
    if(!host.isConnected||host.dataset.moogdyPie!==raw||original!==host.querySelector('svg')||document.hidden){clean(true);return;}
    if(!start)start=now;const t=now-start;if(t>=totalTime){clean(true);return;}
    const installed=new Set(jobs.filter(j=>t>=j.end).map(j=>j.piece));
    const active=jobs.find(j=>t>=j.start&&t<j.finish);
    let foot:Pt={x:314,y:248},clip=9,tilt=0,caption='Let me assemble the pie chart!';
    let held:{piece:Piece;loc:Pt;scale:number;tilt:number}|null=null;
    if(active){
      const j=active,p=j.piece,heavy=p===pieces[0],size=heavy ? .67 : .76;
      if(t<j.walkEnd){foot=lerp(j.from,j.pick,smooth((t-j.start)/(j.walkEnd-j.start)));clip=dir(j.from,j.pick);caption='Fetching '+p.label+'…';}
      else if(t<j.liftEnd){const q=smooth((t-j.walkEnd)/(j.liftEnd-j.walkEnd));foot=j.pick;clip=14;tilt=-.14*Math.sin(q*Math.PI);held={piece:p,loc:lerp(p.origin,add(j.pick,j.grip),q),scale:mix(.78,size,q),tilt:tilt*.5};caption=heavy?'Phew! This one is heavy!':'Got it!';}
      else if(t<j.carryEnd){const q=clamp((t-j.liftEnd)/(j.carryEnd-j.liftEnd));foot=lerp(j.pick,j.place,smooth(q));clip=dir(j.pick,j.place);tilt=(heavy ? .15 : .035)*Math.sin(q*TAU*2)*Math.sin(q*Math.PI);held={piece:p,loc:add(foot,{x:j.grip.x,y:j.grip.y+Math.sin(t/82)*1.3}),scale:size,tilt:tilt*.5};caption=heavy?'Phew! This one is heavy!':'Coming through!';}
      else if(t<j.end){const q=smooth((t-j.carryEnd)/(j.end-j.carryEnd));foot=j.place;clip=14;held={piece:p,loc:lerp(add(j.place,j.grip),p.center,q),scale:mix(size,1,q),tilt:0};caption='Perfect fit!';}
      else{foot=j.place;clip=10;caption='Perfect fit!';}
    }else if(t>=finishAt){foot=lerp(at,{x:377,y:243},smooth((t-finishAt)/450));clip=t-finishAt<450?dir(at,{x:377,y:243}):9;caption='Chart complete!';}
    ctx.clearRect(0,0,W,H);ctx.fillStyle='#fff';ctx.fillRect(0,0,W,H);
    round(58,0,344,25,8,'#eef6fc');label(caption,230,12,11,'#082653',true);
    ellipse(chart.x,chart.y+DEPTH,RX+2,RY+1,'#edf4fa');ctx.setLineDash([4,4]);ctx.strokeStyle='#b1c9dc';ctx.lineWidth=1.5;ctx.stroke();ctx.setLineDash([]);
    for(const p of pieces)if(!installed.has(p)&&held?.piece!==p)drawPiece(p,p.origin,.78,0,true);
    for(const p of pieces)if(installed.has(p))drawPiece(p,p.center,1);
    if(held)drawPiece(held.piece,held.loc,held.scale,held.tilt,true);
    sprite(foot,clip,t,tilt);
    for(let i=0;i<pieces.length;i++)ellipse(230-(pieces.length-1)*5+i*10,H-6,3,3,i<installed.size?'#16a34a':'#c9d8e5');
    if(t>totalTime-330){const fade=clamp((totalTime-t)/330);canvas.style.opacity=String(fade);original.style.opacity=String(1-fade);}
    host.dataset.moogdyAssembling=String(installed.size);raf=requestAnimationFrame(safeDraw);
  };
  const safeDraw=(now:number)=>{try{draw(now);}catch{clean(true);}};
  original.style.opacity='0';host.append(canvas);host.dataset.moogdyAssembling='0';raf=requestAnimationFrame(safeDraw);
  return ()=>clean(false);
}
