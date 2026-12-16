# Silence MediaPipe console noise + cut rAF frame cost

## Context (investigation findings)

The reported console output contains **no errors**:

1. `[webpack-dev-server] ...` lines — normal Angular 19 dev-server output.
2. `vision_wasm_internal.js I... gl_context.cc / W... OpenGL error checking /
   Graph successfully started running.` — MediaPipe WASM **info/warn logs**
   emitted from inside the `.wasm` binary via emscripten. The last one is a
   success message. `@mediapipe/tasks-vision` 0.10.21 has **no log-level API**
   (verified in `vision.d.ts`), so they cannot be configured away.
3. `[Violation] 'requestAnimationFrame' handler took 50-87ms` — Chrome perf
   warning: the game loop `tick()` (`hand-detector.component.ts:333`) blocked
   the main thread 50-90ms on those frames. They appear only with DevTools open
   and cannot be suppressed from page code; they disappear only when frames get
   faster. In the reported log they cluster right after graph start → startup
   warm-up jank (first `detectForVideo` compiles the graph's GPU shaders; the
   Three.js scene is also rebuilt+recompiled at that moment, see below).

Additional findings:

- **Version mismatch**: `package.json` declares `^0.10.8`; installed bundle is
  **0.10.21**, but WASM is loaded from a CDN pinned to **0.10.8**
  (`mediapipe.service.ts:32`). JS/WASM ABI mismatch is a latent risk.
- **Double Three.js init on first arm**: `renderPreview()` (`hand-detector.component.ts:324`)
  calls `threeJs.init()` at `ngAfterViewInit`, then `prepareTracking()`
  (`:276`) calls `threeJs.init()` again — `init()` disposes and rebuilds the
  whole scene (`three-js.service.ts:185-186`), so all shaders (incl. the heavy
  `MeshPhysicalMaterial` clearcoat ball) recompile exactly when the tick loop
  starts. `renderer.compile()` is never called.
- **Dead guard**: `frameInFlight` (`mediapipe.service.ts:19,66,79,89`) can never
  trigger — `detectForVideo` is synchronous.
- Prior perf work is intact and must be kept: 640px detect cap
  (`camera.service.ts:21`), DPR cap 1.5 (`three-js.service.ts:195`), bloom off
  outside rounds, GPU delegate (`mediapipe.service.ts:50-63`).

## Decisions

- User chose **Both**: eliminate the `[Violation]` lines (frame cost) AND
  silence the WASM logs + fix the version mismatch.
- Log suppression = narrow console filter for glog-formatted **I/W** lines only
  (E/F pass through, so real errors stay visible). No official API exists.
- WASM stays on CDN (19MB local vendoring rejected); pin CDN + package to the
  exact same version (0.10.21) so they can never drift.
- Startup jank is fixed by warm-up (dummy detections + `renderer.compile`) and
  by skipping the redundant second `init()`. Steady-state cuts are applied only
  if measurement shows they are needed (decision rule in task 6).

## Tasks

1. **Pin MediaPipe versions**
   - `package.json`: `"@mediapipe/tasks-vision": "0.10.21"` (exact, drop caret).
   - `mediapipe.service.ts:32`: CDN URL `.../tasks-vision@0.10.8/wasm` →
     `.../tasks-vision@0.10.21/wasm`. Add a short comment: keep in sync with
     the package version.

2. **Filter MediaPipe WASM info/warn logs** (in `mediapipe.service.ts`)
   - Add a private idempotent `installWasmLogFilter()` called at the top of
     `initialize()` (`:24`).
   - Wrap `console.log/info/warn/error`: drop a message only when its first
     string arg matches glog I/W format, e.g.
     `/^[IW]\d{4}\s\d{2}:\d{2}:\d{2}\.\d+\s+\d+\s+\S+:\d+\]/`
     (matches `I1216 08:24:52.674000 1866800 gl_context.cc:361] ...`).
   - Everything else passes through untouched; E/F-level and non-glog messages
     are never hidden. Fail-open: if the pattern misses, logs reappear (harmless).

