import { Injectable, NgZone, OnDestroy } from '@angular/core';
import * as THREE from 'three';
import { Subject } from 'rxjs';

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

interface PaintDroplet {
  mesh: THREE.Mesh;
  velocity: THREE.Vector2;
  age: number;
  duration: number;
  spin: number;
}

interface SplatImpact {
  group: THREE.Group;
  mainSplat: THREE.Mesh;
  shine: THREE.Mesh;
  runningDrips: Array<{ mesh: THREE.Mesh; anchorY: number; finalY: number; delay: number }>;
  age: number;
}

interface ImpactRing {
  mesh: THREE.Mesh;
  age: number;
  duration: number;
}

@Injectable({ providedIn: 'root' })
export class ThreeJsService implements OnDestroy {
  private renderer?: THREE.WebGLRenderer;
  private scene?: THREE.Scene;
  private camera?: THREE.PerspectiveCamera;
  private animationId?: number;
  private ball?: THREE.Mesh;
  private cube?: THREE.Mesh;
  private splats: THREE.Group[] = [];
  private paintDroplets: PaintDroplet[] = [];
  private splatImpacts: SplatImpact[] = [];
  private impactRings: ImpactRing[] = [];
  private resizeObserver?: ResizeObserver;
  // Bound splat groups so long sessions cannot grow the scene without limit
  private readonly MAX_SPLATS = 24;
  private target?: THREE.Group;
  private targetOuterRadius = 0;
  private targetInnerRadius = 0;
  private targetCenterX = 0;
  private targetCenterY = 0;
  private targetRing?: THREE.Mesh;
  private targetRingOriginalColor?: THREE.Color;
  private targetHalo?: THREE.Mesh;

  // Hit flash state
  private hitFlashProgress = 0;
  private readonly hitFlashDuration = 0.5; // seconds (approx, frame-based)
  private hitLight?: THREE.PointLight;
  private hitLightLife = 0;
  readonly targetHit$ = new Subject<void>();
  readonly targetMiss$ = new Subject<void>();
  readonly ballGrabbed$ = new Subject<void>();
  readonly ballThrown$ = new Subject<void>();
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
    renderer.setPixelRatio(window.devicePixelRatio);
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

