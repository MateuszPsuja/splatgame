# Levels with 3D Letter Flybys

## Goal
Add a 5-level progression to the splat game. Each level has its own target set, is passed with 3 hits on any target, and opens with a 3D-letter flyby ("Level N") plus speech announcing it. Clearing level 5 ends the run with a win screen.

## Confirmed decisions (user)
- After level 5: end game with a "You Win" popup (victory fanfare + fireworks, score saved to leaderboard like game over).
- Miss budget resets to 5 at the start of every level.
- Level 4: all 3 fading targets appear together (~3.5s visible), vanish (~1.2s), then reappear at new random positions; loop until 3 hits land.
- Level 5: 2 slowly moving targets + 1 fading target.
- Score/streak accumulate across levels (no change to scoring rules).

## Level table
| Level | Targets | Behavior |
|---|---|---|
| 1 | 1 static circle | Exactly as today (centered, radius ~1/2 back-wall width) |
| 2 | 2 static circles | Smaller (~0.55x level-1 radius), centered at x ≈ ±1.35, y = 0 |
| 3 | 2 moving circles | Same size as level 2, slow sinusoidal drift within back-wall bounds |
| 4 | 3 fading circles | Appear/disappear loop as above; new random spot each cycle |
| 5 | 2 moving + 1 fading | Blend of levels 3 and 4 |

## Key environment facts (verified)
- three@0.128.0 core exports `TextGeometry`, `FontLoader`, `Font` (confirmed in `node_modules/three/build/three.module.js`); the `examples/jsm` copies are absent from this install, so use the core classes.
- `@types/three` is 0.182 and does NOT type these on the core — use `(THREE as any)` casts, consistent with the existing `outputEncoding` cast in `three-js.service.ts:215`.
- Font asset available: `node_modules/three/examples/fonts/helvetiker_bold.typeface.json` (61KB).
- `angular.json` already copies `src/assets` (directory does not exist yet — create it).
- No spec files exist in `src/`; validation is build + manual play.

## Tasks

### 1. Font asset
- Create `src/assets/fonts/` and copy `node_modules/three/examples/fonts/helvetiker_bold.typeface.json` into it.

### 2. Level model — new `src/app/models/level.types.ts`
```ts
export interface LevelDef {
  id: number;            // 1..5
  label: string;         // "Level 1"
  targetCount: number;
  motion: 'static' | 'drift';
  fade: boolean;         // targets blink on/off
  hitsToPass: number;    // 3
}
export const LEVELS: LevelDef[] = [ /* 5 entries per table above */ ];
```

### 3. ThreeJsService — multi-target scene (`src/app/services/three-js.service.ts`)
- Replace the single-target fields (`target`, `targetOuterRadius`, `targetInnerRadius`, `targetCenterX/Y`, `targetRing`, `targetHalo`, `bullseyeDot`) with `targets: TargetInstance[]`, where each instance holds: group, ring/halo/bullseye refs, `centerX/centerY`, `outerRadius`, optional `motion` (axis, speed, phase, bounds), optional `fade` state (visible/hidden timestamps), and per-target hit-flash progress.
- Extract the existing layered-target construction (ring + halo + disc + bullseye + ticks, `createTarget()` lines ~474-568) into `buildTarget(radius, x, y)` reusing shared geometry where cheap.
- `setupLevel(levelId: number)`: dispose existing target groups, build the set from `LEVELS`, reset flashes. Called on level start and round start.
- `updatePhysics()`:
  - Drift motion: sinusoidal x/y movement, slow (e.g. ±0.6 units, ~0.25 rad/s), clamped to back-wall bounds (|x| ≤ ~1.9, |y| ≤ ~0.9 for level ≥2 sizes); update `centerX/centerY` each frame so hit tests follow.
  - Fade: toggle `group.visible`, track shown/hidden phase timers (~3.5s/1.2s); hidden targets are skipped by hit testing.
  - Scope the existing ring hit-flash logic (lines ~785-813) to the hit target instance.
- `handleWallCollisions()` back-wall branch: loop active targets, nearest impact within `outerRadius + eps` is a hit; bullseye if `dist ≤ outerRadius * 0.3`. Emit `targetHit$`/`targetMiss$`/`scorePopup$` unchanged.
- 3D text flyby:
  - `startLevelIntro(text: string)`: lazily load the font once via `(THREE as any).FontLoader` from `assets/fonts/helvetiker_bold.typeface.json` (cache the parsed `Font`); build `(THREE as any).TextGeometry` (size ~0.55, depth ~0.12), emissive `MeshPhysicalMaterial` matching ball style; center the group, place at z ≈ 1.2 (between camera and back wall); animate a left→right flyby over ~1.9s with slight tilt and ease-out, then fade/dispose geometry+material. Animate from `updatePhysics()` (or a small `updateLevelIntro()` invoked by `render()`).
  - Font load failure: catch, skip the 3D text (speech still plays), never block the round.
