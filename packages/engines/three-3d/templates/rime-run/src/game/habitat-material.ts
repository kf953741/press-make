import * as THREE from "three";

export const detailNoise = [
  "float grainHash(vec2 p){vec3 q=fract(vec3(p.xyx)*.1031);q+=dot(q,q.yzx+33.33);return fract((q.x+q.y)*q.z);}",
  "float windNoise(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return mix(mix(grainHash(i),grainHash(i+vec2(1,0)),f.x),mix(grainHash(i+vec2(0,1)),grainHash(i+vec2(1,1)),f.x),f.y);}",
  "float terrainNoise(vec2 p){return windNoise(p)*.55+windNoise(p*2.07+2.)*.29+windNoise(p*4.11+5.)*.16;}",
].join("\n");

export function makeTerrainMaterial() {
  const ground = new THREE.MeshStandardMaterial({color:"#f8f7ee",roughness:.79,metalness:.01});
  ground.onBeforeCompile = shader => {
    shader.vertexShader = [
      "attribute vec3 climateMix;",
      "attribute vec2 surfaceField;",
      "varying vec3 groundP, climate;",
      "varying vec2 field;",
      "varying float bankShade;",
    ].join("\n")+"\n"+shader.vertexShader.replace("#include <begin_vertex>",[
      "#include <begin_vertex>",
      "groundP=position; climate=climateMix; field=surfaceField;",
      "vec3 interior=normalize(vec3(-position.x,83.0-position.y,0.));",
      "bankShade=dot(normal,interior);",
    ].join("\n"));
    shader.fragmentShader = [
      "varying vec3 groundP,climate;",
      "varying vec2 field;",
      "varying float bankShade;",
      detailNoise,
    ].join("\n")+"\n"+shader.fragmentShader.replace("#include <color_fragment>",[
      "#include <color_fragment>",
      "vec2 air=vec2(sin(field.x*.01204819)*83.+.37*cos(field.x*.01204819)*83.,field.y);",
      "float grain=terrainNoise(air*.37+1.2);",
      "float patches=terrainNoise(air*.076+3.5);",
      "float dist=distance(cameraPosition,groundP);",
      "float detail=1.-smoothstep(24.,87.,dist);",
      "float icePhase=air.x*1.62+air.y*.83+5.3*windNoise(air*.31);",
      "float iceBumps=(.5+.5*sin(icePhase))*(1.-smoothstep(.50,1.45,fwidth(icePhase)));",
      "float grassBumps=windNoise(air*2.8);",
      "float dunePhase=air.y*2.22+air.x*.64+4.1*terrainNoise(air*.14);",
      "float sandBumps=(.5+.5*sin(dunePhase))*(1.-smoothstep(.37,1.12,fwidth(dunePhase)));",
      "float edgeWear=smoothstep(.26,.85,patches+.18*grain);",
      "vec3 cold=mix(vec3(.27,.47,.71),vec3(.85,.87,.84),edgeWear);",
      "cold*=.92+.12*pow(iceBumps,2.6)*detail;",
      "vec3 fern=mix(vec3(.044,.135,.026),vec3(.265,.453,.093),smoothstep(.26,.73,patches+.18*grain));",
      "fern*=.94+.085*grassBumps*detail;",
      "vec3 clay=mix(vec3(.51,.149,.046),vec3(.89,.435,.126),edgeWear);",
      "clay*=.86+.21*pow(sandBumps,2.3)*detail;",
      "vec3 stone=mix(vec3(.13,.19,.27),vec3(.263,.341,.322),grain);",
      "float exposure=(.88+.12*bankShade)*(.95+.06*patches);",
      "float outcrop=(1.-smoothstep(.60,.89,bankShade))*(.4+.29*grain);",
      "vec3 hue=cold*climate.x+fern*climate.y+clay*climate.z;",
      "diffuseColor.rgb*=mix(hue,stone,outcrop)*exposure;",
      "float relief=detail*(climate.x*iceBumps*.065+climate.y*grassBumps*.030+climate.z*sandBumps*.082);",
    ].join("\n")).replace("#include <roughnessmap_fragment>",[
      "#include <roughnessmap_fragment>",
      "roughnessFactor=mix(.49,.90,clamp(climate.y*.85+climate.z*.72+grain*.47,.0,1.0));",
    ].join("\n")).replace("#include <normal_fragment_maps>",[
      "#include <normal_fragment_maps>",
      "vec3 px=dFdx(-vViewPosition),py=dFdy(-vViewPosition);",
      "vec3 ax=cross(py,normal),ay=cross(normal,px);",
      "float det=dot(px,ax);",
      "normal=normalize(max(abs(det),1.e-6)*normal-sign(det)*(dFdx(relief)*ax+dFdy(relief)*ay));",
    ].join("\n")).replace("#include <emissivemap_fragment>",[
      "#include <emissivemap_fragment>",
      "vec2 cell=air*17.8;",
      "vec2 id=floor(cell);",
      "float seed=grainHash(id+2.5);",
      "float frostglint=(1.-smoothstep(.10,.29,length(fract(cell)-vec2(grainHash(id+3.2),grainHash(id+17.)))))",
      " *smoothstep(.92,.997,seed)*detail*climate.x;",
      "totalEmissiveRadiance+=vec3(1.19,.99,.59)*frostglint*(.19+.72*grain);",
    ].join("\n"));
  };
  ground.customProgramCacheKey=()=> "climate-ring-surface";
  return ground;
}

