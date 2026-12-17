# Grabbed ball scales smoothly with hand depth (drop perspective compensation)

## Context

When the player grabs the ball and moves their hand toward/away from the camera, the ball's
on-screen size changes in visible **steps**. Cause: `ThreeJsService.moveBallTo`
(`src/app/services/three-js.service.ts:2007-2010`) applies a "perspective compensation"
(`grabScale`) that rescales the ball to keep its apparent size **constant**. Its clamps
(`dist ≥ 0.2`, `grabScale ∈ [0.15, 2.5]`) make the ball grow when very near and shrink when very
far, with flat/jumpy transitions — the "step" being reported. This compensation was introduced in
commit `9c0d973` specifically so "grab doesn't change apparent ball size."

**Decision (confirmed with user):** reverse that intent. The ball SHOULD scale with depth — bigger
when the hand is closer to the camera, smaller when farther — but **smoothly**, like a real ball.

## Approach

Delete the perspective compensation so apparent size follows **natural perspective**
(∝ 1 / distance-to-camera). That is a smooth, continuous function of the ball's scene Z, so the
size change becomes fluid instead of stepped. Cap the nearest scene Z so the ball can't reach the
camera plane (which would clip and blow up in size). Throw physics are untouched — the compensation
only ever affected **scale**, not position or velocity, and it was only active while grabbed.

## Tasks

1. **Remove the `grabScale` compensation** (`three-js.service.ts`) — this is the actual fix:
   - `moveBallTo` (`:2007-2010`): delete the `grabScale` computation.
   - `applyBallDeform` (`:1794-1817`): drop the post-release easing block and the `s = grabScale`
     factor; scale the ball at 1 while still applying the throw deform.
   - Remove the now-unused `grabScale` field (`:255`) and its resets (`spawnNewBall` `:1653`,
     `resetBall` `:2054`, `dispose` `:2198`).
   - *Minimal fallback (lower risk, leaves harmless dead code):* just stop updating `grabScale` in
     `moveBallTo` and leave the field pinned at 1.

2. **Cap the nearest scene Z so the ball can't hit the camera** (camera at `cameraBase.z = 3`,
   near plane 0.1): without this, natural perspective makes the ball huge/clip when the hand is
   very close.
   - `DEPTH_NEAR_Z` (`:290`): `3.0 → 2.2`. Closest approach ≈ 0.8 units in front of the camera
     ≈ **1.9× spawn size**. Raise for a bigger near size (e.g. 2.4 ≈ 2.5×), lower for smaller.
   - Keep the spawn at z=1.5: recompute `BALL_SPAWN_NORM_Z` (`:293`) to
     `(2.2 - 1.5) / (2.2 - DEPTH_FAR_Z)` ≈ `0.206`, and set the initial `ballNormalizedZ` (`:251`)
     to the same value (it is declared before the constants, so hardcode it; `resetBall`/
     `spawnNewBall` re-read `BALL_SPAWN_NORM_Z`). `syncNormalizedFromBallPosition` (`:1670`) reads
     the constants and is currently uncalled, so it stays consistent either way.

3. **Only if stepping/jitter persists after 1–2:** increase depth smoothing — lower
   `DEPTH_EMA_ALPHA` (`mediapipe.service.ts:28`, currently 0.45) and/or the z-lerp factor in
   `moveBallTo` (`:1994`, currently 0.6).

## Risks

- Lowering `DEPTH_NEAR_Z` shifts the depth→Z mapping; confirm grabs still feel right and thrown
  balls still reach the back wall (the `MIN_Z_VELOCITY` forward-assist should cover it).
- Natural perspective enlarges the ball when near — verify it doesn't obscure targets; adjust
  `DEPTH_NEAR_Z`.
- The ball shrinks when far (z=-1.2 → ~0.35×). If it's too small to aim, raise `DEPTH_FAR_Z` toward
  0, but that shortens far reach — re-test throws.

## Validation

1. `npm run build` passes.
2. Playtest: grab the ball, move the hand toward/away from the camera → size grows/shrinks smoothly
   with no stepping; the ball never clips the camera or becomes huge.
3. Throw → ball still reaches the back wall and scores/misses correctly.
4. Reset / new ball → spawn size and position unchanged.