# Score Table + Player Names

## Context

Angular 19 standalone app (hand-tracked splat game). `StartPopupComponent` is one component reused for both the initial popup and the game-over popup, driven entirely by `AppComponent` state (`showPopup`, `popupTitle`, `showScore`, `popupButtonText`, ...). `HandDetectorComponent` emits `gameOver(score)`; `AppComponent.onGameOver()` (src/app/app.component.ts:92) shows the game-over popup. `AudioService` already persists to localStorage with `try/catch` fallback to in-memory state — mirror that pattern. Storage key convention: `splat-game-*` (see audio.service.ts:11). No lint config or spec files exist; validation is `ng build` + manual browser test.

## Confirmed decisions

- Leaderboard (top 5) shown on **both** the initial start popup and the game-over popup; the entry from the round that just ended is highlighted.
- Player name is **required** to start a round. It is remembered across sessions and prefilled on next visit. On game over: "Play Game" replays as the same player; **"New Player"** clears the name field and re-shows the form.
- **Every** completed round is saved, including 0. Stored list sorted by score desc, ties broken by most recent first. Storage capped at top 50 entries.

## Tasks

### 1. Model — new `src/app/models/score.types.ts`

```ts
export interface ScoreEntry {
  name: string;
  score: number;
  date: string; // ISO timestamp
}
```

### 2. Service — new `src/app/services/score.service.ts`

`@Injectable({ providedIn: 'root' })`, no constructor deps.

- Keys: `splat-game-scores` (array of `ScoreEntry`), `splat-game-player` (string name).
- Load on construction with `try/catch` (JSON.parse + shape validation: skip malformed items); keep in-memory array as fallback when storage is unavailable (same comment style as audio.service.ts:146).
- API:
  - `readonly scores: Signal<ScoreEntry[]>` — current full list (sorted).
  - `top(limit = 5): ScoreEntry[]` — plain getter, computed from `scores()`.
  - `addScore(name: string, score: number): ScoreEntry` — normalizes name (trim, collapse whitespace, max 16 chars, fallback `'Player'` if empty after trim), pushes entry, sorts (score desc, then date desc), trims to 50, persists, returns the stored entry object (used for highlight identity).
  - `getPlayerName(): string` / `setPlayerName(name: string): void` — same try/catch persistence.
- No comments except where mirroring audio.service's "storage may be unavailable" rationale.

### 3. StartPopupComponent — `src/app/components/start-popup/`

**TS** — add inputs/outputs (keep existing ones):

- Inputs: `showNameForm = false`, `playerName = ''`, `showNewPlayer = false`, `leaderboard: ScoreEntry[] = []`, `highlight: ScoreEntry | null = null`.
- Outputs: `nameChange = new EventEmitter<string>()`, `newPlayer = new EventEmitter<void>()`.
- `onNameInput(event: Event)` → emit `(event.target as HTMLInputElement).value`.

**HTML** (start-popup.component.html):

- Name form, rendered when `showNameForm && !showScore && !gestureReady` (hide while the palm gesture is being armed so the card stays focused):
  - `<label>` "Player name" + `<input>` bound via `[value]="playerName"` + `(input)="onNameInput($event)"`, `maxlength="16"`, `autocomplete="off"`. Submit on Enter: wrap in `<form (submit)="$event.preventDefault(); onStart()">` so the existing start button/Enter path validates the name (validation lives in AppComponent).
- Leaderboard block, rendered when `leaderboard.length > 0`: heading "Top Scores", ordered list of rows `rank · name · score`; row gets `class="highlight"` when `entry === highlight`. Rendered on both initial (`!showScore`) and game-over (`showScore`) states — place it below how-to/final-score and above the actions. Empty-state note ("No scores yet — be the first") only when `!showScore`.
- Actions row: existing `.btn-start` unchanged; add secondary `.btn-secondary` "New Player" button `(click)="newPlayer.emit()"` shown only when `showNewPlayer`.

**CSS** (start-popup.component.css) — match existing neon/Bungee aesthetic:

