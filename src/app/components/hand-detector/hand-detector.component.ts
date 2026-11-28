import { CommonModule } from '@angular/common';
import { AfterViewInit, Component, ElementRef, EventEmitter, OnDestroy, Output, ViewChild, signal } from '@angular/core';
import { Subject, takeUntil } from 'rxjs';
import { CameraService } from '../../services/camera.service';
import { MediapipeService } from '../../services/mediapipe.service';
import { HandVisualizationService } from '../../services/hand-visualization.service';
import { ThreeJsService } from '../../services/three-js.service';
import { AudioService } from '../../services/audio.service';
import { FrameMetrics, HandDetectionResult } from '../../models/hand-detection.types';

@Component({
  selector: 'app-hand-detector',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './hand-detector.component.html',
  styleUrls: ['./hand-detector.component.css'],
})
export class HandDetectorComponent implements AfterViewInit, OnDestroy {
  @ViewChild('videoRef', { static: true }) videoRef!: ElementRef<HTMLVideoElement>;
  @ViewChild('overlayRef', { static: true }) overlayRef!: ElementRef<HTMLCanvasElement>;
  @ViewChild('sceneRef', { static: true }) sceneRef!: ElementRef<HTMLCanvasElement>;
  @ViewChild('handOverlayRef', { static: true }) handOverlayRef!: ElementRef<HTMLCanvasElement>;

  private handVisualizer!: HandVisualizationService;

  readonly metrics = signal<FrameMetrics>({ fps: 0, latencyMs: 0, hands: 0 });
  readonly detectionSamples = signal<HandDetectionResult[]>([]);
  readonly lives = [0, 1, 2, 3, 4];
  score = 0;
  // Start misses as a countdown from 5
  misses = 5;

  @Output() gameOver = new EventEmitter<number>();

  running = false;
  sidebarCollapsed = true; // start minimized
  showDebugPanel = false; // hide camera/debug column by default
  showRightColumn = true; // keep right column rendered but collapsed

  toggleSidebar(): void {
    this.sidebarCollapsed = !this.sidebarCollapsed;
  }
  private lastFrameTime = performance.now();
  private destroy$ = new Subject<void>();

  constructor(
    readonly camera: CameraService,
    readonly mediapipe: MediapipeService,
    private readonly visualizer: HandVisualizationService,
    private readonly threeJs: ThreeJsService,
    readonly audio: AudioService,
  ) {
    this.camera.state$.pipe(takeUntil(this.destroy$)).subscribe();
    this.mediapipe.state$.pipe(takeUntil(this.destroy$)).subscribe();
    // Subscribe to target hit events to update score
    this.threeJs.targetHit$.pipe(takeUntil(this.destroy$)).subscribe(() => {
      this.score += 1;
      this.audio.playHit();
    });
    // Subscribe to target miss events to update miss counter (count down)
    this.threeJs.targetMiss$.pipe(takeUntil(this.destroy$)).subscribe(() => {
      this.audio.playMiss();
      if (this.misses > 0) {
        this.misses -= 1;
      }
      // When misses reach zero, stop the game and emit game-over with the score
      if (this.misses === 0) {
        this.stop();
        this.gameOver.emit(this.score);
      }
    });
    this.threeJs.ballGrabbed$.pipe(takeUntil(this.destroy$)).subscribe(() => this.audio.playGrab());
    this.threeJs.ballThrown$.pipe(takeUntil(this.destroy$)).subscribe(() => this.audio.playThrow());
  }

  ngAfterViewInit(): void {
    this.renderPreview();
  }