- `dispose()` / teardown: remove intro text and all target groups; reset per-target state.

### 4. AudioService — level/win speech (`src/app/services/audio.service.ts`)
- Add `speakLevel(level: number)`: `this.speak(\`Level ${level}\`, 1.0)` (private `speak()` already handles mute/voice). Speech is already primed by the start click (`primeSpeech()`), so iOS rules stay satisfied.
- Add `speakWin()`: `this.speak('You win!', 1.0)`.
- Optional small `playLevelUp()` sting (short ascending arpeggio, reuse `tone()` pattern) for level-clear feedback.

### 5. HandDetectorComponent — level state machine (`src/app/components/hand-detector/hand-detector.component.ts`)
- New state: `level = 1`, `levelHits = 0` (expose `level`/`levelHits` for the HUD template).
- `startRound()` becomes `startLevel(1)`: existing resets (score 0, misses 5, streak, popups, music, bloom, splats, ball) + `threeJs.setupLevel(1)` + `threeJs.startLevelIntro('Level 1')` + `audio.speakLevel(1)`.
- `targetHit$` handler: existing scoring, plus `levelHits += 1`; when `levelHits >= 3`:
  - level < 5 → `level += 1`, `levelHits = 0`, `misses = 5` (fresh budget), `threeJs.setupLevel(level)`, `threeJs.startLevelIntro(label)`, `audio.speakLevel(level)` (+ `playLevelUp()`), `threeJs.resetBall()` so each level starts with a fresh ball.
  - level 5 → `endRound()` + emit new `@Output() gameWon = new EventEmitter<void>()`.
- Miss handler unchanged (budget is per-level now).
- Intro is decorative and non-blocking: play continues immediately after the ball reset; no input lock.

### 6. HUD (`hand-detector.component.html` / `.css`)
- Add a level chip in the scene header next to Score: `Level {{ level }}` plus hit pips (3 dots filled by `levelHits`, e.g. `●●○`). Match existing `score-item`/`score-label` styling.

### 7. App component — win screen (`src/app/app.component.ts`)
- Bind `(gameWon)="onGameWon()"` on `<app-hand-detector>`.
- `onGameWon()`: mirror `onGameOver()` — save score via `ScoreService`, `audio.playVictory()`, `audio.speakWin()`, `fireworks.launch()`, popup title "You Win!", subtitle about replaying with an open palm, `gestureReady = true`, re-arm gesture start, leaderboard refresh, `showNewPlayer = true`.

## Failure modes / risks
- **Types vs runtime**: `TextGeometry`/`FontLoader` untyped in @types/three 0.182 — isolate in `(THREE as any)` casts inside ThreeJsService only.
- **Font 404**: intro degrades to speech-only; verify the asset is emitted in `dist/` after build.
- **Moving targets + hit eps**: keep the existing `eps = max(0.05, outerRadius*0.05)` tolerance; drift bounds must keep targets fully on the back wall (|x|+radius ≤ SIDE_WALL_X = 2.8).
- **Fade targets during flyby/intro**: targets are set up before the intro animates; a ball already in flight when level 3 lands is fine — `resetBall()` on level start prevents mid-flight carryover.
- **Memory**: dispose target group geometries/materials and intro text geometry on level switch and `dispose()` (mirror existing `createTarget()` disposal block).

## Validation
1. `npm run build` — clean compile (strict TS).
2. `npm start`, manual playthrough:
   - Level 1 identical to today; "Level 1" letters flyby + voice on start.
   - 3 hits on any target advance levels 2→5; each shows flyby + voice; misses reset to 5 each level.
   - Level 2: two circles hittable independently; Level 3: targets drift and remain hittable at current position; Level 4: hidden targets ignore hits, targets reappear at new spots; Level 5: both behaviors present.
   - 5 misses → existing game-over popup.
   - Level 5 clear → "You Win" popup, fireworks, leaderboard entry; replay gesture restarts at level 1.
3. Check `dist/` contains `assets/fonts/helvetiker_bold.typeface.json`.