    this.attachResizeObserver(canvas);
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
      side: THREE.BackSide,
      metalness: 0.1,
      roughness: 0.8,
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
      emissive: new THREE.Color(this.currentBallColor).multiplyScalar(0.2),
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
    if (this.target) {
      this.target.rotation.z += 0.0025;
      if (this.targetHalo) {
        const haloMat = this.targetHalo.material as THREE.MeshBasicMaterial;
        haloMat.opacity = 0.06 + ((Math.sin(performance.now() * 0.003) + 1) * 0.025);
      }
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

      // Update hit flash animation (ring scale + light falloff) even when ball isn't flying
      if (this.hitFlashProgress > 0) {
        const t = this.hitFlashProgress / this.hitFlashDuration; // 1 -> start, 0 -> end
        const ease = Math.pow(t, 0.4);
        if (this.targetRing) {
          const scale = 1 + 0.6 * ease;
          this.targetRing.scale.set(scale, scale, 1);
          const mat = this.targetRing.material as THREE.MeshBasicMaterial;
          if (this.targetRingOriginalColor) {
            const flashCol = this.targetRingOriginalColor.clone().lerp(new THREE.Color(0x66ff88), 0.9 * ease);
            mat.color.copy(flashCol);
          }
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
            if (this.targetRingOriginalColor) mat.color.copy(this.targetRingOriginalColor);
          }
        }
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

    // Apply velocity to ball position
    this.ball.position.x += this.ballPhysics.velocityX;
    this.ball.position.y += this.ballPhysics.velocityY;
    this.ball.position.z += this.ballPhysics.velocityZ;

    // Apply gravity (ball falls down over time)
    this.ballPhysics.velocityY -= this.GRAVITY;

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
      // Check if impact hits target ring
      let hitTarget = false;
      try {
        const dx = pos.x - this.targetCenterX;
        const dy = pos.y - this.targetCenterY;
        const dist = Math.sqrt(dx * dx + dy * dy);
        if (this.targetOuterRadius > 0) {
          // Consider a hit if impact is inside the outer radius (inside the circle).
          // Add a small epsilon tolerance to account for mapping/precision differences.
          const eps = Math.max(0.05, this.targetOuterRadius * 0.05);
          hitTarget = dist <= this.targetOuterRadius + eps;
        }
      } catch (e) {
        hitTarget = false;
      }

      // Create splat at impact position using ball's color
      this.createSplat(pos.x, pos.y, this.currentBallColor);

      if (hitTarget) {
        // Notify listeners that the target was hit
        console.log('Target hit at', pos.x.toFixed(2), pos.y.toFixed(2));
        this.targetHit$.next();

        // Trigger visual hit flash: scale the ring briefly and spawn a green point light
        this.hitFlashProgress = this.hitFlashDuration;
        // create / reset hit light
        if (this.scene) {
          if (this.hitLight) {
            this.scene.remove(this.hitLight);
            this.hitLight.dispose && (this.hitLight.dispose as any)();
            this.hitLight = undefined;
          }
          this.hitLight = new THREE.PointLight(0x66ff88, 3, 6, 2);
          this.hitLight.position.set(pos.x, pos.y, this.BACK_WALL_Z + 0.5);
          this.scene.add(this.hitLight);
          this.hitLightLife = 1.0; // life scalar (will be ramped down in update)
        }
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
      // If not a hit on the target, count as a miss
      if (!hitTarget) {
        try { this.targetMiss$.next(); } catch (e) { /* ignore */ }
      }
      console.log('Hit back wall - dissolving!');
      return;
    }

    // Front wall collision (Z positive direction)
    if (pos.z + radius >= this.FRONT_WALL_Z) {
      pos.z = this.FRONT_WALL_Z - radius;
      this.ballPhysics.velocityZ = -this.ballPhysics.velocityZ * bounceFactor;
    }

    // Side walls (X)
    if (pos.x - radius <= -this.SIDE_WALL_X) {
      pos.x = -this.SIDE_WALL_X + radius;
      this.ballPhysics.velocityX = -this.ballPhysics.velocityX * bounceFactor;
    }
    if (pos.x + radius >= this.SIDE_WALL_X) {
      pos.x = this.SIDE_WALL_X - radius;
      this.ballPhysics.velocityX = -this.ballPhysics.velocityX * bounceFactor;
    }

    // Top/Bottom walls (Y)
    if (pos.y - radius <= this.BOTTOM_WALL_Y) {
      pos.y = this.BOTTOM_WALL_Y + radius;
      this.ballPhysics.velocityY = -this.ballPhysics.velocityY * bounceFactor;
    }
    if (pos.y + radius >= this.TOP_WALL_Y) {
      pos.y = this.TOP_WALL_Y - radius;
      this.ballPhysics.velocityY = -this.ballPhysics.velocityY * bounceFactor;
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

  /** Create a paint splat on the back wall */
  private createSplat(x: number, y: number, color: number): void {
    if (!this.scene) return;
    
    // Create main splat circle with irregular shape
    const splatGroup = new THREE.Group();
    
    // Main splat blob: an irregular silhouette looks much more like thrown paint than a circle.
    const mainRadius = 0.4 + Math.random() * 0.3;
    const splatShape = new THREE.Shape();
    const pointCount = 14;
    for (let i = 0; i < pointCount; i++) {
      const angle = (i / pointCount) * Math.PI * 2;
      const radius = mainRadius * (0.72 + Math.random() * 0.42);
      const px = Math.cos(angle) * radius;
      const py = Math.sin(angle) * radius;
      if (i === 0) splatShape.moveTo(px, py);
      else splatShape.lineTo(px, py);
    }
    splatShape.closePath();
    const mainGeometry = new THREE.ShapeGeometry(splatShape, 24);
    const mainMaterial = new THREE.MeshBasicMaterial({
      color,
      transparent: true,
      opacity: 0.9,
      side: THREE.DoubleSide,
    });
    const mainSplat = new THREE.Mesh(mainGeometry, mainMaterial);
    splatGroup.add(mainSplat);

    const shine = new THREE.Mesh(
      new THREE.CircleGeometry(mainRadius * 0.17, 16),
      new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.2, side: THREE.DoubleSide }),
    );
    shine.position.set(-mainRadius * 0.2, mainRadius * 0.26, 0.008);
    splatGroup.add(shine);

    // Add smaller drips/splatters around the main blob
    const numDrips = 5 + Math.floor(Math.random() * 8);
    for (let i = 0; i < numDrips; i++) {
      const dripRadius = 0.05 + Math.random() * 0.15;
      const dripGeometry = new THREE.CircleGeometry(dripRadius, 16);
      const dripMaterial = new THREE.MeshBasicMaterial({
        color,
        transparent: true,
        opacity: 0.8,
        side: THREE.DoubleSide,
      });
      const drip = new THREE.Mesh(dripGeometry, dripMaterial);
      
      // Position drips around the main splat
      const angle = Math.random() * Math.PI * 2;
      const distance = mainRadius + Math.random() * 0.5;
      drip.position.x = Math.cos(angle) * distance;
      drip.position.y = Math.sin(angle) * distance;
      drip.position.z = 0.001 * i; // Slight z offset to prevent z-fighting
      
      splatGroup.add(drip);
    }

    // Add some elongated drips (paint running down)
    const runningDrips: Array<{ mesh: THREE.Mesh; anchorY: number; finalY: number; delay: number }> = [];
    const numRunningDrips = 2 + Math.floor(Math.random() * 3);
    for (let i = 0; i < numRunningDrips; i++) {
      const dripWidth = 0.03 + Math.random() * 0.06;
      const dripHeight = 0.2 + Math.random() * 0.4;
      const dripGeometry = new THREE.PlaneGeometry(dripWidth, dripHeight);
      const dripMaterial = new THREE.MeshBasicMaterial({
        color,
        transparent: true,
        opacity: 0.7,
        side: THREE.DoubleSide,
      });
      const drip = new THREE.Mesh(dripGeometry, dripMaterial);
      
      // Grow the long drips down from the splat after the impact bloom.
      drip.position.x = (Math.random() - 0.5) * mainRadius;
      const anchorY = -mainRadius + 0.02;
      const finalY = -mainRadius - dripHeight / 2 - Math.random() * 0.2;
      drip.position.y = anchorY;
      drip.position.z = 0.002;
      drip.scale.y = 0.05;
      
      splatGroup.add(drip);
      runningDrips.push({ mesh: drip, anchorY, finalY, delay: 10 + i * 5 + Math.random() * 6 });
    }

    // Position the splat group on the back wall
    splatGroup.position.set(x, y, this.BACK_WALL_Z + 0.01);
    
    // Add slight random rotation for variety
    splatGroup.rotation.z = Math.random() * Math.PI * 2;
    splatGroup.scale.setScalar(0.08);
    
    this.scene.add(splatGroup);
    // Evict oldest splats first so the scene stays within the memory cap
    while (this.splats.length >= this.MAX_SPLATS) {
      this.evictOldestSplat();
    }
    this.splats.push(splatGroup); // Track groups for cleanup
    this.splatImpacts.push({ group: splatGroup, mainSplat, shine, runningDrips, age: 0 });
    this.createImpactBurst(x, y, color);
    
    console.log(`Created splat at (${x.toFixed(2)}, ${y.toFixed(2)}) with color ${color.toString(16)}`);
  }