3. **Warm-up so the first live frames are not slow**
   - `mediapipe.service.ts`: after `createFromOptions` (`:35`) and before
     `stateSubject.next({initialized:true})`, run 3 best-effort
     `detectForVideo` calls on an offscreen 256x256 black canvas with strictly
     increasing small timestamps (1, 2, 3). Wrap in try/catch — warm-up failure
     must not break init.
   - Add a `lastDetectTimestamp` field; in `detect()` (`:65`) enforce
     `timestampMs > lastDetectTimestamp` (bump by 1 if needed) so warm-up and
     real frames can never violate MediaPipe's monotonic-timestamp rule.
   - `three-js.service.ts` `init()`: call `renderer.compile(scene, camera)`
     after the scene is fully built (end of `init`, before
     `attachResizeObserver`).
   - `three-js.service.ts`: add an init guard — store the canvas in
     `init()`; if `init(canvas)` is called again while the renderer is still
     live on the same canvas, return early (skip dispose/rebuild). `dispose()`
     must clear the stored canvas so `stop()` → `renderPreview()` still
     rebuilds. This removes the double shader compilation between
     `renderPreview()` and `prepareTracking()`.

4. **Remove dead `frameInFlight` guard** (`mediapipe.service.ts:19,66,79,89`) —
   no-op with synchronous `detectForVideo`; delete the field and its checks.

5. **Instrument frame stages (gated, keep afterwards)**
   - In `tick()` (`hand-detector.component.ts:333`), time four stages per
     frame: mirrored-frame draw, `mediapipe.detect`, the two canvas overlays,
     `threeJs.render`. Accumulate into the existing 500ms metrics window and
     `console.debug` the averages only when `showDebugPanel` is true
     (`:394` area). No UI/model changes.
   - Baseline collection: with DevTools open, note FPS + Latency from the
     sidebar during (a) gesture-preview phase and (b) an active round, plus
     whether `[Violation]` lines still appear after warm-up.

6. **Conditional steady-state cuts** — apply only if baseline shows sustained
   FPS < 30 or `[Violation]` lines persist beyond the first seconds after
   camera arm. In order, each independently revertible:
   a. Merge the vignette + gamma + dither `ShaderPass`es
      (`three-js.service.ts:299-356`) into ONE pass (same ops, same order, one
      texture fetch instead of three). Keep the pre-bloom clamp pass separate.
      Visually verify gradients/dither afterwards (this chain was tuned in the
      smooth-background-glow plan).
   b. `camera.service.ts:21` `DETECT_WIDTH` 640 → 480 (inference area -44%;
      landmarks are normalized so game math is unaffected; verify grab/throw
      feel with 1-2 hands at arm's length).
   c. `three-js.service.ts:195` DPR cap 1.5 → 1.25.
   d. `three-js.service.ts:191` `antialias: false` — EffectComposer renders to
      non-MSAA targets, so the MSAA default framebuffer is never used.
   e. Last resort only: detect every other frame and reuse previous landmarks
      (changes grab responsiveness — needs explicit user sign-off).

## Risks

- Log filter could theoretically hide a genuine glog I/W line from MediaPipe;
  E/F and all non-glog output pass through. Worst case (pattern stops matching
  a future MediaPipe format): noise reappears — fail-open, no data loss.
- Warm-up detections on a black canvas may produce "no hand" internal logs;
  they are I/W-glog and filtered by task 2 regardless. Warm-up is try/catch'd.
- Init guard: verify `stop()`/`resetGame()`/`ngOnDestroy` paths still rebuild
  the scene after `dispose()` (guard keys on live renderer + same canvas).
- Merged post pass: visual regression risk on the tuned glow chain — mitigate
  with side-by-side visual check at rest and during a round.
- CDN pin: jsdelivr serves the npm package contents, and 0.10.21 ships the
  `wasm/` folder (present in local node_modules), so the URL is valid.

## Validation

1. `npm run build` passes (TS clean). (`npm run lint` uses the deprecated
   tslint builder — pre-existing, not a gate.)
2. `npm run start`, open DevTools, enable camera:
   - No `vision_wasm_internal.js` I/W lines in console.
   - No `[Violation]` rAF lines after the first ~1s post-arm.
   - Real errors (if any) still print.
3. Sidebar FPS ≥ ~30 during preview and an active round; Latency < ~33ms.
4. Gameplay unchanged: palm-hold start, grab/throw ball, splat/hit/miss FX,
   game-over restart gesture all still work.
5. Visual check of merged post pass (task 6a): wall gradients smooth, no new
   banding, dither still present.

## Out of scope

- Vendoring the 19MB wasm into `src/assets` (possible future hardening for
  CDN-independence; would need a copy script + git strategy decision).
- Localizing the hand_landmarker model (stays on storage.googleapis.com).
- three.js upgrade, bloom rework, gesture-accuracy changes.
- `handVisualizer` re-created per `prepareTracking()` with its ResizeObserver
  never disconnected (`hand-detector.component.ts:279`) — rare path (once per
  session), note only.