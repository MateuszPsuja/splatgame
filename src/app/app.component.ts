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
      (start)="onStart()"
    ></app-start-popup>

    <app-hand-detector #detector (gameOver)="onGameOver($event)"></app-hand-detector>
  `,
})
export class AppComponent {
  @ViewChild('detector') detector!: HandDetectorComponent;

  constructor(private readonly audio: AudioService) {}

  showPopup = true;
  popupTitle = 'Ready to Play?';
  popupSubtitle: string | undefined = 'Hold an open palm to the camera and keep it centered.';
  popupShowScore = false;
  popupScore = 0;
  popupButtonText = 'Play';

  async onStart(): Promise<void> {
    // Hide popup, reset detector state and start the game
    this.showPopup = false;
    // Reset detector state (score/misses) before starting
    this.detector?.resetGame();
    // Give template a tick before calling start
    await Promise.resolve();
    this.detector?.start();
  }

  onGameOver(finalScore: number): void {
    this.audio.playGameOver();
    this.popupTitle = 'Game Over';
    this.popupSubtitle = undefined;
    this.popupShowScore = true;
    this.popupScore = finalScore;
    this.popupButtonText = 'Play Again';
    this.showPopup = true;
  }
}
