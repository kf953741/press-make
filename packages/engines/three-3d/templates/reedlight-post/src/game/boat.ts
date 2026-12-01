import * as T from "three";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";
import { rounded } from "./scenery.ts";
import { clamp, type Pose } from "./state.ts";
import { HULL_SECTIONS as SECTIONS, inWater } from "./river.ts";

function hullGeometry(inboard: boolean): T.BufferGeometry {
  const positions: number[] = [], colors: number[] = [], faces: number[] = [], uvs: number[] = [];
  const steps = 18;
  const keel = new T.Color("#24504e"), paint = new T.Color("#458178"), boot = new T.Color("#d7cfaa"), tint = new T.Color();
  SECTIONS.forEach(([z,b,h,keelY], row) => {
    for (let k=0;k<=steps;k++) {
      const t = k/steps;
      const angle = Math.PI*(t-.5);
      const low = keelY+(inboard ? .098 : 0);
      const x = Math.sin(angle)*(b-(inboard ? .031 : 0));
      const y = low+(h-low)*(1-Math.cos(angle));
      positions.push(x,y,z);
      const edge = Math.abs(2*t-1);
      tint.copy(keel).lerp(paint,Math.min(edge*1.08,1)).lerp(boot,edge ** 10 * .74);
      colors.push(tint.r,tint.g,tint.b);
      uvs.push(t,(z+1.96)/3.53);
      if(row&&k){
        const a=row*(steps+1)+k, b=a-(steps+1);
        faces.push(a,b-1,a-1,a,b,b-1);
      }
    }
  });
  const g=new T.BufferGeometry();
  g.setIndex(faces);
  g.setAttribute("position",new T.Float32BufferAttribute(positions,3));
  g.setAttribute("uv",new T.Float32BufferAttribute(uvs,2));
  g.setAttribute("color",new T.Float32BufferAttribute(colors,3));
  g.computeVertexNormals();
  return g;
}

function extMesh(parent:T.Object3D, g:T.BufferGeometry, material:T.Material, at:[number,number,number], scale:[number,number,number] = [1,1,1]):T.Mesh {
  const p=new T.Mesh(g,material);
  p.position.set(...at);
  p.scale.set(...scale);
  p.castShadow=true;
  p.receiveShadow=true;
  parent.add(p);
  return p;
}

function tube(parent:T.Object3D, material:T.Material, points:T.Vector3[], radius:number, closed=false):T.Mesh {
  return extMesh(parent,new T.TubeGeometry(new T.CatmullRomCurve3(points,closed,"centripetal"),Math.max(12,points.length*4),radius,7,closed),material,[0,0,0]);
}

