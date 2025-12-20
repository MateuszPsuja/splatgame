import { Injectable, NgZone, OnDestroy } from '@angular/core';
import * as THREE from 'three';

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

@Injectable({ providedIn: 'root' })
export class ThreeJsService implements OnDestroy {
  private renderer?: THREE.WebGLRenderer;
  private scene?: THREE.Scene;
  private camera?: THREE.PerspectiveCamera;
  private animationId?: number;
  private ball?: THREE.Mesh;
  private cube?: THREE.Mesh;

  // Ball grab state
  private ballGrabbed = false;
  private ballNormalizedX = 0.5; // Start center
  private ballNormalizedY = 0.65; // Bottom area (visible)
  private ballNormalizedZ = 0; // Z position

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
  private readonly DAMPING = 0.95; // Velocity damping per frame
  private readonly GRAVITY = 0.001; // Slight gravity effect
  private readonly MIN_VELOCITY = 0.001; // Stop threshold
  private readonly MIN_THROW_VELOCITY = 0.1; // Minimum velocity to register as a throw
  private readonly BACK_WALL_Z = -4.5; // Z position of back wall (inside the box)
  private readonly FRONT_WALL_Z = 4.5; // Z position of front wall
  private readonly SIDE_WALL_X = 2.8; // X boundary
  private readonly TOP_WALL_Y = 2.0; // Y top boundary
  private readonly BOTTOM_WALL_Y = -2.0; // Y bottom boundary
  private readonly BALL_RADIUS = 0.5;

  constructor(private readonly zone: NgZone) {}

  init(canvas: HTMLCanvasElement): void {
    this.dispose();

    const width = canvas.clientWidth;
    const height = canvas.clientHeight;

    const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
    renderer.setSize(width, height, false);
    renderer.setPixelRatio(window.devicePixelRatio);

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x0a0f1c);

    const camera = new THREE.PerspectiveCamera(90, width / height, 0.1, 1000);
    camera.position.set(0, 0, 3); // Moved back to see more of the room

    // Ambient light for overall illumination
    const ambientLight = new THREE.AmbientLight(0xffffff, 0.5);
    scene.add(ambientLight);

    // Point light at center
    const pointLight = new THREE.PointLight(0xffffff, 1.2, 100);
    pointLight.position.set(0, 2, 2);
    scene.add(pointLight);

    // Create the inside-of-cube room
    this.createRoom(scene);

