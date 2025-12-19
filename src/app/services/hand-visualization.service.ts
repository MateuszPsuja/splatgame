import { Injectable } from '@angular/core';
import { HandDetectionResult, HandLandmark, GestureType } from '../models/hand-detection.types';

// Pairs of landmark indices to draw skeleton lines
const HAND_CONNECTIONS: Array<[number, number]> = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20],
  [0, 17]
];

@Injectable({ providedIn: 'root' })
export class HandVisualizationService {
  private ctx: CanvasRenderingContext2D | null = null;

  attach(canvas: HTMLCanvasElement): void {
    this.ctx = canvas.getContext('2d');
    if (!this.ctx) {
      throw new Error('Unable to acquire 2D context');
    }
    const ratio = window.devicePixelRatio || 1;
    canvas.width = canvas.clientWidth * ratio;
    canvas.height = canvas.clientHeight * ratio;
    this.ctx.scale(ratio, ratio);
  }

  clear(): void {
    if (!this.ctx) return;
    this.ctx.clearRect(0, 0, this.ctx.canvas.width, this.ctx.canvas.height);
  }

  render(results: HandDetectionResult[], video: HTMLVideoElement): void {
    if (!this.ctx) return;
    const ctx = this.ctx;
    ctx.save();
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);

    const canvasW = ctx.canvas.width / (window.devicePixelRatio || 1);
    const canvasH = ctx.canvas.height / (window.devicePixelRatio || 1);
    const videoW = video.videoWidth || canvasW;
    const videoH = video.videoHeight || canvasH;

    // Draw detection area boundary
    this.drawDetectionArea(ctx, canvasW, canvasH);

    results.forEach(result => {
      this.drawSkeleton(ctx, result.landmarks, canvasW, canvasH, result.handedness, result.gesture);
      this.drawJoints(ctx, result.landmarks, canvasW, canvasH);
    });

    ctx.restore();
  }

  private drawDetectionArea(
    ctx: CanvasRenderingContext2D,
    width: number,
    height: number
  ): void {
    const padding = 20;
    const cornerSize = 30;

    // Semi-transparent background outside detection zone
    ctx.fillStyle = 'rgba(0, 0, 0, 0.3)';
    ctx.fillRect(0, 0, width, height);

    // Clear the detection area (make it transparent)
    ctx.clearRect(padding, padding, width - padding * 2, height - padding * 2);

    // Draw corner brackets
    ctx.strokeStyle = 'rgba(94, 234, 212, 0.6)';
    ctx.lineWidth = 3;
    ctx.lineCap = 'round';

    // Top-left corner
    ctx.beginPath();
    ctx.moveTo(padding, padding + cornerSize);
    ctx.lineTo(padding, padding);
    ctx.lineTo(padding + cornerSize, padding);
    ctx.stroke();

    // Top-right corner
    ctx.beginPath();
    ctx.moveTo(width - padding - cornerSize, padding);
    ctx.lineTo(width - padding, padding);
    ctx.lineTo(width - padding, padding + cornerSize);
    ctx.stroke();

    // Bottom-left corner
    ctx.beginPath();
    ctx.moveTo(padding, height - padding - cornerSize);
    ctx.lineTo(padding, height - padding);
    ctx.lineTo(padding + cornerSize, height - padding);
    ctx.stroke();

    // Bottom-right corner
    ctx.beginPath();
    ctx.moveTo(width - padding - cornerSize, height - padding);
    ctx.lineTo(width - padding, height - padding);
    ctx.lineTo(width - padding, height - padding - cornerSize);
    ctx.stroke();

    // Label
    ctx.font = '12px system-ui, sans-serif';
    ctx.fillStyle = 'rgba(255, 255, 255, 0.5)';
    ctx.textAlign = 'center';
    ctx.fillText('DETECTION AREA', width / 2, height - padding + 14);
  }

  private drawSkeleton(
    ctx: CanvasRenderingContext2D,
    landmarks: HandLandmark[],
    width: number,
    height: number,
    handedness: 'LEFT' | 'RIGHT',
    gesture: GestureType
  ): void {
    // Calculate average z for scaling
    let avgZ = 0;
    for (const lm of landmarks) {
      avgZ += lm.z;
    }
    avgZ /= landmarks.length;
    
    // Scale to match ball: hand closer to camera (negative z) = back of box = smaller
    // Same direction as ball z mapping: posZ = 1.5 + z * 15
    const scale = 1 + avgZ * 8;
    const clampedScale = Math.max(0.4, Math.min(1.8, scale));

    // Color based on gesture: teal for open, red for grab, purple for unknown
    let color = '#8b5cf6'; // unknown/default
    if (gesture === 'OPEN') {
      color = '#5eead4';
    } else if (gesture === 'GRAB') {
      color = '#ef4444';
    }

    ctx.strokeStyle = color;
    ctx.lineWidth = 4 * clampedScale;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    // Calculate center of hand for scaling around center
    let centerX = 0, centerY = 0;
    for (const lm of landmarks) {
      centerX += lm.x * width;
      centerY += lm.y * height;
    }
    centerX /= landmarks.length;
    centerY /= landmarks.length;

    ctx.save();
    ctx.translate(centerX, centerY);
    ctx.scale(clampedScale, clampedScale);
    ctx.translate(-centerX, -centerY);

    ctx.beginPath();
    HAND_CONNECTIONS.forEach(([start, end]) => {
      const a = landmarks[start];
      const b = landmarks[end];
      if (!a || !b) return;
      ctx.moveTo(a.x * width, a.y * height);
      ctx.lineTo(b.x * width, b.y * height);
    });
    ctx.stroke();
    ctx.restore();
  }

  private drawJoints(
    ctx: CanvasRenderingContext2D,
    landmarks: HandLandmark[],
    width: number,
    height: number
  ): void {
    // Calculate average z for scaling
    let avgZ = 0;
    for (const lm of landmarks) {
      avgZ += lm.z;
    }
    avgZ /= landmarks.length;
    const scale = 1 + avgZ * 8;
    const clampedScale = Math.max(0.4, Math.min(1.8, scale));

    // Calculate center of hand for scaling
    let centerX = 0, centerY = 0;
    for (const lm of landmarks) {
      centerX += lm.x * width;
      centerY += lm.y * height;
    }
    centerX /= landmarks.length;
    centerY /= landmarks.length;

    ctx.save();
    ctx.translate(centerX, centerY);
    ctx.scale(clampedScale, clampedScale);
    ctx.translate(-centerX, -centerY);

    ctx.fillStyle = '#ffffff';
    landmarks.forEach(point => {
      ctx.beginPath();
      ctx.arc(point.x * width, point.y * height, 5, 0, Math.PI * 2);
      ctx.fill();
    });
    ctx.restore();
  }
}
