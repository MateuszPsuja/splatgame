# Win Screen: Speak the Final Score

## Context

The game has two end-of-run popups (same `app-start-popup` component):

- **Loss** (`onGameOver`, src/app/app.component.ts:144): title "Game Over", voice says "Game over, X points".
- **Win** (`onGameWon`, src/app/app.component.ts:173): title "You Win!", voice says only "You win!" — the score is shown on screen but not spoken.

Decision (confirmed with user): keep both screens as-is; make the win voice announce the score, matching the loss voice pattern.

## Changes

1. **src/app/services/audio.service.ts** — `speakWin()` (line 184):
   - Change signature to `speakWin(score: number): void`.
   - Speak `` `You win, ${score} ${score === 1 ? 'point' : 'points'}` `` (mirror the singular/plural handling in `speakGameOver`, line 188).
   - Keep rate `1.0`.

2. **src/app/app.component.ts** — `onGameWon()` (line 177):
   - Change `this.audio.speakWin()` to `this.audio.speakWin(finalScore)`.
   - `finalScore` is already computed on line 174 (`this.detector?.score ?? 0`).

Only one caller of `speakWin` exists (verified via grep), so no other call sites to update.

## Out of Scope

- No changes to titles, subtitles, popups, leaderboard, fireworks, or sounds.
- No changes to the loss path.

## Risks

- Minimal: signature change with a single caller; speech text is a template string. Speech degrades silently if `speechSynthesis` is unavailable (existing `speak()` guard).

## Validation

1. Run the app (`npm start`), enable camera, clear Level 5 (or trigger `onGameWon`) and confirm the voice says "You win, N points" and the popup still shows "You Win!" with the final score.
2. Confirm a 1-point win says "You win, 1 point" (singular).
3. Confirm the loss path still says "Game over, N points" and is unchanged.
4. Run `npx ng build` (or the project's build/lint script) to confirm no type errors.