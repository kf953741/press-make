import * as THREE from "three";
import { mergeGeometries, mergeVertices } from "three/addons/utils/BufferGeometryUtils.js";
import { detailNoise, makeBulkheadMaterial, makeTerrainMaterial } from "./habitat-material";
import { placeFrostedPines } from "./frosted-pines";
import { biomeAt, CIRCUMFERENCE, climateWeights, heightAt, LENGTH, POSTS,
  railHeight, railLane, RAILS, RADIUS, randomFor, worldPoint, type Rail } from "./terrain";

export interface SceneryTarget {
  id: string;
  name: string;
  kind: string;
  body: THREE.Object3D;
}

export const SKY_LIGHT = new THREE.Vector3(-26,RADIUS+19,-LENGTH+4);
const UP = new THREE.Vector3(0,1,0);
const scratch = new THREE.Vector3();

const metal = new THREE.MeshStandardMaterial({color:"#687b83",metalness:.54,roughness:.48});
const footing = new THREE.MeshStandardMaterial({color:"#65594f",metalness:.32,roughness:.83});
const upperMetal = new THREE.MeshStandardMaterial({color:"#b0bec0",metalness:.47,roughness:.57});
const powder = new THREE.MeshStandardMaterial({color:"#c5d1cd",roughness:.81});
const amber = new THREE.MeshBasicMaterial({color:"#ffd8a3",toneMapped:true});

function p(u: number, s: number, h = heightAt(u,s)) {
  return new THREE.Vector3(...worldPoint(u,s,h));
}

function tube(points: THREE.Vector3[], material: THREE.Material, radius: number, sides = 8) {
  const mesh=new THREE.Mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(points),Math.max(12,points.length*3),radius,sides,false),material);
  mesh.receiveShadow=true;
  return mesh;
}

function beam(a: THREE.Vector3,b: THREE.Vector3,r: number,base: number,mat: THREE.Material) {
  const d=b.clone().sub(a);
  const mesh=new THREE.Mesh(new THREE.CylinderGeometry(r,base,d.length(),8),mat);
  mesh.position.copy(a).add(b).multiplyScalar(.5);
  mesh.quaternion.setFromUnitVectors(UP,d.normalize());
  mesh.receiveShadow=true;
  mesh.castShadow=true;
  return mesh;
}

function block(parent:THREE.Object3D,mat:THREE.Material,x:number,y:number,z:number,w:number,h:number,d:number) {
  const mesh=new THREE.Mesh(new THREE.BoxGeometry(w,h,d),mat);
  mesh.position.set(x,y,z);
  mesh.castShadow=true;
  mesh.receiveShadow=true;
  parent.add(mesh);
  return mesh;
}

function locate(object:THREE.Object3D,u:number,s:number,h:number,yaw=0) {
  object.position.set(...worldPoint(u,s,h));
  object.rotation.set(0,yaw,u/RADIUS,"ZYX");
}

function terrainMesh() {
  const longitude=234;
  const length=206;
  const count=(longitude+1)*(length+1);
  const pos=new Float32Array(count*3);
  const state=new Float32Array(count*3);
  const fields=new Float32Array(count*2);
  const index=new Uint32Array(longitude*length*6);
  for(let j=0;j<=length;j++){
    const s=j*LENGTH/length;
    for(let i=0;i<=longitude;i++){
      const u=(i/longitude-.5)*CIRCUMFERENCE;
      const w=climateWeights(u,s);
      const n=j*(longitude+1)+i;
      pos.set(worldPoint(u,s,heightAt(u,s,w)),n*3);
      state.set(w,n*3);
      fields.set([u,s],n*2);
      if(i<longitude&&j<length){
        const k=6*(j*longitude+i);
        index.set([n,n+1,n+longitude+1,n+1,n+longitude+2,n+longitude+1],k);
      }
    }
  }
  const geo=new THREE.BufferGeometry();
  geo.setAttribute("position",new THREE.BufferAttribute(pos,3));
  geo.setAttribute("climateMix",new THREE.BufferAttribute(state,3));
  geo.setAttribute("surfaceField",new THREE.BufferAttribute(fields,2));
  geo.setIndex(new THREE.BufferAttribute(index,1));
  geo.computeVertexNormals();
  const normals=geo.getAttribute("normal");
  for(let j=0;j<=length;j++){
    const a=j*(longitude+1),b=a+longitude;
    const x=normals.getX(a)+normals.getX(b);
    const y=normals.getY(a)+normals.getY(b);
    const z=normals.getZ(a)+normals.getZ(b);
    scratch.set(x,y,z).normalize();
    normals.setXYZ(a,scratch.x,scratch.y,scratch.z);
    normals.setXYZ(b,scratch.x,scratch.y,scratch.z);
  }
  const land=new THREE.Mesh(geo,makeTerrainMaterial());
  land.receiveShadow=true;
  return land;
}

