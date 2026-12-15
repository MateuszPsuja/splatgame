import { Injectable } from '@angular/core';

type SoundName = 'grab' | 'throw' | 'hit' | 'miss' | 'gameOver' | 'bullseye';

/**
 * Small, dependency-free game sound engine. The audio context is created only
 * after a user gesture, which keeps it compatible with browser autoplay rules.
 */
@Injectable({ providedIn: 'root' })
export class AudioService {
  private readonly storageKey = 'splat-game-audio-settings';
  private context?: AudioContext;
  private masterGain?: GainNode;
  private muted = false;
  private volume = 0.65;

  constructor() {
    this.restoreSettings();
  }

  get isMuted(): boolean {
    return this.muted;
  }

  get masterVolume(): number {
    return this.volume;
  }

  /** Call from a click handler to unlock audio in browsers that require it. */
  async initialize(): Promise<void> {
    this.ensureContext();
    if (this.context?.state === 'suspended') {
      await this.context.resume();
    }
  }

  toggleMuted(): void {
    this.muted = !this.muted;
    this.applyVolume();
    this.saveSettings();
  }

  setVolume(value: number): void {
    this.volume = Math.max(0, Math.min(1, value));
    this.applyVolume();
    this.saveSettings();
  }

  playGrab(): void {
    this.play('grab');
  }

  playThrow(): void {
    this.play('throw');
  }

  /** Hit thud; pitch rises with the current streak (capped) for combo feel. */
  playHit(streak = 0): void {
    this.play('hit', streak);
  }

  /** Bright ascending arpeggio for a bullseye. */
  playBullseye(): void {
    this.play('bullseye');
  }

  playMiss(): void {
    this.play('miss');
  }

  playGameOver(): void {
    this.play('gameOver');
  }

  private ensureContext(): void {
    if (this.context) return;

    this.context = new AudioContext();
    this.masterGain = this.context.createGain();
    this.masterGain.connect(this.context.destination);
    this.applyVolume();
  }

  private play(name: SoundName, streak = 0): void {
    if (!this.context || !this.masterGain || this.muted) return;

    const now = this.context.currentTime;
    switch (name) {
      case 'grab':
        this.tone(330, 0.08, 'sine', 0.16, now, 1.15);
        break;
      case 'throw':
        this.tone(220, 0.14, 'triangle', 0.18, now, 1.8);
        break;
      case 'hit': {
        // Pitch climbs with the streak so consecutive hits feel escalating.
        const pitch = 1 + Math.min(streak, 8) * 0.06;
        this.tone(660 * pitch, 0.08, 'square', 0.13, now, 1.35);
        this.tone(880 * pitch, 0.16, 'sine', 0.1, now + 0.035, 1.1);
        break;
      }
      case 'bullseye':
        this.tone(660, 0.09, 'square', 0.12, now, 1.2);
        this.tone(880, 0.09, 'square', 0.12, now + 0.06, 1.2);
        this.tone(1320, 0.14, 'sine', 0.13, now + 0.12, 1.1);
        this.tone(1760, 0.2, 'sine', 0.1, now + 0.18, 1.05);
        break;
      case 'miss':
        this.tone(220, 0.22, 'sawtooth', 0.12, now, 0.55);
        break;
      case 'gameOver':
        this.tone(392, 0.16, 'sine', 0.12, now, 0.9);
        this.tone(294, 0.2, 'sine', 0.12, now + 0.14, 0.8);
        this.tone(196, 0.32, 'sine', 0.14, now + 0.3, 0.75);
        break;
    }
  }

  private tone(
    frequency: number,
    duration: number,
    type: OscillatorType,
    gain: number,
    startTime: number,
    endFrequencyMultiplier: number,
  ): void {
    if (!this.context || !this.masterGain) return;

    const oscillator = this.context.createOscillator();
    const envelope = this.context.createGain();
    const endTime = startTime + duration;

    oscillator.type = type;
    oscillator.frequency.setValueAtTime(frequency, startTime);
    oscillator.frequency.exponentialRampToValueAtTime(
      Math.max(1, frequency * endFrequencyMultiplier),
      endTime,
    );
    envelope.gain.setValueAtTime(0.0001, startTime);
    envelope.gain.exponentialRampToValueAtTime(gain, startTime + 0.012);
    envelope.gain.exponentialRampToValueAtTime(0.0001, endTime);

    oscillator.connect(envelope);
    envelope.connect(this.masterGain);
    oscillator.start(startTime);
    oscillator.stop(endTime + 0.02);
  }

  private applyVolume(): void {
    if (!this.context || !this.masterGain) return;
    this.masterGain.gain.setTargetAtTime(this.muted ? 0 : this.volume, this.context.currentTime, 0.01);
  }

  private restoreSettings(): void {
    try {
      const stored = localStorage.getItem(this.storageKey);
      if (!stored) return;
      const settings = JSON.parse(stored) as { muted?: boolean; volume?: number };
      this.muted = settings.muted === true;
      if (typeof settings.volume === 'number') this.volume = Math.max(0, Math.min(1, settings.volume));
    } catch {
      // Audio preferences are optional; storage may be unavailable in private contexts.
    }
  }

  private saveSettings(): void {
    try {
      localStorage.setItem(this.storageKey, JSON.stringify({ muted: this.muted, volume: this.volume }));
    } catch {
      // Keep the current in-memory settings when persistence is unavailable.
    }
  }
}
