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
  @Output() start = new EventEmitter<void>();

  onStart() {
    this.start.emit();
  }
}
