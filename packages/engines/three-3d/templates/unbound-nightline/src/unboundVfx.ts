import * as THREE from 'three';
import type { CarState } from './types';

function makeCanvas(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d')!;
  return [c, ctx];
}

/**
 * Generates 4 CLEAN, OPAQUE, sculptural hand-inked 2D cel smoke textures (512x512).
 * Rendered with alphaTest + depthWrite so overlapping puffs merge cleanly into ONE cohesive
 * NFS Unbound / Spider-Verse cloud silhouette (ZERO muddy semi-transparent X-ray rings!).
 */
function createCleanCelSmokeTextures(): THREE.CanvasTexture[] {
  const palettes = [
    // 0: Crisp cel ice-white + acid-lime graffiti rim + slate-indigo cel shadow
    { hi: '#f2f8ff', mid: '#d2e2f6', sh: '#51668d', rim: '#b8ff2c', ink: '#06080f' },
    // 1: Electric Acid-Lime cel smoke + bright chartreuse core + deep forest shadow
    { hi: '#dbff5e', mid: '#b8ff2c', sh: '#386e14', rim: '#f8ffd0', ink: '#06080f' },
    // 2: Hot Electric Magenta cel smoke + acid-lime pop rim + deep plum shadow
    { hi: '#ff52a8', mid: '#ff1e84', sh: '#6d0c44', rim: '#b8ff2c', ink: '#06080f' },
    // 3: Crisp off-white + cyber-cyan graffiti rim + cool navy shadow
    { hi: '#effaff', mid: '#bceeff', sh: '#1b5d86', rim: '#00ecff', ink: '#06080f' },
  ];

  // Organic irregular billowing silhouettes (no repetitive circular stickers!)
  const cloudShapes: [number, number, number][][] = [
    [[256, 268, 124], [156, 286, 86], [358, 274, 92], [202, 180, 92], [312, 196, 84], [250, 336, 74]],
    [[250, 260, 122], [148, 250, 88], [354, 284, 90], [232, 164, 86], [330, 200, 78], [186, 332, 74]],
    [[262, 256, 118], [164, 294, 86], [360, 246, 88], [188, 188, 86], [296, 174, 86], [282, 336, 72]],
    [[256, 264, 122], [152, 270, 84], [356, 262, 86], [216, 174, 88], [322, 198, 80], [238, 336, 74]],
  ];

  return palettes.map((pal, idx) => {
    const [canvas, ctx] = makeCanvas(512, 512);
    const lobes = cloudShapes[idx];

    // 1. Clean bold outer pitch-black comic ink contour (ONLY on outer perimeter!)
    ctx.fillStyle = pal.ink;
    for (const [x, y, r] of lobes) {
      ctx.beginPath();
      ctx.arc(x, y, r + 15, 0, Math.PI * 2);
      ctx.fill();
    }

    // 2. Clip strictly inside the unified cloud union for smooth hard-edged 3-tone cel fill
    ctx.save();
    ctx.beginPath();
    for (const [x, y, r] of lobes) {
      ctx.moveTo(x + r, y);
      ctx.arc(x, y, r, 0, Math.PI * 2);
    }
    ctx.clip();

    // Base cel shadow pocket
    ctx.fillStyle = pal.sh;
    ctx.fillRect(0, 0, 512, 512);

    // Subtle graphic halftone dots ONLY in lower shadow crescent
    ctx.fillStyle = 'rgba(6, 8, 18, 0.45)';
    for (let y = 300; y < 450; y += 16) {
      const off = ((y / 16) % 2) * 8;
      for (let x = 80; x < 440; x += 16) {
        ctx.beginPath();
        ctx.arc(x + off, y, 3.0 + ((y - 300) / 150) * 2.2, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // Broad unified mid-tone cel volume shifted up-left
    ctx.fillStyle = pal.mid;
    for (const [x, y, r] of lobes) {
      ctx.beginPath();
      ctx.arc(x - 14, y - 22, r * 0.96, 0, Math.PI * 2);
      ctx.fill();
    }

    // Bright graphic top-lit cel volume
    ctx.fillStyle = pal.hi;
    for (const [x, y, r] of lobes) {
      ctx.beginPath();
      ctx.arc(x - 24, y - 40, r * 0.80, 0, Math.PI * 2);
      ctx.fill();
    }

    // Sweeping bold Unbound neon rim slash along upper crest (clean graphic highlight, NO inner concentric rings!)
    ctx.strokeStyle = pal.rim;
    ctx.lineWidth = 18;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(132, 215);
    ctx.quadraticCurveTo(212, 118, 332, 148);
    ctx.stroke();

    // Single subtle dynamic ink billow crease to sell comic motion
    ctx.strokeStyle = pal.ink;
    ctx.lineWidth = 8;
    ctx.beginPath();
    ctx.arc(248, 266, 76, Math.PI * 0.12, Math.PI * 0.56);
    ctx.stroke();

    ctx.restore();

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.needsUpdate = true;
    return tex;
  });
}

/**
 * Generates expressive hand-inked calligraphic street-art graffiti wing brushstroke texture (1024x512).
 * Sweeping dry-brush ink strokes + jagged neon spray slashes in Acid-Lime, Hot-Magenta, Cyber-Cyan.
 * ZERO clip-art symmetry, ZERO tip polka-dots!
 */
function createCalligraphicWingTexture(variant: number): THREE.CanvasTexture {
  const [canvas, ctx] = makeCanvas(1024, 512);
  ctx.clearRect(0, 0, 1024, 512);

  // Expressive tapered calligraphy ribbon stroke helper (organic Bézier blade with uneven ink outline!)
  const drawBrushBlade = (
    p0: [number, number],
    c1: [number, number],
    c2: [number, number],
    tip: [number, number],
    c3: [number, number],
    c4: [number, number],
    fill: string | CanvasGradient,
    inkWidth: number,
  ) => {
    ctx.beginPath();
    ctx.moveTo(p0[0], p0[1]);
    ctx.bezierCurveTo(c1[0], c1[1], c2[0], c2[1], tip[0], tip[1]);
    ctx.bezierCurveTo(c3[0], c3[1], c4[0], c4[1], p0[0], p0[1]);
    ctx.closePath();

    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.lineWidth = inkWidth;
    ctx.strokeStyle = '#05060b';
    ctx.stroke();
    ctx.fillStyle = fill;
    ctx.fill();
  };

  const limeGrad = ctx.createLinearGradient(20, 370, 990, 50);
  limeGrad.addColorStop(0, '#00e5ff');
  limeGrad.addColorStop(0.28, '#b8ff2c');
  limeGrad.addColorStop(0.75, '#caff3d');
  limeGrad.addColorStop(1, '#e8ff78');

  const magGrad = ctx.createLinearGradient(40, 410, 940, 160);
  magGrad.addColorStop(0, '#ff1278');
  magGrad.addColorStop(0.55, '#ff2e98');
  magGrad.addColorStop(1, '#ff7bc0');

  const cyanGrad = ctx.createLinearGradient(10, 380, 1000, 30);
  cyanGrad.addColorStop(0, '#00c8ff');
  cyanGrad.addColorStop(0.65, '#1ff4ff');
  cyanGrad.addColorStop(1, '#d6ffff');

  const jitter = variant === 0 ? 0 : 18;

  // Back tier: Bold Hot-Magenta sweeping under-feathers with aggressive aerodynamic curve
  drawBrushBlade(
    [55, 392], [280, 396], [560, 405], [760 - jitter, 438],
    [510, 456], [240, 438], magGrad, 18,
  );
  drawBrushBlade(
    [48, 368], [320, 318], [625, 312], [872 - jitter, 338],
    [590, 372], [270, 386], magGrad, 16,
  );
  drawBrushBlade(
    [42, 342], [350, 224], [670, 212], [935 - jitter, 224],
    [640, 276], [290, 326], magGrad, 16,
  );

  // Mid tier: Expressive sweeping Acid-Lime calligraphic graffiti plumes
  drawBrushBlade(
    [34, 376], [260, 198], [585, 88], [1005 - jitter, 28],
    [715, 134], [340, 260], limeGrad, 16,
  );
  drawBrushBlade(
    [44, 364], [315, 228], [655, 146], [968, 128 + jitter * 0.5],
    [685, 212], [345, 304], limeGrad, 15,
  );
  drawBrushBlade(
    [52, 372], [335, 288], [615, 248], [860, 262 - jitter * 0.4],
    [590, 318], [310, 354], limeGrad, 14,
  );

  // Leading-edge blazing Cyber-Cyan energy spine + sharp calligraphic kinetic speed strokes
  drawBrushBlade(
    [28, 382], [210, 216], [510, 96], [975, 18],
    [620, 108], [260, 242], cyanGrad, 12,
  );

  // Dry-brush street-art black ink speed slashes + jagged kinetic bristle cuts (NO polka dots!)
  ctx.save();
  ctx.strokeStyle = '#05060b';
  ctx.lineCap = 'round';
  const inkSlashes: [number, number, number, number, number, number, number][] = [
    [130, 336, 360, 200, 740, 88, 10],
    [185, 348, 440, 240, 820, 168, 8],
    [235, 368, 480, 294, 780, 272, 8],
    [290, 396, 510, 364, 710, 372, 7],
    [95, 358, 295, 246, 550, 142, 6],
  ];
  for (const [x0, y0, cx, cy, x1, y1, lw] of inkSlashes) {
    ctx.lineWidth = lw;
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.quadraticCurveTo(cx, cy, x1, y1);
    ctx.stroke();
  }

  // Crisp narrow flying brush-whip streaks off the trailing edge (kinetic slipstream feel, NOT round dots!)
  const whips: [number, number, number, number, string][] = [
    [820, 76, 985, 42, '#00e8ff'],
    [760, 182, 940, 162, '#b8ff2c'],
    [700, 290, 885, 286, '#ff1e88'],
    [630, 392, 795, 404, '#b8ff2c'],
    [520, 62, 690, 28, '#ffffff'],
  ];
  for (const [x1, y1, x2, y2, col] of whips) {
    ctx.strokeStyle = '#05060b';
    ctx.lineWidth = 11;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
    ctx.strokeStyle = col;
    ctx.lineWidth = 4.5;
    ctx.beginPath();
    ctx.moveTo(x1 + 4, y1);
    ctx.lineTo(x2 - 4, y2);
    ctx.stroke();
  }
  ctx.restore();

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Builds a 3D-curved swept-back slipstream wing geometry so the graffiti wings wrap organically
 * BACKWARD along the car's wake in perspective (instead of sticking straight out like flat stickers!).
 */
function createSweptWingGeometry(spanX: number, heightY: number, sweepBackZ: number, archY: number): THREE.BufferGeometry {
  const segX = 18;
  const segY = 5;
  const geo = new THREE.PlaneGeometry(spanX, heightY, segX, segY);
  const pos = geo.attributes.position as THREE.BufferAttribute;

  for (let i = 0; i < pos.count; i++) {
    // Clamp u/v strictly to [0, 1] so Math.pow never produces NaN at root vertices!
    const u = Math.max(0, Math.min(1, (pos.getX(i) + spanX * 0.5) / spanX));
    const v = Math.max(0, Math.min(1, (pos.getY(i) + heightY * 0.5) / heightY));

    // Curve strongly backward (+Z) into aerodynamic slipstream and arc gracefully upward!
    const x = u * spanX * 0.86;
    const y = (v - 0.22) * heightY + Math.pow(u, 1.35) * archY;
    const z = Math.pow(u, 1.45) * sweepBackZ + Math.sin(u * Math.PI) * 0.24;

    pos.setXYZ(i, x, y, z);
  }
  geo.computeVertexNormals();
  return geo;
}

/**
 * Generates jagged multi-layered cel-shaded anime/comic plasma exhaust flame texture (512x256).
 * Nozzle sits at left (x=0), flame spikes erupt fiercely toward right (x=512).
 */
function createCelPlasmaFlameTexture(): THREE.CanvasTexture {
  const [canvas, ctx] = makeCanvas(512, 256);
  ctx.clearRect(0, 0, 512, 256);

  const drawFlameShape = (pts: [number, number][], fill: string | CanvasGradient, stroke?: string, lw = 0) => {
    ctx.beginPath();
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
    ctx.closePath();
    if (stroke && lw > 0) {
      ctx.lineJoin = 'miter';
      ctx.lineWidth = lw;
      ctx.strokeStyle = stroke;
      ctx.stroke();
    }
    ctx.fillStyle = fill;
    ctx.fill();
  };

  // Outer hot-magenta & electric-violet jagged plasma sheath with crisp comic ink contour
  const outerGrad = ctx.createLinearGradient(0, 128, 500, 128);
  outerGrad.addColorStop(0, '#00e0ff');
  outerGrad.addColorStop(0.35, '#ff1888');
  outerGrad.addColorStop(0.82, '#c810ff');
  outerGrad.addColorStop(1, 'rgba(255, 20, 140, 0.0)');

  drawFlameShape(
    [
      [0, 96], [82, 42], [150, 74], [258, 22], [294, 72],
      [420, 44], [385, 96], [504, 128], [382, 160],
      [415, 210], [292, 182], [250, 234], [148, 184], [78, 214], [0, 160],
    ],
    outerGrad,
    '#09051a',
    10,
  );

  // Mid vivid cobalt-cyan cel plasma flame tongues
  const midGrad = ctx.createLinearGradient(0, 128, 420, 128);
  midGrad.addColorStop(0, '#e6fbff');
  midGrad.addColorStop(0.35, '#00e6ff');
  midGrad.addColorStop(0.85, '#007eff');
  midGrad.addColorStop(1, 'rgba(0, 120, 255, 0.0)');

  drawFlameShape(
    [
      [0, 104], [70, 68], [136, 92], [228, 56], [248, 98],
      [355, 86], [326, 114], [430, 128], [326, 142],
      [352, 170], [248, 158], [224, 200], [136, 164], [68, 188], [0, 152],
    ],
    midGrad,
  );

  // Blinding ice-blue/white supersonic shock-diamond core
  const coreGrad = ctx.createLinearGradient(0, 128, 260, 128);
  coreGrad.addColorStop(0, '#ffffff');
  coreGrad.addColorStop(0.55, '#d6f7ff');
  coreGrad.addColorStop(1, 'rgba(180, 245, 255, 0.0)');

  drawFlameShape(
    [
      [0, 114], [66, 98], [116, 110], [186, 96], [268, 128],
      [186, 160], [116, 146], [66, 158], [0, 142],
    ],
    coreGrad,
  );

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Generates soft misty wet-road water spray puff texture for high-speed rear tire spray.
 */
function createWaterSprayTexture(): THREE.CanvasTexture {
  const [canvas, ctx] = makeCanvas(256, 256);
  const g = ctx.createRadialGradient(128, 134, 14, 128, 128, 116);
  g.addColorStop(0, 'rgba(195, 220, 248, 0.42)');
  g.addColorStop(0.45, 'rgba(130, 170, 215, 0.22)');
  g.addColorStop(1, 'rgba(60, 90, 135, 0.0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 256, 256);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * Generates sharp jagged calligraphic comic lightning slash (512x256).
 */
function createLightningTexture(mainHex: string, edgeHex: string): THREE.CanvasTexture {
  const [canvas, ctx] = makeCanvas(512, 256);
  const pts: [number, number][] = [
    [16, 174], [128, 92], [176, 134], [296, 52],
    [324, 102], [496, 36], [358, 148], [322, 116],
    [208, 194], [166, 152], [44, 212],
  ];
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
  ctx.closePath();
  ctx.lineJoin = 'miter';
  ctx.lineWidth = 16;
  ctx.strokeStyle = '#05060b';
  ctx.stroke();
  ctx.lineWidth = 7;
  ctx.strokeStyle = edgeHex;
  ctx.stroke();
  ctx.fillStyle = mainHex;
  ctx.fill();

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

interface SmokeParticle {
  mesh: THREE.Mesh;
  mat: THREE.ShaderMaterial;
  active: boolean;
  age: number;
  life: number;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  baseScale: number;
  rot: number;
  rotSpeed: number;
}

interface SprayParticle {
  mesh: THREE.Mesh;
  mat: THREE.MeshBasicMaterial;
  active: boolean;
  age: number;
  life: number;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  baseScale: number;
}

/**
 * True Gravity-Curving Parabolic Spark with multi-point trail history (ZERO straight laser lines!).
 */
interface CurvedSpark {
  active: boolean;
  age: number;
  life: number;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  trail: THREE.Vector3[];
  color: THREE.Color;
}

class MotionRibbon {
  public readonly mesh: THREE.Mesh;
  private readonly points: THREE.Vector3[] = [];
  private readonly maxPts: number;
  private readonly width: number;
  private readonly posAttr: THREE.BufferAttribute;
  private readonly uvAttr: THREE.BufferAttribute;
  private readonly mat: THREE.ShaderMaterial;
  private head = 0;
  private count = 0;
  private sampleAccum = 0;

  constructor(maxPts: number, width: number, colorHex: number, hdrBoost: number, secondaryHex = colorHex) {
    this.maxPts = maxPts;
    this.width = width;
    for (let i = 0; i < maxPts; i++) this.points.push(new THREE.Vector3());

    const verts = new Float32Array(maxPts * 2 * 3);
    const uvs = new Float32Array(maxPts * 2 * 2);
    const indices: number[] = [];
    for (let i = 0; i < maxPts - 1; i++) {
      const a = i * 2;
      indices.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }

    const geo = new THREE.BufferGeometry();
    this.posAttr = new THREE.BufferAttribute(verts, 3);
    this.uvAttr = new THREE.BufferAttribute(uvs, 2);
    geo.setAttribute('position', this.posAttr);
    geo.setAttribute('uv', this.uvAttr);
    geo.setIndex(indices);

    this.mat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      uniforms: {
        uColorA: { value: new THREE.Color(colorHex) },
        uColorB: { value: new THREE.Color(secondaryHex) },
        uOpacity: { value: 0 },
        uHdr: { value: hdrBoost },
      },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uColorA;
        uniform vec3 uColorB;
        uniform float uOpacity;
        uniform float uHdr;
        varying vec2 vUv;
        void main() {
          float along = pow(max(1.0 - vUv.x, 0.0001), 1.65);
          float across = max(1.0 - abs(vUv.y * 2.0 - 1.0), 0.0001);
          float core = smoothstep(0.0, 0.72, across);
          vec3 col = mix(uColorA, uColorB, clamp(vUv.x, 0.0, 1.0)) * uHdr * (0.62 + 0.52 * core);
          float alpha = along * pow(across, 0.8) * uOpacity;
          if (alpha < 0.01) discard;
          gl_FragColor = vec4(clamp(col * alpha, 0.0, 4.5), clamp(alpha, 0.0, 1.0));
        }
      `,
    });

    this.mesh = new THREE.Mesh(geo, this.mat);
    this.mesh.frustumCulled = false;
  }

  public reset(origin: THREE.Vector3) {
    for (let i = 0; i < this.maxPts; i++) this.points[i].copy(origin);
    this.head = 0;
    this.count = 1;
    this.sampleAccum = 0;
  }

  public seedTrail(origin: THREE.Vector3, backDir: THREE.Vector3, stepLen: number, curveLat = 0) {
    const right = new THREE.Vector3(-backDir.z, 0, backDir.x).normalize();
    for (let i = 0; i < this.maxPts; i++) {
      const t = i / (this.maxPts - 1);
      this.points[i]
        .copy(origin)
        .addScaledVector(backDir, i * stepLen)
        .addScaledVector(right, curveLat * t * t);
    }
    this.head = 0;
    this.count = this.maxPts;
  }

  public update(dt: number, anchor: THREE.Vector3, opacity: number, cameraPos: THREE.Vector3) {
    this.mat.uniforms.uOpacity.value = opacity;
    this.mesh.visible = opacity > 0.015;
    if (!this.mesh.visible) return;

    this.sampleAccum += dt;
    if (this.sampleAccum >= 0.012 || this.count < 2) {
      this.sampleAccum = 0;
      this.head = (this.head - 1 + this.maxPts) % this.maxPts;
      this.points[this.head].copy(anchor);
      this.count = Math.min(this.count + 1, this.maxPts);
    } else {
      this.points[this.head].copy(anchor);
    }

    const posArr = this.posAttr.array as Float32Array;
    const uvArr = this.uvAttr.array as Float32Array;
    const tangent = new THREE.Vector3();
    const toCam = new THREE.Vector3();
    const side = new THREE.Vector3();

    for (let i = 0; i < this.maxPts; i++) {
      const idx = (this.head + Math.min(i, this.count - 1)) % this.maxPts;
      const nextIdx = (this.head + Math.min(i + 1, this.count - 1)) % this.maxPts;
      const p = this.points[idx];
      const pNext = this.points[nextIdx];
      tangent.subVectors(p, pNext);
      if (tangent.lengthSq() < 1e-6) tangent.set(0, 0, -1);
      else tangent.normalize();

      toCam.subVectors(cameraPos, p);
      if (toCam.lengthSq() < 1e-6) toCam.set(0, 1, 0);
      else toCam.normalize();

      side.crossVectors(tangent, toCam);
      if (side.lengthSq() < 1e-5) side.set(0, 1, 0);
      else side.normalize();

      const t = i / (this.maxPts - 1);
      const halfW = this.width * 0.5 * (1.0 - t * 0.78);

      const vBase = i * 6;
      posArr[vBase] = p.x + side.x * halfW;
      posArr[vBase + 1] = p.y + side.y * halfW;
      posArr[vBase + 2] = p.z + side.z * halfW;
      posArr[vBase + 3] = p.x - side.x * halfW;
      posArr[vBase + 4] = p.y - side.y * halfW;
      posArr[vBase + 5] = p.z - side.z * halfW;

      const uBase = i * 4;
      uvArr[uBase] = t;
      uvArr[uBase + 1] = 0;
      uvArr[uBase + 2] = t;
      uvArr[uBase + 3] = 1;
    }

    this.posAttr.needsUpdate = true;
    this.uvAttr.needsUpdate = true;
  }
}

/**
 * Bold dark wet rubber drift skid ribbons lying flush at y = 0.015 behind BOTH rear tires.
 */
class SkidRibbon {
  public readonly mesh: THREE.Mesh;
  private readonly points: THREE.Vector3[] = [];
  private readonly rights: THREE.Vector3[] = [];
  private readonly alphas: Float32Array;
  private readonly maxPts: number;
  private readonly posAttr: THREE.BufferAttribute;
  private readonly uvAttr: THREE.BufferAttribute;
  private readonly alphaAttr: THREE.BufferAttribute;
  private head = 0;
  private accum = 0;

  constructor(maxPts: number) {
    this.maxPts = maxPts;
    this.alphas = new Float32Array(maxPts);
    for (let i = 0; i < maxPts; i++) {
      this.points.push(new THREE.Vector3());
      this.rights.push(new THREE.Vector3(1, 0, 0));
    }

    const verts = new Float32Array(maxPts * 2 * 3);
    const uvs = new Float32Array(maxPts * 2 * 2);
    const aVerts = new Float32Array(maxPts * 2);
    const indices: number[] = [];
    for (let i = 0; i < maxPts - 1; i++) {
      const a = i * 2;
      indices.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }

    const geo = new THREE.BufferGeometry();
    this.posAttr = new THREE.BufferAttribute(verts, 3);
    this.uvAttr = new THREE.BufferAttribute(uvs, 2);
    this.alphaAttr = new THREE.BufferAttribute(aVerts, 1);
    geo.setAttribute('position', this.posAttr);
    geo.setAttribute('uv', this.uvAttr);
    geo.setAttribute('aAlpha', this.alphaAttr);
    geo.setIndex(indices);

    const mat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      vertexShader: /* glsl */ `
        attribute float aAlpha;
        varying vec2 vUv;
        varying float vAlpha;
        void main() {
          vUv = uv;
          vAlpha = aAlpha;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        varying vec2 vUv;
        varying float vAlpha;
        void main() {
          float edge = abs(vUv.y * 2.0 - 1.0);
          // Crisp twin tire-grooved dark wet rubber skid mark with subtle hot acid-lime edge heat
          float grooves = 0.82 + 0.18 * sin(vUv.y * 25.13);
          float tread = smoothstep(1.0, 0.72, edge) * grooves;
          float rimHeat = smoothstep(0.74, 0.90, edge) * smoothstep(1.0, 0.88, edge);
          vec3 col = mix(vec3(0.01, 0.012, 0.018), vec3(0.75, 1.15, 0.14), rimHeat * 0.35);
          float alpha = tread * vAlpha * (1.0 - vUv.x * 0.85) * 0.92;
          if (alpha < 0.01) discard;
          gl_FragColor = vec4(col, alpha);
        }
      `,
    });

    this.mesh = new THREE.Mesh(geo, mat);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 3;
  }

  public clear(origin: THREE.Vector3) {
    for (let i = 0; i < this.maxPts; i++) {
      this.points[i].copy(origin).setY(0.015);
      this.alphas[i] = 0;
    }
    this.head = 0;
    this.rebuild();
  }

  public seedSkid(origin: THREE.Vector3, backDir: THREE.Vector3, rightDir: THREE.Vector3, stepLen: number, curveLat: number) {
    for (let i = 0; i < this.maxPts; i++) {
      const t = i / (this.maxPts - 1);
      this.points[i]
        .copy(origin)
        .addScaledVector(backDir, i * stepLen)
        .addScaledVector(rightDir, curveLat * t * t)
        .setY(0.015);
      this.rights[i].copy(rightDir);
      this.alphas[i] = 1.0 - t * 0.72;
    }
    this.head = 0;
    this.rebuild();
  }

  public update(dt: number, pos: THREE.Vector3, right: THREE.Vector3, intensity: number) {
    this.accum += dt;
    if (this.accum >= 0.018) {
      this.accum = 0;
      this.head = (this.head - 1 + this.maxPts) % this.maxPts;
      this.points[this.head].set(pos.x, 0.015, pos.z);
      this.rights[this.head].copy(right).setY(0).normalize();
      this.alphas[this.head] = intensity;
    } else {
      this.points[this.head].set(pos.x, 0.015, pos.z);
      this.alphas[this.head] = Math.max(this.alphas[this.head], intensity);
    }
    this.rebuild();
  }

  private rebuild() {
    const posArr = this.posAttr.array as Float32Array;
    const uvArr = this.uvAttr.array as Float32Array;
    const alphaArr = this.alphaAttr.array as Float32Array;
    const halfW = 0.23;

    for (let i = 0; i < this.maxPts; i++) {
      const idx = (this.head + i) % this.maxPts;
      const p = this.points[idx];
      const r = this.rights[idx];
      const t = i / (this.maxPts - 1);

      const v = i * 6;
      posArr[v] = p.x + r.x * halfW;
      posArr[v + 1] = 0.015;
      posArr[v + 2] = p.z + r.z * halfW;
      posArr[v + 3] = p.x - r.x * halfW;
      posArr[v + 4] = 0.015;
      posArr[v + 5] = p.z - r.z * halfW;

      const u = i * 4;
      uvArr[u] = t;
      uvArr[u + 1] = 0;
      uvArr[u + 2] = t;
      uvArr[u + 3] = 1;

      alphaArr[i * 2] = this.alphas[idx];
      alphaArr[i * 2 + 1] = this.alphas[idx];
    }
    this.posAttr.needsUpdate = true;
    this.uvAttr.needsUpdate = true;
    this.alphaAttr.needsUpdate = true;
  }
}

export interface UnboundVfxSystem {
  worldGroup: THREE.Group;
  carAttachGroup: THREE.Group;
  update: (dt: number, time: number, car: CarState, camera: THREE.PerspectiveCamera) => void;
  seedChaseShowcase: (car: CarState) => void;
  seedDriftShowcase: (car: CarState) => void;
  seedNitroShowcase: (car: CarState) => void;
  clearTrails: (car: CarState) => void;
  resizeOverlay: (w: number, h: number) => void;
  setWingsVisible: (visible: boolean) => void;
  emitImpactSparks: (origin: THREE.Vector3, awayDir: THREE.Vector3, count?: number) => void;
}

export function createUnboundVfxSystem(speedLinesCanvas: HTMLCanvasElement): UnboundVfxSystem {
  const worldGroup = new THREE.Group();
  worldGroup.name = 'UnboundWorldVfx';

  const carAttachGroup = new THREE.Group();
  carAttachGroup.name = 'UnboundCarVfx';

  // === 1. OPAQUE Depth-Tested 2D Cel Comic Drift Smoke (NO semi-transparent X-ray overlap!) ===
  const smokeTextures = createCleanCelSmokeTextures();
  const smokePool: SmokeParticle[] = [];
  const smokeGeo = new THREE.PlaneGeometry(1, 1);
  const SMOKE_COUNT = 68;

  for (let i = 0; i < SMOKE_COUNT; i++) {
    const tex = smokeTextures[i % smokeTextures.length];
    const mat = new THREE.ShaderMaterial({
      transparent: false,
      depthWrite: true,
      depthTest: true,
      side: THREE.DoubleSide,
      uniforms: {
        uMap: { value: tex },
        uDissolve: { value: 0 },
      },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D uMap;
        uniform float uDissolve;
        varying vec2 vUv;

        void main() {
          vec4 tex = texture2D(uMap, vUv);
          // Crisp opaque alpha-cutout cel silhouette (zero muddy overlapping grey circles!)
          if (tex.a < max(0.48, uDissolve)) discard;

          // Keep pitch-black comic contours deep black; crisp saturated cel fills below bloom blowout!
          float luma = dot(tex.rgb, vec3(0.299, 0.587, 0.114));
          float inkMask = smoothstep(0.05, 0.22, luma);
          vec3 col = tex.rgb * mix(0.82, 0.96, inkMask);
          gl_FragColor = vec4(col, 1.0);
        }
      `,
    });

    const mesh = new THREE.Mesh(smokeGeo, mat);
    mesh.visible = false;
    worldGroup.add(mesh);

    smokePool.push({
      mesh,
      mat,
      active: false,
      age: 0,
      life: 1,
      pos: new THREE.Vector3(),
      vel: new THREE.Vector3(),
      baseScale: 0.75,
      rot: 0,
      rotSpeed: 0,
    });
  }

  let smokeCursor = 0;
  let smokeSpawnAccum = 0;
  const spawnSmoke = (origin: THREE.Vector3, vel: THREE.Vector3, scale: number, life: number) => {
    const p = smokePool[smokeCursor++ % SMOKE_COUNT];
    p.active = true;
    p.age = 0;
    p.life = life;
    p.pos.copy(origin);
    p.vel.copy(vel);
    p.baseScale = scale;
    p.rot = (Math.random() - 0.5) * 1.1;
    p.rotSpeed = (Math.random() - 0.5) * 1.5;
    p.mesh.visible = true;
  };

  // === 2. High-Speed Rear-Tire Wet Road Spray Mist (subtle physical rain wake in Shots 1 & 3!) ===
  const sprayTex = createWaterSprayTexture();
  const sprayPool: SprayParticle[] = [];
  const SPRAY_COUNT = 34;
  for (let i = 0; i < SPRAY_COUNT; i++) {
    const mat = new THREE.MeshBasicMaterial({
      map: sprayTex,
      transparent: true,
      depthWrite: false,
      opacity: 0,
      color: new THREE.Color(0x8bb8e8),
    });
    const mesh = new THREE.Mesh(smokeGeo, mat);
    mesh.visible = false;
    mesh.renderOrder = 8;
    worldGroup.add(mesh);
    sprayPool.push({
      mesh,
      mat,
      active: false,
      age: 0,
      life: 0.5,
      pos: new THREE.Vector3(),
      vel: new THREE.Vector3(),
      baseScale: 0.9,
    });
  }
  let sprayCursor = 0;
  let sprayAccum = 0;

  // === 3. Swept-Back 3D-Curved Hand-Inked Calligraphic Graffiti Nitro Wings ===
  const wingTexL = createCalligraphicWingTexture(0);
  const wingTexR = createCalligraphicWingTexture(1);
  const wingGroup = new THREE.Group();
  wingGroup.name = 'UnboundSweptGraffitiWings';
  carAttachGroup.add(wingGroup);

  const wingSharedTime = { value: 0 };
  const wingSharedEnergy = { value: 0 };

  const makeWingMaterial = (tex: THREE.CanvasTexture) =>
    new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      uniforms: {
        uMap: { value: tex },
        uTime: wingSharedTime,
        uEnergy: wingSharedEnergy,
      },
      vertexShader: /* glsl */ `
        uniform float uTime;
        uniform float uEnergy;
        varying vec2 vUv;
        void main() {
          vUv = uv;
          vec3 p = position;
          float span = uv.x * uv.x;
          // Aerodynamic slipstream whip & flutter sweeping backward toward tips
          p.x += sin(uTime * 15.0 - uv.x * 5.0) * 0.08 * span * uEnergy;
          p.y += cos(uTime * 12.0 - uv.x * 4.2) * 0.11 * span * uEnergy;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D uMap;
        uniform float uTime;
        uniform float uEnergy;
        varying vec2 vUv;
        void main() {
          vec4 tex = texture2D(uMap, vUv);
          if (tex.a < 0.14) discard;
          // Hyper-saturated Unbound Acid-Lime / Hot-Magenta / Cyber-Cyan + razor-black ink!
          float luma = dot(tex.rgb, vec3(0.299, 0.587, 0.114));
          float inkMask = smoothstep(0.05, 0.22, luma);
          float pulse = 0.95 + 0.12 * sin(vUv.x * 10.0 - uTime * 16.0);
          vec3 col = tex.rgb * mix(0.80, 1.06 * pulse, inkMask);
          float reveal = smoothstep(vUv.x - 0.16, vUv.x + 0.04, uEnergy * 1.15);
          float alpha = tex.a * reveal * clamp(uEnergy * 1.25, 0.0, 1.0);
          if (alpha < 0.04) discard;
          gl_FragColor = vec4(col, alpha);
        }
      `,
    });

  const wingMatL = makeWingMaterial(wingTexL);
  const wingMatR = makeWingMaterial(wingTexR);

  // Curved 3D slipstream wing geometries sweeping aggressively BACKWARD (+Z) & UPWARD in perspective!
  const primaryWingGeo = createSweptWingGeometry(2.65, 1.48, 2.35, 1.05);
  const secondaryWingGeo = createSweptWingGeometry(2.05, 1.12, 2.75, 0.42);

  const leftWingPivot = new THREE.Group();
  const rightWingPivot = new THREE.Group();
  leftWingPivot.position.set(-0.92, 0.72, 1.38);
  rightWingPivot.position.set(0.92, 0.72, 1.38);

  // Right swept multi-layer calligraphic slipstream wing
  const rMain = new THREE.Mesh(primaryWingGeo, wingMatR);
  rMain.rotation.set(-0.08, -0.22, 0.14);
  rMain.renderOrder = 15;
  const rSub = new THREE.Mesh(secondaryWingGeo, wingMatL);
  rSub.position.set(0.08, -0.14, 0.26);
  rSub.rotation.set(0.06, -0.34, -0.06);
  rSub.renderOrder = 14;
  rightWingPivot.add(rMain, rSub);

  // Left mirrored swept calligraphic slipstream wing
  const lMain = new THREE.Mesh(primaryWingGeo, wingMatL);
  lMain.scale.set(-1, 1, 1);
  lMain.rotation.set(-0.08, 0.22, -0.14);
  lMain.renderOrder = 15;
  const lSub = new THREE.Mesh(secondaryWingGeo, wingMatR);
  lSub.scale.set(-1, 1, 1);
  lSub.position.set(-0.08, -0.14, 0.26);
  lSub.rotation.set(0.06, 0.34, 0.06);
  lSub.renderOrder = 14;
  leftWingPivot.add(lMain, lSub);

  wingGroup.add(leftWingPivot, rightWingPivot);

  // === 4. Sharp Calligraphic Comic Lightning Slashes flaring off rear wheel arches during Nitro ===
  const boltTextures = [
    createLightningTexture('#e6fbff', '#00e8ff'),
    createLightningTexture('#e8ff78', '#b8ff2c'),
    createLightningTexture('#ffd0ea', '#ff1e88'),
  ];
  const bolts: THREE.Mesh[] = [];
  const boltGeo = new THREE.PlaneGeometry(1.12, 0.48);
  const boltPlacements: [number, number, number, number, number, number][] = [
    [-1.44, 0.62, 1.75, 0.08, 0.26, 0.34],
    [1.44, 0.62, 1.75, 0.08, -0.26, -0.34],
    [-1.36, 1.16, 2.08, -0.10, 0.18, 0.48],
    [1.36, 1.16, 2.08, -0.10, -0.18, -0.48],
  ];
  boltPlacements.forEach(([x, y, z, rx, ry, rz], i) => {
    const mat = new THREE.MeshBasicMaterial({
      map: boltTextures[i % boltTextures.length],
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      color: new THREE.Color(1.12, 1.12, 1.12),
      toneMapped: false,
    });
    const m = new THREE.Mesh(boltGeo, mat);
    m.position.set(x, y, z);
    m.rotation.set(rx, ry, rz);
    m.visible = false;
    m.renderOrder = 16;
    carAttachGroup.add(m);
    bolts.push(m);
  });

  // === 5. Multi-Layered Jagged Cel-Shaded Plasma Flames from Ferrari's Center Triple Exhaust! ===
  const celFlameTex = createCelPlasmaFlameTexture();
  const flameGroup = new THREE.Group();
  carAttachGroup.add(flameGroup);

  const flameUniforms = {
    uMap: { value: celFlameTex },
    uTime: { value: 0 },
    uPower: { value: 0 },
  };

  const celFlameMat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
    uniforms: flameUniforms,
    vertexShader: /* glsl */ `
      uniform float uTime;
      varying vec2 vUv;
      void main() {
        vUv = uv;
        vec3 p = position;
        float whip = sin(uTime * 68.0 - uv.x * 9.0) * 0.028 * uv.x;
        p.y += whip;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform sampler2D uMap;
      uniform float uTime;
      uniform float uPower;
      varying vec2 vUv;
      void main() {
        vec2 uv = vUv;
        uv.y = clamp(uv.y + sin(uv.x * 16.0 - uTime * 52.0) * 0.04 * uv.x, 0.0, 1.0);
        vec4 tex = texture2D(uMap, uv);
        if (tex.a < 0.05) discard;
        float pulse = 0.88 + 0.22 * sin(uTime * 60.0 + uv.x * 12.0);
        // Blazing blue-white core near nozzle fading to rich cobalt-cyan & hot-magenta spiky tongues
        float coreBoost = mix(1.55, 2.85, pow(max(1.0 - uv.x, 0.0001), 1.8));
        vec3 col = tex.rgb * coreBoost * pulse;
        float alpha = tex.a * uPower;
        gl_FragColor = vec4(clamp(col * alpha, 0.0, 5.5), clamp(alpha, 0.0, 1.0));
      }
    `,
  });

  // Authentic Ferrari 458 center triple exhaust pipes (-0.145, 0.0, +0.145)
  const tripleExhausts: [number, number, number][] = [
    [-0.145, 0.355, 2.27],
    [0.0, 0.365, 2.29],
    [0.145, 0.355, 2.27],
  ];
  const flameClusters: THREE.Group[] = [];
  for (let idx = 0; idx < tripleExhausts.length; idx++) {
    const [ex, ey, ez] = tripleExhausts[idx];
    const isCenter = idx === 1;
    const len = isCenter ? 1.25 : 0.96;
    const h = isCenter ? 0.42 : 0.32;

    const planeGeo = new THREE.PlaneGeometry(len, h, 8, 2);
    // Align UV.x = 0 at nozzle (z=0), extending along +Z (behind car)
    planeGeo.rotateY(-Math.PI / 2);
    planeGeo.translate(0, 0, len * 0.5);

    const cluster = new THREE.Group();
    cluster.position.set(ex, ey, ez);

    // 3 crossed star planes around Z axis create crisp 3D sculptural cel flame volume from any angle!
    for (let k = 0; k < 3; k++) {
      const m = new THREE.Mesh(planeGeo, celFlameMat);
      m.rotation.z = (k * Math.PI) / 3 + idx * 0.25;
      m.renderOrder = 17;
      cluster.add(m);
    }

    flameGroup.add(cluster);
    flameClusters.push(cluster);
  }

  // === 6. Sleek Taillight Neon Ribbons & Dark Wet Skid Marks ===
  const tailRibbonL = new MotionRibbon(30, 0.10, 0xff0d34, 1.75, 0xff2288);
  const tailRibbonR = new MotionRibbon(30, 0.10, 0xff0d34, 1.75, 0xff2288);
  const skidL = new SkidRibbon(52);
  const skidR = new SkidRibbon(52);
  worldGroup.add(tailRibbonL.mesh, tailRibbonR.mesh, skidL.mesh, skidR.mesh);

  // === 7. Real Gravity-Curving Parabolic Amber-Gold Spark Arcs (5 segments per spark!) ===
  const SPARK_COUNT = 92;
  const TRAIL_PTS = 6;
  const SEG_PER_SPARK = TRAIL_PTS - 1;
  const sparks: CurvedSpark[] = [];
  const sparkPos = new Float32Array(SPARK_COUNT * SEG_PER_SPARK * 2 * 3);
  const sparkCol = new Float32Array(SPARK_COUNT * SEG_PER_SPARK * 2 * 3);
  const sparkGeo = new THREE.BufferGeometry();
  const sparkPosAttr = new THREE.BufferAttribute(sparkPos, 3);
  const sparkColAttr = new THREE.BufferAttribute(sparkCol, 3);
  sparkGeo.setAttribute('position', sparkPosAttr);
  sparkGeo.setAttribute('color', sparkColAttr);

  const sparkMat = new THREE.LineBasicMaterial({
    vertexColors: true,
    transparent: true,
    opacity: 0.96,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    toneMapped: false,
  });
  const sparkLines = new THREE.LineSegments(sparkGeo, sparkMat);
  sparkLines.frustumCulled = false;
  sparkLines.renderOrder = 13;
  worldGroup.add(sparkLines);

  for (let i = 0; i < SPARK_COUNT; i++) {
    const trail: THREE.Vector3[] = [];
    for (let j = 0; j < TRAIL_PTS; j++) trail.push(new THREE.Vector3());
    sparks.push({
      active: false,
      age: 0,
      life: 0.45,
      pos: new THREE.Vector3(),
      vel: new THREE.Vector3(),
      trail,
      color: new THREE.Color(4.2, 2.2, 0.35),
    });
  }

  let sparkCursor = 0;
  const spawnSpark = (origin: THREE.Vector3, vel: THREE.Vector3, isLime = false) => {
    const s = sparks[sparkCursor++ % SPARK_COUNT];
    s.active = true;
    s.age = 0;
    s.life = 0.28 + Math.random() * 0.36;
    s.pos.copy(origin);
    s.vel.copy(vel);
    for (let j = 0; j < TRAIL_PTS; j++) s.trail[j].copy(origin);
    if (isLime) s.color.setRGB(2.4, 3.6, 0.35);
    else s.color.setRGB(4.6, 2.2, 0.32);
  };

  /**
   * Simulates a spark forward by `simSteps` gravity steps (with ground bounce at y=0.02)
   * so seeded showcase sparks show genuine curved ballistic fountains & asphalt bounces!
   */
  const advanceSparkPhysics = (s: CurvedSpark, dt: number) => {
    // Shift trail history back
    for (let j = TRAIL_PTS - 1; j > 0; j--) {
      s.trail[j].copy(s.trail[j - 1]);
    }
    s.vel.y -= 16.5 * dt; // Crisp gravity curvature!
    s.vel.x *= Math.pow(0.55, dt);
    s.vel.z *= Math.pow(0.55, dt);
    s.pos.addScaledVector(s.vel, dt);
    if (s.pos.y < 0.025) {
      s.pos.y = 0.025;
      s.vel.y = Math.abs(s.vel.y) * (0.42 + Math.random() * 0.24);
      s.vel.x *= 0.78;
      s.vel.z *= 0.78;
    }
    s.trail[0].copy(s.pos);
  };

  // === 8. Diagonal Night Rain ===
  const RAIN_COUNT = 820;
  const rainBounds = { x: 42, y: 20, z: 54 };
  const rainDropPos = new Float32Array(RAIN_COUNT * 3);
  const rainDropSpd = new Float32Array(RAIN_COUNT);
  for (let i = 0; i < RAIN_COUNT; i++) {
    rainDropPos[i * 3] = (Math.random() - 0.5) * rainBounds.x;
    rainDropPos[i * 3 + 1] = Math.random() * rainBounds.y;
    rainDropPos[i * 3 + 2] = (Math.random() - 0.5) * rainBounds.z;
    rainDropSpd[i] = 17 + Math.random() * 11;
  }
  const rainVerts = new Float32Array(RAIN_COUNT * 2 * 3);
  const rainGeo = new THREE.BufferGeometry();
  const rainPosAttr = new THREE.BufferAttribute(rainVerts, 3);
  rainGeo.setAttribute('position', rainPosAttr);
  const rainMat = new THREE.LineBasicMaterial({
    color: 0xa4cef4,
    transparent: true,
    opacity: 0.25,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const rainMesh = new THREE.LineSegments(rainGeo, rainMat);
  rainMesh.frustumCulled = false;
  worldGroup.add(rainMesh);

  // === 9. 2D Screen-Space Manga/Comic Speed Lines Canvas ===
  const slCtx = speedLinesCanvas.getContext('2d')!;
  const resizeOverlay = (w: number, h: number) => {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    speedLinesCanvas.width = Math.floor(w * dpr);
    speedLinesCanvas.height = Math.floor(h * dpr);
    slCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  };
  resizeOverlay(window.innerWidth, window.innerHeight);

  const renderSpeedLines = (time: number, intensity: number, isNitro: boolean) => {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = speedLinesCanvas.width / dpr;
    const h = speedLinesCanvas.height / dpr;
    slCtx.clearRect(0, 0, w, h);
    if (intensity < 0.05) return;

    const cx = w * 0.5;
    const cy = h * 0.46;
    const maxR = Math.hypot(w, h) * 0.62;
    const lineCount = Math.floor(24 + intensity * 56);

    slCtx.save();
    for (let i = 0; i < lineCount; i++) {
      const seed = i * 137.5077 + Math.floor(time * 24) * 0.618;
      const angle = (i / lineCount) * Math.PI * 2 + Math.sin(seed) * 0.06;
      const jitter = Math.sin(seed * 3.17 + time * 18) * 0.5 + 0.5;

      const innerR = maxR * (0.50 + (1.0 - intensity) * 0.18 + jitter * 0.16);
      const outerR = maxR * (1.04 + jitter * 0.08);
      const width = (1.5 + jitter * 4.8) * intensity;

      const x1 = cx + Math.cos(angle) * innerR;
      const y1 = cy + Math.sin(angle) * innerR;
      const x2 = cx + Math.cos(angle) * outerR;
      const y2 = cy + Math.sin(angle) * outerR;
      const perpX = -Math.sin(angle) * width;
      const perpY = Math.cos(angle) * width;

      const mod = i % 7;
      let fill = `rgba(5, 7, 14, ${0.72 * intensity})`;
      if (mod === 0) fill = `rgba(184, 255, 44, ${(isNitro ? 0.90 : 0.50) * intensity})`;
      else if (mod === 2) fill = `rgba(0, 232, 255, ${(isNitro ? 0.90 : 0.48) * intensity})`;
      else if (mod === 4) fill = `rgba(255, 30, 136, ${(isNitro ? 0.88 : 0.45) * intensity})`;
      else if (mod === 6) fill = `rgba(255, 255, 255, ${0.60 * intensity})`;

      slCtx.fillStyle = fill;
      slCtx.beginPath();
      slCtx.moveTo(x1, y1);
      slCtx.lineTo(x2 + perpX, y2 + perpY);
      slCtx.lineTo(x2 - perpX, y2 - perpY);
      slCtx.closePath();
      slCtx.fill();
    }
    slCtx.restore();
  };

  // === Pre-Seeding Helpers ===
  const tempBack = new THREE.Vector3();
  const tmpOrigin = new THREE.Vector3();
  const tmpVel = new THREE.Vector3();

  const clearTrails = (car: CarState) => {
    for (const p of smokePool) {
      p.active = false;
      p.mesh.visible = false;
    }
    for (const sp of sprayPool) {
      sp.active = false;
      sp.mesh.visible = false;
    }
    for (const s of sparks) s.active = false;
    tailRibbonL.reset(car.tailLeftWorld);
    tailRibbonR.reset(car.tailRightWorld);
    skidL.clear(car.rearLeftWorld);
    skidR.clear(car.rearRightWorld);
  };

  const seedSprayWake = (car: CarState) => {
    tempBack.copy(car.forward).negate();
    for (let i = 0; i < 16; i++) {
      const t = i / 15;
      const tire = i % 2 === 0 ? car.rearLeftWorld : car.rearRightWorld;
      const sp = sprayPool[i % SPRAY_COUNT];
      sp.active = true;
      sp.life = 0.45;
      sp.age = t * 0.35;
      sp.pos
        .copy(tire)
        .addScaledVector(tempBack, 0.55 + t * 5.2)
        .addScaledVector(car.right, (i % 2 === 0 ? -0.15 : 0.15) * t + (Math.random() - 0.5) * 0.28);
      sp.pos.y = 0.14 + t * 0.46;
      sp.vel.copy(tempBack).multiplyScalar(4.0).add(new THREE.Vector3(0, 0.45, 0));
      sp.baseScale = 0.55 + t * 0.95;
      sp.mesh.visible = true;
    }
  };

  const seedChaseShowcase = (car: CarState) => {
    clearTrails(car);
    tempBack.copy(car.forward).negate();
    tailRibbonL.seedTrail(car.tailLeftWorld, tempBack, 0.15, 0.03);
    tailRibbonR.seedTrail(car.tailRightWorld, tempBack, 0.15, -0.03);
    seedSprayWake(car);
  };

  const seedDriftShowcase = (car: CarState) => {
    clearTrails(car);
    tempBack.copy(car.forward).negate();
    const slipSide = Math.abs(car.driftDir) > 0.05 ? THREE.MathUtils.clamp(car.driftDir, -1, 1) : 1;

    // Bold dark wet rubber skid ribbons curving cleanly out of BOTH rear tires!
    skidL.seedSkid(car.rearLeftWorld, tempBack, car.right, 0.38, slipSide * 2.5);
    skidR.seedSkid(car.rearRightWorld, tempBack, car.right, 0.38, slipSide * 2.5);
    tailRibbonL.seedTrail(car.tailLeftWorld, tempBack, 0.28, slipSide * 1.6);
    tailRibbonR.seedTrail(car.tailRightWorld, tempBack, 0.28, slipSide * 1.6);

    // Sculptural OPAQUE 2D cel comic smoke billowing strictly from BOTH rear tire contact patches!
    for (let i = 0; i < 30; i++) {
      const t = i / 29;
      const sideTire = i % 2 === 0 ? car.rearLeftWorld : car.rearRightWorld;
      tmpOrigin
        .copy(sideTire)
        .addScaledVector(tempBack, 0.55 + t * 7.8)
        .addScaledVector(car.right, slipSide * (0.25 + t * 2.2 + t * t * 1.45) + (Math.random() - 0.5) * (0.28 + t * 0.65));
      // Grounded low at the tire contact patch, rising organically as the plume curls backward!
      tmpOrigin.y = 0.22 + Math.pow(t, 1.15) * 1.38 + Math.random() * 0.16;
      tmpVel
        .copy(tempBack)
        .multiplyScalar(2.4 + Math.random() * 1.1)
        .addScaledVector(car.right, slipSide * 1.6);
      tmpVel.y = 0.48 + Math.random() * 0.42;

      const p = smokePool[i % SMOKE_COUNT];
      p.active = true;
      p.life = 1.25;
      p.age = t * 0.82;
      p.pos.copy(tmpOrigin);
      p.vel.copy(tmpVel);
      p.baseScale = 0.44 + Math.pow(t, 0.8) * 1.05 + Math.random() * 0.18;
      p.rot = (Math.random() - 0.5) * 1.0;
      p.rotSpeed = (Math.random() - 0.5) * 1.1;
      p.mesh.visible = true;
    }

    // Real gravity-curving amber-gold spark fountains spraying & bouncing off the wet asphalt right behind BOTH rear tires!
    for (let i = 0; i < 78; i++) {
      const tire = i % 2 === 0 ? car.rearLeftWorld : car.rearRightWorld;
      tmpOrigin.copy(tire).setY(0.06).addScaledVector(tempBack, 0.08 + Math.random() * 0.25);
      const spreadYaw = (Math.random() - 0.45) * 1.25;
      const spd = 5.2 + Math.random() * 9.5;
      tmpVel
        .copy(tempBack)
        .multiplyScalar(spd * Math.cos(spreadYaw))
        .addScaledVector(car.right, slipSide * (1.2 + Math.random() * 4.2) + Math.sin(spreadYaw) * 3.8);
      tmpVel.y = 1.8 + Math.random() * 4.6;

      spawnSpark(tmpOrigin, tmpVel, i % 10 === 0);
      const s = sparks[(sparkCursor - 1 + SPARK_COUNT) % SPARK_COUNT];
      const simSteps = 3 + Math.floor(Math.random() * 12);
      for (let st = 0; st < simSteps; st++) {
        advanceSparkPhysics(s, 0.017);
      }
      s.age = simSteps * 0.012;
    }
  };

  const seedNitroShowcase = (car: CarState) => {
    clearTrails(car);
    tempBack.copy(car.forward).negate();
    tailRibbonL.seedTrail(car.tailLeftWorld, tempBack, 0.24, 0.06);
    tailRibbonR.seedTrail(car.tailRightWorld, tempBack, 0.24, -0.06);
    seedSprayWake(car);

    // Subtle curving blue-gold exhaust afterburner embers firing off the center triple exhaust!
    for (let i = 0; i < 36; i++) {
      tmpOrigin
        .copy(car.exhaustCenterWorld)
        .addScaledVector(car.right, (Math.random() - 0.5) * 0.34);
      tmpOrigin.y += (Math.random() - 0.5) * 0.08;
      tmpVel
        .copy(tempBack)
        .multiplyScalar(11 + Math.random() * 12)
        .addScaledVector(car.right, (Math.random() - 0.5) * 4.5);
      tmpVel.y = 0.6 + Math.random() * 2.8;
      spawnSpark(tmpOrigin, tmpVel, i % 3 === 0);
      const s = sparks[(sparkCursor - 1 + SPARK_COUNT) % SPARK_COUNT];
      const steps = 4 + Math.floor(Math.random() * 11);
      for (let st = 0; st < steps; st++) advanceSparkPhysics(s, 0.015);
      s.age = steps * 0.014;
    }
  };

  // === Main Per-Frame Update ===
  let allowWings = true;
  const setWingsVisible = (visible: boolean) => {
    allowWings = visible;
    if (!allowWings) wingGroup.visible = false;
  };

  const emitImpactSparks = (origin: THREE.Vector3, awayDir: THREE.Vector3, count = 10) => {
    const o = origin.clone();
    const v = new THREE.Vector3();
    for (let i = 0; i < count; i++) {
      const spd = 6 + Math.random() * 11;
      v.copy(awayDir)
        .multiplyScalar(spd * 0.6)
        .add(new THREE.Vector3((Math.random() - 0.5) * 8, 1.5 + Math.random() * 4.5, (Math.random() - 0.5) * 8));
      spawnSpark(o, v, i % 4 === 0);
    }
  };

  const update = (dt: number, time: number, car: CarState, camera: THREE.PerspectiveCamera) => {
    const safeDt = Math.min(dt, 0.05);
    const speedNorm = Math.min(car.speed / 78, 1.0);
    const nitroEnergy = car.nitroActive ? Math.max(car.nitroAmount, 0.90) : car.nitroAmount * 0.25;
    tempBack.copy(car.forward).negate();

    // 1. Update Swept-Back Calligraphic Graffiti Wings
    wingSharedTime.value = time;
    wingSharedEnergy.value = THREE.MathUtils.lerp(wingSharedEnergy.value, nitroEnergy, Math.min(safeDt * 12, 1));
    const wingE = wingSharedEnergy.value;
    wingGroup.visible = allowWings && wingE > 0.03;
    if (wingGroup.visible) {
      const pop = 0.38 + 0.68 * Math.min(wingE * 1.15, 1.0);
      const beat = Math.sin(time * 13.0) * 0.06 * wingE;
      leftWingPivot.scale.setScalar(pop);
      rightWingPivot.scale.setScalar(pop);
      leftWingPivot.rotation.z = -beat;
      rightWingPivot.rotation.z = beat;
    }

    // 2. Update Calligraphic Comic Lightning Slashes (Nitro only!)
    bolts.forEach((b, i) => {
      const pulse = Math.sin(time * 28.0 + i * 2.17);
      const show = wingE > 0.28 && (wingE > 0.72 || pulse > -0.15);
      b.visible = show;
      if (show) {
        const s = (0.72 + 0.38 * Math.abs(pulse)) * wingE;
        b.scale.set(s, s, 1);
      }
    });

    // 3. Update Multi-Layered Cel Plasma Flames on Center Triple Exhaust
    flameUniforms.uTime.value = time;
    flameUniforms.uPower.value = wingE;
    flameGroup.visible = wingE > 0.04;
    if (flameGroup.visible) {
      for (let i = 0; i < flameClusters.length; i++) {
        const cl = flameClusters[i];
        const stretch = 0.78 + wingE * 0.36 + Math.sin(time * 66 + i * 2.1) * 0.14;
        cl.scale.set(0.88 + wingE * 0.18, 0.88 + wingE * 0.18, stretch);
      }
    }

    // 4. Emit Opaque 2D Cel Drift Smoke & Gravity Sparks dynamically
    if (car.driftAmount > 0.16 && car.speed > 8) {
      smokeSpawnAccum += safeDt * (20 + car.driftAmount * 28);
      const slipSide = THREE.MathUtils.clamp(car.driftDir, -1, 1);
      while (smokeSpawnAccum >= 1) {
        smokeSpawnAccum -= 1;
        for (const tire of [car.rearLeftWorld, car.rearRightWorld]) {
          tmpOrigin
            .copy(tire)
            .addScaledVector(tempBack, 0.38)
            .addScaledVector(car.right, (Math.random() - 0.5) * 0.22);
          tmpOrigin.y = 0.22 + Math.random() * 0.12;
          tmpVel
            .copy(tempBack)
            .multiplyScalar(2.2 + Math.random() * 1.4)
            .addScaledVector(car.right, slipSide * (1.4 + Math.random() * 1.2));
          tmpVel.y = 0.52 + Math.random() * 0.45;
          spawnSmoke(tmpOrigin, tmpVel, 0.46 + car.driftAmount * 0.38, 1.05 + Math.random() * 0.35);
        }
      }

      const sparkBurst = Math.floor(2 + car.driftAmount * 4);
      for (let k = 0; k < sparkBurst; k++) {
        const tire = k % 2 === 0 ? car.rearLeftWorld : car.rearRightWorld;
        tmpOrigin.copy(tire).setY(0.06);
        const spreadYaw = (Math.random() - 0.35) * 1.0;
        const spd = 8 + Math.random() * 10;
        tmpVel
          .copy(tempBack)
          .multiplyScalar(spd * Math.cos(spreadYaw))
          .addScaledVector(car.right, slipSide * (2.5 + Math.random() * 4.5) + Math.sin(spreadYaw) * 3.5);
        tmpVel.y = 1.8 + Math.random() * 4.0;
        spawnSpark(tmpOrigin, tmpVel, Math.random() < 0.12);
      }
    } else if (car.speed > 34) {
      // Subtle high-speed rear-tire wet water spray wake!
      sprayAccum += safeDt * 22;
      while (sprayAccum >= 1) {
        sprayAccum -= 1;
        const side = sprayCursor % 2;
        const tire = side === 0 ? car.rearLeftWorld : car.rearRightWorld;
        const sp = sprayPool[sprayCursor++ % SPRAY_COUNT];
        sp.active = true;
        sp.age = 0;
        sp.life = 0.38 + Math.random() * 0.18;
        sp.pos.copy(tire).addScaledVector(tempBack, 0.45).setY(0.16);
        sp.vel.copy(tempBack).multiplyScalar(3.5 + Math.random() * 2.0).add(new THREE.Vector3(0, 0.55, 0));
        sp.baseScale = 0.52 + Math.random() * 0.25;
        sp.mesh.visible = true;
      }
    }

    // 5. Integrate Opaque 2D Cel Smoke Billboards
    for (const p of smokePool) {
      if (!p.active) continue;
      p.age += safeDt;
      if (p.age >= p.life) {
        p.active = false;
        p.mesh.visible = false;
        continue;
      }
      const t = p.age / p.life;
      p.pos.addScaledVector(p.vel, safeDt);
      p.vel.multiplyScalar(Math.pow(0.32, safeDt));
      p.rot += p.rotSpeed * safeDt;

      // Smooth scale growth + clean pop-shrink at end of life (since opaque alphaTest!)
      const shrinkOut = t > 0.78 ? 1.0 - (t - 0.78) / 0.22 : 1.0;
      const popIn = Math.min(t * 7.5, 1.0);
      const scale = Math.max(0.05, p.baseScale * (0.45 + popIn * 0.55 + t * 0.85) * shrinkOut);
      p.mesh.position.copy(p.pos);
      p.mesh.scale.set(scale, scale, 1);
      p.mesh.quaternion.copy(camera.quaternion);
      p.mesh.rotateZ(p.rot);
      p.mat.uniforms.uDissolve.value = 0.48 + Math.max(0, (t - 0.72) / 0.28) * 0.48;
    }

    // 6. Integrate Subtle Rear-Tire Wet Road Spray Mist
    for (const sp of sprayPool) {
      if (!sp.active) continue;
      sp.age += safeDt;
      if (sp.age >= sp.life) {
        sp.active = false;
        sp.mesh.visible = false;
        continue;
      }
      const t = sp.age / sp.life;
      sp.pos.addScaledVector(sp.vel, safeDt);
      const scale = sp.baseScale * (0.7 + t * 1.45);
      sp.mesh.position.copy(sp.pos);
      sp.mesh.scale.set(scale, scale * 0.72, 1);
      sp.mesh.quaternion.copy(camera.quaternion);
      // Warm crimson tint near the red taillights fading into misty cool rain spray
      sp.mat.color.setRGB(0.72 + (1.0 - t) * 0.35, 0.52 + t * 0.25, 0.65 + t * 0.30);
      sp.mat.opacity = Math.sin(t * Math.PI) * 0.22;
    }

    // 7. Integrate Gravity-Curving Multi-Segment Sparks
    const sPos = sparkPosAttr.array as Float32Array;
    const sCol = sparkColAttr.array as Float32Array;
    for (let i = 0; i < SPARK_COUNT; i++) {
      const s = sparks[i];
      const sparkOffset = i * SEG_PER_SPARK * 6;
      if (!s.active) {
        for (let k = 0; k < SEG_PER_SPARK * 6; k++) sPos[sparkOffset + k] = 0;
        continue;
      }
      s.age += safeDt;
      if (s.age >= s.life) {
        s.active = false;
        for (let k = 0; k < SEG_PER_SPARK * 6; k++) sPos[sparkOffset + k] = 0;
        continue;
      }
      advanceSparkPhysics(s, safeDt);

      const lifeFade = Math.max(0, 1.0 - s.age / s.life);
      for (let seg = 0; seg < SEG_PER_SPARK; seg++) {
        const base = sparkOffset + seg * 6;
        const pA = s.trail[seg];
        const pB = s.trail[seg + 1];
        sPos[base] = pA.x;
        sPos[base + 1] = pA.y;
        sPos[base + 2] = pA.z;
        sPos[base + 3] = pB.x;
        sPos[base + 4] = pB.y;
        sPos[base + 5] = pB.z;

        const headFade = (1.0 - seg / SEG_PER_SPARK) * lifeFade;
        const tailFade = (1.0 - (seg + 1) / SEG_PER_SPARK) * lifeFade;
        // Bright molten white-gold head cooling to deep ember orange along curved tail
        sCol[base] = s.color.r * headFade;
        sCol[base + 1] = s.color.g * headFade * (seg === 0 ? 1.35 : 0.95);
        sCol[base + 2] = s.color.b * headFade * (seg === 0 ? 1.8 : 0.6);
        sCol[base + 3] = s.color.r * tailFade * 0.75;
        sCol[base + 4] = s.color.g * tailFade * 0.45;
        sCol[base + 5] = s.color.b * tailFade * 0.2;
      }
    }
    sparkPosAttr.needsUpdate = true;
    sparkColAttr.needsUpdate = true;

    // 8. Update Taillight Motion Ribbons & Dark Wet Skid Marks
    const tailOpacity = Math.max(speedNorm * 0.58, car.driftAmount * 0.80, wingE * 0.78);
    tailRibbonL.update(safeDt, car.tailLeftWorld, tailOpacity, camera.position);
    tailRibbonR.update(safeDt, car.tailRightWorld, tailOpacity, camera.position);

    skidL.update(safeDt, car.rearLeftWorld, car.right, car.driftAmount);
    skidR.update(safeDt, car.rearRightWorld, car.right, car.driftAmount);

    // 9. Update Diagonal Night Rain (360-degree heading-aware)
    const rArr = rainPosAttr.array as Float32Array;
    const camX = camera.position.x;
    const camZ = camera.position.z;
    const rainWindX = tempBack.x * (car.speed * 0.25 + 3.0) - 1.8;
    const rainWindZ = tempBack.z * (car.speed * 0.25 + 3.0) + 1.2;
    const streakDx = -rainWindX * 0.04;
    const streakDz = -rainWindZ * 0.04;
    for (let i = 0; i < RAIN_COUNT; i++) {
      const idx = i * 3;
      rainDropPos[idx + 1] -= rainDropSpd[i] * safeDt;
      rainDropPos[idx] += rainWindX * safeDt;
      rainDropPos[idx + 2] += rainWindZ * safeDt;

      while (rainDropPos[idx + 1] < 0) rainDropPos[idx + 1] += rainBounds.y;
      while (rainDropPos[idx] - camX < -rainBounds.x * 0.5) rainDropPos[idx] += rainBounds.x;
      while (rainDropPos[idx] - camX > rainBounds.x * 0.5) rainDropPos[idx] -= rainBounds.x;
      while (rainDropPos[idx + 2] - camZ < -rainBounds.z * 0.5) rainDropPos[idx + 2] += rainBounds.z;
      while (rainDropPos[idx + 2] - camZ > rainBounds.z * 0.5) rainDropPos[idx + 2] -= rainBounds.z;

      const x = rainDropPos[idx];
      const y = rainDropPos[idx + 1];
      const z = rainDropPos[idx + 2];
      const v = i * 6;
      rArr[v] = x;
      rArr[v + 1] = y;
      rArr[v + 2] = z;
      rArr[v + 3] = x + streakDx;
      rArr[v + 4] = y + 0.92;
      rArr[v + 5] = z + streakDz;
    }
    rainPosAttr.needsUpdate = true;

    // 10. Update 2D Manga/Comic Speed Lines Overlay
    const lineIntensity = Math.min(1.0, wingE * 0.88 + car.driftAmount * 0.22 + Math.max(0, speedNorm - 0.62) * 0.28);
    renderSpeedLines(time, lineIntensity, wingE > 0.35);
  };

  return {
    worldGroup,
    carAttachGroup,
    update,
    seedChaseShowcase,
    seedDriftShowcase,
    seedNitroShowcase,
    clearTrails,
    resizeOverlay,
    setWingsVisible,
    emitImpactSparks,
  };
}