  /** Run the brief, high-energy part of every paint impact. */
  private updateImpactEffects(): void {
    for (let i = this.splatImpacts.length - 1; i >= 0; i--) {
      const impact = this.splatImpacts[i];
      impact.age += 1;
      const bloom = Math.min(impact.age / 11, 1);
      // Overshoot once, then settle: paint should feel elastic, not like a UI scale animation.
      const scale = bloom < 1
        ? 0.08 + 0.92 * (1 - Math.pow(1 - bloom, 3)) + Math.sin(bloom * Math.PI) * 0.14
        : 1;
      const wobble = impact.age < 18 ? Math.sin(impact.age * 0.45) * 0.025 : 0;
      impact.group.scale.set(scale * (1 + wobble), scale * (1 - wobble * 0.8), 1);

      const mainMaterial = impact.mainSplat.material as THREE.MeshBasicMaterial;
      mainMaterial.opacity = Math.min(0.92, 0.22 + bloom * 0.7);
      const shineMaterial = impact.shine.material as THREE.MeshBasicMaterial;
      shineMaterial.opacity = Math.max(0.08, 0.34 - impact.age * 0.008);

      impact.runningDrips.forEach(({ mesh, anchorY, finalY, delay }) => {
        const grow = Math.max(0, Math.min(1, (impact.age - delay) / 18));
        const eased = 1 - Math.pow(1 - grow, 2);
        mesh.scale.y = Math.max(0.05, eased);
        mesh.position.y = anchorY + (finalY - anchorY) * eased;
      });

      if (impact.age > 52) this.splatImpacts.splice(i, 1);
    }

    for (let i = this.paintDroplets.length - 1; i >= 0; i--) {
      const droplet = this.paintDroplets[i];
      droplet.age += 1;
      droplet.mesh.position.x += droplet.velocity.x;
      droplet.mesh.position.y += droplet.velocity.y;
      droplet.velocity.y -= 0.0045;
      droplet.mesh.rotation.z += droplet.spin;
      const life = droplet.age / droplet.duration;
      droplet.mesh.scale.setScalar(1 + life * 0.75);
      (droplet.mesh.material as THREE.MeshBasicMaterial).opacity = Math.max(0, 0.95 - life * 1.1);

      if (life >= 1) {
        this.scene?.remove(droplet.mesh);
        droplet.mesh.geometry.dispose();
        (droplet.mesh.material as THREE.Material).dispose();
        this.paintDroplets.splice(i, 1);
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
        ring.mesh.geometry.dispose();
        (ring.mesh.material as THREE.Material).dispose();
        this.impactRings.splice(i, 1);
      }
    }
  }

