import * as T from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { createKitbashDressing } from "@pressmake/three-runtime/scene-dressing";
import { createWindowFacadeMaterial } from "@pressmake/three-runtime/facade-material";
import { track } from "./race";

const metal=(color:T.ColorRepresentation, roughness=0.65)=>new T.MeshStandardMaterial({color,roughness});
const glow=(color:T.ColorRepresentation,intensity=0.65)=>new T.MeshStandardMaterial({
  color,emissive:color,emissiveIntensity:intensity,roughness:0.45,
});
const rubber=metal("#171c2b",0.94);
const ivory=metal("#fff1ce");
const steel=metal("#344958",0.38);
const lamp=glow("#ffd6a1",0.56);
const red=glow("#fc493b",0.57);
const navy=metal("#233747");

function part(parent:T.Object3D,geo:T.BufferGeometry,mat:T.Material,x:number,y:number,z:number) {
  const m=new T.Mesh(geo,mat);
  m.position.set(x,y,z);
  m.castShadow=true; m.receiveShadow=true;
  parent.add(m);
  return m;
}

const lowCore =
  typeof navigator !== "undefined" &&
  typeof navigator.hardwareConcurrency === "number" &&
  navigator.hardwareConcurrency <= 2;

function rounded(parent:T.Object3D,mat:T.Material,x:number,y:number,z:number,w:number,h:number,d:number,r=0.1) {
  const bevel=Math.min(r*.45,w*.18,h*.18,d*.21);
  const rx=w/2-bevel, ry=h/2-bevel;
  const c=Math.min(r*.64,rx,ry);
  const outline=new T.Shape();
  outline.moveTo(-rx+c,-ry);
  outline.lineTo(rx-c,-ry); outline.quadraticCurveTo(rx,-ry,rx,-ry+c);
  outline.lineTo(rx,ry-c); outline.quadraticCurveTo(rx,ry,rx-c,ry);
  outline.lineTo(-rx+c,ry); outline.quadraticCurveTo(-rx,ry,-rx,ry-c);
  outline.lineTo(-rx,-ry+c); outline.quadraticCurveTo(-rx,-ry,-rx+c,-ry);
  const geo=new T.ExtrudeGeometry(outline,{depth:d-2*bevel,curveSegments:lowCore?1:3,
    bevelEnabled:true,bevelSegments:lowCore?1:2,bevelThickness:bevel,bevelSize:bevel});
  geo.translate(0,0,bevel-d/2);
  return part(parent,geo,mat,x,y,z);
}

function tube(parent:T.Object3D,mat:T.Material,x:number,y:number,z:number,r:number,h:number) {
  const profile=[[0,-.5],[.77,-.5],[.92,-.49],[.99,-.39],[1,-.16],
    [1,.16],[.99,.39],[.92,.49],[.77,.5],[0,.5]];
  return part(parent,new T.LatheGeometry(profile.map(([u,v])=>new T.Vector2(u*r,v*h)),lowCore?8:20),mat,x,y,z);
}

function panel(w:number,h:number) { return new T.PlaneGeometry(w,h,12,8); }

function batchStatic(root:T.Group) {
  root.updateMatrixWorld(true);
  const inverse=root.matrixWorld.clone().invert();
  const batches=new Map<string,{material:T.Material;cast:boolean;receive:boolean;meshes:T.Mesh[]}>();
  root.traverse(obj=>{
    if(!(obj instanceof T.Mesh)||Array.isArray(obj.material)) return;
    const key=obj.material.uuid+"-"+Number(obj.castShadow)+"-"+Number(obj.receiveShadow);
    if(!batches.has(key)) batches.set(key,{material:obj.material,cast:obj.castShadow,receive:obj.receiveShadow,meshes:[]});
    batches.get(key)!.meshes.push(obj);
  });
  for(const {material,cast,receive,meshes} of batches.values()){
    if(meshes.length<2) continue;
    const geometries=meshes.map(m=>{
      const copy=(m.geometry.index?m.geometry.toNonIndexed():m.geometry.clone()) as T.BufferGeometry;
      return copy.applyMatrix4(new T.Matrix4().multiplyMatrices(inverse,m.matrixWorld));
    });
    const merged=mergeGeometries(geometries);
    geometries.forEach(geo=>geo.dispose());
    if(!merged) continue;
    meshes.forEach(m=>{m.removeFromParent();m.geometry.dispose();});
    const mesh=new T.Mesh(merged,material);
    mesh.castShadow=cast; mesh.receiveShadow=receive;
    root.add(mesh);
  }
  return root;
}

