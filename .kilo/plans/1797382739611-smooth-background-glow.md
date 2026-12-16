# Smooth Background Glow in Main Scene (remove color steps)

## Context

- Main scene = Three.js room rendered by `src/app/services/three-js.service.ts`
  (`init` :183, `createRoom` :310, post chain `setupPostProcessing` :242-294).
- The background "glow" = cyan point light (:213) + pink point light (:216) +
  ambient (:209) pooling on the wall box (:317-324), widened by
  `UnrealBloomPass` (:252).
- The composer chain ends with `GammaCorrectionShader` (:290). The final 8-bit
  sRGB write has **no dithering**, so the smooth light gradients quantize into
  visible contour "steps" (user screenshot). Same artifact will affect the
  game-over fog lerp (:1154-1165).

## Decision

- User offered "change colors OR smoother transitions". Choose smoother
  transitions: a final dither pass. Color-only tweaks would not remove the
  contours; dithering is the standard fix for gradient banding.
- Constraints kept: three@0.128 (no upgrade), no new deps, no gameplay/physics
  changes, one extra trivial full-screen pass.

## Tasks

1. **Add dither pass** in `setupPostProcessing` (three-js.service.ts), after
   `composer.addPass(gamma)` (:291), so it is the last pass (EffectComposer
   renders the last pass to screen):
   - `ShaderPass` with uniforms `{ tDiffuse, uAmp: { value: 1.5 / 255.0 } }`.
   - Vertex shader: same passthrough as the vignette pass (:267-273).
   - Fragment: static screen-space hash, applied after the gamma pass:
     ```glsl
     float n = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
     color.rgb += (n - 0.5) * uAmp;
     ```
   - No time uniform: static dither avoids animated grain/shimmer.
2. **Color polish only if steps remain after dither** (judge visually in a
   play session): deepen wall palette slightly for a richer falloff —
   sides `0x1a2744 → 0x172138`, top `0x0f1a2e → 0x0d1526`,
   back/front `0x1e3a5f → 0x1a3252` (:317-324).
   Do not change light intensities (they feed hit-flash and mood lerps).
3. **Integration check** (no code expected beyond 1-2):
   - `resize()` (:1301-1302) calls `composer.setSize` — passes sync
     automatically.
   - `dispose()` (:1330-1336) already iterates `composer.passes` — the new
     pass is disposed with the rest.
   - `disableBloom()` (:1306) only toggles `bloomPass.enabled` — unaffected.

## Risks

- Visible grain on flat dark walls if `uAmp` too high: keep ≤ 2/255; raise only
  if banding persists.
- `sin(dot())` hash can pattern at extreme resolutions; acceptable here — fall
  back to an interleaved-gradient-noise hash if observed.
- Dither pass adds one full-screen blit per frame; negligible next to bloom.

## Validation

- `npm run build` passes (no TS errors).
- `npm run start`, inspect background at rest and during play: no visible
  contour steps in the wall glow; grain not perceptible at 100% zoom.
- Game-over red fog transition stays smooth; FPS metric unchanged.

## Out of scope

- CSS body radial-gradients (`src/styles.css:17-20`) — not the reported glow.
- three.js upgrade, bloom rework, textured walls.

## Revision (2026-12-16, post-implementation feedback)

Dither + IGN hash + palette deepening did NOT remove the rings: the user
screenshot shows wide concentric contour bands, i.e. quantization happening
BEFORE the final write. three@0.128 `EffectComposer` defaults to 8-bit
UnsignedByte buffers; dark linear wall values (~0.01-0.15) occupy only a few
of 255 code values, so each 1/255 linear step spans ~1-3 sRGB steps after the
gamma pass. Implemented instead:

- `supportsHalfFloatTargets()`: WebGL2 + EXT_color_buffer_half_float/_float
  guard; falls back to the old 8-bit chain elsewhere.
- `upgradeComposerBuffers()`: swaps composer rt1/rt2 to HalfFloatType.
- `upgradeBloomTargets()`: swaps UnrealBloomPass bright pass + mip chain to
  HalfFloatType so halo falloff gradients stay continuous.
- Clamp ShaderPass after RenderPass (only when half-float): 8-bit buffers
  clamped HDR >1 before bloom; without this the bloom halo would get much
  brighter once HDR survives. Keeps bloom appearance as tuned.
- Dither kept last at uAmp 2/255 with interleaved-gradient-noise hash for the
  final 8-bit canvas write; task 2 palette deepening also applied.

## Revision 2 (2026-12-16, "glow flat" feedback)

Standalone r128 repro (light rig + room + full post chain) proved the room
cube NEVER rendered: `geometry.scale(-1, 1, 1)` + `side: BackSide` culls the
mirrored box entirely in r128. Consequences:

- The "glow" the user remembered was CSS overlays + the vignette gradient over
  the flat scene background; the "steps" were 8-bit banding of that vignette.
- Palette/light edits had zero visual effect ("no difference in background
  color"); half-float smoothed the vignette, leaving it "flat".
- Fix: `createWallMaterial` side -> `DoubleSide` (mirror kept for inward
  normals); task 2 palette deepening reverted (it never had any effect and the
  original palette matches the tuned lights). Half-float chain, clamp pass and
  dither kept — they now smooth the real wall gradients.
- Verified in repro: raw and full-chain renders show the lit interior room with
  smooth gradients (40 luma bins, 40-84 range) and no contour rings.

## Revision 3 (2026-12-16, transparency + glow tuning)

User asked for a ghost room and identified "the glow" as the radial vignette
gradient (bright center, dark corners), not the wall light pools:

- Walls: additive blending, opacity 0.12 (barely visible box; unlit areas add
  ~nothing so the background reads through; lit pools still add faintly).
- Vignette `uDarkness` 0.35 -> 0.65 so the radial falloff reads clearly over
  the now-faint room (repro: center ~68 vs corners ~36 luma, smooth via the
  half-float chain + dither).