  /** Create the transient droplets and expanding ring that sell the paint impact. */
  private createImpactBurst(x: number, y: number, color: number): void {
    if (!this.scene) return;

    const ring = new THREE.Mesh(
      new THREE.RingGeometry(0.06, 0.105, 40),
      new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.58, side: THREE.DoubleSide }),
    );
    ring.position.set(x, y, this.BACK_WALL_Z + 0.025);
    this.scene.add(ring);
    this.impactRings.push({ mesh: ring, age: 0, duration: 18 });

    const dropletCount = 18 + Math.floor(Math.random() * 9);
    for (let i = 0; i < dropletCount; i++) {
      const angle = Math.random() * Math.PI * 2;
      const speed = 0.025 + Math.random() * 0.075;
      const radius = 0.018 + Math.random() * 0.052;
      const droplet = new THREE.Mesh(
        new THREE.CircleGeometry(radius, 10),
        new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.95, side: THREE.DoubleSide }),
      );
      droplet.position.set(x + Math.cos(angle) * 0.08, y + Math.sin(angle) * 0.08, this.BACK_WALL_Z + 0.035 + i * 0.0005);
      droplet.scale.setScalar(0.35 + Math.random() * 0.35);
      this.scene.add(droplet);
      this.paintDroplets.push({
        mesh: droplet,
        velocity: new THREE.Vector2(Math.cos(angle) * speed, Math.sin(angle) * speed + 0.012),
        age: 0,
        duration: 12 + Math.random() * 16,
        spin: (Math.random() - 0.5) * 0.35,
      });
    }
  }

  

  /** Remove the oldest tracked splat group and release its GPU resources. */
  private evictOldestSplat(): void {
    const oldest = this.splats.shift();
    if (!oldest) return;
    this.disposeSplatGroup(oldest);
    const impactIndex = this.splatImpacts.findIndex((impact) => impact.group === oldest);
    if (impactIndex >= 0) this.splatImpacts.splice(impactIndex, 1);
  }

  /** Remove a splat group from the scene and dispose its geometries/materials. */
  private disposeSplatGroup(group: THREE.Group): void {
    if (group.parent) group.parent.remove(group);
    group.traverse((child) => {
      if (child instanceof THREE.Mesh) {
        child.geometry.dispose();
        if (child.material instanceof THREE.Material) {
          child.material.dispose();
        }
      }
    });
  }

  /** Clear all splats from the scene */
  clearSplats(): void {
    if (!this.scene) return;

    // Remove all splat groups and dispose their resources
    for (const group of this.splats) {
      this.disposeSplatGroup(group);
    }
    this.splats = [];
    for (const droplet of this.paintDroplets) {
      this.scene.remove(droplet.mesh);
      droplet.mesh.geometry.dispose();
      (droplet.mesh.material as THREE.Material).dispose();
    }
    this.paintDroplets = [];
    for (const ring of this.impactRings) {
      this.scene.remove(ring.mesh);
      ring.mesh.geometry.dispose();
      (ring.mesh.material as THREE.Material).dispose();
    }
    this.impactRings = [];
    this.splatImpacts = [];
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
    this.renderer.render(this.scene, this.camera);
  }

  add(object: THREE.Object3D): void {
    this.scene?.add(object);
  }

  resize(width: number, height: number): void {
    if (!this.renderer || !this.camera) return;
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height, false);
  }

  dispose(): void {
    if (this.animationId) {
      cancelAnimationFrame(this.animationId);
      this.animationId = undefined;
    }

    this.resizeObserver?.disconnect();
    this.resizeObserver = undefined;

    // Clear splats before disposing scene
    this.clearSplats();

    // Remove target if present
    if (this.target && this.scene) {
      this.scene.remove(this.target);
      this.target.traverse((c) => {
        if ((c as any).geometry) (c as any).geometry.dispose && (c as any).geometry.dispose();
        if ((c as any).material instanceof THREE.Material) (c as any).material.dispose && (c as any).material.dispose();
      });
      this.target = undefined;
    }

    // No particle bursts to clean up (particle effect removed)
    
    this.renderer?.dispose();
    this.renderer = undefined;
    this.scene = undefined;
    this.camera = undefined;
    this.ball = undefined;
    this.cube = undefined;
    
    // Reset physics state
    this.ballPhysics = {
      velocityX: 0,
      velocityY: 0,
      velocityZ: 0,
      isFlying: false,
    };
    this.velocityTracker.positions = [];
    this.ballGrabbed = false;
  }

  ngOnDestroy(): void {
    this.dispose();
  }
}
