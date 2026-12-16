# Restart Game with Hand Gesture on Game Over

## Goal
When the "Game Over" popup appears, the player can start a new round by holding an open palm in the central target (same gesture as the initial start), with the existing "Play Game" button kept as a fallback.

## Current behavior (verified in code)
- After game over, camera + hand tracking keep running: `endRound()` (`hand-detector.component.ts:205`) only sets `roundActive = false`; the rAF `tick()` loop and MediaPipe detection continue, and `updateStartGesture()` is called every frame regardless of round state (`hand-detector.component.ts:330`).
- Gesture machinery already exists: `armGestureStart()` (`:176`) sets `previewingStartGesture`, `updateStartGesture()` (`:402`) detects OPEN palm in zone (x 0.36–0.64, y 0.38–0.72), holds 850ms, emits `playGesture` → `AppComponent.onHandPlay()` → `beginRound()` (gated on `gestureReady`).
- Game Over popup (`app.component.ts:135 onGameOver`) sets `gestureReady = false`, so the gesture path is inert; "Play Game" restarts immediately via `onStart()` because `detector.running` is true (`app.component.ts:86-88`).
- Popup ring markup is hidden on game over: `*ngIf="gestureReady && !showScore"` (`start-popup.component.html:22`).

## Decisions (confirmed with user)
- Gesture: reuse the existing hold-open-palm gesture (no classifier changes).
- Activation: auto-arm when the Game Over popup appears, with a ~1.5s grace period so a hand still raised from the last miss doesn't accidentally restart; "Play Game" button remains as fallback.

## Implementation steps

### 1. `src/app/components/hand-detector/hand-detector.component.ts`
- Add `private startGestureArmedAt = 0;` and `private readonly START_GESTURE_GRACE_MS = 1500;`.
- In `armGestureStart()`: set `this.startGestureArmedAt = performance.now();` (applies uniformly to initial start and restart; harmless 1.5s delay before counting).
- In `updateStartGesture()`: at the top (after the `previewingStartGesture` guard), if `now - this.startGestureArmedAt < START_GESTURE_GRACE_MS`, force progress to 0 (emit once via the existing `lastStartGestureProgress` dedupe) and return — do not record `startGestureBeganAt`.
- In `startRound()`, `endRound()`, and `stop()`: reset `startGestureArmedAt = 0` alongside the existing `startGestureBeganAt = null` resets.
- Add public `disarmGestureStart(): void` that clears `previewingStartGesture`, `startGestureBeganAt`, `startGestureArmedAt`, and emits `playGestureProgress(0)` (mirrors the reset blocks in `endRound`).

### 2. `src/app/app.component.ts`
- In `onGameOver()`: replace `this.gestureReady = false;` with auto-arm:
  - Set `popupSubtitle = 'Hold an open palm over the target to play again.'` (currently `undefined`).
  - Set `this.gestureReady = true; this.gestureProgress = 0;` then fire-and-forget `this.detector?.armGestureStart()` with `.catch()` that sets `gestureReady = false` and `gestureProgress = 0` (button fallback still works).
- In `onNewPlayer()`: call `this.detector?.disarmGestureStart()` so a lingering preview doesn't emit progress while the name form is shown (state flags already reset there).
- No change needed in `onHandPlay()` / `beginRound()` — the existing path (`gestureReady` → `beginRound()` → `detector.startRound()`) already resets score, misses, streak, music mood, game-over mood, splats, and ball.

### 3. `src/app/components/start-popup/start-popup.component.html`
- Change gesture ring condition from `*ngIf="gestureReady && !showScore"` to `*ngIf="gestureReady"` so the ring + "HOLD OPEN PALM HERE" + progress % also render on the Game Over popup (between final score and leaderboard — natural DOM order, no CSS changes needed).

## Edge cases / failure modes
- Hand already in zone when popup appears: grace period forces progress 0 for 1.5s; counting begins after. Ring visibly fills, so restart is never silent.
- User clicks "Play Game" while gesture is arming: `beginRound()` → `startRound()` disarms preview; no double start.
- Gesture completes → `updateStartGesture` sets `previewingStartGesture = false` before emitting, and `startRound()` resets everything; safe.
- Camera not running at game over (shouldn't happen, but defensive): `armGestureStart()` would call `prepareTracking()`; if it throws, catch keeps `gestureReady = false` and the button path (`onStart()`) re-arms with its own error handling.
- "New Player" flow: disarm + existing name-form flow unchanged.
- Audio: `startRound()` already calls `audio.cancelSpeech()` / `setMusicMood('play')`, cutting off game-over speech/music on restart.

## Out of scope
- New gesture types (classifier unchanged).
- Changes to scoring, leaderboard, fireworks.
- Test infrastructure (none exists in repo; README lists tests as TODO).

## Validation
1. `npm run build` (and `npm run lint` if configured) — must pass.
2. Manual playtest with camera:
   - Initial start flow still works (name → Enable camera → hold palm → round starts).
   - Lose the round → Game Over popup shows ring + progress; holding palm in the zone fills it and restarts the round with score 0 / 5 misses.
   - Hand raised at the moment of game over does not trigger an instant restart (grace period).
   - "Play Game" button still restarts immediately; "New Player" returns to name form without stray gesture progress.