  async start(): Promise<void> {
    if (this.running) return;
    await this.audio.initialize();
    const video = this.videoRef.nativeElement;
    const overlayCanvas = this.overlayRef.nativeElement;
    const sceneCanvas = this.sceneRef.nativeElement;
    const handOverlayCanvas = this.handOverlayRef.nativeElement;

    await this.mediapipe.initialize();
    await this.camera.start(video);
    this.visualizer.attach(overlayCanvas);

    // Initialize Three.js scene (inside cube + ball)
    this.threeJs.init(sceneCanvas);

    // Create hand visualizer for overlay on 3D scene
    this.handVisualizer = new HandVisualizationService();
    this.handVisualizer.attach(handOverlayCanvas);

    this.running = true;
    this.lastFrameTime = performance.now();
    this.tick();
  }

  stop(showPreview = true): void {
    this.running = false;
    this.camera.stop();
    this.visualizer.clear();
    this.handVisualizer?.clear();
    this.threeJs.dispose();
    if (showPreview) this.renderPreview();
  }

  // Reset game state for a new play session
  resetGame(): void {
    this.stop();
    this.score = 0;
    this.misses = 5;
    this.threeJs.resetBall();
  }

  resetBall(): void {
    this.threeJs.resetBall();
  }

  toggleAudio(): void {
    this.audio.toggleMuted();
  }

  setAudioVolume(value: string): void {
    this.audio.setVolume(Number(value) / 100);
  }

  private renderPreview(): void {
    const canvas = this.sceneRef?.nativeElement;
    if (!canvas) return;
    this.threeJs.init(canvas);
    this.threeJs.render(() => {});
  }

  private tick = (): void => {
    if (!this.running) return;

    const now = performance.now();
    const delta = now - this.lastFrameTime;
    const fps = delta > 0 ? 1000 / delta : 0;

    const video = this.videoRef.nativeElement;
    // Get mirrored frame for detection so coordinates match visual display
    const mirroredFrame = this.camera.getMirroredFrame(video);
    // Use mirrored frame if available, otherwise fall back to raw video
    const results = this.mediapipe.detect(mirroredFrame ?? video, now);
    
    // Update camera overlay with skeleton (dots and lines)
    this.visualizer.renderSkeleton(results, video);
    
    // Update hand overlay on 3D scene with icon (render all detected hands)
    this.handVisualizer?.render(results, video);

    // Prefer RIGHT hand for interaction, but fall back to the first detected hand (supports left-hand users)
    const primaryHand = results.find(h => h.handedness === 'RIGHT') ?? results[0];
    if (primaryHand) {
      // Calculate bounding box center of all hand landmarks
      let minX = Infinity, maxX = -Infinity;
      let minY = Infinity, maxY = -Infinity;
      let minZ = Infinity, maxZ = -Infinity;
      
      for (const lm of primaryHand.landmarks) {
        minX = Math.min(minX, lm.x);
        maxX = Math.max(maxX, lm.x);
        minY = Math.min(minY, lm.y);
        maxY = Math.max(maxY, lm.y);
        minZ = Math.min(minZ, lm.z);
        maxZ = Math.max(maxZ, lm.z);
      }
      
      // Center of bounding box
      const centerX = (minX + maxX) / 2;
      const centerY = (minY + maxY) / 2;
      const centerZ = (minZ + maxZ) / 2;
      
      const isGrabbing = primaryHand.gesture === 'GRAB';
      // Pass bounding box center coordinates - let three.js handle the mapping
      // Pass whether this is a right hand so threeJs can handle handedness if needed
      const isRight = primaryHand.handedness === 'RIGHT';
      this.threeJs.updateBall(centerX, centerY, centerZ, isGrabbing, isRight);
    }

    // Render 3D scene
    this.threeJs.render(() => {});

    const latencyMs = performance.now() - now;
    this.metrics.set({ fps: Number(fps.toFixed(1)), latencyMs: Number(latencyMs.toFixed(1)), hands: results.length });
    this.detectionSamples.set(results);
    this.lastFrameTime = now;

    requestAnimationFrame(this.tick);
  };

  ngOnDestroy(): void {
    this.destroy$.next();
    this.destroy$.complete();
    this.stop(false);
  }
}
