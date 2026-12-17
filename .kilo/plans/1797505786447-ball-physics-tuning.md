# Ball physics tuning: stronger throws, weaker gravity, direction-faithful flight

## Context

`splatGame` is an Angular + Three.js hand-tracked target-throwing game. All ball physics lives in
`src/app/services/three-js.service.ts` (constants block at lines ~282–298, flight integration in
`updatePhysics()` ~1482–1512, throw velocity in `calculateAndApplyThrowVelocity()` ~1266–1305).

User-reported problems:
- Throws feel weak ("make ball acceleration bigger").
- Gravity feels too strong.
- The ball tends to land near the center; hard to throw to the sides or top; it does not follow
  the direction it was accelerated in.

## Root-cause analysis

- `THROW_SPEED_CUT = 0.75` intentionally scales every release velocity down 25% (added in plan
  `1797435628862-hand-throw-physics-mediapipe-depth.md`), and `MAX_THROW_SPEED = 0.22` caps each
  axis — throws are weak by design from an earlier request that is now reversed.
- `DAMPING = 0.98` on X/Y decays lateral velocity ~70%/second. A typical assisted flight lasts
  ~100 frames (forward assist ramps `velocityZ` to `MIN_Z_VELOCITY = -0.06`, ~5.7 units to the
  back wall), so lateral drift totals only ≈ 43 × v0. Gentle throws (v0 ≈ 0.02–0.05) drift 1–2.5
  units — never reaching side walls (±2.8) or the top (y = 2.0 from spawn y ≈ -0.9) — and impacts
  cluster near the throw-origin (center) column. Z alone is kept fast (`DAMPING_Z = 0.995`) plus
  forward-assisted, so the path curves toward straight-back.
- `GRAVITY = 0.00075`/frame adds ~3.8 units of drop over a 100-frame flight, compounding the
  "won't go where I throw" feeling for upward/side aims.
- Forward assist (`FORWARD_ASSIST_ACCEL`, `MIN_Z_VELOCITY`) is Z-only and guarantees every throw
  resolves at the back wall (prevents soft-locks: a stopped ball can't be re-grabbed because
  `isFlying` blocks grabbing). **Keep it** — established design decision, and it is not the cause
  of the center bias.

## Changes (all in `three-js.service.ts`, constants block)

| Constant | Old | New | Why |
|---|---|---|---|
| `THROW_SPEED_CUT` | 0.75 | 1.0 | Remove the deliberate slowdown → ~33% stronger throws |
| `MAX_THROW_SPEED` | 0.22 | 0.32 | Headroom for strong directional flicks; still bounded |
| `DAMPING` (X/Y) | 0.98 | 0.995 | Match `DAMPING_Z` so the ball keeps its thrown direction instead of curving back |
| `GRAVITY` | 0.00075 | 0.0004 | Noticeably weaker fall, per request |
| `DAMPING_Z` | 0.995 | — | Unchanged |
| `FORWARD_ASSIST_ACCEL` / `MIN_Z_VELOCITY` | 0.006 / -0.06 | — | Unchanged; wall-arrival safety net stays |

Also update the now-stale inline comments on `THROW_SPEED_CUT` ("Requested 25% slower throws"),
`GRAVITY` ("×0.75 to match slower throws"), and `DAMPING`.

Sanity math with new values (100-frame assisted flight, damping 0.995):
- Lateral v0 = 0.15 → drift ≈ 0.15 × 72 ≈ 10.8 units → reaches/bounces off side walls; side
  targets (|x| ≤ 2.5) are hittable.
- Upward v0y = 0.15 with g = 0.0004 → easily climbs from y = -0.9 to the top wall (y = 2.0).
- Straight weak throw → forward assist still delivers it to the back wall; no soft-lock path.

## Tasks

1. Edit the constants block in `src/app/services/three-js.service.ts` per the table above and
   refresh the affected comments. No other files change; no logic/flow changes.
2. Playtest tuning loop (`npm start`, camera required): if throws feel excessive, lower
   `THROW_SPEED_CUT` toward 0.85 or `MAX_THROW_SPEED` toward 0.26; if the ball still won't reach
   sides/top, raise `DAMPING` toward 0.997 or lower `GRAVITY` toward 0.0003. All values are named
   constants in one block.

## Risks / failure modes

- **Game gets easier** (targets more reachable). Intended: the complaint was that sides/top were
  hard to hit.
- **More wall bounces** before the back-wall impact (ball ricochets off sides/top with 0.3
  bounce factor). Z travel is independent of X/Y bounces, so every throw still resolves at the
  wall; visually busier but acceptable.
- **No soft-lock risk introduced**: forward assist + `DAMPING_Z = 0.995` guarantee back-wall
  arrival even for near-zero throws; `dropBall()` (hand lost) behavior unchanged.

## Validation

- `npm run build` — type-check (no eslint config in repo; `ng lint` has no config file).
- Manual playtest (`npm start`):
  - Sideways flick → ball flies to the side and can hit side targets / bounce off side walls.
  - Upward flick → ball reaches the top area instead of sagging to the middle.
  - Ball trajectory visibly follows the flick direction (straight-ish flight, not curving to
    straight-back).
  - Arcs feel floatier (weaker gravity).
  - Every throw still lands on the back wall (hit or miss registers); hand-lost drop still counts
    as a miss; no console errors; FPS unchanged (constants-only change).