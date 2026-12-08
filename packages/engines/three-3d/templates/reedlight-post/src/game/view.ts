import * as T from "three";
import {
  bindSceneLiveArtRecipe,
  type LiveArtRecipeDescriptor,
  type LiveArtRecipePatchResponse,
} from "@pressmake/three-runtime/live-art-recipe";
import type { BoundArtRecipe } from "@pressmake/three-runtime/look-spec-adapter";
import { buildSkiff } from "./boat.ts";
import { createCapys } from "./capy.ts";
import { buildRiver } from "./scenery.ts";
import type { Pose, Run, Tuning } from "./state.ts";
import { PIER, SHORE, WATER_LEVEL, inWater } from "./river.ts";
import { traceFenceLines } from "./fences.ts";
import { RIDER_STOPS, type RiderMode } from "./stack.ts";
import { RiverSurface } from "./water.ts";
import { SoftwareRiverSurface } from "./software-water.ts";

export interface ObjectRef {
  sceneId: string;
  objectId: string;
  kind: string;
  label: string;
  screenBounds?: { x: number; y: number; w: number; h: number };
}

interface View {
  render(run: Run, pose: Pose, dt: number, tuning: Tuning): void;
  reset(): void;
  objects(run: Run): ObjectRef[];
  getArtRecipeDescriptor(sceneId: string): LiveArtRecipeDescriptor;
  applyObjectPatch(
    objectId: string,
    patch: Readonly<Record<string, unknown>>,
    meta?: { documentRevision?: number; operationId?: string; applyPolicy?: "live" | "next_restart" },
  ): LiveArtRecipePatchResponse | null;
  dispose(): void;
  readonly ready: Promise<void>;
  readonly renderer: string;
}

function isSoftwareWebGlContext(context: WebGL2RenderingContext): boolean {
  try {
    const dbg = context.getExtension("WEBGL_debug_renderer_info");
    const raw = dbg ? context.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : context.getParameter(context.RENDERER);
    return typeof raw === "string" && /swiftshader|llvmpipe|lavapipe|softpipe|software/i.test(raw);
  } catch {
    return false;
  }
}

function spray(scene:T.Scene,water:RiverSurface | SoftwareRiverSurface) {
  const size=76;
  const sphereGeometry = new T.SphereGeometry(1,8,6);
  const dropMaterial = new T.MeshPhysicalMaterial({
    color:"#def4ef",roughness:.22,metalness:.09,clearcoat:.85,clearcoatRoughness:.17,
  });
  const drops=new T.InstancedMesh(sphereGeometry,dropMaterial,size);
  drops.frustumCulled=false;
  drops.instanceMatrix.setUsage(T.DynamicDrawUsage);
  scene.add(drops);
  const particles=Array.from({length:size},()=>({
    at:new T.Vector3(),velocity:new T.Vector3(),time:0,radius:0,
  }));
  const object=new T.Object3D();
  let cursor=0;
  let pattern=0;
  return {
    dispose() {
      drops.removeFromParent();
      drops.dispose();
      sphereGeometry.dispose();
      dropMaterial.dispose();
    },
    reset() { particles.forEach(point=>{point.time=0;}); },
    emit(at:T.Vector3,yaw:number,side:number,energy:number,count:number) {
      if(!inWater(at.x,at.z)) return;
      const x=Math.cos(yaw)*side,z=-Math.sin(yaw)*side;
      for(let i=0;i<count;i++){
        const drop=particles[cursor]!;
        const fan=(++pattern*2.39996)%(Math.PI*2);
        const scatter=(.35+i*.108)*energy;
        drop.at.set(at.x,WATER_LEVEL+.029+i*.015,at.z);
        drop.velocity.set(Math.cos(fan)*scatter+x*.93*energy,(.83+.29*i)*energy,Math.sin(fan)*scatter+z*.93*energy);
        drop.radius=(.022+.010*i)*(.73+.34*energy);
        drop.time=.40+.039*i;
        cursor=(cursor+1)%size;
      }
    },
    update(dt:number){
      particles.forEach((drop,index)=>{
        if(drop.time>0&&dt>0){
          drop.time-=dt;
          drop.velocity.y-=8.8*dt;
          drop.at.addScaledVector(drop.velocity,dt);
          if(drop.at.y<WATER_LEVEL){
            if(drop.radius>.032&&index%3===0) water.disturb(drop.at.x,drop.at.z,.079,.18);
            drop.time=0;
          }
        }
        if(drop.time>0){
          object.position.copy(drop.at);
          const radius=drop.radius*Math.min(drop.time/.12,1);
          object.scale.set(radius,radius*(1+.13*Math.abs(drop.velocity.y)),radius);
        }else{
          object.position.set(0,-100,0);
          object.scale.setScalar(.001);
        }
        object.updateMatrix();
        drops.setMatrixAt(index,object.matrix);
      });
      drops.instanceMatrix.needsUpdate=true;
    },
  };
}

