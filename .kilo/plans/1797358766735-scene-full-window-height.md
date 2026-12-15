# Make the 3D scene fill the window height

## Goal

The Three.js scene currently stops at 75% of the viewport height (60% on narrow screens). Make it fill all available vertical space below the score header, confirmed by the user as "fill window below header".

## Root cause

`.scene-shell` in `src/app/components/hand-detector/hand-detector.component.css` has hard height caps:

- Line 141: `max-height: 75vh;` on `.scene-shell`
- Line 192: `max-height: 60vh;` inside the `@media (max-width: 600px)` block for `.scene-shell`

The parent chain already supports full height (`:host { height: 100vh }`, `.hand-ui { height: 100% }`, `.main-display { min-height: 0 }`, `.scene-shell { height: 100% }`), so only the caps need removal.

## Changes (CSS only, single file)

File: `src/app/components/hand-detector/hand-detector.component.css`

1. In `.scene-shell` (around line 137): delete `max-height: 75vh;`. Keep `width: 100%`, `height: 100%`, `aspect-ratio: 16 / 9` (inert since both dimensions are explicitly set), borders, radius, and shadow unchanged.
2. In the `@media (max-width: 600px)` block (around line 189): delete `max-height: 60vh;` from the `.scene-shell` rule, keeping `border-radius: 8px;`.

## Why no TypeScript changes are needed

- `ThreeJsService.attachResizeObserver` (src/app/services/three-js.service.ts:175) observes the scene canvas and calls `resize(width, height)`, which updates `camera.aspect`, projection matrix, and `renderer.setSize` — the renderer follows the new height automatically.
- `HandVisualizationService.attach` (src/app/services/hand-visualization.service.ts:25-43) also uses a ResizeObserver for the hand-overlay canvas.
- Game physics use fixed world-unit wall bounds (SIDE_WALL_X, TOP_WALL_Y, etc.), so a taller viewport only changes the visible frustum; no physics constants need adjustment. Note: with a taller scene and fixed camera FOV, more vertical room becomes visible than the ball's Y bounds (±2.0) allow — acceptable per the chosen approach; no boundary changes requested.

## Validation

1. `npm start` (ng serve) and open the app.
2. Verify the scene extends from under the score header to the bottom of the window with no 75vh cutoff.
3. Resize the browser window / toggle sidebar: canvas and hand overlay track the new size without distortion.
4. Resize below 600px width: scene no longer capped at 60vh.
5. Start a round and throw the ball: hit detection and splats on the back wall still work.
6. Run `npm run build` to confirm no build errors.

## Out of scope

- Removing/repositioning the score header (user chose to keep it above the scene).
- Changing camera FOV, wall bounds, or target sizing.