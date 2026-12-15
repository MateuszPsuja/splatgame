import { CommonModule } from '@angular/common';
import { Component, EventEmitter, Input, Output } from '@angular/core';

@Component({
  selector: 'app-start-popup',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './start-popup.component.html',
  styleUrls: ['./start-popup.component.css']
})
export class StartPopupComponent {
  @Input() visible = true;
  // Reusable title/subtitle and score display for both initial and game-over popups
  @Input() title = 'Ready to Play?';
  @Input() subtitle?: string;
  @Input() showScore = false;
  @Input() score = 0;
  @Input() buttonText = 'Play';
  @Input() gestureReady = false;
  @Input() gestureProgress = 0;
  @Input() error?: string;

  @Output() start = new EventEmitter<void>();

  onStart() {
    this.start.emit();
  }
}
