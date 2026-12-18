import { Injectable, NgZone, OnDestroy } from '@angular/core';
import * as THREE from 'three';
import { Subject } from 'rxjs';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass';
import { GammaCorrectionShader } from 'three/examples/jsm/shaders/GammaCorrectionShader';
import { ParticlePools } from '../three/particle-pools';
import { createSplatGeometry, createSplatMaterial } from '../three/splat-shader';
import { LEVELS, LevelDef } from '../models/level.types';
import { AudioService } from './audio.service';

/** One target mesh material with its authored opacity, snapshotted for fades. */
interface FadeMeshEntry {
  mat: THREE.MeshBasicMaterial;
  baseOpacity: number;
}

/** Axis-aligned region a target can occupy, used for non-overlap placement.
 *  Drifting targets sweep their whole box; static targets use a point box. */
interface Envelope {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  /** Effective footprint radius (halo + tick extent + margin). */
  eff: number;
}

/** One target on the back wall: layered ring group + hit/motion/fade state. */
interface TargetInstance {
  group: THREE.Group;
  ring: THREE.Mesh;
  halo: THREE.Mesh;
  bullseye: THREE.Mesh;
  ringOriginalColor: THREE.Color;
  ringBaseColor: THREE.Color;
  centerX: number;
  centerY: number;
  outerRadius: number;
  hitFlashProgress: number;
  /** Every target material with its base opacity, for fade-multiplier writes. */
  fadeMeshes: FadeMeshEntry[];
  /** Region this target occupies (base ± drift amplitudes, wall-clamped). */
  envelope: Envelope;
  /** Sinusoidal drift; centerX/centerY follow the computed position. */
  motion?: {
    baseX: number;
    baseY: number;
    ampX: number;
    ampY: number;
    speedX: number;
    speedY: number;
    phaseX: number;
    phaseY: number;
  };
  /** Rigid-carousel orbit around the back-wall center (0,0), mutually
   *  exclusive with motion; centerX/centerY follow the computed position. */
  orbit?: {
    radius: number;
    omega: number;
    phase: number;
  };
  /** Fade blink cycle; only fully shown targets are hittable. */
  fade?: {
    phase: 'shown' | 'hiding' | 'hidden' | 'showing';
    since: number; // performance.now() ms at the start of the current phase
  };
}

/** One planned target before mesh build: spot, size, and optional motion/fade.
 *  `dirty` marks placements that fell back (shrunk radius or overlap risk). */
interface PlannedTarget {
  radius: number;
  x: number;
  y: number;
  motion?: TargetInstance['motion'];
  orbit?: TargetInstance['orbit'];
  fade?: TargetInstance['fade'];
  dirty: boolean;
}

/** Transient 3D letter flyby shown at the start of each level.
 *  Each letter is a separate mesh that flies in from the camera side, settles
 *  into its slot (staggered left to right), then flies back out toward the
 *  camera while fading. Letters carry individual colors. */
interface LevelIntro {
  group: THREE.Group;
  letters: {
    mesh: THREE.Mesh;
    material: THREE.MeshPhysicalMaterial;
    delay: number; // ms before the fly-in starts
    outDelay: number; // ms after the settle phase before the fly-out starts
    spinX: number; // random tumble applied during the fly-out
    spinY: number;
  }[];
  start: number; // performance.now() ms
  letterDuration: number; // ms each letter takes to fly in
  hold: number; // ms the settled text stays visible
  outDuration: number; // ms each letter takes to fly out
  total: number; // ms until the whole flyby disposes
}

interface VelocityTracker {
  positions: { x: number; y: number; z: number; time: number }[];
  maxSamples: number;
}

interface BallPhysics {
  velocityX: number;
  velocityY: number;
  velocityZ: number;
  isFlying: boolean;
}

/** A single shader-driven splat quad living on the back wall. */
interface SplatEntry {
  mesh: THREE.Mesh;
  material: THREE.ShaderMaterial;
  age: number;
  settled: boolean;
  miss: boolean;
}

/** Transient expanding ring shown at each impact. Geometry is shared. */
interface ImpactRing {
  mesh: THREE.Mesh;
  age: number;
  duration: number;
}

/** Screen-space score popup emitted when the ball impacts the wall.
 *  Coordinates are normalized (0..1) relative to the scene canvas; the listener
 *  supplies the points/multiplier text from its own streak state. */
export interface ScorePopup {
  x: number;
  y: number;
  color: number;
  bullseye: boolean;
}

@Injectable({ providedIn: 'root' })
export class ThreeJsService implements OnDestroy {
  private renderer?: THREE.WebGLRenderer;
  private scene?: THREE.Scene;
  private camera?: THREE.PerspectiveCamera;
  // Canvas the live renderer is attached to; lets init() skip a full
  // dispose/rebuild when called repeatedly on the same canvas.
  private canvas?: HTMLCanvasElement;
  private animationId?: number;
  private ball?: THREE.Mesh;
  private cube?: THREE.Mesh;
  private splats: SplatEntry[] = [];
  private impactRings: ImpactRing[] = [];
  private resizeObserver?: ResizeObserver;
  // Bound splat groups so long sessions cannot grow the scene without limit
  private readonly MAX_SPLATS = 24;
  private splatGeometry?: THREE.PlaneGeometry;
  private impactRingGeometry?: THREE.RingGeometry;
  private pools?: ParticlePools;
  private targets: TargetInstance[] = [];
  // Single active-fader scheduler: at most one fading target blinks at a time.
  // activeFade is the fader currently mid-cycle; lastCompletedFade is excluded
  // from the next pick (when >=2 faders exist) to avoid immediate repeats.
  private activeFade: TargetInstance | null = null;
  private lastCompletedFade: TargetInstance | null = null;
  private floorGrid?: THREE.GridHelper;

  // Post-processing
  private composer?: EffectComposer;
  private bloomPass?: UnrealBloomPass;
  private bloomDisabled = false;
  // Set once the sustained-low-FPS guard disables bloom; keeps it off permanently.
  private bloomAutoDegraded = false;

  // Impact juice / FX state
  private trauma = 0;
  private shakeTime = 0;
  private readonly cameraBase = new THREE.Vector3(0, 0, 3);
  private timeScale = 1;
  private hitStopHold = 0;
  private hitStopRamp = 0;
  private deformAxis = 2;
  private deformAmount = 0;
  private deformDecay = 0;
  private streak = 0;
  private readonly goldColor = new THREE.Color(0xffd24a);
  private readonly flashColor = new THREE.Color(0x66ff88);
  private scratchColor = new THREE.Color();

  // 3D letter flyby state
  private font?: any; // parsed THREE.Font (untyped in @types/three 0.182)
  private fontLoad?: Promise<any>;
  private introToken = 0;
  private intro?: LevelIntro;
  private readonly INTRO_SIZE = 0.38; // letter glyph size (scene units)
  private readonly INTRO_START_Z = 1.3; // letter offset toward the camera at launch/exit
  private readonly INTRO_LETTER_DURATION = 700; // ms per letter fly-in
  private readonly INTRO_STAGGER = 90; // ms between letter launches
  private readonly INTRO_HOLD = 600; // ms the settled text stays visible
  private readonly INTRO_OUT_DURATION = 600; // ms per letter fly-out

  // Ball trail
  private trail?: THREE.Points;
  private trailPosAttr?: THREE.BufferAttribute;
  private trailColAttr?: THREE.BufferAttribute;
  private readonly trailPos = new Float32Array(24 * 3);
  private readonly trailCol = new Float32Array(24 * 3);
  private trailHistory: { x: number; y: number; z: number }[] = [];
  private readonly TRAIL_MAX = 24;

  // Ambient dust motes
  private dust?: THREE.Points;
  private dustPosAttr?: THREE.BufferAttribute;
  private readonly dustPos = new Float32Array(250 * 3);
  private readonly dustVel = new Float32Array(250 * 3);
  private readonly DUST_COUNT = 250;

  // Game-over mood (fog/background tint)
  private readonly moodColor = ThreeJsService.toLinearColor(0x070a14);
  private readonly gameOverColor = ThreeJsService.toLinearColor(0x2a0a10);

  // outputEncoding=sRGB re-encodes colors on output, so dark hex tints must be
  // stored pre-inverted (linear) to render as the intended deep navy.
  private static toLinearColor(hex: number): THREE.Color {
    const c = new THREE.Color(hex);
    const lin = (v: number): number => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
    return new THREE.Color(lin(c.r), lin(c.g), lin(c.b));
  }
  private moodTarget = 0; // 0 = normal, 1 = game over
  private moodCurrent = 0;

  // Hit flash duration (per-target progress lives on TargetInstance)
  private readonly hitFlashDuration = 0.5; // seconds (approx, frame-based)
  private hitLight?: THREE.PointLight;
  private hitLightLife = 0;
  readonly targetHit$ = new Subject<{ bullseye: boolean }>();
  readonly targetMiss$ = new Subject<void>();
  readonly ballGrabbed$ = new Subject<void>();
  readonly ballThrown$ = new Subject<void>();
  readonly scorePopup$ = new Subject<ScorePopup>();
  readonly streak$ = new Subject<number>();
  private currentBallColor = 0xff3366;
  private ballDissolving = false;
  private dissolveProgress = 0;

  // Ball colors - vibrant paint colors
  private readonly BALL_COLORS = [
    0xff3366, // pink
    0x33ff66, // green
    0x3366ff, // blue
    0xffff33, // yellow
    0xff6633, // orange
    0x33ffff, // cyan
    0xff33ff, // magenta
    0x66ff33, // lime
  ];

  // Depth→scene-Z mapping: hand 1.05 m from camera → near (1.8), 0.45 m → far (-1.2).
  // Narrow band = high sensitivity: small hand movements produce visible Z motion.
  // DEPTH_NEAR_Z stays ~1.2 units in front of the camera (z = 3) so natural
  // perspective can't blow the ball up or clip it against the near plane.
  private readonly DEPTH_NEAR_M = 0.45;
  private readonly DEPTH_FAR_M = 1.05;
  private readonly DEPTH_NEAR_Z = 1.8;
  private readonly DEPTH_FAR_Z = -1.2;
  // Normalized depth whose mapped scene Z equals the old spawn position (z = 1.5)
  private readonly BALL_SPAWN_NORM_Z = (this.DEPTH_NEAR_Z - 1.5) / (this.DEPTH_NEAR_Z - this.DEPTH_FAR_Z);

  // Ball grab state
  private ballGrabbed = false;
  private ballNormalizedX = 0.5; // Start center X
  private ballNormalizedY = 0.7; // Lower value for bottom, but visible
  private ballNormalizedZ = this.BALL_SPAWN_NORM_Z; // Normalized depth 0 (near) .. 1 (far); spawn value maps to z = 1.5

  // Velocity tracking for throw mechanics (ball's scene-space positions while grabbed)
  private velocityTracker: VelocityTracker = {
    positions: [],
    maxSamples: 10, // Track last 10 samples for velocity calculation
  };
  // Consecutive non-GRAB frames while grabbed; a throw only fires at >= 2 so
  // single-frame classifier flicker can't release the ball accidentally.
  private nonGrabFrames = 0;

  // Ball physics state
  private ballPhysics: BallPhysics = {
    velocityX: 0,
    velocityY: 0,
    velocityZ: 0,
    isFlying: false,
  };

