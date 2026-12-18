export interface LevelDef {
  id: number;            // 1..5
  label: string;         // "Level 1"
  motion: 'static' | 'drift' | 'orbit';
  hitsToPass: number;    // 3
}

export const LEVELS: LevelDef[] = [
  { id: 1, label: 'Level 1', motion: 'static', hitsToPass: 3 },
  { id: 2, label: 'Level 2', motion: 'static', hitsToPass: 3 },
  { id: 3, label: 'Level 3', motion: 'drift', hitsToPass: 3 },
  { id: 4, label: 'Level 4', motion: 'static', hitsToPass: 3 },
  { id: 5, label: 'Level 5', motion: 'orbit', hitsToPass: 3 },
];