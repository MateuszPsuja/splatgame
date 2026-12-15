# Procedural Music, Voice-Over & Richer SFX (Web Audio + Web Speech)

## Context

Hand-tracked paint-throwing game (Angular 19 standalone + Three.js + MediaPipe). Player grabs a
ball, throws it at a ring target; a hit awards `multiplier = min(streak, 5)` points (1st hit = 1,
2nd = 2, … capped at 5). 5 misses ends the round.

Current audio (`src/app/services/audio.service.ts`, ~170 lines) is already 100% synthesized with the
Web Audio API — oscillators + gain envelopes for `grab`/`throw`/`hit`/`bullseye`/`miss`/`gameOver`,
routed `masterGain → destination`, with mute + volume persisted to `localStorage`. There is **no**
background music and **no** speech yet. Audio is created/resumed from a user gesture
(`prepareTracking()` ← `armGestureStart()` ← `AppComponent.onStart()` click).

Hard constraint from the user: **all music/sound is generated with browser APIs** (Web Audio API +
Web Speech API). No audio files, no new npm packages.

## Decisions (confirmed with user)

1. **Music mood: neon synthwave** — driving arp + bass + soft drums, upbeat arcade feel matching the
   `SPLAT//LAB` cyberpunk look.
2. **Music reactivity: subtle intensity** — brighter filter / extra layer at high streaks, duck on
   miss, darker mood + fade on game over.
3. **Controls: all under the existing master mute/volume** — do **not** add new UI controls. Music and
   the voice-over both obey the current `Sound` mute button and `Volume` slider. (Internal gain buses
   are fine; only user-facing controls are unchanged.)
4. **Speech phrasing: combined lines** — Hit → `"Hit, 2 points"`, Bullseye → `"Bullseye, 3 points"`,
   Game over → `"Game over"`. One short utterance each; `cancel()` before each so rapid hits don't pile up.

## Architecture

- Keep `AudioService` as the single audio facade (both `AppComponent` and `HandDetectorComponent`
  already inject it). It owns the `AudioContext`, master/sfx/music gain buses, mute/volume, SFX
  synthesis, and speech.
- Extract the sequencer into a new plain-TS class **`src/app/services/music-engine.ts`**
  (`SynthwaveMusicEngine`, not `@Injectable`) constructed by `AudioService` with
  `(ctx, musicGainNode)`. Keeps `audio.service.ts` readable; the engine is self-contained.
- Graph: `sources → sfxGain / musicGain → masterGain → DynamicsCompressor → destination`.
  The compressor glues the mix and prevents clipping when music + several SFX overlap. Mute still
  works (`masterGain.gain = 0` before the compressor).

## Design details

### Shared synthesis helpers (in `AudioService`)
- Cache one ~1–2 s mono **noise `AudioBuffer`** at `ensureContext()`; reuse for splat/whoosh/hat/snare
  (cheap, avoids recreating buffers).
- `noiseSource(): AudioBufferSourceNode` from the cached buffer.
- `noiseBurst(opts)`: noise → `BiquadFilterNode` (type/freq sweep/Q) → gain envelope at absolute times.
- Keep `tone()` for tonal elements; optionally add a `DynamicsCompressorNode` on the master path.
- All envelopes use absolute `ctx.currentTime`-based `setValueAtTime`/`linearRamp`/`exponentialRamp`
  (never `0` target for exponential — keep the existing `0.0001` floor).

### Improved SFX recipes (replace internals of existing `play*` methods; keep public API)
- **grab**: soft "pop" — sine ~400→180 Hz over ~0.06 s + tiny highpassed noise transient (~0.02 s).
- **throw**: whoosh — noise → bandpass sweeping ~400→2000→600 Hz over ~0.18 s, gain up/down + soft low sine "push".
- **hit(streak)**: wet **splat** — sub thump (sine ~160→60 Hz, ~0.12 s) + splat body (noise → lowpass
  ~1800→300 Hz, ~0.1 s) + a bandpass "squish" ~800 Hz; layer the existing streak-pitched tonal ping
  underneath at lower gain so combo escalation is still audible.
- **bullseye**: keep the ascending arpeggio (660/880/1320/1760) but add a high shimmer sine (~2637 Hz,
  decaying) + a highpassed noise "sparkle".
- **miss**: downward "aww" — sawtooth ~220→110 Hz (~0.25 s) + dull lowpassed noise thud (~200 Hz).
- **gameOver**: descending minor sting + filtered noise sweep down + low drone (enrich the existing 3 notes).

