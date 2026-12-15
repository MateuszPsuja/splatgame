# Fix: "Enable camera" button shown after game over instead of one-click "Play Game"

## Problem

After a round ends (5 misses), the popup reappears with the button labeled **"Enable camera"** (`app.component.ts:99`), even though the user already enabled the camera this session and expects to play again. The user reported it "appears even when the game was started and camera enabled... instead of play game".

Root causes:

1. `HandDetectorComponent`'s `targetMiss$` handler calls `this.stop()` (`hand-detector.component.ts:91`), which stops the camera stream, disposes the Three.js scene, and kills the tick loop — so the live camera preview disappears/freeze-frames behind the popup.
2. `AppComponent.onGameOver()` hardcodes `popupButtonText = 'Enable camera'` and `gestureReady = false`, forcing a two-step replay (enable camera → "Start now"/palm hold) on every game over.

## Decision (confirmed with user)

**Keep camera on at game over, one-click replay.** Game over keeps the camera stream and tracking loop running (preview stays live). The popup button says **"Play Game"** and one click restarts the round directly. If tracking was stopped in the meantime (sidebar Stop button), the click falls back to arming the camera first.

## Changes

### 1. `src/app/components/hand-detector/hand-detector.component.ts`

- Add a public `roundActive = false` flag separating "camera/tracking running" (`running`) from "playable round in progress" (`roundActive`).
- `startRound()`: set `this.roundActive = true` (existing behavior otherwise unchanged).
- Add `endRound()`:
  - `this.roundActive = false`
  - `this.previewingStartGesture = false; this.startGestureBeganAt = null;`
  - `this.playGestureProgress.emit(0)`
  - `this.threeJs.resetBall()` (clean scene behind popup)
  - Do **not** stop the camera, do not dispose Three.js, do not stop the tick loop.
- In the `targetMiss$` subscription: replace `this.stop(); this.gameOver.emit(this.score);` with `this.endRound(); this.gameOver.emit(this.score);`. Guard against double-fire: only act when `this.roundActive` is true (post-game-over misses must be ignored).
- In `tick()`: gate ball interaction on the round — change `if (primaryHand && !this.previewingStartGesture)` to also require `this.roundActive`, so grabbing/throwing/miss detection are inactive while the game-over popup is shown. Keep `visualizer.renderSkeleton` and `handVisualizer.render` running so the camera preview stays live.
- Keep `stop()` (sidebar Stop button, `ngOnDestroy`) exactly as-is: full teardown including camera.

### 2. `src/app/app.component.ts`

- `onGameOver()`:
  - `popupButtonText = 'Play Game'` (instead of `'Enable camera'`).
  - Keep `popupTitle = 'Game Over'`, score display, `gestureReady = false`, `gestureProgress = 0`, `showPopup = true`.
- `onStart()`: add a direct-replay branch before the arming branch:
  - If `this.gestureReady` → `beginRound()` (existing).
  - Else if `this.detector?.running` (tracking still live, e.g. right after game over) → `beginRound()` directly — one click replay.
  - Else → existing `armGestureStart()` flow (sets `gestureReady = true`, title "Aim to Start", button "Start now"), which also covers the case where the user clicked the sidebar Stop after game over.
- Initial state unchanged: first popup still says "Enable camera".

### 3. No template changes

`start-popup.component.html` already renders `buttonText` dynamically; no HTML/CSS edits needed.

## Edge cases

- **Sidebar Stop pressed after game over**: `detector.running === false`, camera off → "Play Game" click takes the `armGestureStart` path and the popup switches to "Start now" + gesture target. Correct fallback.
- **Sidebar Start pressed while popup visible**: `start()` calls `prepareTracking` + `startRound`; `roundActive` becomes true while popup is shown. Pre-existing behavior; `beginRound` on next click is harmless (`startRound` resets score/misses).
- **Camera revoked mid-session / device unplugged**: tick falls back to raw video (existing behavior); replay click goes through `armGestureStart` error handling if tracking died. Out of scope for deeper handling.
- **Double game-over emit**: prevented by the `roundActive` guard in the miss handler.
- **CPU while popup shown**: tick keeps running with camera on — accepted tradeoff of the chosen design.

## Validation

1. `npm run build` (and `npm run lint` if configured) must pass.
2. Manual run with `npm start`:
   - First load → popup "Enable camera" → click → camera preview live, button "Start now".
   - Palm hold (or click) → round starts, popup hidden.
   - Miss 5 throws → "Game Over" popup with score and **"Play Game"** button; camera preview still live behind it.
   - Click "Play Game" → round restarts immediately (score 0, 5 paint drops), no second arming step.
   - Press sidebar Stop after game over → click "Play Game" → falls back to "Aim to Start"/"Start now" flow.