function installCaps(scene: THREE.Scene) {
  const capGeometry=new THREE.CircleGeometry(RADIUS+.25,128);
  for(const forward of [true,false]) {
    const cap=new THREE.Mesh(capGeometry,makeBulkheadMaterial(forward));
    cap.position.set(0,RADIUS,forward?-LENGTH:.0);
    cap.rotation.y=forward?0:Math.PI;
    cap.name=forward?"north-bulkhead":"south-bulkhead";
    scene.add(cap);
  }

  const cool = new THREE.MeshBasicMaterial({color:"#91d0de"});
  const dim = new THREE.MeshStandardMaterial({color:"#738da5",metalness:.44,roughness:.73});
  for(const u of [-93,91,244]) {
    for(const s of [28,96,171,252,338,414]){
      const mark=new THREE.Group();
      locate(mark,u,s,heightAt(u,s)-.21,0);
      block(mark,dim,0,.21,0,.62,.40,2.5);
      block(mark,upperMetal,0,.39,0,.38,.11,2.07);
      block(mark,cool,0,.443,-.39,.15,.031,1.16);
      scene.add(mark);
    }
  }
}

function colored(geo: THREE.BufferGeometry,palette: string[],style: "leaf"|"stone"|"wood"|"ice") {
  const pos=geo.getAttribute("position");
  const shades=palette.map(v=>new THREE.Color(v));
  const rgb:number[]=[];
  const col=new THREE.Color();
  const roughness=style==="wood"?.14:style==="leaf"?.17:.12;
  for(let i=0;i<pos.count;i++){
    const x=pos.getX(i),y=pos.getY(i),z=pos.getZ(i);
    const lines=.5+.5*Math.sin((style==="stone"?12.5:3.8)*y+1.9*x+1.5*z+.45*Math.sin(8.1*x));
    const index=style==="leaf"?Math.max(0,Math.min(1,.45+y*.35+lines*.19)):style==="ice"?Math.max(0,Math.min(1,.61+y*.32)):lines;
    const scaled=index*(shades.length-1);
    const first=Math.min(shades.length-1,Math.floor(scaled));
    col.copy(shades[first]!).lerp(shades[Math.min(shades.length-1,first+1)]!,scaled-first);
    col.multiplyScalar((1-roughness)+roughness*Math.cos(9.6*x+5.4*y+7.9*z));
    rgb.push(col.r,col.g,col.b);
  }
  geo.setAttribute("color",new THREE.Float32BufferAttribute(rgb,3));
  return geo;
}

function splitRock(resolution:number,strata:boolean) {
  const shell = new THREE.IcosahedronGeometry(1, resolution + 1);
  shell.deleteAttribute("normal");
  shell.deleteAttribute("uv");
  const geo = mergeVertices(shell);
  shell.dispose();
  const attr=geo.getAttribute("position");
  for(let i=0;i<attr.count;i++){
    const x=attr.getX(i),y=attr.getY(i),z=attr.getZ(i);
    const wear=.94+.10*Math.sin(x*3.8+y*2.6+z*4.3)+.045*Math.sin(z*9.1-y*4.0);
    const crown = strata ? Math.min(y * wear, .71 + x * .14 - z * .11) : y * wear;
    attr.setXYZ(i,x*wear+y*.24,crown,z*wear+y*.13);
  }
  geo.computeVertexNormals();
  return colored(geo,strata?["#8e5033","#cf8254","#f3be83"]:["#5687a5","#a5cfdb","#d8e7ed"],strata?"stone":"ice");
}

