import * as THREE from 'three';

/**
 * Procedural paint-splat shader. Each splat is a single quad sharing one
 * PlaneGeometry; only the uniforms differ, so a whole impact costs one draw
 * call instead of ~30 individual droplet/blob meshes.
 *
 * The fragment shader builds an organic blob from polar FBM, grows downward
 * drips from the blob's lower edge, and transitions wet-gloss -> dry-matte as
 * uProgress advances. Miss impacts reuse the same shader with uMiss = 1 to
 * render a desaturated scorch decal with no gloss.
 *
 * All smoothstep calls use ascending edges (edge0 < edge1) so behavior is
 * well-defined across drivers; "soft inside" masks are written as
 * 1.0 - smoothstep(inner, outer, x).
 */

const SPLAT_VERTEX_SHADER = /* glsl */ `
  varying vec2 vUv;

  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const SPLAT_FRAGMENT_SHADER = /* glsl */ `
  precision highp float;

  varying vec2 vUv;

  uniform vec3 uColor;
  uniform float uProgress;
  uniform float uTime;
  uniform float uSeed;
  uniform float uGloss;
  uniform float uMiss;

  float hash11(float n) {
    return fract(sin(n) * 43758.5453123);
  }

  float hash12(vec2 v) {
    return fract(sin(dot(v, vec2(127.1, 311.7))) * 43758.5453123);
  }

  float vnoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    float a = hash12(i);
    float b = hash12(i + vec2(1.0, 0.0));
    float c = hash12(i + vec2(0.0, 1.0));
    float d = hash12(i + vec2(1.0, 1.0));
    return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
  }

  float fbm(vec2 p) {
    float v = 0.0;
    float amp = 0.5;
    for (int i = 0; i < 4; i++) {
      v += amp * vnoise(p);
      p *= 2.03;
      amp *= 0.5;
    }
    return v;
  }

  void main() {
    vec2 p = (vUv - 0.5) * 2.0;
    float r = length(p);
    float ang = atan(p.y, p.x);

    // Organic blob edge: FBM sampled around the circle, seeded per splat.
    float baseR = 0.5;
    vec2 circ = vec2(cos(ang), sin(ang));
    float edgeNoise = fbm(circ * 1.7 + uSeed * 6.31);
    float edgeR = baseR * (0.70 + 0.55 * edgeNoise);

    // Blob body: opaque inside, soft alpha falloff at the edge.
    float blob = 1.0 - smoothstep(edgeR - 0.05, edgeR + 0.035, r);

    // Drips: per-column noise-delayed vertical runs below the blob, growing
    // with uProgress so paint appears to run down after the impact.
    float dripAmt = smoothstep(0.16, 0.95, uProgress);
    float drip = 0.0;
    if (p.y < 0.1) {
      float colF = (p.x + 1.0) * 3.0;
      float col = floor(colF);
      float colN = hash11(col * 12.9898 + uSeed * 78.233);
      float hasDrip = step(0.45, colN);
      float delay = 0.2 + 0.5 * fract(colN * 7.13);
      float local = smoothstep(delay, delay + 0.5, dripAmt);
      float dripLen = hasDrip * local * (0.15 + 0.45 * fract(colN * 3.71));
      float colCenter = (col + 0.5) / 3.0 - 1.0;
      float w = 0.06 + 0.03 * fract(colN * 5.3);
      float dx = abs(p.x - colCenter);
      float topY = -edgeR * 0.5;
      float botY = topY - dripLen;
      // 0 at the drip tip, 1 at the top; the tip tapers to a hanging bead.
      float tipT = clamp((p.y - botY) / max(0.001, topY - botY), 0.0, 1.0);
      float effW = w * (0.35 + 0.65 * tipT);
      float horiz = 1.0 - smoothstep(effW * 0.3, effW, dx);
      float vTop = 1.0 - smoothstep(topY - 0.03, topY + 0.05, p.y);
      float vBot = smoothstep(botY - 0.02, botY + 0.02, p.y);
      drip = horiz * vTop * vBot * hasDrip;
    }

    float alpha = max(blob, drip * 0.95);

    // Base color; misses become a dark desaturated scorch.
    vec3 col = uColor;
    if (uMiss > 0.5) {
      float lum = dot(col, vec3(0.299, 0.587, 0.114));
      col = mix(vec3(lum), vec3(0.13, 0.14, 0.17), 0.9);
    }

    // Wet-gloss highlight near the center that fades as the splat dries.
    float wet = uGloss * (1.0 - smoothstep(0.0, 0.85, uProgress));
    vec2 hp = p - vec2(-0.10, 0.12);
    float hl = (1.0 - smoothstep(0.0, 0.26, length(hp))) * wet;
    hl *= 0.85 + 0.15 * sin(uTime * 6.0 + uSeed * 10.0);
    col = mix(col, vec3(1.0), hl * 0.5);

    // Gentle inner shading for a little depth (brighter center, darker edge).
    col *= 0.82 + 0.18 * (1.0 - smoothstep(edgeR * 0.35, edgeR, r));

    if (alpha < 0.012) discard;
    gl_FragColor = vec4(col, alpha * 0.94);
  }
`;

/** Shared splat quad geometry (1.6 x 1.6 world units). Created once per scene. */
export function createSplatGeometry(): THREE.PlaneGeometry {
  return new THREE.PlaneGeometry(1.6, 1.6);
}

/** Build a unique ShaderMaterial for one splat impact. */
export function createSplatMaterial(color: number, seed: number, miss: boolean): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: new THREE.Color(color) },
      uProgress: { value: 0 },
      uTime: { value: 0 },
      uSeed: { value: seed },
      uGloss: { value: miss ? 0 : 1 },
      uMiss: { value: miss ? 1 : 0 },
    },
    vertexShader: SPLAT_VERTEX_SHADER,
    fragmentShader: SPLAT_FRAGMENT_SHADER,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
}