    // Create the red ball
    this.createBall(scene);

    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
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
  }

  private createWallMaterial(color: number): THREE.MeshStandardMaterial {
    return new THREE.MeshStandardMaterial({
      color,
      side: THREE.BackSide,
      metalness: 0.1,
      roughness: 0.8,
    });
  }

  private createBall(scene: THREE.Scene): void {
    const geometry = new THREE.SphereGeometry(0.5, 32, 32);
    const material = new THREE.MeshStandardMaterial({
      color: 0xff3333,
      metalness: 0.3,
      roughness: 0.4,
      emissive: 0x331111,
    });

    const ball = new THREE.Mesh(geometry, material);
    const posX = (this.ballNormalizedX - 0.5) * 6;
    const posY = (0.5 - this.ballNormalizedY) * 4.5;
    const posZ = 1.5 - this.ballNormalizedZ * 15;
    ball.position.set(posX, posY, posZ);
    scene.add(ball);

    this.ball = ball;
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
      this.ballPhysics.velocityX = -avgVelocityX * this.THROW_MULTIPLIER * 0.25;
      this.ballPhysics.velocityY = -avgVelocityY * this.THROW_MULTIPLIER * 0.2;
      this.ballPhysics.velocityZ = avgVelocityZ * this.THROW_MULTIPLIER * 0.8; // Z movement for throwing
      
      // Always throw when released - apply minimum forward velocity if too weak
      const totalVelocity = Math.sqrt(
        this.ballPhysics.velocityX ** 2 + 
        this.ballPhysics.velocityY ** 2 + 
        this.ballPhysics.velocityZ ** 2
      );

      // If throw is too weak, give it a minimum forward push
      if (totalVelocity < this.MIN_THROW_VELOCITY) {
        this.ballPhysics.velocityZ = -0.15; // Gentle forward push toward back wall
      }
      
      this.ballPhysics.isFlying = true;
      console.log(`Throw velocity: X=${this.ballPhysics.velocityX.toFixed(3)}, Y=${this.ballPhysics.velocityY.toFixed(3)}, Z=${this.ballPhysics.velocityZ.toFixed(3)}`);
    } else {
      // No velocity samples - still throw with minimum velocity
      this.ballPhysics.velocityZ = -0.15;
      this.ballPhysics.isFlying = true;
      console.log('No velocity data, applying minimum throw');
    }

    // Clear velocity tracker
    this.velocityTracker.positions = [];
  }

  /** Update ball physics - call this every frame */
  updatePhysics(): void {
    if (!this.ball || !this.ballPhysics.isFlying) return;

    // Apply velocity to ball position
    this.ball.position.x += this.ballPhysics.velocityX;
    this.ball.position.y += this.ballPhysics.velocityY;
    this.ball.position.z += this.ballPhysics.velocityZ;

    // Apply gravity (ball falls down over time)
    this.ballPhysics.velocityY -= this.GRAVITY;

    // Apply damping (air resistance)
    this.ballPhysics.velocityX *= this.DAMPING;
    this.ballPhysics.velocityY *= this.DAMPING;
    this.ballPhysics.velocityZ *= this.DAMPING;

    // Collision detection with walls
    this.handleWallCollisions();

    // Check if ball has stopped
    const totalVelocity = Math.sqrt(
      this.ballPhysics.velocityX ** 2 + 
      this.ballPhysics.velocityY ** 2 + 
      this.ballPhysics.velocityZ ** 2
    );

    if (totalVelocity < this.MIN_VELOCITY) {
      this.ballPhysics.isFlying = false;
      this.ballPhysics.velocityX = 0;
      this.ballPhysics.velocityY = 0;
      this.ballPhysics.velocityZ = 0;
      
      // Update normalized positions to match current ball position
      this.syncNormalizedFromBallPosition();
      console.log('Ball stopped');
    }
  }

  /** Handle collisions with box walls */
  private handleWallCollisions(): void {
    if (!this.ball) return;

    const pos = this.ball.position;
    const radius = this.BALL_RADIUS;
    const bounceFactor = 0.3; // Energy loss on bounce

    // Back wall collision (Z negative direction) - STOP completely, no bounce
    if (pos.z - radius <= this.BACK_WALL_Z) {
      pos.z = this.BACK_WALL_Z + radius;
      // Stop all velocity - ball sticks to back wall
      this.ballPhysics.velocityZ = 0;
      this.ballPhysics.velocityX = 0;
      this.ballPhysics.velocityY = 0;
      this.ballPhysics.isFlying = false;
      this.syncNormalizedFromBallPosition();
      console.log('Hit back wall - stopped!');
      return; // Exit early since ball has stopped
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

  /** Sync normalized coordinates from ball's current 3D position */
  private syncNormalizedFromBallPosition(): void {
    if (!this.ball) return;
    
    // Reverse mapping from scene coords to normalized coords
    this.ballNormalizedX = (this.ball.position.x / 6) + 0.5;
    this.ballNormalizedY = 0.5 - (this.ball.position.y / 4.5);
    this.ballNormalizedZ = (this.ball.position.z - 1.5) / 15;
  }

  /** Move ball to normalized position including z with smoothing */
  private moveBallTo(x: number, y: number, z: number): void {
    if (!this.ball) return;
    
    // Smooth the values to reduce jitter (lerp toward target)
    const smoothing = 0.3;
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

  /** Reset ball to starting position */
  resetBall(): void {
    if (!this.ball) return;
    
    this.ballNormalizedX = 0.5;
    this.ballNormalizedY = 0.65;
    this.ballNormalizedZ = 0;
    
    const posX = (this.ballNormalizedX - 0.5) * 6;
    const posY = (0.5 - this.ballNormalizedY) * 4.5;
    const posZ = 1.5 - this.ballNormalizedZ * 15;
    this.ball.position.set(posX, posY, posZ);
    
    this.ballPhysics = {
      velocityX: 0,
      velocityY: 0,
      velocityZ: 0,
      isFlying: false,
    };
    this.ballGrabbed = false;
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
