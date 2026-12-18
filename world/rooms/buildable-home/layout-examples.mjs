import { newHome, propose, proposeExpansion } from './home-state.mjs';

const modernExample = (style) => [
  [`table-${style}`, 4.75, -.15], [`chairs-${style}`], ['tableware'], [`pendant-${style}`],
  ['display', 4.00, -1.47],
];

export const examples = {
  studio: [
    ['single', -1.25, -.70], ['pillow', 'center'], ['blanket', 'right'],
    ['table', .85, .20, 1], ['chairs'], ['tableware'],
    ['lamp', 1.60, -1.15, 1], ['console', -1.10, 1.55, 2],
  ],
  work: [
    ['table', .25, .20], ['chairs'], ['tableware'],
    ['desk', .85, -1.60], ['console', -1.25, 1.70, 2],
  ],
  bedroom: [
    ['double', -.50, -.70], ['pillow', 'center'], ['blanket', 'right'],
    ['lamp', 1.45, -1, 2], ['console', -1.40, 1.55, 2],
  ],
  warm: modernExample('warm'),
  urban: modernExample('urban'),
};

export function createLayoutExample(key, bounds, player) {
  let state = newHome();
  if (key === 'warm' || key === 'urban') state = proposeExpansion(state, bounds, player).next;
  for (const [id, x, z, turn = 0] of examples[key] ?? []) {
    const pose = typeof x === 'number' ? { x, z, turn } : x;
    const result = propose(state, id, pose, bounds, player);
    if (result.reason) throw new Error(`Layout example ${key}, ${id}: ${result.reason}`);
    state = result.next;
  }
  return state;
}
