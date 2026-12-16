# Barely-visible room walls + uniform floor grid

## Context

The scene room is built in `createRoom()` in `src/app/services/three-js.service.ts`:

- Walls: `BoxGeometry(10,10,10)` with six `MeshStandardMaterial` faces (additive blending,
  `opacity: 0.12`) created by `createWallMaterial()` (~line 572), plus a
  `LineSegments` wireframe of the box edges at `opacity: 0.3` (~lines 460-463).
- Floor: a single `THREE.GridHelper(8, 20, 0x245f76, 0x14253a)` (~line 466). GridHelper bakes
  the center-line color (`0x245f76`, bright teal) and the grid color (`0x14253a`, dark) into
  vertex colors, so the center cross currently reads as a brighter "second grid" whose lines
  look thicker where they stand out.

User decisions (confirmed via question):
1. Walls of the box should be **barely visible**.
2. The "two grids" overlap = the GridHelper's bright center cross; **unify all floor grid
   lines to one uniform color/weight** so no thicker/brighter line remains.

All changes are in one file: `src/app/services/three-js.service.ts`.

## Tasks

1. **Dim the wall faces** — in `createWallMaterial()`: lower `opacity` from `0.12` to `0.05`.
   Keep additive blending, `side: THREE.DoubleSide`, `depthWrite: false` unchanged so the
   inside faces still render (r128 mirrored-geometry comment stays valid).

2. **Dim the room wireframe** — in `createRoom()`: lower the edge `LineBasicMaterial`
   `opacity` from `0.3` to `0.12` so the box silhouette stays faint instead of drawing
   prominent lines.

3. **Unify the floor grid** — in `createRoom()`: pass one single color to both GridHelper
   color arguments so center lines and grid lines are identical, e.g.
   `new THREE.GridHelper(8, 20, 0x1c4258, 0x1c4258)` (a midpoint of the two old colors so
   the floor reads as one subtle uniform grid). Keep `transparent: true` and base
   `opacity = 0.38`. The single constant is the only tuning knob if the user wants the
   floor brighter/darker.

4. **No other changes** — the streak-driven opacity pulse in `updatePhysics()`
   (~lines 774-778) modulates the whole grid material uniformly, so it keeps working with
   the unified colors. Wall/edge visibility is not tied to streaks; leave it.

## Risks / notes

- Additive blending means "opacity" scales the lit glow contribution; 0.05 walls will still
  show faint light pools near the point lights. That is the intended "barely visible" look.
- GridHelper vertex colors are baked at construction; changing only the material opacity
  (as the streak pulse does) cannot reintroduce unevenness.
- No dispose/cleanup changes needed; no new resources are added.

## Validation

- `npm run build` (ng build) — typecheck/compile.
- `npm start`, open the app: preview scene on load shows the room with near-invisible walls
  and faint edges; floor grid shows uniform line brightness with no bright center cross;
  throw a ball to confirm streak glow pulse still affects the grid evenly.
- No unit tests exist (`ng test` has no specs) — visual check is the verification step.