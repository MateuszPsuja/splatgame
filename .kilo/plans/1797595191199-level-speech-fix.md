# Fix: level announcement speech never heard

## Context

The game already calls `AudioService.speakLevel()` at the exact moment the "Level N" 3D flyby
text is kicked off — round start (`hand-detector.component.ts:247-248`) and every level-up
(`hand-detector.component.ts:265-267`) — but the user reports the speech is never heard.

Root causes (ordered by likelihood):

1. **Same-tick `cancel()` + `speak()` race.** `AudioService.speak()`
   (`src/app/services/audio.service.ts:453`) calls `speechSynthesis.cancel()` and then
   `speak()` synchronously in the same tick. Chrome processes `cancel()` asynchronously and can
   drop a freshly enqueued utterance (Chromium issues 41084789 / 40720649; the community-
   confirmed workaround is to defer `speak()` to a later task). This bites hardest exactly on
   the level paths: on level-up, `speakHit()` is followed by `speakLevel()` in one tick (two
   cancel+speak pairs); on level 1, `cancelSpeech()` (line 238) precedes `speakLevel(1)`
   (line 248) in the same tick.
2. **Speech/text desync.** `startLevelIntro()` (`three-js.service.ts:1021-1055`) builds the
   flyby only after an async font fetch, so on the first level the text appears after the
   speech already fired.
3. **Masking.** The `playLevelUp()` sting and music (`MUSIC_LEVEL = 0.5`) play simultaneously
   with the level speech.

## Tasks

### 1. Harden `AudioService.speak()` — src/app/services/audio.service.ts

- Add `private speakToken = 0`; each `speak()` call increments it and captures its token.
- New `speak()` flow (keep `muted` early-return and try/catch best-effort):
  - `const synth = window.speechSynthesis; synth.cancel();` then `synth.resume()` if `synth.paused`.
  - Build the utterance as today (lang `en-US`, `selectedVoice`, rate, pitch 1.05, volume).
  - Defer enqueue: `setTimeout(() => { if (token !== this.speakToken) return; synth.speak(u); }, 0)`
    so the cancel is fully processed before the new utterance is enqueued. The token check also
    stops a stale "Hit, N points" from speaking after "Level N" supersedes it.
  - Watchdog: `u.onstart` clears the watchdog timer; if `start` has not fired within ~800 ms and
    `!synth.speaking && !synth.pending`, re-enqueue `u` once (the dropped-utterance case). Do not
    retry when the engine reports `speaking` (Chromium's stuck state is un-stuck by the next
    utterance's `cancel()`).
- `cancelSpeech()` (line 193) must also bump `speakToken` so a queued timeout `speak` cannot fire
  after a cancel (round start, round end, mute, stop).
- Add a quiet `console.debug('[speech]', text)` matching the existing
  `console.debug('[perf] ...')` pattern — field diagnostics if it still misbehaves.

### 2. Duck music under the level speech

- Extend `speak(text, rate)` with an optional `duckMusic = false` param; `speakLevel()` passes
  `true`. Hit/win/game-over speech stays unducked to avoid constant music pumping during play.
- On utterance `onstart`: `musicGain.gain.setTargetAtTime(MUSIC_LEVEL * 0.35, now, 0.05)`.
- On `onend` and `onerror`: restore `musicGain` to `MUSIC_LEVEL`, but only when music is active —
  add a `musicActive` boolean set by `startMusic()`/`stopMusic()` so a late restore cannot
  resurrect stopped music.

### 3. Preload the intro font so text and speech coincide

- In `ThreeJsService.init()`, fire-and-forget `void this.loadIntroFont().catch(() => {})`
  (`fontLoad`/`font` are already cached, so the double `init()` calls from `renderPreview()` and
  `prepareTracking()` are no-ops).
- Result: `startLevelIntro()` builds the flyby immediately on every level (including level 1),
  in sync with `speakLevel()` at the same call sites. Speech stays at call time — no new
  gesture-context risk on iOS beyond the existing `primeSpeech()` primer.

### 4. Validate

- `npm run build` passes.
- Manual playtest (`npm start`, Chrome on macOS):
  - Start a round → "Level 1" spoken simultaneously with the flyby text.
  - Clear levels 1→5 → each "Level N" spoken after the hit speech, together with its flyby.
  - Hit, game-over, and win speech still work; mute silences speech; volume slider affects it.
  - Game over → play again → "Level 1" speaks again.
- Fallback: if still silent, the `[speech]` console lines plus `speaking`/`pending` state show
  whether `speak()` is reached and whether the engine is stuck.

## Risks

- Deferred `speak()` adds a few ms of latency — imperceptible.
- iOS Safari: speech is now enqueued outside the click gesture; the existing `primeSpeech()`
  primer (fired inside the gesture) is what unlocks subsequent speech. Verify on iOS if
  available; if iOS blocks the deferred enqueue, fall back to immediate `speak()` and rely on
  cancel-when-active plus the watchdog.
- The watchdog retry only fires when `!speaking && !pending`, so it can never cut off speech
  that is genuinely playing.

## Out of scope

- Changing the announcement wording ("Level N"), voice selection, or shipping TTS audio assets.