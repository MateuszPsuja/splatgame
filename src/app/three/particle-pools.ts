import * as THREE from 'three';

/**
 * Fixed-capacity particle pools for paint impacts. Everything here reuses
 * pre-allocated typed arrays and instanced/points buffers so the render loop
 * never allocates. Dead instances are scaled to zero (or colored black for the
 * additive mist) and skipped, keeping the per-frame cost proportional to the
 * number of live particles rather than the pool capacity.
 *
 *  - Droplets: InstancedMesh of low-poly spheres, per-instance color, 3D spray
 *    with gravity and a floor bounce.
 *  - Mist: additive Points that fade to black (invisible under additive blend).
 *  - Confetti: InstancedMesh of small planes with tumble spin, spawned on a
 *    bullseye.
 */

export interface ParticleBounds {
  floorY: number;
  backWallZ: number;
}

const DROPLET_CAP = 512;
const MIST_CAP = 256;
const CONFETTI_CAP = 300;

export class ParticlePools {
  private readonly scene: THREE.Scene;
  private readonly bounds: ParticleBounds;

  private readonly dummy = new THREE.Object3D();
  private readonly scratchColor = new THREE.Color();

  // Droplets
  private droplets!: THREE.InstancedMesh;
  private readonly dropPos = new Float32Array(DROPLET_CAP * 3);
  private readonly dropVel = new Float32Array(DROPLET_CAP * 3);
  private readonly dropAge = new Float32Array(DROPLET_CAP);
  private readonly dropLife = new Float32Array(DROPLET_CAP);
  private readonly dropScale = new Float32Array(DROPLET_CAP);
  private readonly dropActive = new Uint8Array(DROPLET_CAP);
  private readonly dropCursor = { v: 0 };

  // Mist
  private mist!: THREE.Points;
  private mistPosAttr!: THREE.BufferAttribute;
  private mistColAttr!: THREE.BufferAttribute;
  private readonly mistPos = new Float32Array(MIST_CAP * 3);
  private readonly mistCol = new Float32Array(MIST_CAP * 3);
  private readonly mistVel = new Float32Array(MIST_CAP * 3);
  private readonly mistBaseCol = new Float32Array(MIST_CAP * 3);
  private readonly mistAge = new Float32Array(MIST_CAP);
  private readonly mistLife = new Float32Array(MIST_CAP);
  private readonly mistActive = new Uint8Array(MIST_CAP);
  private readonly mistCursor = { v: 0 };

  // Confetti
  private confetti!: THREE.InstancedMesh;
  private readonly confPos = new Float32Array(CONFETTI_CAP * 3);
  private readonly confVel = new Float32Array(CONFETTI_CAP * 3);
  private readonly confRot = new Float32Array(CONFETTI_CAP * 3);
  private readonly confRotSpd = new Float32Array(CONFETTI_CAP * 3);
  private readonly confAge = new Float32Array(CONFETTI_CAP);
  private readonly confLife = new Float32Array(CONFETTI_CAP);
  private readonly confActive = new Uint8Array(CONFETTI_CAP);
  private readonly confCursor = { v: 0 };

  constructor(scene: THREE.Scene, bounds: ParticleBounds) {
    this.scene = scene;
    this.bounds = bounds;
    this.buildDroplets();
    this.buildMist();
    this.buildConfetti();
  }

  private buildDroplets(): void {
    const geometry = new THREE.SphereGeometry(0.035, 6, 5);
    const material = new THREE.MeshBasicMaterial({ color: 0xffffff });
    this.droplets = new THREE.InstancedMesh(geometry, material, DROPLET_CAP);
    this.droplets.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.droplets.frustumCulled = false;
    this.hideAllInstances(this.droplets, DROPLET_CAP);
    this.prefillInstanceColor(this.droplets, DROPLET_CAP);
    this.scene.add(this.droplets);
  }

  private buildMist(): void {
    const geometry = new THREE.BufferGeometry();
    for (let i = 0; i < MIST_CAP; i++) this.mistPos[i * 3 + 1] = -9999;
    this.mistPosAttr = new THREE.BufferAttribute(this.mistPos, 3);
    this.mistColAttr = new THREE.BufferAttribute(this.mistCol, 3);
    this.mistPosAttr.setUsage(THREE.DynamicDrawUsage);
    this.mistColAttr.setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute('position', this.mistPosAttr);
    geometry.setAttribute('color', this.mistColAttr);
    const material = new THREE.PointsMaterial({
      size: 0.06,
      blending: THREE.AdditiveBlending,
      vertexColors: true,
      transparent: true,
      depthWrite: false,
      sizeAttenuation: true,
    });
    this.mist = new THREE.Points(geometry, material);
    this.mist.frustumCulled = false;
    this.scene.add(this.mist);
  }

