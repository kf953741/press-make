import * as T from "three";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";
import { bottomAt, clamp, lerp, randomStream, smooth, type Pose } from "./state.ts";
import { BANK_MESH_RADIUS, PIER, SHORE, SUN_OFFSET, WATER_CENTER, WATER_LEVEL, bankContour, bankElevation, bankShape, inWater } from "./river.ts";
import { buildFences } from "./fences.ts";
import { addRiverbedDetails } from "./riverbed-details.ts";
import { RIDER_STOPS, type Pile } from "./stack.ts";

type Uniforms = { time: { value: number }; glow: { value: number } };
const causticGLSL = `
  float siltHash(vec2 p) {
    vec3 b=fract(vec3(p.xyx)*vec3(.1031,.1030,.0973));
    b+=dot(b,b.yxz+31.32);
    return fract((b.x+b.y)*b.z);
  }

  float sediment(vec2 p) {
    vec2 cell=floor(p), f=fract(p);
    f=f*f*(3.-2.*f);
    return mix(mix(siltHash(cell),siltHash(cell+vec2(1,0)),f.x),
      mix(siltHash(cell+vec2(0,1)),siltHash(cell+1.),f.x),f.y);
  }

  // The determinant approximates where a patch of refracted sunlight converges.
  float lightFold(vec2 p,float phase) {
    const vec2 a=vec2(.913,.408), b=vec2(-.310,.951), c=vec2(.529,-.849);
    float first=1.34*cos(dot(p,a)*3.69+phase);
    float second=1.19*cos(dot(p,b)*4.13-phase*.65);
    float third=.74*cos(dot(p,c)*5.23+phase*.79);
    vec2 diag=1.0+first*a*a+second*b*b+third*c*c;
    float cross=first*a.x*a.y+second*b.x*b.y+third*c.x*c.y;
    return abs(diag.x*diag.y-cross*cross);
  }

  float focusedLight(vec2 p,float depth) {
    float time=uRiverTime*.46;
    vec2 reach=p+vec2(-.36,-.32)*depth;
    vec2 warp=vec2(
      sediment(reach*.79+vec2(time*.61,4.2)),
      sediment(vec2(-reach.y,reach.x)*.72+vec2(11.8,-time*.51))
    )-.5;
    float fold=lightFold((reach+warp*1.32)*1.14,time*1.7);
    float width=.41+.068*depth+min(.16,fwidth(fold)*.48);
    float core=1.-smoothstep(.06,width,fold);
    float halo=1.-smoothstep(.14,width*2.15,fold);
    float pools=mix(.34,1.,smoothstep(.24,.73,sediment(p*.57+vec2(-time*.18,19.2))));
    float breaks=mix(.52,1.,smoothstep(.24,.72,sediment(reach*1.37+vec2(6.7,time*.31))));
    float footprint=max(length(dFdx(p)),length(dFdy(p)));
    return (.73*core+.27*halo)*pools*breaks*(1.-smoothstep(.061,.20,footprint));
  }
`;

function illuminatedBed(uniforms:Uniforms,color:string,kind:"detail"|"sand"|"fish"|"plants"="detail"):T.MeshStandardMaterial {
  const material=new T.MeshStandardMaterial({color,vertexColors:kind!=="detail",roughness:kind==="fish"?.53:.91});
  material.customProgramCacheKey=()=>kind;
  material.onBeforeCompile=(shader)=>{
    shader.uniforms.uRiverTime=uniforms.time;
    shader.uniforms.uCaustic=uniforms.glow;
    shader.vertexShader=shader.vertexShader.replace("#include <common>",
      "#include <common>\nvarying vec3 vRiver;\nuniform float uRiverTime;");
    const sway=kind==="fish" ? `
      float phase=instanceMatrix[3].x*.78+instanceMatrix[3].z*1.11;
      transformed.x+=sin(uRiverTime*13.0+phase-transformed.z*5.5)*.135*smoothstep(-.10,.49,transformed.z);
    ` : kind==="plants" ? `
      float drift=sin(uRiverTime*1.19+instanceMatrix[3].x*.47+instanceMatrix[3].z*.38);
      float crest=smoothstep(0.,.9,transformed.y);
      transformed.x+=drift*crest*.15;
      transformed.z+=cos(uRiverTime*.81+instanceMatrix[3].z*.62)*crest*.085;
    ` : "";
    shader.vertexShader=shader.vertexShader.replace("#include <begin_vertex>",`
      #include <begin_vertex>
      ${sway}
      vec4 riverPosition=vec4(transformed,1.0);
      #ifdef USE_INSTANCING
        riverPosition=instanceMatrix*riverPosition;
      #endif
      vRiver=(modelMatrix*riverPosition).xyz;
    `);
    shader.fragmentShader=shader.fragmentShader.replace("#include <common>",
      `#include <common>\nvarying vec3 vRiver;\nuniform float uRiverTime;\nuniform float uCaustic;\n${causticGLSL}`);
    if(kind==="sand"){
      shader.fragmentShader=shader.fragmentShader.replace("#include <color_fragment>",`
        #include <color_fragment>
        vec2 soil=vRiver.xz;
        float grain=siltHash(floor(soil*25.));
        float resolving=1.-smoothstep(.19,1.05,max(fwidth(soil.x),fwidth(soil.y))*25.);
        float bars=sediment(soil*.68)+.36*sediment(soil*2.11);
        float ripples=sin(soil.y*11.2+soil.x*2.42+sin(soil.x*1.19)*1.9+bars*3.2);
        float fineMix=(grain-.5)*.25*resolving+ripples*.074*(.18+.82*sediment(soil*.96));
        vec3 sands=mix(vec3(.70,.72,.63),vec3(1.10,1.07,.99),smoothstep(.13,1.13,bars));
        diffuseColor.rgb *= sands*(1.0+fineMix);
      `);
    }
    shader.fragmentShader=shader.fragmentShader.replace("#include <lights_fragment_end>",`
      #include <lights_fragment_end>
      if(uCaustic>0.0){
        float waterDepth=max(0.,${WATER_LEVEL.toFixed(3)}-vRiver.y);
        float fade=smoothstep(.055,.34,waterDepth)*(1.-smoothstep(1.42,2.86,waterDepth))
          *exp(-waterDepth*.32);
        vec3 upInView=mat3(viewMatrix)*vec3(0.,1.,0.);
        float facing=smoothstep(.15,.85,dot(normal,upInView));
        float sunlight=focusedLight(vRiver.xz,waterDepth)*fade*facing*uCaustic*1.72;
        reflectedLight.directDiffuse *= 1.+vec3(.99,.97,.83)*sunlight;
      }
    `);
  };
  return material;
}