### Music engine (`SynthwaveMusicEngine`)
- **Lookahead scheduler** (canonical two-clocks pattern): `setTimeout` tick ~25 ms, schedule notes
  ~100 ms ahead against `ctx.currentTime`, 16th-note grid. Never time notes with rAF/`setInterval`.
  Tempo ~112 BPM.
- **Chord loop (4 bars)**: Am – F – C – G (uplifting neon). Midi→freq helper.
- **Layers** (each scheduled with absolute-time envelopes):
  - *Bass*: root notes, saw → lowpass (~400–800 Hz), 8th pattern (optional sidechain pump on kick).
  - *Arp*: 16th arpeggio over chord tones, square/saw → lowpass whose **cutoff scales with intensity**.
  - *Pad*: 2 detuned saws, sustained chord, low gain, lowpass.
  - *Drums*: kick (sine 120→50 pitch drop + click), hat (highpass noise, offbeat 8ths), snare (noise +
    ~180 Hz tone) on beats 2 & 4.
- **Intensity (0..1 from streak)**: raises arp cutoff, adds an octave/extra arp layer, opens drum
  density; low intensity = softer filter, pad forward, no snare.
- **Mood**: `play` (normal) vs `gameover` (lower cutoff, drop arp, darker).
- **Backgrounded-tab guard**: if `ctx.state !== 'running'` hold position; if > ~0.25 s behind, jump the
  cursor to the **next bar** (round to bar) instead of firing every missed note (avoids machine-gun burst).
- API: `start()`, `stop(fadeSec)`, `setIntensity(x)`, `setMood(mood)`, `resyncToBar()`, `dispose()`.
  Scheduler cursor is `firstNoteTime + i * step` (fixed grid) so a late tick can't drift later notes.

### Speech (in `AudioService`, Web Speech API)
- Guard `'speechSynthesis' in window`; if unsupported, all speech methods no-op (SFX still play).
- **Voice loading**: call `getVoices()` once **and** subscribe `voiceschanged` (Chromium returns `[]`
  on first call). Pick an English voice — normalize `_`→`-`, match `lang.startsWith('en')`, prefer
  `localService`. Fallback: set `utterance.lang = 'en-US'` and let the browser choose.
- **`primeSpeech()`** — called **synchronously** inside the Enable-camera/Start click (see wiring).
  Loads voices and fires a one-time silent primer (`speak(new SpeechSynthesisUtterance(' '))` at
  `volume 0`) so iOS Safari's "first speak must be inside a tap" rule is satisfied. Chrome's sticky
  user activation is then satisfied for all later gameplay speech (hits fire from hand-tracking, not a click).
- **`speakHit(points, bullseye)`**: skip + `cancel()` if muted/unsupported; text
  `` `${bullseye ? 'Bullseye' : 'Hit'}, ${points} ${points === 1 ? 'point' : 'points'}` ``;
  `cancel()` then `speak()` with chosen voice, `lang 'en-US'`, `rate ~1.05`, `pitch ~1.05`,
  `volume = masterVolume`. Keep a reference to the utterance (avoid GC before `end`).
- **`speakGameOver()`**: text `"Game over"`, same settings (rate ~1.0).
- **`cancelSpeech()`**: `speechSynthesis.cancel()`.
- Mute coupling: `toggleMuted()` calls `cancelSpeech()` when muting; speak methods check `this.muted`.

### Music level / mood wiring (internal buses, no new UI)
- `musicGain` sub-bus (≈0.5 of master) and `sfxGain` (≈1.0) both feed `masterGain`.
- `startMusic()` idempotent: (re)start scheduler + fade `musicGain` in + mood `play`.
- `setMusicIntensity(streak)` maps streak→0..1 (`min(streak/5, 1)`).
- Game over: `setMusicMood('gameover')` (darker) + duck `musicGain` to ~0.3× (audible under the popup).
- `stopMusic()`: fade out + stop scheduler (teardown only).

## Integration / wiring changes

- **`app.component.ts` `onStart()`**: first statement (synchronous, before any `await`/validation) →
  `this.audio.primeSpeech();`. This is the user-gesture path for both the button and the gesture-start flow.