function sandstone(vertexColors = true) {
  const material = new THREE.MeshStandardMaterial({ vertexColors, roughness: .86 });
  material.onBeforeCompile = shader => {
    shader.vertexShader = "varying vec3 rockP;\n" + shader.vertexShader.replace(
      "#include <begin_vertex>", "#include <begin_vertex>\nrockP=position;",
    );
    shader.fragmentShader = "varying vec3 rockP;\n" + detailNoise + "\n" + shader.fragmentShader.replace(
      "#include <color_fragment>",
      "#include <color_fragment>\n" +
      "float st=terrainNoise(rockP.xz*.94+rockP.yy*.42);\n" +
      "float phase=rockP.y*12.+rockP.x*1.7+rockP.z*.53+1.7*st;\n" +
      "float band=.5+.5*sin(phase);\n" +
      "float layer=(1.-smoothstep(.4,1.2,fwidth(phase)))*smoothstep(.64,.88,band);\n" +
      "diffuseColor.rgb*=vec3(.84,.81,.79)+vec3(.26,.24,.19)*st+vec3(.12,.095,.07)*layer;",
    );
  };
  material.customProgramCacheKey = () => "stratified-sandstone";
  return material;
}

function meadowTree(seed: number) {
  const rng=randomFor(seed);
  const pieces: THREE.BufferGeometry[]=[];
  const trunk=new THREE.CylinderGeometry(.10,.21,2.7,9,1).toNonIndexed();
  trunk.rotateZ(-.10); trunk.translate(.08,1.08,0);
  pieces.push(colored(trunk,["#5b5137","#998460"],"wood"));
  for(let i=0;i<6;i++){
    const a=i/6*Math.PI*2;
    const r=.58+rng()*.57;
    const leaf=new THREE.IcosahedronGeometry(1,2);
    const attr=leaf.getAttribute("position");
    for(let j=0;j<attr.count;j++){
      const x=attr.getX(j),y=attr.getY(j),z=attr.getZ(j);
      const fullness=.90+.14*Math.sin(8.5*x+4.6*z+3.1*y)+.085*Math.sin(13.3*z+5.9*x);
      attr.setXYZ(j,x*fullness,y*fullness,z*fullness);
    }
    leaf.scale(.68+rng()*.32,.53+rng()*.32,.64+rng()*.43);
    const branch=colored(leaf,["#416744","#6d9050","#abc35d"],"leaf");
    branch.translate(Math.cos(a)*r,1.43+rng()*1.11,Math.sin(a)*r);
    branch.computeVertexNormals();
    pieces.push(branch);
  }
  return mergeGeometries(pieces)!;
}

function grassClump() {
  const rng=randomFor(67);
  const pos:number[]=[];const colors:number[]=[];
  const tip=new THREE.Color("#b6ca62");
  const root=new THREE.Color("#4c763c");
  const col=new THREE.Color();
  for(let i=0;i<6;i++){
    const a=rng()*Math.PI*2;
    const x=Math.cos(a),z=Math.sin(a);
    const h=.23+rng()*.49;
    const w=.020+rng()*.026;
    const r=.035+rng()*.064;
    pos.push(x*r-z*w,0,z*r+x*w,x*r+z*w,0,z*r-x*w,x*(r+.16),h,z*(r+.17));
    for(let j=0;j<3;j++){
      col.copy(root).lerp(tip,j===2?.85+rng()*.13:rng()*.30);
      colors.push(col.r,col.g,col.b);
    }
  }
  const g=new THREE.BufferGeometry();
  g.setAttribute("position",new THREE.Float32BufferAttribute(pos,3));
  g.setAttribute("color",new THREE.Float32BufferAttribute(colors,3));
  g.computeVertexNormals();
  return g;
}