function light(scene: T.Scene, shadows: boolean, softwareRasterizer = false): T.DirectionalLight {
  scene.add(new T.HemisphereLight("#e5f5ff", "#629080", 1.65));
  const sun = new T.DirectionalLight("#ffe4b0", shadows ? 2.65 : 1.48);
  sun.position.set(...SUN_OFFSET);
  sun.castShadow = shadows;
  if (shadows) {
    const mapSize = softwareRasterizer ? 512 : 2048;
    sun.shadow.mapSize.set(mapSize, mapSize);
    Object.assign(sun.shadow.camera, { left: -19, right: 19, top: 18, bottom: -18, near: .5, far: 55 });
    sun.shadow.bias = -.00023;
    sun.shadow.normalBias = .043;
    sun.shadow.radius = 3.8;
  }
  scene.add(sun, sun.target);
  return sun;
}

const silt=new T.Color("#637c64"), gravel=new T.Color("#889a81"), sand=new T.Color("#cdb28b"), moss=new T.Color("#47674a");
function substrate(color:T.Color,x:number,z:number,y:number):T.Color {
  const patch=Math.sin(x*.73+z*.89)*Math.cos(x*.47-z*.68);
  return color.copy(gravel).lerp(silt,patch*.25+.35)
    .lerp(sand,smooth(-1.69,-.2,y)*(.7+.23*patch))
    .lerp(moss,smooth(.11,.87,patch)*.35);
}

function riverbed(uniforms: Uniforms, softwareRasterizer = false): T.Mesh {
  const segs = softwareRasterizer ? 64 : 174;
  const base = new T.PlaneGeometry(140, 140, segs, segs).rotateX(-Math.PI / 2);
  base.translate(WATER_CENTER.x,0,WATER_CENTER.z);
  const positions = base.getAttribute("position");
  const hues: number[] = [];
  const color=new T.Color();
  for (let i = 0; i < positions.count; i++) {
    const x = positions.getX(i), z = positions.getZ(i);
    const y = bottomAt(x, z) - .11;
    positions.setY(i, y);
    substrate(color,x,z,y);
    hues.push(color.r, color.g, color.b);
  }
  base.setAttribute("color", new T.Float32BufferAttribute(hues, 3));
  base.computeVertexNormals();
  return new T.Mesh(base, illuminatedBed(uniforms,"#ffffff","sand"));
}

