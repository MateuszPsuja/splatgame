import { Injectable, NgZone, OnDestroy } from '@angular/core';
import * as THREE from 'three';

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
  private ballNormalizedX = 0.8; // Start left-bottom (high X = left side in mirrored camera view)
  private ballNormalizedY = 0.7; // Bottom area
  private ballNormalizedZ = 0; // Z position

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

    // Start grabbing: need grab gesture AND hand near ball (x,y proximity check)
    if (!this.ballGrabbed && isGrabbing && this.isHandNearBall(handX, handY)) {
      this.ballGrabbed = true;
      console.log('Ball grabbed!');
    }

    // While grabbed, keep moving ball with hand
    if (this.ballGrabbed && isGrabbing) {
      this.moveBallTo(handX, handY, handZ);
    }

    // Stop grabbing: release gesture (open hand) - ball stays where it is
    if (this.ballGrabbed && !isGrabbing) {
      this.ballGrabbed = false;
      console.log('Ball released!');
    }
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

  render(loop: () => void): void {
    if (!this.renderer || !this.scene || !this.camera) {
      return;
    }

    const tick = (): void => {
      loop();
      this.renderer!.render(this.scene!, this.camera!);
      this.animationId = requestAnimationFrame(tick);
    };

    this.zone.runOutsideAngular(() => {
      this.animationId = requestAnimationFrame(tick);
    });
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
  }

  ngOnDestroy(): void {
    this.dispose();
  }
}
