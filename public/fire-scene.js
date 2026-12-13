(function(root){
  'use strict';
  /* 3D journey for /fire. The stage is dark in both themes; its colours come from
     the --stage-* custom properties in fire.css. */

  const clamp=(n,a=0,b=1)=>Math.min(b,Math.max(a,n));
  const lerp=(a,b,t)=>a+(b-a)*t;
  const smooth=t=>{t=clamp(t);return t*t*(3-2*t);};
  const finite=(n,fallback=0)=>Number.isFinite(n)?n:fallback;
  const rupees=new Intl.NumberFormat('en-IN',{maximumFractionDigits:0});
  const color=(r,g,b)=>new Float32Array([r,g,b]);
  /* Material name -> [low, high] stage palette entry. */
  const PALETTE={stars:['sky','ice'],grid:['deep','teal'],terrain:['deep','mint'],columns:['deep','lime'],ridge:['teal','lime'],goal:['ember','gold'],beacon:['teal','ice'],portal:['mint','lime'],beam:['teal','lime'],orbit:['mint','lime'],haloOuter:['teal','lime'],halo:['mint','lime'],haloCore:['ice','lime'],travellerGlow:['sky','ice'],travellerMid:['sky','ice'],traveller:['ice','ice']};
  function applyPalette(){
    if(typeof document==='undefined'||!root.getComputedStyle)return;
    const style=root.getComputedStyle(document.documentElement);
    for(const [name,pair] of Object.entries(PALETTE))['low','high'].forEach((end,i)=>{
      const hex=style.getPropertyValue('--stage-'+pair[i]).trim();
      if(/^#[0-9a-f]{6}$/i.test(hex))for(let c=0;c<3;c++)MATERIALS[name][end][c]=parseInt(hex.substr(1+c*2,2),16)/255;
    });
  }
  const MATERIALS={
    stars:{low:color(.38,.7,1),high:color(.78,.94,1),alpha:.5,point:2.2,round:1,soft:2.2,fog:0,add:1},
    grid:{low:color(.05,.24,.32),high:color(.12,.48,.51),alpha:.34,point:1,round:0,soft:1,fog:1,add:0},
    terrain:{low:color(.025,.16,.23),high:color(.34,.94,.65),alpha:.92,point:1,round:0,soft:1,fog:1,add:0},
    columns:{low:color(.03,.31,.4),high:color(.82,1,.45),alpha:.9,point:1,round:0,soft:1,fog:1,add:0},
    ridge:{low:color(.12,.7,.67),high:color(.82,1,.62),alpha:.95,point:1,round:0,soft:1,fog:1,add:1},
    goal:{low:color(.78,.39,.12),high:color(1,.85,.4),alpha:.72,point:1,round:0,soft:1,fog:1,add:1},
    beacon:{low:color(.2,.78,.88),high:color(.75,1,.9),alpha:.7,point:1,round:0,soft:1,fog:1,add:1},
    portal:{low:color(.58,1,.76),high:color(.9,1,.5),alpha:.94,point:1,round:0,soft:1,fog:0,add:1},
    beam:{low:color(.15,.7,.58),high:color(.82,1,.52),alpha:.13,point:1,round:0,soft:1,fog:0,add:1},
    orbit:{low:color(.45,1,.83),high:color(.9,1,.52),alpha:.86,point:5.5,round:1,soft:2.4,fog:0,add:1},
    haloOuter:{low:color(.18,.82,.67),high:color(.72,1,.46),alpha:.07,point:260,round:1,soft:3.8,fog:0,add:1},
    halo:{low:color(.32,1,.72),high:color(.88,1,.56),alpha:.18,point:138,round:1,soft:3.1,fog:0,add:1},
    haloCore:{low:color(.75,1,.88),high:color(1,1,.74),alpha:.9,point:18,round:1,soft:1.7,fog:0,add:1},
    travellerGlow:{low:color(.22,.93,1),high:color(.82,1,1),alpha:.16,point:86,round:1,soft:3.5,fog:0,add:1},
    travellerMid:{low:color(.38,.98,1),high:color(.9,1,1),alpha:.36,point:38,round:1,soft:2.5,fog:0,add:1},
    traveller:{low:color(.8,1,1),high:color(1,1,1),alpha:1,point:13,round:1,soft:1.7,fog:0,add:1}
  };

  let formatMoney=n=>rupees.format(n);
  function setMoneyFormat(fn){formatMoney=fn;}
  function money(n){return Number.isFinite(n)?formatMoney(n):'—';}

  function dateAt(asOf,month){
    const d=new Date(String(asOf||'')+'T12:00:00');
    if(Number.isNaN(+d))return 'Date unavailable';
    d.setMonth(d.getMonth()+Math.round(month));
    return d.toLocaleDateString('en-IN',{month:'short',year:'numeric'});
  }

  function buildTimeline(plan,result,current){
    const p=plan.inputs,maxMonth=Math.max(1,finite(result.month,result.history?.at(-1)?.month||12));
    const opening={month:0,years:0,age:p.currentAge,assets:p.financialAssets+current.cash,target:current.target,debt:current.debt};
    const rows=[opening,...(result.history||[])].map(x=>({
      month:finite(x.month),years:finite(x.years,finite(x.month)/12),age:finite(x.age,p.currentAge+finite(x.month)/12),
      assets:Math.max(0,finite(x.assets,opening.assets)),target:Math.max(0,finite(x.target,opening.target)),debt:Math.max(0,finite(x.debt,current.debt))
    })).filter((x,i,a)=>x.month<=maxMonth&&(i===0||x.month!==a[i-1].month));
    if(rows.length===1)rows.push({...opening,month:maxMonth,years:maxMonth/12,age:p.currentAge+maxMonth/12});
    return rows;
  }

  function interpolateInto(points,progress,out){
    const p=clamp(finite(progress)),end=points.at(-1),month=end.month*p;
    let hi=points.findIndex(x=>x.month>=month);if(hi<0)hi=points.length-1;
    const lo=Math.max(0,hi-1),a=points[lo],b=points[hi],span=Math.max(1e-9,b.month-a.month),t=clamp((month-a.month)/span);
    for(const k of ['month','years','age','assets','target','debt'])out[k]=lerp(a[k],b[k],t);
    out.progress=p;out.funded=out.target>0?out.assets/out.target:0;
    return out;
  }

  function interpolateTimeline(points,progress){return interpolateInto(points,progress,{});}

  function milestones(plan,result,current){
    const end=Math.max(1,finite(result.month,result.history?.at(-1)?.month||12)),at=month=>clamp(finite(month)/end);
    const entries=[
      {key:'today',label:'Today',detail:money(plan.inputs.financialAssets+current.cash)+' modeled assets',month:0},
      {key:'buffer',label:'Emergency fund',detail:result.bufferMonth===0?'Reserve already covered':result.bufferMonth?money(current.bufferGap)+' gap modeled as filled':'Reserve not reached',month:result.bufferMonth===0?0:finite(result.bufferMonth,end*.2)},
      {key:'debt',label:'Debt free',detail:result.payoffMonth===0?'No opening loans':result.payoffMonth?'Opening debt modeled to zero':'Debt not cleared in horizon',month:result.payoffMonth===0?0:finite(result.payoffMonth,end*.35)},
      {key:'school',label:'School reserve',detail:money(plan.inputs.schoolCost)+' remains in the family goal',month:end*.58},
      {key:'college',label:'College reserve',detail:money(plan.inputs.collegeCost)+' remains in the family goal',month:end*.78},
      {key:'funded',label:'FIRE funded',detail:result.month?dateAt(plan.asOf,result.month):'No funding point in horizon',month:end}
    ];
    if(!result.month)entries[entries.length-1].label='End of horizon';
    return entries.filter(x=>!(x.key==='school'&&!plan.inputs.schoolCost)&&!(x.key==='college'&&!plan.inputs.collegeCost)).map(x=>({...x,progress:at(x.month),when:x.month===0?'Today':dateAt(plan.asOf,x.month)}));
  }

  function chooseMode(context){return context&&typeof context.createShader==='function'?'webgl':'fallback';}
  function worldX(t){return Math.sin(t*5.2)*1.9+Math.sin(t*12.4)*.22;}
  function worldZ(t){return 7-t*66;}
  function worldY(funded){return -1+clamp(funded,0,1.18)*8.4;}

  function perspective(out,fovy,aspect,near,far){
    const f=1/Math.tan(fovy/2),nf=1/(near-far);
    out[0]=f/aspect;out[1]=0;out[2]=0;out[3]=0;out[4]=0;out[5]=f;out[6]=0;out[7]=0;out[8]=0;out[9]=0;out[10]=(far+near)*nf;out[11]=-1;out[12]=0;out[13]=0;out[14]=2*far*near*nf;out[15]=0;
  }

  function lookAt(out,ex,ey,ez,cx,cy,cz){
    let zx=ex-cx,zy=ey-cy,zz=ez-cz,zl=Math.hypot(zx,zy,zz)||1;zx/=zl;zy/=zl;zz/=zl;
    let xx=zz,xz=-zx,xl=Math.hypot(xx,xz)||1;xx/=xl;xz/=xl;
    const yx=zy*xz,yz=-zy*xx,yy=zz*xx-zx*xz;
    out[0]=xx;out[1]=yx;out[2]=zx;out[3]=0;out[4]=0;out[5]=yy;out[6]=zy;out[7]=0;out[8]=xz;out[9]=yz;out[10]=zz;out[11]=0;out[12]=-(xx*ex+xz*ez);out[13]=-(yx*ex+yy*ey+yz*ez);out[14]=-(zx*ex+zy*ey+zz*ez);out[15]=1;
  }

  function shader(gl,type,source){
    const s=gl.createShader(type);gl.shaderSource(s,source);gl.compileShader(s);
    if(!gl.getShaderParameter(s,gl.COMPILE_STATUS)){const msg=gl.getShaderInfoLog(s);gl.deleteShader(s);throw Error(msg||'Shader compilation failed.');}
    return s;
  }

  function createProgram(gl){
    const vertex='attribute vec3 aPosition;uniform mat4 uProjection;uniform mat4 uView;uniform vec3 uTranslate;uniform vec3 uOrbitCenter;uniform float uTime;uniform float uOrbit;uniform float uPointSize;uniform vec2 uHeightRange;varying float vHeight;varying float vDepth;void main(){vec3 p=aPosition;if(uOrbit>.5){float a=uTime*.00032;float c=cos(a),s=sin(a);vec2 q=p.xy-uOrbitCenter.xy;p.xy=uOrbitCenter.xy+mat2(c,-s,s,c)*q;}p+=uTranslate;vec4 v=uView*vec4(p,1.0);gl_Position=uProjection*v;gl_PointSize=uPointSize;vHeight=clamp((p.y-uHeightRange.x)/max(.001,uHeightRange.y-uHeightRange.x),0.0,1.0);vDepth=-v.z;}';
    const fragment='precision mediump float;uniform vec3 uLow;uniform vec3 uHigh;uniform float uAlpha;uniform float uRound;uniform float uSoft;uniform float uFog;varying float vHeight;varying float vDepth;void main(){float a=uAlpha;if(uRound>.5){float d=length(gl_PointCoord-.5)*2.0;if(d>1.0)discard;a*=pow(max(0.0,1.0-d),uSoft);}float fog=uFog>.5?1.0-smoothstep(48.0,105.0,vDepth):1.0;vec3 c=mix(uLow,uHigh,vHeight);gl_FragColor=vec4(c,a*fog);}';
    const p=gl.createProgram(),v=shader(gl,gl.VERTEX_SHADER,vertex),f=shader(gl,gl.FRAGMENT_SHADER,fragment);
    gl.attachShader(p,v);gl.attachShader(p,f);gl.linkProgram(p);gl.deleteShader(v);gl.deleteShader(f);
    if(!gl.getProgramParameter(p,gl.LINK_STATUS))throw Error(gl.getProgramInfoLog(p)||'Shader link failed.');
    return p;
  }

  function makeBuffer(gl,values){
    const item={handle:gl.createBuffer(),count:values.length/3};gl.bindBuffer(gl.ARRAY_BUFFER,item.handle);gl.bufferData(gl.ARRAY_BUFFER,values instanceof Float32Array?values:new Float32Array(values),gl.STATIC_DRAW);return item;
  }
  function seeded(seed){return function(){seed|=0;seed=seed+0x6D2B79F5|0;let t=Math.imul(seed^seed>>>15,1|seed);t=t+Math.imul(t^t>>>7,61|t)^t;return((t^t>>>14)>>>0)/4294967296;};}

  function createRenderer(canvas,onLost){
    const gl=canvas.getContext?.('webgl',{alpha:false,antialias:true,depth:true,premultipliedAlpha:false,powerPreference:'high-performance'});if(chooseMode(gl)!=='webgl')return null;
    const renderer={gl,program:createProgram(gl),projection:new Float32Array(16),view:new Float32Array(16),buffers:[],portalRings:[],pathPoints:new Float32Array(0),markWorld:new Float32Array(0),screenX:new Float32Array(0),screenY:new Float32Array(0),projected:{x:0,y:0,w:0,visible:false},traveller:{x:0,y:0,z:0},lastWidth:0,lastHeight:0};
    const names=['aPosition','uProjection','uView','uTranslate','uOrbitCenter','uTime','uOrbit','uPointSize','uHeightRange','uLow','uHigh','uAlpha','uRound','uSoft','uFog'];renderer.loc={};for(const name of names)renderer.loc[name]=name[0]==='a'?gl.getAttribLocation(renderer.program,name):gl.getUniformLocation(renderer.program,name);
    gl.useProgram(renderer.program);gl.enableVertexAttribArray(renderer.loc.aPosition);gl.enable(gl.BLEND);gl.enable(gl.DEPTH_TEST);gl.depthMask(false);
    const random=seeded(918273),stars=new Float32Array(850*3);for(let i=0;i<850;i++){stars[i*3]=(random()-.5)*54;stars[i*3+1]=(random()-.2)*27;stars[i*3+2]=10-random()*86;}renderer.stars=makeBuffer(gl,stars);
    canvas.addEventListener('webglcontextlost',e=>{e.preventDefault();onLost('3D context lost · static journey active');});return renderer;
  }

  function disposeGeometry(renderer){for(const b of [...renderer.buffers,...renderer.portalRings])renderer.gl.deleteBuffer(b.handle);renderer.buffers=[];renderer.portalRings=[];}
  function addTri(a,p1,p2,p3){a.push(...p1,...p2,...p3);}
  function addBox(a,cx,cz,bottom,top,w,d){
    const x0=cx-w,x1=cx+w,z0=cz-d,z1=cz+d,b0=[x0,bottom,z0],b1=[x1,bottom,z0],b2=[x1,bottom,z1],b3=[x0,bottom,z1],t0=[x0,top,z0],t1=[x1,top,z0],t2=[x1,top,z1],t3=[x0,top,z1];
    addTri(a,t0,t1,t2);addTri(a,t0,t2,t3);addTri(a,b0,t0,t1);addTri(a,b0,t1,b1);addTri(a,b1,t1,t2);addTri(a,b1,t2,b2);addTri(a,b2,t2,t3);addTri(a,b2,t3,b3);addTri(a,b3,t3,t0);addTri(a,b3,t0,b0);
  }
  function circlePoints(cx,cy,cz,radius,segments){const a=new Float32Array(segments*3);for(let i=0;i<segments;i++){const q=i/segments*Math.PI*2;a.set([cx+Math.cos(q)*radius,cy+Math.sin(q)*radius,cz],i*3);}return a;}

  function rebuild(renderer,timeline,marks){
    const gl=renderer.gl,samples=100,center=new Float32Array(samples*3),goal=new Float32Array(samples*3),terrain=[],columns=[],grid=[],ridge=new Float32Array(samples*3),scratch={};
    for(let i=0;i<samples;i++){
      const t=i/(samples-1),s=interpolateInto(timeline,t,scratch),x=worldX(t),y=worldY(s.funded),z=worldZ(t);center.set([x,y,z],i*3);ridge.set([x,y+.035,z],i*3);goal.set([x-2.1,worldY(1)+Math.log10(Math.max(1,s.target/timeline[0].target))*.55,z],i*3);
    }
    for(let i=0;i<samples-1;i++){
      const a=i*3,b=(i+1)*3,t=i/(samples-1),t2=(i+1)/(samples-1),w=3.1+Math.sin(t*Math.PI)*1.25,w2=3.1+Math.sin(t2*Math.PI)*1.25;
      const c0=[center[a],center[a+1],center[a+2]],c1=[center[b],center[b+1],center[b+2]],l0=[center[a]-w,-1.4+Math.sin(t*20)*.15,center[a+2]],l1=[center[b]-w2,-1.4+Math.sin(t2*20)*.15,center[b+2]],r0=[center[a]+w,-1.35+Math.cos(t*18)*.13,center[a+2]],r1=[center[b]+w2,-1.35+Math.cos(t2*18)*.13,center[b+2]];
      addTri(terrain,l0,l1,c0);addTri(terrain,c0,l1,c1);addTri(terrain,c0,c1,r0);addTri(terrain,r0,c1,r1);
    }
    for(let i=0;i<30;i++){const t=(i+1)/31,s=interpolateInto(timeline,t,scratch),top=worldY(s.funded),x=worldX(t)+2.25+Math.sin(i*1.7)*.55,z=worldZ(t);addBox(columns,x,z,-1.32,top,.18+(i%3)*.035,.2);}
    for(let z=8;z>=-64;z-=4)grid.push(-12,-1.48,z,12,-1.48,z);for(let x=-12;x<=12;x+=2)grid.push(x,-1.48,8,x,-1.48,-64);
    const finalState=interpolateInto(timeline,1,scratch),px=worldX(1),py=worldY(finalState.funded),pz=worldZ(1),beam=[px-2.7,py-3.8,pz+.15,px+2.7,py-3.8,pz+.15,px+.75,py+14,pz+.15,px-2.7,py-3.8,pz+.15,px+.75,py+14,pz+.15,px-.75,py+14,pz+.15],particles=[],random=seeded(47891);
    for(let i=0;i<150;i++){const q=i/150*Math.PI*2,r=3.5+(random()-.5)*1.4;particles.push(px+Math.cos(q)*r,py+Math.sin(q)*r,pz+(random()-.5)*1.2);}
    const beacons=[];renderer.markWorld=new Float32Array(marks.length*3);for(let i=0;i<marks.length;i++){const m=marks[i],s=interpolateInto(timeline,m.progress,scratch),x=worldX(m.progress),y=worldY(s.funded),z=worldZ(m.progress);renderer.markWorld.set([x,y+.8,z],i*3);if(i>0&&i<marks.length-1)beacons.push(x,-1.35,z,x,y+.65,z,x-.23,y+.45,z,x,y+.72,z,x+.23,y+.45,z);}
    disposeGeometry(renderer);renderer.pathPoints=center;renderer.screenX=new Float32Array(marks.length);renderer.screenY=new Float32Array(marks.length);
    renderer.grid=makeBuffer(gl,grid);renderer.terrain=makeBuffer(gl,terrain);renderer.columns=makeBuffer(gl,columns);renderer.ridge=makeBuffer(gl,ridge);renderer.goal=makeBuffer(gl,goal);renderer.beacons=makeBuffer(gl,beacons);renderer.beam=makeBuffer(gl,beam);renderer.particles=makeBuffer(gl,particles);renderer.point=makeBuffer(gl,new Float32Array([0,0,0]));
    renderer.buffers=[renderer.grid,renderer.terrain,renderer.columns,renderer.ridge,renderer.goal,renderer.beacons,renderer.beam,renderer.particles,renderer.point];renderer.portalCenter={x:px,y:py,z:pz};renderer.portalRings=[4.6,3.75,2.95].map(r=>makeBuffer(gl,circlePoints(px,py,pz,r,96)));
  }

  function draw(renderer,b,mode,material,time,tx=0,ty=0,tz=0,orbit=0,count=0){
    const gl=renderer.gl,l=renderer.loc;gl.blendFunc(gl.SRC_ALPHA,material.add?gl.ONE:gl.ONE_MINUS_SRC_ALPHA);gl.bindBuffer(gl.ARRAY_BUFFER,b.handle);gl.vertexAttribPointer(l.aPosition,3,gl.FLOAT,false,0,0);gl.uniform3f(l.uTranslate,tx,ty,tz);gl.uniform3f(l.uOrbitCenter,renderer.portalCenter?.x||0,renderer.portalCenter?.y||0,renderer.portalCenter?.z||0);gl.uniform1f(l.uTime,time);gl.uniform1f(l.uOrbit,orbit);gl.uniform1f(l.uPointSize,material.point);gl.uniform2f(l.uHeightRange,-1.5,9);gl.uniform3fv(l.uLow,material.low);gl.uniform3fv(l.uHigh,material.high);gl.uniform1f(l.uAlpha,material.alpha);gl.uniform1f(l.uRound,material.round);gl.uniform1f(l.uSoft,material.soft);gl.uniform1f(l.uFog,material.fog);gl.drawArrays(mode,0,count||b.count);
  }

  function camera(renderer,progress,yaw,pitch){
    const points=renderer.pathPoints,n=points.length/3,index=Math.max(0,Math.min(n-1,Math.round(progress*(n-1)))),o=index*3,x=points[o]||0,y=points[o+1]||0,z=points[o+2]||7,fly=smooth(progress/.18);
    const ox=18,oy=15.5,oz=24,ocx=0,ocy=1.2,ocz=-22,fx=x+3.2+yaw*5,fy=y+4.1+pitch*3,fz=z+10.5,fcx=x+yaw*1.4,fcy=y+.7+pitch,fcz=z-9;
    lookAt(renderer.view,lerp(ox,fx,fly),lerp(oy,fy,fly),lerp(oz,fz,fly),lerp(ocx,fcx,fly),lerp(ocy,fcy,fly),lerp(ocz,fcz,fly));
  }

  function renderWebGL(renderer,progress,time,yaw,pitch){
    const gl=renderer.gl,canvas=gl.canvas,dpr=Math.min(1.75,root.devicePixelRatio||1),w=Math.max(1,Math.round(canvas.clientWidth*dpr)),h=Math.max(1,Math.round(canvas.clientHeight*dpr));renderer.resized=canvas.width!==w||canvas.height!==h;if(renderer.resized){canvas.width=w;canvas.height=h;}renderer.lastWidth=canvas.clientWidth;renderer.lastHeight=canvas.clientHeight;gl.viewport(0,0,w,h);gl.clearColor(.008,.021,.043,1);gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);perspective(renderer.projection,Math.PI*.3,Math.max(.2,w/h),.1,150);camera(renderer,progress,yaw,pitch);gl.useProgram(renderer.program);gl.uniformMatrix4fv(renderer.loc.uProjection,false,renderer.projection);gl.uniformMatrix4fv(renderer.loc.uView,false,renderer.view);
    draw(renderer,renderer.stars,gl.POINTS,MATERIALS.stars,time);draw(renderer,renderer.grid,gl.LINES,MATERIALS.grid,time);draw(renderer,renderer.terrain,gl.TRIANGLES,MATERIALS.terrain,time);draw(renderer,renderer.columns,gl.TRIANGLES,MATERIALS.columns,time);draw(renderer,renderer.goal,gl.LINE_STRIP,MATERIALS.goal,time);draw(renderer,renderer.ridge,gl.LINE_STRIP,MATERIALS.ridge,time);draw(renderer,renderer.beacons,gl.LINES,MATERIALS.beacon,time);draw(renderer,renderer.beam,gl.TRIANGLES,MATERIALS.beam,time);
    draw(renderer,renderer.point,gl.POINTS,MATERIALS.haloOuter,time,renderer.portalCenter.x,renderer.portalCenter.y,renderer.portalCenter.z);draw(renderer,renderer.point,gl.POINTS,MATERIALS.halo,time,renderer.portalCenter.x,renderer.portalCenter.y,renderer.portalCenter.z);draw(renderer,renderer.particles,gl.POINTS,MATERIALS.orbit,time,0,0,0,1);for(let i=0;i<renderer.portalRings.length;i++)draw(renderer,renderer.portalRings[i],gl.LINE_LOOP,MATERIALS.portal,time);
    const n=renderer.pathPoints.length/3,last=Math.max(1,Math.min(n,Math.round(progress*(n-1))+1)),o=(last-1)*3,tx=renderer.pathPoints[o],ty=renderer.pathPoints[o+1],tz=renderer.pathPoints[o+2];draw(renderer,renderer.ridge,gl.LINE_STRIP,MATERIALS.ridge,time,0,0,0,0,last);draw(renderer,renderer.point,gl.POINTS,MATERIALS.travellerGlow,time,tx,ty,tz);draw(renderer,renderer.point,gl.POINTS,MATERIALS.travellerMid,time,tx,ty,tz);draw(renderer,renderer.point,gl.POINTS,MATERIALS.traveller,time,tx,ty,tz);draw(renderer,renderer.point,gl.POINTS,MATERIALS.haloCore,time,renderer.portalCenter.x,renderer.portalCenter.y,renderer.portalCenter.z);renderer.traveller.x=tx;renderer.traveller.y=ty;renderer.traveller.z=tz;
  }

  function project(renderer,x,y,z,out){
    const m=renderer.view,p=renderer.projection,vx=m[0]*x+m[4]*y+m[8]*z+m[12],vy=m[1]*x+m[5]*y+m[9]*z+m[13],vz=m[2]*x+m[6]*y+m[10]*z+m[14],w=-vz,nx=p[0]*vx/w,ny=p[5]*vy/w;out.x=(nx*.5+.5)*renderer.lastWidth;out.y=(1-(ny*.5+.5))*renderer.lastHeight;out.w=w;out.visible=w>.1&&nx>-1.1&&nx<1.1&&ny>-1.1&&ny<1.1;return out;
  }

  function mount(){
    applyPalette();
    if(typeof document==='undefined')return {mode:'fallback',update(){},seek(){},destroy(){}};
    const host=document.getElementById('journey-hero'),canvas=document.getElementById('journey-canvas'),fallback=document.getElementById('journey-fallback'),modeLabel=document.getElementById('journey-mode'),scrubber=document.getElementById('journey-scrubber'),progressLabel=document.getElementById('journey-progress'),play=document.getElementById('journey-play'),markBox=document.getElementById('journey-milestones'),labelBox=document.getElementById('journey-labels');
    if(!host||!canvas||!fallback)return {mode:'fallback',update(){},seek(){},destroy(){}};
    let renderer,mode='fallback',timeline=[],marks=[],plan,progress=0,playing=false,visible=true,raf=0,last=0,yaw=0,pitch=0,targetYaw=0,targetPitch=0,drag=false,dragX=0,dragY=0,destroyed=false,lastLabels=0,labelNodes=[],travellerNode=null;
    const reduced=root.matchMedia?.('(prefers-reduced-motion: reduce)'),fields={year:document.getElementById('journey-year'),age:document.getElementById('journey-age'),assets:document.getElementById('journey-assets'),target:document.getElementById('journey-target'),funded:document.getElementById('journey-funded'),debt:document.getElementById('journey-debt')},scratch={};
    function showFallback(reason){mode='fallback';host.dataset.scene='fallback';canvas.hidden=true;fallback.hidden=false;if(labelBox)labelBox.hidden=true;modeLabel.textContent=reason||'Static illustrated journey · WebGL unavailable';stop();}
    try{renderer=createRenderer(canvas,showFallback);}catch(error){renderer=null;}if(renderer){mode='webgl';host.dataset.scene='webgl';canvas.hidden=false;fallback.hidden=true;if(labelBox)labelBox.hidden=false;modeLabel.textContent='Interactive 3D · drag to look';}else showFallback();
    function updateNumbers(){if(!timeline.length)return;const s=interpolateInto(timeline,progress,scratch);fields.year.textContent=s.month<.5?'Today':'Year '+s.years.toFixed(1);fields.age.textContent=s.age.toFixed(1);fields.assets.textContent=money(s.assets);fields.target.textContent=money(s.target);fields.funded.textContent=(s.funded*100).toFixed(0)+'%';fields.debt.textContent=money(s.debt);progressLabel.textContent=s.month<.5?'Today':dateAt(plan.asOf,s.month);scrubber.value=String(Math.round(progress*1000));}
    // Labels that would cover another label, or leave the 3D band, are hidden. The
    // "you are here" tag and the FIRE label are placed first; the milestone list
    // and timeline still give access to any label that is hidden.
    const boxes=new Float32Array(64);
    function positionLabels(){
      if(!renderer||!labelBox||!renderer.traveller)return;
      const left=canvas.offsetLeft||0,top=canvas.offsetTop||0,width=renderer.lastWidth||canvas.clientWidth||0,height=canvas.clientHeight||0,compact=width<520,w=compact?112:148,h=compact?28:48,lift=compact?35:48,out=renderer.projected;
      let used=0;
      const place=(el,worldX,worldY,worldZ,boxWidth,boxLift,offsetX,flip)=>{
        project(renderer,worldX,worldY,worldZ,out);
        const toLeft=flip&&out.x+offsetX+boxWidth>width,x=out.x+(toLeft?5-boxWidth:offsetX),y=out.y-boxLift;
        let show=out.visible&&x>=0&&x+boxWidth<=width&&y>=0&&out.y<=height;
        for(let i=0;show&&i<used;i+=4)if(x<boxes[i+2]+4&&x+boxWidth+4>boxes[i]&&y<boxes[i+3]+4&&y+h+4>boxes[i+1])show=false;
        el.hidden=!show;
        if(flip)el.classList.toggle('is-left',toLeft);
        if(!show)return;
        boxes[used]=x;boxes[used+1]=y;boxes[used+2]=x+boxWidth;boxes[used+3]=y+h;used+=4;
        el.style.transform='translate3d('+Math.round(left+out.x)+'px,'+Math.round(top+out.y)+'px,0)';
      };
      if(travellerNode)place(travellerNode,renderer.traveller.x,renderer.traveller.y+.35,renderer.traveller.z,compact?118:128,compact?23:48,compact?8:-5,false);
      for(let n=0;n<labelNodes.length;n++){const i=n===0?labelNodes.length-1:n-1,o=i*3;place(labelNodes[i],renderer.markWorld[o],renderer.markWorld[o+1],renderer.markWorld[o+2],w,lift,-5,true);}
    }
    function drawFrame(now=0){if(destroyed||mode!=='webgl'||!visible||document.hidden)return;raf=0;const previousYaw=yaw,previousPitch=pitch;yaw=lerp(yaw,targetYaw,.09);pitch=lerp(pitch,targetPitch,.09);if(playing){const dt=last?Math.min(50,now-last):16;progress+=dt/11500;if(progress>=1){progress=1;setPlaying(false);}updateNumbers();}last=now;renderWebGL(renderer,progress,now,yaw,pitch);const moved=renderer.resized||Math.abs(previousYaw-yaw)>.001||Math.abs(previousPitch-pitch)>.001;if(moved||(playing&&now-lastLabels>90)){positionLabels();lastLabels=now;}if(playing||!reduced?.matches||Math.abs(yaw-targetYaw)>.002||Math.abs(pitch-targetPitch)>.002)raf=root.requestAnimationFrame?.(drawFrame)||0;}
    function start(){if(mode==='webgl'&&visible&&!document.hidden&&!raf)raf=root.requestAnimationFrame?.(drawFrame)||0;}
    function stop(){if(raf&&root.cancelAnimationFrame)root.cancelAnimationFrame(raf);raf=0;last=0;}
    function setPlaying(on){playing=Boolean(on);play.setAttribute('aria-pressed',String(playing));const label=play.querySelector?.('.play-label'),symbol=play.querySelector?.('.play-symbol');if(label)label.textContent=playing?'Pause journey':'Play the journey';if(symbol)symbol.textContent=playing?'Ⅱ':'▶';if(playing)start();}
    function renderOnce(){if(mode!=='webgl')return;const now=root.performance?.now?.()||0;renderWebGL(renderer,progress,now,yaw,pitch);positionLabels();}
    function seek(value,fromMilestone=false){progress=clamp(value);setPlaying(false);updateNumbers();if(fromMilestone){const match=marks.reduce((best,m)=>Math.abs(m.progress-progress)<Math.abs(best.progress-progress)?m:best,marks[0]);progressLabel.textContent=match?.label||progressLabel.textContent;}renderOnce();start();}
    scrubber.addEventListener('input',()=>seek(Number(scrubber.value)/1000));play.addEventListener('click',()=>{if(reduced?.matches){seek(progress>=1?0:1);return;}if(progress>=1)progress=0;setPlaying(!playing);});
    function jump(e){const b=e.target.closest?.('[data-journey-progress]');if(b)seek(Number(b.dataset.journeyProgress),true);}markBox?.addEventListener('click',jump);labelBox?.addEventListener('click',jump);markBox?.addEventListener('pointerover',e=>{if(e.pointerType==='touch')return;const b=e.target.closest?.('[data-journey-progress]');if(b)seek(Number(b.dataset.journeyProgress),true);});
    canvas.addEventListener('pointerdown',e=>{if(e.pointerType==='touch')return;drag=true;dragX=e.clientX;dragY=e.clientY;canvas.setPointerCapture?.(e.pointerId);});canvas.addEventListener('pointermove',e=>{if(e.pointerType==='touch')return;if(drag){targetYaw=clamp(targetYaw+(e.clientX-dragX)/520,-.5,.5);targetPitch=clamp(targetPitch-(e.clientY-dragY)/540,-.32,.3);dragX=e.clientX;dragY=e.clientY;}else{const r=canvas.getBoundingClientRect?.();if(r){targetYaw=clamp((e.clientX-r.left)/r.width-.5,-.5,.5)*.22;targetPitch=clamp(.5-(e.clientY-r.top)/r.height,-.5,.5)*.14;}}start();});canvas.addEventListener('pointerup',()=>{drag=false;});canvas.addEventListener('pointerleave',()=>{drag=false;targetYaw=0;targetPitch=0;start();});
    document.addEventListener('visibilitychange',()=>document.hidden?stop():start());reduced?.addEventListener?.('change',()=>{if(reduced.matches)setPlaying(false);renderOnce();});root.addEventListener?.('resize',()=>{renderOnce();});const observer=typeof IntersectionObserver==='function'?new IntersectionObserver(entries=>{visible=entries[0]?.isIntersecting!==false;visible?start():stop();},{threshold:.04}):null;observer?.observe(host);
    return {get mode(){return mode;},update(nextPlan,result,current){plan=nextPlan;timeline=buildTimeline(nextPlan,result,current);marks=milestones(nextPlan,result,current);if(renderer){rebuild(renderer,timeline,marks);labelNodes=labelBox?.querySelectorAll?.('[data-scene-label]')||[];travellerNode=labelBox?.querySelector?.('[data-traveller-label]')||null;}updateNumbers();renderOnce();start();},seek,destroy(){destroyed=true;stop();observer?.disconnect();if(renderer)disposeGeometry(renderer);}};
  }

  const api={setMoneyFormat,buildTimeline,interpolateTimeline,milestones,chooseMode,mount,money,dateAt};if(typeof module!=='undefined'&&module.exports)module.exports=api;root.FireJourney=api;
})(typeof globalThis!=='undefined'?globalThis:this);