function islandMesh(island: (typeof SHORE)[number]): T.Mesh {
  const sectors = 68, rings = 20;
  const vertices: number[] = [], colors: number[] = [], faces: number[] = [];
  const grass = new T.Color("#638756"), dark = new T.Color("#416f55"), edge = new T.Color("#b7a771");
  const stone=new T.Color("#d6b992"), wet=new T.Color("#897a5d"), tone=new T.Color(), siltTone=new T.Color();
  for (let r = 0; r <= rings; r++) {
    const radius = Math.max(.001,r/rings*BANK_MESH_RADIUS);
    for (let i = 0; i <= sectors; i++) {
      const angle = i / sectors * Math.PI * 2;
      const outline = bankContour(angle);
      const x = Math.cos(angle) * island.rx * radius * outline, z = Math.sin(angle) * island.rz * radius * outline;
      const noise = Math.sin(x * 1.7 + z * 1.02 + island.x) * Math.cos(z * 1.57 - x * .6);
      const worldX=x+island.x,worldZ=z+island.z;
      const floor=bottomAt(worldX,worldZ)-.11;
      const y=bankElevation(worldX,worldZ,island,radius,floor);
      const depth=WATER_LEVEL-y;
      const wetness=smooth(-.16,.25,depth+.069*noise);
      vertices.push(x, y, z);
      tone.copy(grass).lerp(dark, .33 + .24 * noise).lerp(edge, smooth(.63,.96,radius))
        .lerp(stone, smooth(.81,1.06,radius) * (.79 + .15 * noise))
        .lerp(wet,wetness*(.54+.11*noise))
        .lerp(substrate(siltTone,worldX,worldZ,floor),smooth(.10,.55,depth+.060*noise));
      colors.push(tone.r, tone.g, tone.b);
      if (r > 0 && i > 0) {
        const id = r * (sectors + 1) + i;
        const before = id - (sectors + 1);
        faces.push(id, id - 1, before, id - 1, before - 1, before);
      }
    }
  }
  const geometry = new T.BufferGeometry();
  geometry.setIndex(faces);
  geometry.setAttribute("position", new T.Float32BufferAttribute(vertices, 3));
  geometry.setAttribute("color", new T.Float32BufferAttribute(colors, 3));
  geometry.computeVertexNormals();
  const sand = new T.MeshStandardMaterial({ color: "#fff0dd", vertexColors: true, roughness: .91, side: T.DoubleSide });
  const mesh = new T.Mesh(geometry, sand);
  mesh.position.set(island.x,0,island.z);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
}

const dummy = new T.Object3D();
function pose(x: number, y: number, z: number, yaw: number, sx: number, sy: number, sz: number): T.Matrix4 {
  dummy.position.set(x, y, z);
  dummy.rotation.set(0, yaw, 0);
  dummy.scale.set(sx, sy, sz);
  dummy.updateMatrix();
  return dummy.matrix;
}

function cobbleGeometry(): T.BufferGeometry {
  const g = new T.SphereGeometry(1, 24, 15);
  const p = g.getAttribute("position");
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    const offset = 1 + .09 * Math.sin(5*x + 4*z) * Math.cos(7*y - z) + .044 * Math.cos(8*z + 4*x);
    p.setXYZ(i, x*offset, Math.sign(y)*Math.pow(Math.abs(y), .71)*offset, z*offset);
  }
  g.computeVertexNormals();
  return g;
}

function softShadeTexture(): T.CanvasTexture {
  const image = document.createElement("canvas");
  image.width = 96;
  image.height = 96;
  const ctx = image.getContext("2d")!;
  const ink = ctx.createRadialGradient(48,48,3,48,48,47);
  ink.addColorStop(0,"#193e435e");
  ink.addColorStop(.45,"#193e4340");
  ink.addColorStop(.77,"#193e4314");
  ink.addColorStop(1,"#193e4300");
  ctx.fillStyle = ink;
  ctx.fillRect(0,0,96,96);
  const texture = new T.CanvasTexture(image);
  texture.colorSpace=T.SRGBColorSpace;
  return texture;
}

function stones(land: T.Scene, bed: T.Scene, uniforms: Uniforms, rng: () => number): void {
  const g = cobbleGeometry();
  const palettes = ["#8b9a83", "#e1ccab", "#c6ad96", "#a5c1a6", "#7f9492", "#b19480"].map((c) => new T.Color(c));
  const under = new T.InstancedMesh(g, illuminatedBed(uniforms, "#f4faff"), SHORE.length*32);
  const contact = new T.InstancedMesh(new T.PlaneGeometry(2,2).rotateX(-Math.PI/2),
    new T.MeshBasicMaterial({map:softShadeTexture(),transparent:true,depthWrite:false,toneMapped:false}),under.count);
  for (let i = 0; i < under.count; i++) {
    const island = SHORE[i % SHORE.length]!;
    const a = rng() * Math.PI * 2, radial = lerp(1.12, 1.78, rng());
    const x = island.x + Math.cos(a)*island.rx*radial, z = island.z + Math.sin(a)*island.rz*radial;
    const scale = .09 + rng() ** 3 * .88;
    const ground = bottomAt(x,z);
    const depth = lerp(.69,1.31,rng());
    under.setMatrixAt(i, pose(x, ground + .09, z, a, scale, scale * .47, scale * depth));
    contact.setMatrixAt(i,pose(x+.25*scale,ground-.083,z-.12*scale,a,1.33*scale,1,1.30*scale*depth));
    under.setColorAt(i, palettes[i % palettes.length]!);
  }
  bed.add(under,contact);
  const dry = new T.InstancedMesh(g, new T.MeshStandardMaterial({ color: "#ece3ce", roughness: .86 }), SHORE.length*6);
  for (let i = 0; i < dry.count; i++) {
    const island = SHORE[i % SHORE.length]!;
    const a = rng()*Math.PI*2, radius = lerp(.78,1.10,rng());
    const x = island.x + Math.cos(a)*island.rx*radius, z = island.z + Math.sin(a)*island.rz*radius;
    const scale = .29 + rng() ** 2 * .71;
    dry.setMatrixAt(i, pose(x, Math.max(-.16, island.height*(1-bankShape(x,z,island)**2.5))+.03, z, a, scale, scale*.59, scale*.79));
    dry.setColorAt(i, palettes[(i+1) % palettes.length]!);
  }
  dry.castShadow = true;
  dry.receiveShadow = true;
  land.add(dry);
}

