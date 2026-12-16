# Disable "Enable camera" button until camera is working

## Problem

Clicking **Enable camera** calls `AppComponent.onStart()` (src/app/app.component.ts:73), which awaits `detector.armGestureStart()`. That promise resolves only after MediaPipe initialization and camera permission/startup complete (can take seconds). During the await:

- The start button in `start-popup.component.html:45` remains enabled and clickable.
- A second click re-enters `onStart()`. Since `detector.running` is still `false` (it is set only at the end of `prepareTracking()`, hand-detector.component.ts:340), `armGestureStart()` runs again in parallel → duplicate `mediapipe.initialize()` / `camera.start()` calls and racy state.

## Decision

Add a transient "starting" state that disables the start button (and ignores clicks) from the moment `armGestureStart()` begins until it settles (success → "Start now" gesture phase, or failure → error path). No changes to camera/mediapipe services.

## Tasks

1. **start-popup.component.ts** — add `@Input() disabled = false;` (name it `buttonDisabled` or `busy`; keep naming consistent with existing inputs like `gestureReady`).

2. **start-popup.component.html** — bind on the `.btn-start` button:
   - `[disabled]="disabled"`
   - Optionally swap label while disabled is unnecessary since app swaps `popupButtonText`; keep `{{ buttonText }}`.

3. **start-popup.component.css** — add a disabled style near `.btn-start` (line 143), e.g.:
   ```css
   .btn-start:disabled {
     opacity: 0.6;
     cursor: not-allowed;
     transform: none;
     box-shadow: 3px 3px #ff4e78; /* match resting shadow, no hover/active lift */
   }
   ```
   Verify the existing `:hover`/`:active` rules don't visually override the disabled state (add `:disabled` guards to those selectors if needed).

4. **app.component.ts**:
   - Add `popupStarting = false;` field.
   - In `onStart()`: early-return if `this.popupStarting`.
   - Before `await this.detector?.armGestureStart()` (line 93): set `this.popupStarting = true;` and optionally `this.popupButtonText = 'Enabling camera…';`.
   - After success (in the try block, alongside `gestureReady = true`): `this.popupStarting = false;` (and set button text back to `'Start now'` as currently done).
   - In the `catch` block: `this.popupStarting = false;` and restore `this.popupButtonText = 'Enable camera';` so the retry path works after a permission denial.
   - Bind `[buttonDisabled]="popupStarting"` (or chosen input name) on `<app-start-popup>` in the template.

5. Verify no other caller path leaves the flag stuck: `armGestureStart()` is also called in `onGameOver()`/`onGameWon()` (fire-and-forget `.catch`) — those are popup-already-visible gesture phases; no change needed there, but confirm the flag is only managed in `onStart()`.

## Edge cases

- **Permission denied**: error path resets `popupStarting` and button text → user can retry. Covered by step 4 catch block.
- **Rapid double-click before first click's await starts**: guarded by the early-return in `onStart()`.
- **Camera already running** (`gestureReady || detector.running`): branch returns before touching the flag — button never disabled, unchanged behavior.

## Validation

- `npm start` (or existing dev script in package.json):
  1. Click "Enable camera" → button becomes visually disabled and non-clickable while camera spins up; on success it shows "Start now" gesture UI.
  2. Deny camera permission → error message shows, button re-enables as "Enable camera", retry works.
  3. After a round/game-over → "Play Game"/"Play Again" flows unaffected.
- Run project lint/typecheck if defined in package.json.