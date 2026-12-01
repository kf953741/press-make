import * as T from "three";
import { PIER, SHOALS, WATER_LEVEL } from "./river.ts";
import { bedSurfaceAt, lerp, randomStream } from "./state.ts";

interface Materials {
  pebble: T.MeshStandardMaterial;
  leaves: T.MeshStandardMaterial;
  shell: T.MeshStandardMaterial;
  wood: T.MeshStandardMaterial;
  shade: T.MeshBasicMaterial;
}

interface BedObject {
  x:number; y:number; z:number; yaw:number;
  width:number; height:number; length:number;
  tint:T.Color;
}

function instanced(bed:T.Scene, geometry:T.BufferGeometry, material:T.Material, items:BedObject[], name:string) {
  const mesh=new T.InstancedMesh(geometry,material,items.length);
  const transform=new T.Object3D();
  items.forEach((item,i)=>{
    transform.position.set(item.x,item.y,item.z);
    transform.rotation.y=item.yaw;
    transform.scale.set(item.width,item.height,item.length);
    transform.updateMatrix();
    mesh.setMatrixAt(i,transform.matrix);
    mesh.setColorAt(i,item.tint);
  });
  mesh.name=name;
  bed.add(mesh);
}

function pondweed():T.BufferGeometry {
  const positions:number[]=[], colors:number[]=[], indices:number[]=[];
  const roots=new T.Color("#39664a"), tips=new T.Color("#afba6e"), shade=new T.Color();
  for(let blade=0;blade<9;blade++){
    const angle=blade*2.39996;
    const sine=Math.sin(angle),cosine=Math.cos(angle);
    const height=.57+.44*(.5+.5*Math.cos(blade*1.71));
    const stride=.19+.24*(.5+.5*Math.sin(blade*2.61));
    const width=blade<3?.070:.046;
    const base=positions.length/3;
    for(let row=0;row<=10;row++){
      const t=row/10;
      const curve=stride*t*t;
      const bend=.063*t*Math.sin(t*3.1+angle);
      const profile=width*Math.sin(Math.PI*t)**.84;
      const centerX=cosine*curve-sine*bend;
      const centerZ=sine*curve+cosine*bend;
      for(let side=-1;side<=1;side++){
        positions.push(centerX-sine*profile*side,
          height*t+(side===0?.017*Math.sin(Math.PI*t):0),
          centerZ+cosine*profile*side);
        shade.copy(roots).lerp(tips,.19+.61*t);
        if(side!==0) shade.multiplyScalar(side===1?.84:.92);
        colors.push(shade.r,shade.g,shade.b);
      }
      if(row>0){
        const n=base+row*3;
        indices.push(n-3,n,n-2,n,n+1,n-2,n-2,n+1,n-1,n+1,n+2,n-1);
      }
    }
  }
  const geometry=new T.BufferGeometry();
  geometry.setIndex(indices);
  geometry.setAttribute("position",new T.Float32BufferAttribute(positions,3));
  geometry.setAttribute("color",new T.Float32BufferAttribute(colors,3));
  geometry.computeVertexNormals();
  return geometry;
}

function mussel():T.BufferGeometry {
  const geometry=new T.SphereGeometry(1,24,14);
  const points=geometry.getAttribute("position");
  const whorls:number[]=[];
  const umber=new T.Color("#725639"), lip=new T.Color("#dfc49b"), tone=new T.Color();
  for(let i=0;i<points.count;i++){
    const x=points.getX(i),y=points.getY(i),z=points.getZ(i);
    const growth=Math.acos(Math.max(-1,Math.min(1,z*.87+y*.30)));
    const ridge=.5+.5*Math.sin(growth*24.+.47*Math.sin(growth*5.));
    const edge=Math.pow(1-Math.abs(y),2);
    const outline=.86+.17*z;
    points.setXYZ(i,x*.59*outline,z*.017+Math.max(-.21,y)*(.24+ridge*.024)+.037,z);
    tone.copy(umber).lerp(lip,.15+.29*ridge+.24*edge);
    whorls.push(tone.r,tone.g,tone.b);
  }
  geometry.setAttribute("color",new T.Float32BufferAttribute(whorls,3));
  geometry.computeVertexNormals();
  return geometry;
}

function fallenBranch(points:T.Vector3[], width:number):T.BufferGeometry {
  const path=new T.CatmullRomCurve3(points);
  const segments=18,sides=9,frame=path.computeFrenetFrames(segments,false);
  const vertices:number[]=[],indices:number[]=[];
  const radial=new T.Vector3();
  for(let ring=0;ring<=segments;ring++){
    const t=ring/segments;
    const center=path.getPointAt(t);
    const taper=width*(.08+.92*(1-t)**.59);
    for(let side=0;side<sides;side++){
      const angle=side*2*Math.PI/sides;
      const bark=taper*(1+.13*Math.sin(angle*3+ring*.25)+.085*Math.cos(angle*5-ring*.52));
      radial.copy(frame.normals[ring]!).multiplyScalar(Math.cos(angle)*bark)
        .addScaledVector(frame.binormals[ring]!,Math.sin(angle)*bark);
      vertices.push(center.x+radial.x,center.y+radial.y,center.z+radial.z);
      if(ring){
        const a=ring*sides+side,b=ring*sides+(side+1)%sides;
        indices.push(a-sides,a,b-sides,a,b,b-sides);
      }
    }
  }
  const geometry=new T.BufferGeometry();
  geometry.setIndex(indices);
  geometry.setAttribute("position",new T.Float32BufferAttribute(vertices,3));
  geometry.computeVertexNormals();
  return geometry;
}

