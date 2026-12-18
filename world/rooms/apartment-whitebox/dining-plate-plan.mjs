import { walnutFurniture } from './walnut-plan.mjs';

const anchor = (id, position, yaw = 0) => ({ id, position, yaw });
const [, tableX, tableZ, , , tableHeight] = walnutFurniture.find(([id]) => id === 'dining-table');
const [, islandX, islandZ, , , islandHeight] = walnutFurniture.find(([id]) => id === 'kitchen-island');
const [, counterX, counterZ, , , counterHeight] = walnutFurniture.find(([id]) => id === 'kitchen-counter');
const round = (value) => Math.round(value * 1000) / 1000;
const rackX = round(islandX - 0.96);
const rackZ = round(islandZ - 0.32);

export const plateRack = {
  node: 'dining-plate-rack',
  origin: [rackX, islandHeight, rackZ],
  stand: anchor('dining-rack-stand', [rackX, 0, 4.38], Math.PI),
};
export const plateReach = 0.58;
export const diningPlates = walnutFurniture.filter(([id]) => id.startsWith('dining-chair-')).map(([chair, x, z], rackIndex) => {
  const number = Number(chair.split('-').at(-1));
  const end = x < tableX ? -1 : 1;
  const side = z < tableZ ? -1 : 1;
  const approachYaw = end * Math.PI / 2;
  const tablePlateZ = round(tableZ + side * 0.31);
  return {
    id: `dining-plate-${number}`, number, chair, setting: `dining-setting-${number - 1}`,
    rack: anchor(`dining-rack-plate-${number}`, [rackX, round(islandHeight + 0.043 + (3 - rackIndex) * 0.019), rackZ], plateRack.stand.yaw),
    table: anchor(`dining-table-plate-${number}`, [round(tableX + end * 0.55), tableHeight, tablePlateZ], approachYaw),
    sink: anchor(`dining-sink-plate-${number}`, [round(counterX - 0.06), round(counterHeight + 0.001 + rackIndex * 0.019), round(counterZ - 0.28)], -Math.PI / 2),
    stand: anchor(`dining-plate-stand-${number}`, [end < 0 ? 13.63 : 16.28, 0, tablePlateZ], approachYaw),
    seat: anchor(`dining-seat-${number}`, [round(x), 0.481, round(z - side * 0.013)], side < 0 ? Math.PI : 0),
  };
});

export const plateGrip = {
  // Offsets are relative to the level plate with its origin at the support surface.
  left: anchor('grip-left', [-0.113, 0.024, 0], -Math.PI / 2),
  right: anchor('grip-right', [0.113, 0.024, 0], Math.PI / 2),
};

export const plateMoves = {
  'plate.take': { from: 'rack', to: 'carried', commitEvent: 'plate.grasped', reason: '先空出手，再取餐架顶层的餐盘' },
  'plate.place': { from: 'carried', to: 'table', commitEvent: 'plate.released', reason: '先从餐架取一只盘子' },
  'plate.return': { from: 'carried', to: 'rack', commitEvent: 'plate.released', reason: '先从餐架取一只盘子' },
};

export const plateLocationsAt = (location) => Object.fromEntries(diningPlates.map(({ id }) => [id, location]));

export function plateAt(locations, location) {
  return diningPlates.find(({ id }) => locations[id] === location);
}

export function resolvePlateMove(locations, move, plateId) {
  const plate = plateAt(locations, move.from);
  if (!plate || (plateId !== undefined && plateId !== plate.id)) return null;
  if (move.to === 'carried' && plateAt(locations, 'carried')) return null;
  return plate;
}
