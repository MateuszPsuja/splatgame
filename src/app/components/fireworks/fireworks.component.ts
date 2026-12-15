import { AfterViewInit, Component, ElementRef, OnDestroy, ViewChild } from '@angular/core';

interface FireworkParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  color: string;
  size: number;
}

/** Full-screen additive particle overlay for celebration bursts. */
@Component({
  selector: 'app-fireworks',
  standalone: true,
  template: `<canvas #canvas class="fireworks-canvas"></canvas>`,
  styles: [
    `
      .fireworks-canvas {
        position: fixed;
        inset: 0;
        width: 100vw;
        height: 100vh;
        pointer-events: none;
        z-index: 1100;
      }
    `,
  ],
})
export class FireworksComponent implements AfterViewInit, OnDestroy {
  @ViewChild('canvas', { static: true }) canvasRef!: ElementRef<HTMLCanvasElement>;

  private readonly colors = ['#55f7de', '#ff4e78', '#d9ff50', '#7a5cff', '#ffd166', '#4ecbff'];
  private ctx?: CanvasRenderingContext2D;
  private particles: FireworkParticle[] = [];
  private rafId = 0;
  private burstTimer: ReturnType<typeof setInterval> | null = null;
  private endTime = 0;
  private lastFrame = 0;

  ngAfterViewInit(): void {
    this.ctx = this.canvasRef.nativeElement.getContext('2d') ?? undefined;
    this.resize();
    window.addEventListener('resize', this.resize);
  }

  ngOnDestroy(): void {
    this.stop();
    window.removeEventListener('resize', this.resize);
  }

  /** Fire bursts across the screen for a while, then clean up. */
  launch(durationMs = 7000): void {
    if (!this.ctx) return;
    this.stop();
    this.endTime = performance.now() + durationMs;
    this.spawnBurst();
    this.burstTimer = setInterval(() => {
      if (performance.now() > this.endTime) {
        this.stop();
        return;
      }
      this.spawnBurst();
    }, 420);
    this.lastFrame = performance.now();
    this.rafId = requestAnimationFrame(this.tick);
  }

  private stop(): void {
    if (this.burstTimer !== null) {
      clearInterval(this.burstTimer);
      this.burstTimer = null;
    }
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    this.particles = [];
    const canvas = this.canvasRef.nativeElement;
    this.ctx?.clearRect(0, 0, canvas.width, canvas.height);
  }

  private resize = (): void => {
    const canvas = this.canvasRef.nativeElement;
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;
  };

  private spawnBurst(): void {
    const canvas = this.canvasRef.nativeElement;
    const x = canvas.width * (0.15 + Math.random() * 0.7);
    const y = canvas.height * (0.12 + Math.random() * 0.45);
    const color = this.colors[Math.floor(Math.random() * this.colors.length)];
    const count = 60 + Math.floor(Math.random() * 40);
    for (let i = 0; i < count; i += 1) {
      const angle = (Math.PI * 2 * i) / count + Math.random() * 0.2;
      const speed = 90 + Math.random() * 220;
      this.particles.push({
        x,
        y,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        life: 0,
        maxLife: 0.9 + Math.random() * 0.7,
        color,
        size: 1.5 + Math.random() * 2,
      });
    }
  }

  private tick = (now: number): void => {
    const ctx = this.ctx;
    if (!ctx) return;
    const dt = Math.min((now - this.lastFrame) / 1000, 0.05);
    this.lastFrame = now;
    const canvas = this.canvasRef.nativeElement;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.globalCompositeOperation = 'lighter';
    this.particles = this.particles.filter((p) => {
      p.life += dt;
      if (p.life >= p.maxLife) return false;
      p.vy += 220 * dt;
      p.vx *= 1 - 0.9 * dt;
      p.vy *= 1 - 0.4 * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      ctx.globalAlpha = 1 - p.life / p.maxLife;
      ctx.fillStyle = p.color;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
      ctx.fill();
      return true;
    });
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    if (now > this.endTime && this.particles.length === 0) {
      this.stop();
      return;
    }
    this.rafId = requestAnimationFrame(this.tick);
  };
}