function canvasFallback(stage: HTMLElement, canvas: HTMLCanvasElement): View {
  const ctx = canvas.getContext("2d")!;
  stage.append(canvas);
  let seconds=0;
  let activeRecipe: BoundArtRecipe | null = null;
  const fallbackArt = bindSceneLiveArtRecipe({
    scene: new T.Scene(),
    tintMaterials: false,
    onApply: (recipe) => { activeRecipe = recipe; },
  });
  const resize=()=>{ canvas.width=stage.clientWidth; canvas.height=stage.clientHeight; };
  window.addEventListener("resize",resize);
  resize();
  return {
    renderer:"canvas2d",
    ready:Promise.resolve(),
    reset(){seconds=0;},
    objects:()=>[],
    getArtRecipeDescriptor:(sceneId)=>fallbackArt.getDescriptor(sceneId),
    applyObjectPatch:(objectId,patch,meta)=>fallbackArt.applyObjectPatch(objectId,patch,meta),
    dispose(){window.removeEventListener("resize",resize);fallbackArt.dispose();},
    render(run,pose,dt) {
      seconds+=dt;
      const w=canvas.width,h=canvas.height;
      const unit=Math.min(w/23,h/18);
      const p=(x:number,z:number)=>[w*.5+(x-pose.x)*unit,h*.59+(z-pose.z)*unit] as const;
      const fade=ctx.createLinearGradient(0,0,w,h);
      fade.addColorStop(0,activeRecipe ? activeRecipe.palette.skyHorizon : "#40958f");
      fade.addColorStop(1,activeRecipe ? activeRecipe.palette.skyZenith : "#165d70");
      ctx.fillStyle=fade; ctx.fillRect(0,0,w,h);
      for(let j=0;j<50;j++) {
        const x=(j*87.1+seconds*12)%w,y=(j*17.39+Math.sin(seconds+j)*4)%h;
        ctx.strokeStyle="rgba(225,240,203,.19)"; ctx.lineWidth=1.1;
        ctx.beginPath();ctx.moveTo(x,y);ctx.quadraticCurveTo(x+8,y-4,x+15,y+.5);ctx.stroke();
      }
      for(const a of SHORE) {
        const [x,y]=p(a.x,a.z);
        ctx.fillStyle="#adb17c";ctx.beginPath();ctx.ellipse(x,y,a.rx*unit,a.rz*unit,.13,0,Math.PI*2);ctx.fill();
        ctx.fillStyle="#74864d";ctx.beginPath();ctx.ellipse(x,y-2,a.rx*unit*.86,a.rz*unit*.82,.13,0,Math.PI*2);ctx.fill();
      }
      ctx.fillStyle="#bd8a5d";
      const [dockX,dockY]=p(PIER.x-PIER.width/2,PIER.z-PIER.length/2);
      ctx.fillRect(dockX,dockY,PIER.width*unit,PIER.length*unit);
      traceFenceLines(ctx,p);
      run.pile.riders.forEach((rider,index)=>{
        if(rider.mode==="stacked")return;
        const [x,y]=p(rider.x,rider.z);
        ctx.strokeStyle="#f1d69d";ctx.lineWidth=2;ctx.beginPath();ctx.arc(x,y,.57*unit,0,Math.PI*2);ctx.stroke();
        ctx.fillStyle=RIDER_STOPS[index]!.tint;
        ctx.beginPath();ctx.ellipse(x,y,.35*unit,.29*unit,0,0,Math.PI*2);ctx.fill();
      });
      ctx.save();ctx.translate(w*.5,h*.59);ctx.rotate(-pose.yaw);
      ctx.fillStyle="#ebd0a1";ctx.beginPath();ctx.ellipse(0,0,.78*unit,1.76*unit,0,0,Math.PI*2);ctx.fill();
      ctx.strokeStyle="#45665e";ctx.lineWidth=.15*unit;ctx.stroke();
      ctx.strokeStyle="#c77f41";ctx.lineWidth=.085*unit;ctx.beginPath();ctx.moveTo(-1.92*unit,.07*unit);ctx.lineTo(1.92*unit,.07*unit);ctx.stroke();
      ctx.fillStyle="#a96448";ctx.beginPath();ctx.arc(0,-.35*unit,.34*unit,0,Math.PI*2);ctx.fill();
      run.pile.order.forEach((id,layer)=>{
        const rider=run.pile.riders[id]!;
        ctx.fillStyle=RIDER_STOPS[id]!.tint;
        ctx.beginPath();ctx.ellipse(rider.x*unit,(rider.z-layer*.32)*unit,.36*unit,.27*unit,rider.roll,0,Math.PI*2);ctx.fill();
      });
      ctx.restore();
    },
  };
}

