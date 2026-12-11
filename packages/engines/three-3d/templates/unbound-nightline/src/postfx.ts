import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

const UnboundLensShader = {
  name: 'UnboundLensShader',
  uniforms: {
    tDiffuse: { value: null },
    uTime: { value: 0 },
    uBoost: { value: 0 },
    uSpeedNorm: { value: 0 },
    uDrift: { value: 0 },
    uResolution: { value: new THREE.Vector2(1440, 810) },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uTime;
    uniform float uBoost;
    uniform float uSpeedNorm;
    uniform float uDrift;
    uniform vec2 uResolution;
    varying vec2 vUv;

    float rand(vec2 co) {
      return fract(sin(dot(co, vec2(12.9898, 78.233))) * 43758.5453);
    }

    void main() {
      vec2 centered = vUv - 0.5;
      float dist = length(centered);
      vec2 dir = centered / max(dist, 1e-4);

      // Keep the hero car in center razor sharp; ramp radial blur + chromatic aberration at outer perimeter
      float edgeMask = pow(max(smoothstep(0.18, 0.78, dist), 0.0001), 1.8);
      float blurStrength = (uSpeedNorm * 0.008 + uBoost * 0.022) * edgeMask;
      float caStrength = (0.0014 + uSpeedNorm * 0.0016 + uBoost * 0.0058 + uDrift * 0.0018) * edgeMask;

      // 5-tap radial zoom blur + subtle RGB chromatic dispersion
      vec3 acc = vec3(0.0);
      float weights[5];
      weights[0] = 0.34;
      weights[1] = 0.24;
      weights[2] = 0.18;
      weights[3] = 0.14;
      weights[4] = 0.10;

      for (int i = 0; i < 5; i++) {
        float f = float(i) * 0.25;
        vec2 uvTap = vUv - centered * (blurStrength * f);
        float r = texture2D(tDiffuse, clamp(uvTap + dir * caStrength, 0.001, 0.999)).r;
        float g = texture2D(tDiffuse, clamp(uvTap, 0.001, 0.999)).g;
        float b = texture2D(tDiffuse, clamp(uvTap - dir * caStrength, 0.001, 0.999)).b;
        acc += vec3(r, g, b) * weights[i];
      }

      // Subtle cinematic contrast & Unbound shadow richness (deep cool midnight shadows)
      vec3 col = acc;

      // Sanitize HDR & apply subtle boost perimeter neon energy rim
      col = clamp(col, vec3(0.0), vec3(16.0));
      float rimGlow = pow(max(smoothstep(0.45, 0.85, dist), 0.0001), 2.0) * uBoost;
      col += vec3(0.0, 0.08, 0.14) * rimGlow;

      // Cinematic vignette (never crushes the wet reflections)
      float vig = 1.0 - smoothstep(0.48, 1.02, dist) * (0.30 + uBoost * 0.10);
      col *= vig;

      // Ultra-fine cinema film grain
      float grain = (rand(vUv * uResolution + fract(uTime * 17.3)) - 0.5) * 0.014;
      col = max(col + grain, 0.0);

      gl_FragColor = vec4(col, 1.0);
    }
  `,
};

export interface PostFxPipeline {
  composer: EffectComposer;
  bloomPass: UnrealBloomPass;
  lensPass: ShaderPass;
  resize: (width: number, height: number, dpr: number) => void;
  update: (time: number, boost: number, speedNorm: number, drift: number) => void;
  render: () => void;
}

export function createPostFxPipeline(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.PerspectiveCamera,
): PostFxPipeline {
  const width = window.innerWidth;
  const height = window.innerHeight;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);

  // WebGL2 MSAA HalfFloat HDR RenderTarget for buttery anti-aliased HDR post-processing
  const rt = new THREE.WebGLRenderTarget(Math.floor(width * dpr), Math.floor(height * dpr), {
    type: THREE.HalfFloatType,
    samples: 4,
  });

  const composer = new EffectComposer(renderer, rt);
  composer.setPixelRatio(dpr);
  composer.setSize(width, height);

  const renderPass = new RenderPass(scene, camera);
  composer.addPass(renderPass);

  const bloomPass = new UnrealBloomPass(new THREE.Vector2(width, height), 0.36, 0.40, 1.28);
  composer.addPass(bloomPass);

  const lensPass = new ShaderPass(UnboundLensShader);
  lensPass.uniforms.uResolution.value.set(width * dpr, height * dpr);
  composer.addPass(lensPass);

  const outputPass = new OutputPass();
  composer.addPass(outputPass);

  return {
    composer,
    bloomPass,
    lensPass,
    resize(w, h, nextDpr) {
      composer.setPixelRatio(nextDpr);
      composer.setSize(w, h);
      bloomPass.resolution.set(w, h);
      lensPass.uniforms.uResolution.value.set(w * nextDpr, h * nextDpr);
    },
    update(time, boost, speedNorm, drift) {
      lensPass.uniforms.uTime.value = time;
      lensPass.uniforms.uBoost.value = boost;
      lensPass.uniforms.uSpeedNorm.value = speedNorm;
      lensPass.uniforms.uDrift.value = drift;
      // Cinema optical halation: crisp neon/taillight glow while keeping dark wet nights & 2D comic art ultra-saturated!
      bloomPass.strength = 0.30 + boost * 0.10 + drift * 0.04;
      bloomPass.radius = 0.36 + boost * 0.08;
      bloomPass.threshold = 1.34 - boost * 0.04;
    },
    render() {
      composer.render();
    },
  };
}
