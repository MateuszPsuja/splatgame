# SPLAT//GAME

Throw paint at ring targets with your bare hands — no controller, camera only.

![SPLAT//GAME start screen](docs/screenshots/start-screen.png)

**Live demo:** https://mateuszpsuja.github.io/splatgame/

## How to play

1. Enter your name, click **Enable camera**, then hold an **open palm** over the cyan
   target until the ring fills to start a round.
2. Make a **fist near the paint ball** to grab it, move your hand to aim, and
   **release to throw** at the ring targets on the back wall.
3. Land a throw in the bullseye for a bonus; consecutive hits build a **combo
   multiplier** (up to ×5).
4. Land **3 hits to pass a level** across 5 levels — targets go from static to
   drifting, and level 5 spins them on an orbiting carousel.
5. Every miss costs paint: **5 missed throws** and the round is over.

Right hand recommended. The sidebar toggles left-hand mode, sound, and volume.

## Screenshots

| | |
|---|---|
| ![Aim to start](docs/screenshots/aim-to-start.png) | ![Scene](docs/screenshots/scene.png) |
| Hold an open palm to start | The cube room, paint ball, and ring target |

![Top scores](docs/screenshots/leaderboard.png)

## Tech stack

- **Angular 19** standalone components, strict TypeScript
- **Three.js** scene (cube room, paint ball, ring targets) with a custom GLSL splat
  shader — procedural FBM paint blobs with drips and a wet-to-dry fade — plus bloom
  post-processing that auto-degrades when FPS stays under 20
- **MediaPipe Tasks Vision** hand landmarker with gesture classification (open palm /
  fist) and monocular depth estimation for throw distance
- **Web Audio** procedural synthwave sequencer, SFX, and SpeechSynthesis announcements
- Canvas hand-skeleton overlay, localStorage leaderboard (top 50), canvas fireworks on
  wins and new high scores

## Quick start

```bash
npm install
npm start
```

Open http://localhost:4200 and allow camera access.

- The camera requires **localhost or HTTPS** (browser secure-context rule).
- First load needs internet: the hand-landmarker model and WASM are fetched from CDNs.

## Project structure

```
src/app/
├── app.component.ts                  popup flow, score recording, fireworks
├── components/
│   ├── start-popup/                  intro / game-over card: name, how-to, leaderboard
│   ├── hand-detector/                game shell: scene, HUD, sidebar, detection loop
│   └── fireworks/                    celebratory canvas fireworks
├── services/
│   ├── three-js.service.ts           room, ball, targets, splats, bloom chain
│   ├── mediapipe.service.ts          hand landmarker, gestures, depth
│   ├── camera.service.ts             getUserMedia lifecycle
│   ├── hand-visualization.service.ts canvas hand-skeleton overlay
│   ├── audio.service.ts              SFX + SpeechSynthesis
│   ├── music-engine.ts               procedural synthwave sequencer
│   └── score.service.ts              localStorage leaderboard
├── three/
│   ├── splat-shader.ts               GLSL procedural paint-splat shader
│   └── particle-pools.ts             pooled particles for impacts and trails
└── models/                           hand-detection, level, and score types
```

## Notes

- Performance guard: bloom is dropped for the session if FPS stays under 20.
- Scores are stored locally per browser — there is no backend.

## Deployment

Pushes to `main` build and deploy to GitHub Pages via
`.github/workflows/deploy.yml`. The build uses `--base-href /splatgame/`, which must
match the repository name — update it there if the repo is renamed.