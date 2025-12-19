import { CommonModule } from '@angular/common';
import { Component, ElementRef, OnDestroy, ViewChild, signal } from '@angular/core';
import { Subject, takeUntil } from 'rxjs';
import { CameraService } from '../../services/camera.service';
import { MediapipeService } from '../../services/mediapipe.service';
import { HandVisualizationService } from '../../services/hand-visualization.service';
import { FrameMetrics, HandDetectionResult } from '../../models/hand-detection.types';

@Component({
  selector: 'app-hand-detector',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './hand-detector.component.html',
  styleUrls: ['./hand-detector.component.css'],
})
export class HandDetectorComponent implements OnDestroy {
  @ViewChild('videoRef', { static: true }) videoRef!: ElementRef<HTMLVideoElement>;
  @ViewChild('overlayRef', { static: true }) overlayRef!: ElementRef<HTMLCanvasElement>;
  @ViewChild('outlineRef', { static: true }) outlineRef!: ElementRef<HTMLCanvasElement>;

  private outlineVisualizer!: HandVisualizationService;

  readonly metrics = signal<FrameMetrics>({ fps: 0, latencyMs: 0, hands: 0 });
  readonly detectionSamples = signal<HandDetectionResult[]>([]);

  running = false;
  private lastFrameTime = performance.now();
  private destroy$ = new Subject<void>();

  constructor(
    readonly camera: CameraService,
    readonly mediapipe: MediapipeService,
    private readonly visualizer: HandVisualizationService
  ) {
    this.camera.state$.pipe(takeUntil(this.destroy$)).subscribe();
    this.mediapipe.state$.pipe(takeUntil(this.destroy$)).subscribe();
  }

  async start(): Promise<void> {
    if (this.running) return;
    const video = this.videoRef.nativeElement;
    const overlayCanvas = this.overlayRef.nativeElement;
    const outlineCanvas = this.outlineRef.nativeElement;

    await this.mediapipe.initialize();
    await this.camera.start(video);
    this.visualizer.attach(overlayCanvas);

    // Create separate visualizer for the large outline-only canvas
    this.outlineVisualizer = new HandVisualizationService();
    this.outlineVisualizer.attach(outlineCanvas);

    this.running = true;
    this.lastFrameTime = performance.now();
    this.tick();
  }

  stop(): void {
    this.running = false;
    this.camera.stop();
    this.visualizer.clear();
    this.outlineVisualizer?.clear();
  }

  private tick = (): void => {
    if (!this.running) return;

    const now = performance.now();
    const delta = now - this.lastFrameTime;
    const fps = delta > 0 ? 1000 / delta : 0;

    const video = this.videoRef.nativeElement;
    const results = this.mediapipe.detect(video, now);
    this.visualizer.render(results, video);
    this.outlineVisualizer?.render(results, video);

    const latencyMs = performance.now() - now;
    this.metrics.set({ fps: Number(fps.toFixed(1)), latencyMs: Number(latencyMs.toFixed(1)), hands: results.length });
    this.detectionSamples.set(results);
    this.lastFrameTime = now;

    requestAnimationFrame(this.tick);
  };

  ngOnDestroy(): void {
    this.destroy$.next();
    this.destroy$.complete();
    this.stop();
  }
}
