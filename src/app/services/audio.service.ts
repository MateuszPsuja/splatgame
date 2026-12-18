import { Injectable } from '@angular/core';
import { MusicMood, SynthwaveMusicEngine } from './music-engine';

type SoundName =
  | 'grab'
  | 'throw'
  | 'hit'
  | 'miss'
  | 'gameOver'
  | 'bullseye'
  | 'victory'
  | 'levelUp'
  | 'targetHide'
  | 'targetShow';

const MUSIC_LEVEL = 0.5;
const GAMEOVER_DUCK = 0.3;

/**
 * Small, dependency-free game sound engine. The audio context is created only
 * after a user gesture, which keeps it compatible with browser autoplay rules.
 * All sound is synthesized with the Web Audio API; voice-over uses the Web
 * Speech API. Music and speech obey the same mute/volume as the SFX.
 */
@Injectable({ providedIn: 'root' })
export class AudioService {
  private readonly storageKey = 'splat-game-audio-settings';
  private context?: AudioContext;
  private masterGain?: GainNode;
  private sfxGain?: GainNode;
  private musicGain?: GainNode;
  private noiseBuffer?: AudioBuffer;
  private musicEngine?: SynthwaveMusicEngine;
  private muted = false;
  private volume = 0.65;

  private selectedVoice?: SpeechSynthesisVoice;
  private voicesResolved = false;
  private speechPrimed = false;
  private speakToken = 0;
  private musicActive = false;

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
    if (this.muted) this.cancelSpeech();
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

  /** Short ascending sting for clearing a level. */
  playLevelUp(): void {
    this.play('levelUp');
  }

  playMiss(): void {
    this.play('miss');
  }

  playGameOver(): void {
    this.play('gameOver');
  }

  /** Bright ascending fanfare for a new best score. */
  playVictory(): void {
    this.play('victory');
  }

  /** Descending sweep + soft whoosh when a fading target vanishes. */
  playTargetHide(): void {
    this.play('targetHide');
  }

  /** Ascending two-note chime + sparkle when a fading target reappears. */
  playTargetShow(): void {
    this.play('targetShow');
  }

  startMusic(): void {
    this.ensureContext();
    if (!this.context || !this.musicGain || !this.musicEngine) return;
    this.musicActive = true;
    this.musicEngine.setMood('play');
    this.musicEngine.start();
    const now = this.context.currentTime;
    this.musicGain.gain.cancelScheduledValues(now);
    this.musicGain.gain.setValueAtTime(Math.max(0.0001, this.musicGain.gain.value), now);
    this.musicGain.gain.linearRampToValueAtTime(MUSIC_LEVEL, now + 1.2);
  }

  stopMusic(): void {
    if (!this.context || !this.musicGain || !this.musicEngine) return;
    this.musicActive = false;
    const now = this.context.currentTime;
    this.musicGain.gain.cancelScheduledValues(now);
    this.musicGain.gain.setValueAtTime(Math.max(0.0001, this.musicGain.gain.value), now);
    this.musicGain.gain.linearRampToValueAtTime(0.0001, now + 0.6);
    this.musicEngine.stop();
  }

  /** streak -> 0..1; drives arp brightness, extra layers and drum density. */
  setMusicIntensity(streak: number): void {
    this.musicEngine?.setIntensity(Math.min(streak / 5, 1));
  }

  setMusicMood(mood: MusicMood): void {
    this.musicEngine?.setMood(mood);
    if (!this.context || !this.musicGain) return;
    const now = this.context.currentTime;
    const target = mood === 'gameover' ? MUSIC_LEVEL * GAMEOVER_DUCK : MUSIC_LEVEL;
    this.musicGain.gain.cancelScheduledValues(now);
    this.musicGain.gain.setTargetAtTime(target, now, 0.4);
  }

  /**
   * Must be called synchronously inside the Enable-camera/Start click: loads
   * voices and fires a silent primer so iOS Safari's "first speak must be
   * inside a tap" rule is satisfied for later gameplay speech.
   */
  primeSpeech(): void {
    this.resolveVoices();
    if (this.speechPrimed || !('speechSynthesis' in window)) return;
    this.speechPrimed = true;
    try {
      const primer = new SpeechSynthesisUtterance(' ');
      primer.volume = 0;
      primer.lang = 'en-US';
      window.speechSynthesis.speak(primer);
    } catch {
      // Primer is best-effort; gameplay speech degrades to silent.
    }
  }