function weatheredBank(scene: T.Scene, rng: () => number): void {
  const stone = cobbleGeometry();
  const v = stone.getAttribute("position");
  const colors: number[] = [];
  const slate = new T.Color("#8fa1a0"), sand = new T.Color("#c0ae91");
  const moss = new T.Color("#668953"), lichen = new T.Color("#879f68"), shade = new T.Color();
  for(let i=0;i<v.count;i++) {
    const x=v.getX(i), y=v.getY(i), z=v.getZ(i);
    const breaks=Math.sin(x*4.33+z*6.1)*Math.cos(y*8.3+z*3.7);
    const furrow=Math.sin(y*18+4*x+.82*breaks);
    shade.copy(slate).lerp(sand,.31+.19*breaks+.10*furrow);
    const cap=smooth(.19,.53,y + .15*breaks + .044*furrow);
    const mossColor=moss.clone().lerp(lichen,.28+.21*breaks);
    shade.lerp(mossColor,cap*.97);
    colors.push(shade.r,shade.g,shade.b);
  }
  stone.setAttribute("color",new T.Float32BufferAttribute(colors,3));
  const formations = new T.InstancedMesh(stone,new T.MeshStandardMaterial({
    color:"#fff4da",vertexColors:true,roughness:.74,
  }),SHORE.length*4);
  for(let i=0;i<formations.count;i++) {
    const island=SHORE[Math.floor(i/4)]!;
    const group=i%4;
    const angle=i<4 ? -.42 + .63*group : Math.floor(i/4)*1.9 + .69*group;
    const rim=group===1 ? .55+.047*rng() : .72+.053*rng();
    const x=island.x+Math.cos(angle)*island.rx*rim,z=island.z+Math.sin(angle)*island.rz*rim;
    const height=island.height*(1-bankShape(x,z,island)**2.5);
    const chunk=(group===1 ? .91 : .46)+rng()*.27;
    formations.setMatrixAt(i,pose(x,height+.096,z,angle+.85,chunk*1.24,chunk*.73,chunk));
  }
  formations.castShadow = true;
  formations.receiveShadow = true;
  scene.add(formations);
}

function blade(): T.BufferGeometry {
  const pos: number[] = [], faces: number[] = [];
  for (let i = 0; i <= 6; i++) {
    const t = i / 6, side = .077 * Math.sin((.17 + .83*t) * Math.PI);
    const lean = .29 * t ** 1.62;
    pos.push(lean - side, t, .08 * t * t, lean + side, t, -.08 * t * t);
    if (i > 0) { const v = i * 2; faces.push(v-2,v-1,v,v,v-1,v+1); }
  }
  const g = new T.BufferGeometry();
  g.setAttribute("position", new T.Float32BufferAttribute(pos,3));
  g.setIndex(faces);
  g.computeVertexNormals();
  return g;
}

function shorelineGrowth(scene: T.Scene, rng: () => number, uniforms: Uniforms): void {
  const shades = ["#778e4e","#a6a85e","#caaa64","#4b8060","#87a459","#d4bd70"].map((c)=>new T.Color(c));
  const reeds = new T.MeshStandardMaterial({ color: "#f5e6c5", roughness: .78, side: T.DoubleSide });
  reeds.onBeforeCompile = (shader) => {
    shader.uniforms.uBreeze = uniforms.time;
    shader.vertexShader = shader.vertexShader.replace("#include <common>","#include <common>\nuniform float uBreeze;");
    shader.vertexShader = shader.vertexShader.replace("#include <begin_vertex>", `#include <begin_vertex>
      #ifdef USE_INSTANCING
      transformed.x+=pow(max(0.,position.y),1.6)*sin(uBreeze*2.1+instanceMatrix[3].x*.71+instanceMatrix[3].z*.3)*.12;
      #endif
    `);
  };
  const grass = new T.InstancedMesh(blade(), reeds, SHORE.length*150);
  const needles = new T.CapsuleGeometry(.052, .23, 3, 7);
  const flower = new T.InstancedMesh(needles, new T.MeshStandardMaterial({ color: "#bb714c", roughness: .85 }), SHORE.length*14);
  for (let i = 0; i < grass.count; i++) {
    const island = SHORE[i % SHORE.length]!;
    const patch = Math.floor(i / 12) * 2.39996;
    const a = patch + (rng()-.5) * .46, radius = lerp(.72,1.05,rng());
    const x = island.x + Math.cos(a)*island.rx*radius, z = island.z + Math.sin(a)*island.rz*radius;
    const y = Math.max(-.13, island.height*(1-bankShape(x,z,island)**2.5))-.01;
    const length = .19+rng() ** 2 * 1.1;
    grass.setMatrixAt(i,pose(x,y,z,a+rng()*2,lerp(.41,1.27,rng()),length,1));
    grass.setColorAt(i,shades[Math.floor(rng()*shades.length)]!);
    if (i < flower.count) {
      flower.setMatrixAt(i,pose(x+ .13*Math.cos(a),y+.81*length,z+.13*Math.sin(a),a,.8,length*.48,.85));
    }
  }
  grass.castShadow = true;
  scene.add(grass, flower);
}