- `.name-field`: dark input (`#151b32` bg, `rgba(99,247,222,.26)` border, focus glow `#55f7de`), Bungee-ish label in `#9ba6c5`, small font like `.lead`.
- `.leaderboard`: compact table/list, `#d9ff50` score column, rank in `#55f7de`; `.highlight` row gets `#55f7de` background tint + left border.
- `.btn-secondary`: outline variant of `.btn-start` (transparent bg, `#55f7de` border/text, hover fills), placed with a gap in `.actions`.
- Keep popup `max-width: 440px` working — leaderboard rows truncate long names (`text-overflow: ellipsis`).

### 4. AppComponent — `src/app/app.component.ts`

- Inject `ScoreService`. New state: `playerName = ''`, `showNameForm`, `leaderboard` (expose `scores.top()` via getter or field refreshed on change), `highlight: ScoreEntry | null = null`.
- Constructor: `this.playerName = scores.getPlayerName()`; refresh leaderboard.
- Template bindings: pass `showNameForm`, `playerName`, `leaderboard`, `highlight`, `showNewPlayer`; wire `(nameChange)`, `(newPlayer)`.
- `onStart()` changes:
  - If `showNameForm`: trim name; if empty → `popupError = 'Enter a player name to start.'` and return. Else `scores.setPlayerName(trimmed)`, `this.playerName = trimmed`, `showNameForm = false`.
  - Rest of existing flow unchanged (gesture arming / beginRound).
  - Button text: when camera already running (`detector?.running`, e.g. after New Player post-game-over), set `popupButtonText = 'Start'` instead of 'Enable camera' — minor, keep logic simple.
- `onGameOver(finalScore)`: after existing setup, `this.highlight = scores.addScore(this.playerName || 'Player', finalScore)`, refresh leaderboard, set `showNewPlayer = true`, `showNameForm = false`.
- `onNewPlayer()`: reset to initial state — `popupTitle = 'Ready to Play?'`, initial subtitle, `popupShowScore = false`, `popupButtonText = 'Enable camera'` (or 'Start' if detector running), `showNameForm = true`, `playerName = ''`, `highlight = null`, `showNewPlayer = false`, `gestureReady = false`, `gestureProgress = 0`, `showPopup = true` (already true). Do **not** stop the camera — matches the one-click-replay design (camera stays live, commit 4d649d1).
- Also reset `showNewPlayer = false` / `highlight = null` in `beginRound()` so they never leak into the next game-over.

## Data flow summary

`onGameOver(score)` → `ScoreService.addScore(name, score)` → signal updates → `AppComponent` passes fresh `leaderboard` + `highlight` into popup → popup re-renders. Name: input → `nameChange` → `AppComponent.playerName` → validated on start → `ScoreService.setPlayerName` → prefilled next session.

## Failure modes / edge cases

- localStorage unavailable or corrupted → try/catch, in-memory fallback (same as AudioService); game never blocks on storage.
- Name with only whitespace → treated as empty → validation error.
- Two players with identical name+score → both stored; highlight uses object identity of the returned entry, so only the new one highlights.
- Game over with score 0 → stored per decision; appears in table only if fewer than 5 higher scores exist.
- Popup resize on small screens: leaderboard + form must fit inside `max-width: 440px` card; test at 375px width.

## Validation

1. `npm run build` (typecheck + bundle) — must pass with no errors.
2. Manual (`npm start`):
   - Initial popup shows name form + leaderboard empty-state; start blocked with error when name empty.
   - Play a round, game over → final score, leaderboard shows entry highlighted, "Play Game" + "New Player" buttons.
   - "Play Game" → round restarts immediately as same player (no gesture re-arm, camera stays live).
   - "New Player" → form re-shown, field cleared; entering a new name and starting works; old entry remains in table.
   - Reload page → name prefilled, scores persisted (verify `localStorage['splat-game-scores']`).
   - Clear localStorage → empty-state renders, no console errors.

## Out of scope

- Score reset/clear button, per-player history, dates shown in table, analytics, i18n.