  speakHit(points: number, bullseye: boolean): void {
    const text = `${bullseye ? 'Bullseye' : 'Hit'}, ${points} ${points === 1 ? 'point' : 'points'}`;
    this.speak(text, 1.05);
  }

  /** Announce the upcoming level; primed by the start click for iOS. */
  speakLevel(level: number): void {
    this.speak(`Level ${level}`, 1.0, true);
  }

  speakWin(score: number): void {
    const text = `You win, ${score} ${score === 1 ? 'point' : 'points'}`;
    this.speak(text, 1.0);
  }

  speakGameOver(score: number): void {
    const text = `Game over, ${score} ${score === 1 ? 'point' : 'points'}`;
    this.speak(text, 1);
  }

  cancelSpeech(): void {
    this.speakToken += 1;
    if (!('speechSynthesis' in window)) return;
    try {
      window.speechSynthesis.cancel();
    } catch {
      // Cancellation is best-effort.
    }
  }

  private ensureContext(): void {
    if (this.context) return;

    this.context = new AudioContext();
    const ctx = this.context;

    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -18;
    compressor.knee.value = 20;
    compressor.ratio.value = 6;
    compressor.attack.value = 0.003;
    compressor.release.value = 0.2;
    compressor.connect(ctx.destination);

    this.masterGain = ctx.createGain();
    this.masterGain.connect(compressor);

    this.sfxGain = ctx.createGain();
    this.sfxGain.gain.value = 1;
    this.sfxGain.connect(this.masterGain);

    this.musicGain = ctx.createGain();
    this.musicGain.gain.value = 0.0001;
    this.musicGain.connect(this.masterGain);

    this.noiseBuffer = this.createNoiseBuffer(ctx);
    this.musicEngine = new SynthwaveMusicEngine(ctx, this.musicGain, this.noiseBuffer);
    this.applyVolume();

    document.addEventListener('visibilitychange', this.onVisibilityChange);
  }

  private onVisibilityChange = (): void => {
    if (document.visibilityState !== 'visible') return;
    if (this.context?.state === 'suspended') void this.context.resume();
    this.musicEngine?.resyncToBar();
  };