function bankShrubs(scene: T.Scene, rng: () => number): void {
  const positions: number[] = [], colors: number[] = [], faces: number[] = [];
  const vein = new T.Color("#b0c296"), wax = new T.Color("#e0e7b0"), tone = new T.Color();
  for (let row = 0; row <= 11; row++) {
    const t = row / 11;
    const width = .78 * Math.sin(Math.PI*t) ** .68;
    for (let side = -2; side <= 2; side++) {
      const edge = Math.abs(side) / 2;
      positions.push(width * side/2, .59*Math.sin(t*2.31) - .31*edge**1.5*Math.sin(t*Math.PI), 2.38*t);
      tone.copy(vein).lerp(wax, .54 * edge + .32*t);
      colors.push(tone.r,tone.g,tone.b);
      if (row && side > -2) {
        const n = row*5+side+2;
        faces.push(n-6,n,n-1,n-6,n-5,n);
      }
    }
  }
  const leaf = new T.BufferGeometry();
  leaf.setAttribute("position", new T.Float32BufferAttribute(positions,3));
  leaf.setAttribute("color",new T.Float32BufferAttribute(colors,3));
  leaf.setIndex(faces);
  leaf.computeVertexNormals();
  const leaves = new T.InstancedMesh(leaf, new T.MeshPhysicalMaterial({
    color: "#f5f6d5", roughness: .69, clearcoat: .19, vertexColors:true, side:T.DoubleSide,
  }), SHORE.length * 9 * 12);
  const blooms = new T.InstancedMesh(new T.SphereGeometry(1,14,9), new T.MeshStandardMaterial({
    color: "#ffba86", roughness: .72, emissive: "#d78055", emissiveIntensity: .055,
  }), SHORE.length * 9 * 3);
  const accents = ["#4e896e", "#447057", "#9ba65d", "#749766", "#b5ab69"].map((hex) => new T.Color(hex));
  const flowers = ["#ce7f87", "#ffcaa5", "#e4b561"].map((hex) => new T.Color(hex));
  let leafIndex = 0, flowerIndex = 0;
  SHORE.forEach((island, n) => {
    for (let cluster = 0; cluster < 9; cluster++) {
      const angle = cluster * 2.399963 + n * .83;
      const radius = .25 + (cluster / 9) * .64;
      const x = island.x + Math.cos(angle) * island.rx * radius;
      const z = island.z + Math.sin(angle) * island.rz * radius;
      const ground = island.height * (1 - bankShape(x,z,island) ** 2.5);
      const height = .18 + .19 * rng();
      for (let part = 0; part < 12; part++) {
        const a = part * 2.399963 + angle;
        const spread = .16 + .38 * rng();
        const y = ground + height * (1.39 - spread);
        const scale = .11 + .19 * rng();
        leaves.setMatrixAt(leafIndex, pose(x + Math.cos(a)*spread*.57,y,z + Math.sin(a)*spread*.56,a,
          scale, scale * (.5 + rng()*.64), scale * lerp(.70,1.26,rng())));
        leaves.setColorAt(leafIndex, accents[(part + cluster + n) % accents.length]!);
        leafIndex++;
        if (part % 4 === 0) {
          const size = .038 + rng()*.044;
          blooms.setMatrixAt(flowerIndex, pose(x + Math.cos(a)*spread,y+scale*.54,z + Math.sin(a)*spread,a,
            size, size*.53, size*1.13));
          blooms.setColorAt(flowerIndex, flowers[(cluster+n) % flowers.length]!);
          flowerIndex++;
        }
      }
    }
  });
  leaves.castShadow = true;
  leaves.receiveShadow = true;
  scene.add(leaves, blooms);
}

function underwaterGarden(bed: T.Scene, rng: () => number, uniforms: Uniforms): void {
  const fan=new T.BufferGeometry();
  const points: number[] = [], faces: number[] = [];
  for(let branch=-2;branch<=2;branch++) {
    const angle=branch*.54+1.1;
    const height=.59+(2-Math.abs(branch))*.13;
    const start=points.length/3;
    for(let i=0;i<=8;i++) {
      const t=i/8, lean = .35*branch*Math.pow(t,1.50);
      const blade=.085*Math.sin(Math.PI*t)**.71;
      points.push(lean-blade,t*height,Math.cos(angle)*t*t*.26,
        lean+blade,t*height,Math.sin(angle)*t*t*.23);
      if(i) {
        const k=start+i*2;
        faces.push(k-2,k,k-1,k-1,k,k+1);
      }
    }
  }
  fan.setAttribute("position",new T.Float32BufferAttribute(points,3));
  fan.setIndex(faces);
  fan.computeVertexNormals();
  const shades=["#4a927d","#5f9b87","#8b7d9e","#ac8d83","#4f937b"].map(v=>new T.Color(v));
  const stems=illuminatedBed(uniforms,"#efe6d3");
  stems.side=T.DoubleSide;
  const gardens=new T.InstancedMesh(fan,stems,SHORE.length*12);
  for(let i=0;i<gardens.count;i++) {
    const island=SHORE[i%SHORE.length]!;
    const a=Math.floor(i/5)*2.3+(rng()-.5)*.36;
    const radius=lerp(1.19,1.50,rng());
    const x=island.x+Math.cos(a)*island.rx*radius,z=island.z+Math.sin(a)*island.rz*radius;
    const rock=bottomAt(x,z);
    const size=.43+rng()*.31;
    gardens.setMatrixAt(i,pose(x,rock-.07,z,a+rng(),size,Math.min(-rock*.84,size),size));
    gardens.setColorAt(i,shades[Math.floor(rng()*shades.length)]!);
  }
  bed.add(gardens);
}

