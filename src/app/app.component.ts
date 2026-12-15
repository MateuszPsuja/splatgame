import { Component, ViewChild } from '@angular/core';
import { HandDetectorComponent } from './components/hand-detector/hand-detector.component';
import { StartPopupComponent } from './components/start-popup/start-popup.component';
import { AudioService } from './services/audio.service';

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [HandDetectorComponent, StartPopupComponent],
  template: `
    <app-start-popup
      [visible]="showPopup"
      [title]="popupTitle"
      [subtitle]="popupSubtitle"
      [showScore]="popupShowScore"
      [score]="popupScore"
      [buttonText]="popupButtonText"
      [gestureReady]="gestureReady"
      [gestureProgress]="gestureProgress"
      [error]="popupError"
      (start)="onStart()"
    ></app-start-popup>

    <app-hand-detector
      #detector
      (gameOver)="onGameOver($event)"
      (playGesture)="onHandPlay()"
      (playGestureProgress)="onGestureProgress($event)"
      (startError)="onHandStartError($event)"
    ></app-hand-detector>
  `,
})
export class AppComponent {
  @ViewChild('detector') detector!: HandDetectorComponent;

  constructor(private readonly audio: AudioService) {}

  showPopup = true;
  popupTitle = 'Ready to Play?';
  popupSubtitle: string | undefined = 'Enable the camera once, then start every round with your hand.';
  popupShowScore = false;
  popupScore = 0;
  popupButtonText = 'Enable camera';
  gestureReady = false;
  gestureProgress = 0;
  popupError?: string;

  async onStart(): Promise<void> {
    this.popupError = undefined;
    if (this.gestureReady || this.detector?.running) {
      this.beginRound();
      return;
    }

    try {
      await this.detector?.armGestureStart();
      this.gestureReady = true;
      this.popupTitle = 'Aim to Start';
      this.popupSubtitle = 'Hold an open palm over the cyan target until the ring fills.';
      this.popupButtonText = 'Start now';
    } catch (error) {
      this.gestureReady = false;
      this.popupError =
        this.detector?.describeStartError(error) ??
        'Camera access was denied or unavailable. Check browser permissions and try again.';
    }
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
    this.detector?.startRound();
  }

  onGameOver(finalScore: number): void {
    this.audio.playGameOver();
    this.popupError = undefined;
    this.popupTitle = 'Game Over';
    this.popupSubtitle = undefined;
    this.popupShowScore = true;
    this.popupScore = finalScore;
    this.popupButtonText = 'Play Game';
    this.gestureReady = false;
    this.gestureProgress = 0;
    this.showPopup = true;
  }
}
