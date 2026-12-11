import {createFixedStepPresentation,createStageDirectEditBridge,lerpPresentationAngle,lerpPresentationValue,samplePlaytestSimulationTick} from "@pressmake/game-sdk";
import * as T from "three";
import { loadKartFleetRacer } from "@pressmake/three-runtime/kart-fleet-art";
import { ContactBus } from "@pressmake/three-runtime";
import { bindSceneLiveArtRecipe } from "@pressmake/three-runtime/live-art-recipe";
import { createWorldPresentation } from "@pressmake/three-runtime/world-presentation";
import { createTerrainSurface } from "@pressmake/three-runtime/terrain-surface";
import { createPathSurface } from "@pressmake/three-runtime/path-surface";
import { createSignatureEffects } from "@pressmake/three-runtime/hero-presentation";
import { createFollowCamera3C } from "@pressmake/three-runtime/camera";
import { createKartInputState } from "@pressmake/three-runtime/kart-drift-physics";
import { createLayeredAudioEngine } from "@pressmake/three-runtime/vfx-audio";
import configData from "./config.json";
import { DT, makeRace, track, fleet, angle } from "./race";
import { floorTexture, warehouse } from "./art";
import { heroAppearance } from "./appearance";

export const initialConfig = configData;
const el=<E extends HTMLElement=HTMLElement>(id:string)=>document.getElementById(id) as E;
const shell=el("game-shell");
const root=el("three-root");
const launch=new URLSearchParams(location.search);
const seed=(Number(launch.get("seed")) || 0) | 0;
const sceneId=launch.get("scene") || "main";
el("race-format").textContent=heroAppearance.caption;
const reducedMotion=matchMedia("(prefers-reduced-motion: reduce)").matches;
const touchMedia=matchMedia("(pointer: coarse)");
const lowCore=typeof navigator!=="undefined"&&typeof navigator.hardwareConcurrency==="number"&&navigator.hardwareConcurrency<=2;
let renderer:T.WebGLRenderer|null=null;
try { renderer=new T.WebGLRenderer({antialias:!lowCore,powerPreference:"high-performance"}); }
catch { el("menu").hidden=true; el("unavailable").hidden=false; }
if(renderer) { (document.getElementById("btn-start") as HTMLButtonElement).disabled=true; }
if(renderer) void mount(renderer).catch(error => { console.error(error); el("menu").hidden=true; el("unavailable").hidden=false; });