export function rounded(parent: T.Object3D, material: T.Material, size: [number, number, number], at: [number, number, number], radius = .06): T.Mesh {
  const part = new T.Mesh(new RoundedBoxGeometry(size[0], size[1], size[2], 2, radius), material);
  part.position.set(...at);
  part.castShadow = true;
  part.receiveShadow = true;
  parent.add(part);
  return part;
}

export function wood(dark: boolean): T.MeshStandardMaterial {
  const art = document.createElement("canvas");
  art.width = 192; art.height = 320;
  const ctx = art.getContext("2d")!;
  const rng = randomStream(dark ? 96 : 167);
  ctx.fillStyle = dark ? "#77523e" : "#bb8453";
  ctx.fillRect(0,0,art.width,art.height);
  for (let i=0;i<115;i++) {
    const x = rng()*art.width, step = rng()*5, alpha = .06+rng()*.26;
    ctx.strokeStyle = i % 3 === 0 ? `rgba(244,196,132,${alpha})` : `rgba(63,34,21,${alpha})`;
    ctx.lineWidth = .36+rng()*1.59;
    ctx.beginPath();
    ctx.moveTo(x, -12);
    ctx.bezierCurveTo(x+step,90,x-step,220,x+rng()*6,340);
    ctx.stroke();
  }
  const paint = new T.CanvasTexture(art);
  paint.colorSpace = T.SRGBColorSpace;
  paint.anisotropy = 4;
  return new T.MeshStandardMaterial({ map: paint, color: "#ffe8cb", roughness: dark ? .87 : .67 });
}

function makeBerth(scene: T.Scene, timber: T.Material, rail: T.Material): void {
  const berth = new T.Group();
  berth.position.set(PIER.x,.36,PIER.z);
  const roof = new T.MeshStandardMaterial({ color: "#507f74", roughness: .64 });
  const paper = new T.MeshStandardMaterial({ color: "#f5d998", emissive: "#f7a944", emissiveIntensity: .78, roughness: .58 });
  const plankDepth=PIER.length/11;
  for (let n=0;n<11;n++) rounded(berth,timber,[PIER.width,.19,plankDepth-.01],[0,0,(n-5)*plankDepth],.036);
  for (const x of [-1.40,1.40]) {
    rounded(berth,rail,[.145,.20,3.61],[x,-.11,0],.033);
    for (const z of [-1.35,1.40]) rounded(berth,rail,[.23,1.55,.23],[x,.37,z],.031);
    rounded(berth,paper,[.174,.265,.175],[x,1.26,1.39],.024);
    rounded(berth,roof,[.28,.075,.28],[x,1.43,1.39],.035);
  }
  rounded(berth,rail,[1.70,.065,.22],[0,1.55,-1.36],.026);
  const sign = document.createElement("canvas");
  sign.width=448; sign.height=150;
  const ctx=sign.getContext("2d")!;
  ctx.fillStyle="#335f5a"; ctx.fillRect(0,0,448,150);
  ctx.strokeStyle="#eabfa2"; ctx.lineWidth=4; ctx.strokeRect(11,11,426,128);
  ctx.fillStyle="#ffedcc"; ctx.textAlign="center"; ctx.font='700 58px serif'; ctx.fillText("苇灯邮站",224,89);
  const tex=new T.CanvasTexture(sign); tex.colorSpace=T.SRGBColorSpace;
  const board=new T.Mesh(new T.PlaneGeometry(1.60,.54),new T.MeshBasicMaterial({map:tex,side:T.DoubleSide}));
  board.position.set(0,1.40,-1.22);
  berth.add(board);
  scene.add(berth);
}

function marker(scene: T.Scene, data: (typeof RIDER_STOPS)[number], index: number, timber: T.Material) {
  const group = new T.Group();
  group.position.set(data.x,.12,data.z);
  group.name = data.label;
  const ribbon = new T.MeshPhysicalMaterial({ color: data.tint, roughness: .68, sheen: .36, sheenColor: "#ffe1a8" });
  const edge = new T.MeshStandardMaterial({ color: "#759284", roughness: .82 });
  const base = new T.Mesh(new T.CylinderGeometry(.71,.64,.22,38),edge);
  base.scale.set(1,.78,1.08);
  base.castShadow=true; base.receiveShadow=true;
  group.add(base);
  for (let plank = -3; plank <= 3; plank++) {
    const span = 1.22 * Math.sqrt(1 - (plank / 3.9) ** 2);
    rounded(group,timber,[.16,.078,span],[plank*.164,.119,0],.029);
  }
  rounded(group,timber,[.064,.392,.066],[.47,.285,-.40],.021);
  rounded(group,ribbon,[.27,.156,.039],[.56,.412,-.40],.03).rotation.z=-.135 + .08*index;
  const torus=new T.Mesh(new T.TorusGeometry(.87,.016,5,54),new T.MeshBasicMaterial({color:data.tint,transparent:true,opacity:.62,depthWrite:false}));
  torus.rotation.x=-Math.PI/2;
  torus.position.y=-.053;
  group.add(torus);
  scene.add(group);
  return { group, torus };
}

