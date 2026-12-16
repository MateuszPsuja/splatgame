import { Injectable, NgZone, OnDestroy } from '@angular/core';
import { BehaviorSubject, Observable } from 'rxjs';
import { HandDetectionResult, HandLandmark, GestureType, FingerStates } from '../models/hand-detection.types';

// Lazy-loaded to avoid bundling until needed
const MODEL_PATH = 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';

interface MediapipeState {
  initialized: boolean;
  error?: string;
}

@Injectable({ providedIn: 'root' })
export class MediapipeService implements OnDestroy {
  private landmarker: any; // typed lazily to avoid import-time issues
  private stateSubject = new BehaviorSubject<MediapipeState>({ initialized: false });
  readonly state$: Observable<MediapipeState> = this.stateSubject.asObservable();

  private detectFailed = false;
  // MediaPipe's VIDEO graph requires strictly increasing timestamps across all
  // detect calls (including warm-up); bump by 1 if a caller passes a stale one.
  private lastDetectTimestamp = 0;

  constructor(private readonly zone: NgZone) {}

  async initialize(): Promise<void> {
    if (this.landmarker) {
      return;
    }

    this.installWasmLogFilter();

    try {
      const vision = await import('@mediapipe/tasks-vision');
      const filesetResolver = await vision.FilesetResolver.forVisionTasks(
        // Keep in sync with the @mediapipe/tasks-vision package version in package.json.
        'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.21/wasm'
      );

      this.landmarker = await this.createLandmarker(vision, filesetResolver);

      this.warmUp();

      this.stateSubject.next({ initialized: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to initialize MediaPipe';
      this.stateSubject.next({ initialized: false, error: message });
      throw error;
    }
  }

  /**
   * MediaPipe's emscripten WASM prints glog-formatted I/W lines via console.
   * tasks-vision 0.10.x has no log-level API, so wrap the console methods and
   * drop only messages whose first arg matches glog info/warn format. E/F-level
   * and everything non-glog pass through untouched. Fail-open: if the pattern
   * misses a future format, noise reappears rather than data is lost.
   */
  private installWasmLogFilter(): void {
    const c = globalThis.console;
    if ((c as any).__glogFiltered) return;

    const GLOG_IW = /^[IW]\d{4}\s\d{2}:\d{2}:\d{2}\.\d+\s+\d+\s+\S+:\d+\]/;
    const shouldDrop = (args: any[]): boolean =>
      typeof args[0] === 'string' && GLOG_IW.test(args[0]);

    for (const level of ['log', 'info', 'warn', 'error'] as const) {
      const original = c[level].bind(c);
      (c as any)[level] = (...args: any[]): void => {
        if (shouldDrop(args)) return;
        original(...args);
      };
    }
    (c as any).__glogFiltered = true;
  }

  /**
   * Run a few best-effort detections on a dummy frame so the first live frames
   * don't pay the graph's GPU shader compilation. Failures must not break init.
   */
  private warmUp(): void {
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 256;
      canvas.height = 256;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.fillStyle = '#000';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
      }
      for (let ts = 1; ts <= 3; ts++) {
        this.landmarker.detectForVideo(canvas, ts);
      }
      this.lastDetectTimestamp = 3;
    } catch {
      // Warm-up is best-effort; real detections still run through detect().
    }
  }

  /**
   * Prefer the GPU delegate: the CPU (XNNPACK) delegate costs ~60-80ms per
   * 640x360 inference, which alone blows the rAF frame budget. Fall back to
   * CPU when GPU creation fails (no WebGL / driver issues).
   */
  private async createLandmarker(vision: any, filesetResolver: any): Promise<any> {
    const options = (delegate: 'GPU' | 'CPU') => ({
      baseOptions: { modelAssetPath: MODEL_PATH, delegate },
      numHands: 2,
      runningMode: 'VIDEO' as const,
    });

    try {
      return await vision.HandLandmarker.createFromOptions(filesetResolver, options('GPU'));
    } catch (error) {
      console.warn('MediaPipe GPU delegate unavailable, falling back to CPU', error);
      return await vision.HandLandmarker.createFromOptions(filesetResolver, options('CPU'));
    }
  }

  detect(source: HTMLVideoElement | HTMLCanvasElement, timestampMs: number): HandDetectionResult[] {
    if (!this.landmarker) {
      return [];
    }

    // A video without dimensions yet (play() resolved before the first frame on
    // slow camera startups) makes MediaPipe's graph fail fatally; skip the frame.
    const width = source instanceof HTMLVideoElement ? source.videoWidth : source.width;
    const height = source instanceof HTMLVideoElement ? source.videoHeight : source.height;
    if (!width || !height) {
      return [];
    }

    try {
      const timestamp = timestampMs > this.lastDetectTimestamp ? timestampMs : this.lastDetectTimestamp + 1;
      this.lastDetectTimestamp = timestamp;
      const result = this.landmarker.detectForVideo(source, timestamp);
      return this.toResults(result);
    } catch (error) {
      if (!this.detectFailed) {
        this.detectFailed = true;
        console.error('MediaPipe detection failed', error);
      }
      return [];
    }
  }

  private toResults(result: any): HandDetectionResult[] {
    if (!result || !result.landmarks) {
      return [];
    }

    return result.landmarks.map((landmarks: any[], index: number) => {
      // Note: Since we're detecting on a mirrored frame, MediaPipe reports opposite handedness
      // A real right hand appears as left hand to MediaPipe on mirrored image, so we flip it
      const rawHandedness = result.handedness?.[index]?.[0]?.categoryName?.toUpperCase();
      const handedness = rawHandedness === 'LEFT' ? 'RIGHT' : 'LEFT';
      const confidence = result.handedness?.[index]?.[0]?.score ?? 0;
      const mapped: HandLandmark[] = landmarks.map(l => ({
        x: l.x,
        y: l.y,
        z: l.z,
        visibility: l.visibility ?? 1,
      }));

      const fingerStates = this.detectFingerStates(mapped, handedness);
      const gesture = this.classifyGesture(fingerStates);

      return { landmarks: mapped, handedness, confidence, gesture, fingerStates };
    });
  }

  /**
   * Detect if each finger is extended or curled.
   * Landmark indices:
   * - Thumb: 1 (CMC), 2 (MCP), 3 (IP), 4 (TIP)
   * - Index: 5 (MCP), 6 (PIP), 7 (DIP), 8 (TIP)
   * - Middle: 9 (MCP), 10 (PIP), 11 (DIP), 12 (TIP)
   * - Ring: 13 (MCP), 14 (PIP), 15 (DIP), 16 (TIP)
   * - Pinky: 17 (MCP), 18 (PIP), 19 (DIP), 20 (TIP)
   */
  private detectFingerStates(landmarks: HandLandmark[], handedness: 'LEFT' | 'RIGHT'): FingerStates {
    // For fingers (not thumb): extended if tip.y < pip.y (finger pointing up in image coords)
    // For thumb: extended if tip.x is further from palm center than ip joint
    
    const isExtended = (tip: number, pip: number): boolean => {
      return landmarks[tip].y < landmarks[pip].y;
    };

    // Thumb uses x-axis comparison (depends on handedness)
    // Note: coordinates are from mirrored frame, but handedness has been corrected
    // So for a real right hand: in mirrored coords, thumb tip is to the RIGHT of IP when extended
    const thumbExtended = (): boolean => {
      const tipX = landmarks[4].x;
      const ipX = landmarks[3].x;
      return handedness === 'RIGHT' ? tipX > ipX : tipX < ipX;
    };

    return {
      thumb: thumbExtended(),
      index: isExtended(8, 6),
      middle: isExtended(12, 10),
      ring: isExtended(16, 14),
      pinky: isExtended(20, 18),
    };
  }

  private classifyGesture(fingers: FingerStates): GestureType {
    const extendedCount = [fingers.thumb, fingers.index, fingers.middle, fingers.ring, fingers.pinky]
      .filter(Boolean).length;

    if (extendedCount >= 4) {
      return 'OPEN';
    } else if (extendedCount <= 1) {
      return 'GRAB';
    }
    return 'UNKNOWN';
  }

  ngOnDestroy(): void {
    this.zone.runOutsideAngular(() => {
      if (this.landmarker?.close) {
        this.landmarker.close();
      }
      this.landmarker = null;
    });
  }
}
