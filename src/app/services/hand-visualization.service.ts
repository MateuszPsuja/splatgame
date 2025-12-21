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
  private resizeObserver: ResizeObserver | null = null;

  attach(canvas: HTMLCanvasElement): void {
    this.ctx = canvas.getContext('2d');
    if (!this.ctx) {
      throw new Error('Unable to acquire 2D context');
    }

    const resize = () => {
      if (!this.ctx) return;
      const ratio = window.devicePixelRatio || 1;
      const w = Math.max(0, canvas.clientWidth);
      const h = Math.max(0, canvas.clientHeight);
      // set physical canvas size
      canvas.width = Math.round(w * ratio);
      canvas.height = Math.round(h * ratio);
      // Reset any existing transform and scale for DPR
      this.ctx.setTransform(1, 0, 0, 1, 0, 0);
      this.ctx.scale(ratio, ratio);
    };

    // Initial resize (will handle cases where clientWidth/clientHeight are 0)
    resize();

    // Observe size changes so canvas can be resized when its container becomes visible
    this.resizeObserver = new ResizeObserver(resize);
    this.resizeObserver.observe(canvas);
  }

  clear(): void {
    if (!this.ctx) return;
    this.ctx.clearRect(0, 0, this.ctx.canvas.width, this.ctx.canvas.height);
    // Stop observing when clearing to avoid leaks; attach() will recreate observer if needed
    if (this.resizeObserver) {
      try { this.resizeObserver.disconnect(); } catch (e) {}
      this.resizeObserver = null;
    }
    this.ctx = null;
  }

  render(results: HandDetectionResult[], video: HTMLVideoElement): void {
    if (!this.ctx) return;
    const ctx = this.ctx;
    ctx.save();
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);

    const canvasW = ctx.canvas.width / (window.devicePixelRatio || 1);
    const canvasH = ctx.canvas.height / (window.devicePixelRatio || 1);

    // Draw detection area boundary
    this.drawDetectionArea(ctx, canvasW, canvasH);

    results.forEach(result => {
      this.drawHandOutline(ctx, result.landmarks, canvasW, canvasH, result.handedness, result.gesture);
    });

    ctx.restore();
  }

  /** Render skeleton with dots and lines (for camera view) */
  renderSkeleton(results: HandDetectionResult[], video: HTMLVideoElement): void {
    if (!this.ctx) return;
    const ctx = this.ctx;
    ctx.save();
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);

    const canvasW = ctx.canvas.width / (window.devicePixelRatio || 1);
    const canvasH = ctx.canvas.height / (window.devicePixelRatio || 1);

    results.forEach(result => {
      this.drawSkeletonLines(ctx, result.landmarks, canvasW, canvasH, result.gesture);
      this.drawJoints(ctx, result.landmarks, canvasW, canvasH, result.gesture);
    });

    ctx.restore();
  }

  private drawSkeletonLines(
    ctx: CanvasRenderingContext2D,
    landmarks: HandLandmark[],
    width: number,
    height: number,
    gesture: GestureType
  ): void {
    let color = '#8b5cf6';
    if (gesture === 'OPEN') {
      color = '#5eead4';
    } else if (gesture === 'GRAB') {
      color = '#ef4444';
    }

    ctx.strokeStyle = color;
    ctx.lineWidth = 3;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    ctx.beginPath();
    HAND_CONNECTIONS.forEach(([start, end]) => {
      const a = landmarks[start];
      const b = landmarks[end];
      if (!a || !b) return;
      ctx.moveTo(a.x * width, a.y * height);
      ctx.lineTo(b.x * width, b.y * height);
    });
    ctx.stroke();
  }

  private drawJoints(
    ctx: CanvasRenderingContext2D,
    landmarks: HandLandmark[],
    width: number,
    height: number,
    gesture: GestureType
  ): void {
    let color = '#8b5cf6';
    if (gesture === 'OPEN') {
      color = '#5eead4';
    } else if (gesture === 'GRAB') {
      color = '#ef4444';
    }

    landmarks.forEach(point => {
      ctx.beginPath();
      ctx.arc(point.x * width, point.y * height, 2, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      ctx.stroke();
    });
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

  private drawHandOutline(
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
    
    // Scale to match ball
    const scale = 1 + avgZ * 8;
    const clampedScale = Math.max(0.4, Math.min(1.8, scale));

    // Calculate center of hand (bounding box center)
    let minX = Infinity, maxX = -Infinity;
    let minY = Infinity, maxY = -Infinity;
    for (const lm of landmarks) {
      minX = Math.min(minX, lm.x * width);
      maxX = Math.max(maxX, lm.x * width);
      minY = Math.min(minY, lm.y * height);
      maxY = Math.max(maxY, lm.y * height);
    }
    const centerX = (minX + maxX) / 2;
    const centerY = (minY + maxY) / 2;

    // Choose color based on gesture
    let color = '#8b5cf6';
    if (gesture === 'OPEN') {
      color = '#5eead4';
    } else if (gesture === 'GRAB') {
      color = '#ef4444';
    }

    const iconSize = 60 * clampedScale;
    
    ctx.save();
    ctx.translate(centerX, centerY);
    ctx.scale(clampedScale, clampedScale);

    // Draw flat hand icon
    ctx.fillStyle = color;
    ctx.strokeStyle = color;
    ctx.lineWidth = 3;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    if (gesture === 'GRAB') {
      // Fist icon - simple rounded rectangle with thumb
      ctx.beginPath();
      this.roundRect(ctx, -25, -20, 50, 45, 12);
      ctx.fill();
      
      // Thumb
      ctx.beginPath();
      ctx.ellipse(-30, 5, 10, 14, 0, 0, Math.PI * 2);
      ctx.fill();
      
      // Knuckle lines
      ctx.strokeStyle = 'rgba(0,0,0,0.3)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(-15, -15);
      ctx.lineTo(-15, 15);
      ctx.moveTo(0, -18);
      ctx.lineTo(0, 18);
      ctx.moveTo(15, -15);
      ctx.lineTo(15, 15);
      ctx.stroke();
    } else {
      // Open hand icon - palm with 5 fingers
      // Palm
      ctx.beginPath();
      this.roundRect(ctx, -22, 0, 44, 35, 8);
      ctx.fill();
      
      // Fingers (4 main fingers)
      const fingerWidth = 9;
      const fingerGap = 11;
      const startX = -16;
      const fingerHeights = [32, 40, 38, 30];
      
      for (let i = 0; i < 4; i++) {
        ctx.beginPath();
        this.roundRect(ctx, startX + i * fingerGap, -fingerHeights[i], fingerWidth, fingerHeights[i] + 5, 4);
        ctx.fill();
      }
      
      // Thumb
      ctx.beginPath();
      ctx.save();
      ctx.translate(-28, 8);
      ctx.rotate(-0.4);
      this.roundRect(ctx, 0, -12, 12, 28, 5);
      ctx.fill();
      ctx.restore();
    }

    ctx.restore();
  }

  private roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }
}
