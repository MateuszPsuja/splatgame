export interface HandLandmark {
  x: number; // normalized 0-1
  y: number; // normalized 0-1
  z: number; // depth
  visibility: number; // confidence 0-1
}

export type Handedness = 'LEFT' | 'RIGHT';
export type GestureType = 'OPEN' | 'GRAB' | 'UNKNOWN';

export interface HandDetectionResult {
  landmarks: HandLandmark[];
  handedness: Handedness;
  confidence: number;
  gesture: GestureType;
  fingerStates: FingerStates;
  /** Estimated distance from the camera in meters (pinhole apparent-size model); null when unavailable. */
  depthM: number | null;
}

export interface FingerStates {
  thumb: boolean;   // true = extended
  index: boolean;
  middle: boolean;
  ring: boolean;
  pinky: boolean;
}

export interface FrameMetrics {
  fps: number;
  latencyMs: number;
  hands: number;
}
