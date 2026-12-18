import { additionalFurniture } from './furnished-plan.mjs';
import { collisionBoxes, furniture } from './plan.mjs';

const removed = new Set(['living-sofa', 'living-coffee-table', 'living-media-console']);
export const rollingDisplay = {
  name: 'rolling-display',
  parking: [7.36, 3.54],
  presentation: [10.47, 4.15],
  footprint: [1.18, 0.56],
  dock: { name: 'display-dock', center: [6.57, 3.54], footprint: [0.50, 0.60], height: 0.48 },
};
export const walnutFurniture = [
  ...[...furniture, ...additionalFurniture].filter(([id]) => !removed.has(id)).map((item) => {
    const [id, x, z, ...dimensions] = item;
    if (id === 'living-armchair') return [id, 7.38, 1.61, ...dimensions];
    if (id === 'living-window-plant') return [id, 6.64, 0.55, ...dimensions];
    if (id.startsWith('dining-')) return [id, x - 0.44, z + 0.64, ...dimensions];
    if (id.startsWith('study-chair-')) return [id, x, z, 0.56, 0.56, 1.00, 'chair'];
    return item;
  }),
  ['window-side-table', 8.17, 1.42, 0.38, 0.38, 0.47, 'side-table'],
  ['study-drawers-a', 17.82, 9.54, 0.72, 0.36, 0.605, 'desk-drawers'],
  ['study-drawers-b', 17.82, 12.96, 0.72, 0.36, 0.605, 'desk-drawers'],
  ['kitchen-fridge', 17.97, 3.57, 0.70, 0.64, 2.02, 'fridge'],
  [rollingDisplay.dock.name, ...rollingDisplay.dock.center, ...rollingDisplay.dock.footprint, rollingDisplay.dock.height, 'display-dock'],
  [rollingDisplay.name, ...rollingDisplay.parking, ...rollingDisplay.footprint, 1.77, 'rolling-display'],
];
export const walnutStaticCollisions = collisionBoxes(walnutFurniture.filter(([id]) => id !== rollingDisplay.name));
export const walnutCollisions = [...walnutStaticCollisions, [...rollingDisplay.parking, ...rollingDisplay.footprint]];
