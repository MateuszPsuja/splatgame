export interface LevelDef {
  id: number;            // 1..5
  label: string;         // "Level 1"
  targetCount: number;
  motion: 'static' | 'drift' | 'orbit';
  fade: boolean;         // targets blink on/off
  hitsToPass: number;    // 3
}

export const LEVELS: LevelDef[] = [
  { id: 1, label: 'Level 1', targetCount: 1, motion: 'static', fade: false, hitsToPass: 3 },
  { id: 2, label: 'Level 2', targetCount: 2, motion: 'static', fade: false, hitsToPass: 3 },
  { id: 3, label: 'Level 3', targetCount: 2, motion: 'drift', fade: false, hitsToPass: 3 },
  { id: 4, label: 'Level 4', targetCount: 3, motion: 'static', fade: true, hitsToPass: 3 },
  { id: 5, label: 'Level 5', targetCount: 3, motion: 'orbit', fade: true, hitsToPass: 3 },
];