export function addRiverbedDetails(bed:T.Scene, cobble:T.BufferGeometry, material:Materials):void {
  const rng=randomStream(44125);
  const stoneColors=["#8c8871","#d2bd92","#676d59","#a39a8e","#857459","#78887b","#bd9c77"].map(c=>new T.Color(c));
  const plantColors=["#aab980","#7c9b73","#748455","#bea86d"].map(c=>new T.Color(c));
  const shellColors=["#bf9b72","#927a5a","#aeb0a0"].map(c=>new T.Color(c));
  const stones:BedObject[]=[], leaves:BedObject[]=[], shells:BedObject[]=[], shadows:BedObject[]=[];
  const shadeColor=new T.Color("#ffffff");
  for(const [index,shoal] of SHOALS.entries()){
    const flow=index%3*.62+.38;
    // Clusters follow the gravel bars and leave the sand between them legible.
    for(let patch=0;patch<4;patch++){
      const angle=flow+patch*2.39996;
      const zoneX=shoal.x+Math.cos(angle)*shoal.rx*.47;
      const zoneZ=shoal.z+Math.sin(angle)*shoal.rz*.47;
      for(let j=0;j<12;j++){
        const fan=angle+j*2.39996;
        const spread=.22+Math.sqrt(j)*.215;
        const x=zoneX+Math.cos(fan)*spread;
        const z=zoneZ+Math.sin(fan)*spread*.78;
        const y=bedSurfaceAt(x,z);
        if(WATER_LEVEL-y<.28) continue;
        const size=j<2?lerp(.31,.57,rng()):lerp(.075,.25,rng()**1.7);
        const height=size*lerp(.43,.69,rng()), length=size*lerp(.83,1.42,rng());
        const yaw=rng()*Math.PI;
        const tint=stoneColors[(j+2*patch+index)%stoneColors.length]!;
        stones.push({x,y:y+.036,z,yaw,width:size,height,length,tint});
        if(j<3) shadows.push({x:x+.07,y:y+.036,z:z-.046,yaw,width:size*1.28,height:1,length:length*1.21,tint:shadeColor});
      }

      for(let j=0;j<3;j++){
        const x=zoneX+(rng()-.5)*1.3,z=zoneZ+(rng()-.5)*1.2;
        const y=bedSurfaceAt(x,z), clearance=WATER_LEVEL-y;
        if(clearance<.33) continue;
        const size=lerp(.58,1.15,rng());
        leaves.push({x,y:y-.025,z,yaw:rng()*Math.PI*2,width:size,
          height:Math.min(size,clearance-.16),length:size,tint:plantColors[(index+j+patch)%plantColors.length]!});
      }
    }
    for(let j=0;j<7;j++){
      const x=shoal.x+Math.sin(flow+j*2.4)*(.28+j*.117);
      const z=shoal.z+Math.cos(flow+j*2.4)*(.22+j*.105);
      const y=bedSurfaceAt(x,z);
      if(WATER_LEVEL-y<.42) continue;
      const size=lerp(.135,.264,rng());
      shells.push({x,y:y+.032,z,yaw:rng()*Math.PI*2,width:size,height:size,length:size,
        tint:shellColors[(index+j)%shellColors.length]!});
    }
  }
  instanced(bed,cobble,material.pebble,stones,"Gravel, stone and river silt");
  instanced(bed,pondweed(),material.leaves,leaves,"Pondweed along the gravel bars");
  instanced(bed,mussel(),material.shell,shells,"Freshwater mussel beds");
  instanced(bed,new T.PlaneGeometry(2,2).rotateX(-Math.PI/2),material.shade,shadows,"Soft shadow under cobbles");

  const wood= [
    {x:-2.73,z:2.70,yaw:.57,length:2.42,radius:.135},
    {x:5.67,z:-8.29,yaw:1.24,length:2.30,radius:.136},
    {x:10.77,z:-26.71,yaw:-.42,length:2.68,radius:.148},
    {x:-7.88,z:-31.68,yaw:.99,length:2.97,radius:.176},
    {x:PIER.x+1.68,z:PIER.z+2.12,yaw:-.65,length:2.32,radius:.141},
  ];
  for(const log of wood){
    const c=Math.cos(log.yaw),s=Math.sin(log.yaw);
    const perch=(length:number,side:number,lift:number)=>{
      const x=log.x+c*length-s*side,z=log.z+s*length+c*side;
      return new T.Vector3(x,Math.min(WATER_LEVEL-.20,bedSurfaceAt(x,z)+lift),z);
    };
    const trunk=[
      perch(-log.length*.51,0,.105),perch(-log.length*.14,-.21,.20),
      perch(log.length*.21,.04,.18),perch(log.length*.55,.09,.07),
    ];
    bed.add(new T.Mesh(fallenBranch(trunk,log.radius),material.wood));
    for(const sign of [-1,1]){
      const root=[
        perch(log.length*.02*sign,-.015,.205),
        perch(log.length*.19+sign*.22,.35*sign,.29),
        perch(log.length*.24+sign*.21,.77*sign,.13),
      ];
      bed.add(new T.Mesh(fallenBranch(root,log.radius*.49),material.wood));
    }
  }
  const postGeometry=new T.BoxGeometry(.219,1,.219);
  for(const side of [-1,1]){
    for(const end of [-1.35,1.40]){
      const x=PIER.x+side*1.40,z=PIER.z+end;
      const ground=bedSurfaceAt(x,z);
      const post=new T.Mesh(postGeometry,material.wood);
      post.position.set(x,(WATER_LEVEL+ground)/2,z);
      post.scale.y=WATER_LEVEL-ground+.036;
      bed.add(post);
    }
  }
}
