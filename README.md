# Splat Game Hand Detection (Angular + MediaPipe + Three.js)

Angular 19 standalone app scaffold for real-time hand tracking using MediaPipe Hand Landmarker, with 2D canvas overlay and a placeholder Three.js renderer for future 3D work.

## Quick start
1. Install deps: `npm install`
2. Run dev server: `npm run start`
3. Open `http://localhost:4200` and allow camera access.

## Structure
- `src/app/components/hand-detector` – container/presentation component, start/stop controls, metrics display
- `src/app/services/camera.service.ts` – `getUserMedia` lifecycle, permission handling
- `src/app/services/mediapipe.service.ts` – lazy-loads `@mediapipe/tasks-vision`, runs `HandLandmarker`
- `src/app/services/hand-visualization.service.ts` – Canvas2D skeleton + joints renderer
- `src/app/services/three-js.service.ts` – basic Three.js scene/renderer bootstrap (placeholder for 3D hand)
- `src/app/models/hand-detection.types.ts` – shared types and metrics

## Notes
- Uses requestAnimationFrame loop for ~30 FPS; metrics are estimated from frame deltas.
- Skeleton colors: left hand teal, right hand violet; joints red.
- Canvas is sized to the video element and scaled for devicePixelRatio.
- MediaPipe model is fetched from the hosted float16 task file; update `MODEL_PATH` if you want local assets.

## Future TODOs
- Add UI for camera selection and resolution presets.
- Add confidence-driven styling (opacity/size) per landmark.
- Wire Three.js service to render a 3D hand mesh from landmarks.
- Add unit tests and e2e flow once build tooling is wired up locally.
