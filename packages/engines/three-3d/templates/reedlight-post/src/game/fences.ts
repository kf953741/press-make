import * as T from "three";
import { WATER_RAIL, type Point } from "./river.ts";

const parts = WATER_RAIL.spans;
const railHeight = .70;

export function buildFences(scene: T.Scene): void {
  const group = new T.Group();
  group.name = "River boundary rails";
  const wood = new T.MeshStandardMaterial({ color: "#805f49", roughness: .86 });
  const tops = new T.MeshStandardMaterial({ color: "#c6a882", roughness: .81 });
  const rope = new T.MeshStandardMaterial({ color: "#b6a177", roughness: .9 });
  const postGeometry = new T.CylinderGeometry(.87,1,1,10);
  const posts = new T.InstancedMesh(postGeometry,wood,parts.length);
  const caps = new T.InstancedMesh(postGeometry,tops,parts.length);
  const rails = new T.InstancedMesh(new T.CylinderGeometry(1,1,1,7),rope,parts.length*6);
  const object=new T.Object3D(), up=new T.Vector3(0,1,0), start=new T.Vector3(), end=new T.Vector3(), span=new T.Vector3();
  const tinted = new T.Color();
  const place = (mesh: T.InstancedMesh, index: number, x: number, y: number, z: number, radius: number, height: number) => {
    object.position.set(x,y,z);
    object.scale.set(radius,height,radius);
    object.quaternion.identity();
    object.updateMatrix();
    mesh.setMatrixAt(index,object.matrix);
  };

  parts.forEach(({a,b},i) => {
    const base = -.26;
    const thick = .08;
    const clearance = railHeight+.055;
    place(posts,i,a.x,(clearance+base)/2,a.z,thick,clearance-base);
    place(caps,i,a.x,clearance+.005,a.z,thick*1.12,.062);
    tinted.setScalar(.84+.16 * Math.cos(i*.72)**2);
    posts.setColorAt(i,tinted);
    const line = (t: number, offset: number, target: T.Vector3) => target.set(
      T.MathUtils.lerp(a.x,b.x,t), railHeight + offset - .065*Math.sin(t*Math.PI),
      T.MathUtils.lerp(a.z,b.z,t),
    );
    [0, -.25].forEach((offset,lane) => {
      for (let j=0;j<3;j++) {
        line(j/3,offset,start);
        line((j+1)/3,offset,end);
        span.subVectors(end,start);
        const length=span.length();
        object.position.copy(start).lerp(end,.5);
        object.quaternion.setFromUnitVectors(up,span.normalize());
        const gauge=.027;
        object.scale.set(gauge,length+.015,gauge);
        object.updateMatrix();
        rails.setMatrixAt(6*i+3*lane+j,object.matrix);
      }
    });
  });
  posts.castShadow=true;
  posts.receiveShadow=true;
  caps.castShadow=true;
  rails.castShadow=true;
  group.add(posts,caps,rails);
  scene.add(group);
}

export function traceFenceLines(ctx: CanvasRenderingContext2D, project: (x:number,z:number)=> readonly [number,number]): void {
  ctx.strokeStyle="#74543d";
  ctx.lineWidth=2;
  ctx.beginPath();
  const point=(a:Point)=>project(a.x,a.z);
  for (const {a,b} of parts) {
    const [x,y]=point(a),[u,v]=point(b);
    ctx.moveTo(x,y);
    ctx.lineTo(u,v);
  }
  ctx.stroke();
  ctx.fillStyle="#e7c692";
  for (const {a} of parts) {
    const [x,y]=point(a);
    ctx.fillRect(x-1.4,y-1.4,2.8,2.8);
  }
}
