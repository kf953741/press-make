import * as THREE from "three";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/addons/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/addons/postprocessing/OutputPass.js";
import { ShaderPass } from "three/addons/postprocessing/ShaderPass.js";
import { FXAAShader } from "three/addons/shaders/FXAAShader.js";
import { createScenery, SKY_LIGHT, type SceneryTarget } from "./scenery";
import { createRiderModel } from "./rider-look";
import { createRiderKinematics } from "./rider-frame";
import { makeSnowfall, makeRiderTrail } from "./effects";
import { clamp, climateWeights, damp, heightAt, LENGTH, RADIUS, smooth, worldPoint, wrapDelta } from "./terrain";
import type { Motion, Rider, Tuning } from "./ride";

export interface ProjectedObject {
  sceneId:string;
  objectId:string;
  kind:string;
  label:string;
  screenBounds?:{x:number;y:number;w:number;h:number};
}

function contactShadow() {
  const mask=document.createElement("canvas");
  mask.width=mask.height=96;
  const paint=mask.getContext("2d")!;
  const fade=paint.createRadialGradient(48,48,2,48,48,47);
  fade.addColorStop(0,"rgba(18,26,47,.79)");
  fade.addColorStop(.30,"rgba(23,33,54,.55)");
  fade.addColorStop(.72,"rgba(37,39,66,.16)");
  fade.addColorStop(1,"rgba(33,40,61,0)");
  paint.fillStyle=fade;
  paint.fillRect(0,0,96,96);
  const material=new THREE.MeshBasicMaterial({
    map:new THREE.CanvasTexture(mask),transparent:true,depthWrite:false,toneMapped:false,
    polygonOffset:true,polygonOffsetFactor:-3,
  });
  return new THREE.Mesh(new THREE.PlaneGeometry(1.49,2.34),material);
}

