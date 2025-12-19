import { Injectable, NgZone, OnDestroy } from '@angular/core';
import * as THREE from 'three';

@Injectable({ providedIn: 'root' })
export class ThreeJsService implements OnDestroy {
  private renderer?: THREE.WebGLRenderer;
  private scene?: THREE.Scene;
  private camera?: THREE.PerspectiveCamera;
  private animationId?: number;

  constructor(private readonly zone: NgZone) {}

  init(canvas: HTMLCanvasElement): void {
    this.dispose();

    const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true });
    renderer.setSize(canvas.clientWidth, canvas.clientHeight, false);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(
      60,
      canvas.clientWidth / canvas.clientHeight,
      0.1,
      100
    );
    camera.position.set(0, 0, 2);

    const light = new THREE.DirectionalLight(0xffffff, 1);
    light.position.set(2, 2, 2);
    scene.add(light);

    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
  }

  render(loop: () => void): void {
    if (!this.renderer || !this.scene || !this.camera) {
      return;
    }

    const tick = (): void => {
      loop();
      this.renderer!.render(this.scene!, this.camera!);
      this.animationId = requestAnimationFrame(tick);
    };

    this.zone.runOutsideAngular(() => {
      this.animationId = requestAnimationFrame(tick);
    });
  }

  add(object: THREE.Object3D): void {
    this.scene?.add(object);
  }

  dispose(): void {
    if (this.animationId) {
      cancelAnimationFrame(this.animationId);
      this.animationId = undefined;
    }
    this.renderer?.dispose();
    this.renderer = undefined;
    this.scene = undefined;
    this.camera = undefined;
  }

  ngOnDestroy(): void {
    this.dispose();
  }
}
