# Hand-controlled ball throw: real depth tracking + directional release, 25% slower balls

## Context

`splatGame` is an Angular + Three.js target-throwing game controlled by MediaPipe hand tracking
(`@mediapipe/tasks-vision` 0.10.21, `HandLandmarker`, VIDEO mode, mirrored frame, 2 hands).

Current grab/throw flow:
- `hand-detector.component.ts` (tick loop) computes the hand bounding-box center incl. an average of
  min/max landmark `z`, and calls `ThreeJsService.updateBall(x, y, z, isGrabbing, isRight)`.
- `three-js.service.ts` moves the ball with the hand while grabbed (`moveBallTo`, lerp 0.45) and on
  release computes a weighted velocity from the last 5 samples (`calculateAndApplyThrowVelocity`),
  then forces `velocityZ <= MIN_Z_VELOCITY (-0.08)` every frame so the ball always reaches the
  back wall.

Problem (user-reported): grab and release mechanics are not physically distinct, and throw
direction/acceleration is garbage because MediaPipe landmark `z` is **depth relative to the wrist
(#0) with unknown scale** — averaging min/max of it tracks hand *pose*, not hand *position*.

## Research findings

- MediaPipe `HandLandmarkerResult` has two landmark sets:
  - `landmarks[i]`: x,y normalized 0–1 (image plane); **z = depth relative to wrist, not absolute
    distance from camera** (MediaPipe docs, Hand Landmarker task).
  - `worldLandmarks[i]`: 21 points in **real-world meters**, origin at the hand's geometric center
    (so it gives true hand *size* in meters, but not absolute position in camera space).
- Standard monocular hand-distance technique: apparent-size / pinhole estimation.
  Measure real hand size in meters from `worldLandmarks` (wrist #0 ↔ middle-MCP #9 distance),
  compare with its projected pixel size, and solve
  `depthM ≈ focalPx × realSizeM / pixelSize`, where `focalPx = (frameWidthPx / 2) / tan(hFOV / 2)`
  with a typical webcam hFOV ≈ 60°. Smooth with an EMA; clamp to a sane range.
- `worldLandmarks` come free with the same inference (no extra model cost).

## Decisions (confirmed with user)

1. **Throw direction**: free 3D direction from hand movement, **but keep the forward assist** —
   Z velocity is clamped to at least a minimum toward the back wall, so the ball always eventually
   reaches the targets (no soft-locks).
2. **"25% slower"**: throw velocity × 0.75 **and** gravity × 0.75 (arc stays proportional).
3. Grab proximity stays **x/y only** (no depth requirement) so grabbing stays easy; depth is used
   for ball following and throw physics only.

## Design

### 1. Depth estimation — `mediapipe.service.ts` + `hand-detection.types.ts`

- Add `depthM: number | null` to `HandDetectionResult` (`hand-detection.types.ts`).
- In `MediapipeService.toResults`, read `result.worldLandmarks[index]`:
  - `realSizeM` = distance between landmark 0 (wrist) and 9 (middle-finger MCP), in meters.
  - `pixelSize` = same two points from normalized `landmarks` → pixels, using detection frame
    dimensions (canvas `videoWidth/videoHeight` available at the `detect()` call site; pass width/
    height into `toResults`).
  - `focalPx = (frameW / 2) / Math.tan((60° / 2) * π / 180)` (HFOV constant, tunable).
  - `depthM = focalPx * realSizeM / pixelSize`, clamped to `[0.25, 2.0]` m, EMA-smoothed
    (`α ≈ 0.3` per frame, per handedness slot), reset when a hand is (re)acquired.
  - If `worldLandmarks` missing/empty → `depthM = null` (consumer holds last known depth).
- Everything else in the service stays unchanged (handedness flip, gesture classify, log filter).

### 2. Component plumbing — `hand-detector.component.ts`

- In `tick()`: stop computing `minZ/maxZ`; pass `primaryHand.depthM` instead of `centerZ` to
  `threeJs.updateBall(centerX, centerY, depthM, isGrabbing, isRight)`.
- Hand-lost handling: when `primaryHand` is undefined and `threeJs.isBallGrabbed()` is true, start
  a timer; after **500 ms** without a hand, call new `threeJs.dropBall()` (release with zero
  velocity, `isFlying = true` so the ball falls and drifts to the back wall → counts as a miss).
  Reset the timer whenever a hand is present. (Today the ball just freezes mid-air forever.)

### 3. Grab vs release mechanics — `three-js.service.ts`

Keep the two phases distinct:

- **Grab phase** (ball follows hand):
  - `updateBall(x, y, depthM, isGrabbing, isRight)` — same grab-start condition (GRAB gesture +
    x/y distance < 0.15).
  - While grabbed: `moveBallTo(x, y, depthM)`; record the **ball's scene position** each frame into
    a window `{x, y, z, time}` (keep last ~150 ms / 10 samples). Replace the current
    normalized-coordinate `velocityTracker` with this scene-space window (repurpose
    `VelocityTracker`; samples become scene coords + timestamps).
  - New Z mapping in `moveBallTo`: `normDepth = clamp((depthM - 0.35) / (1.3 - 0.35), 0, 1)`
    (hand 0.35 m from camera → near, 1.3 m → far); `posZ = lerp(3.0, -0.8, normDepth)`, still
    clamped `[-1, 4]`, still lerped with the existing 0.45 smoothing (x/y unchanged). Update
    `ballNormalizedZ` bookkeeping + `syncNormalizedFromBallPosition()` z formula to match.
    If `depthM` is null, hold the previous z target.
- **Release phase** (throw):
  - **Debounce**: require 2 consecutive non-GRAB frames (~30–50 ms) before treating it as a
    release, so classifier flicker can't fire accidental throws.
  - `calculateAndApplyThrowVelocity()` rewrite:
    - Velocity from the scene-position window over the last ~120 ms:
      `vAxis = (last - first) / dtSeconds / 60` → scene units per frame (matches the existing
      per-frame integration `position += velocity * timeScale`).
    - Single uniform `THROW_SCALE` (≈ 1.0) replaces the old `THROW_MULTIPLIER = 6` with per-axis
      0.5/0.2/0.8 factors and the y-sign flip (scene-space tracking already has correct signs).
    - Global speed cut: `v *= 0.75` (the requested 25% slower).
    - Clamp per-axis magnitude to `MAX_THROW_SPEED` (tunable start ≈ 0.22 units/frame).
    - Forward assist: `if (velocityZ > MIN_Z_VELOCITY) velocityZ = MIN_Z_VELOCITY` with
      `MIN_Z_VELOCITY = -0.06` (old -0.08 × 0.75). Keep the same clamp inside `updatePhysics()`
      during flight so the assist never decays away.
    - Window too short / no motion → still throw with the minimum forward assist (as today).
  - New `dropBall()` public method: `ballGrabbed = false`, zero velocities, `isFlying = true`,
    emit `ballThrown$` (reuse existing throw FX/audio path).

### 4. Constants (`three-js.service.ts`)

| Constant | Old | New |
|---|---|---|
| `THROW_MULTIPLIER` (6) + per-axis 0.5/0.2/0.8 | noisy normalized math | removed → `THROW_SCALE ≈ 1.0` on scene-space velocity |
| speed cut | — | × 0.75 applied to throw velocity |
| `MIN_Z_VELOCITY` | -0.08 | -0.06 |
| `GRAVITY` | 0.001 | 0.00075 |
| `MAX_THROW_SPEED` | — | ≈ 0.22 units/frame (tune in playtest) |
| depth→scene Z | `1.5 + normZ * 15` | lerp(3.0 → -0.8) over 0.35–1.3 m |

## Tasks

1. `hand-detection.types.ts`: add `depthM: number | null` to `HandDetectionResult`.
2. `mediapipe.service.ts`: extract `worldLandmarks`, compute smoothed/clamped `depthM` (pinhole
   model), attach to results; thread frame width/height through `toResults`.
3. `hand-detector.component.ts`: pass `depthM` to `updateBall`; add hand-lost 500 ms timer →
   `threeJs.dropBall()`.
4. `three-js.service.ts`: scene-position velocity window, release debounce (2 frames), rewritten
   `calculateAndApplyThrowVelocity` (uniform scale, ×0.75, clamp, forward assist), `dropBall()`.
5. `three-js.service.ts`: depth→scene-Z mapping in `moveBallTo` + `syncNormalizedFromBallPosition`.
6. `three-js.service.ts`: constant updates per table above.
7. Tune constants in playtest; remove dead code (old `VelocityTracker` normalized fields, unused
   `THROW_MULTIPLIER`).

## Risks / failure modes

- **Depth noise** (monocular, low light, hand at frame edge): EMA + clamp + velocity window over
  ~120 ms limit spikes; worst case z-follow is stiff but x/y throws still work.
- **`worldLandmarks` null/empty**: `depthM = null` → hold last depth; throw still works in x/y.
- **Mirrored frame**: detection runs on the mirrored canvas and the scene mapping already follows
  the hand on-screen; scene-space velocity inherits correct signs — no new flips needed. Handedness
  flip logic untouched.
- **Perf**: `worldLandmarks` are free with the existing inference; depth math is negligible. FPS
  guard/bloom auto-degrade unaffected.
- **Forward assist vs. slow throws**: with ×0.75 the ball still reaches the back wall because of
  the `-0.06` clamp; flight time grows ~33%, which is the intended "slower" feel.
- **Drop-on-hand-loss** costs a miss (ball drifts to back wall). Intended; timer is tunable.

## Validation

- `ng build` (type-check; no eslint config in repo — `ng lint` script exists but no config file).
- Manual playtest (`ng start`):
  - Grab ball; move hand toward/away from camera → ball tracks in Z (not just x/y).
  - Quick forward flick → ball flies in the hand's direction (sideways throws curve sideways) and
    still reaches the back wall (forward assist).
  - Slow gentle release → ball drops softly instead of shooting.
  - Ball visibly ~25% slower than before; arcs fall proportionally more (gravity ×0.75).
  - Remove hand from frame mid-grab → ball drops after ~500 ms, registers a miss, new ball spawns.
  - Accidental single-frame GRAB flicker does not fire a throw (debounce).
  - No console errors; debug-panel FPS comparable to before.