function label(text:string,background:string,ink:string,sub?:string) {
  const cv=document.createElement("canvas");
  cv.width=768; cv.height=256;
  const c=cv.getContext("2d")!;
  c.fillStyle=background; c.fillRect(0,0,768,256);
  c.strokeStyle=ink; c.lineWidth=6; c.strokeRect(14,14,740,228);
  c.fillStyle=ink; c.textAlign="center"; c.textBaseline="middle";
  c.font=sub?"900 88px sans-serif":"900 126px sans-serif";
  c.fillText(text,384,sub?100:132,700);
  if(sub) { c.font="700 35px sans-serif"; c.fillText(sub,384,189,700); }
  const tex=new T.CanvasTexture(cv); tex.colorSpace=T.SRGBColorSpace; tex.anisotropy=4;
  return new T.MeshStandardMaterial({map:tex,emissiveMap:tex,emissive:0xffffff,emissiveIntensity:0.13,roughness:0.65});
}

export function kartModel() {
  const g=new T.Group();
  g.name="Wind-up sprint kart";
  const paint=metal("#ffc83d",0.36); paint.name="body_paint";
  rounded(g,rubber,0,0.31,0,1.59,0.25,2.34,0.12);
  rounded(g,paint,0,0.48,-0.97,0.99,0.34,0.82,0.16).rotation.x=-0.18;
  rounded(g,ivory,0,0.66,-1.02,0.22,0.024,0.55,0.027).rotation.x=-0.18;
  rounded(g,paint,0,0.53,0.87,1.36,0.42,0.73,0.19);
  rounded(g,rubber,0,0.62,0.25,0.67,0.38,0.54,0.15).rotation.x=-0.22;
  rounded(g,steel,0,0.39,1.23,1.65,0.16,0.17,0.08);
  rounded(g,ivory,0,0.66,1.223,0.52,0.24,0.035,0.03);
  const badge=part(g,panel(0.42,0.18),label("07","#fff1ce","#202432"),0,0.66,1.245);
  badge.name="player_number_plate";
  for(const side of [-1,1]) {
    rounded(g,paint,side*0.76,0.5,0.01,0.42,0.31,1.06,0.14);
    rounded(g,ivory,side*0.95,0.53,0.01,0.025,0.08,0.72,0.012);
    rounded(g,red,side*.47,.65,1.177,.22,.11,.065,.05);
    rounded(g,lamp,side*.32,.48,-1.355,.19,.10,.055,.035);
    tube(g,steel,side*.45,.4,1.23,.085,.26).rotation.x=Math.PI/2;
    for(const z of [-0.85,0.89]){
      const wheel=new T.Group();
      wheel.name='wheel_'+(z<0?'f':'r')+(side<0?'l':'r');
      wheel.position.set(side*.87,.31,z); g.add(wheel);
      const tire=tube(wheel,rubber,0,0,0,.31,.30); tire.rotation.z=Math.PI/2;
      part(wheel,new T.TorusGeometry(.254,.039,8,20),rubber,side*.142,0,0).rotation.y=Math.PI/2;
      const hub=tube(wheel,ivory,side*.155,0,0,.17,.032); hub.rotation.z=Math.PI/2;
      tube(wheel,paint,side*.175,0,0,.083,.035).rotation.z=Math.PI/2;
      for(let j=0;j<5;j++){
        const a=j*Math.PI*2/5;
        tube(wheel,steel,side*.175,Math.cos(a)*.12,Math.sin(a)*.12,.023,.014).rotation.z=Math.PI/2;
      }
    }
  }
  part(g,new T.TorusGeometry(.2,.034,8,24),rubber,0,.88,-.38).rotation.x=-.46;
  return g;
}