type Placement = [number,number,number,number,number];
function installFoliage(scene: THREE.Scene,seed:number) {
  const rng=randomFor(seed+238);
  const grassTime={value:0};
  const grass=new THREE.MeshStandardMaterial({vertexColors:true,roughness:.93,side:THREE.DoubleSide});
  grass.onBeforeCompile=shader=>{
    shader.uniforms.age=grassTime;
    shader.vertexShader="uniform float age;\n"+shader.vertexShader.replace("#include <begin_vertex>",[
      "#include <begin_vertex>",
      "float noise=sin(age*2.1+instanceMatrix[3].x*.24+instanceMatrix[3].z*.19);",
      "transformed.x+=noise*pow(max(transformed.y,0.),1.49)*.42;",
    ].join("\n"));
  };
  grass.customProgramCacheKey=()=> "climate-ring-grass";
  const tree=new THREE.MeshStandardMaterial({vertexColors:true,roughness:.91,side:THREE.DoubleSide});
  const stone=sandstone();
  const icy=new THREE.MeshPhysicalMaterial({vertexColors:true,metalness:.10,roughness:.37,clearcoat:.43,clearcoatRoughness:.37});
  const ice=splitRock(1,false);
  const shale=splitRock(2,true);
  const blades=grassClump();
  const trees=[meadowTree(15),meadowTree(55)];
  const instance=new THREE.Object3D();
  const tint=new THREE.Color();

  function add(geo:THREE.BufferGeometry,mat:THREE.Material,items:Placement[],shadows:boolean) {
    if(!items.length)return;
    const bank=new THREE.InstancedMesh(geo,mat,items.length);
    bank.castShadow=shadows;bank.receiveShadow=true;
    items.forEach(([u,s,x,y,z],i)=>{
      const h=heightAt(u,s)-Math.min(.28,y*.12);
      locate(instance,u,s,h,rng()*Math.PI*2);
      instance.scale.set(x,y,z);
      instance.updateMatrix();
      bank.setMatrixAt(i,instance.matrix);
      bank.setColorAt(i,tint.setHSL(.12+rng()*.044,.11,.81+rng()*.17));
    });
    scene.add(bank);
  }

  for(let chunk=0;chunk<7;chunk++){
    const base=14+chunk*64;
    const greens:Placement[]=[];
    const lowTrees:Placement[]=[];
    const warm:Placement[]=[];
    const cold:Placement[]=[];
    for(let j=0;j<385;j++){
      const s=Math.min(LENGTH-9,base+rng()*63);
      const u=165+(rng()-.5)*167;
      if(biomeAt(u,s)!=="meadow") continue;
      const size=.42+rng()**1.6*1.41;
      greens.push([u,s,size*1.19,size,size]);
      if(j%16===0){
        const m=1.2+rng()**1.7*1.9;
        lowTrees.push([u,s,m*(.8+rng()*.36),m,m*(.78+rng()*.48)]);
      }
    }
    // Heavier grass grows in drifts within the meadow, with open ground between them.
    for(let patch=0;patch<13;patch++){
      const centerU=119+rng()*90;
      const centerS=Math.min(LENGTH-15,base+rng()*59);
      const spread=6+rng()*8;
      for(let j=0;j<142;j++){
        const angle=rng()*Math.PI*2;
        const distance=spread*Math.sqrt(rng());
        const u=centerU+Math.cos(angle)*distance;
        const s=centerS+Math.sin(angle)*distance*.74;
        if(biomeAt(u,s)!=="meadow") continue;
        if(POSTS.some(post=>Math.hypot(post.u-u,post.s-s)<7)) continue;
        const height=.73+rng()**1.4*1.46;
        const width=1.0+rng()*.82;
        greens.push([u,s,width,height,width]);
      }
    }
    for(let j=0;j<25;j++){
      const s=Math.min(LENGTH-9,base+rng()*63);
      const u=-166+(rng()-.5)*145;
      const size=.52+rng()**2.5*5.0;
      if(biomeAt(u,s)==="sand")warm.push([u,s,size*(.83+rng()*.87),size*(.56+rng()*.45),size*1.1]);
      const x=(rng()-.5)*139;
      if(Math.abs(x)>13&&biomeAt(x,s)==="snow") {
        const t=.55+rng()**2*2.86;
        cold.push([x,s,t*.61,t*1.54,t*(.4+rng()*.56)]);
      }
    }
    add(blades,grass,greens,false);
    add(trees[chunk%2]!,tree,lowTrees,true);
    add(shale,stone,warm,true);
    add(ice,icy,cold,true);
  }
  return grassTime;
}

function installDesertArches(scene:THREE.Scene) {
  const silica = sandstone();
  const arches = [[-178,222,12.1,8.4],[-123,128,8.6,5.0]] as const;
  const color = new THREE.Color();
  const chalk = new THREE.Color("#e3a367");
  const clay = new THREE.Color("#9d5731");
  for(const [u,s,w,h] of arches) {
    const controls:THREE.Vector3[]=[];
    for(let i=0;i<=15;i++){
      const a=Math.PI*i/15;
      const d=u+Math.cos(a)*w;
      const z=s+Math.sin(a*2.1)*3.25;
      controls.push(p(d,z,heightAt(d,z)-1+Math.sin(a)*h));
    }
    const g=new THREE.TubeGeometry(new THREE.CatmullRomCurve3(controls),64,1.72,14,false);
    const attr=g.getAttribute("position"),rgb:number[]=[];
    for(let i=0;i<attr.count;i++){
      const wave=.5+.5*Math.sin(attr.getZ(i)*.9+attr.getX(i)*2.6+.7*Math.sin(attr.getY(i)*1.26));
      color.copy(clay).lerp(chalk,wave*.65+.16);
      rgb.push(color.r,color.g,color.b);
    }
    g.setAttribute("color",new THREE.Float32BufferAttribute(rgb,3));
    const arch=new THREE.Mesh(g,silica);
    arch.castShadow=true;
    arch.receiveShadow=true;
    scene.add(arch);
  }
}

