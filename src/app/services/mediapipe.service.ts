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

  // Monocular depth estimation (pinhole apparent-size model):
  // depthM = focalPx * realHandSizeM / handPixelSize.
  private readonly DEPTH_MIN_M = 0.25;
  private readonly DEPTH_MAX_M = 2.0;
  private readonly DEPTH_EMA_ALPHA = 0.45;
  private readonly DEPTH_HFOV_RAD = (60 * Math.PI) / 180; // typical webcam horizontal FOV
  // Per-handedness EMA state; reset when a hand is (re)acquired so stale values
  // from a previous grab don't leak into the new one.
  private depthEma: Record<'LEFT' | 'RIGHT', number | null> = { LEFT: null, RIGHT: null };
  private depthHandSeen: Record<'LEFT' | 'RIGHT', boolean> = { LEFT: false, RIGHT: false };

  // Orientation-invariant finger-extension thresholds for the 3D world-landmark
  // path: max curl angle (deg) for the four fingers, min thumb-tip-to-index-MCP
  // distance / palm-size ratio for the thumb.
  private readonly FINGER_EXT_DEG = 50;
  private readonly THUMB_EXT_RATIO = 1.0;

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
      return this.toResults(result, width, height);
    } catch (error) {
      if (!this.detectFailed) {
        this.detectFailed = true;
        console.error('MediaPipe detection failed', error);
      }
      return [];
    }
  }

  private toResults(result: any, frameW: number, frameH: number): HandDetectionResult[] {
    if (!result || !result.landmarks) {
      return [];
    }

    // Slots not detected this frame lose their "seen" state so the next
    // detection starts a fresh EMA instead of smoothing from a stale value.
    const seen = new Set<string>();
    for (const h of result.handedness ?? []) {
      const name = h?.[0]?.categoryName?.toUpperCase();
      if (name === 'LEFT' || name === 'RIGHT') seen.add(name);
    }
    for (const slot of ['LEFT', 'RIGHT'] as const) {
      if (!seen.has(slot)) this.depthHandSeen[slot] = false;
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

      const fingerStates = this.detectFingerStates(mapped, handedness, result.worldLandmarks?.[index]);
      const gesture = this.classifyGesture(fingerStates);
      const depthM = this.computeDepthM(result.worldLandmarks?.[index], mapped, handedness, frameW, frameH);

      return { landmarks: mapped, handedness, confidence, gesture, fingerStates, depthM };
    });
  }

  /**
   * Estimate the hand's distance from the camera in meters via the pinhole
   * apparent-size model: the wrist (0) ↔ middle-MCP (9) span is measured in
   * real-world meters from worldLandmarks and in pixels from the normalized
   * landmarks, then depthM = focalPx * realSizeM / pixelSize. Smoothed with a
   * per-hand EMA and clamped to a sane arm's-reach range.
   */
  private computeDepthM(
    worldLandmarks: any[] | undefined,
    landmarks: HandLandmark[],
    handedness: 'LEFT' | 'RIGHT',
    frameW: number,
    frameH: number,
  ): number | null {
    if (!worldLandmarks || worldLandmarks.length < 10 || !frameW || !frameH) {
      return null;
    }

    const w0 = worldLandmarks[0];
    const w9 = worldLandmarks[9];
    const realSizeM = Math.hypot(w9.x - w0.x, w9.y - w0.y, w9.z - w0.z);

    const n0 = landmarks[0];
    const n9 = landmarks[9];
    const pixelSize = Math.hypot((n9.x - n0.x) * frameW, (n9.y - n0.y) * frameH);

    if (!(realSizeM > 0.02) || !(pixelSize > 1)) {
      return null;
    }

    const focalPx = frameW / 2 / Math.tan(this.DEPTH_HFOV_RAD / 2);
    const raw = (focalPx * realSizeM) / pixelSize;
    const clamped = Math.min(this.DEPTH_MAX_M, Math.max(this.DEPTH_MIN_M, raw));

    if (!this.depthHandSeen[handedness]) {
      this.depthHandSeen[handedness] = true;
      this.depthEma[handedness] = clamped;
    } else {
      const prev = this.depthEma[handedness];
      this.depthEma[handedness] = prev === null
        ? clamped
        : prev + (clamped - prev) * this.DEPTH_EMA_ALPHA;
    }
    return this.depthEma[handedness];
  }

  /**
   * Detect if each finger is extended or curled.
   * Prefers orientation-invariant 3D world-landmark metrics; falls back to the
   * 2D image-axis tests when world landmarks are missing or degenerate.
   * Landmark indices:
   * - Thumb: 1 (CMC), 2 (MCP), 3 (IP), 4 (TIP)
   * - Index: 5 (MCP), 6 (PIP), 7 (DIP), 8 (TIP)
   * - Middle: 9 (MCP), 10 (PIP), 11 (DIP), 12 (TIP)
   * - Ring: 13 (MCP), 14 (PIP), 15 (DIP), 16 (TIP)
   * - Pinky: 17 (MCP), 18 (PIP), 19 (DIP), 20 (TIP)
   */
  private detectFingerStates(
    landmarks: HandLandmark[],
    handedness: 'LEFT' | 'RIGHT',
    worldLandmarks?: any[],
  ): FingerStates {
    const states3D = this.detectFingerStates3D(worldLandmarks);
    if (states3D) {
      return states3D;
    }

    // 2D fallback for frames without usable world landmarks (upright-hand only):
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

  /**
   * Orientation-invariant finger extension from 3D world landmarks (meters):
   * curl angle between (PIP - MCP) and (TIP - PIP) per finger (0 deg = straight,
   * ~90+ deg = fist) and thumb-tip-to-index-MCP distance normalized by palm size
   * (wrist to middle MCP). Returns null when landmarks are missing or degenerate
   * so the caller falls back to the 2D tests. Handedness is irrelevant here:
   * angle/distance metrics are invariant to the mirrored-frame flip.
   */
  private detectFingerStates3D(world: any[] | undefined): FingerStates | null {
    if (!world || world.length < 21) {
      return null;
    }

    const required = [0, 4, 5, 6, 8, 9, 10, 12, 13, 14, 16, 17, 18, 20];
    for (const i of required) {
      const l = world[i];
      if (!l || !Number.isFinite(l.x) || !Number.isFinite(l.y) || !Number.isFinite(l.z)) {
        return null;
      }
    }

    const curlAngleDeg = (mcp: number, pip: number, tip: number): number => {
      const ax = world[pip].x - world[mcp].x;
      const ay = world[pip].y - world[mcp].y;
      const az = world[pip].z - world[mcp].z;
      const bx = world[tip].x - world[pip].x;
      const by = world[tip].y - world[pip].y;
      const bz = world[tip].z - world[pip].z;
      const magA = Math.hypot(ax, ay, az);
      const magB = Math.hypot(bx, by, bz);
      if (magA <= 0 || magB <= 0) {
        return NaN;
      }
      const cos = (ax * bx + ay * by + az * bz) / (magA * magB);
      return (Math.acos(Math.min(1, Math.max(-1, cos))) * 180) / Math.PI;
    };

    const isExtended = (mcp: number, pip: number, tip: number): boolean => {
      const angle = curlAngleDeg(mcp, pip, tip);
      return Number.isFinite(angle) && angle < this.FINGER_EXT_DEG;
    };

    const palm = Math.hypot(
      world[9].x - world[0].x,
      world[9].y - world[0].y,
      world[9].z - world[0].z,
    );
    if (!(palm > 0)) {
      return null;
    }

    const thumbDist = Math.hypot(
      world[4].x - world[5].x,
      world[4].y - world[5].y,
      world[4].z - world[5].z,
    );

    return {
      thumb: thumbDist / palm > this.THUMB_EXT_RATIO,
      index: isExtended(5, 6, 8),
      middle: isExtended(9, 10, 12),
      ring: isExtended(13, 14, 16),
      pinky: isExtended(17, 18, 20),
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
