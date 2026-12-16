# Target spawn variety, non-overlap, and fade animation/sound

## Goal

1. **Level 2**: targets spawn at random positions with random sizes (not too small).
2. **Levels 3–5**: targets never overlap — including while drifting — and each level's targets have visibly different sizes.
3. **Fading targets (levels 4–5)**: instead of the current binary pop on/off, fade out with an animation + sound, then fade back in with an animation + sound.

Level 1 (single large centered target) is unchanged.

## Current state (context)

- `src/app/services/three-js.service.ts`
  - `setupLevel()` (line ~653) hardcodes positions: L2 at `(±1.35, 0)` with fixed `smallRadius ≈ 0.77`; L3 same + drift; L4 three random fade spots; L5 two drifting + one fading. All non-L1 targets share the same radius.
  - `randomFadeSpot()` (~line 646) does single-target rejection-free random placement inside clamped bounds.
  - Drift (`makeMotion`, ~line 632): fixed amplitudes (0.6, 0.3) around a base; update loop (~line 1073) clamps to walls. Nothing prevents two drifting targets from overlapping.
  - Fade (~line 1086): binary `group.visible` toggle, ~3.5s shown / ~1.2s hidden, shared phase clock per level, no animation, no sound. Hit test skips hidden targets (~line 1213).
  - Target visuals: halo (opacity 0.08, pulsing in update loop ~line 1068), disc (0.78), bullseye (0.92, scale-pulsed), ring (0.95, hit-flash recolors/scales it), 12 ticks (0.72, extend to `outerRadius + ~0.28`).
- `src/app/services/audio.service.ts`: root-injectable, all SFX synthesized via `tone()`/`noiseBurst()`; `SoundName` union at line 4; `play()` switch at line 230.
- Both services are `providedIn: 'root'`; `ThreeJsService` constructor currently takes only `NgZone`. No circular-dependency risk injecting `AudioService`.

## Design decisions

- **Size range (L2–L5)**: random radius in `[0.6, 1.05]` world units (current small target is 0.77, L1 is 1.4 — so this reads as "similar but varied, never tiny"). Within a level, enforce a minimum size delta of `0.12` between any two targets so sizes are visibly different.
- **Effective footprint** for overlap checks: `eff = max(r * 1.22, r + 0.28) + 0.05` (covers halo and tick extent plus margin).
- **Drift envelopes**: a drifting target sweeps the box `base ± (ampX, ampY)`. Two targets are guaranteed non-overlapping at all times if the minimum distance between their envelopes (axis gaps, combined via sqrt) is `≥ eff_i + eff_j + 0.1`. Static/fading targets use a point envelope.
- **Placement**: rejection sampling (≤ 60 attempts per target) against already-placed envelopes; deterministic fallback = scan a coarse candidate grid (e.g. 7×5 spots) and pick the first fully valid slot; if still none, shrink the candidate radius by 15% steps (down to 0.5) before giving up and placing at the least-overlapping spot.
- **Fade state machine** (replaces `visible: boolean`): phases `shown (3.5s) → hiding (0.45s) → hidden (1.0s) → showing (0.45s) → shown`. All fade targets of a level keep the shared clock (initialize with the same `since`), so transitions stay synchronized.
- **Fade animation**: opacity multiplier `1 → 0` (hiding) / `0 → 1` (showing) applied to every mesh material via stored base opacities; group scale `1 → 0.85 → 1` for a subtle shrink/grow. Halo's per-frame pulse opacity must be multiplied by the fade factor (it is recomputed every frame).
- **Hit testing**: a fading target is hittable only while fully `shown` (during hiding/showing it is not).
- **Sounds**: one hide sound + one show sound per transition (not per target — the shared clock means simultaneous fades would stack). Synthesized in the existing style:
  - `targetHide`: descending sine sweep (~700 → 200 Hz) + soft lowpass noise whoosh.
  - `targetShow`: ascending two-note chime (~520 → 780 Hz) + light highpass sparkle.
- Sounds fire only on blink-cycle transitions, not on the initial level spawn (level intro already covers that moment).

## Tasks

1. **`audio.service.ts`**
   - Extend `SoundName` with `'targetHide' | 'targetShow'`.
   - Add cases in `play()` using existing `tone()`/`noiseBurst()` helpers.
   - Add public `playTargetHide(): void` and `playTargetShow(): void`.

2. **`three-js.service.ts` — wiring**
   - Inject `AudioService` in the constructor.

3. **`three-js.service.ts` — target data**
   - Add to `TargetInstance`: `fadeMeshes: { mat: THREE.MeshBasicMaterial; baseOpacity: number }[]` (snapshot in `buildTarget`), and replace `fade.visible` with `fade.phase: 'shown' | 'hiding' | 'hidden' | 'showing'` (keep `since`).
   - Add helpers: `effectiveRadius(r)`, `randomRadiusWithDelta(placed, min, max, minDelta)`, `envelopeGap(a, b)`, `findSpot(radius, motion, placed)` implementing the rejection-sampling + grid-fallback placement above.

4. **`three-js.service.ts` — `setupLevel` rewrite**
   - L1: unchanged.
   - L2: two targets, random positions/sizes via `findSpot` (static), varied sizes.
   - L3: two drifting targets — sample motion amps per target, place bases via `findSpot` with envelope constraints.
   - L4: three fading targets, varied sizes, mutually separated via envelope constraints (point envelopes), shared `since`.
   - L5: two drifting + one fading, all mutually envelope-separated.

5. **`three-js.service.ts` — update loop**
   - Compute per-target fade factor/scale from the phase clock; drive transitions (`shown→hiding` plays `playTargetHide()`, `hidden→showing` plays `playTargetShow()` and picks a new spot via `findSpot` that accounts for the *other* targets' envelopes/motion).
   - Apply factor to all stored materials (halo pulse included) and set `group.scale` during hiding/showing; restore to 1 when fully shown.
   - Keep drift clamping as-is.

6. **`three-js.service.ts` — hit test**
   - Replace `if (t.fade && !t.fade.visible) continue;` with a phase check (`shown` only).

## Risks / edge cases

- Rejection sampling could loop on crowded levels → capped attempts + grid fallback + radius shrink guarantees termination.
- Halo opacity and bullseye scale are overwritten each frame → fade factor must be applied *after/within* those per-frame writes, not before.
- Hit flash scales `t.ring` while fade scales `t.group` — independent, no conflict, but verify visually.
- `randomFadeSpot` is still used by the fade-reappearance path; route it through the new `findSpot` so reappearing targets can't overlap drifters.
- Audio context may be suspended pre-user-gesture: existing `play()` guards already handle this (no-op when no context).

## Validation

- `npm run build` and `npm run lint` pass.
- Manual play (`npm start`):
  - L2: two targets, random spots, visibly different sizes, none tiny, no overlap.
  - L3/L5: drifting targets never touch/overlap over a full minute of observation; L5's fading target reappears only in non-overlapping spots.
  - L4/L5: targets fade out (shrink + sound), pause, fade in (grow + sound); hits only register when fully visible; mute/volume settings affect the new sounds.