async function mount(renderer:T.WebGLRenderer){
  const scene=new T.Scene();
  scene.background=new T.Color("#192536");
  const camera=new T.PerspectiveCamera(58,innerWidth/innerHeight,.085,190);
  renderer.domElement.setAttribute("aria-label","玩具仓库卡丁车赛道");
  renderer.domElement.tabIndex=-1;
  root.append(renderer.domElement);
  const world=createWorldPresentation(renderer,scene,camera,{
    look:"stylized-cel",preset:"night-city",sky:false,
    assets:{hdrUrl:"./assets/art-kit/hdri/night-city.hdr"},iblIntensity:.39,
    sunDirection:[-.52,1,.57],sunColor:"#ffdbad",sunIntensity:1.18,
    hemiSkyColor:"#cadfff",hemiGroundColor:"#4c3e57",hemiIntensity:.83,
    shadowExtent:28,shadowMapSize:lowCore?512:1024,exposure:.88,
    fogColor:"#192536",fogStart:24,fogEnd:111,reducedMotion,autoDowngrade:false,
  });
  const texture=floorTexture();
  texture.repeat.set(4.4,4.4);
  createTerrainSurface(scene,{width:145,depth:113,originX:-3,originZ:-2,cellSize:3,
    sampler:()=>-.075,shading:"pbr",map:texture,palette:{baseColor:"#aebbc7"},receiveShadow:true});
  const path=createPathSurface(scene,track,{
    look:"stylized-cel",lighting:world.lighting,surfaceStyle:"stylized-circuit",
    baseColor:"#56668a",kerbs:{allTrack:true,width:.47,colorA:"#fff0cc",colorB:"#e66a42",blockLength:1.65},
    parapets:{wallHeight:.43,wallWidth:.22,stuccoColor:"#255e6a",capColor:"#91e6d4",pillarSpacing:9},
    chevrons:false,
    dashedMarkings:true,boostPads:{stations:[track.totalLength*.28,track.totalLength*.56],lateral:-2.05,width:2.3,length:2.65,color:"#62efce"},
  });
  const finish=warehouse(scene,seed);
  const bus=new ContactBus();
  const race=makeRace(bus,path.boostPads,seed);

  const paths={"kart_dart":"./assets/art-kit/models/kart-fleet/kart_dart.glb","kart_manta":"./assets/art-kit/models/kart-fleet/kart_manta.glb","driver_ace":"./assets/art-kit/models/kart-fleet/driver_ace.glb","driver_nova":"./assets/art-kit/models/kart-fleet/driver_nova.glb"};
  const pairs=[["kart_dart","driver_ace"],["kart_manta","driver_nova"],["kart_dart","driver_nova"],["kart_manta","driver_ace"]] as const;
  const [,actors]=await Promise.all([
    world.ready.catch(()=>{}),
    Promise.all(fleet.map((item,i)=>loadKartFleetRacer(scene,{
      bodyUrl:paths[pairs[i][0]],driverUrl:paths[pairs[i][1]], objectId:item.id,role:i===0?"player":"rival",
      look:"stylized-cel",lighting:world.lighting,outline:false,vehicleLights:false,contactShadowOpacity:.62,
      ...(i===0?heroAppearance.options:{}),
    }))),
  ]);
  const hero=actors[0];
  const heroSkinnedMeshes:T.SkinnedMesh[]=[];
  hero.root.traverse(obj=>{
    const skinned=obj as T.SkinnedMesh;
    if(skinned.isSkinnedMesh&&skinned.skeleton) heroSkinnedMeshes.push(skinned);
  });
  const heroSkinned=heroSkinnedMeshes[0]??null;
  const initialDriverQuats=heroSkinned
    ? heroSkinned.skeleton.bones.map(bone=>bone.quaternion.toArray() as [number,number,number,number])
    : [];
  function getDriverPoseSample(){
    const bones=heroSkinned?.skeleton.bones??[];
    let poseDelta=0;
    let poseChecksum=0;
    for(let i=0;i<bones.length;i++){
      const q=bones[i]!.quaternion;
      const init=initialDriverQuats[i];
      if(init){
        poseDelta+=Math.abs(q.x-init[0])+Math.abs(q.y-init[1])+Math.abs(q.z-init[2])+Math.abs(q.w-init[3]);
      }
      poseChecksum+=(q.x*1.3+q.y*2.1+q.z*3.7+q.w*5.3)*((i%13)+1);
    }
    return {
      boneCount:bones.length,
      poseDelta:Number(poseDelta.toFixed(4)),
      poseChecksum:Number(poseChecksum.toFixed(4)),
    };
  }
  if (lowCore) {
    for (let i = 1; i < actors.length; i++) {
      actors[i].root.traverse(obj => { if ((obj as T.Mesh).isMesh) obj.castShadow = false; });
    }
  }
  world.setHeroObject(hero.root);
  const follow=createFollowCamera3C(camera,track,bus,{
    framing:"low-three-quarter-drift",distance:6.4,height:3.3,baseFov:60,lookAhead:4.6,
    portraitPullback:2.45,driftLateralOffset:.55,reducedMotion,
  });
  const effects=createSignatureEffects(scene,bus,{
    look:"stylized-cel",objectId:fleet[0].id,track,heroMount:hero.body,
    wheelTrackHalf:.915,tireWidth:.34,exhaustOffsets:[[-.48,.50,1.50],[.48,.50,1.50]],
    seed,reducedMotion,intensity:.55,maxShards:16,
  });
  // The puffs share a non-indexed mesh. Weld its shading normals so the ink
  // shell expands continuously across triangle seams.
  const puff=effects.celSmoke?.fillMesh.geometry;
  if(puff){
    const positions=puff.getAttribute("position");
    const normals=puff.getAttribute("normal");
    const sums=new Map<string,T.Vector3>();
    const keys:string[]=[];
    const normal=new T.Vector3();
    for(let i=0;i<positions.count;i++){
      const key=[positions.getX(i),positions.getY(i),positions.getZ(i)]
        .map(value=>Math.round(value*1e5)).join(",");
      keys.push(key);
      if(!sums.has(key)) sums.set(key,new T.Vector3());
      sums.get(key)!.add(normal.fromBufferAttribute(normals,i));
    }
    for(const sum of sums.values()) sum.normalize();
    keys.forEach((key,i)=>{
      const n=sums.get(key)!;
      normals.setXYZ(i,n.x,n.y,n.z);
    });
    normals.needsUpdate=true;
  }
  const audio=createLayeredAudioEngine(bus,{objectId:fleet[0].id});
  const input=createKartInputState();
  type Phase="menu"|"playing"|"cleared"|"failed";
  let phase:Phase="menu", touch=touchMedia.matches, status="", statusUntil=0, muted=false;
  let activeTick=0, contacts=0, driveCue=false, driftAttempts=0, displayedTurn="", finalRank=0, launchSkidding=false;
  const recentEvents:string[]=[];
  const player=race.cars[0].state;
  const map=el<HTMLCanvasElement>("map");
  const context=map.getContext("2d")!;
  const held=new Map<number,HTMLButtonElement>();
  const controls=Array.from(document.querySelectorAll<HTMLButtonElement>("[data-control]"));
  const keys=new Set(controls.map(b=>b.dataset.control).concat([
    "ShiftLeft","ShiftRight","ControlLeft","ControlRight","KeyW","KeyA","KeyS","KeyD","KeyX","KeyE","AltLeft","AltRight",
  ]));
  function event(name:string){
    recentEvents.push(name);
    if(recentEvents.length>12) recentEvents.shift();
  }
  function notice(message:string, seconds=1.4){
    status=message; statusUntil=race.tick+seconds*60;
  }
  bus.subscribe(e=>{
    if(e.objectId!==fleet[0].id) return;
    contacts++;
    if(e.kind==="boost_ignite"){
      event(e.tag || "boost");
      notice(e.tag==="boost-pad"?"踏中加速带":e.tag==="nitro"?"氮气加速":"漂移成功 · 加速！",1.6);
    }
    if(e.kind==="hazard_hit"){
      event(e.tag || "wall-contact");
      notice(e.tag==="wall-crash"?"撞到护栏 · 松油门转回赛道":"擦到护栏 · 向赛道内侧转");
    }
  });
  function clearInput(){
    input.reset(); held.clear(); controls.forEach(b=>b.classList.remove("held"));
  }
  function layout(){
    shell.dataset.phase=phase;
    shell.dataset.input=touch?"touch":"keyboard";
    const playing=phase==="playing";
    el("menu").hidden=phase!=="menu";
    el("result").hidden=phase!=="failed"&&phase!=="cleared";
    for(const id of ["race-readout","progress","race-bottom","race-message","btn-hud-restart"]) el(id).hidden=!playing;
    el("touch-controls").hidden=!playing||!touch;
  }
  function reset(){
    race.reset();clearInput();phase="playing";activeTick=0;contacts=0;status="";statusUntil=0;
    driftAttempts=0;driveCue=false;launchSkidding=false;displayedTurn="";finalRank=0;recentEvents.length=0;
    effects.reset(seed); audio.reset(); audio.unlock();
    acc=0;
    resetRenderPoses();
    const poses=sampleRenderPoses(DT);
    updateActors(0,poses);
    follow.reset(toRenderCameraTarget(poses[0]));
    layout(); hud();
    renderer.domElement.focus({preventScroll:true});
  }
  el("btn-start").addEventListener("click",reset);
  el("btn-restart").addEventListener("click",reset);
  el("btn-hud-restart").addEventListener("click",reset);
  el("btn-mute").addEventListener("click",()=>{
    muted=!muted; audio.setMuted(muted);
    el("btn-mute").textContent=muted?"×":"♪";
    el("btn-mute").setAttribute("aria-pressed",String(muted));
  });
  window.addEventListener("keydown",e=>{
    if(phase!=="playing"||!keys.has(e.code)) return;
    if(e.target instanceof HTMLButtonElement && e.code==="Space") return;
    e.preventDefault();
    if(touch){ touch=false; layout(); }
    input.onKeyDown(e.code,e.repeat);
  });
  window.addEventListener("keyup",e=>input.onKeyUp(e.code));
  window.addEventListener("blur",clearInput);
  document.addEventListener("visibilitychange",()=>{ if(document.hidden) clearInput(); });
  shell.addEventListener("pointerdown",e=>{
    if(e.pointerType==="touch"&&!touch){touch=true;layout();}
  },true);
  function release(e:PointerEvent){
    const b=held.get(e.pointerId);
    if(!b) return;
    held.delete(e.pointerId);
    if(!Array.from(held.values()).includes(b)){
      b.classList.remove("held"); input.onKeyUp(b.dataset.control!);
    }
  }
  for(const b of controls){
    b.addEventListener("pointerdown",e=>{
      if(phase!=="playing") return;
      e.preventDefault(); b.setPointerCapture(e.pointerId); held.set(e.pointerId,b);
      b.classList.add("held");input.onKeyDown(b.dataset.control!);
    });
    for(const type of ["pointerup","pointercancel","lostpointercapture"] as const) b.addEventListener(type,release);
  }
  function complete(){
    finalRank=race.order.indexOf(0)+1;
    phase=finalRank===1?"cleared":"failed";
    event("finished-"+finalRank);
    audio.updateContinuous({speed:0,carveIntensity:0,grounded:true,boosting:false,surface:"asphalt"});
    clearInput(); layout();
    el("result-title").textContent=finalRank===1?"冠军！":"第 "+finalRank+" 名";
    el("result-order").replaceChildren(...race.standings().map((idx,i)=>{
      const li=document.createElement("li");
      const rank=document.createElement("b");rank.textContent=String(i+1);
      const name=document.createElement("span");name.textContent=fleet[idx].name;
      const time=document.createElement("span");time.textContent=race.times[idx]?race.times[idx].toFixed(2)+" 秒":"仍在赛道";
      li.append(rank,name,time);return li;
    }));
    el("btn-restart").focus({preventScroll:true});
  }
  function step(){
    const touchDrift=Array.from(held.values()).some(button=>button.dataset.control==="Space");
    input.setTouchInput({throttle:touchDrift?1:0});
    const controls=input.consumeInput({autoMiniBoost:true});
    const oldDrift=player.drifting;
    const boosts=player.miniBoostCount;
    const hits=player.wallImpactCount;
    race.step(controls); activeTick=race.tick;
    if(race.started&&!driveCue){driveCue=true;event("race-launch");audio.playSpatialChime(0,.85);}
    if(controls.driftPressed){
      driftAttempts++;
      if(!player.drifting) notice(player.speed<7.5?"先加速，再转向漂移":"同时转向与漂移");
    }
    if(player.drifting&&!oldDrift) {event("drift-start");notice("漂移中 · 松开触发加速",.8);}
    if(oldDrift&&!player.drifting&&player.miniBoostCount===boosts){
      if(player.wallImpactCount===hits) notice("漂移未成 · 入弯多保持片刻");
      event("drift-cancelled");
    }
    if(controls.nitroPressed&&!player.nitroSlots&&!player.nitroTime) notice("氮气未满 · 漂移可充能");
    effects.update(DT,{...player,position:[player.x,player.y,player.z],
      slip:player.visualSlipAngle,viewportAspect:camera.aspect});
    // At full throttle the driven rear tires briefly scrub during the launch.
    const launchGrip=controls.throttle>0.9 && player.time<.38 && player.speed>0.8;
    if(launchGrip){
      effects.skids?.stamp(player.x,player.y,player.z,player.heading,.30,0,player.trackS);
      if(player.tick%3===0) bus.emit({
        kind:"ground_carve",tick:player.tick,position:[player.x,player.y,player.z],
        normal:player.normal,velocity:[player.vx,player.vy,player.vz],
        speed:player.speed,surface:"asphalt",intensity:.25,objectId:fleet[0].id,tag:"launch-grip",
      });
    } else if(launchSkidding) effects.skids?.breakTrack();
    launchSkidding=launchGrip;
    if(player.lap>1) complete();
  }
  function cameraTarget(){
    const bend=track.sampleAtS(player.trackS+Math.min(11,4+player.speed*.38));
    const anticipation=angle(bend.heading-player.heading);
    const heading=player.heading+T.MathUtils.clamp(anticipation,-.54,.54)*(player.speed>1?.46:0);
    return {...player,heading,slip:player.visualSlipAngle};
  }
  function drawMap(){
    const sx=(x:number)=>12+(x+61)*1.42;
    const sz=(z:number)=>12+(z+45)*1.4;
    context.clearRect(0,0,map.width,map.height);
    const frames=track.getFrames();
    context.beginPath();
    context.moveTo(sx(frames[0].x),sz(frames[0].z));
    for(const f of frames) context.lineTo(sx(f.x),sz(f.z));
    context.closePath();
    context.lineWidth=12;context.strokeStyle="#566573";context.stroke();
    context.lineWidth=6;context.strokeStyle="#2e3c4c";context.stroke();
    for(let i=actors.length-1;i>=0;i--){
      const s=race.cars[i].state;
      context.beginPath();context.arc(sx(s.x),sz(s.z),i===0?6:4.5,0,Math.PI*2);
      context.fillStyle=fleet[i].color;context.fill();
      if(i===0){context.lineWidth=1.5;context.strokeStyle="#fffae9";context.stroke();}
    }
  }
  function hud(){
    const ahead=track.sampleAtS(player.trackS+23);
    const now=track.sampleAtS(player.trackS);
    const bend=angle(ahead.heading-now.heading);
    displayedTurn=race.started&&Math.abs(angle(now.heading-player.heading))>1.8?"方向反了 · 掉头":
      player.checkpointIndex===3&&player.lapProgress>.95?"直行冲线":
        Math.abs(bend)>.27?(bend>0?"左弯":"右弯"):"沿路缘前进";
    el("rank").textContent=String(finalRank||race.standings().indexOf(0)+1);
    el("clock").textContent=player.time.toFixed(2).padStart(5,"0");
    el("speed").textContent=String(player.speedKmh).padStart(3,"0");
    el("progress-fill").style.width=(player.lapProgress*100)+"%";
    el("energy-fill").style.width=((player.nitroSlots+player.nitroGauge)/2*100)+"%";
    el("nitro").hidden=player.nitroSlots===0;
    const message=race.tick<statusUntil?status:player.drifting?"漂移中 · 松开触发加速":"";
    if(el("status").textContent!==message) el("status").textContent=message;
    const hint=!race.started?(touch?"按住油门起跑 · ‹ › 转向":"按住 ↑ 起跑 · ← → 转向"):
      (touch?displayedTurn+" · 漂移键自带油门":displayedTurn+" · 转向 + Shift 漂移"+(player.nitroSlots?" · Ctrl 氮气":""));
    if(el("hint").textContent!==hint) el("hint").textContent=hint;
    drawMap();
  }
  function resize(){
    world.resize(root.clientWidth,root.clientHeight,Math.min(devicePixelRatio||1,1.55));
    camera.aspect=root.clientWidth/Math.max(1,root.clientHeight);
    camera.zoom=camera.aspect<1?.88:1;
    camera.updateProjectionMatrix();
  }
  window.addEventListener("resize",resize);
  resize(); layout(); follow.reset(cameraTarget());

  let last=performance.now(),acc=0,presentationTime=0;
  type RacePose = typeof player & { cameraHeading: number };
  const snapshotPose = (r: RacePose): RacePose => ({...r,normal:[...r.normal]});
  const readRenderPose = (index:number): RacePose => ({
    ...race.cars[index].state,
    cameraHeading:index===0?cameraTarget().heading:race.cars[index].state.heading,
  });
  const blendPose = (a:Readonly<RacePose>,b:Readonly<RacePose>,f:number): RacePose=>{
    const l=lerpPresentationValue;
    return {...b,x:l(a.x,b.x,f),y:l(a.y,b.y,f),z:l(a.z,b.z,f),
      heading:lerpPresentationAngle(a.heading,b.heading,f),
      cameraHeading:lerpPresentationAngle(a.cameraHeading,b.cameraHeading,f),
      speed:l(a.speed,b.speed,f),steerAngle:l(a.steerAngle,b.steerAngle,f),
      visualSlipAngle:lerpPresentationAngle(a.visualSlipAngle,b.visualSlipAngle,f),boost:l(a.boost,b.boost,f),
      normal:[l(a.normal[0],b.normal[0],f),l(a.normal[1],b.normal[1],f),l(a.normal[2],b.normal[2],f)]};
  };
  const poseTracks=actors.map((_,i)=>createFixedStepPresentation(readRenderPose(i),snapshotPose,blendPose));
  function resetRenderPoses(){poseTracks.forEach((p,i)=>p.reset(readRenderPose(i)));}
  function sampleRenderPoses(remainder:number){return poseTracks.map(p=>p.sample(remainder,DT));}
  function toRenderCameraTarget(p:Readonly<RacePose>){
    return {...p,heading:p.cameraHeading,slip:p.visualSlipAngle};
  }
  function updateActors(dt:number,poses:ReadonlyArray<Readonly<RacePose>>){
    actors.forEach((actor,i)=>{
      const p=poses[i];
      actor.root.position.set(p.x,p.y,p.z); actor.root.rotation.y=p.heading;
      actor.setMotion({dt,speed:p.speed,steer:p.steerAngle,slip:p.visualSlipAngle,
        boost:p.boost,groundNormal:p.normal,reducedMotion});
    });
  }
  function frame(now:number){
    const dt=Math.min(Math.max((now-last)/1000,0),.22); last=now;
    if(phase==="playing"){
      acc+=dt;
      while(acc>=DT&&phase==="playing"){
        step();
        samplePlaytestSimulationTick();
        poseTracks.forEach((p,i)=>p.capture(readRenderPose(i)));
        acc-=DT;
      }
    } else acc=0;
    const poses=sampleRenderPoses(phase==="playing"?acc:DT);
    updateActors(dt,poses);
    if(phase==="menu"){
      const p=player;
      const f=new T.Vector3(-Math.sin(p.heading),0,-Math.cos(p.heading));
      const right=new T.Vector3(-f.z,0,f.x);
      const mobile=camera.aspect<1;
      const foot=hero.root.position;
      camera.position.copy(foot).addScaledVector(f,mobile?4.1:4.2)
        .addScaledVector(right,mobile?1.26:2.05).add(new T.Vector3(0,mobile?1.87:1.9,0));
      camera.lookAt(foot.clone().addScaledVector(f,mobile?0:.5)
        .addScaledVector(right,mobile?0:1.5).add(new T.Vector3(0,mobile?1.7:.99,0)));
    } else {
      follow.update(toRenderCameraTarget(poses[0]),dt);
    }
    if(phase==="playing"){
      audio.updateContinuous({speed:player.speed,carveIntensity:Math.abs(player.visualSlipAngle),
        grounded:true,boosting:player.boosting,surface:"asphalt"});
      hud();
    }
    presentationTime+=dt;
    world.update({time:presentationTime,dt,focus:hero.root.position,boost:phase==="playing"?poses[0].boost*.5:0,
      drift:poses[0].visualSlipAngle,speedNorm:poses[0].speed/35});
    world.render(dt);
    requestAnimationFrame(frame);
  }
  function bounds(object:T.Object3D, index?:number){
    camera.updateMatrixWorld();
    const box=index===undefined?new T.Box3().setFromObject(object):new T.Box3(
      new T.Vector3(-1.04,0,-1.4),new T.Vector3(1.04,1.72,1.43),
    ).applyMatrix4(new T.Matrix4().compose(
      object.position,object.quaternion,new T.Vector3(1,1,1),
    ));
    if(box.isEmpty()) return undefined;
    const v=new T.Vector3();
    let l=1,r=0,t=1,b=0;
    for(const x of [box.min.x,box.max.x]) for(const y of [box.min.y,box.max.y]) for(const z of [box.min.z,box.max.z]){
      v.set(x,y,z).project(camera);
      if(v.z>1||v.z< -1) continue;
      const nx=(v.x+1)/2,ny=(1-v.y)/2;
      l=Math.min(l,nx);r=Math.max(r,nx);t=Math.min(t,ny);b=Math.max(b,ny);
    }
    l=Math.max(0,l);t=Math.max(0,t);r=Math.min(1,r);b=Math.min(1,b);
    if(r>l&&b>t) return {x:l,y:t,w:r-l,h:b-t};
  }
  const liveArt = bindSceneLiveArtRecipe({
    scene,
    renderer,
    world,
    tintMaterials: true,
  });
  function getSceneObjects() {
    return [
      ...fleet.map((f,i)=>({sceneId,objectId:f.id,kind:i===0?"player":"rival",label:f.name,screenBounds:bounds(actors[i].root,i)})),
      {sceneId,objectId:"finish-line",kind:"finish",label:"起点 / 终点",screenBounds:bounds(finish)},
    ];
  }
  function getProjectionObjects() {
    return [...getSceneObjects(), liveArt.getDescriptor(sceneId)];
  }
  const stageBridge = createStageDirectEditBridge({
    getObjects: () => getProjectionObjects(),
    tuningSpecs: [],
    getTuning: () => ({}),
    onLiveObjectPatch: (objectId, patch, meta) => {
      const res = liveArt.applyObjectPatch(objectId, patch, {
        ...(meta.documentRevision !== undefined ? { documentRevision: meta.documentRevision } : {}),
        ...(meta.operationId ? { operationId: meta.operationId } : {}),
        applyPolicy: meta.applyPolicy,
      });
      if (!res) {
        return {
          ok: false,
          appliedRevision: meta.documentRevision ?? 0,
          applyPolicy: meta.applyPolicy,
          error: `Unsupported object patch target "${objectId}"`,
        };
      }
      return {
        ok: res.ok,
        appliedRevision: res.appliedRevision,
        applyPolicy: res.applyPolicy,
        props: res.props,
        ...(res.error ? { error: res.error } : {}),
      };
    },
    onRestart: () => {
      reset();
    },
    clearInputs: clearInput,
    suspendAudio: () => {
      audio.updateContinuous({speed:0,carveIntensity:0,grounded:true,boosting:false,surface:"asphalt"});
    },
    getStateSummary: () => ({
      sceneId,
      seed,
      phase,
      tick: activeTick,
      score: Math.round(player.lapProgress * 1000),
      ringsPassed: player.checkpointIndex,
      totalRings: 4,
      hull: 1,
      maxHull: 1,
      boostCharge: Math.min(1, (player.nitroSlots + player.nitroGauge) / 2),
    }),
    isReady: () => true,
  });
  const cleanupBridge = stageBridge.mountPreviewBridge();
  window.addEventListener("pagehide", (event) => {
    if (event.persisted) return;
    cleanupBridge();
    liveArt.dispose();
  });
  Object.assign(window,{__PRESSMAKE__:{getSnapshot(){
    const w=world.getTelemetry();
    return {schemaVersion:1,sceneId,seed,phase,tick:activeTick,
      metrics:{rendererBackend:"webgl2",degraded:false,postProcessActive:w.postProcessActive,
        iblLoaded:w.iblLoaded,lookPreset:world.look,renderCapabilityTier:w.tier,heroAssetKind:"glb-hero",
        foregroundBoxCityRatio:0,rank:finalRank||race.standings().indexOf(0)+1,rivalCount:3,
        playerX:player.x,playerY:player.z,actorArt:heroAppearance.caption,
        raceStarted:race.started,raceTime:race.tick*DT,lap:player.lap,lapProgress:player.lapProgress,
        checkpoints:player.checkpointIndex,finished:player.lap>1,speed:player.speedKmh,
        driftSuccess:player.miniBoostCount>0,driftAttempts,drifting:player.drifting,
        padBoosted:player.padBoostCount>0,boostSource:player.boostSource,wallHits:player.wallImpactCount,
        turn:displayedTurn,contactEventsCount:contacts,articulatedWheels:hero.getHeroInfo().articulatedWheels,
        frontWheelCount:hero.wheelRig.frontWheelCount,rearWheelCount:hero.wheelRig.rearWheelCount,
        driverArticulation:String(hero.root.userData.pressmakeDriverArticulation??"unknown"),
        driverBoneCount:heroSkinned?.skeleton.bones.length??0,
        surfaceTrailPoints:effects.getStats().skidPoints,...audio.getTelemetry()},
      recentEvents:[...recentEvents],
      objects:getSceneObjects(),
    };
  },
  getDriverPoseSample,
  getProjectionObjects,
  applyObjectPatch(objectId: string, patch: Record<string, unknown>, meta?: { documentRevision?: number; operationId?: string; applyPolicy?: "live" | "next_restart" }) {
    return liveArt.applyObjectPatch(objectId, patch, meta) ?? {
      ok: false,
      objectId,
      appliedKeys: [],
      rejectedKeys: Object.keys(patch ?? {}),
      props: {},
      appliedRevision: meta?.documentRevision ?? 0,
      applyPolicy: meta?.applyPolicy ?? "live",
      error: `Unknown object "${objectId}"`,
      ack: {
        ok: false,
        ...(meta?.operationId ? { operationId: meta.operationId } : {}),
        appliedRevision: meta?.documentRevision ?? 0,
        entityId: objectId,
        appliedProps: {},
        applyPolicy: meta?.applyPolicy ?? "live",
        error: `Unknown object "${objectId}"`,
      },
    };
  }}});
  (document.getElementById("btn-start") as HTMLButtonElement).disabled=false;
  requestAnimationFrame(frame);
}