function fishGeometry():T.BufferGeometry {
  const profile=[
    [-.42,.012,.021],[-.37,.075,.080],[-.26,.127,.126],[-.10,.141,.141],
    [.10,.105,.106],[.25,.063,.068],[.35,.031,.038],[.40,.027,.032],
  ] as const;
  const points:number[]=[], colors:number[]=[], faces:number[]=[];
  const sides=14, cream=new T.Color("#fff6db"), bronze=new T.Color("#946e4e"), shade=new T.Color();
  profile.forEach(([z,wide,tall],row)=>{
    for(let j=0;j<sides;j++){
      const angle=j*2*Math.PI/sides, top=Math.cos(angle), x=Math.sin(angle)*wide;
      points.push(x,top*tall+(row>4?.028:0),z);
      const ridge=smooth(.04,.98,top)*(.35+.36*Math.sin(row*.95)**2);
      shade.copy(cream).lerp(bronze,ridge);
      colors.push(shade.r,shade.g,shade.b);
      if(row>0){
        const cur=row*sides+j, next=row*sides+(j+1)%sides;
        faces.push(cur-sides,cur,next-sides,cur,next,next-sides);
      }
    }
  });
  const fin=new T.Color("#dcc59b"), edge=new T.Color("#946e48");
  const membrane=(vertices:number[][],indices:number[])=>{
    const offset=points.length/3;
    vertices.forEach((point,i)=>{
      points.push(...point);
      shade.copy(fin).lerp(edge,i===0?.56:.16);
      colors.push(shade.r,shade.g,shade.b);
    });
    faces.push(...indices.map(i=>i+offset));
  };
  membrane([[0,.032,.32],[0,.27,.65],[0,.11,.58],[0,.02,.485],[0,-.18,.63],[0,-.07,.53]],
    [0,1,2,0,2,3,0,3,5,5,3,4]);
  membrane([[0,.105,-.15],[0,.225,.07],[0,.172,.19],[0,.086,.28]],[0,1,2,0,2,3]);
  for(const sign of [-1,1]){
    membrane([[sign*.103,-.025,-.24],[sign*.205,-.057,-.068],[sign*.171,-.079,.14],[sign*.08,-.054,.075]],
      [0,1,2,0,2,3]);
  }
  const mesh=new T.BufferGeometry();
  mesh.setIndex(faces);
  mesh.setAttribute("position",new T.Float32BufferAttribute(points,3));
  mesh.setAttribute("color",new T.Float32BufferAttribute(colors,3));
  mesh.computeVertexNormals();
  return mesh;
}

function fishSchool(bed:T.Scene,rng:()=>number,uniforms:Uniforms) {
  const schools=[
    {x:-1.82,z:3.45,count:6},{x:3.22,z:5.23,count:5},{x:-4.20,z:-2.55,count:5},
    {x:6.03,z:-7.11,count:5},{x:1.62,z:-10.23,count:4},
    {x:10.90,z:-17.28,count:6},{x:11.3,z:-27.08,count:4},
    {x:-2.84,z:-28.26,count:5},{x:-7.58,z:-31.64,count:5},{x:-2.32,z:-32.14,count:4},
  ];
  const swimmers=schools.flatMap(({x,z,count},school)=>Array.from({length:count},(_,index)=>{
    const angle=index*2.399963;
    const radius=.22+Math.sqrt(index)*.43;
    return {
      school,x,z,radius,angle,phase:rng()*2*Math.PI,size:.42+rng()*.56,
      px:x+Math.cos(angle)*radius*.70,pz:z+Math.sin(angle)*radius*.56,yaw:0,
    };
  }));
  const palette=["#f2a567","#d9b985","#a0c7bb","#eadcc8","#c28e69"].map(c=>new T.Color(c));
  const skin=illuminatedBed(uniforms,"#ffffff","fish");
  skin.side=T.DoubleSide;
  const mesh=new T.InstancedMesh(fishGeometry(),skin,swimmers.length);
  mesh.instanceMatrix.setUsage(T.DynamicDrawUsage);
  mesh.frustumCulled=false;
  mesh.name="Shallow-water fish schools";
  swimmers.forEach((fish,i)=>mesh.setColorAt(i,palette[(i+fish.school)%palette.length]!));
  bed.add(mesh);
  return {
    reset(){
      swimmers.forEach(fish=>{
        fish.px=fish.x+Math.cos(fish.angle)*fish.radius*.70;
        fish.pz=fish.z+Math.sin(fish.angle)*fish.radius*.56;
        if(!inWater(fish.px,fish.pz)){fish.px=fish.x;fish.pz=fish.z;}
        fish.yaw=0;
      });
    },
    update(time:number,dt:number,boat:Pose) {
      swimmers.forEach((fish,i)=>{
        const t=time*(.57+fish.school*.023)+fish.phase;
        const routeX=fish.x+Math.cos(t)*fish.radius*.88;
        const routeZ=fish.z+Math.sin(t)*fish.radius*.73;
        const gapX=fish.px-boat.x,gapZ=fish.pz-boat.z;
        const distance=Math.hypot(gapX,gapZ);
        const scared=(1-smooth(.47,2.95,distance))*smooth(.10,2.85,Math.abs(boat.speed));
        const flee=1.56*scared/Math.max(.46,distance);
        const dx=routeX+gapX*flee-fish.px,dz=routeZ+gapZ*flee-fish.pz;
        const blend=1-Math.exp(-dt*(1.72+3.1*scared));
        const x=fish.px+dx*blend,z=fish.pz+dz*blend;
        const ground=bottomAt(x,z);
        if(inWater(x,z)&&ground<-.34){
          fish.px=x;
          fish.pz=z;
        }
        if(Math.hypot(dx,dz)>.025){
          const desired=Math.atan2(-dx,-dz)-fish.yaw;
          fish.yaw+=Math.atan2(Math.sin(desired),Math.cos(desired))*(1-Math.exp(-dt*8.7));
        }
        const bottom=bottomAt(fish.px,fish.pz);
        const y=Math.min(-.23,Math.max(bottom+.24,-.52-.43*fish.size+.11*Math.sin(t*1.32)));
        mesh.setMatrixAt(i,inWater(fish.px,fish.pz)
          ? pose(fish.px,y,fish.pz,fish.yaw,fish.size,fish.size,fish.size)
          : pose(0,-30,0,0,0,0,0));
      });
      mesh.instanceMatrix.needsUpdate=true;
    },
  };
}