  private buildConfetti(): void {
    const geometry = new THREE.PlaneGeometry(0.07, 0.1);
    const material = new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide });
    this.confetti = new THREE.InstancedMesh(geometry, material, CONFETTI_CAP);
    this.confetti.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.confetti.frustumCulled = false;
    this.hideAllInstances(this.confetti, CONFETTI_CAP);
    this.prefillInstanceColor(this.confetti, CONFETTI_CAP);
    this.scene.add(this.confetti);
  }

  /**
   * Allocate instanceColor up front (white) so the material program is compiled
   * with instancing-color support from the very first render, rather than
   * recompiling when the first particle spawns mid-session.
   */
  private prefillInstanceColor(mesh: THREE.InstancedMesh, cap: number): void {
    const white = new THREE.Color(0xffffff);
    for (let i = 0; i < cap; i++) mesh.setColorAt(i, white);
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  }

  /** Find a free slot (round-robin), overwriting the oldest when full. */
  private alloc(active: Uint8Array, cursor: { v: number }, cap: number): number {
    for (let i = 0; i < cap; i++) {
      const idx = (cursor.v + i) % cap;
      if (!active[idx]) {
        cursor.v = (idx + 1) % cap;
        return idx;
      }
    }
    const idx = cursor.v;
    cursor.v = (idx + 1) % cap;
    return idx;
  }

  private hideInstance(mesh: THREE.InstancedMesh, idx: number): void {
    this.dummy.position.set(0, 0, 0);
    this.dummy.rotation.set(0, 0, 0);
    this.dummy.scale.setScalar(0);
    this.dummy.updateMatrix();
    mesh.setMatrixAt(idx, this.dummy.matrix);
  }

  private hideAllInstances(mesh: THREE.InstancedMesh, cap: number): void {
    this.dummy.position.set(0, 0, 0);
    this.dummy.rotation.set(0, 0, 0);
    this.dummy.scale.setScalar(0);
    this.dummy.updateMatrix();
    for (let i = 0; i < cap; i++) mesh.setMatrixAt(i, this.dummy.matrix);
    mesh.instanceMatrix.needsUpdate = true;
  }

  /** Spawn one impact's worth of droplets + mist (+ confetti on a bullseye). */
  spawnImpact(x: number, y: number, z: number, color: number, isBullseye: boolean): void {
    this.spawnDroplets(x, y, z, color, 40 + Math.floor(Math.random() * 30));
    this.spawnMist(x, y, z, color, 20 + Math.floor(Math.random() * 16));
    if (isBullseye) {
      this.spawnConfetti(x, y, z, color, 60 + Math.floor(Math.random() * 40));
    }
  }

  private spawnDroplets(x: number, y: number, z: number, color: number, count: number): void {
    this.scratchColor.set(color);
    for (let n = 0; n < count; n++) {
      const idx = this.alloc(this.dropActive, this.dropCursor, DROPLET_CAP);
      const i3 = idx * 3;
      this.dropPos[i3] = x + (Math.random() - 0.5) * 0.12;
      this.dropPos[i3 + 1] = y + (Math.random() - 0.5) * 0.12;
      this.dropPos[i3 + 2] = z + 0.04;
      const ang = Math.random() * Math.PI * 2;
      const radial = 0.015 + Math.random() * 0.05;
      this.dropVel[i3] = Math.cos(ang) * radial;
      this.dropVel[i3 + 1] = Math.sin(ang) * radial * 0.4 + 0.012 + Math.random() * 0.03;
      this.dropVel[i3 + 2] = 0.02 + Math.random() * 0.055;
      this.dropAge[idx] = 0;
      this.dropLife[idx] = 34 + Math.random() * 34;
      this.dropScale[idx] = 0.55 + Math.random() * 0.75;
      this.dropActive[idx] = 1;
      this.droplets.setColorAt(idx, this.scratchColor);
    }
    if (this.droplets.instanceColor) this.droplets.instanceColor.needsUpdate = true;
  }

  private spawnMist(x: number, y: number, z: number, color: number, count: number): void {
    this.scratchColor.set(color);
    const r = this.scratchColor.r;
    const g = this.scratchColor.g;
    const b = this.scratchColor.b;
    for (let n = 0; n < count; n++) {
      const idx = this.alloc(this.mistActive, this.mistCursor, MIST_CAP);
      const i3 = idx * 3;
      this.mistPos[i3] = x + (Math.random() - 0.5) * 0.22;
      this.mistPos[i3 + 1] = y + (Math.random() - 0.5) * 0.22;
      this.mistPos[i3 + 2] = z + 0.05;
      const ang = Math.random() * Math.PI * 2;
      const spd = 0.01 + Math.random() * 0.03;
      this.mistVel[i3] = Math.cos(ang) * spd;
      this.mistVel[i3 + 1] = Math.sin(ang) * spd * 0.5 + 0.01;
      this.mistVel[i3 + 2] = 0.012 + Math.random() * 0.03;
      this.mistBaseCol[i3] = r;
      this.mistBaseCol[i3 + 1] = g;
      this.mistBaseCol[i3 + 2] = b;
      this.mistCol[i3] = r;
      this.mistCol[i3 + 1] = g;
      this.mistCol[i3 + 2] = b;
      this.mistAge[idx] = 0;
      this.mistLife[idx] = 24 + Math.random() * 24;
      this.mistActive[idx] = 1;
    }
    this.mistColAttr.needsUpdate = true;
    this.mistPosAttr.needsUpdate = true;
  }

  private spawnConfetti(x: number, y: number, z: number, ballColor: number, count: number): void {
    const base = this.scratchColor.set(ballColor);
    const white = new THREE.Color(0xffffff);
    const gold = new THREE.Color(0xffd24a);
    for (let n = 0; n < count; n++) {
      const idx = this.alloc(this.confActive, this.confCursor, CONFETTI_CAP);
      const i3 = idx * 3;
      this.confPos[i3] = x + (Math.random() - 0.5) * 0.3;
      this.confPos[i3 + 1] = y + (Math.random() - 0.5) * 0.3;
      this.confPos[i3 + 2] = z + 0.1;
      const ang = Math.random() * Math.PI * 2;
      const spd = 0.03 + Math.random() * 0.06;
      this.confVel[i3] = Math.cos(ang) * spd;
      this.confVel[i3 + 1] = 0.04 + Math.random() * 0.06;
      this.confVel[i3 + 2] = 0.02 + Math.random() * 0.04;
      this.confRot[i3] = Math.random() * Math.PI * 2;
      this.confRot[i3 + 1] = Math.random() * Math.PI * 2;
      this.confRot[i3 + 2] = Math.random() * Math.PI * 2;
      this.confRotSpd[i3] = (Math.random() - 0.5) * 0.3;
      this.confRotSpd[i3 + 1] = (Math.random() - 0.5) * 0.3;
      this.confRotSpd[i3 + 2] = (Math.random() - 0.5) * 0.3;
      this.confAge[idx] = 0;
      this.confLife[idx] = 60 + Math.random() * 50;
      this.confActive[idx] = 1;
      const pick = Math.random();
      const c = pick < 0.5 ? base : pick < 0.75 ? white : gold;
      this.confetti.setColorAt(idx, c);
    }
    if (this.confetti.instanceColor) this.confetti.instanceColor.needsUpdate = true;
  }

  /** Integrate every pool. Call once per rendered frame. */
  update(): void {
    this.updateDroplets();
    this.updateMist();
    this.updateConfetti();
  }

  private updateDroplets(): void {
    const gravity = 0.0032;
    const floorY = this.bounds.floorY + 0.03;
    let anyActive = false;
    for (let idx = 0; idx < DROPLET_CAP; idx++) {
      if (!this.dropActive[idx]) continue;
      anyActive = true;
      const i3 = idx * 3;
      this.dropAge[idx] += 1;
      const life = this.dropAge[idx] / this.dropLife[idx];
      if (life >= 1) {
        this.dropActive[idx] = 0;
        this.hideInstance(this.droplets, idx);
        continue;
      }
      this.dropVel[i3 + 1] -= gravity;
      this.dropPos[i3] += this.dropVel[i3];
      this.dropPos[i3 + 1] += this.dropVel[i3 + 1];
      this.dropPos[i3 + 2] += this.dropVel[i3 + 2];
      if (this.dropPos[i3 + 1] <= floorY) {
        this.dropPos[i3 + 1] = floorY;
        this.dropVel[i3 + 1] = -this.dropVel[i3 + 1] * 0.3;
        this.dropVel[i3] *= 0.7;
        this.dropVel[i3 + 2] *= 0.7;
      }
      const s = this.dropScale[idx] * Math.max(0.001, 1 - life * 0.85);
      this.dummy.position.set(this.dropPos[i3], this.dropPos[i3 + 1], this.dropPos[i3 + 2]);
      this.dummy.rotation.set(0, 0, 0);
      this.dummy.scale.setScalar(s);
      this.dummy.updateMatrix();
      this.droplets.setMatrixAt(idx, this.dummy.matrix);
    }
    if (anyActive) this.droplets.instanceMatrix.needsUpdate = true;
  }

  private updateMist(): void {
    let anyActive = false;
    for (let idx = 0; idx < MIST_CAP; idx++) {
      if (!this.mistActive[idx]) continue;
      anyActive = true;
      const i3 = idx * 3;
      this.mistAge[idx] += 1;
      const life = this.mistAge[idx] / this.mistLife[idx];
      if (life >= 1) {
        this.mistActive[idx] = 0;
        this.mistCol[i3] = 0;
        this.mistCol[i3 + 1] = 0;
        this.mistCol[i3 + 2] = 0;
        continue;
      }
      this.mistPos[i3] += this.mistVel[i3];
      this.mistPos[i3 + 1] += this.mistVel[i3 + 1];
      this.mistPos[i3 + 2] += this.mistVel[i3 + 2];
      this.mistVel[i3] *= 0.96;
      this.mistVel[i3 + 1] = this.mistVel[i3 + 1] * 0.96 + 0.0004;
      this.mistVel[i3 + 2] *= 0.96;
      const fade = 1 - life;
      this.mistCol[i3] = this.mistBaseCol[i3] * fade;
      this.mistCol[i3 + 1] = this.mistBaseCol[i3 + 1] * fade;
      this.mistCol[i3 + 2] = this.mistBaseCol[i3 + 2] * fade;
    }
    if (anyActive) {
      this.mistPosAttr.needsUpdate = true;
      this.mistColAttr.needsUpdate = true;
    }
  }

  private updateConfetti(): void {
    const gravity = 0.0022;
    const floorY = this.bounds.floorY + 0.02;
    let anyActive = false;
    for (let idx = 0; idx < CONFETTI_CAP; idx++) {
      if (!this.confActive[idx]) continue;
      anyActive = true;
      const i3 = idx * 3;
      this.confAge[idx] += 1;
      const life = this.confAge[idx] / this.confLife[idx];
      if (life >= 1) {
        this.confActive[idx] = 0;
        this.hideInstance(this.confetti, idx);
        continue;
      }
      this.confVel[i3 + 1] -= gravity;
      this.confVel[i3] *= 0.985;
      this.confVel[i3 + 1] *= 0.99;
      this.confVel[i3 + 2] *= 0.985;
      this.confPos[i3] += this.confVel[i3];
      this.confPos[i3 + 1] += this.confVel[i3 + 1];
      this.confPos[i3 + 2] += this.confVel[i3 + 2];
      if (this.confPos[i3 + 1] <= floorY) {
        this.confPos[i3 + 1] = floorY;
        this.confVel[i3 + 1] = 0;
        this.confVel[i3] *= 0.5;
        this.confVel[i3 + 2] *= 0.5;
      }
      this.confRot[i3] += this.confRotSpd[i3];
      this.confRot[i3 + 1] += this.confRotSpd[i3 + 1];
      this.confRot[i3 + 2] += this.confRotSpd[i3 + 2];
      const s = Math.max(0.001, 1 - life * 0.3);
      this.dummy.position.set(this.confPos[i3], this.confPos[i3 + 1], this.confPos[i3 + 2]);
      this.dummy.rotation.set(this.confRot[i3], this.confRot[i3 + 1], this.confRot[i3 + 2]);
      this.dummy.scale.setScalar(s);
      this.dummy.updateMatrix();
      this.confetti.setMatrixAt(idx, this.dummy.matrix);
    }
    if (anyActive) this.confetti.instanceMatrix.needsUpdate = true;
  }

  /** Reset every pool to its hidden state (used on round reset / clear). */
  clear(): void {
    this.dropActive.fill(0);
    this.mistActive.fill(0);
    this.confActive.fill(0);
    this.hideAllInstances(this.droplets, DROPLET_CAP);
    this.hideAllInstances(this.confetti, CONFETTI_CAP);
    this.mistCol.fill(0);
    for (let i = 0; i < MIST_CAP; i++) this.mistPos[i * 3 + 1] = -9999;
    this.mistColAttr.needsUpdate = true;
    this.mistPosAttr.needsUpdate = true;
  }

  /** Remove pools from the scene and release GPU resources. */
  dispose(): void {
    this.scene.remove(this.droplets);
    this.scene.remove(this.mist);
    this.scene.remove(this.confetti);
    this.droplets.geometry.dispose();
    (this.droplets.material as THREE.Material).dispose();
    this.mist.geometry.dispose();
    (this.mist.material as THREE.Material).dispose();
    this.confetti.geometry.dispose();
    (this.confetti.material as THREE.Material).dispose();
  }
}