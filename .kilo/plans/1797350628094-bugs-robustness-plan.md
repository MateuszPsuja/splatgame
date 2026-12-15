# Splat Game — Bug Fixes & Robustness Plan

## Context

Angular 19 gesture arcade game (SPLAT//LAB): webcam → MediaPipe hand landmarks → grab/throw a Three.js ball at a back-wall target. Client-side only, no backend. Analysis identified four robustness gaps; this plan covers exactly those, nothing more.

Scope excludes: gameplay tuning, gesture-classification accuracy, three.js upgrade, tests/tooling (separate efforts).

Uncommitted work in the tree adds the palm-hold "arm to start" gesture (`armGestureStart`, `gestureReady` in `app.component.ts` / `hand-detector.component.ts`). Build on the working tree as-is; do not revert it.

## Task 1 — Surface camera / MediaPipe failures in the UI

Problem: `AppComponent.onStart()` (`src/app/app.component.ts:45`) awaits `detector.armGestureStart()` with no try/catch. If `getUserMedia` is denied or the MediaPipe model fails to load, the promise rejects unhandled and the popup silently stays on "Enable camera" forever. `CameraService.state$` / `MediapipeService.state$` carry error messages that nothing displays.

Steps:
1. `StartPopupComponent`: add `@Input() error?: string` and render it as a warning line (new CSS class in `start-popup.component.css`, e.g. `.popup-error`, red/amber text) between subtitle and button.
2. `AppComponent`:
   - Add `popupError?: string` field; pass to popup via `[error]`.
   - Wrap `await this.detector?.armGestureStart()` in try/catch; on failure set `popupError` to a user-friendly message ("Camera access was denied or unavailable. Check browser permissions and try again.") and keep `gestureReady = false` so the button retries.
   - Clear `popupError` at the start of every `onStart()` and in `onGameOver()`.
   - Also guard `beginRound()` path — `detector.startRound()` is sync and safe, no change needed there.
3. `HandDetectorComponent`: sidebar `start()` button calls the async `start()` (`hand-detector.component.ts:86`) — add `.catch()` handling (or make the template handler tolerant) so a denied camera there doesn't produce an unhandled rejection either. Minimal: wrap body in try/catch and re-emit a message through a new `@Output() startError = new EventEmitter<string>()`, surfaced via `AppComponent` into the same popup error line when the popup is visible; otherwise `console.error` fallback.
4. Derive the error text from the actual failure: `CameraService.state$` sets `error` on denial; `MediapipeService.initialize()` throws with the model/WASM load message. Prefer those messages when present.

Decision: single error channel (popup line) rather than toasts — matches the existing popup-driven UX.

## Task 2 — Handle canvas/window resize for the 3D scene

Problem: `ThreeJsService.resize()` (`src/app/services/three-js.service.ts:1011`) is never called. Renderer/camera are sized once in `init()` from `canvas.clientWidth/Height`. Window resize distorts the scene. Additionally `init()` runs twice — once from `renderPreview()` in `ngAfterViewInit` (canvas may be 0×0 or unsized) and again in `prepareTracking()` — and `createTarget()` computes ring thickness from `renderer.domElement.clientHeight`, which can be 0 at first init.

Steps:
1. In `ThreeJsService.init()`, after assigning renderer/camera, attach a `ResizeObserver` on the canvas that calls the existing `resize(width, height)` (guard against 0×0: skip update when `clientWidth/Height` is 0, re-check on next observation). Store the observer and disconnect it in `dispose()`.
2. Keep the double-`init()` behavior (preview scene + round scene) — with the observer, the 0×0 first init self-corrects when layout settles. No API change needed.
3. Canvas2D overlays already resize via `ResizeObserver` in `HandVisualizationService.attach()` — verify the second instance created in `prepareTracking()` (`hand-detector.component.ts:126`) also gets cleaned up: it currently is via `stop()` → `handVisualizer?.clear()`. No change; just confirm during testing.

Decision: ResizeObserver inside the service (self-contained) instead of a `@HostListener` in the component — avoids touching the component's loop.

## Task 3 — Bound splat memory and clear splats per round

Problem: every impact adds a splat group (~15 meshes with unique geometries/materials) that is never removed during a session; `updateImpactEffects()` splices tracking entries at `age > 52` (`three-js.service.ts:816`) but leaves meshes in the scene and never disposes. `startRound()` doesn't clear splats from the previous round (only `stop()`/`dispose()` does, via `clearSplats()`).

Steps:
1. Add a cap, e.g. `MAX_SPLATS = 24`. Track splat groups (not just main meshes) in a FIFO list; when a new splat would exceed the cap, remove the oldest group from the scene and dispose all its geometries/materials (reuse the traversal-dispose pattern already in `clearSplats()`).
2. Change `splats: THREE.Mesh[]` to track the parent groups so disposal is straightforward; keep `splatImpacts` for animation bookkeeping.
3. `HandDetectorComponent.startRound()`: call `this.threeJs.clearSplats()` (in addition to existing `resetBall()`) so each round starts with a clean wall. `clearSplats()` is public and already disposes properly.
4. Ensure `dispose()` still clears everything (it calls `clearSplats()` — keep).

Decision: splats persist on the wall during a round (existing intended behavior); the cap protects memory in long sessions.

## Task 4 — Keep the rAF loop out of the Angular zone; throttle per-frame signals

Problem: `HandDetectorComponent.tick()` runs inside the Angular zone (scheduled from `ngAfterViewInit`) and calls `metrics.set(...)` and `detectionSamples.set(...)` every frame (`hand-detector.component.ts:225-226`), forcing change detection ~60×/s. `NgZone` is injected but unused in `ThreeJsService`, `MediapipeService`, `CameraService`.

Steps:
1. In `HandDetectorComponent`, inject `NgZone` and schedule the loop outside it: start with `this.zone.runOutsideAngular(() => this.tick())`. Inside `tick`, keep detection + rendering + Three.js work outside the zone.
2. Throttle signal updates: emit `metrics` at most every ~500 ms (accumulate frame count/time, compute average FPS). Update `detectionSamples` only when the debug panel is visible (`showDebugPanel` is currently always false — gate on it, or drop the per-frame set entirely and keep a throttled copy).
3. Game-event subscriptions (`targetHit$`, `targetMiss$`, etc.) mutate `score`/`misses` used in the template — wrap those handler bodies in `this.zone.run(...)` so score/lives UI updates still trigger change detection.
4. Do not refactor the services' unused `NgZone` injections in this pass (out of scope; note as cleanup candidate).

Risk note: moving the loop outside the zone means template-bound values only update when signals are set inside the zone or via throttled sets — verified against the template's usage (`metrics()`, `detectionSamples()`, `score`, `misses`, `running`, `sidebarCollapsed`). `running`/`sidebarCollapsed` are set from click handlers (already in-zone).

## Validation

1. `npm run build` passes (this is the only currently-working ng target; `ng lint`/`ng test` are broken scaffolding — do not attempt).
2. Manual checklist (`npm run start`, Chrome):
   - Deny camera permission → popup shows the error line, button retries; grant → flow proceeds to palm-hold arm.
   - Block the MediaPipe CDN (devtools offline for `storage.googleapis.com`) → same error surfacing path.
   - Resize the window mid-round → 3D scene rescales without distortion; overlays stay aligned.
   - Play a long round (>30 throws) → splat count capped, no unbounded growth (DevTools memory / scene child count via a temporary console log).
   - Score and "Paint left" UI still update live after the zone change.
   - New round starts with a clean wall.

## Out of scope (explicitly)

- Gesture-classification robustness (orientation-dependent finger detection).
- Throw aiming / physics tuning.
- three.js version upgrade and `as any` cast cleanup.
- Fixing `angular.json` test/lint targets, adding tests.
- Git hygiene (`dist/`, `.DS_Store` in .gitignore).