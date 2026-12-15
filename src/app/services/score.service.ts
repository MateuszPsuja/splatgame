import { Injectable, Signal, signal } from '@angular/core';
import { ScoreEntry } from '../models/score.types';

@Injectable({ providedIn: 'root' })
export class ScoreService {
  private readonly scoresKey = 'splat-game-scores';
  private readonly playerKey = 'splat-game-player';
  private readonly maxEntries = 50;

  private readonly scoresState = signal<ScoreEntry[]>([]);
  private playerNameValue = '';

  readonly scores: Signal<ScoreEntry[]> = this.scoresState.asReadonly();

  constructor() {
    this.restoreScores();
    this.restorePlayerName();
  }

  top(limit = 5): ScoreEntry[] {
    return this.scoresState().slice(0, limit);
  }

  addScore(name: string, score: number): ScoreEntry {
    const entry: ScoreEntry = {
      name: this.normalizeName(name),
      score,
      date: new Date().toISOString(),
    };

    const next = [...this.scoresState(), entry];
    next.sort((a, b) => b.score - a.score || b.date.localeCompare(a.date));
    const trimmed = next.slice(0, this.maxEntries);
    this.scoresState.set(trimmed);
    this.saveScores(trimmed);
    return entry;
  }

  getPlayerName(): string {
    return this.playerNameValue;
  }

  setPlayerName(name: string): void {
    this.playerNameValue = name;
    try {
      localStorage.setItem(this.playerKey, name);
    } catch {
      // Keep the current in-memory name when persistence is unavailable.
    }
  }

  private normalizeName(name: string): string {
    return name.trim().replace(/\s+/g, ' ').slice(0, 16) || 'Player';
  }

  private restoreScores(): void {
    try {
      const stored = localStorage.getItem(this.scoresKey);
      if (!stored) return;
      const parsed: unknown = JSON.parse(stored);
      if (!Array.isArray(parsed)) return;
      const entries = parsed.filter((item): item is ScoreEntry => {
        const candidate = item as Partial<ScoreEntry> | null;
        return (
          typeof candidate === 'object' &&
          candidate !== null &&
          typeof candidate.name === 'string' &&
          typeof candidate.score === 'number' &&
          typeof candidate.date === 'string'
        );
      });
      entries.sort((a, b) => b.score - a.score || b.date.localeCompare(a.date));
      this.scoresState.set(entries);
    } catch {
      // Scores are optional; storage may be unavailable in private contexts.
    }
  }

  private saveScores(entries: ScoreEntry[]): void {
    try {
      localStorage.setItem(this.scoresKey, JSON.stringify(entries));
    } catch {
      // Keep the current in-memory scores when persistence is unavailable.
    }
  }

  private restorePlayerName(): void {
    try {
      this.playerNameValue = localStorage.getItem(this.playerKey) ?? '';
    } catch {
      // Player name is optional; storage may be unavailable in private contexts.
    }
  }
}