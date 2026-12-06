import { atom } from 'jotai';

export interface SeedJoinProgress {
  phase: 'republishing' | 'verifying' | 'done';
  processed?: number;
  total?: number;
  unreadableOwnSessions?: number;
}

export const seedJoinProgressAtom = atom<SeedJoinProgress | null>(null);
