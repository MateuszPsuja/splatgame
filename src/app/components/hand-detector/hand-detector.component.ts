import { CommonModule } from '@angular/common';
import { AfterViewInit, Component, ElementRef, EventEmitter, NgZone, OnDestroy, Output, ViewChild, signal } from '@angular/core';
import { Subject, takeUntil } from 'rxjs';
import { CameraService } from '../../services/camera.service';
import { MediapipeService } from '../../services/mediapipe.service';
import { HandVisualizationService } from '../../services/hand-visualization.service';
import { ScorePopup, ThreeJsService } from '../../services/three-js.service';
import { AudioService } from '../../services/audio.service';
import { FrameMetrics, HandDetectionResult, Handedness } from '../../models/hand-detection.types';
import { LEVELS } from '../../models/level.types';

/** A transient "+N ×M" DOM popup anchored to an impact's screen position. */
interface PopupItem {
  id: number;
  x: number; // percent of the scene width
  y: number; // percent of the scene height
  text: string;
  combo: string;
  color: string;
  scale: number;
  bullseye: boolean;
}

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
  readonly preferredHand = signal<Handedness>('RIGHT');
  readonly lives = [0, 1, 2, 3, 4];
  score = 0;
  // Start misses as a countdown from 5
  misses = 5;
  // Level progression: 3 hits on any target pass a level; misses reset per level.
  level = 1;
  levelHits = 0;

  /** Dots showing hits landed toward the current level's pass threshold. */
  get levelPips(): boolean[] {
    const needed = LEVELS.find((l) => l.id === this.level)?.hitsToPass ?? 3;
    return Array.from({ length: needed }, (_, i) => i < this.levelHits);
  }

  // Combo / streak state (consecutive hits drive the score multiplier)
  streak = 0;
  multiplier = 1;
  private lastHitPoints = 1;
  private lastHitMultiplier = 1;

  // Score popups + miss vignette flashes
  readonly popups = signal<PopupItem[]>([]);
  readonly missFlashes = signal<number[]>([]);
  private popupId = 0;
  private missFlashId = 0;

  // Bloom auto-degrade guard
  private bloomDegraded = false;
  private lowFpsStart = 0;

  @Output() gameOver = new EventEmitter<number>();
  @Output() gameWon = new EventEmitter<void>();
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
  private startGestureLastSeenAt: number | null = null;
  private startGestureArmedAt = 0;
  private lastStartGestureProgress = -1;
  private readonly START_GESTURE_HOLD_MS = 850;
  private readonly START_GESTURE_GRACE_MS = 1500;
  // How long the hand may leave the play zone (or the classifier may drop OPEN)
  // without wiping the held start gesture. Brief gaps are normal hand jitter.
  private readonly START_GESTURE_DROP_GRACE_MS = 350;
  private lastCameraError?: string;
  private lastMediapipeError?: string;
  // Timestamp (performance.now ms) the grabbed ball lost its hand, 0 = hand present
  private handLostAt = 0;
  private readonly HAND_LOST_DROP_MS = 500;
  private frameCount = 0;
  private latencySum = 0;
  private metricsWindowStart = 0;
  private readonly METRICS_INTERVAL_MS = 500;
  // Per-stage frame timings (ms) accumulated over the metrics window
  private frameSum = 0;
  private detectSum = 0;
  private overlaySum = 0;
  private renderSum = 0;

  toggleSidebar(): void {
    this.sidebarCollapsed = !this.sidebarCollapsed;
  }

  togglePreferredHand(): void {
    this.preferredHand.update(h => (h === 'RIGHT' ? 'LEFT' : 'RIGHT'));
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
    // Target hit: build the streak, award multiplier points, play combo audio.
    this.threeJs.targetHit$.pipe(takeUntil(this.destroy$)).subscribe((evt) => {
      this.zone.run(() => {
        this.streak += 1;
        this.multiplier = Math.min(this.streak, 5);
        this.score += this.multiplier;
        this.lastHitPoints = this.multiplier;
        this.lastHitMultiplier = this.multiplier;
        this.threeJs.setStreak(this.streak);
        this.audio.speakHit(this.multiplier, evt.bullseye);
        this.audio.setMusicIntensity(this.streak);
        if (evt.bullseye) {
          this.audio.playBullseye();
        } else {
          this.audio.playHit(this.streak);
        }
        this.advanceLevelIfNeeded();
      });
    });
    // Score popup: anchored DOM "+N ×M" at the impact's projected screen position.
    this.threeJs.scorePopup$.pipe(takeUntil(this.destroy$)).subscribe((popup) => {
      this.zone.run(() => this.spawnPopup(popup));
    });
    // Subscribe to target miss events to update miss counter (count down)
    this.threeJs.targetMiss$.pipe(takeUntil(this.destroy$)).subscribe(() => {
      this.zone.run(() => {
        if (!this.roundActive) return;
        this.streak = 0;
        this.multiplier = 1;
        this.threeJs.setStreak(0);
        this.audio.setMusicIntensity(0);
        this.audio.playMiss();
        this.triggerMissFlash();
        if (this.misses > 0) {
          this.misses -= 1;
        }
        // When misses reach zero, end the round and emit game-over with the score
        if (this.misses === 0) {
          this.threeJs.setGameOverMood(true);
          this.audio.setMusicMood('gameover');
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
    this.startGestureLastSeenAt = null;
    this.startGestureArmedAt = performance.now();
    this.lastStartGestureProgress = -1;
    this.playGestureProgress.emit(0);
    if (!this.running) await this.prepareTracking();
    // Preview phase only needs gesture tracking, not the full post chain.
    this.threeJs.setBloomEnabled(false);
  }

  /** Clears a start-gesture preview without starting a round (e.g. returning to the name form). */
  disarmGestureStart(): void {
    this.previewingStartGesture = false;
    this.startGestureBeganAt = null;
    this.startGestureLastSeenAt = null;
    this.startGestureArmedAt = 0;
    this.playGestureProgress.emit(0);
  }

  /** Switch an already-running camera preview into the playable round. */
  startRound(): void {
    if (!this.running) return;
    this.roundActive = true;
    this.previewingStartGesture = false;
    this.startGestureBeganAt = null;
    this.startGestureLastSeenAt = null;
    this.startGestureArmedAt = 0;
    this.playGestureProgress.emit(0);
    this.score = 0;
    this.misses = 5;
    this.level = 1;
    this.levelHits = 0;
    this.streak = 0;
    this.multiplier = 1;
    this.handLostAt = 0;
    this.popups.set([]);
    this.audio.startMusic();
    this.audio.setMusicMood('play');
    this.audio.cancelSpeech();
    // Active round: full visuals back on (no-op if the FPS guard degraded bloom).
    this.threeJs.setBloomEnabled(true);
    this.threeJs.setStreak(0);
    this.threeJs.setGameOverMood(false);
    this.threeJs.clearSplats();
    this.threeJs.setupLevel(1);
    this.threeJs.resetBall();
    // Decorative, non-blocking intro: play continues immediately.
    this.threeJs.startLevelIntro(LEVELS[0].label);
    this.audio.speakLevel(1);
  }

  /** Level-clear check after each hit: 3 hits pass a level; level 5 clears the run. */
  private advanceLevelIfNeeded(): void {
    if (!this.roundActive) return;
    this.levelHits += 1;
    const def = LEVELS.find((l) => l.id === this.level);
    if (this.levelHits < (def?.hitsToPass ?? 3)) return;

    if (this.level < LEVELS.length) {
      this.level += 1;
      this.levelHits = 0;
      this.misses = 5; // fresh miss budget per level
      const next = LEVELS.find((l) => l.id === this.level) ?? LEVELS[LEVELS.length - 1];
      this.threeJs.setupLevel(next.id);
      this.threeJs.resetBall();
      this.threeJs.startLevelIntro(next.label);
      this.audio.playLevelUp();
      this.audio.speakLevel(next.id);
    } else {
      this.endRound();
      this.gameWon.emit();
    }
  }

  endRound(): void {
    this.roundActive = false;
    this.previewingStartGesture = false;
    this.startGestureBeganAt = null;
    this.startGestureLastSeenAt = null;
    this.startGestureArmedAt = 0;
    this.playGestureProgress.emit(0);
    // Back to the game-over/popup phase: drop the bloom chain again.
    this.threeJs.setBloomEnabled(false);
    this.threeJs.resetBall();
  }

  /** Anchor a rising "+N ×M" popup at the impact's projected screen position. */
  private spawnPopup(popup: ScorePopup): void {
    const id = ++this.popupId;
    const points = this.lastHitPoints;
    const mult = this.lastHitMultiplier;
    const item: PopupItem = {
      id,
      x: popup.x * 100,
      y: popup.y * 100,
      text: `+${points}`,
      combo: mult >= 2 ? `×${mult}` : '',
      color: `#${popup.color.toString(16).padStart(6, '0')}`,
      scale: 1 + (mult - 1) * 0.15,
      bullseye: popup.bullseye,
    };
    this.popups.update((arr) => [...arr, item]);
    setTimeout(() => {
      this.popups.update((arr) => arr.filter((p) => p.id !== id));
    }, 950);
  }

  /** Trigger a red vignette flash overlay for a miss (re-triggers per miss). */
  private triggerMissFlash(): void {
    const id = ++this.missFlashId;
    this.missFlashes.update((arr) => [...arr, id]);
    setTimeout(() => {
      this.missFlashes.update((arr) => arr.filter((f) => f !== id));
    }, 520);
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
    this.frameSum = 0;
    this.detectSum = 0;
    this.overlaySum = 0;
    this.renderSum = 0;
    this.metricsWindowStart = this.lastFrameTime;
    this.zone.runOutsideAngular(() => this.tick());
  }

  stop(showPreview = true): void {
    this.running = false;
    this.previewingStartGesture = false;
    this.startGestureBeganAt = null;
    this.startGestureLastSeenAt = null;
    this.startGestureArmedAt = 0;
    this.handLostAt = 0;
    this.audio.stopMusic();
    this.audio.cancelSpeech();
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
    this.level = 1;
    this.levelHits = 0;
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
    // Menu/preview phase: skip the bloom chain to keep the frame budget for detection.
    this.threeJs.setBloomEnabled(false);
    this.threeJs.render(() => {});
  }

  private tick = (): void => {
    if (!this.running) return;

    const now = performance.now();

    const video = this.videoRef.nativeElement;
    // Get mirrored frame for detection so coordinates match visual display
    let stageMark = performance.now();
    const mirroredFrame = this.camera.getMirroredFrame(video);
    this.frameSum += performance.now() - stageMark;
    // Use mirrored frame if available, otherwise fall back to raw video
    stageMark = performance.now();
    const results = this.mediapipe.detect(mirroredFrame ?? video, now);
    this.detectSum += performance.now() - stageMark;

    stageMark = performance.now();
    // Update camera overlay with skeleton (dots and lines)
    this.visualizer.renderSkeleton(results, video);

    // Update hand overlay on 3D scene with icon (preferred hand only)
    this.handVisualizer?.render(results, video, this.preferredHand());
    this.overlaySum += performance.now() - stageMark;

    // Right preferred (with fallback to the first detected hand); left mode is strict —
    // the right hand is never registered while it's active.
    const preferred = this.preferredHand();
    const primaryHand = preferred === 'RIGHT'
      ? (results.find(h => h.handedness === 'RIGHT') ?? results[0])
      : results.find(h => h.handedness === 'LEFT');
    this.updateStartGesture(primaryHand, now);
    if (primaryHand && !this.previewingStartGesture && this.roundActive) {
      // Calculate bounding box center of all hand landmarks (x/y only; depth
      // comes from the pinhole depth estimate, not landmark z)
      let minX = Infinity, maxX = -Infinity;
      let minY = Infinity, maxY = -Infinity;

      for (const lm of primaryHand.landmarks) {
        minX = Math.min(minX, lm.x);
        maxX = Math.max(maxX, lm.x);
        minY = Math.min(minY, lm.y);
        maxY = Math.max(maxY, lm.y);
      }

      // Center of bounding box
      const centerX = (minX + maxX) / 2;
      const centerY = (minY + maxY) / 2;

      const isGrabbing = primaryHand.gesture === 'GRAB';
      // Pass bounding box center coordinates - let three.js handle the mapping
      // Pass whether this is the active (preferred) hand so threeJs can gate grabbing
      const isActiveHand = primaryHand.handedness === preferred;
      this.threeJs.updateBall(centerX, centerY, primaryHand.depthM, isGrabbing, isActiveHand);
      this.handLostAt = 0;
    } else if (this.threeJs.isBallGrabbed()) {
      // Hand vanished while holding the ball: drop it after a grace period so
      // it falls to the back wall (a miss) instead of freezing mid-air.
      if (this.handLostAt === 0) {
        this.handLostAt = now;
      } else if (now - this.handLostAt >= this.HAND_LOST_DROP_MS) {
        this.handLostAt = 0;
        this.threeJs.dropBall();
      }
    } else {
      this.handLostAt = 0;
    }

    // Render 3D scene
    stageMark = performance.now();
    this.threeJs.render(() => {});
    this.renderSum += performance.now() - stageMark;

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
      if (this.showDebugPanel && this.frameCount > 0) {
        console.debug('[perf] avg ms/frame:', {
          mirroredFrame: Number((this.frameSum / this.frameCount).toFixed(2)),
          detect: Number((this.detectSum / this.frameCount).toFixed(2)),
          overlays: Number((this.overlaySum / this.frameCount).toFixed(2)),
          threeRender: Number((this.renderSum / this.frameCount).toFixed(2)),
          total: Number(avgLatency.toFixed(2)),
        });
      }
      this.checkBloomDegrade(avgFps, now);
      this.zone.run(() => {
        this.metrics.set({ fps: Number(avgFps.toFixed(1)), latencyMs: Number(avgLatency.toFixed(1)), hands });
        if (debugSamples) this.detectionSamples.set(debugSamples);
      });
      this.frameCount = 0;
      this.latencySum = 0;
      this.frameSum = 0;
      this.detectSum = 0;
      this.overlaySum = 0;
      this.renderSum = 0;
      this.metricsWindowStart = now;
    }

    this.lastFrameTime = now;

    requestAnimationFrame(this.tick);
  };

  /** Auto-degrade: drop bloom once if FPS stays under 20 for ~3s. */
  private checkBloomDegrade(avgFps: number, now: number): void {
    if (this.bloomDegraded) return;
    if (avgFps < 20) {
      if (this.lowFpsStart === 0) {
        this.lowFpsStart = now;
      } else if (now - this.lowFpsStart >= 3000) {
        this.threeJs.disableBloom();
        this.bloomDegraded = true;
      }
    } else {
      this.lowFpsStart = 0;
    }
  }

  private updateStartGesture(hand: HandDetectionResult | undefined, now: number): void {
    if (!this.previewingStartGesture) return;

    // Grace period after arming so a hand already raised doesn't restart instantly.
    if (now - this.startGestureArmedAt < this.START_GESTURE_GRACE_MS) {
      if (this.lastStartGestureProgress !== 0) {
        this.lastStartGestureProgress = 0;
        this.emitInZone(() => this.playGestureProgress.emit(0));
      }
      return;
    }

    // Mirrors the centred Play target: open palm, held deliberately in the middle
    // of the scene. Anchored on the palm centre (wrist + four knuckles), which is
    // stable against hand rotation — the wrist landmark alone drifts out of the
    // zone when the hand tilts or sags, which wiped the hold mid-gesture.
    if (!this.isPalmInPlayZone(hand)) {
      // Tolerate brief gaps (noisy classifier frames, slight movement): only drop
      // the hold once the hand has been out of the zone continuously for longer
      // than the drop grace, so a jittery frame can't reset a nearly-full ring.
      if (
        this.startGestureBeganAt !== null &&
        this.startGestureLastSeenAt !== null &&
        now - this.startGestureLastSeenAt > this.START_GESTURE_DROP_GRACE_MS
      ) {
        this.startGestureBeganAt = null;
        if (this.lastStartGestureProgress !== 0) {
          this.lastStartGestureProgress = 0;
          this.emitInZone(() => this.playGestureProgress.emit(0));
        }
      }
      return;
    }
    this.startGestureLastSeenAt = now;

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
      this.startGestureLastSeenAt = null;
      this.emitInZone(() => this.playGesture.emit());
    }
  }

  /** Wrist (0) + four knuckle MCPs (5, 9, 13, 17) averaged for the palm centre. */
  private static readonly PALM_CENTER_LANDMARKS = [0, 5, 9, 13, 17];

  /**
   * Start-gesture zone test: an OPEN hand whose palm centre sits in the middle of
   * the camera frame. The palm centre is the average of the wrist (0) and the four
   * knuckle MCPs (5, 9, 13, 17) — far more stable than the wrist alone, which
   * swings with hand rotation and sits low in the frame when the palm is aimed at
   * the centred ring.
   */
  private isPalmInPlayZone(hand: HandDetectionResult | undefined): boolean {
    if (!hand || hand.gesture !== 'OPEN') return false;
    let x = 0;
    let y = 0;
    for (const i of HandDetectorComponent.PALM_CENTER_LANDMARKS) {
      const lm = hand.landmarks[i];
      if (!lm) return false;
      x += lm.x;
      y += lm.y;
    }
    x /= 5;
    y /= 5;
    return x > 0.32 && x < 0.68 && y > 0.32 && y < 0.78;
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
