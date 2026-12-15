# 3D Graphics Overhaul: Exciting Splats + Full Visual Polish

## Context

Hand-tracked paint-throwing game (Angular 19 + Three.js + MediaPipe). Player grabs a ball
with the right hand, throws it at a ring target on the back wall; each impact spawns a paint
splat. Score = +1 per hit, 5 misses ends the round, leaderboard in localStorage.

Current visuals (all in `src/app/services/three-js.service.ts`):
- Splat = `ShapeGeometry` blob + circle drips + ~20–35 **individual** droplet meshes per impact
  (each its own draw call), flat on the wall plane (`createSplat`, `createImpactBurst`, :709–909).
- Hit feedback = ring scale flash + one point light (`updatePhysics`, :504–541). No post-processing,
  no camera motion, no particles with depth.
- `MAX_SPLATS = 24` eviction cap must be preserved.
- Render loop runs **outside** the Angular zone (`hand-detector.component.ts` `tick()`), physics is
  **frame-based** (no delta time).

## Decisions (agreed)

1. **Scope: full overhaul** — splats, impact juice, environment, target redesign, combo system, HUD popups.
2. **Streak multiplier on score** — consecutive hits build a multiplier, resets on miss.
3. **Stay on three@0.128** — do NOT upgrade. Verified `node_modules/three/examples/jsm/postprocessing/`
   already ships `EffectComposer`, `RenderPass`, `UnrealBloomPass`, `ShaderPass`, `GammaCorrectionShader`.
   Upgrading three is a breaking-change refactor (`outputEncoding`/`sRGBEncoding` removals) unrelated to visuals; defer.
4. **Procedural shaders only** — no external PNG assets (no licensing hunt, infinite variety, repo stays clean).
5. **Always-on effects, conservative budgets** — no user-facing quality menu; one code-level auto-degrade
   guard (disable bloom if sustained FPS < 20).

## Design details

### Splat rendering (replaces `createSplat` internals)
- One shared `PlaneGeometry(1.6, 1.6)` quad per splat, unique `ShaderMaterial` (uniforms differ).
- Uniforms: `uColor`, `uProgress` (0→1 impact bloom), `uTime`, `uSeed`, `uGloss`, `uMiss` (0/1).
- Fragment shader:
  - Polar FBM (3–4 octaves value noise) distorts the radius → irregular organic edge per `uSeed`.
  - `smoothstep` soft alpha edge; radial white highlight near center that fades as `uProgress`→1
    (wet-gloss → dry matte transition).
  - Drips: below the blob's lower edge, per-column noise-delayed vertical stretch driven by `uProgress`.
- Growth/overshoot animation via `uProgress` in JS (reuse existing bloom curve shape from `updateImpactEffects`).
- Miss impacts spawn the same quad with `uMiss=1`: desaturated dark-grey scorch decal, no gloss.
- Keep `MAX_SPLATS` eviction + `disposeSplatGroup` (now disposes 1 material + shared geometry ref-counted or leaked-safe).
- Draw calls per impact: ~30 → 1 (splat) + pooled particles.

### Instanced particle system (replaces `paintDroplets` + adds confetti/mist)
- `THREE.InstancedMesh` pools, fixed capacity, Float32Array state, one shared dummy `Object3D`:
  - **Droplets**: 512 cap, low-poly sphere (or billboard quad), per-instance color via
    `instanceColor` (verify available in 0.128 — added ~r118; fallback: per-burst single color).
    Spawn 40–70 per impact: 3D velocity (outward + toward camera + up), gravity, one back-wall
    bounce (z-velocity flip * 0.3, then slide/fade), life ~1s, scale shrink.
  - **Mist**: 256 cap `Points`, additive blending, tiny size, fade out — soft spray behind droplets.
  - **Confetti**: 300 cap InstancedMesh of small planes, 60–100 per bullseye, gravity + tumble spin,
    ball color + white/gold mix.
- All pools: dead instances scaled to 0 and skipped; no allocation in the loop; cleared in `clearSplats()`/`dispose()`.

### Impact juice
- **Screen shake**: trauma-based. `trauma` clamped 0–1, decays ~1.5/s; camera offset =
  `trauma² * (noise)` on local x/y (camera base position (0,0,3) restored each frame). Trigger:
  wall hit 0.2, bullseye 0.45, miss 0.12.
- **Hit-stop**: `timeScale` field (default 1) multiplies ball physics integration only (not hand
  tracking, not effect timers). Bullseye: `timeScale=0.12` for ~90ms then ramp to 1 over 200ms.
- **Squash & stretch**: on release (stretch along throw axis) and wall bounce (squash along impact
  normal): opposing scale axes conserving volume, elastic ease-back ~150ms.
- **Ball trail**: `Points` ribbon of last ~24 flight positions, additive, size/opacity falloff,
  ball color; length scales with streak; cleared on grab/reset/dissolve.
- **Bloom**: `EffectComposer` = RenderPass → UnrealBloomPass (half-res Vector2, strength ~0.9,
  radius ~0.4, threshold ~0.85) → vignette `ShaderPass` (radial darken ~0.35) →
  `GammaCorrectionShader` ShaderPass (0.128 color-space workaround; verify no washout).
  Bump `emissiveIntensity` on ball, target ring, hit light so they exceed threshold.
  `render()` switches `renderer.render` → `composer.render()`; resize syncs `composer.setSize`.
  Types: add `src/types/three-examples.d.ts` with loose `declare module 'three/examples/jsm/...'`
  stubs (matches existing `(renderer as any)` style; do not fight @types/three@0.182).