function makeToy(labelText:string,color:string) {
  const g=new T.Group();
  const painted=metal(color,0.55);
  rounded(g,painted,0,1.15,0,3.1,2.3,2.55,0.22);
  part(g,panel(2.55,1.48),label(labelText,"#f1dca5","#243448","WIND-UP  /  TOYS"),0,1.19,1.281);
  return g;
}

function robot() {
  const g=new T.Group();
  const body=metal("#dc7552",.46);
  const face=metal("#75c4ba",.46);
  rounded(g,body,0,2.05,0,2.65,2.32,1.56,.27);
  rounded(g,face,0,4,0,2.54,1.57,1.65,.26);
  rounded(g,navy,0,4.12,.82,1.91,.67,.14,.16);
  for(const side of [-1,1]){
    rounded(g,ivory,side*.63,.22,.19,.84,.44,1.32,.14);
    tube(g,steel,side*.63,.74,0,.25,.9);
    tube(g,face,side*1.59,2.66,0,.4,.5).rotation.z=Math.PI/2;
    rounded(g,body,side*1.91,2,0,.63,1.56,.69,.23).rotation.z=side*.3;
    part(g,new T.LatheGeometry([new T.Vector2(0,-.12),new T.Vector2(.12,-.09),new T.Vector2(.17,0),new T.Vector2(.12,.09),new T.Vector2(0,.12)],20),glow("#82ffe2",1.2),side*.45,4.13,.916);
  }
  part(g,panel(1.55,.57),label("R–01","#253549","#ffcf79"),0,2.15,.788);
  tube(g,steel,0,4.98,0,.07,.48).rotation.z=.19;
  part(g,new T.LatheGeometry([new T.Vector2(0,-.16),new T.Vector2(.17,-.12),new T.Vector2(.19,0),new T.Vector2(.15,.14),new T.Vector2(0,.18)],20),red,-.06,5.24,0);
  return g;
}

export function driverModel(color:string,i:number) {
  const driver=new T.Group();
  const suit=metal(i?color:"#df6536");
  const helmet=metal(i?color:"#f5dfab",.43);
  const stripe=metal(i?"#ffedc9":"#f4a821");
  const goggles=metal("#1c5363",.28);
  const torso=new T.Group(); torso.name="Driver_torso"; driver.add(torso);
  rounded(torso,suit,0,.22,0,.53,.51,.33,.16);
  rounded(torso,stripe,0,.23,.173,.22,.30,.033,.018);
  for(const side of [-1,1]){
    rounded(torso,suit,side*.25,.20,-.23,.19,.20,.55,.085).rotation.y=-side*.18;
    rounded(torso,ivory,side*.146,.26,-.57,.12,.13,.16,.045);
  }
  const head=new T.Group(); head.name="Driver_helmet"; head.position.set(0,.62,-.015);torso.add(head);
  const profile=[[0,-.29],[.20,-.27],[.33,-.16],[.39,.01],[.39,.16],[.35,.28],[.22,.39],[0,.42]]
    .map(([r,y])=>new T.Vector2(r,y));
  part(head,new T.LatheGeometry(profile,28),helmet,0,0,0);
  rounded(head,stripe,0,.09,.376,.136,.37,.062,.028);
  rounded(head,navy,0,.08,-.277,.69,.245,.26,.10);
  rounded(head,goggles,0,.097,-.382,.60,.157,.079,.035);
  rounded(head,metal("#df9c76"),0,-.098,-.286,.36,.12,.12,.046);
  for(const side of [-1,1]){
    const comm=tube(head,steel,side*.37,.067,0,.136,.065);
    comm.rotation.z=Math.PI/2;
  }
  return driver;
}