  // Physics constants
  private readonly THROW_SCALE = 1.0; // Scene-space velocity is already in units/frame
  private readonly THROW_SPEED_CUT = 1.0; // Full release velocity (no slowdown)
  private readonly MAX_THROW_SPEED = 0.32; // Per-axis cap, units/frame
  private readonly DAMPING = 0.995; // Velocity damping per frame (matches Z so ball keeps thrown direction)
  private readonly DAMPING_Z = 0.995; // Less damping on Z to ensure ball reaches back wall
  private readonly GRAVITY = 0.0004; // Weaker gravity for floatier arcs
  private readonly MIN_VELOCITY = 0.001; // Stop threshold
  private readonly MIN_Z_VELOCITY = -0.06; // Minimum Z velocity to ensure ball reaches back wall
  // Forward-assist ramp rate: Z velocity accelerates gently toward MIN_Z_VELOCITY
  // instead of snapping, so a released ball keeps its natural initial motion.
  private readonly FORWARD_ASSIST_ACCEL = 0.006;
  private readonly BACK_WALL_Z = -4.5; // Z position of back wall (inside the box)
  private readonly FRONT_WALL_Z = 4.5; // Z position of front wall
  private readonly SIDE_WALL_X = 2.8; // X boundary
  private readonly TOP_WALL_Y = 2.0; // Y top boundary
  private readonly BOTTOM_WALL_Y = -5.0; // Y bottom boundary
  private readonly BALL_RADIUS = 0.3; // Smaller ball

  // Target size/spacing rules for levels 2-5
  private readonly TARGET_MIN_RADIUS = 0.6; // Never tiny
  private readonly TARGET_MAX_RADIUS = 1.05; // Varied, still below level 1's 1.4
  private readonly TARGET_MIN_SIZE_DELTA = 0.12; // Visible size difference within a level
  private readonly TARGET_GAP_MARGIN = 0.1; // Extra clearance between envelopes

  // Fade blink cycle (ms): shown -> hiding -> hidden -> showing -> shown
  private readonly FADE_SHOWN_MS = 3500;
  private readonly FADE_TRANSITION_MS = 450;
  private readonly FADE_HIDDEN_MS = 1000;
  private readonly FADE_MIN_SCALE = 0.85; // Group shrink at full fade-out

  // Play area for target placement and drift clamping (levels 2-5). Wide
  // enough for three mutually-separated envelopes to fit with margin, while
  // staying inside the visible room and the ball's reachable area.
  private readonly TARGET_AREA_X = 2.5;
  private readonly TARGET_AREA_Y = 1.4;

  // Drift amplitude range sampled per drifting target.
  private readonly DRIFT_AMP_MIN_X = 0.3;
  private readonly DRIFT_AMP_MAX_X = 0.45;
  private readonly DRIFT_AMP_MIN_Y = 0.15;
  private readonly DRIFT_AMP_MAX_Y = 0.24;

  // Level 5 rigid-carousel orbit: shared angular speed, fixed 120° spacing,
  // random global phase and direction per setupLevel. Orbit radii stay inside
  // the ball-reachable zone (orbit apex ~= TOP_WALL_Y - BALL_RADIUS).
  private readonly ORBIT_SPEED = 0.3;
  private readonly ORBIT_R_MIN = 1.6;
  private readonly ORBIT_R_MAX = 1.7;
  // Size cap keeps the worst-case 120° chord (1.6*sqrt(3)) clear of two of
  // the largest effective footprints.
  private readonly ORBIT_SIZE_MIN = 0.6;
  private readonly ORBIT_SIZE_MAX = 0.95;

  // Whole-layout retries until every target places cleanly (no shrink, no
  // overlap risk); falls back to the least-dirty attempt when exhausted.
  private readonly LAYOUT_RESTARTS = 24;

  constructor(
    private readonly zone: NgZone,
    private readonly audio: AudioService,
  ) {}

