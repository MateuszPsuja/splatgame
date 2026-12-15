export type MusicMood = 'play' | 'gameover';

interface Chord {
  root: number;
  tones: number[];
}

const BPM = 112;
const STEPS_PER_BAR = 16;
const TICK_MS = 25;
const SCHEDULE_AHEAD_SEC = 0.12;
const BEHIND_THRESHOLD_SEC = 0.25;

// Am - F - C - G over two octaves of arcade neon.
const CHORDS: Chord[] = [
  { root: 45, tones: [57, 60, 64, 69] },
  { root: 41, tones: [53, 57, 60, 65] },
  { root: 48, tones: [55, 60, 64, 67] },
  { root: 43, tones: [55, 59, 62, 67] },
];

function midiToFreq(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/**
 * Self-contained synthwave sequencer. Uses the canonical two-clocks lookahead
 * pattern: a setTimeout tick schedules notes ~120 ms ahead against
 * AudioContext.currentTime on a fixed 16th-note grid.
 */
export class SynthwaveMusicEngine {
  private schedulerTimer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private firstNoteTime = 0;
  private nextNoteTime = 0;
  private noteIndex = 0;
  private intensity = 0;
  private mood: MusicMood = 'play';

  constructor(
    private readonly ctx: AudioContext,
    private readonly output: GainNode,
    private readonly noiseBuffer: AudioBuffer,
  ) {}

  private get stepDuration(): number {
    return 60 / BPM / 4;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.firstNoteTime = this.ctx.currentTime + 0.08;
    this.noteIndex = 0;
    this.nextNoteTime = this.firstNoteTime;
    this.schedule();
  }

  stop(): void {
    this.running = false;
    if (this.schedulerTimer !== null) {
      clearTimeout(this.schedulerTimer);
      this.schedulerTimer = null;
    }
  }

  setIntensity(value: number): void {
    this.intensity = Math.max(0, Math.min(1, value));
  }

  setMood(mood: MusicMood): void {
    this.mood = mood;
  }

  /** Jump the cursor to the next bar boundary (used after a backgrounded tab). */
  resyncToBar(): void {
    if (!this.running) return;
    const now = this.ctx.currentTime;
    const stepsBehind = Math.ceil((now - this.firstNoteTime) / this.stepDuration);
    const barIndex = Math.max(0, Math.ceil(stepsBehind / STEPS_PER_BAR)) * STEPS_PER_BAR;
    this.noteIndex = barIndex;
    this.nextNoteTime = this.firstNoteTime + barIndex * this.stepDuration;
    if (this.nextNoteTime < now) this.nextNoteTime = now + 0.02;
  }

  dispose(): void {
    this.stop();
    this.output.disconnect();
  }

  private schedule = (): void => {
    if (!this.running) return;
    if (this.ctx.state !== 'running') {
      this.schedulerTimer = setTimeout(this.schedule, TICK_MS);
      return;
    }
    const now = this.ctx.currentTime;
    if (this.nextNoteTime < now - BEHIND_THRESHOLD_SEC) this.resyncToBar();
    while (this.nextNoteTime < now + SCHEDULE_AHEAD_SEC) {
      this.scheduleStep(this.noteIndex, this.nextNoteTime);
      this.noteIndex += 1;
      this.nextNoteTime += this.stepDuration;
    }
    this.schedulerTimer = setTimeout(this.schedule, TICK_MS);
  };

  private scheduleStep(index: number, time: number): void {
    const bar = Math.floor(index / STEPS_PER_BAR) % CHORDS.length;
    const stepInBar = index % STEPS_PER_BAR;
    const chord = CHORDS[bar];
    const intensity = this.intensity;
    const dark = this.mood === 'gameover';
    const step = this.stepDuration;

    if (stepInBar === 0 || stepInBar === 8) this.kick(time);
    if ((stepInBar === 4 || stepInBar === 12) && !dark && intensity > 0.2) this.snare(time);
    if (stepInBar % 4 === 2) this.hat(time, 0.05 + intensity * 0.02);
    if (!dark && intensity > 0.65 && stepInBar % 2 === 1) this.hat(time, 0.018);

    if (stepInBar % 2 === 0) {
      this.bass(time, midiToFreq(chord.root), step * 1.7, 420 + intensity * 420, dark);
    }

    if (!dark) {
      const tone = chord.tones[stepInBar % chord.tones.length];
      const cutoff = 650 + intensity * 5200;
      this.arp(time, midiToFreq(tone), cutoff, 0.07);
      if (intensity > 0.5) this.arp(time, midiToFreq(tone + 12), cutoff * 1.15, 0.035);
    }

    if (stepInBar === 0) {
      this.pad(time, chord.tones, dark ? 480 : 950, step * STEPS_PER_BAR);
    }
  }

  private kick(time: number): void {
    const osc = this.ctx.createOscillator();
    const env = this.ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(150, time);
    osc.frequency.exponentialRampToValueAtTime(48, time + 0.09);
    env.gain.setValueAtTime(0.0001, time);
    env.gain.exponentialRampToValueAtTime(0.5, time + 0.004);
    env.gain.exponentialRampToValueAtTime(0.0001, time + 0.16);
    osc.connect(env);
    env.connect(this.output);
    osc.start(time);
    osc.stop(time + 0.2);
  }

  private hat(time: number, gain: number): void {
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    src.loop = true;
    const filter = this.ctx.createBiquadFilter();
    filter.type = 'highpass';
    filter.frequency.setValueAtTime(7500, time);
    const env = this.ctx.createGain();
    env.gain.setValueAtTime(0.0001, time);
    env.gain.exponentialRampToValueAtTime(gain, time + 0.002);
    env.gain.exponentialRampToValueAtTime(0.0001, time + 0.04);
    src.connect(filter);
    filter.connect(env);
    env.connect(this.output);
    src.start(time);
    src.stop(time + 0.06);
  }

  private snare(time: number): void {
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    src.loop = true;
    const filter = this.ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(1900, time);
    filter.Q.setValueAtTime(0.8, time);
    const noiseEnv = this.ctx.createGain();
    noiseEnv.gain.setValueAtTime(0.0001, time);
    noiseEnv.gain.exponentialRampToValueAtTime(0.16, time + 0.003);
    noiseEnv.gain.exponentialRampToValueAtTime(0.0001, time + 0.14);
    src.connect(filter);
    filter.connect(noiseEnv);
    noiseEnv.connect(this.output);
    src.start(time);
    src.stop(time + 0.16);

    const osc = this.ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(190, time);
    const toneEnv = this.ctx.createGain();
    toneEnv.gain.setValueAtTime(0.0001, time);
    toneEnv.gain.exponentialRampToValueAtTime(0.12, time + 0.003);
    toneEnv.gain.exponentialRampToValueAtTime(0.0001, time + 0.09);
    osc.connect(toneEnv);
    toneEnv.connect(this.output);
    osc.start(time);
    osc.stop(time + 0.11);
  }

  private bass(time: number, freq: number, duration: number, cutoff: number, dark: boolean): void {
    const osc = this.ctx.createOscillator();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(freq, time);
    const filter = this.ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(dark ? 300 : cutoff, time);
    filter.Q.setValueAtTime(4, time);
    const env = this.ctx.createGain();
    env.gain.setValueAtTime(0.0001, time);
    env.gain.exponentialRampToValueAtTime(0.22, time + 0.008);
    env.gain.exponentialRampToValueAtTime(0.0001, time + duration);
    osc.connect(filter);
    filter.connect(env);
    env.connect(this.output);
    osc.start(time);
    osc.stop(time + duration + 0.03);
  }

  private arp(time: number, freq: number, cutoff: number, gain: number): void {
    const osc = this.ctx.createOscillator();
    osc.type = 'square';
    osc.frequency.setValueAtTime(freq, time);
    const filter = this.ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(Math.min(cutoff, 12000), time);
    filter.Q.setValueAtTime(2, time);
    const env = this.ctx.createGain();
    const duration = this.stepDuration * 0.9;
    env.gain.setValueAtTime(0.0001, time);
    env.gain.exponentialRampToValueAtTime(gain, time + 0.006);
    env.gain.exponentialRampToValueAtTime(0.0001, time + duration);
    osc.connect(filter);
    filter.connect(env);
    env.connect(this.output);
    osc.start(time);
    osc.stop(time + duration + 0.02);
  }

  private pad(time: number, tones: number[], cutoff: number, duration: number): void {
    const filter = this.ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(cutoff, time);
    const env = this.ctx.createGain();
    env.gain.setValueAtTime(0.0001, time);
    env.gain.exponentialRampToValueAtTime(0.04, time + duration * 0.25);
    env.gain.exponentialRampToValueAtTime(0.0001, time + duration);
    filter.connect(env);
    env.connect(this.output);
    for (const tone of tones) {
      const freq = midiToFreq(tone);
      for (const detune of [-6, 6]) {
        const osc = this.ctx.createOscillator();
        osc.type = 'sawtooth';
        osc.frequency.setValueAtTime(freq, time);
        osc.detune.setValueAtTime(detune, time);
        osc.connect(filter);
        osc.start(time);
        osc.stop(time + duration + 0.05);
      }
    }
  }
}