function rack() {
  const g=new T.Group();
  const beam=metal("#41687c");
  const shelfRail=metal("#b97738");
  for(const x of [-3.2,3.2]) for(const z of [-1.44,1.44]){
    rounded(g,beam,x,3.45,z,.19,6.9,.21,.035);
    rounded(g,ivory,x,.13,z,.31,.26,.34,.05);
  }
  for(const y of [.38,2.7,5.0]){
    rounded(g,navy,0,y,0,6.6,.22,3.13,.055);
    rounded(g,shelfRail,0,y,1.56,6.66,.21,.13,.03);
    for(const [x,box] of [[-1.58,makeToy("BLOCKS","#615d97")],[1.58,makeToy("SPRINT","#c87d48")]] as const){
      box.position.set(x,y+.11,0); box.scale.set(.83,.81,.95); g.add(box);
    }
  }
  return g;
}

export function floorTexture() {
  const cv=document.createElement("canvas"); cv.width=cv.height=256;
  const c=cv.getContext("2d")!;
  c.fillStyle="#354250"; c.fillRect(0,0,256,256);
  c.strokeStyle="#232e3b"; c.lineWidth=5; c.strokeRect(1,1,254,254);
  c.strokeStyle="#505d65"; c.lineWidth=1; c.strokeRect(6,6,244,244);
  for(let i=0;i<3100;i++){
    c.fillStyle=i%2?"#b6c2ce18":"#121b2250";
    c.fillRect((i*71.418)%256,(i*51.651)%256,1+(i%3),1);
  }
  const t=new T.CanvasTexture(cv); t.colorSpace=T.SRGBColorSpace;
  t.wrapS=t.wrapT=T.RepeatWrapping;
  return t;
}

