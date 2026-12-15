import { CommonModule } from '@angular/common';
import { AfterViewInit, Component, ElementRef, EventEmitter, NgZone, OnDestroy, Output, ViewChild, signal } from '@angular/core';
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
  @Output() playGesture = new EventEmitter<void>();
  @Output() playGestureProgress = new EventEmitter<number>();
  @Output() startError = new EventEmitter<string>();

  running = false;
  roundActive = false;
  sidebarCollapsed = true; // start minimized
  showDebugPanel = false; // hide camera/debug column by default
  showRightColumn = true; // keep right column rendered but collapsed
  private previewingStartGesture = false;
  private startGestureBeganAt: number | null = null;
  private lastStartGestureProgress = -1;
  private readonly START_GESTURE_HOLD_MS = 850;
  private lastCameraError?: string;
  private lastMediapipeError?: string;
  private frameCount = 0;
  private latencySum = 0;
  private metricsWindowStart = 0;
  private readonly METRICS_INTERVAL_MS = 500;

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
    private readonly zone: NgZone,
  ) {
    this.camera.state$.pipe(takeUntil(this.destroy$)).subscribe((state) => {
      if (state.error) this.lastCameraError = state.error;
    });
    this.mediapipe.state$.pipe(takeUntil(this.destroy$)).subscribe((state) => {
      if (state.error) this.lastMediapipeError = state.error;
    });
    // The render loop runs outside the Angular zone, so UI-mutating events
    // must re-enter it explicitly to trigger change detection.
    // Subscribe to target hit events to update score
    this.threeJs.targetHit$.pipe(takeUntil(this.destroy$)).subscribe(() => {
      this.zone.run(() => {
        this.score += 1;
        this.audio.playHit();
      });
    });
    // Subscribe to target miss events to update miss counter (count down)
    this.threeJs.targetMiss$.pipe(takeUntil(this.destroy$)).subscribe(() => {
      this.zone.run(() => {
        if (!this.roundActive) return;
        this.audio.playMiss();
        if (this.misses > 0) {
          this.misses -= 1;
        }
        // When misses reach zero, end the round and emit game-over with the score
        if (this.misses === 0) {
          this.endRound();
          this.gameOver.emit(this.score);
        }
      });
    });
    this.threeJs.ballGrabbed$.pipe(takeUntil(this.destroy$)).subscribe(() => this.zone.run(() => this.audio.playGrab()));
    this.threeJs.ballThrown$.pipe(takeUntil(this.destroy$)).subscribe(() => this.zone.run(() => this.audio.playThrow()));
  }

  ngAfterViewInit(): void {
    this.renderPreview();
  }

  async start(): Promise<void> {
    try {
      if (!this.running) await this.prepareTracking();
      this.startRound();
    } catch (error) {
      this.startError.emit(this.describeStartError(error));
    }
  }

  /** Derive a user-friendly message from a failed tracking start-up. */
  describeStartError(error: unknown): string {
    const friendly = 'Camera access was denied or unavailable. Check browser permissions and try again.';
    if (error instanceof DOMException && error.name === 'NotAllowedError') return friendly;
    const serviceMessage = this.lastMediapipeError ?? this.lastCameraError;
    if (serviceMessage) return serviceMessage;
    if (error instanceof Error && error.message) return error.message;
    return friendly;
  }

  /** Enables camera tracking behind the intro card; a held open palm starts the round. */
  async armGestureStart(): Promise<void> {
    this.previewingStartGesture = true;
    this.startGestureBeganAt = null;
    this.lastStartGestureProgress = -1;
    this.playGestureProgress.emit(0);
    if (!this.running) await this.prepareTracking();
  }

  /** Switch an already-running camera preview into the playable round. */
  startRound(): void {
    if (!this.running) return;
    this.roundActive = true;
    this.previewingStartGesture = false;
    this.startGestureBeganAt = null;
    this.playGestureProgress.emit(0);
    this.score = 0;
    this.misses = 5;
    this.threeJs.clearSplats();
    this.threeJs.resetBall();
  }

  endRound(): void {
    this.roundActive = false;
    this.previewingStartGesture = false;
    this.startGestureBeganAt = null;
    this.playGestureProgress.emit(0);
    this.threeJs.resetBall();
  }

  private async prepareTracking(): Promise<void> {
    this.lastCameraError = undefined;
    this.lastMediapipeError = undefined;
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
    this.frameCount = 0;
    this.latencySum = 0;
    this.metricsWindowStart = this.lastFrameTime;
    this.zone.runOutsideAngular(() => this.tick());
  }

  stop(showPreview = true): void {
    this.running = false;
    this.previewingStartGesture = false;
    this.startGestureBeganAt = null;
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
    this.updateStartGesture(primaryHand, now);
    if (primaryHand && !this.previewingStartGesture && this.roundActive) {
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
    this.frameCount += 1;
    this.latencySum += latencyMs;

    // Throttle signal updates so change detection runs ~2x/s instead of every frame
    const elapsed = now - this.metricsWindowStart;
    if (elapsed >= this.METRICS_INTERVAL_MS) {
      const avgFps = (this.frameCount * 1000) / elapsed;
      const avgLatency = this.latencySum / this.frameCount;
      const hands = results.length;
      const debugSamples = this.showDebugPanel ? results : undefined;
      this.zone.run(() => {
        this.metrics.set({ fps: Number(avgFps.toFixed(1)), latencyMs: Number(avgLatency.toFixed(1)), hands });
        if (debugSamples) this.detectionSamples.set(debugSamples);
      });
      this.frameCount = 0;
      this.latencySum = 0;
      this.metricsWindowStart = now;
    }

    this.lastFrameTime = now;

    requestAnimationFrame(this.tick);
  };

  private updateStartGesture(hand: HandDetectionResult | undefined, now: number): void {
    if (!this.previewingStartGesture) return;

    // Mirrors the centred Play target: open palm, held deliberately in the middle of the scene.
    const palmInPlayZone = hand?.gesture === 'OPEN'
      && hand.landmarks[0]?.x > 0.36 && hand.landmarks[0]?.x < 0.64
      && hand.landmarks[0]?.y > 0.38 && hand.landmarks[0]?.y < 0.72;

    if (!palmInPlayZone) {
      this.startGestureBeganAt = null;
      if (this.lastStartGestureProgress !== 0) {
        this.lastStartGestureProgress = 0;
        this.emitInZone(() => this.playGestureProgress.emit(0));
      }
      return;
    }

    if (this.startGestureBeganAt === null) this.startGestureBeganAt = now;
    const progress = Math.min(1, (now - this.startGestureBeganAt) / this.START_GESTURE_HOLD_MS);
    const roundedProgress = Math.round(progress * 20) * 5;
    if (roundedProgress !== this.lastStartGestureProgress) {
      this.lastStartGestureProgress = roundedProgress;
      this.emitInZone(() => this.playGestureProgress.emit(roundedProgress));
    }

    if (progress >= 1) {
      this.previewingStartGesture = false;
      this.startGestureBeganAt = null;
      this.emitInZone(() => this.playGesture.emit());
    }
  }

  /** The tick loop runs outside the Angular zone; emit UI-facing events back inside it. */
  private emitInZone(emit: () => void): void {
    this.zone.run(emit);
  }

  ngOnDestroy(): void {
    this.destroy$.next();
    this.destroy$.complete();
    this.stop(false);
  }
}
