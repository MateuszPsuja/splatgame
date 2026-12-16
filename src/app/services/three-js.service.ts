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
  private target?: THREE.Group;
  private targetOuterRadius = 0;
  private targetInnerRadius = 0;
  private targetCenterX = 0;
  private targetCenterY = 0;
  private targetRing?: THREE.Mesh;
  private targetRingOriginalColor?: THREE.Color;
  private targetHalo?: THREE.Mesh;
  private bullseyeDot?: THREE.Mesh;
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
  private readonly ringBaseColor = new THREE.Color(0x33ff66);
  private scratchColor = new THREE.Color();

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
  private readonly moodColor = new THREE.Color(0x070a14);
  private readonly gameOverColor = new THREE.Color(0x2a0a10);
  private moodTarget = 0; // 0 = normal, 1 = game over
  private moodCurrent = 0;

  // Hit flash state
  private hitFlashProgress = 0;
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

  // Ball grab state
  private ballGrabbed = false;
  private ballNormalizedX = 0.5; // Start center X
  private ballNormalizedY = 0.7; // Lower value for bottom, but visible
  private ballNormalizedZ = 0; // Center of box on Z axis

  // Velocity tracking for throw mechanics
  private velocityTracker: VelocityTracker = {
    positions: [],
    maxSamples: 10, // Track last 10 samples for velocity calculation
  };

  // Ball physics state
  private ballPhysics: BallPhysics = {
    velocityX: 0,
    velocityY: 0,
    velocityZ: 0,
    isFlying: false,
  };

  // Physics constants
  private readonly THROW_MULTIPLIER = 6; // Amplify throw velocity
  private readonly DAMPING = 0.98; // Velocity damping per frame (less friction)
  private readonly DAMPING_Z = 0.995; // Less damping on Z to ensure ball reaches back wall
  private readonly GRAVITY = 0.001; // Slight gravity effect
  private readonly MIN_VELOCITY = 0.001; // Stop threshold
  private readonly MIN_THROW_VELOCITY = 0.1; // Minimum velocity to register as a throw
  private readonly MIN_Z_VELOCITY = -0.08; // Minimum Z velocity to ensure ball reaches back wall
  private readonly BACK_WALL_Z = -4.5; // Z position of back wall (inside the box)
  private readonly FRONT_WALL_Z = 4.5; // Z position of front wall
  private readonly SIDE_WALL_X = 2.8; // X boundary
  private readonly TOP_WALL_Y = 2.0; // Y top boundary
  private readonly BOTTOM_WALL_Y = -2.0; // Y bottom boundary
  private readonly BALL_RADIUS = 0.3; // Smaller ball

  constructor(private readonly zone: NgZone) {}

  init(canvas: HTMLCanvasElement): void {
    this.dispose();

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
    scene.background = new THREE.Color(0x070a14);
    scene.fog = new THREE.FogExp2(0x070a14, 0.055);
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

    // Create the target on the back wall (after renderer & camera assigned)
    this.createTarget();

    // Shared impact resources + particle pools
    this.splatGeometry = createSplatGeometry();
    this.impactRingGeometry = new THREE.RingGeometry(0.06, 0.105, 40);
    this.pools = new ParticlePools(scene, { floorY: this.BOTTOM_WALL_Y, backWallZ: this.BACK_WALL_Z });
    this.buildTrail();
    this.buildDust();

    // Post-processing: bloom -> vignette -> gamma -> dither (0.128 has no OutputPass)
    this.setupPostProcessing(width, height);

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
    const size = 10;

    // Cube geometry with inside-facing normals
    const geometry = new THREE.BoxGeometry(size, size, size);

    // Create materials for each face with grid pattern
    const materials = [
      this.createWallMaterial(0x1a2744), // right - dark blue
      this.createWallMaterial(0x1a2744), // left
      this.createWallMaterial(0x0f1a2e), // top - darker
      this.createWallMaterial(0x0a1220), // bottom - darkest
      this.createWallMaterial(0x1e3a5f), // front - lighter blue
      this.createWallMaterial(0x1e3a5f), // back
    ];

    const cube = new THREE.Mesh(geometry, materials);
    cube.geometry.scale(-1, 1, 1); // Flip normals to render inside
    scene.add(cube);

    this.cube = cube;

    // Add edge lines for the room
    const edges = new THREE.EdgesGeometry(new THREE.BoxGeometry(size - 0.01, size - 0.01, size - 0.01));
    const lineMaterial = new THREE.LineBasicMaterial({ color: 0x5eead4, opacity: 0.3, transparent: true });
    const wireframe = new THREE.LineSegments(edges, lineMaterial);
    scene.add(wireframe);

    // The play-space floor gives throws a sense of depth without adding heavy textures.
    const floorGrid = new THREE.GridHelper(8, 20, 0x245f76, 0x14253a);
    floorGrid.position.set(0, this.BOTTOM_WALL_Y - 0.03, -0.2);
    const gridMaterial = floorGrid.material as THREE.LineBasicMaterial;
    gridMaterial.transparent = true;
    gridMaterial.opacity = 0.38;
    scene.add(floorGrid);
    this.floorGrid = floorGrid;
  }

  /** Create a circular target on the back wall. Size ~1/4 of usable back-wall width. */
  private createTarget(): void {
    if (!this.scene) return;

    // Remove existing target if present
    if (this.target) {
      this.scene.remove(this.target);
      this.target.traverse((c) => {
        if ((c as any).geometry) (c as any).geometry.dispose && (c as any).geometry.dispose();
        if ((c as any).material instanceof THREE.Material) (c as any).material.dispose && (c as any).material.dispose();
      });
      this.target = undefined;
    }

    // Back wall available width (scene units) = 2 * SIDE_WALL_X
    const backWidth = this.SIDE_WALL_X * 2;
    // Make diameter two times bigger (user requested)
    const diameter = backWidth * 0.5; // 1/2 of back wall width
    const radius = diameter / 2;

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
    this.targetHalo = halo;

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
    this.bullseyeDot = bullseye;

    const ringMat = new THREE.MeshBasicMaterial({ color: 0x33ff66, transparent: true, opacity: 0.95, side: THREE.DoubleSide });
    const ring = new THREE.Mesh(ringGeom, ringMat);
    group.add(ring);
    this.targetRing = ring;
    this.targetRingOriginalColor = (ring.material as THREE.MeshBasicMaterial).color.clone();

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

    // Position group on back wall center
    group.position.set(0, 0, this.BACK_WALL_Z + 0.01);
    group.rotation.set(0, 0, 0);

    // Slightly increase renderOrder to ensure visibility over wall texture
    group.traverse((c) => { if ((c as any).renderOrder !== undefined) (c as any).renderOrder = 10; });

    this.scene.add(group);
    this.target = group;
    // store geometry values for hit testing
    this.targetOuterRadius = outerRadius;
    this.targetInnerRadius = innerRadius;
    this.targetCenterX = 0;
    this.targetCenterY = 0;
    console.log(`Created target on back wall with radius ${radius.toFixed(2)}`);
  }

  private createWallMaterial(color: number): THREE.MeshStandardMaterial {
    return new THREE.MeshStandardMaterial({
      color,
      // three@0.128 culls the mirrored room geometry entirely with BackSide
      // (scale(-1,1,1) flips apparent winding); DoubleSide keeps the inside
      // faces visible with the inward normals the mirror produces.
      side: THREE.DoubleSide,
      metalness: 0.1,
      roughness: 0.8,
      // Ghost shell: additive blending keeps unlit wall areas see-through while
      // the lit glow pools add over the background. Low opacity keeps the box
      // barely visible; opacity scales the glow contribution.
      transparent: true,
      blending: THREE.AdditiveBlending,
      opacity: 0.12,
      depthWrite: false,
    });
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
    const posZ = 1.5 + this.ballNormalizedZ * 15;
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

  /** Update ball based on hand position and grab state */
  updateBall(handX: number, handY: number, handZ: number, isGrabbing: boolean, isRightHand: boolean): void {
    if (!this.ball) return;

    // Only right hand can grab
    if (!isRightHand) {
      return;
    }

    // If ball is flying (thrown), don't allow grabbing until it stops
    if (this.ballPhysics.isFlying) {
      return;
    }

    // Start grabbing: need grab gesture AND hand near ball (x,y proximity check)
    if (!this.ballGrabbed && isGrabbing && this.isHandNearBall(handX, handY)) {
      this.ballGrabbed = true;
      this.velocityTracker.positions = []; // Reset velocity tracking
      this.clearTrail();
      this.ballGrabbed$.next();
      console.log('Ball grabbed!');
    }

    // While grabbed, keep moving ball with hand and track velocity
    if (this.ballGrabbed && isGrabbing) {
      this.trackVelocity(handX, handY, handZ);
      this.moveBallTo(handX, handY, handZ);
    }

    // Stop grabbing: release gesture (open hand) - calculate throw velocity
    if (this.ballGrabbed && !isGrabbing) {
      this.ballGrabbed = false;
      this.calculateAndApplyThrowVelocity();
      // Stretch along the throw axis (mostly -Z toward the back wall).
      if (this.ballPhysics.isFlying) this.triggerDeform(2, 0.35);
      this.ballThrown$.next();
      console.log('Ball released with throw!');
    }
  }

  /** Track hand position for velocity calculation */
  private trackVelocity(x: number, y: number, z: number): void {
    const now = performance.now();
    this.velocityTracker.positions.push({ x, y, z, time: now });
    
    // Keep only the last N samples
    if (this.velocityTracker.positions.length > this.velocityTracker.maxSamples) {
      this.velocityTracker.positions.shift();
    }
  }

  /** Calculate throw velocity from tracked positions */
  private calculateAndApplyThrowVelocity(): void {
    const positions = this.velocityTracker.positions;
    
    if (positions.length < 3) {
      // Not enough samples, no throw
      console.log('Not enough velocity samples for throw');
      return;
    }

    // Calculate velocity from recent samples (weighted toward most recent)
    const recentSamples = positions.slice(-5); // Use last 5 samples
    let totalVelocityX = 0;
    let totalVelocityY = 0;
    let totalVelocityZ = 0;
    let totalWeight = 0;

    for (let i = 1; i < recentSamples.length; i++) {
      const prev = recentSamples[i - 1];
      const curr = recentSamples[i];
      const dt = (curr.time - prev.time) / 1000; // Convert to seconds
      
      if (dt > 0) {
        const weight = i; // More recent samples get higher weight
        totalVelocityX += ((curr.x - prev.x) / dt) * weight;
        totalVelocityY += ((curr.y - prev.y) / dt) * weight;
        totalVelocityZ += ((curr.z - prev.z) / dt) * weight;
        totalWeight += weight;
      }
    }

    if (totalWeight > 0) {
      // Calculate weighted average velocity
      const avgVelocityX = totalVelocityX / totalWeight;
      const avgVelocityY = totalVelocityY / totalWeight;
      const avgVelocityZ = totalVelocityZ / totalWeight;

      // Apply throw multiplier - primarily interested in Z (depth) movement
      // Negative Z velocity means moving toward camera, which should throw ball away (negative scene Z)
      this.ballPhysics.velocityX = avgVelocityX * this.THROW_MULTIPLIER * 0.5; // increase horizontal sensitivity
      this.ballPhysics.velocityY = -avgVelocityY * this.THROW_MULTIPLIER * 0.2;
      this.ballPhysics.velocityZ = avgVelocityZ * this.THROW_MULTIPLIER * 0.8; // Z movement for throwing
      
      // Ensure Z velocity is always negative (toward back wall) and strong enough to reach it
      if (this.ballPhysics.velocityZ > this.MIN_Z_VELOCITY) {
        this.ballPhysics.velocityZ = this.MIN_Z_VELOCITY;
      }
      
      this.ballPhysics.isFlying = true;
      console.log(`Throw velocity: X=${this.ballPhysics.velocityX.toFixed(3)}, Y=${this.ballPhysics.velocityY.toFixed(3)}, Z=${this.ballPhysics.velocityZ.toFixed(3)}`);
    } else {
      // No velocity samples - still throw with minimum velocity
      this.ballPhysics.velocityZ = this.MIN_Z_VELOCITY;
      this.ballPhysics.isFlying = true;
      console.log('No velocity data, applying minimum throw');
    }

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

    const now = performance.now();

    if (this.target) {
      this.target.rotation.z += 0.0025;
      if (this.targetHalo) {
        const haloMat = this.targetHalo.material as THREE.MeshBasicMaterial;
        haloMat.opacity = 0.06 + ((Math.sin(now * 0.003) + 1) * 0.025);
      }
      if (this.bullseyeDot) {
        const pulse = 1 + Math.sin(now * 0.004) * 0.02;
        this.bullseyeDot.scale.set(pulse, pulse, 1);
      }
    }

    // Streak-driven target ring color: lerp toward gold at streak >= 3.
    if (this.targetRing && this.targetRingOriginalColor) {
      const streakFactor = this.streak >= 3 ? Math.min((this.streak - 2) / 4, 1) : 0;
      this.ringBaseColor.copy(this.targetRingOriginalColor).lerp(this.goldColor, streakFactor);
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

    // Update hit flash animation (ring scale + light falloff) even when ball isn't flying
    if (this.hitFlashProgress > 0) {
      const t = this.hitFlashProgress / this.hitFlashDuration; // 1 -> start, 0 -> end
      const ease = Math.pow(t, 0.4);
      if (this.targetRing) {
        const scale = 1 + 0.6 * ease;
        this.targetRing.scale.set(scale, scale, 1);
        const mat = this.targetRing.material as THREE.MeshBasicMaterial;
        const flashCol = this.ringBaseColor.clone().lerp(new THREE.Color(0x66ff88), 0.9 * ease);
        mat.color.copy(flashCol);
      }

      if (this.hitLight) {
        this.hitLight.intensity = 4 * ease;
      }

      this.hitFlashProgress -= 0.04;
      if (this.hitFlashProgress <= 0) {
        this.hitFlashProgress = 0;
        if (this.targetRing) {
          this.targetRing.scale.set(1, 1, 1);
          const mat = this.targetRing.material as THREE.MeshBasicMaterial;
          mat.color.copy(this.ringBaseColor);
        }
      }
    } else if (this.targetRing) {
      // Keep the ring at its streak-tinted base color when not flashing.
      const mat = this.targetRing.material as THREE.MeshBasicMaterial;
      mat.color.copy(this.ringBaseColor);
    }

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

    // Ensure Z velocity stays strong enough to reach back wall
    if (this.ballPhysics.velocityZ > this.MIN_Z_VELOCITY) {
      this.ballPhysics.velocityZ = this.MIN_Z_VELOCITY;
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
      // Check if impact hits target ring, and whether it is a bullseye.
      let hitTarget = false;
      let bullseye = false;
      try {
        const dx = pos.x - this.targetCenterX;
        const dy = pos.y - this.targetCenterY;
        const dist = Math.sqrt(dx * dx + dy * dy);
        if (this.targetOuterRadius > 0) {
          // Consider a hit if impact is inside the outer radius (inside the circle).
          const eps = Math.max(0.05, this.targetOuterRadius * 0.05);
          hitTarget = dist <= this.targetOuterRadius + eps;
          bullseye = hitTarget && dist <= this.targetOuterRadius * 0.3;
        }
      } catch (e) {
        hitTarget = false;
      }

      const miss = !hitTarget;
      this.createSplat(pos.x, pos.y, this.currentBallColor, miss, bullseye);

      if (hitTarget) {
        console.log('Target hit at', pos.x.toFixed(2), pos.y.toFixed(2), bullseye ? '(BULLSEYE)' : '');
        // Screen-space coords for the DOM score popup (listener fills in the text).
        const screen = this.projectToScreen(pos.x, pos.y, this.BACK_WALL_Z);
        this.targetHit$.next({ bullseye });
        this.scorePopup$.next({ x: screen.x, y: screen.y, color: this.currentBallColor, bullseye });

        // Trauma: a bigger kick for a bullseye, plus hit-stop on the bullseye.
        this.trauma = Math.min(1, this.trauma + (bullseye ? 0.45 : 0.2));
        if (bullseye) this.triggerHitStop();

        // Trigger visual hit flash: scale the ring briefly and spawn a point light
        this.hitFlashProgress = this.hitFlashDuration;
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
      console.log('Hit back wall - dissolving!');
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

    // Reset position to default
    this.ballNormalizedX = 0.5;
    this.ballNormalizedY = 0.7; // Lower value for bottom, but visible
    this.ballNormalizedZ = 0;

    // Reset physics
    this.ballPhysics = {
      velocityX: 0,
      velocityY: 0,
      velocityZ: 0,
      isFlying: false,
    };
    this.ballGrabbed = false;
    this.ballDissolving = false;
    this.dissolveProgress = 0;
    this.clearTrail();
    this.deformDecay = 0;

    // Create new ball with different color
    this.createBall(this.scene);
    console.log('New ball spawned!');
  }

  /** Sync normalized coordinates from ball's current 3D position */
  private syncNormalizedFromBallPosition(): void {
    if (!this.ball) return;
    
    // Reverse mapping from scene coords to normalized coords
    this.ballNormalizedX = (this.ball.position.x / 6) + 0.5;
    this.ballNormalizedY = 0.5 - (this.ball.position.y / 4.5);
    this.ballNormalizedZ = (this.ball.position.z - 1.5) / 15;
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
      this.ball.scale.set(1, 1, 1);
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
    console.log('Cleared all splats');
  }

  /** Move ball to normalized position including z with smoothing */
  private moveBallTo(x: number, y: number, z: number): void {
    if (!this.ball) return;
    
    // Smooth the values to reduce jitter (lerp toward target)
    const smoothing = 0.45; // increase so ball follows hand more responsively
    this.ballNormalizedX += (x - this.ballNormalizedX) * smoothing;
    this.ballNormalizedY += (y - this.ballNormalizedY) * smoothing;
    this.ballNormalizedZ += (z - this.ballNormalizedZ) * smoothing;

    // Map normalized coords (0-1) to scene coords
    const posX = (this.ballNormalizedX - 0.5) * 6;
    const posY = (0.5 - this.ballNormalizedY) * 4.5;
    // Z mapping: hand closer to camera (negative z) = ball at back of box (lower posZ)
    // hand further from camera (positive z) = ball closer to camera (higher posZ)
    const posZ = 1.5 + this.ballNormalizedZ * 15;
    this.ball.position.x = posX;
    this.ball.position.y = posY;
    this.ball.position.z = Math.max(-1, Math.min(4, posZ));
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
    this.ballNormalizedZ = 0;
    
    this.ballPhysics = {
      velocityX: 0,
      velocityY: 0,
      velocityZ: 0,
      isFlying: false,
    };
    this.ballGrabbed = false;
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
    console.log('Ball reset to starting position');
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

    // Remove target if present
    if (this.target && this.scene) {
      this.scene.remove(this.target);
      this.target.traverse((c) => {
        if ((c as any).geometry) (c as any).geometry.dispose && (c as any).geometry.dispose();
        if ((c as any).material instanceof THREE.Material) (c as any).material.dispose && (c as any).material.dispose();
      });
      this.target = undefined;
    }
    this.targetRing = undefined;
    this.targetHalo = undefined;
    this.bullseyeDot = undefined;
    this.floorGrid = undefined;

    this.renderer?.dispose();
    this.renderer = undefined;
    this.scene = undefined;
    this.camera = undefined;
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