export function buildSkiff(scene:T.Scene, timber:T.MeshStandardMaterial, rail:T.MeshStandardMaterial) {
  const root = new T.Group();
  root.name="Reedlight skiff";
  const hull = new T.Group();
  root.add(hull);
  scene.add(root);
  const painted = new T.MeshPhysicalMaterial({color:"#f8fae4",vertexColors:true,roughness:.33,clearcoat:.64,clearcoatRoughness:.32,side:T.DoubleSide});
  const inner = timber.clone();
  inner.side=T.DoubleSide;
  const rope = new T.MeshStandardMaterial({color:"#e4ca9b",roughness:.94});
  const brass = new T.MeshPhysicalMaterial({color:"#b67c4c",metalness:.42,roughness:.36,clearcoat:.33});
  const rim = new T.MeshPhysicalMaterial({color:"#efe2be",roughness:.4,clearcoat:.45});
  const keel = new T.MeshPhysicalMaterial({color:"#4f7770",roughness:.41,clearcoat:.43});
  extMesh(hull,hullGeometry(false),painted,[0,0,0]);
  extMesh(hull,hullGeometry(true),inner,[0,0,0]);
  const stern = new T.Shape();
  stern.moveTo(-.50,.54); stern.lineTo(.50,.54); stern.quadraticCurveTo(.36,-.27,0,-.267);
  stern.quadraticCurveTo(-.36,-.27,-.50,.54);
  extMesh(hull,new T.ExtrudeGeometry(stern,{depth:.036,bevelThickness:.022,bevelSize:.019,bevelSegments:2}),rail,[0,0,1.53]);
  const boundary=SECTIONS.map(([z,beam,y])=>new T.Vector3(-beam,y,z));
  boundary.push(...[...SECTIONS].reverse().map(([z,beam,y])=>new T.Vector3(beam,y,z)));
  tube(hull,rim,boundary,.057,true);
  tube(hull,keel,boundary.map((p)=>p.clone().multiply(new T.Vector3(.972,1,1)).add(new T.Vector3(0,-.102,0))),.034,true);
  for(let i=-2;i<=2;i++) rounded(hull,timber,[.194,.064,2.57-Math.abs(i)*.33],[i*.201,-.049,.109],.023);
  for(const z of [-.48,.55,1.26]) {
    rounded(hull,timber,[z===1.26 ? 1.05 : 1.35,.116,.287],[0,.284,z],.042);
    for (const x of [-.47,.47]) extMesh(hull,new T.SphereGeometry(.026,8,6),brass,[x,.351,z]);
  }
  const lantern=new T.Group();
  lantern.position.set(-.53,.40,1.28);
  hull.add(lantern);
  const lanternGlass=new T.MeshPhysicalMaterial({color:"#ffd897",emissive:"#fd9e3b",emissiveIntensity:1.5,clearcoat:.64,roughness:.28});
  rounded(lantern,brass,[.25,.1,.25],[0,.048,0],.04);
  rounded(lantern,lanternGlass,[.193,.228,.193],[0,.205,0],.032);
  rounded(lantern,brass,[.25,.082,.25],[0,.333,0],.037);
  for(const x of [-.094,.094]) for(const z of [-.094,.094]) rounded(lantern,brass,[.024,.227,.024],[x,.197,z],.007);
  extMesh(lantern,new T.TorusGeometry(.076,.014,5,21),brass,[0,.408,0]);
  const lamp=new T.PointLight("#ffab60",.4,2.8,2);
  lamp.position.set(0,.28,.02);
  lantern.add(lamp);
  const mooring=new T.TorusGeometry(.104,.025,7,26);
  const bowRope=extMesh(hull,mooring,rope,[0,.49,-1.31],[1.27,.84,1]);
  bowRope.rotation.x=-Math.PI/2;
  const pilot = new T.Group();
  pilot.position.set(0,.375,-.555);
  hull.add(pilot);
  const oars = [-1,1].map((side)=>{
    const group=new T.Group();
    group.position.set(side*.675,.46,-.06);
    hull.add(group);
    extMesh(hull,new T.CylinderGeometry(.057,.088,.143,10),brass,[side*.695,.426,-.061]);
    const dowel=extMesh(group,new T.CylinderGeometry(.045,.038,1.68,10),timber,[side*.403,0,0]);
    dowel.rotation.z=Math.PI/2*side;
    const paddle=extMesh(group,new RoundedBoxGeometry(.62,.060,.295,2,.056),timber,[side*1.397,-.052,0]);
    paddle.rotation.y=side*.073;
    rounded(group,keel,[.305,.059,.261],[side*1.513,-.052,0],.031);
    const tip=new T.Object3D();
    tip.position.set(side*1.65,-.065,0);
    group.add(tip);
    return { side, group, tip, world:new T.Vector3(), wasWet:false, lift:0 };
  });
  let cycle=0;

  return {
    root, deck: hull, pilot, oars,
    reset(){ cycle=0; oars.forEach((oar)=>{oar.wasWet=false;oar.lift=0;}); },
    animate(pose:Pose, seconds:number, dt:number, watching:boolean) {
      const motion=clamp(Math.abs(pose.speed)/4.2+Math.abs(pose.turn)*.49,0,1);
      cycle+=dt*(.48+motion*6.3);
      root.position.set(pose.x,.051+Math.sin(seconds*1.84)*.043,pose.z);
      root.rotation.y=pose.yaw;
      hull.rotation.set(.029*Math.cos(seconds*2.08)-motion*.027,.0,
        Math.sin(seconds*1.96)*.043+pose.turn*.051);
      pilot.rotation.set(Math.sin(cycle)*motion*.074, watching ? 2.83 : -.09, Math.sin(cycle*.52)*motion*.057);
      for(const oar of oars) {
        const phase=cycle+(oar.side===1 ? .24 : 0);
        const draw=Math.sin(phase), sink=Math.cos(phase);
        oar.group.rotation.y=oar.side*(.16 + draw*.51*motion);
        const dip=.15 - sink*.51*motion;
        oar.group.rotation.z=oar.side*dip;
        oar.group.rotation.x=draw*.31*motion;
        oar.tip.getWorldPosition(oar.world);
        const nearRail = inWater(oar.world.x,oar.world.z) ? 0 : 1;
        oar.lift += (nearRail-oar.lift)*(1-Math.exp(-11*dt));
        oar.group.rotation.z=oar.side*(dip*(1-oar.lift)+1.20*oar.lift);
        oar.tip.getWorldPosition(oar.world);
      }
      lamp.intensity=.48+Math.sin(seconds*3.1)*.045;
    },
  };
}