function createRail(rail: Rail) {
  const root=new THREE.Group();
  root.name=rail.id;
  const points=Array.from({length:27},(_,i)=>{
    const s=rail.start+(rail.end-rail.start)*i/26;
    return p(railLane(rail,s),s,railHeight(rail,s));
  });
  const trim=points.map((pos,i)=>{
    const s=rail.start+(rail.end-rail.start)*i/26;
    return p(railLane(rail,s),s,railHeight(rail,s)+.137);
  });
  const near=tube(points,metal,.118,9);
  near.castShadow=true;
  root.add(near,tube(trim,amber,.025,6));
  for(let s=rail.start+4;s<rail.end-4;s+=8.2){
    const u=railLane(rail,s),h=railHeight(rail,s);
    const top=p(u,s,h-.06);
    for(const sign of [-1,1]){
      const side=u+sign*(.57+(h-heightAt(u,s))*.23);
      root.add(beam(p(side,s-.58,heightAt(side,s-.58)-.3),top,.062,.111,footing));
    }
  }
  return root;
}

function makeSensors(scene:THREE.Scene) {
  const target:SceneryTarget[]=[];
  const indicators:Array<{ lamp:THREE.MeshBasicMaterial; rotor:THREE.Group; start:THREE.Color }>=[];
  POSTS.forEach((post,index)=>{
    const root=new THREE.Group();
    const c=new THREE.Color(post.color);
    const bulb=new THREE.MeshBasicMaterial({color:c.clone(),toneMapped:true});
    const mastPaint = new THREE.MeshStandardMaterial({color:index===2?"#c88b69":index===1?"#8eab7c":"#7ca1ab",metalness:.24,roughness:.55});
    locate(root,post.u,post.s,heightAt(post.u,post.s)-.13,0);
    root.name=post.id;
    for(const side of [-1,1]){
      const x=side*5.55;
      block(root,footing,x,.11,0,.88,.20,1.12);
      root.add(beam(new THREE.Vector3(x,0,0),new THREE.Vector3(x,6.15,0),.066,.101,metal));
      block(root,mastPaint,x,4.33,0,.57,2.26,.42);
      block(root,bulb,x,4.40,.245,.29,1.62,.08);
    }
    block(root,mastPaint,0,6.03,0,11.82,.39,.38);
    for(let x=-4;x<=4;x+=1.6)block(root,bulb,x,5.80,.02,.48,.079,.26);
    const rotor=new THREE.Group();
    rotor.position.set(0,6.51,.04);
    for(let blade=0;blade<3;blade++){
      const dir=blade/3*Math.PI*2;
      const tip=new THREE.Vector3(Math.cos(dir)*.76,0,Math.sin(dir)*.76);
      rotor.add(beam(new THREE.Vector3(),tip,.026,.04,powder));
      const cup = new THREE.Mesh(new THREE.SphereGeometry(.127,9,6),upperMetal);
      cup.position.copy(tip);
      cup.scale.y=.69;
      rotor.add(cup);
    }
    root.add(rotor);
    scene.add(root);
    indicators.push({ lamp:bulb,rotor,start:c});
    target.push({id:post.id,name:post.name,kind:"checkpoint",body:root});
  });
  return {target,indicators};
}

export function createScenery(scene: THREE.Scene,seed:number) {
  scene.add(terrainMesh());
  installCaps(scene);
  const grassTime=installFoliage(scene,seed);
  installDesertArches(scene);
  const sensors=makeSensors(scene);
  const targets=[...sensors.target];
  RAILS.forEach(rail=>{
    const body=createRail(rail);
    scene.add(body);
    targets.push({id:rail.id,name:rail.name,kind:"scenery",body});
  });
  const complete = new THREE.Color("#e1ffa1");
  return {
    ready:placeFrostedPines(scene,seed),
    targets,
    animate(time:number,mask:number) {
      grassTime.value=time;
      sensors.indicators.forEach((thing,i)=>{
        thing.rotor.rotation.y=time*(3.5+i*.35);
        thing.lamp.color.copy((mask&(1<<i))?complete:thing.start).multiplyScalar(1+.20*Math.sin(time*3.8+i));
      });
    },
  };
}