function environment(renderer: T.WebGLRenderer): T.WebGLRenderTarget {
  const canvas = document.createElement("canvas");
  canvas.width=256; canvas.height=128;
  const ctx = canvas.getContext("2d")!;
  const sky = ctx.createLinearGradient(0,0,0,128);
  sky.addColorStop(0,"#83afd4");
  sky.addColorStop(.32,"#c1e1df");
  sky.addColorStop(.52,"#fff3cd");
  sky.addColorStop(.68,"#5b8774");
  sky.addColorStop(1,"#355960");
  ctx.fillStyle=sky;
  ctx.fillRect(0,0,256,128);
  const sun = ctx.createRadialGradient(84,40,2,84,40,36);
  sun.addColorStop(0,"#fffded");
  sun.addColorStop(.3,"#fff0b1bf");
  sun.addColorStop(1,"#fff0b100");
  ctx.fillStyle=sun;
  ctx.fillRect(40,3,86,77);
  const panorama = new T.CanvasTexture(canvas);
  panorama.colorSpace=T.SRGBColorSpace;
  panorama.mapping=T.EquirectangularReflectionMapping;
  const generator=new T.PMREMGenerator(renderer);
  const radiance=generator.fromEquirectangular(panorama);
  generator.dispose();
  panorama.dispose();
  return radiance;
}