export function makeBulkheadMaterial(forward: boolean) {
  return new THREE.ShaderMaterial({
    uniforms:{farEnd:{value:forward?1:0}},
    vertexShader: [
      "varying vec2 cap;",
      "void main(){cap=position.xy/83.;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}",
    ].join("\n"),
    fragmentShader:[
      "uniform float farEnd;",
      "varying vec2 cap;",
      detailNoise,
      "void main(){",
      "float radius=length(cap);",
      "vec2 p=cap*vec2(1.,.96);",
      "vec3 background=mix(vec3(.115,.18,.29),vec3(.242,.338,.48),smoothstep(-.55,.74,p.y));",
      "vec3 panel=mix(background,vec3(.55,.426,.341),(1.-smoothstep(-.43,.62,p.x))*(.30+farEnd*.15));",
      "float brushed=terrainNoise(vec2(cap.x*7.,cap.y*18.));",
      "float strata=.5+.5*sin(p.x*13.+p.y*26.+2.8*terrainNoise(p*5.));",
      "vec2 cell=abs(fract(vec2(p.x-p.y*.29,p.y)*vec2(8.,6.5))-.5);",
      "float joints=smoothstep(.462,.497,max(cell.x,cell.y));",
      "float edge=smoothstep(.73,1.0,radius);",
      "vec3 color=panel*(.82+.18*brushed+.085*strata)*(1.-.19*joints)*(1.-.62*edge);",
      "float rib=smoothstep(.995,1.,cos(radius*43.));",
      "color+=vec3(.073,.15,.22)*rib*.31;",
      "vec2 window=vec2((cap.x+.35)*.93,(cap.y-.23)*1.24);",
      "float span=length(vec2(window.x*.34,window.y*.98)+vec2(window.y*.17,-window.x*.14));",
      "float glass=1.-smoothstep(.091,.106,span);",
      "float core=1.-smoothstep(.028,.041,length(window+vec2(.113,.034)));",
      "float scatter=exp(-span*10.5);",
      "color+=vec3(1.84,.88,.37)*glass*farEnd+vec3(6.0,3.1,.82)*core*farEnd;",
      "color+=vec3(.775,.365,.127)*scatter*farEnd;",
      "float ring=abs(radius-.57);",
      "float seam=abs(cos(atan(cap.y,cap.x)*8.));",
      "color*=1.-(.42*(1.-smoothstep(.003,.010,ring))+.22*(1.-smoothstep(.017,.048,seam))*smoothstep(.56,.75,radius));",
      "float rail=1.-smoothstep(.003,.010,abs(radius-.59));",
      "color+=vec3(.18,.35,.54)*rail*(.6+.4*p.y);",
      "gl_FragColor=vec4(color,1.);",
      "#include <tonemapping_fragment>",
      "#include <colorspace_fragment>",
      "}",
    ].join("\n"),
  });
}
