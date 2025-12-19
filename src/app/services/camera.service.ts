import { Injectable, NgZone } from '@angular/core';
import { BehaviorSubject, Observable } from 'rxjs';

interface CameraState {
  running: boolean;
  error?: string;
}

@Injectable({ providedIn: 'root' })
export class CameraService {
  private stream: MediaStream | null = null;
  private stateSubject = new BehaviorSubject<CameraState>({ running: false });
  readonly state$: Observable<CameraState> = this.stateSubject.asObservable();

  // Mirrored canvas for detection
  private mirrorCanvas: HTMLCanvasElement | null = null;
  private mirrorCtx: CanvasRenderingContext2D | null = null;

  constructor(private readonly zone: NgZone) {}

  async start(video: HTMLVideoElement): Promise<void> {
    if (this.stream) {
      return;
    }

    try {
      const constraints: MediaStreamConstraints = {
        video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
        audio: false,
      };

      this.stream = await navigator.mediaDevices.getUserMedia(constraints);
      video.srcObject = this.stream;
      await video.play();

      // Create mirror canvas
      this.mirrorCanvas = document.createElement('canvas');
      this.mirrorCtx = this.mirrorCanvas.getContext('2d');

      this.stateSubject.next({ running: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Camera access denied or unavailable';
      this.stateSubject.next({ running: false, error: message });
      this.stop();
      throw error;
    }
  }

  /** Get mirrored frame for detection */
  getMirroredFrame(video: HTMLVideoElement): HTMLCanvasElement | null {
    if (!this.mirrorCanvas || !this.mirrorCtx) return null;

    const w = video.videoWidth;
    const h = video.videoHeight;
    if (!w || !h) return null;

    if (this.mirrorCanvas.width !== w) this.mirrorCanvas.width = w;
    if (this.mirrorCanvas.height !== h) this.mirrorCanvas.height = h;

    // Draw mirrored using setTransform (faster than save/restore)
    this.mirrorCtx.setTransform(-1, 0, 0, 1, w, 0);
    this.mirrorCtx.drawImage(video, 0, 0, w, h);
    this.mirrorCtx.setTransform(1, 0, 0, 1, 0, 0);

    return this.mirrorCanvas;
  }

  stop(): void {
    if (this.stream) {
      this.stream.getTracks().forEach(track => track.stop());
      this.stream = null;
    }
    this.mirrorCanvas = null;
    this.mirrorCtx = null;
    this.stateSubject.next({ running: false });
  }

  /** Execute fn inside Angular zone once video metadata is ready. */
  onReady(video: HTMLVideoElement, fn: () => void): void {
    const handler = (): void => this.zone.run(fn);
    if (video.readyState >= HTMLMediaElement.HAVE_METADATA) {
      handler();
      return;
    }
    video.onloadedmetadata = handler;
  }
}