export function createView(stage: HTMLElement): View {
  const canvas=document.createElement("canvas");
  const context=canvas.getContext("webgl2",{ alpha:false, antialias:false, powerPreference:"high-performance" });
  if(!context) return canvasFallback(stage,document.createElement("canvas"));
  const softwareRasterizer=isSoftwareWebGlContext(context);
  if(!softwareRasterizer && !context.getExtension("EXT_color_buffer_float")) return canvasFallback(stage,document.createElement("canvas"));
  const renderer=new T.WebGLRenderer({canvas,context,alpha:false,antialias:false,powerPreference:"high-performance"});
  renderer.toneMapping=T.ACESFilmicToneMapping;
  renderer.toneMappingExposure=1.035;
  renderer.shadowMap.enabled=!softwareRasterizer;
  renderer.shadowMap.type=T.PCFSoftShadowMap;
  canvas.setAttribute("aria-label","苇灯邮航三维水面");
  stage.append(canvas);

  const scene=new T.Scene(), bed=new T.Scene();
  const scenery=buildRiver(scene,softwareRasterizer ? null : bed);
  const reflection=softwareRasterizer ? null : environment(renderer);
  if (reflection) {
    scene.environment=reflection.texture;
    scene.environmentIntensity=.57;
  }
  const water=softwareRasterizer ? new SoftwareRiverSurface(renderer,scene) : new RiverSurface(renderer,bed,scene);
  const skiff=buildSkiff(scene,scenery.timber,scenery.rail);
  const capys=createCapys(scene,skiff.deck,skiff.pilot,softwareRasterizer);
  const splashes=spray(scene,water);
  const liveArt=bindSceneLiveArtRecipe({
    scene,
    extraScenes: softwareRasterizer ? [] : [bed],
    renderer,
    tintMaterials: true,
    onApply: (recipe) => water.setArtRecipePalette(recipe),
  });
  const camera=new T.PerspectiveCamera(38,1,.15,100);
  const position=new T.Vector3(), aim=new T.Vector3(), next=new T.Vector3(), look=new T.Vector3();
  const world=new T.Vector3(), projected=new T.Vector3();
  let seconds=0,sinceIdle=0,sinceBow=0,fresh=true,previousPhase="";
  const previousModes: Array<RiderMode | undefined> = [];

  function resize() {
    const width=Math.max(1,stage.clientWidth),height=Math.max(1,stage.clientHeight);
    camera.aspect=width/height;
    camera.fov=camera.aspect<.77?44:38;
    camera.updateProjectionMatrix();
    const dpr=softwareRasterizer ? .5 : Math.min(window.devicePixelRatio||1, camera.aspect<.77?1.45:1.55);
    renderer.setPixelRatio(dpr);
    renderer.setSize(width,height,false);
    if (water instanceof RiverSurface) water.resize(width,height,dpr);
    fresh=true;
  }
  window.addEventListener("resize",resize);
  resize();

  function reference(run: Run, objectId: string, label: string, kind: string, x: number, z: number, radius: number): ObjectRef {
    world.set(x,.65,z);
    projected.copy(world).project(camera);
    const sx=.5+projected.x*.5,sy=.5-projected.y*.5;
    const size=radius/Math.max(9,camera.position.distanceTo(world));
    const x0=Math.max(0,sx-size),y0=Math.max(0,sy-size*.85);
    const x1=Math.min(1,sx+size),y1=Math.min(1,sy+size*.85);
    return {sceneId:run.sceneId,objectId,label,kind,
      ...(x1>x0&&y1>y0 ? {screenBounds:{x:x0,y:y0,w:x1-x0,h:y1-y0}} : {}),
    };
  }

  return {
    renderer:"webgl2",
    ready:capys.ready,
    reset(){ seconds=0; sinceIdle=0; sinceBow=0; water.reset(); scenery.reset(); skiff.reset(); splashes.reset(); capys.reset(); previousModes.length=0; fresh=true; },
    dispose(){
      window.removeEventListener("resize",resize);
      liveArt.dispose();
      splashes.dispose();
      water.dispose();
      reflection?.dispose();
      renderer.dispose();
    },
    getArtRecipeDescriptor(sceneId) {
      return liveArt.getDescriptor(sceneId);
    },
    applyObjectPatch(objectId, patch, meta) {
      return liveArt.applyObjectPatch(objectId, patch, meta);
    },
    objects(run) {
      const refs=[reference(run,"post-skiff","水豚渡船","player",run.x,run.z,2.9),
        reference(run,"post-berth","苇灯邮站","landmark",PIER.x,PIER.z,2.2)];
      run.pile.riders.forEach((rider,index)=>{
        if(rider.mode==="waiting"||rider.mode==="swimming") refs.push(reference(run,"capy-"+index,RIDER_STOPS[index]!.name,"pickup",rider.x,rider.z,.85));
      });
      return refs;
    },
    render(run,pose,dt,tuning) {
      const paused=run.phase==="paused";
      const motion=paused ? 0 : dt;
      seconds+=motion;
      const portrait=camera.aspect<.77;
      const menu=run.phase==="menu";
      const passengers=run.pile.order.length;
      const upperDeck=Math.max(0,passengers-4);
      if(menu) {
        next.set(pose.x+(portrait?3.1:5.6),portrait?11.65:8.25,pose.z+(portrait?7.1:6.1));
        look.set(pose.x-(portrait?.17:1.6),.23,pose.z-(portrait?.77:1.36));
      } else {
        next.set(pose.x+(portrait?1.6:3.55),(portrait?13.25:9.0)+passengers*.175+upperDeck*.12,
          pose.z+(portrait?10.15:8.2)+upperDeck*.29);
        look.set(pose.x-Math.sin(pose.yaw)*pose.speed*.15,.27+passengers*.135,
          pose.z-1.40-Math.cos(pose.yaw)*pose.speed*.16);
      }
      const follow=fresh||previousPhase!==run.phase ? 1 : 1-Math.exp(-5.75*dt);
      position.lerp(next,follow);
      aim.lerp(look,follow);
      camera.position.copy(position);
      camera.lookAt(aim);
      camera.updateMatrixWorld(true);
      previousPhase=run.phase;
      fresh=false;
      scenery.update(seconds,run.pile,tuning.glow,pose,motion);
      skiff.animate(pose,seconds,motion,menu);
      capys.update(run,seconds,motion);
      run.pile.riders.forEach((rider,index)=>{
        const prior=previousModes[index];
        if(prior==="falling"&&rider.mode==="swimming") {
          water.disturb(rider.x,rider.z,.48,.39,true);
          world.set(rider.x,WATER_LEVEL,rider.z);
          splashes.emit(world,pose.yaw,index%2 ? -1 : 1,1.17,7);
        }
        if(prior==="hopping"&&rider.mode==="stacked") water.disturb(pose.x,pose.z,.24,.43);
        previousModes[index]=rider.mode;
      });
      for(const oar of skiff.oars) {
        const wet=oar.world.y<WATER_LEVEL+.042;
        if(wet&&!oar.wasWet&&run.phase==="playing") {
          const power=Math.min(1,Math.abs(pose.speed)/4.7+Math.abs(pose.turn)*.30);
          water.disturb(oar.world.x,oar.world.z,.23+power*.13,.25,true);
          if(Math.abs(pose.speed)>.8) splashes.emit(oar.world,pose.yaw,oar.side,.63+power*.46,5);
        }
        oar.wasWet=wet;
      }
      sinceBow+=motion;
      if(run.phase==="playing"&&pose.speed>2.7&&sinceBow>.21) {
        sinceBow=0;
        const sine=Math.sin(pose.yaw),cosine=Math.cos(pose.yaw);
        const energy=Math.min(1.02,pose.speed*.145);
        for(const side of [-1,1]) {
          world.set(pose.x-sine*1.57+cosine*side*.49,WATER_LEVEL,pose.z-cosine*1.57-sine*side*.49);
          splashes.emit(world,pose.yaw,side,energy,3);
          water.disturb(world.x,world.z,.077+energy*.031,.21);
        }
      }
      splashes.update(motion);
      sinceIdle+=motion;
      if(sinceIdle>.47) {
        const push=run.phase==="playing"?.088:.060;
        water.disturb(pose.x-Math.sin(pose.yaw)*.87,pose.z-Math.cos(pose.yaw)*.87,push,.39);
        sinceIdle=0;
      }
      skiff.deck.updateWorldMatrix(true,false);
      if (water instanceof SoftwareRiverSurface) {
        water.render(scene,camera,pose,skiff.deck.matrixWorld,seconds,tuning.waves,tuning.glow);
      } else {
        water.render(scene,camera,pose,skiff.deck.matrixWorld,seconds,motion,tuning.waves,.62+passengers*.26);
      }
    },
  };
}
