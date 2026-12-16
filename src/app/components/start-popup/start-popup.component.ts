import { CommonModule } from '@angular/common';
import { Component, EventEmitter, Input, Output } from '@angular/core';
import { ScoreEntry } from '../../models/score.types';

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
  @Input() buttonDisabled = false;
  @Input() gestureReady = false;
  @Input() gestureProgress = 0;
  @Input() error?: string;
  @Input() showNameForm = false;
  @Input() playerName = '';
  @Input() showNewPlayer = false;
  @Input() leaderboard: ScoreEntry[] = [];
  @Input() highlight: ScoreEntry | null = null;

  @Output() start = new EventEmitter<void>();
  @Output() nameChange = new EventEmitter<string>();
  @Output() newPlayer = new EventEmitter<void>();

  onStart() {
    this.start.emit();
  }

  onNameInput(event: Event) {
    this.nameChange.emit((event.target as HTMLInputElement).value);
  }
}