export function buildRiver(scene: T.Scene, bed: T.Scene, opts?: { softwareRasterizer?: boolean }) {
  const softwareRasterizer = Boolean(opts?.softwareRasterizer);
  const uniforms = { time: { value: 0 }, glow: { value: 1 } };
  const rng = randomStream(1208);
  scene.background = new T.Color("#538d87");
  bed.background = new T.Color("#4a7890");
  const sun=light(scene,true,softwareRasterizer);
  light(bed,false,softwareRasterizer);
  bed.add(riverbed(uniforms,softwareRasterizer));
  const wetBanks=illuminatedBed(uniforms,"#ffffff","sand");
  wetBanks.side=T.DoubleSide;
  for(const island of SHORE){
    const bank=islandMesh(island);
    const submerged=new T.Mesh(bank.geometry,wetBanks);
    submerged.position.copy(bank.position);
    scene.add(bank);
    bed.add(submerged);
  }
  buildFences(scene);
  stones(scene,bed,uniforms,rng);
  weatheredBank(scene,rng);
  shorelineGrowth(scene,rng,uniforms);
  bankShrubs(scene,rng);
  underwaterGarden(bed,rng,uniforms);
  const leaves=illuminatedBed(uniforms,"#e0ebcc","plants");
  leaves.side=T.DoubleSide;
  const driftwood=illuminatedBed(uniforms,"#6c5037");
  driftwood.side=T.DoubleSide;
  addRiverbedDetails(bed,cobbleGeometry(),{
    pebble:illuminatedBed(uniforms,"#eee6cf"),
    leaves,
    shell:illuminatedBed(uniforms,"#fff3dc","sand"),
    wood:driftwood,
    shade:new T.MeshBasicMaterial({map:softShadeTexture(),transparent:true,depthWrite:false,toneMapped:false}),
  });
  const timber=wood(false), rail=wood(true);
  makeBerth(scene,timber,rail);
  const markers=RIDER_STOPS.map((post,index)=>marker(scene,post,index,timber));
  const fish=fishSchool(bed,rng,uniforms);
  return {
    markers, timber, rail,
    reset: fish.reset,
    update(seconds:number,pile:Pile,glow:number,boat:Pose,dt:number) {
      uniforms.time.value=seconds;
      uniforms.glow.value=glow;
      const x=Math.round(boat.x*2)/2,z=Math.round(boat.z*2)/2;
      sun.target.position.set(x,0,z);
      sun.position.set(x+SUN_OFFSET[0],SUN_OFFSET[1],z+SUN_OFFSET[2]);
      markers.forEach(({ group, torus },index)=>{
        torus.visible=pile.riders[index]!.mode==="waiting";
        group.position.y=.115+Math.sin(seconds*2.64+index*1.12)*.027;
        group.rotation.set(Math.sin(seconds*1.6+index)*.022,index*.72 + Math.sin(seconds*.49+index)*.09,Math.cos(seconds*1.37+index)*.025);
        torus.scale.setScalar(1+ .12*(.5+.5*Math.sin(seconds*2.8+index)));
        torus.material.opacity=.51+.18*Math.sin(seconds*2.8+index);
      });
      fish.update(seconds,dt,boat);
    },
  };
}