- **`app.component.ts` `onGameOver()`**: add `this.audio.speakGameOver();` beside `this.audio.playGameOver();`.
- **`hand-detector.component.ts`**:
  - `targetHit$` handler: after computing `multiplier`/`score`, add
    `this.audio.speakHit(this.multiplier, evt.bullseye);` and `this.audio.setMusicIntensity(this.streak);`
    (keep existing `playHit`/`playBullseye`).
  - `targetMiss$` handler: add `this.audio.setMusicIntensity(0);` (keep `playMiss`).
  - game-over branch (`misses === 0`): add `this.audio.setMusicMood('gameover');` beside
    `threeJs.setGameOverMood(true)`.
  - `startRound()`: add `this.audio.startMusic(); this.audio.setMusicMood('play'); this.audio.cancelSpeech();`.
  - `stop()` / `ngOnDestroy`: add `this.audio.stopMusic(); this.audio.cancelSpeech();`.
- **`audio.service.ts`**: add buses + compressor + noise buffer; create/own `SynthwaveMusicEngine` in
  `ensureContext()`; add `startMusic/stopMusic/setMusicIntensity/setMusicMood` and
  `primeSpeech/speakHit/speakGameOver/cancelSpeech`; rewrite SFX internals per recipes above.
  Keep the public `play*` signatures and `initialize()/toggleMuted()/setVolume()` intact.

## Task list (ordered)

1. **Audio graph + helpers**: buses (`sfxGain`/`musicGain`/compressor), cached noise buffer,
   `noiseSource()`/`noiseBurst()` helpers; keep `tone()`.
2. **SFX rewrite**: rework `grab/throw/hit/bullseye/miss/gameOver` internals with the recipes above.
3. **`music-engine.ts`**: `SynthwaveMusicEngine` (lookahead scheduler, synthwave pattern, intensity,
   mood, background-tab guard, `resyncToBar`, `dispose`).
4. **Music control in `AudioService`**: instantiate engine, `startMusic/stopMusic/setMusicIntensity/
   setMusicMood`, level/duck logic; `visibilitychange` → suspend/resume + `resyncToBar()`.
5. **Speech in `AudioService`**: voice loading (`getVoices` + `voiceschanged`), `primeSpeech`,
   `speakHit`, `speakGameOver`, `cancelSpeech`, mute/volume coupling.
6. **Wiring**: apply the `app.component.ts` and `hand-detector.component.ts` changes listed above.
7. **Validation** (below).

## Risks & mitigations

- **Speech autoplay gating**: hits fire from hand-tracking (no click). Prime speech synchronously in the
  Enable-camera/Start click; handle the `not-allowed`/`error` event by silently skipping. Verify on iOS.
- **Empty voice list on first `getVoices()`**: always also listen to `voiceschanged`; re-resolve the
  chosen voice after the list rebuilds.
- **Rapid-hit speech backlog**: `cancel()` before every `speak()`; combined single-utterance lines.
- **Backgrounded-tab music burst**: hold when context not running; jump to next bar when > ~0.25 s behind.
- **Clipping when music + SFX overlap**: master `DynamicsCompressorNode`; keep `musicGain` below `sfxGain`.
- **Perf with MediaPipe sharing the loop**: music scheduler is a light 25 ms `setTimeout` independent of
  the rAF tick; noise buffers cached; no per-frame allocation in the scheduler.
- **Angular zone**: music/speech run outside the zone already; no change detection needed. Speech is
  triggered from existing `zone.run` handlers in `hand-detector`.
- **TS strict mode**: type the engine + speech carefully (`AudioContext`, `SpeechSynthesisVoice | undefined`);
  avoid `any` except where matching the existing `(renderer as any)` style is unavoidable.

## Validation

- `npm run build` passes (no TS errors); `npm run lint` clean.
- Manual play session (`npm run start`, allow camera):
  - Background synthwave loop starts on round start, loops seamlessly, no drift; ducks/darkens on game
    over and restores on a new round.
  - Music brightens/opens up as the streak climbs; resets on a miss.
  - SFX read as distinct: grab pop, throw whoosh, wet splat on hit, brighter bullseye, downward miss,
    descending game-over sting.
  - Voice says "Hit, N points" / "Bullseye, N points" on hits (N = points awarded, correct singular/
    plural) and "Game over" at the end; rapid hits don't stack into a backlog.
  - Mute silences SFX, music, **and** speech; volume slider scales all three.
  - Background the tab during music, return → no note burst, groove resumes in time.
  - Repeated start/stop cycles: no lingering scheduler timers, no speech, no console errors.

## Out of scope

- New user-facing audio controls (music/speech toggles or separate volumes) — everything stays under the
  existing master mute/volume per the user's choice.
- External audio files / npm audio libraries (forbidden by the "browser APIs only" constraint).
- Music-track selection menu, difficulty-based tempo changes, or mobile/touch audio controls.
-Appending the final score to the "Game over" line (kept as plain "Game over" per the request; trivial to add later).