export function createView(host: HTMLElement, seed: number) {
  const scene=new THREE.Scene();
  scene.background=new THREE.Color("#768baa");
  scene.fog=new THREE.FogExp2("#8295aa",.00106);
  const camera=new THREE.PerspectiveCamera(62,1,.075,690);
  const renderer=new THREE.WebGLRenderer({alpha:false,antialias:true,powerPreference:"high-performance"});
  renderer.outputColorSpace=THREE.SRGBColorSpace;
  renderer.toneMapping=THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure=1.00;
  renderer.shadowMap.enabled=true;
  renderer.shadowMap.type=THREE.PCFSoftShadowMap;
  renderer.domElement.className="ride-canvas";
  renderer.domElement.setAttribute("aria-label","气候环舱滑行画面");
  renderer.domElement.setAttribute("data-pressmake-surface","game");
  host.append(renderer.domElement);

  const composer=renderer.extensions.has("EXT_color_buffer_float")?new EffectComposer(renderer):null;
  const glow=new UnrealBloomPass(new THREE.Vector2(800,560),.19,.52,2.85);
  const antialias = composer ? new ShaderPass(FXAAShader) : null;
  if(composer){
    composer.addPass(new RenderPass(scene,camera));
    composer.addPass(glow);
    composer.addPass(new OutputPass());
    composer.addPass(antialias!);
  }
  const sun=new THREE.DirectionalLight("#ffe1b6",3.05);
  sun.castShadow=true;
  sun.shadow.mapSize.set(1536,1536);
  sun.shadow.camera.left=-34;
  sun.shadow.camera.right=34;
  sun.shadow.camera.top=34;
  sun.shadow.camera.bottom=-34;
  sun.shadow.camera.near=16;
  sun.shadow.camera.far=175;
  sun.shadow.bias=-.00028;
  sun.shadow.normalBias=.065;
  sun.shadow.radius=2.8;
  const fill=new THREE.DirectionalLight("#b4d8fd",.46);
  fill.position.set(43,133,8);
  const bounce=new THREE.DirectionalLight("#bac6fc",.43);
  bounce.position.set(-62,2,-29);
  scene.add(sun,sun.target,fill,bounce,new THREE.HemisphereLight("#dae7fa","#bcc8d2",1.61));
  scene.add(new THREE.AmbientLight("#c8ceeb",.28));

  const world=createScenery(scene,seed);
  const rider=createRiderModel();
  const kin=createRiderKinematics();
  const {foot,ground,radialUp,radialAcross,groundUp,forward}=kin;
  const flakes=makeSnowfall(seed);
  const trail=makeRiderTrail(seed,kin);
  const shadow=contactShadow();
  shadow.renderOrder=2;
  scene.add(rider.root,flakes.cloud,trail.vapour,trail.track,shadow);
  const targets:SceneryTarget[]=[
    {id:"rider",name:"雪地维护员",kind:"player",body:rider.root},
    ...world.targets,
  ];

  let portrait=false;
  let pixels=720;
  let fresh=true;
  let orbitYaw=0,orbitPitch=0;
  let chaseYaw=0;
  let cameraBank=0;
  let projectedAt=-10;
  let objects:ProjectedObject[]=[];
  let selected:SceneryTarget|undefined;
  let highlight:THREE.Box3Helper|null=null;

  const lastFoot=new THREE.Vector3();
  const facing=new THREE.Vector3();
  const across=new THREE.Vector3();
  const camPos=new THREE.Vector3(),camAim=new THREE.Vector3(),requestedEye=new THREE.Vector3();
  const cameraUp=new THREE.Vector3();
  const sunDir=new THREE.Vector3();
  const axis=new THREE.Vector3(0,0,1);
  const box=new THREE.Box3();
  const corner=new THREE.Vector3();
  const ray=new THREE.Raycaster();

  function resize() {
    const w=Math.max(host.clientWidth,1),h=Math.max(host.clientHeight,1);
    portrait=w/h<.77;
    const pixelRatio=Math.min(devicePixelRatio||1,portrait?1.12:1.26);
    renderer.setPixelRatio(pixelRatio);
    renderer.setSize(w,h,false);
    const compositionRatio = Math.min(pixelRatio,1.17);
    composer?.setPixelRatio(compositionRatio);
    composer?.setSize(w,h);
    antialias?.uniforms.resolution.value.set(1/(w*compositionRatio),1/(h*compositionRatio));
    camera.aspect=w/h;
    camera.updateProjectionMatrix();
    glow.strength=portrait ? .14 : .19;
    pixels=h*pixelRatio;
    fresh=true;
  }
  new ResizeObserver(resize).observe(host);
  resize();

  function insideChamber(eye:THREE.Vector3) {
    const arc=Math.atan2(eye.x,RADIUS-eye.y)*RADIUS;
    const s=clamp(-eye.z,2.4,LENGTH-2.4);
    const h=RADIUS-Math.hypot(eye.x,RADIUS-eye.y);
    return eye.set(...worldPoint(arc,s,Math.max(h,heightAt(arc,s)+1.54)));
  }

  function followHeading(state:Rider,m:Motion,dt:number) {
    const velocity=Math.hypot(state.vLane,state.vTrack);
    const travelWeight=smooth(2,18,velocity)*.79;
    const normalization=1/Math.max(velocity,.001);
    const flowU=Math.sin(m.heading)*(1-travelWeight)+state.vLane*normalization*travelWeight;
    const flowS=Math.cos(m.heading)*(1-travelWeight)+state.vTrack*normalization*travelWeight;
    const desired=flowU*flowU+flowS*flowS>.045 ? Math.atan2(flowU,flowS) : chaseYaw;
    const yawError=wrapDelta(desired-chaseYaw,2*Math.PI);
    chaseYaw=fresh ? desired : chaseYaw+damp(0,yawError,7.4,dt);
    return chaseYaw-orbitYaw;
  }

  function project(sceneId:string) {
    objects=targets.map(({id,name,kind,body})=>{
      box.setFromObject(body);
      let minX=1,minY=1,maxX=0,maxY=0,visible=false;
      for(let i=0;i<8;i++){
        corner.set(i&1?box.max.x:box.min.x,i&2?box.max.y:box.min.y,i&4?box.max.z:box.min.z).project(camera);
        if(corner.z<-1||corner.z>1)continue;
        const x=.5+.5*corner.x,y=.5-.5*corner.y;
        minX=Math.min(minX,x);minY=Math.min(minY,y);maxX=Math.max(maxX,x);maxY=Math.max(maxY,y);
        visible=true;
      }
      const x=clamp(minX,0,1),y=clamp(minY,0,1),w=clamp(maxX,0,1)-x,h=clamp(maxY,0,1)-y;
      return {sceneId,objectId:id,kind,label:name,...(visible&&w>.001&&h>.001?{screenBounds:{x,y,w,h}}:{})};
    });
  }

  function draw(state:Rider,m:Motion,time:number,dt:number,tuning:Tuning) {
    const onRail=state.rail!==null;
    kin.update(m,onRail);
    if(foot.distanceToSquared(lastFoot)>16**2)fresh=true;
    lastFoot.copy(foot);
    rider.root.position.copy(kin.rootPos);
    rider.root.quaternion.copy(kin.rootRotation);
    rider.pose(m,time,dt,onRail);
    const edge=kin.boardTilt;

    const lookHeading=followHeading(state,m,dt);
    facing.copy(radialAcross).multiplyScalar(Math.sin(lookHeading)).addScaledVector(axis,-Math.cos(lookHeading));
    across.crossVectors(facing,radialUp).normalize();
    const speed=clamp(m.speed/38,0,1);
    const backward=(portrait?7.62:7.12)+speed*1.1;
    const lateral=state.phase==="menu"?(portrait?-.72:-2.48):(portrait ? .36:.64);
    requestedEye.copy(foot).addScaledVector(facing,-backward)
      .addScaledVector(radialUp,(portrait?2.56:2.46)+speed*.44-.18*m.lift)
      .addScaledVector(across,lateral+edge*.41);
    insideChamber(requestedEye);
    camAim.copy(foot).addScaledVector(facing,8.8+4.5*speed)
      .addScaledVector(radialUp,2.98+orbitPitch*8.9+.63*m.lift);
    const targetBank=tuning.cameraMotion ? -.11*edge*speed : 0;
    if(fresh){
      camPos.copy(requestedEye);
      cameraUp.copy(radialUp);
      cameraBank=targetBank;
      camera.fov=portrait?73:63;
    } else {
      camPos.lerp(requestedEye,1-Math.exp(-dt*10.6));
      insideChamber(camPos);
      cameraUp.lerp(radialUp,1-Math.exp(-dt*9.2)).normalize();
      cameraBank=damp(cameraBank,targetBank,8.5,dt);
    }
    camera.position.copy(camPos);
    camera.up.copy(cameraUp).applyAxisAngle(facing,cameraBank);
    camera.lookAt(camAim);
    const fov=(portrait?73:63)+(tuning.cameraMotion ? 3.8*speed+(state.boosting ? 1.7 : 0) : 0);
    camera.fov=damp(camera.fov,fov,5.6,dt);
    camera.updateProjectionMatrix();

    const texel=68/1536;
    sun.target.position.copy(foot).addScaledVector(forward,5.5);
    sun.target.position.set(
      Math.round(sun.target.position.x/texel)*texel,
      Math.round(sun.target.position.y/texel)*texel,
      Math.round(sun.target.position.z/texel)*texel,
    );
    sunDir.subVectors(SKY_LIGHT,sun.target.position).normalize();
    sun.position.copy(sun.target.position).addScaledVector(sunDir,89);
    shadow.position.copy(ground).addScaledVector(groundUp,.026);
    shadow.quaternion.setFromUnitVectors(axis,groundUp);
    const gap=foot.distanceTo(ground);
    shadow.scale.setScalar(1+.24*gap);
    shadow.material.opacity=.82/(1+1.25*gap);
    world.animate(time,state.sampleMask);
    const snowWeight=climateWeights(m.lane,m.s)[0];
    flakes.frame(m,time,tuning.snowfall*snowWeight*(portrait ? .77:1),pixels);
    if(m.boostPower>.08)rider.locateExhaust(kin.nozzleLeft,kin.nozzleRight,kin.nozzleDir);
    trail.frame(m,state,dt,pixels);
    if(highlight){
      highlight.visible=selected!==undefined;
      if(selected)highlight.box.setFromObject(selected.body);
    }
    if(composer) composer.render(dt);
    else renderer.render(scene,camera);
    if(fresh||time-projectedAt>.105){project(state.sceneId);projectedAt=time;}
    fresh=false;
  }

  return {
    render:draw,ready:world.ready,
    reset(){fresh=true;orbitPitch=0;orbitYaw=0;trail.clearTrail();},
    orbit(dx:number,dy:number) {
      orbitYaw=clamp(orbitYaw+dx*.0036,-.62,.62);
      orbitPitch=clamp(orbitPitch+dy*.0039,-.62,.64);
    },
    getObjects:()=>objects,
    pickAtNormalized(x:number,y:number){
      if(!Number.isFinite(x+y)||x<0||y<0||x>1||y>1)return null;
      ray.setFromCamera(new THREE.Vector2(x*2-1,1-y*2),camera);
      let closest=Infinity,result:ProjectedObject|null=null;
      for(const target of targets){
        const hit=ray.intersectObject(target.body,true)[0];
        if(hit&&hit.distance<closest){result=objects.find(o=>o.objectId===target.id)??null;closest=hit.distance;}
      }
      return result;
    },
    select(id:string|null){
      selected=id?targets.find(t=>t.id===id):undefined;
      if(selected&&!highlight){
        highlight=new THREE.Box3Helper(new THREE.Box3(),"#ffca81");
        scene.add(highlight);
      }
    },
  };
}
