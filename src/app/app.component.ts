import { Component, ViewChild } from '@angular/core';
import { HandDetectorComponent } from './components/hand-detector/hand-detector.component';
import { StartPopupComponent } from './components/start-popup/start-popup.component';

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [HandDetectorComponent, StartPopupComponent],
  template: `
    <app-start-popup [visible]="showPopup" (start)="onStart()"></app-start-popup>
    <app-hand-detector #detector></app-hand-detector>
  `,
})
export class AppComponent {
  @ViewChild('detector') detector!: HandDetectorComponent;

  showPopup = true;

  async onStart(): Promise<void> {
    this.showPopup = false;
    // Give template a tick before calling start
    await Promise.resolve();
    this.detector?.start();
  }
}
