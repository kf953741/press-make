import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { detailNoise } from "./habitat-material";
import { biomeAt, heightAt, RADIUS, randomFor, worldPoint } from "./terrain";

const species = ["Pine_1", "Pine_2", "Pine_5"] as const;
const FOREST_COLOR = ["#8dc0ad","#86aaa0","#a9cab7","#88b6a4","#a4c5b3"];

type Position = [number,number,number];
interface Placement {
  x: number;
  y: number;
  z: number;
  scale: number;
  yaw: number;
  roll: number;
  tint: string;
}

function frostOnBranches(source: THREE.Material, snowyCanopy: boolean) {
  const mat = source.clone();
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader = "varying vec3 timberPoint,timberNormal;\n" + shader.vertexShader.replace(
      "#include <begin_vertex>",
      "#include <begin_vertex>\ntimberPoint=position;\ntimberNormal=normal;",
    );
    shader.fragmentShader = "varying vec3 timberPoint,timberNormal;\n"+detailNoise+"\n"+shader.fragmentShader.replace(
      "#include <color_fragment>",
      snowyCanopy ? [
        "#include <color_fragment>",
        "vec3 n=normalize(timberNormal);",
        "vec2 p=timberPoint.xz+timberPoint.y*vec2(.38,.17);",
        "float clusters=terrainNoise(p*2.8+2.4);",
        "float ice=windNoise(p*17.4)*.15;",
        "float rests=smoothstep(.11,.66,n.y+ice)*smoothstep(.34,.65,clusters+ice);",
        "float patches=smoothstep(.41,.75,clusters)*smoothstep(.28,2.0,timberPoint.y);",
        "vec3 needle=diffuseColor.rgb*vec3(.36,.56,.46);",
        "vec3 cap=mix(vec3(.54,.68,.84),vec3(1.01,1.00,.94),clusters+ice);",
        "diffuseColor.rgb=mix(needle,cap,max(rests*.84,patches*.31));",
      ].join("\n") : "#include <color_fragment>\ndiffuseColor.rgb *= vec3(.92,1.07,1.22);",
    );
  };
  mat.customProgramCacheKey = () => snowyCanopy ? "rime-run-frosted-pine" : "rime-run-winter-bark";
  return mat;
}

function sampleStand(seed: number) {
  const rng = randomFor(seed + 721);
  const locations: Position[] = [
    [15,-15.8,1.40],[24,-19.5,1.78],[34,-24.6,2.08],[45,-15.2,1.34],
    [58,-20.2,1.40],[61,-12.7,.96],[70,-31,1.42],[79,-18.7,1.76],
    [19,18.7,1.69],[23,27.0,2.02],[38,19.0,1.80],[49,26.8,1.56],
    [61,23.5,1.85],[83,19.8,1.57],[96,24.2,1.68],
  ];
  const glades = [
    [81,-29,59,23,23],[96,33,73,25,23],
    [157,-42,77,34,17],[225,29,83,25,18],
    [301,-48,59,31,20],[367,39,71,30,18],[415,-26,59,20,11],
  ] as const;
  for (const [s,d,length,width,count] of glades) {
    for (let i=0;i<count;i++) {
      locations.push([s + length * (rng()-.5),d + width*(rng()-.5),.82+rng()**1.7*1.34]);
    }
  }
  return locations.filter(([s,lane])=>biomeAt(lane,s)==='snow').map<Placement>(([s,lane,scale],i)=>{
    const [x,y,z]=worldPoint(lane,s,heightAt(lane,s)-.115*scale);
    return { x,y,z,scale,roll:lane/RADIUS,yaw:rng()*Math.PI*2,tint:FOREST_COLOR[i%FOREST_COLOR.length]! };
  });
}

export async function placeFrostedPines(scene: THREE.Scene, seed: number) {
  const loader = new GLTFLoader();
  const model = await loader.loadAsync("./assets/models/spruce.glb");
  model.scene.updateMatrixWorld(true);
  const placements = sampleStand(seed);
  const holder = new THREE.Object3D();
  const tint = new THREE.Color();
  for (const [index,name] of species.entries()) {
    const root = model.scene.getObjectByName(name);
    if (!root) throw new Error("Missing spruce variant " + name);
    const box = new THREE.Box3().setFromObject(root);
    const center = box.getCenter(new THREE.Vector3());
    const height = Math.max(.01,box.max.y-box.min.y);
    const normalScale=3.2/height;
    const stand=placements.filter((_,i)=>i%species.length===index);
    root.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      const geometry=obj.geometry.clone().applyMatrix4(obj.matrixWorld);
      geometry.translate(-center.x,-box.min.y,-center.z);
      geometry.scale(normalScale,normalScale,normalScale);
      const source=Array.isArray(obj.material)?obj.material:[obj.material];
      const mats=source.map(mat=>frostOnBranches(mat,/leaves|pine/i.test(mat.name)));
      const batch=new THREE.InstancedMesh(geometry,mats.length===1?mats[0]!:mats,stand.length);
      batch.castShadow = true;
      batch.receiveShadow = true;
      stand.forEach((tree,i)=>{
        holder.position.set(tree.x,tree.y,tree.z);
        holder.rotation.set(.037*Math.cos(i*.83),tree.yaw,tree.roll+.032*Math.sin(i),"ZYX");
        holder.scale.set(tree.scale*.92,tree.scale,tree.scale*.93);
        holder.updateMatrix();
        batch.setMatrixAt(i,holder.matrix);
        batch.setColorAt(i,tint.set(tree.tint));
      });
      scene.add(batch);
    });
  }
}
