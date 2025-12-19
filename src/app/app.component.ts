import { Component } from '@angular/core';
import { HandDetectorComponent } from './components/hand-detector/hand-detector.component';

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [HandDetectorComponent],
  template: `
    <app-hand-detector />
  `,
})
export class AppComponent {}