  init(canvas: HTMLCanvasElement): void {
    // If a renderer is already live on this canvas, skip dispose/rebuild:
    // a second init() would recompile every shader right when tracking starts.
    if (this.renderer && this.canvas === canvas) {
      return;
    }

    this.dispose();
    this.canvas = canvas;

    const width = canvas.clientWidth;
    const height = canvas.clientHeight;

    const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false });
    renderer.setSize(width, height, false);
    // Cap DPR so the bloom/post chain fillrate stays sane on Retina displays
    // (2x DPR = 4x pixels for every pass). 1.5 is visually near-lossless here.
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
    // three@0.128 exposes outputEncoding while the installed type package uses the newer API.
    (renderer as any).outputEncoding = (THREE as any).sRGBEncoding;

    const scene = new THREE.Scene();
    scene.background = ThreeJsService.toLinearColor(0x070a14);
    scene.fog = new THREE.FogExp2(0x070a14, 0.055);
    scene.fog.color = ThreeJsService.toLinearColor(0x070a14);
      // Make scene available to helper methods before further setup
      this.scene = scene;

    const camera = new THREE.PerspectiveCamera(90, width / height, 0.1, 1000);
    camera.position.set(0, 0, 3); // Moved back to see more of the room

    // Assign renderer and camera early so helpers can compute pixel-to-world sizes
    this.renderer = renderer;
    this.camera = camera;

    // Ambient light for overall illumination
    const ambientLight = new THREE.AmbientLight(0x9eb5ff, 0.72);
    scene.add(ambientLight);

    // Point light at center
    const pointLight = new THREE.PointLight(0x55f7de, 2.1, 24);
    pointLight.position.set(-2.5, 1.5, 2);
    scene.add(pointLight);
    const paintLight = new THREE.PointLight(0xff4e78, 1.5, 18);
    paintLight.position.set(2.4, -0.5, -1.5);
    scene.add(paintLight);

    // Create the inside-of-cube room
    this.createRoom(scene);

    // Create the red ball
    this.createBall(scene);

    // Create the target set for level 1 (after renderer & camera assigned)
    this.setupLevel(1);

    // Shared impact resources + particle pools
    this.splatGeometry = createSplatGeometry();
    this.impactRingGeometry = new THREE.RingGeometry(0.06, 0.105, 40);
    this.pools = new ParticlePools(scene, { floorY: this.BOTTOM_WALL_Y, backWallZ: this.BACK_WALL_Z });
    this.buildTrail();
    this.buildDust();

    // Post-processing: bloom -> vignette -> gamma -> dither (0.128 has no OutputPass)
    this.setupPostProcessing(width, height);

    // Precompile scene shaders up front so the first live frames don't stall
    // the rAF loop compiling the heavy materials lazily.
    renderer.compile(scene, camera);

    this.attachResizeObserver(canvas);
  }

  /** Build the bloom + vignette + gamma + dither pipeline for the renderer. */
  private setupPostProcessing(width: number, height: number): void {
    if (!this.renderer || !this.scene || !this.camera) return;

    const composer = new EffectComposer(this.renderer);
    const hdr = this.supportsHalfFloatTargets();
    if (hdr) this.upgradeComposerBuffers(composer);
    composer.addPass(new RenderPass(this.scene, this.camera));

    // 8-bit buffers clamped HDR before bloom; half-float buffers preserve it.
    // Clamp here so bloom thresholds and halo brightness stay as tuned.
    if (hdr) {
      const clamp = new ShaderPass({
        uniforms: {
          tDiffuse: { value: null },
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
          varying vec2 vUv;
          void main() {
            vec4 color = texture2D(tDiffuse, vUv);
            color.rgb = clamp(color.rgb, 0.0, 1.0);
            gl_FragColor = color;
          }
        `,
      });
      composer.addPass(clamp);
    }

    // UnrealBloomPass halves its input resolution internally (bright pass + mip
    // chain), so passing the full canvas size yields a half-res bloom that keeps
    // the cost sane while MediaPipe shares the frame budget.
    const bloom = new UnrealBloomPass(
      new THREE.Vector2(Math.max(1, width), Math.max(1, height)),
      0.9,
      0.4,
      0.85,
    );
    if (hdr) this.upgradeBloomTargets(bloom);
    composer.addPass(bloom);
    this.bloomPass = bloom;
    // Honor a prior auto-degrade across re-init so a slow machine doesn't
    // get bloom back on every restart.
    bloom.enabled = !this.bloomAutoDegraded;
    this.bloomDisabled = this.bloomAutoDegraded;

    const vignette = new ShaderPass({
      uniforms: {
        tDiffuse: { value: null },
        uDarkness: { value: 0.65 },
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
        uniform float uDarkness;
        varying vec2 vUv;
        void main() {
          vec4 color = texture2D(tDiffuse, vUv);
          vec2 p = (vUv - 0.5) * 2.0;
          float d = length(p);
          float vig = smoothstep(1.45, 0.35, d);
          color.rgb *= mix(1.0 - uDarkness, 1.0, vig);
          gl_FragColor = color;
        }
      `,
    });
    composer.addPass(vignette);

    const gamma = new ShaderPass(GammaCorrectionShader);
    composer.addPass(gamma);

    // Dither on the final 8-bit write: breaks up residual gradient banding
    // without visible animated grain (static interleaved-gradient noise).
    const dither = new ShaderPass({
      uniforms: {
        tDiffuse: { value: null },
        uAmp: { value: 2.0 / 255.0 },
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
        uniform float uAmp;
        varying vec2 vUv;
        void main() {
          vec4 color = texture2D(tDiffuse, vUv);
          float n = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
          color.rgb += (n - 0.5) * uAmp;
          gl_FragColor = color;
        }
      `,
    });
    composer.addPass(dither);

    this.composer = composer;
  }

  /** Half-float render targets are renderable on WebGL2 with EXT_color_buffer_half_float or _float. */
  private supportsHalfFloatTargets(): boolean {
    if (!this.renderer || !this.renderer.capabilities.isWebGL2) return false;
    const gl = this.renderer.getContext();
    return !!(
      gl.getExtension('EXT_color_buffer_half_float') ||
      gl.getExtension('EXT_color_buffer_float')
    );
  }

  /** Swap the composer's 8-bit buffers for half-float ones: dark linear wall values only occupy a handful of 8-bit code values, so the light gradient quantizes into wide visible rings before gamma runs. Half-float keeps it continuous until the final dithered 8-bit canvas write. */
  private upgradeComposerBuffers(composer: EffectComposer): void {
    const toHalfFloat = (source: THREE.WebGLRenderTarget): THREE.WebGLRenderTarget => {
      const target = new THREE.WebGLRenderTarget(source.width, source.height, {
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        format: THREE.RGBAFormat,
        type: THREE.HalfFloatType,
      });
      target.texture.name = source.texture.name;
      source.dispose();
      return target;
    };
    composer.renderTarget1 = toHalfFloat(composer.renderTarget1);
    composer.renderTarget2 = toHalfFloat(composer.renderTarget2);
    composer.writeBuffer = composer.renderTarget1;
    composer.readBuffer = composer.renderTarget2;
  }

  /** Recreate UnrealBloomPass's 8-bit bright pass and mip chain as half-float so the halo gradient stays continuous. */
  private upgradeBloomTargets(bloom: UnrealBloomPass): void {
    const toHalfFloat = (target: THREE.WebGLRenderTarget): THREE.WebGLRenderTarget => {
      const next = new THREE.WebGLRenderTarget(target.width, target.height, {
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        format: THREE.RGBAFormat,
        type: THREE.HalfFloatType,
      });
      next.texture.name = target.texture.name;
      next.texture.generateMipmaps = false;
      target.dispose();
      return next;
    };
    bloom.renderTargetBright = toHalfFloat(bloom.renderTargetBright);
    bloom.renderTargetsHorizontal = bloom.renderTargetsHorizontal.map(toHalfFloat);
    bloom.renderTargetsVertical = bloom.renderTargetsVertical.map(toHalfFloat);
  }

  /** Keep renderer/camera in sync with the canvas layout size. */
  private attachResizeObserver(canvas: HTMLCanvasElement): void {
    this.resizeObserver?.disconnect();
    this.resizeObserver = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      const width = Math.round(entry?.contentRect.width ?? canvas.clientWidth);
      const height = Math.round(entry?.contentRect.height ?? canvas.clientHeight);
      // Skip unsized layouts (0x0); the next observation fires once they settle
      if (width === 0 || height === 0) return;
      this.resize(width, height);
    });
    this.resizeObserver.observe(canvas);
  }

  private createRoom(scene: THREE.Scene): void {
    // Room box and floor grid are unified: the grid's outer square is exactly
    // the box's bottom square, and the box rises to y=5 for a tall room. The
    // camera looks through y=0, keeping the target centered on screen.
    const width = 10;
    const floorY = this.BOTTOM_WALL_Y - 0.03;
    const topY = 5;
    const height = topY - floorY;
    const midY = (topY + floorY) / 2;

    // Add edge lines for the room (same extents as the floor grid)
    const edges = new THREE.EdgesGeometry(new THREE.BoxGeometry(width, height, width));
    const lineMaterial = new THREE.LineBasicMaterial({ color: 0x5eead4, opacity: 0.12, transparent: true });
    const wireframe = new THREE.LineSegments(edges, lineMaterial);
    wireframe.position.y = midY;
    scene.add(wireframe);

    // The play-space floor gives throws a sense of depth without adding heavy textures.
    const floorGrid = new THREE.GridHelper(width, 20, 0x1c4258, 0x1c4258);
    floorGrid.position.set(0, floorY, 0);
    const gridMaterial = floorGrid.material as THREE.LineBasicMaterial;
    gridMaterial.transparent = true;
    gridMaterial.opacity = 0.38;
    scene.add(floorGrid);
    this.floorGrid = floorGrid;
  }

  /** Build one layered circular target (ring + halo + disc + bullseye + ticks) at (x, y). */
  private buildTarget(radius: number, x: number, y: number): TargetInstance | undefined {
    if (!this.scene) return undefined;

    // Create a group to contain ring + center
    const group = new THREE.Group();

    // Compute ring thickness so it visually appears ~3px on screen.
    let thicknessWorld = 0.02; // fallback thickness in world units
    try {
      if (this.camera && this.renderer) {
        const canvasPixelHeight = this.renderer.domElement.clientHeight || window.innerHeight;
        const cameraFovRad = (this.camera.fov * Math.PI) / 180;
        const distance = Math.abs((this.camera.position.z) - this.BACK_WALL_Z);
        const viewHeightAtDistance = 2 * distance * Math.tan(cameraFovRad / 2);
        const pixelsPerUnit = canvasPixelHeight / viewHeightAtDistance;
        thicknessWorld = 3 / pixelsPerUnit; // 3 px -> world units
      }
    } catch (e) {
      // ignore and use fallback
    }

    const outerRadius = radius;
    const innerRadius = Math.max(0.001, outerRadius - thicknessWorld);
    const ringGeom = new THREE.RingGeometry(innerRadius, outerRadius, 128);
    // Layered target: a soft backplate, scanning ring, and radial ticks.
    const haloGeom = new THREE.CircleGeometry(outerRadius * 1.22, 64);
    const haloMat = new THREE.MeshBasicMaterial({ color: 0x55f7de, transparent: true, opacity: 0.08, side: THREE.DoubleSide });
    const halo = new THREE.Mesh(haloGeom, haloMat);
    halo.position.z = -0.008;
    group.add(halo);

    const discGeom = new THREE.CircleGeometry(innerRadius * 0.82, 64);
    const discMat = new THREE.MeshBasicMaterial({ color: 0x142a39, transparent: true, opacity: 0.78, side: THREE.DoubleSide });
    const disc = new THREE.Mesh(discGeom, discMat);
    disc.position.z = 0.002;
    group.add(disc);

    // Center bullseye dot — the precise scoring point, gently pulsing.
    const bullGeom = new THREE.CircleGeometry(Math.max(0.05, outerRadius * 0.13), 32);
    const bullMat = new THREE.MeshBasicMaterial({ color: 0xd9ff50, transparent: true, opacity: 0.92, side: THREE.DoubleSide });
    const bullseye = new THREE.Mesh(bullGeom, bullMat);
    bullseye.position.z = 0.006;
    group.add(bullseye);

    const ringMat = new THREE.MeshBasicMaterial({ color: 0x33ff66, transparent: true, opacity: 0.95, side: THREE.DoubleSide });
    const ring = new THREE.Mesh(ringGeom, ringMat);
    group.add(ring);
    const ringOriginalColor = (ring.material as THREE.MeshBasicMaterial).color.clone();

    for (let i = 0; i < 12; i++) {
      const angle = (i / 12) * Math.PI * 2;
      const tick = new THREE.Mesh(
        new THREE.PlaneGeometry(i % 3 === 0 ? 0.052 : 0.025, i % 3 === 0 ? 0.22 : 0.12),
        new THREE.MeshBasicMaterial({ color: i % 3 === 0 ? 0xd9ff50 : 0x55f7de, transparent: true, opacity: 0.72, side: THREE.DoubleSide }),
      );
      const tickDistance = outerRadius + 0.17;
      tick.position.set(Math.cos(angle) * tickDistance, Math.sin(angle) * tickDistance, 0.004);
      tick.rotation.z = -angle + Math.PI / 2;
      group.add(tick);
    }

    // Position group on the back wall
    group.position.set(x, y, this.BACK_WALL_Z + 0.01);
    group.rotation.set(0, 0, 0);

    // Slightly increase renderOrder to ensure visibility over wall texture
    group.traverse((c) => { if ((c as any).renderOrder !== undefined) (c as any).renderOrder = 10; });

    this.scene.add(group);

    // Snapshot every material's authored opacity so fade transitions can
    // multiply all of them (halo, disc, bullseye, ring, and each tick).
    const fadeMeshes: FadeMeshEntry[] = [];
    group.traverse((c) => {
      if (c instanceof THREE.Mesh && c.material instanceof THREE.MeshBasicMaterial) {
        fadeMeshes.push({ mat: c.material, baseOpacity: c.material.opacity });
      }
    });

    return {
      group,
      ring,
      halo,
      bullseye,
      ringOriginalColor,
      ringBaseColor: ringOriginalColor.clone(),
      centerX: x,
      centerY: y,
      outerRadius,
      hitFlashProgress: 0,
      fadeMeshes,
      envelope: this.makeEnvelope(x, y, outerRadius, 0, 0),
    };
  }

  /** Slow sinusoidal drift parameters for a target based at (baseX, baseY). */
  private makeMotion(baseX: number, baseY: number, ampX: number, ampY: number): TargetInstance['motion'] {
    return {
      baseX,
      baseY,
      ampX,
      ampY,
      speedX: 0.25,
      speedY: 0.18,
      phaseX: Math.random() * Math.PI * 2,
      phaseY: Math.random() * Math.PI * 2,
    };
  }

  /** Effective footprint radius: halo (r * 1.22) or tick extent (r + 0.28), plus margin. */
  private effectiveRadius(r: number): number {
    return Math.max(r * 1.22, r + 0.28) + 0.05;
  }

  /** Region a target at (x, y) can occupy. Drift boxes are clamped to the
   *  same play-area bounds the update loop applies, so envelopes match the
   *  actual swept region exactly and can never invert. */
  private makeEnvelope(x: number, y: number, radius: number, ampX: number, ampY: number): Envelope {
    const eff = this.effectiveRadius(radius);
    if (ampX <= 0 && ampY <= 0) {
      return { minX: x, maxX: x, minY: y, maxY: y, eff };
    }
    const clamp = (v: number, lim: number): number => Math.max(-lim, Math.min(lim, v));
    return {
      minX: clamp(x - ampX, this.TARGET_AREA_X),
      maxX: clamp(x + ampX, this.TARGET_AREA_X),
      minY: clamp(y - ampY, this.TARGET_AREA_Y),
      maxY: clamp(y + ampY, this.TARGET_AREA_Y),
      eff,
    };
  }

  /** Minimum distance between two envelope boxes (axis gaps combined via sqrt). */
  private envelopeGap(a: Envelope, b: Envelope): number {
    const dx = Math.max(0, Math.max(a.minX - b.maxX, b.minX - a.maxX));
    const dy = Math.max(0, Math.max(a.minY - b.maxY, b.minY - a.maxY));
    return Math.hypot(dx, dy);
  }

  /** True when a candidate envelope clears every placed envelope by the margin. */
  private spotValid(candidate: Envelope, placed: Envelope[]): boolean {
    return placed.every(
      (p) => this.envelopeGap(candidate, p) >= candidate.eff + p.eff + this.TARGET_GAP_MARGIN,
    );
  }

  /** Total envelope overlap a candidate would cause (0 = fully clear). */
  private spotViolation(candidate: Envelope, placed: Envelope[]): number {
    let violation = 0;
    for (const p of placed) {
      violation += Math.max(0, candidate.eff + p.eff + this.TARGET_GAP_MARGIN - this.envelopeGap(candidate, p));
    }
    return violation;
  }

  /**
   * k radii in [min, max] (defaults TARGET_MIN_RADIUS..TARGET_MAX_RADIUS),
   * pairwise at least TARGET_MIN_SIZE_DELTA apart. Built from gaps (each
   * >= delta, summing to <= range width) so the delta holds by construction;
   * order is shuffled.
   */
  private sampleRadii(k: number, min = this.TARGET_MIN_RADIUS, max = this.TARGET_MAX_RADIUS): number[] {
    const delta = this.TARGET_MIN_SIZE_DELTA;
    const width = max - min;
    if (width < (k - 1) * delta) {
      // Range too narrow for k separated radii: spread evenly (degraded delta).
      return Array.from({ length: k }, (_, i) => min + (width * i) / Math.max(1, k - 1));
    }
    let remaining = width;
    const gaps: number[] = [];
    for (let i = 0; i < k - 1; i++) {
      const left = k - 1 - i;
      const hi = remaining - left * delta;
      const gap = delta + Math.random() * Math.max(0, hi - delta);
      gaps.push(gap);
      remaining -= gap;
    }
    let base = min + Math.random() * Math.max(0, remaining);
    const radii = [base];
    for (const g of gaps) {
      base += g;
      radii.push(base);
    }
    for (let i = radii.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [radii[i], radii[j]] = [radii[j], radii[i]];
    }
    return radii;
  }

  /**
   * Back-wall spot for a radius-sized, optionally drifting target whose envelope
   * must clear every placed envelope within (boundX, boundY). Rejection sampling
   * (capped at 60), then a coarse 7x5 grid, then 15% radius-shrink steps down to
   * 0.5; if nothing fits, returns the least-overlapping grid spot with
   * `failed: true`. Always terminates and returns. With `fixedRadius`, the
   * shrink ladder is skipped (the caller cannot resize).
   */
  private findSpot(
    radius: number,
    ampX: number,
    ampY: number,
    placed: Envelope[],
    fixedRadius = false,
    boundX = this.TARGET_AREA_X,
    boundY = this.TARGET_AREA_Y,
  ): { x: number; y: number; radius: number; shrunk: boolean; failed: boolean } {
    let r = radius;
    let shrunk = false;
    for (;;) {
      for (let attempt = 0; attempt < 60; attempt++) {
        const x = (Math.random() * 2 - 1) * boundX;
        const y = (Math.random() * 2 - 1) * boundY;
        if (this.spotValid(this.makeEnvelope(x, y, r, ampX, ampY), placed)) {
          return { x, y, radius: r, shrunk, failed: false };
        }
      }
      for (let gx = 0; gx < 7; gx++) {
        for (let gy = 0; gy < 5; gy++) {
          const x = -boundX + (2 * boundX * gx) / 6;
          const y = -boundY + (2 * boundY * gy) / 4;
          if (this.spotValid(this.makeEnvelope(x, y, r, ampX, ampY), placed)) {
            return { x, y, radius: r, shrunk, failed: false };
          }
        }
      }

      if (fixedRadius || r <= 0.5 + 1e-6) break;
      r = Math.max(0.5, r * 0.85);
      shrunk = true;
    }

    // Give up on a fully clear slot: pick the grid spot with the least overlap.
    let bestX = 0;
    let bestY = 0;
    let bestViolation = Infinity;
    for (let gx = 0; gx < 7; gx++) {
      for (let gy = 0; gy < 5; gy++) {
        const x = -boundX + (2 * boundX * gx) / 6;
        const y = -boundY + (2 * boundY * gy) / 4;
        const violation = this.spotViolation(this.makeEnvelope(x, y, r, ampX, ampY), placed);
        if (violation < bestViolation) {
          bestViolation = violation;
          bestX = x;
          bestY = y;
        }
      }
    }
    return { x: bestX, y: bestY, radius: r, shrunk, failed: true };
  }

  /** Rebuild the target set for a level. Called on level start and round start. */
  setupLevel(levelId: number): void {
    if (!this.scene) return;
    this.disposeTargets();

    const def = LEVELS.find((l) => l.id === levelId) ?? LEVELS[0];
    // Back wall available width (scene units) = 2 * SIDE_WALL_X
    const backWidth = this.SIDE_WALL_X * 2;
    const level1Radius = (backWidth * 0.5) / 2; // 1/2 of back wall width

    const add = (
      radius: number,
      x: number,
      y: number,
      motion?: TargetInstance['motion'],
      fade?: TargetInstance['fade'],
      orbit?: TargetInstance['orbit'],
    ): TargetInstance | undefined => {
      const t = this.buildTarget(radius, x, y);
      if (!t) return undefined;
      if (motion) {
        t.motion = motion;
        t.envelope = this.makeEnvelope(x, y, radius, motion.ampX, motion.ampY);
      }
      if (orbit) t.orbit = orbit;
      if (fade) t.fade = fade;
      this.targets.push(t);
      return t;
    };

    if (def.id === 1) {
      add(level1Radius, 0, 0);
      return;
    }

    // Levels 2-5: random spots and sizes (never tiny, visibly varied within a
    // level) with envelope separation so targets never overlap, even mid-drift.
    // Level 5 instead plans a rigid orbit carousel (no spot placement).
    const since = performance.now();
    for (const item of this.planLevelLayout(def, since)) {
      add(item.radius, item.x, item.y, item.motion, item.fade, item.orbit);
    }
  }

  /**
   * Plan non-overlapping spots/sizes for levels 2-4. Retries the whole layout
   * until every target places cleanly (no shrunk radius, no overlap-risk spot);
   * falls back to the least-dirty attempt when the retry budget runs out.
   */
  private planLevelLayout(def: LevelDef, since: number): PlannedTarget[] {
    const levelId = def.id;
    const count = levelId === 2 ? 2 : 3;
    if (def.motion === 'orbit') {
      return this.planOrbitLayout(count, since);
    }
    const driftCount = levelId === 3 ? 2 : 0;
    const fadeCount = levelId === 4 ? 3 : 0;

    let best: PlannedTarget[] | undefined;
    let bestDirty = Infinity;
    for (let attempt = 0; attempt < this.LAYOUT_RESTARTS; attempt++) {
      const layout = this.tryPlanLayout(count, driftCount, fadeCount, since);
      const dirty = layout.filter((p) => p.dirty).length;
      if (dirty === 0) return layout;
      if (dirty < bestDirty) {
        bestDirty = dirty;
        best = layout;
      }
    }
    return best ?? [];
  }

  /**
   * Deterministic orbit layout for level 5: targets pinned at equal angular
   * intervals on circular orbits around the back-wall center, sharing one
   * angular speed and direction. Equal omega makes the formation rigid, so
   * pairwise distances stay constant and targets never cross or overlap.
   * One randomly chosen target is the fader; it keeps its orbit slot across
   * blinks (the orbit update keeps moving it while hidden).
   */
  private planOrbitLayout(count: number, since: number): PlannedTarget[] {
    const radii = this.sampleRadii(count, this.ORBIT_SIZE_MIN, this.ORBIT_SIZE_MAX);
    const omega = (Math.random() < 0.5 ? -1 : 1) * this.ORBIT_SPEED;
    const phaseOffset = Math.random() * Math.PI * 2;
    const fadeIndex = Math.floor(Math.random() * count);
    const layout: PlannedTarget[] = [];
    for (let i = 0; i < count; i++) {
      const orbitRadius = this.ORBIT_R_MIN + Math.random() * (this.ORBIT_R_MAX - this.ORBIT_R_MIN);
      const phase = phaseOffset + (i * Math.PI * 2) / count;
      layout.push({
        radius: radii[i],
        x: orbitRadius * Math.cos(phase),
        y: orbitRadius * Math.sin(phase),
        orbit: { radius: orbitRadius, omega, phase },
        fade: i === fadeIndex ? { phase: 'shown', since } : undefined,
        dirty: false,
      });
    }
    return layout;
  }

  /** One layout attempt: sample radii, then place targets in order against the
   *  envelopes of already-placed ones. Drifting targets get per-target amplitudes
   *  and bases kept inside the play area minus their amplitude so the full drift
   *  box stays reachable. Every fader starts in `shown`; the single-fader
   *  scheduler in updatePhysics() picks which one blinks next. */
  private tryPlanLayout(count: number, driftCount: number, fadeCount: number, since: number): PlannedTarget[] {
    const radii = this.sampleRadii(count);
    const placed: Envelope[] = [];
    const layout: PlannedTarget[] = [];
    for (let i = 0; i < count; i++) {
      const radius = radii[i];
      const isDrifter = i < driftCount;
      const isFader = !isDrifter && i >= count - fadeCount;
      let ampX = 0;
      let ampY = 0;
      let boundX = this.TARGET_AREA_X;
      let boundY = this.TARGET_AREA_Y;
      if (isDrifter) {
        ampX = this.DRIFT_AMP_MIN_X + Math.random() * (this.DRIFT_AMP_MAX_X - this.DRIFT_AMP_MIN_X);
        ampY = this.DRIFT_AMP_MIN_Y + Math.random() * (this.DRIFT_AMP_MAX_Y - this.DRIFT_AMP_MIN_Y);
        boundX = Math.max(0, this.TARGET_AREA_X - ampX);
        boundY = Math.max(0, this.TARGET_AREA_Y - ampY);
      }
      const spot = this.findSpot(radius, ampX, ampY, placed, false, boundX, boundY);
      placed.push(this.makeEnvelope(spot.x, spot.y, spot.radius, ampX, ampY));
      layout.push({
        radius: spot.radius,
        x: spot.x,
        y: spot.y,
        motion: isDrifter ? this.makeMotion(spot.x, spot.y, ampX, ampY) : undefined,
        fade: isFader ? { phase: 'shown', since } : undefined,
        dirty: spot.failed || spot.shrunk,
      });
    }
    return layout;
  }

  /** Remove every target group and release its geometries/materials. */
  private disposeTargets(): void {
    for (const t of this.targets) {
      if (t.group.parent) t.group.parent.remove(t.group);
      t.group.traverse((c) => {
        if ((c as any).geometry) (c as any).geometry.dispose && (c as any).geometry.dispose();
        if ((c as any).material instanceof THREE.Material) (c as any).material.dispose && (c as any).material.dispose();
      });
    }
    this.targets = [];
    this.activeFade = null;
    this.lastCompletedFade = null;
  }

  /**
   * Kick off the "Level N" 3D-letter flyby. The font loads lazily once; a load
   * failure degrades to speech-only and never blocks the round.
   */
  startLevelIntro(text: string): void {
    const token = ++this.introToken;
    this.disposeIntro();
    if (!this.scene) return;
    this.loadIntroFont()
      .then((font) => {
        if (token !== this.introToken || !this.scene) return;
        this.buildIntro(text, font);
      })
      .catch(() => {
        // Font unavailable: intro degrades to speech-only.
      });
  }

  private loadIntroFont(): Promise<any> {
    if (this.font) return Promise.resolve(this.font);
    if (!this.fontLoad) {
      this.fontLoad = fetch('assets/fonts/helvetiker_bold.typeface.json')
        .then((res) => {
          if (!res.ok) throw new Error(`Font asset ${res.status}`);
          return res.json();
        })
        .then((json) => {
          // three@0.128 core exposes FontLoader/TextGeometry untyped in @types/three.
          const loader = new (THREE as any).FontLoader();
          this.font = loader.parse(json);
          return this.font;
        })
        .catch((err) => {
          this.fontLoad = undefined; // allow a retry on the next level
          throw err;
        });
    }
    return this.fontLoad;
  }

  private buildIntro(text: string, font: any): void {
    if (!this.scene) return;

    // One geometry + material per letter so each can fly in from the camera
    // side on its own stagger and carry its own color. Spaces only consume
    // horizontal room.
    const letterSpacing = 0.07;
    const spaceWidth = 0.24;
    const parts: { geometry: any; width: number }[] = [];
    let cursor = 0;
    for (const char of text) {
      if (char === ' ') {
        cursor += spaceWidth;
        continue;
      }
      const geometry = new (THREE as any).TextGeometry(char, {
        font,
        size: this.INTRO_SIZE,
        height: this.INTRO_SIZE * 0.22,
        curveSegments: 6,
        bevelEnabled: false,
      });
      geometry.computeBoundingBox();
      const box = geometry.boundingBox as THREE.Box3 | null;
      const width = box ? Math.max(0.04, box.max.x - box.min.x) : 0.2;
      // Center the glyph vertically on the text baseline so mixed-height
      // letters (e.g. 'l' vs 'e') sit on one line.
      if (box) geometry.translate(0, -(box.max.y + box.min.y) / 2, 0);
      parts.push({ geometry, width });
      cursor += width + letterSpacing;
    }

    const totalWidth = Math.max(0, cursor - letterSpacing);
    const group = new THREE.Group();
    const letters: LevelIntro['letters'] = [];
    const count = Math.max(1, parts.length);
    let x = -totalWidth / 2;
    parts.forEach((part, i) => {
      // Rainbow sweep across the letters, saturated and bright.
      const color = new THREE.Color().setHSL((i / count) * 0.85, 0.95, 0.62);
      const material = new THREE.MeshPhysicalMaterial({
        color,
        metalness: 0.12,
        roughness: 0.23,
        clearcoat: 0.72,
        clearcoatRoughness: 0.18,
        emissive: color.clone(),
        emissiveIntensity: 0.6,
        transparent: true,
        opacity: 1,
      });
      const mesh = new THREE.Mesh(part.geometry, material);
      // Start offset toward the camera; updateIntro() eases it back to z=0.
      mesh.position.set(x, 0, this.INTRO_START_Z);
      x += part.width + letterSpacing;
      group.add(mesh);
      letters.push({
        mesh,
        material,
        delay: i * this.INTRO_STAGGER,
        // Fly-out sweeps right to left for a wave effect.
        outDelay: (parts.length - 1 - i) * this.INTRO_STAGGER,
        spinX: (Math.random() - 0.5) * 1.4,
        spinY: (Math.random() - 0.5) * 1.4,
      });
    });
    group.position.set(0, 0.4, 1.2);
    this.scene.add(group);

    const lastInDelay = Math.max(0, parts.length - 1) * this.INTRO_STAGGER;
    const total = lastInDelay + this.INTRO_LETTER_DURATION + this.INTRO_HOLD + lastInDelay + this.INTRO_OUT_DURATION;
    this.intro = {
      group,
      letters,
      start: performance.now(),
      letterDuration: this.INTRO_LETTER_DURATION,
      hold: this.INTRO_HOLD,
      outDuration: this.INTRO_OUT_DURATION,
      total,
    };
  }

  /** Animate the flyby: letters fly in from the camera side, settle, then
   *  fly back out toward the camera with a tumble while fading. */
  private updateIntro(): void {
    const intro = this.intro;
    if (!intro) return;
    const elapsed = performance.now() - intro.start;
    const outBase = intro.letterDuration + intro.hold;
    for (const letter of intro.letters) {
      const inP = Math.min(1, Math.max(0, (elapsed - letter.delay) / intro.letterDuration));
      const inEase = 1 - Math.pow(1 - inP, 3); // ease-out
      let z = this.INTRO_START_Z * (1 - inEase);
      let rx = (1 - inEase) * 0.35;
      let ry = (1 - inEase) * -0.25;
      let opacity = inP; // letters fade in as they approach

      const outP = Math.min(1, Math.max(0, (elapsed - outBase - letter.outDelay) / intro.outDuration));
      if (outP > 0) {
        const outEase = outP * outP; // ease-in: accelerate away
        z = this.INTRO_START_Z * outEase;
        rx = letter.spinX * outEase;
        ry = letter.spinY * outEase;
        opacity = 1 - outEase;
      }

      letter.mesh.position.z = z;
      letter.mesh.rotation.x = rx;
      letter.mesh.rotation.y = ry;
      letter.material.opacity = opacity;
    }
    if (elapsed >= intro.total) this.disposeIntro();
  }

  private disposeIntro(): void {
    const intro = this.intro;
    if (!intro) return;
    if (intro.group.parent) intro.group.parent.remove(intro.group);
    for (const letter of intro.letters) {
      letter.mesh.geometry.dispose();
      letter.material.dispose();
    }
    this.intro = undefined;
  }

  private createBall(scene: THREE.Scene, color?: number): void {
    // Pick a random color, different from current if possible
    if (color === undefined) {
      const availableColors = this.BALL_COLORS.filter(c => c !== this.currentBallColor);
      color = availableColors[Math.floor(Math.random() * availableColors.length)];
    }
    this.currentBallColor = color;

    const geometry = new THREE.SphereGeometry(this.BALL_RADIUS, 32, 32); // Use BALL_RADIUS
    const material = new THREE.MeshPhysicalMaterial({
      color: this.currentBallColor,
      metalness: 0.12,
      roughness: 0.23,
      clearcoat: 0.72,
      clearcoatRoughness: 0.18,
      emissive: new THREE.Color(this.currentBallColor),
      emissiveIntensity: 0.55,
      transparent: true,
      opacity: 1,
    });

    const ball = new THREE.Mesh(geometry, material);
    const posX = (this.ballNormalizedX - 0.5) * 6;
    const posY = (0.5 - this.ballNormalizedY) * 4.5;
    const posZ = this.DEPTH_NEAR_Z + (this.DEPTH_FAR_Z - this.DEPTH_NEAR_Z) * this.ballNormalizedZ;
    ball.position.set(posX, posY, Math.max(-1, Math.min(4, posZ)));
    scene.add(ball);

    this.ball = ball;
    this.ballDissolving = false;
    this.dissolveProgress = 0;
  }

  /** Get ball position in normalized coords */
  getBallPosition(): { x: number; y: number } {
    return { x: this.ballNormalizedX, y: this.ballNormalizedY };
  }

  /** Check if hand is close enough to ball to grab it (x,y only) */
  isHandNearBall(handX: number, handY: number): boolean {
    const dx = handX - this.ballNormalizedX;
    const dy = handY - this.ballNormalizedY;
    const distance = Math.sqrt(dx * dx + dy * dy);
    return distance < 0.15; // Moderate grab radius
  }

  /** Update ball based on hand position and grab state. depthM is the estimated
   *  hand distance from the camera in meters (null = hold the previous depth). */
  updateBall(handX: number, handY: number, depthM: number | null, isGrabbing: boolean, isActiveHand: boolean): void {
    if (!this.ball) return;

    // Only the active (preferred) hand can grab
    if (!isActiveHand) {
      return;
    }

    // If ball is flying (thrown), don't allow grabbing until it stops
    if (this.ballPhysics.isFlying) {
      return;
    }

    // Start grabbing: need grab gesture AND hand near ball (x,y proximity check)
    if (!this.ballGrabbed && isGrabbing && this.isHandNearBall(handX, handY)) {
      this.ballGrabbed = true;
      this.nonGrabFrames = 0;
      this.velocityTracker.positions = []; // Reset velocity tracking
      this.clearTrail();
      this.ballGrabbed$.next();
    }

    // While grabbed, keep moving ball with hand and track its scene-space velocity
    if (this.ballGrabbed && isGrabbing) {
      this.nonGrabFrames = 0;
      this.moveBallTo(handX, handY, depthM);
      this.trackVelocity();
    }

    // Stop grabbing: release gesture (open hand), debounced over 2 consecutive
    // frames so classifier flicker can't fire an accidental throw.
    if (this.ballGrabbed && !isGrabbing) {
      this.nonGrabFrames += 1;
      if (this.nonGrabFrames >= 2) {
        this.ballGrabbed = false;
        this.nonGrabFrames = 0;
        this.calculateAndApplyThrowVelocity();
        // Stretch along the throw axis (mostly -Z toward the back wall).
        if (this.ballPhysics.isFlying) this.triggerDeform(2, 0.35);
        this.ballThrown$.next();
      }
    }
  }

  /** Release the ball with zero velocity (hand lost mid-grab). The ball falls
   *  and drifts to the back wall via the forward-assist clamp, counting a miss. */
  dropBall(): void {
    if (!this.ballGrabbed) return;
    this.ballGrabbed = false;
    this.nonGrabFrames = 0;
    this.velocityTracker.positions = [];
    this.ballPhysics.velocityX = 0;
    this.ballPhysics.velocityY = 0;
    this.ballPhysics.velocityZ = 0;
    this.ballPhysics.isFlying = true;
    this.ballThrown$.next();
  }

  /** Record the ball's current scene position for throw-velocity calculation. */
  private trackVelocity(): void {
    if (!this.ball) return;
    const now = performance.now();
    const p = this.ball.position;
    this.velocityTracker.positions.push({ x: p.x, y: p.y, z: p.z, time: now });

    // Keep only the last ~150 ms / N samples
    const cutoff = now - 150;
    while (
      this.velocityTracker.positions.length &&
      (this.velocityTracker.positions[0].time < cutoff ||
        this.velocityTracker.positions.length > this.velocityTracker.maxSamples)
    ) {
      this.velocityTracker.positions.shift();
    }
  }

  /** Calculate throw velocity from the ball's recent scene-space motion. */
  private calculateAndApplyThrowVelocity(): void {
    const positions = this.velocityTracker.positions;
    let vx = 0;
    let vy = 0;
    let vz = 0;

    const last = positions[positions.length - 1];
    if (last) {
      // Use the samples spanning the last ~120 ms for a stable, spike-limited velocity
      const cutoff = last.time - 120;
      let first = positions[0];
      for (const s of positions) {
        if (s.time >= cutoff) {
          first = s;
          break;
        }
      }
      const dt = (last.time - first.time) / 1000; // seconds
      if (dt > 0.001 && first !== last) {
        // Scene units per second → per-frame (matches position += velocity * timeScale)
        const scale = (this.THROW_SCALE * this.THROW_SPEED_CUT) / (dt * 60);
        vx = (last.x - first.x) * scale;
        vy = (last.y - first.y) * scale;
        vz = (last.z - first.z) * scale;
      }
    }

    // Clamp per-axis magnitude so a huge flick can't teleport the ball
    const clamp = (v: number): number => Math.max(-this.MAX_THROW_SPEED, Math.min(this.MAX_THROW_SPEED, v));
    this.ballPhysics.velocityX = clamp(vx);
    this.ballPhysics.velocityY = clamp(vy);
    this.ballPhysics.velocityZ = clamp(vz);

    // No forward-assist snap here: the ball inherits the hand's velocity as-is
    // and updatePhysics() ramps the assist in gradually during flight.
    this.ballPhysics.isFlying = true;

    // Clear velocity tracker
    this.velocityTracker.positions = [];
  }

  /** Update ball physics - call this every frame */
  updatePhysics(): void {
    this.updateImpactEffects();
    this.updateHitStop();
    this.updateCameraShake();
    this.updateTrail();
    this.updateDust();
    this.updateMood();
    this.updateIntro();

    const now = performance.now();
    const nowSec = now * 0.001;

    // Streak-driven target ring color: lerp toward gold at streak >= 3.
    const streakFactor = this.streak >= 3 ? Math.min((this.streak - 2) / 4, 1) : 0;

    // Fade sounds fire once per blink-cycle transition. Only the scheduler's
    // active fader advances phases, so at most one transition happens per frame.
    let playedHideSound = false;
    let playedShowSound = false;

    // Single active-fader scheduler: when no fader is mid-cycle, pick a random
    // one whose phase is 'shown' and start its shown timer fresh. With >=2
    // candidates, skip the one that just completed so the same target does not
    // vanish twice in a row.
    if (!this.activeFade) {
      let candidates = this.targets.filter((t) => t.fade && t.fade.phase === 'shown');
      if (candidates.length >= 2 && this.lastCompletedFade) {
        candidates = candidates.filter((t) => t !== this.lastCompletedFade);
      }
      if (candidates.length > 0) {
        const picked = candidates[Math.floor(Math.random() * candidates.length)];
        if (picked.fade) {
          picked.fade.since = now;
          this.activeFade = picked;
        }
      }
    }

    for (const t of this.targets) {
      t.group.rotation.z += 0.0025;

      // Fade state machine: shown -> hiding -> hidden -> showing -> shown.
      // fadeFactor (1 = fully visible) drives opacity and group scale.
      let fadeFactor = 1;
      if (t.fade) {
        const f = t.fade;
        // Only the scheduler's active fader advances phases; inactive faders
        // stay 'shown' with fadeFactor 1 (full opacity/scale) and remain hittable.
        if (t === this.activeFade) {
          const elapsed = now - f.since;
          switch (f.phase) {
            case 'shown':
              if (elapsed >= this.FADE_SHOWN_MS) {
                f.phase = 'hiding';
                f.since = now;
                if (!playedHideSound) {
                  this.audio.playTargetHide();
                  playedHideSound = true;
                }
              }
              break;
            case 'hiding': {
              const p = Math.min(1, elapsed / this.FADE_TRANSITION_MS);
              const eased = p * p * (3 - 2 * p);
              fadeFactor = 1 - eased;
              if (p >= 1) {
                f.phase = 'hidden';
                f.since = now;
                t.group.visible = false;
              }
              break;
            }
            case 'hidden':
              fadeFactor = 0;
              if (elapsed >= this.FADE_HIDDEN_MS) {
                f.phase = 'showing';
                f.since = now;
                t.group.visible = true;
                if (!t.orbit) {
                  // Reappear at a fresh spot that clears the other targets'
                  // envelopes (including drifters' full sweep boxes). Orbit
                  // faders keep their slot: the orbit branch keeps moving
                  // them while hidden, so they reappear in motion.
                  const others = this.targets.filter((o) => o !== t).map((o) => o.envelope);
                  const spot = this.findSpot(t.outerRadius, 0, 0, others, true);
                  t.centerX = spot.x;
                  t.centerY = spot.y;
                  t.group.position.set(spot.x, spot.y, this.BACK_WALL_Z + 0.01);
                  t.envelope = this.makeEnvelope(spot.x, spot.y, t.outerRadius, 0, 0);
                }
                if (!playedShowSound) {
                  this.audio.playTargetShow();
                  playedShowSound = true;
                }
              }
              break;
            case 'showing': {
              const p = Math.min(1, elapsed / this.FADE_TRANSITION_MS);
              const eased = p * p * (3 - 2 * p);
              fadeFactor = eased;
              if (p >= 1) {
                f.phase = 'shown';
                f.since = now;
                fadeFactor = 1;
                // Cycle complete: hand the slot back to the scheduler.
                this.lastCompletedFade = t;
                this.activeFade = null;
              }
              break;
            }
          }
        }
        // Apply the factor to every material snapshot, plus a subtle shrink/grow.
        for (const entry of t.fadeMeshes) {
          entry.mat.opacity = entry.baseOpacity * fadeFactor;
        }
        const s = this.FADE_MIN_SCALE + (1 - this.FADE_MIN_SCALE) * fadeFactor;
        t.group.scale.set(s, s, 1);
      }

      // Halo opacity is recomputed every frame, so the fade factor is folded
      // into the pulse here (the fadeMeshes write above would otherwise win).
      const haloMat = t.halo.material as THREE.MeshBasicMaterial;
      haloMat.opacity = (0.06 + ((Math.sin(now * 0.003) + 1) * 0.025)) * fadeFactor;
      const pulse = 1 + Math.sin(now * 0.004) * 0.02;
      t.bullseye.scale.set(pulse, pulse, 1);

      // Orbit motion (level 5): rigid carousel around the back-wall center.
      // Runs before hit detection so centerX/centerY are current this frame.
      if (t.orbit) {
        const theta = t.orbit.phase + t.orbit.omega * nowSec;
        t.centerX = t.orbit.radius * Math.cos(theta);
        t.centerY = t.orbit.radius * Math.sin(theta);
        t.group.position.x = t.centerX;
        t.group.position.y = t.centerY;
      }

      // Drift motion: slow sinusoidal movement clamped to the play area
      // (the same bounds the placement envelopes use).
      if (t.motion) {
        const m = t.motion;
        const nx = m.baseX + Math.sin(nowSec * m.speedX + m.phaseX) * m.ampX;
        const ny = m.baseY + Math.sin(nowSec * m.speedY + m.phaseY) * m.ampY;
        t.centerX = Math.max(-this.TARGET_AREA_X, Math.min(this.TARGET_AREA_X, nx));
        t.centerY = Math.max(-this.TARGET_AREA_Y, Math.min(this.TARGET_AREA_Y, ny));
        t.group.position.x = t.centerX;
        t.group.position.y = t.centerY;
      }

      // Ring tint: streak gold lerp, then the per-target hit flash on top.
      t.ringBaseColor.copy(t.ringOriginalColor).lerp(this.goldColor, streakFactor);
      const ringMat = t.ring.material as THREE.MeshBasicMaterial;
      if (t.hitFlashProgress > 0) {
        const ft = t.hitFlashProgress / this.hitFlashDuration; // 1 -> start, 0 -> end
        const ease = Math.pow(ft, 0.4);
        const scale = 1 + 0.6 * ease;
        t.ring.scale.set(scale, scale, 1);
        ringMat.color.copy(t.ringBaseColor.clone().lerp(this.flashColor, 0.9 * ease));
        t.hitFlashProgress -= 0.04;
        if (t.hitFlashProgress <= 0) {
          t.hitFlashProgress = 0;
          t.ring.scale.set(1, 1, 1);
          ringMat.color.copy(t.ringBaseColor);
        }
      } else {
        // Keep the ring at its streak-tinted base color when not flashing.
        ringMat.color.copy(t.ringBaseColor);
      }
    }

    // Floor-grid opacity pulse tied to the streak (0.38 -> ~0.6).
    if (this.floorGrid) {
      const gridMat = this.floorGrid.material as THREE.LineBasicMaterial;
      const streakGlow = Math.min(this.streak, 5) * 0.04;
      gridMat.opacity = Math.min(0.6, 0.38 + streakGlow + Math.sin(now * 0.002) * 0.02);
    }

    // Ball emissive pulse: stronger with streak, plus a pulse while grabbed.
    if (this.ball && !this.ballDissolving) {
      const mat = this.ball.material as THREE.MeshPhysicalMaterial;
      const streakGlow = Math.min(this.streak, 5) * 0.12;
      const grabPulse = this.ballGrabbed ? (Math.sin(now * 0.01) + 1) * 0.3 : 0;
      mat.emissiveIntensity = 0.55 + streakGlow + grabPulse;
    }

    // Handle dissolve animation
    if (this.ballDissolving && this.ball) {
      this.dissolveProgress += 0.05; // Speed of dissolve

      const material = this.ball.material as THREE.MeshStandardMaterial;
      material.opacity = 1 - this.dissolveProgress;
      this.ball.scale.setScalar(1 - this.dissolveProgress * 0.5); // Shrink while dissolving

      if (this.dissolveProgress >= 1) {
        // Dissolve complete - remove old ball and spawn new one
        this.spawnNewBall();
      }
      return;
    }

    this.applyBallDeform();

    // Update point light fade
    if (this.hitLight) {
      this.hitLightLife -= 0.04;
      this.hitLightLife = Math.max(0, this.hitLightLife);
      this.hitLight.intensity = this.hitLightLife * 3.5;
      if (this.hitLightLife <= 0 && this.scene) {
        this.scene.remove(this.hitLight);
        this.hitLight = undefined;
      }
    }

    if (!this.ball || !this.ballPhysics.isFlying) return;

    const ts = this.timeScale;
    // Apply velocity to ball position (scaled by the hit-stop timeScale)
    this.ball.position.x += this.ballPhysics.velocityX * ts;
    this.ball.position.y += this.ballPhysics.velocityY * ts;
    this.ball.position.z += this.ballPhysics.velocityZ * ts;

    // Apply gravity (ball falls down over time)
    this.ballPhysics.velocityY -= this.GRAVITY * ts;

    // Apply damping (air resistance) - less on Z axis to ensure ball reaches back
    this.ballPhysics.velocityX *= this.DAMPING;
    this.ballPhysics.velocityY *= this.DAMPING;
    this.ballPhysics.velocityZ *= this.DAMPING_Z;

    // Forward assist ramps in gently so a released ball keeps its natural
    // motion instead of snapping to a constant backward speed.
    if (this.ballPhysics.velocityZ > this.MIN_Z_VELOCITY) {
      this.ballPhysics.velocityZ = Math.max(
        this.MIN_Z_VELOCITY,
        this.ballPhysics.velocityZ - this.FORWARD_ASSIST_ACCEL,
      );
    }

    // Collision detection with walls
    this.handleWallCollisions();

    // Don't stop the ball - let it always fly until it hits back wall
    // The back wall collision handler will stop it
  }

  /** Handle collisions with box walls */
  private handleWallCollisions(): void {
    if (!this.ball) return;

    const pos = this.ball.position;
    const radius = this.BALL_RADIUS;
    const bounceFactor = 0.3; // Energy loss on bounce

    // Back wall collision (Z negative direction) - Create splat and dissolve ball
    if (pos.z - radius <= this.BACK_WALL_Z && !this.ballDissolving) {
      // Check if impact hits any active target ring, and whether it is a bullseye.
      let hitInstance: TargetInstance | undefined;
      let bestDist = Infinity;
      try {
        for (const t of this.targets) {
          // Fading targets only register hits while fully shown.
          if (t.fade && t.fade.phase !== 'shown') continue;
          const dx = pos.x - t.centerX;
          const dy = pos.y - t.centerY;
          const dist = Math.sqrt(dx * dx + dy * dy);
          // Consider a hit if impact is inside the outer radius (inside the circle).
          const eps = Math.max(0.05, t.outerRadius * 0.05);
          if (dist <= t.outerRadius + eps && dist < bestDist) {
            bestDist = dist;
            hitInstance = t;
          }
        }
      } catch (e) {
        hitInstance = undefined;
      }
      const hitTarget = !!hitInstance;
      const bullseye = hitTarget && !!hitInstance && bestDist <= hitInstance.outerRadius * 0.3;

      const miss = !hitTarget;
      this.createSplat(pos.x, pos.y, this.currentBallColor, miss, bullseye);

      if (hitTarget && hitInstance) {
        // Screen-space coords for the DOM score popup (listener fills in the text).
        const screen = this.projectToScreen(pos.x, pos.y, this.BACK_WALL_Z);
        this.targetHit$.next({ bullseye });
        this.scorePopup$.next({ x: screen.x, y: screen.y, color: this.currentBallColor, bullseye });

        // Trauma: a bigger kick for a bullseye, plus hit-stop on the bullseye.
        this.trauma = Math.min(1, this.trauma + (bullseye ? 0.45 : 0.2));
        if (bullseye) this.triggerHitStop();

        // Trigger visual hit flash on the struck target: scale the ring briefly
        // and spawn a point light.
        hitInstance.hitFlashProgress = this.hitFlashDuration;
        if (this.scene) {
          if (this.hitLight) {
            this.scene.remove(this.hitLight);
            this.hitLight.dispose && (this.hitLight.dispose as any)();
            this.hitLight = undefined;
          }
          this.hitLight = new THREE.PointLight(bullseye ? 0xffd24a : 0x66ff88, 3, 6, 2);
          this.hitLight.position.set(pos.x, pos.y, this.BACK_WALL_Z + 0.5);
          this.scene.add(this.hitLight);
          this.hitLightLife = 1.0; // life scalar (will be ramped down in update)
        }
      } else {
        // Miss: small shake; the scorch decal was already spawned by createSplat.
        this.trauma = Math.min(1, this.trauma + 0.12);
        try { this.targetMiss$.next(); } catch (e) { /* ignore */ }
      }

      pos.z = this.BACK_WALL_Z + radius;
      // Stop all velocity
      this.ballPhysics.velocityZ = 0;
      this.ballPhysics.velocityX = 0;
      this.ballPhysics.velocityY = 0;
      this.ballPhysics.isFlying = false;

      // Start dissolve animation
      this.ballDissolving = true;
      this.dissolveProgress = 0;
      this.clearTrail();
      return;
    }

    // Front wall collision (Z positive direction)
    if (pos.z + radius >= this.FRONT_WALL_Z) {
      pos.z = this.FRONT_WALL_Z - radius;
      this.ballPhysics.velocityZ = -this.ballPhysics.velocityZ * bounceFactor;
      this.triggerDeform(2, -0.3);
    }

    // Side walls (X)
    if (pos.x - radius <= -this.SIDE_WALL_X) {
      pos.x = -this.SIDE_WALL_X + radius;
      this.ballPhysics.velocityX = -this.ballPhysics.velocityX * bounceFactor;
      this.triggerDeform(0, -0.3);
    }
    if (pos.x + radius >= this.SIDE_WALL_X) {
      pos.x = this.SIDE_WALL_X - radius;
      this.ballPhysics.velocityX = -this.ballPhysics.velocityX * bounceFactor;
      this.triggerDeform(0, -0.3);
    }

    // Top/Bottom walls (Y)
    if (pos.y - radius <= this.BOTTOM_WALL_Y) {
      pos.y = this.BOTTOM_WALL_Y + radius;
      this.ballPhysics.velocityY = -this.ballPhysics.velocityY * bounceFactor;
      this.triggerDeform(1, -0.3);
    }
    if (pos.y + radius >= this.TOP_WALL_Y) {
      pos.y = this.TOP_WALL_Y - radius;
      this.ballPhysics.velocityY = -this.ballPhysics.velocityY * bounceFactor;
      this.triggerDeform(1, -0.3);
    }
  }

  /** Spawn a new ball at default position with a different random color */
  private spawnNewBall(): void {
    if (!this.scene || !this.ball) return;

    // Remove old ball
    this.scene.remove(this.ball);
    this.ball.geometry.dispose();
    if (this.ball.material instanceof THREE.Material) {
      this.ball.material.dispose();
    }
    this.ball = undefined;

    // Reset position to default (spawn depth maps to the old z = 1.5 spawn point)
    this.ballNormalizedX = 0.5;
    this.ballNormalizedY = 0.7; // Lower value for bottom, but visible
    this.ballNormalizedZ = this.BALL_SPAWN_NORM_Z;

    // Reset physics
    this.ballPhysics = {
      velocityX: 0,
      velocityY: 0,
      velocityZ: 0,
      isFlying: false,
    };
    this.ballGrabbed = false;
    this.nonGrabFrames = 0;
    this.ballDissolving = false;
    this.dissolveProgress = 0;
    this.clearTrail();
    this.deformDecay = 0;

    // Create new ball with different color
    this.createBall(this.scene);
  }

  /** Sync normalized coordinates from ball's current 3D position */
  private syncNormalizedFromBallPosition(): void {
    if (!this.ball) return;
    
    // Reverse mapping from scene coords to normalized coords
    this.ballNormalizedX = (this.ball.position.x / 6) + 0.5;
    this.ballNormalizedY = 0.5 - (this.ball.position.y / 4.5);
    this.ballNormalizedZ = Math.max(0, Math.min(1, (this.DEPTH_NEAR_Z - this.ball.position.z) / (this.DEPTH_NEAR_Z - this.DEPTH_FAR_Z)));
  }

  /** Create a paint splat on the back wall (one shader quad + impact particles). */
  private createSplat(x: number, y: number, color: number, miss: boolean, bullseye: boolean): void {
    if (!this.scene || !this.splatGeometry) return;

    const material = createSplatMaterial(color, Math.random() * 100, miss);
    const mesh = new THREE.Mesh(this.splatGeometry, material);
    mesh.position.set(x, y, this.BACK_WALL_Z + 0.012);
    mesh.scale.setScalar(0.08);
    mesh.renderOrder = 5;
    this.scene.add(mesh);

    // Evict oldest splats first so the scene stays within the memory cap
    while (this.splats.length >= this.MAX_SPLATS) {
      this.evictOldestSplat();
    }
    this.splats.push({ mesh, material, age: 0, settled: false, miss });

    this.createImpactBurst(x, y, color, miss, bullseye);
  }

  /** Advance splat growth/drip/dry animation, impact rings, and particle pools. */
  private updateImpactEffects(): void {
    const elapsed = performance.now() * 0.001;

    for (const splat of this.splats) {
      if (splat.settled) continue;
      splat.age += 1;
      const bloom = Math.min(splat.age / 11, 1);
      // Overshoot once, then settle: paint should feel elastic, not like a UI scale animation.
      const scale = bloom < 1
        ? 0.08 + 0.92 * (1 - Math.pow(1 - bloom, 3)) + Math.sin(bloom * Math.PI) * 0.14
        : 1;
      const wobble = splat.age < 18 ? Math.sin(splat.age * 0.45) * 0.025 : 0;
      splat.mesh.scale.set(scale * (1 + wobble), scale * (1 - wobble * 0.8), 1);
      // uProgress spans the whole lifecycle so drips run and gloss fades after the pop.
      splat.material.uniforms.uProgress.value = Math.min(splat.age / 32, 1);
      splat.material.uniforms.uTime.value = elapsed;
      if (splat.age >= 34) {
        splat.settled = true;
        splat.mesh.scale.set(1, 1, 1);
        splat.material.uniforms.uProgress.value = 1;
      }
    }

    for (let i = this.impactRings.length - 1; i >= 0; i--) {
      const ring = this.impactRings[i];
      ring.age += 1;
      const life = ring.age / ring.duration;
      const scale = 0.4 + life * 3.2;
      ring.mesh.scale.setScalar(scale);
      (ring.mesh.material as THREE.MeshBasicMaterial).opacity = Math.max(0, 0.58 * (1 - life) * (1 - life));
      if (life >= 1) {
        this.scene?.remove(ring.mesh);
        (ring.mesh.material as THREE.Material).dispose();
        this.impactRings.splice(i, 1);
      }
    }

    this.pools?.update();
  }

  /** Spawn the transient ring + pooled droplets/mist (+ confetti on a bullseye). */
  private createImpactBurst(x: number, y: number, color: number, miss: boolean, bullseye: boolean): void {
    if (!this.scene || !this.impactRingGeometry) return;

    const ringColor = miss ? 0x555a66 : color;
    const ring = new THREE.Mesh(
      this.impactRingGeometry,
      new THREE.MeshBasicMaterial({ color: ringColor, transparent: true, opacity: 0.58, side: THREE.DoubleSide }),
    );
    ring.position.set(x, y, this.BACK_WALL_Z + 0.025);
    this.scene.add(ring);
    this.impactRings.push({ mesh: ring, age: 0, duration: 18 });

    // Paint sprays only on a real hit; a miss leaves a scorch, not flying paint.
    if (!miss) {
      this.pools?.spawnImpact(x, y, this.BACK_WALL_Z + 0.05, color, bullseye);
    }
  }

  /** Project a world position to normalized (0..1) screen coords for DOM popups. */
  private projectToScreen(x: number, y: number, z: number): { x: number; y: number } {
    if (!this.camera) return { x: 0.5, y: 0.5 };
    const v = new THREE.Vector3(x, y, z);
    v.project(this.camera);
    return { x: v.x * 0.5 + 0.5, y: 1 - (v.y * 0.5 + 0.5) };
  }

  /** Sync the streak from the game component so visuals can react to it. */
  setStreak(streak: number): void {
    this.streak = Math.max(0, streak);
    this.streak$.next(this.streak);
  }

  /** Bullseye hit-stop: brief slow-motion, then ramp back to full speed. */
  private triggerHitStop(): void {
    this.hitStopHold = 5; // ~90ms at 60fps
    this.hitStopRamp = 12; // ~200ms ramp back to 1
    this.timeScale = 0.12;
  }

  private updateHitStop(): void {
    if (this.hitStopHold > 0) {
      this.hitStopHold -= 1;
      this.timeScale = 0.12;
    } else if (this.hitStopRamp > 0) {
      this.hitStopRamp -= 1;
      const t = this.hitStopRamp / 12;
      this.timeScale = 0.12 + 0.88 * (1 - t);
    } else {
      this.timeScale = 1;
    }
  }

  /** Trigger a squash (negative) or stretch (positive) deformation on an axis. */
  private triggerDeform(axis: number, amount: number): void {
    this.deformAxis = axis;
    this.deformAmount = amount;
    this.deformDecay = 9; // ~150ms elastic ease-back
  }

  private applyBallDeform(): void {
    if (!this.ball || this.ballDissolving) return; // dissolve owns the scale while it runs
    if (this.deformDecay > 0) {
      this.deformDecay -= 1;
      const t = this.deformDecay / 9;
      const d = this.deformAmount * t * t; // ease-out
      if (this.deformAxis === 2) {
        this.ball.scale.set(1 - d * 0.5, 1 - d * 0.5, 1 + d);
      } else if (this.deformAxis === 0) {
        this.ball.scale.set(1 + d, 1 - d * 0.5, 1 - d * 0.5);
      } else {
        this.ball.scale.set(1 - d * 0.5, 1 + d, 1 - d * 0.5);
      }
    } else {
      this.ball.scale.setScalar(1);
    }
  }

  /** Trauma-based camera shake; the base position is restored every frame. */
  private updateCameraShake(): void {
    if (!this.camera) return;
    this.shakeTime += 1;
    if (this.trauma > 0.001) {
      const t = this.shakeTime;
      const amp = this.trauma * this.trauma * 0.5;
      const nx = Math.sin(t * 0.55) * 0.6 + Math.sin(t * 0.93 + 1.7) * 0.4;
      const ny = Math.sin(t * 0.71 + 2.3) * 0.6 + Math.sin(t * 1.13 + 0.5) * 0.4;
      this.camera.position.x = this.cameraBase.x + amp * nx;
      this.camera.position.y = this.cameraBase.y + amp * ny;
      this.trauma = Math.max(0, this.trauma - 0.022);
    } else {
      this.camera.position.x = this.cameraBase.x;
      this.camera.position.y = this.cameraBase.y;
      this.trauma = 0;
    }
    this.camera.position.z = this.cameraBase.z;
  }

  /** Build the additive ball-trail ribbon. */
  private buildTrail(): void {
    if (!this.scene) return;
    const geometry = new THREE.BufferGeometry();
    this.trailPosAttr = new THREE.BufferAttribute(this.trailPos, 3);
    this.trailColAttr = new THREE.BufferAttribute(this.trailCol, 3);
    this.trailPosAttr.setUsage(THREE.DynamicDrawUsage);
    this.trailColAttr.setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute('position', this.trailPosAttr);
    geometry.setAttribute('color', this.trailColAttr);
    geometry.setDrawRange(0, 0);
    const material = new THREE.PointsMaterial({
      size: 0.09,
      blending: THREE.AdditiveBlending,
      vertexColors: true,
      transparent: true,
      depthWrite: false,
      sizeAttenuation: true,
    });
    this.trail = new THREE.Points(geometry, material);
    this.trail.frustumCulled = false;
    this.scene.add(this.trail);
  }

  private updateTrail(): void {
    if (!this.trail) return;
    if (this.ball && this.ballPhysics.isFlying && !this.ballDissolving) {
      this.trailHistory.push({ x: this.ball.position.x, y: this.ball.position.y, z: this.ball.position.z });
      const maxLen = Math.min(this.TRAIL_MAX, 10 + this.streak * 3);
      while (this.trailHistory.length > maxLen) this.trailHistory.shift();
    }
    const count = this.trailHistory.length;
    const col = this.scratchColor.set(this.currentBallColor);
    for (let i = 0; i < count; i++) {
      const p = this.trailHistory[i];
      this.trailPos[i * 3] = p.x;
      this.trailPos[i * 3 + 1] = p.y;
      this.trailPos[i * 3 + 2] = p.z;
      const f = (i + 1) / count; // newest brightest, oldest dimmest
      this.trailCol[i * 3] = col.r * f;
      this.trailCol[i * 3 + 1] = col.g * f;
      this.trailCol[i * 3 + 2] = col.b * f;
    }
    this.trail.geometry.setDrawRange(0, count);
    if (this.trailPosAttr) this.trailPosAttr.needsUpdate = true;
    if (this.trailColAttr) this.trailColAttr.needsUpdate = true;
  }

  private clearTrail(): void {
    this.trailHistory = [];
    if (this.trail) this.trail.geometry.setDrawRange(0, 0);
  }

  /** Build ambient dust motes drifting through the room. */
  private buildDust(): void {
    if (!this.scene) return;
    for (let i = 0; i < this.DUST_COUNT; i++) {
      this.dustPos[i * 3] = (Math.random() - 0.5) * 8;
      this.dustPos[i * 3 + 1] = (Math.random() - 0.5) * 6;
      this.dustPos[i * 3 + 2] = (Math.random() - 0.5) * 8;
      this.dustVel[i * 3] = (Math.random() - 0.5) * 0.002;
      this.dustVel[i * 3 + 1] = 0.001 + Math.random() * 0.002;
      this.dustVel[i * 3 + 2] = (Math.random() - 0.5) * 0.002;
    }
    const geometry = new THREE.BufferGeometry();
    this.dustPosAttr = new THREE.BufferAttribute(this.dustPos, 3);
    this.dustPosAttr.setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute('position', this.dustPosAttr);
    const material = new THREE.PointsMaterial({
      size: 0.03,
      color: 0x88aacc,
      blending: THREE.AdditiveBlending,
      transparent: true,
      opacity: 0.35,
      depthWrite: false,
      sizeAttenuation: true,
    });
    this.dust = new THREE.Points(geometry, material);
    this.dust.frustumCulled = false;
    this.scene.add(this.dust);
  }

  private updateDust(): void {
    if (!this.dust) return;
    for (let i = 0; i < this.DUST_COUNT; i++) {
      const i3 = i * 3;
      this.dustPos[i3] += this.dustVel[i3];
      this.dustPos[i3 + 1] += this.dustVel[i3 + 1];
      this.dustPos[i3 + 2] += this.dustVel[i3 + 2];
      if (this.dustPos[i3] > 4) this.dustPos[i3] = -4;
      else if (this.dustPos[i3] < -4) this.dustPos[i3] = 4;
      if (this.dustPos[i3 + 1] > 3) this.dustPos[i3 + 1] = -3;
      else if (this.dustPos[i3 + 1] < -3) this.dustPos[i3 + 1] = 3;
      if (this.dustPos[i3 + 2] > 4) this.dustPos[i3 + 2] = -4;
      else if (this.dustPos[i3 + 2] < -4) this.dustPos[i3 + 2] = 4;
    }
    if (this.dustPosAttr) this.dustPosAttr.needsUpdate = true;
  }

  /** Fade background/fog toward deep red on game over (and back on reset). */
  setGameOverMood(active: boolean): void {
    this.moodTarget = active ? 1 : 0;
  }

  private updateMood(): void {
    if (!this.scene || this.moodCurrent === this.moodTarget) return;
    const dir = this.moodTarget > this.moodCurrent ? 1 : -1;
    this.moodCurrent = Math.max(0, Math.min(1, this.moodCurrent + dir * 0.03));
    const c = this.moodColor.clone().lerp(this.gameOverColor, this.moodCurrent);
    if (this.scene.background instanceof THREE.Color) this.scene.background.copy(c);
    if (this.scene.fog) (this.scene.fog as THREE.FogExp2).color.copy(c);
  }

  /** Remove the oldest tracked splat and release its (non-shared) material. */
  private evictOldestSplat(): void {
    const oldest = this.splats.shift();
    if (!oldest) return;
    this.disposeSplatEntry(oldest);
  }

  /** Remove a splat quad; the quad geometry is shared so only the material is disposed. */
  private disposeSplatEntry(entry: SplatEntry): void {
    if (entry.mesh.parent) entry.mesh.parent.remove(entry.mesh);
    entry.material.dispose();
  }

  /** Clear all splats, impact rings, and particle pools from the scene. */
  clearSplats(): void {
    if (!this.scene) return;

    for (const entry of this.splats) {
      this.disposeSplatEntry(entry);
    }
    this.splats = [];
    for (const ring of this.impactRings) {
      this.scene.remove(ring.mesh);
      (ring.mesh.material as THREE.Material).dispose();
    }
    this.impactRings = [];
    this.pools?.clear();
    this.clearTrail();
  }

  /** Move ball to the hand position, mapping estimated depth (meters) to scene Z */
  private moveBallTo(x: number, y: number, depthM: number | null): void {
    if (!this.ball) return;

    // Smooth the values to reduce jitter (lerp toward target)
    const smoothing = 0.45; // increase so ball follows hand more responsively
    this.ballNormalizedX += (x - this.ballNormalizedX) * smoothing;
    this.ballNormalizedY += (y - this.ballNormalizedY) * smoothing;
    if (depthM !== null) {
      // 0 = hand at DEPTH_FAR_M (ball near camera, larger), 1 = at DEPTH_NEAR_M (ball at back, smaller)
      const normDepth = Math.max(0, Math.min(1, (this.DEPTH_FAR_M - depthM) / (this.DEPTH_FAR_M - this.DEPTH_NEAR_M)));
      // Z follows faster than x/y so depth motion reads clearly on screen
      this.ballNormalizedZ += (normDepth - this.ballNormalizedZ) * 0.6;
    }
    // else: depthM null → hold the previous z target

    // Map normalized coords (0-1) to scene coords
    const posX = (this.ballNormalizedX - 0.5) * 6;
    const posY = (0.5 - this.ballNormalizedY) * 4.5;
    const posZ = this.DEPTH_NEAR_Z + (this.DEPTH_FAR_Z - this.DEPTH_NEAR_Z) * this.ballNormalizedZ;
    const z = Math.max(-1.5, Math.min(4, posZ));
    this.ball.position.x = posX;
    this.ball.position.y = posY;
    this.ball.position.z = z;
  }

  /** Check if ball is currently grabbed */
  isBallGrabbed(): boolean {
    return this.ballGrabbed;
  }

  /** Check if ball is currently flying (thrown) */
  isBallFlying(): boolean {
    return this.ballPhysics.isFlying;
  }

  /** Get ball physics state for debugging/UI */
  getBallPhysicsState(): { velocityX: number; velocityY: number; velocityZ: number; isFlying: boolean } {
    return { ...this.ballPhysics };
  }

  /** Reset ball to starting position with a new random color */
  resetBall(): void {
    if (!this.scene) return;

    // Remove old ball if exists
    if (this.ball) {
      this.scene.remove(this.ball);
      this.ball.geometry.dispose();
      if (this.ball.material instanceof THREE.Material) {
        this.ball.material.dispose();
      }
      this.ball = undefined;
    }
    
    this.ballNormalizedX = 0.5;
    this.ballNormalizedY = 0.7; // Lower value for bottom, but visible
    this.ballNormalizedZ = this.BALL_SPAWN_NORM_Z;

    this.ballPhysics = {
      velocityX: 0,
      velocityY: 0,
      velocityZ: 0,
      isFlying: false,
    };
    this.ballGrabbed = false;
    this.nonGrabFrames = 0;
    this.ballDissolving = false;
    this.dissolveProgress = 0;

    // Reset transient impact FX so a fresh ball starts clean
    this.clearTrail();
    this.trauma = 0;
    this.timeScale = 1;
    this.hitStopHold = 0;
    this.hitStopRamp = 0;
    this.deformDecay = 0;

    // Create new ball with different color
    this.createBall(this.scene);
  }

  /** Render a single frame (called from external animation loop) */
  render(loop: () => void): void {
    if (!this.renderer || !this.scene || !this.camera) {
      return;
    }

    // Update ball physics each frame
    this.updatePhysics();

    loop();
    if (this.composer) {
      this.composer.render();
    } else {
      this.renderer.render(this.scene, this.camera);
    }
  }

  add(object: THREE.Object3D): void {
    this.scene?.add(object);
  }

  resize(width: number, height: number): void {
    if (!this.renderer || !this.camera) return;
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height, false);
    this.composer?.setSize(width, height);
  }

  /** Disable bloom once per session when sustained FPS is too low (auto-degrade). */
  disableBloom(): void {
    if (this.bloomPass && !this.bloomDisabled) {
      this.bloomPass.enabled = false;
      this.bloomDisabled = true;
      this.bloomAutoDegraded = true;
    }
  }

  /**
   * Toggle bloom for menu/preview phases where the full post chain is not
   * needed. A no-op while the auto-degrade guard has disabled bloom, so a
   * slow machine never gets it back.
   */
  setBloomEnabled(enabled: boolean): void {
    if (!this.bloomPass) return;
    if (enabled && this.bloomAutoDegraded) return;
    this.bloomPass.enabled = enabled;
    this.bloomDisabled = !enabled;
  }

  dispose(): void {
    if (this.animationId) {
      cancelAnimationFrame(this.animationId);
      this.animationId = undefined;
    }

    this.resizeObserver?.disconnect();
    this.resizeObserver = undefined;

    // Clear splats / particles / trail before disposing scene
    this.clearSplats();
    this.pools?.dispose();
    this.pools = undefined;

    // Dispose post-processing pipeline. three@0.128's EffectComposer has no
    // dispose() (added in a later release), so release its buffers manually.
    if (this.composer) {
      this.composer.renderTarget1.dispose();
      this.composer.renderTarget2.dispose();
      for (const pass of this.composer.passes) {
        const disposable = pass as { dispose?: () => void };
        if (typeof disposable.dispose === 'function') disposable.dispose();
      }
      const copyPass = this.composer.copyPass as { dispose?: () => void } | undefined;
      if (copyPass && typeof copyPass.dispose === 'function') copyPass.dispose();
      this.composer = undefined;
    }
    this.bloomPass = undefined;
    this.bloomDisabled = false;

    // Dispose trail + dust
    if (this.trail) {
      this.scene?.remove(this.trail);
      this.trail.geometry.dispose();
      (this.trail.material as THREE.Material).dispose();
      this.trail = undefined;
    }
    this.trailPosAttr = undefined;
    this.trailColAttr = undefined;
    this.trailHistory = [];
    if (this.dust) {
      this.scene?.remove(this.dust);
      this.dust.geometry.dispose();
      (this.dust.material as THREE.Material).dispose();
      this.dust = undefined;
    }
    this.dustPosAttr = undefined;

    // Dispose shared splat / ring geometries
    this.splatGeometry?.dispose();
    this.splatGeometry = undefined;
    this.impactRingGeometry?.dispose();
    this.impactRingGeometry = undefined;

    // Remove target set + level intro text
    this.disposeTargets();
    this.introToken++;
    this.disposeIntro();
    this.floorGrid = undefined;

    this.renderer?.dispose();
    this.renderer = undefined;
    this.scene = undefined;
    this.camera = undefined;
    this.canvas = undefined;
    this.ball = undefined;
    this.cube = undefined;

    // Reset physics + FX state
    this.ballPhysics = {
      velocityX: 0,
      velocityY: 0,
      velocityZ: 0,
      isFlying: false,
    };
    this.velocityTracker.positions = [];
    this.ballGrabbed = false;
    this.nonGrabFrames = 0;
    this.trauma = 0;
    this.timeScale = 1;
    this.hitStopHold = 0;
    this.hitStopRamp = 0;
    this.deformDecay = 0;
    this.streak = 0;
    this.moodTarget = 0;
    this.moodCurrent = 0;
  }

  ngOnDestroy(): void {
    this.dispose();
  }
}