export function warehouse(scene:T.Scene,seed:number) {
  const g=new T.Group(); g.name="Night shift toy distribution hall"; scene.add(g);
  const cladding=metal("#314354");
  const rib=metal("#263442");
  const warm=metal("#d8984a");
  const panels=new T.Group(); g.add(panels);
  const windowMat=createWindowFacadeMaterial({quality:"near",roomDepth:.25});
  const shutter=metal("#263749");
  for(const z of [-57,52]) {
    rounded(panels,cladding,-3,6.5,z,139,13,.5,.05);
    for(let x=-68;x<64;x+=9){
      rounded(panels,rib,x,6.5,z+Math.sign(0-z)*.35,.32,13,.52,.06);
      part(panels,panel(7.7,1.9),windowMat,x+4.5,10.2,z+Math.sign(0-z)*.27)
        .rotation.y=z>0?Math.PI:0;
    }
  }
  for(const x of [-74,68]){
    rounded(panels,cladding,x,6.5,-3,.5,13,109,.05);
    for(let z=-52;z<50;z+=9){
      rounded(panels,rib,x-Math.sign(x)*.32,6.5,z,.51,13,.36,.06);
      part(panels,panel(7.65,1.86),windowMat,x-Math.sign(x)*.28,10.2,z+4.5)
        .rotation.y=-Math.sign(x)*Math.PI/2;
    }
    for(let y=.6;y<5;y+=.43) rounded(panels,shutter,x-Math.sign(x)*.29,y,28,.13,.17,9,.05);
  }
  for(const [z,title,sub] of [[21,"A  /  07","PACKING    •    LOADING"],[-12,"B  /  12","STOCK    •    STORAGE"]] as const){
    const sign=part(panels,panel(10,2.55),label(title,"#233747","#ffce78",sub),67.57,6.0,z);
    sign.rotation.y=-Math.PI/2;
  }
  const roof=part(g,panel(143,110),metal("#141d2c"),-3,13,-2);
  roof.rotation.x=Math.PI/2; roof.castShadow=false;
  const roofGrid=metal("#252f45");
  for(let z=-54;z<=52;z+=10.5){
    const beam=rounded(g,roofGrid,-3,11.9,z,141,.48,.66,.065); beam.castShadow=false;
    for(let x=-63;x<=66;x+=15){
      const fitting=rounded(g,lamp,x,11.52,z,4.4,.12,.48,.05);
      fitting.castShadow=false;
    }
  }
  const fillA=new T.PointLight("#a6ceff",68,39,1.6); fillA.position.set(32,8,19); g.add(fillA);
  const fillB=new T.PointLight("#ffd495",104,57,1.6); fillB.position.set(-5,9,25); g.add(fillB);
  const storage=batchStatic(rack());
  createKitbashDressing(scene,{
    look:"stylized-cel",style:"custom",seed,prefabs:{storage,robot:batchStatic(robot())},
    sampleHeight:()=>-.09,distantSkyline:false,useInstancing:true,
    ...(lowCore ? { castShadow: false, outline: false } : {}),
    zones:[
      {kind:"points",prefabs:["storage"],points:[
        {x:8,z:23,yaw:0},{x:17,z:23,yaw:0},{x:-4,z:23,yaw:0},{x:-15,z:23,yaw:0},
        {x:33,z:3,yaw:1.57},{x:33,z:-6,yaw:1.57},{x:31,z:-17,yaw:1.57},
        {x:2,z:-26,yaw:3.14},{x:11,z:-26,yaw:3.14},{x:-42,z:-13,yaw:1.57},
        {x:-42,z:-4,yaw:1.57},{x:-67,z:6,yaw:-1.57},{x:60,z:13,yaw:1.57},
        {x:60,z:4,yaw:1.57},{x:60,z:-5,yaw:1.57},{x:17,z:46,yaw:3.14},{x:-7,z:46,yaw:3.14},
      ]},
      {kind:"points",prefabs:["robot"],points:[{x:30,z:17,yaw:.75,scale:1.46},{x:-41,z:12,yaw:-.7,scale:1.25}]},
    ],
  });
  const finish=new T.Group(); finish.name="Start finish arch"; g.add(finish);
  const line=track.sampleAtS(0);
  finish.position.set(line.centerX,.03,line.centerZ); finish.rotation.y=line.heading;
  for(const side of [-1,1]){
    rounded(finish,rib,side*7.12,2.5,0,.63,5,.58,.14);
    rounded(finish,warm,side*7.12,.6,.04,.74,1.2,.71,.12);
    rounded(finish,lamp,side*7.12,3.33,.35,.11,2,.045,.022);
  }
  rounded(finish,navy,0,4.68,0,14.7,1.1,.57,.19);
  part(finish,panel(5.2,1.26),label("TOY DEPOT","#202b40","#ffcf79","START  /  FINISH"),-1.6,4.68,.3);
  for(let i=0;i<14;i++) for(let row=0;row<2;row++){
    const tile=part(finish,panel(.95,.42),(i+row)%2?ivory:navy,(i-6.5)*.95,.022,(row-.5)*.42);
    tile.rotation.x=-Math.PI/2; tile.castShadow=false;
  }
  batchStatic(finish);
  const markers=new T.Group();
  g.add(markers);
  const markerFace={
    left:label("❮ ❮ ❮","#202b40","#ffbf4a"),
    right:label("❯ ❯ ❯","#202b40","#ffbf4a"),
  };
  for(let s=18;s<track.totalLength-17;s+=5.9){
    const a=track.sampleAtS(s-2), f=track.sampleAtS(s), b=track.sampleAtS(s+6);
    const delta=Math.atan2(Math.sin(b.heading-a.heading), Math.cos(b.heading-a.heading));
    if(Math.abs(delta)<.20) continue;
    const side=delta>0?1:-1;
    const post=new T.Group();markers.add(post);
    post.position.set(f.centerX+f.rightX*side*7.36,.03,f.centerZ+f.rightZ*side*7.36);
    post.rotation.y=a.heading;
    rounded(post,steel,0,.53,0,.19,1.06,.19,.042);
    rounded(post,navy,0,1.13,0,2.14,.83,.15,.085);
    part(post,panel(2.08,.76),delta>0?markerFace.left:markerFace.right,0,1.13,.082);
  }
  batchStatic(markers);
  finish.removeFromParent();
  batchStatic(g);
  g.add(finish);
  return finish;
}
