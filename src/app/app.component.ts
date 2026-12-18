import { Component, ViewChild } from '@angular/core';
import { HandDetectorComponent } from './components/hand-detector/hand-detector.component';
import { StartPopupComponent } from './components/start-popup/start-popup.component';
import { FireworksComponent } from './components/fireworks/fireworks.component';
import { AudioService } from './services/audio.service';
import { ScoreService } from './services/score.service';
import { ScoreEntry } from './models/score.types';

const READY_TITLE = 'Ready to Play?';
const READY_SUBTITLE = 'Enable the camera once, then start every round with your hand.';
const ENABLE_CAMERA_LABEL = 'Enable camera';

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [HandDetectorComponent, StartPopupComponent, FireworksComponent],
  template: `
    <app-start-popup
      [visible]="showPopup"
      [title]="popupTitle"
      [subtitle]="popupSubtitle"
      [showScore]="popupShowScore"
      [score]="popupScore"
      [buttonText]="popupButtonText"
      [buttonDisabled]="popupStarting"
      [gestureReady]="gestureReady"
      [gestureProgress]="gestureProgress"
      [error]="popupError"
      [showNameForm]="showNameForm"
      [playerName]="playerName"
      [showNewPlayer]="showNewPlayer"
      [leaderboard]="leaderboard"
      [highlight]="highlight"
      (start)="onStart()"
      (nameChange)="onNameChange($event)"
      (newPlayer)="onNewPlayer()"
    ></app-start-popup>

    <app-hand-detector
      #detector
      (gameOver)="onGameOver($event)"
      (gameWon)="onGameWon()"
      (playGesture)="onHandPlay()"
      (playGestureProgress)="onGestureProgress($event)"
      (startError)="onHandStartError($event)"
    ></app-hand-detector>

    <app-fireworks #fireworks></app-fireworks>
  `,
})
export class AppComponent {
  @ViewChild('detector') detector!: HandDetectorComponent;
  @ViewChild('fireworks') fireworks?: FireworksComponent;

  constructor(
    private readonly audio: AudioService,
    private readonly scores: ScoreService,
  ) {
    this.playerName = scores.getPlayerName();
    this.leaderboard = scores.top();
  }

  showPopup = true;
  popupTitle = READY_TITLE;
  popupSubtitle: string | undefined = READY_SUBTITLE;
  popupShowScore = false;
  popupScore = 0;
  popupButtonText = ENABLE_CAMERA_LABEL;
  popupStarting = false;
  gestureReady = false;
  gestureProgress = 0;
  popupError?: string;
  showNameForm = true;
  playerName = '';
  showNewPlayer = false;
  leaderboard: ScoreEntry[] = [];
  highlight: ScoreEntry | null = null;

  async onStart(): Promise<void> {
    if (this.popupStarting) return;
    // Synchronous user-gesture path: unlock speech before any await.
    this.audio.primeSpeech();
    this.popupError = undefined;
    if (this.showNameForm) {
      const trimmed = this.playerName.trim();
      if (!trimmed) {
        this.popupError = 'Enter a player name to start.';
        return;
      }
      this.scores.setPlayerName(trimmed);
      this.playerName = trimmed;
      this.showNameForm = false;
    }
    if (this.gestureReady || this.detector?.running) {
      this.beginRound();
      return;
    }

    this.popupStarting = true;
    this.popupButtonText = 'Enabling camera…';
    try {
      await this.detector?.armGestureStart();
      this.popupStarting = false;
      this.gestureReady = true;
      this.popupTitle = 'Aim to Start';
      this.popupSubtitle = 'Hold an open palm over the cyan target until the ring fills.';
      this.popupButtonText = 'Start now';
    } catch (error) {
      this.popupStarting = false;
      this.popupButtonText = ENABLE_CAMERA_LABEL;
      this.gestureReady = false;
      this.showNameForm = true;
      this.popupError =
        this.detector?.describeStartError(error) ??
        'Camera access was denied or unavailable. Check browser permissions and try again.';
    }
  }

  onNameChange(value: string): void {
    this.playerName = value;
  }

  onHandStartError(message: string): void {
    if (this.showPopup) {
      this.popupError = message;
    } else {
      console.error(message);
    }
  }

  onHandPlay(): void {
    if (this.gestureReady) this.beginRound();
  }

  onGestureProgress(progress: number): void {
    this.gestureProgress = progress;
  }

  private beginRound(): void {
    this.showPopup = false;
    this.gestureReady = false;
    this.gestureProgress = 0;
    this.showNewPlayer = false;
    this.highlight = null;
    this.detector?.startRound();
  }

  onGameOver(finalScore: number): void {
    this.audio.playGameOver();
    this.audio.speakGameOver(finalScore);
    const entry = this.showEndPopup(
      'Game Over',
      'Hold an open palm over the target to play again.',
      'Play Game',
      finalScore,
    );
    if (finalScore > 0 && this.scores.top(1)[0] === entry) {
      this.audio.playVictory();
      this.fireworks?.launch();
    }
  }

  /** Level 5 cleared: victory popup, fanfare, fireworks, and a leaderboard entry. */
  onGameWon(): void {
    const finalScore = this.detector?.score ?? 0;
    this.audio.playVictory();
    this.audio.speakWin(finalScore);
    this.fireworks?.launch();
    this.showEndPopup(
      'You Win!',
      'Hold an open palm over the target to replay from Level 1.',
      'Play Again',
      finalScore,
    );
  }

  /**
   * Shared end-of-round popup: records the score on the leaderboard, re-arms the
   * palm-gesture start, and reveals the popup. Returns the new leaderboard entry.
   */
  private showEndPopup(title: string, subtitle: string, buttonText: string, finalScore: number): ScoreEntry {
    const entry = this.scores.addScore(this.playerName || 'Player', finalScore);
    this.popupError = undefined;
    this.popupTitle = title;
    this.popupSubtitle = subtitle;
    this.popupShowScore = true;
    this.popupScore = finalScore;
    this.popupButtonText = buttonText;
    this.gestureReady = true;
    this.gestureProgress = 0;
    this.detector?.armGestureStart().catch(() => {
      this.gestureReady = false;
      this.gestureProgress = 0;
    });
    this.showNameForm = false;
    this.highlight = entry;
    this.leaderboard = this.scores.top();
    this.showNewPlayer = true;
    this.showPopup = true;
    return entry;
  }

  onNewPlayer(): void {
    this.detector?.disarmGestureStart();
    this.popupTitle = READY_TITLE;
    this.popupSubtitle = READY_SUBTITLE;
    this.popupShowScore = false;
    this.popupButtonText = this.detector?.running ? 'Start' : ENABLE_CAMERA_LABEL;
    this.popupError = undefined;
    this.showNameForm = true;
    this.playerName = '';
    this.highlight = null;
    this.showNewPlayer = false;
    this.gestureReady = false;
    this.gestureProgress = 0;
    this.showPopup = true;
  }
}