  private createNoiseBuffer(ctx: AudioContext): AudioBuffer {
    const length = Math.floor(ctx.sampleRate * 1.5);
    const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i += 1) {
      data[i] = Math.random() * 2 - 1;
    }
    return buffer;
  }

  private play(name: SoundName, streak = 0): void {
    if (!this.context || !this.sfxGain || this.muted) return;

    const now = this.context.currentTime;
    switch (name) {
      case 'grab':
        this.tone(400, 0.06, 'sine', 0.18, now, 0.45);
        this.noiseBurst({ start: now, duration: 0.02, gain: 0.06, type: 'highpass', freq: 3000 });
        break;
      case 'throw':
        this.noiseBurst({
          start: now,
          duration: 0.18,
          gain: 0.22,
          type: 'bandpass',
          freq: 400,
          freqMid: 2000,
          midTime: now + 0.07,
          freqEnd: 600,
          q: 1.2,
          attack: 0.03,
        });
        this.tone(180, 0.16, 'sine', 0.12, now, 0.7);
        break;
      case 'hit': {
        // Wet splat: sub thump + noise body + squish, with the streak ping underneath.
        this.tone(160, 0.12, 'sine', 0.35, now, 0.375);
        this.noiseBurst({
          start: now,
          duration: 0.1,
          gain: 0.25,
          type: 'lowpass',
          freq: 1800,
          freqEnd: 300,
          attack: 0.002,
        });
        this.noiseBurst({ start: now + 0.01, duration: 0.06, gain: 0.12, type: 'bandpass', freq: 800, q: 4 });
        const pitch = 1 + Math.min(streak, 8) * 0.06;
        this.tone(660 * pitch, 0.08, 'square', 0.06, now + 0.02, 1.35);
        this.tone(880 * pitch, 0.12, 'sine', 0.05, now + 0.05, 1.1);
        break;
      }
      case 'bullseye':
        this.tone(660, 0.09, 'square', 0.12, now, 1.2);
        this.tone(880, 0.09, 'square', 0.12, now + 0.06, 1.2);
        this.tone(1320, 0.14, 'sine', 0.13, now + 0.12, 1.1);
        this.tone(1760, 0.2, 'sine', 0.1, now + 0.18, 1.05);
        this.tone(2637, 0.5, 'sine', 0.06, now + 0.18, 0.9);
        this.noiseBurst({ start: now + 0.12, duration: 0.25, gain: 0.05, type: 'highpass', freq: 6000 });
        break;
      case 'levelUp': {
        // Short ascending arpeggio sting for a level clear.
        const notes = [523.25, 659.25, 783.99, 1046.5];
        notes.forEach((freq, i) => this.tone(freq, 0.1, 'square', 0.08, now + i * 0.07, 1.02));
        this.tone(1318.5, 0.22, 'sine', 0.08, now + 0.28, 1);
        break;
      }
      case 'miss':
        this.tone(220, 0.25, 'sawtooth', 0.14, now, 0.5);
        this.noiseBurst({ start: now, duration: 0.15, gain: 0.2, type: 'lowpass', freq: 200 });
        break;
      case 'gameOver':
        this.noiseBurst({
          start: now,
          duration: 0.8,
          gain: 0.1,
          type: 'lowpass',
          freq: 2000,
          freqEnd: 200,
          attack: 0.02,
        });
        this.tone(392, 0.16, 'sine', 0.12, now, 0.9);
        this.tone(294, 0.2, 'sine', 0.12, now + 0.14, 0.8);
        this.tone(196, 0.32, 'sine', 0.14, now + 0.3, 0.75);
        this.tone(98, 0.9, 'sine', 0.12, now + 0.3, 0.7);
        break;
      case 'victory': {
        // Fanfare starts just after the game-over sting so the two don't clash.
        const start = now + 0.4;
        const notes = [523.25, 659.25, 783.99, 1046.5, 1318.5, 1567.98];
        notes.forEach((freq, i) => this.tone(freq, 0.16, 'square', 0.1, start + i * 0.09, 1));
        this.tone(1046.5, 0.5, 'sine', 0.09, start + 0.5, 1);
        this.tone(2093, 0.6, 'sine', 0.06, start + 0.5, 0.9);
        this.noiseBurst({ start: start + 0.45, duration: 0.5, gain: 0.05, type: 'highpass', freq: 5500 });
        break;
      }
      case 'targetHide':
        // Descending sine sweep with a soft lowpass noise whoosh underneath.
        this.tone(700, 0.4, 'sine', 0.09, now, 200 / 700);
        this.noiseBurst({
          start: now,
          duration: 0.35,
          gain: 0.07,
          type: 'lowpass',
          freq: 1400,
          freqEnd: 250,
          attack: 0.04,
        });
        break;
      case 'targetShow':
        // Ascending two-note chime plus a light highpass sparkle tail.
        this.tone(520, 0.12, 'sine', 0.09, now, 1.02);
        this.tone(780, 0.18, 'sine', 0.09, now + 0.1, 1.02);
        this.noiseBurst({ start: now + 0.1, duration: 0.22, gain: 0.035, type: 'highpass', freq: 5000 });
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
    if (!this.context || !this.sfxGain) return;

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
    envelope.connect(this.sfxGain);
    oscillator.start(startTime);
    oscillator.stop(endTime + 0.02);
  }

  private noiseBurst(opts: {
    start: number;
    duration: number;
    gain: number;
    type: BiquadFilterType;
    freq: number;
    freqEnd?: number;
    freqMid?: number;
    midTime?: number;
    q?: number;
    attack?: number;
  }): void {
    if (!this.context || !this.sfxGain || !this.noiseBuffer) return;

    const ctx = this.context;
    const source = ctx.createBufferSource();
    source.buffer = this.noiseBuffer;
    source.loop = true;

    const filter = ctx.createBiquadFilter();
    filter.type = opts.type;
    filter.frequency.setValueAtTime(Math.max(20, opts.freq), opts.start);
    if (opts.freqMid !== undefined && opts.midTime !== undefined) {
      filter.frequency.exponentialRampToValueAtTime(Math.max(20, opts.freqMid), opts.midTime);
      if (opts.freqEnd !== undefined) {
        filter.frequency.exponentialRampToValueAtTime(Math.max(20, opts.freqEnd), opts.start + opts.duration);
      }
    } else if (opts.freqEnd !== undefined) {
      filter.frequency.exponentialRampToValueAtTime(Math.max(20, opts.freqEnd), opts.start + opts.duration);
    }
    if (opts.q !== undefined) filter.Q.setValueAtTime(opts.q, opts.start);

    const envelope = ctx.createGain();
    const attack = opts.attack ?? 0.005;
    envelope.gain.setValueAtTime(0.0001, opts.start);
    envelope.gain.exponentialRampToValueAtTime(opts.gain, opts.start + attack);
    envelope.gain.exponentialRampToValueAtTime(0.0001, opts.start + opts.duration);

    source.connect(filter);
    filter.connect(envelope);
    envelope.connect(this.sfxGain);
    source.start(opts.start);
    source.stop(opts.start + opts.duration + 0.02);
  }

  private applyVolume(): void {
    if (!this.context || !this.masterGain) return;
    this.masterGain.gain.setTargetAtTime(this.muted ? 0 : this.volume, this.context.currentTime, 0.01);
  }

  private resolveVoices(): void {
    if (this.voicesResolved || !('speechSynthesis' in window)) return;
    this.voicesResolved = true;
    const pick = (): void => {
      const voices = window.speechSynthesis.getVoices();
      if (!voices.length) return;
      const isEnglish = (voice: SpeechSynthesisVoice): boolean =>
        voice.lang.replace('_', '-').toLowerCase().startsWith('en');
      this.selectedVoice =
        voices.find((voice) => voice.localService && isEnglish(voice)) ?? voices.find(isEnglish);
    };
    pick();
    window.speechSynthesis.addEventListener('voiceschanged', pick);
  }

  private speak(text: string, rate: number, duckMusic = false): void {
    if (this.muted || !('speechSynthesis' in window)) return;
    this.resolveVoices();
    const token = ++this.speakToken;
    console.debug('[speech]', text);
    try {
      const synth = window.speechSynthesis;
      synth.cancel();
      if (synth.paused) synth.resume();

      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = 'en-US';
      if (this.selectedVoice) utterance.voice = this.selectedVoice;
      utterance.rate = rate;
      utterance.pitch = 1.05;
      utterance.volume = this.volume;

      let watchdog = 0;
      utterance.onstart = (): void => {
        window.clearTimeout(watchdog);
        if (duckMusic && this.musicActive && this.musicGain && this.context) {
          this.musicGain.gain.setTargetAtTime(MUSIC_LEVEL * 0.35, this.context.currentTime, 0.05);
        }
      };
      const restore = (): void => {
        if (!duckMusic) return;
        if (this.musicActive && this.musicGain && this.context) {
          this.musicGain.gain.setTargetAtTime(MUSIC_LEVEL, this.context.currentTime, 0.4);
        }
      };
      utterance.onend = restore;
      utterance.onerror = restore;

      // Defer the enqueue by one task so the cancel() above is fully processed
      // before this utterance lands: Chromium can drop an utterance enqueued in
      // the same tick as cancel(). The token check drops a stale enqueue that a
      // newer speak()/cancel() has already superseded.
      setTimeout(() => {
        if (token !== this.speakToken) return;
        try {
          synth.speak(utterance);
        } catch {
          return;
        }
        // Watchdog: if start never fires and the engine is idle, the utterance
        // was dropped — re-enqueue once. Skip when the engine reports
        // speaking/pending; its stuck state clears on the next cancel().
        watchdog = window.setTimeout(() => {
          if (token !== this.speakToken) return;
          if (synth.speaking || synth.pending) return;
          try {
            synth.speak(utterance);
          } catch {
            // Best-effort retry only.
          }
        }, 800);
      }, 0);
    } catch {
      // Speech is best-effort; SFX and music still play.
    }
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