- **Auto-degrade**: hand-detector `tick()` already averages FPS; if avg < 20 for ~3s, set
  `bloomPass.enabled = false` once per session.

### Combo / streak system
- State in `hand-detector.component.ts` (where score lives): `streak` (consecutive hits),
  `multiplier = Math.min(1 + streak, 5)` computed AFTER incrementing streak on hit; miss resets
  streak to 0. Score gained = `multiplier` (first hit = x1).
- `ThreeJsService` gains `streak$`/multiplier awareness for visuals: trail length, ball emissive
  pulse, target ring color lerp toward gold at streak ≥ 3, floor-grid opacity pulse (0.38 → 0.6).
- **Score popups**: `ThreeJsService` emits `scorePopup$` with projected screen coords of the impact
  (camera.project); hand-detector renders absolutely-positioned DOM spans "+N ×M" (CSS rise-and-fade
  animation, ball color, size scales with multiplier). Emitted via `zone.run` (loop is outside zone).
- **Bullseye celebration**: confetti burst + shake + hit-stop + ring flash (existing) + light flash.

### Target & environment
- Target group: add center bullseye dot, subtle idle pulse (scale 1±0.02 sine), keep rotating ticks
  and halo; ring color intensifies with streak (above).
- **Dust motes**: 250 `Points` drifting slowly in the room volume, additive, low opacity, wrap-around.
- **Miss feedback**: CSS red vignette flash overlay (opacity animation) in hand-detector template +
  small shake + grey scorch decal (from splat shader `uMiss`).
- **Game-over mood**: lerp `scene.background`/fog color toward deep red over ~1s on `gameOver`
  (reset on new round in `startRound`).

### Audio (`audio.service.ts`, synthesized — keep dependency-free)
- `playHit(streak)`: pitch rises with streak (capped).
- New `playBullseye()` (bright arpeggio/pop) and `playMiss()` already exists — reuse.

## Task list (ordered)

1. **FX infra** in `three-js.service.ts`: `timeScale` + hook into `updatePhysics`; trauma shake on
   camera; quality constants; `scorePopup$` / `streak$` Subjects.
2. **Post-processing pipeline**: composer setup/teardown in `init`/`dispose`/`resize`; bloom +
   vignette + gamma passes; emissive bumps; type declaration stub; FPS auto-degrade guard in
   `hand-detector.component.ts` tick.
3. **Shader splats**: `ShaderMaterial` quad splats (grow/drip/wet-dry/miss-scorch), replace
   `createSplat` + `updateImpactEffects` splat branch; keep eviction/dispose; shared impact ring.
4. **Instanced particles**: droplet pool (3D + wall bounce), mist Points, confetti pool; replace
   `paintDroplets`/`createImpactBurst`; wire into clear/dispose paths.
5. **Ball juice**: squash & stretch, trail Points, grab emissive pulse.
6. **Combo + popups**: streak/multiplier scoring in hand-detector, DOM popups with projected coords,
   streak-driven target/trail/grid visuals, bullseye celebration wiring.
7. **Environment**: bullseye dot + pulse, dust motes, miss vignette overlay + scorch, game-over
   fog mood shift, floor-grid pulse.
8. **Audio**: streak-pitched hit, bullseye sound.
9. **Validation** (below).

## Risks & mitigations

- **0.128 composer color space** (no `OutputPass` until r152): use `GammaCorrectionShader` last
  pass; visually verify ball/ring colors aren't washed out; adjust if needed.
- **`instanceColor` in 0.128**: verify at runtime; fallback = per-burst uniform color via material
  swap or vertex-color attribute.
- **Frame-based physics + hit-stop**: only ball velocity integration scales with `timeScale`;
  velocity tracker (hand samples) and effect age counters stay real-time.
- **Perf with MediaPipe sharing the loop**: bloom at half-res; pools are fixed-capacity with no
  per-frame allocation; auto-degrade guard; target ≥ 25–30 FPS per existing metrics display.
- **Angular zone**: all UI-facing emissions (`scorePopup$`, streak updates) wrapped in `zone.run`.
- **Memory**: splat eviction (24 cap), pool caps, `dispose()` clears composer render targets.

## Validation

- `npm run build` passes (no TS errors; examples/jsm imports resolve via stubs).
- Manual play session (`npm run start`): palm-hold start → grab/throw → verify:
  - splat grows, drips, gloss fades; miss leaves grey scorch;
  - droplets fly in 3D and bounce off the wall; confetti on bullseye;
  - shake + hit-stop on bullseye; trail + squash/stretch during flight;
  - bloom glow on ring/ball/hit light; vignette visible;
  - popup "+N ×M" appears at impact screen position; streak ≥ 3 turns ring gold;
  - miss → red flash, streak resets, scorch decal; 5 misses → game over, fog shifts red;
  - leaderboard stores multiplied score; new round resets streak/splats/fog.
- FPS metric stays ≥ 25 during heavy impact moments; no console errors; `stop()` disposes cleanly
  (no WebGL warnings on repeated start/stop cycles).

## Out of scope

- three.js version upgrade (separate refactor).
- External texture assets / Gaussian splatting.
- Moving target / difficulty ramping (gameplay change beyond combo).
- Mobile/touch controls.