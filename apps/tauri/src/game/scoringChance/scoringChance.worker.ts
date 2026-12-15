// The search runs here so the game never waits for it. Only the chance goes back: never the plan behind it.
import { recoverChance, scoringChance, type EnginePosition } from './engine';

self.onmessage = (event: MessageEvent<{ id: number; position: EnginePosition; maxMs: number; goal: 'score' | 'recover' }>) => {
  const { id, position, maxMs, goal } = event.data;
  let chance: number | null = null;
  try { chance = (goal === 'recover' ? recoverChance : scoringChance)(position, { maxMs }).chance; } catch { /* no number: the view says so */ }
  self.postMessage({ id, chance });
};
