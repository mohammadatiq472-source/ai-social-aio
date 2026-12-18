// Coordinates are metres. +X is east, +Z is south; floor level is Y=0.
export const width = 18.5;
export const depth = 13.5;
export const hallDepth = 2.7;
export const ceiling = 2.9;
export const wallWidth = 0.16;
export const playerRadius = 0.23;
export const spawn = { x: 8.3, z: 15.45, yaw: 0 };
export const openFrontDoor = [9.08, 12.84, 0.065, 1.28];

export const rooms = [
  { id: 'elevator', name: '电梯厅', bounds: [6.9, 13.5, 9.7, 16.2], point: [8.3, 15.2], note: '出电梯后向前，穿过入户大门。' },
  { id: 'entry', name: '玄关', bounds: [6.9, 9, 9.7, 13.5], point: [8.3, 11.0], note: '门内留出换鞋和转身空间，正前方通往公共区。' },
  { id: 'living', name: '客厅', bounds: [6.2, 0, 12, 5.5], point: [9.05, 4.65], note: '主会客区。落地窗前和沙发旁各预留一个站位。' },
  { id: 'dining', name: '餐厅', bounds: [12, 0, 18.5, 3.65], point: [13.5, 2.85], note: '餐桌与客厅、开放厨房相通。' },
  { id: 'kitchen', name: '开放厨房', bounds: [12, 3.65, 18.5, 7.3], point: [13.4, 6.2], note: '岛台与靠墙橱柜各一组，岛台一侧可站人。' },
  { id: 'corridor', name: '走廊', bounds: [0, 7.3, 18.5, 9], point: [8.3, 8.2], note: '沿东西向连接卧室、次卫、健身房和书房。' },
  { id: 'primary', name: '主卧', bounds: [0, 0, 6.2, 4.55], point: [4.7, 3.2], note: '双人床两侧都留通道，床尾留出活动和取景空间。' },
  { id: 'ensuite', name: '主卧独卫', bounds: [0, 4.55, 4, 7.3], point: [2.5, 5.4], note: '从主卧进，放下双台盆、浴缸和独立淋浴区。' },
  { id: 'bed-a', name: '次卧 A', bounds: [0, 9, 3.45, 13.5], point: [2.35, 10.0], note: '预留床、衣柜及窗边通道。' },
  { id: 'bed-b', name: '次卧 B', bounds: [3.45, 9, 6.9, 13.5], point: [5.8, 10.0], note: '预留床、衣柜及窗边通道。' },
  { id: 'bath-a', name: '次卫 A', bounds: [9.7, 9, 11.95, 13.5], point: [10.78, 10.1], note: '走廊直接进入，供次卧和公共区使用。' },
  { id: 'gym', name: '健身房', bounds: [11.95, 9, 14.6, 13.5], point: [13.4, 10.0], note: '跑步机和训练凳靠边，中间可站人和转身。' },
  { id: 'study', name: '书房', bounds: [14.6, 9, 18.5, 13.5], point: [15.15, 11.3], note: '加大双人工位，4 米长桌，两张椅后均留退让空间。' },
];

// Each run is [axis, fixed coordinate, start, end, openings]. Openings are
// [start, end, kind, id] in the same axis coordinates.
export const walls = [
  ['x', 0, 0, width, [[0.85, 4.05, 'window'], [6.8, 11.5, 'window'], [12.45, 17.85, 'window']]],
  ['x', 13.5, 0, width, [[0.6, 2.7, 'window'], [4, 6.3, 'window'], [7.48, 9.12, 'door', 'front-door'], [10.52, 11.44, 'window'], [12.45, 14.04, 'window'], [15.2, 17.96, 'window']]],
  ['z', 0, 0, depth, []],
  ['z', 18.5, 0, depth, [[1.2, 3.25, 'window'], [10.1, 12.85, 'window']]],
  ['z', 6.2, 0, 7.3, []],
  ['x', 4.55, 0, 4, [[2.2, 3.34, 'door', 'ensuite-door']]],
  ['z', 4, 4.55, 7.3, []],
  ['x', 7.3, 0, 6.2, [[4.43, 5.77, 'door', 'primary-door']]],
  ['x', 9, 0, width, [[1.95, 3.09, 'door', 'bed-a-door'], [5.23, 6.39, 'door', 'bed-b-door'], [7.42, 9.16, 'door', 'entry-opening'], [10.22, 11.36, 'door', 'bath-door'], [12.95, 14.09, 'door', 'gym-door'], [15.6, 16.86, 'door', 'study-door']]],
  ...[3.45, 6.9, 9.7, 11.95, 14.6].map((x) => ['z', x, 9, 13.5, []]),
  ['z', 6.9, 13.5, 16.2, []],
  ['z', 9.7, 13.5, 16.2, []],
  ['x', 16.2, 6.9, 9.7, []],
];

// Footprints [id, centre X, centre Z, width, depth, height, type].
export const furniture = [
  ['living-sofa', 8, 2.65, 0.95, 3.05, 0.83, 'sofa'],
  ['living-coffee-table', 9.72, 2.65, 0.73, 1.38, 0.36, 'table'],
  ['living-media-console', 11.33, 2.65, 0.4, 2.03, 0.58, 'cabinet'],
  ['living-armchair', 10.62, 4.45, 0.82, 0.84, 0.79, 'chair'],
  ['dining-table', 15.4, 1.72, 2.07, 1.05, 0.76, 'table'],
  ...[14.72, 16.08].flatMap((x, i) => [
    [`dining-chair-${i + 1}`, x, 0.82, 0.49, 0.48, 0.87, 'chair'],
    [`dining-chair-${i + 3}`, x, 2.58, 0.49, 0.48, 0.87, 'chair'],
  ]),
  ['kitchen-island', 15.92, 5.49, 2.45, 1.01, 0.95, 'cabinet'],
  ['kitchen-counter', 18.02, 5.62, 0.69, 2.95, 0.92, 'cabinet'],
  ['primary-bed', 2.65, 1.68, 2.15, 2.32, 0.64, 'bed'],
  ['primary-nightstand-l', 1.2, 0.98, 0.59, 0.62, 0.54, 'cabinet'],
  ['primary-nightstand-r', 4.13, 0.98, 0.59, 0.62, 0.54, 'cabinet'],
  ['primary-wardrobe', 5.77, 1.97, 0.55, 2.6, 2.16, 'cabinet'],
  ['primary-tub', 0.58, 5.86, 0.79, 1.76, 0.58, 'tub'],
  ['primary-double-vanity', 1.98, 6.93, 1.66, 0.46, 0.86, 'vanity'],
  ['primary-shower', 3.4, 6.55, 0.98, 1.15, 0.045, 'shower'],
  ['primary-toilet', 1.41, 5.02, 0.48, 0.71, 0.44, 'toilet'],
  ['bed-a-bed', 0.91, 11.94, 1.36, 2.14, 0.56, 'bed'],
  ['bed-a-wardrobe', 0.49, 9.89, 0.66, 1.15, 1.94, 'cabinet'],
  ['bed-b-bed', 4.42, 11.94, 1.36, 2.14, 0.56, 'bed'],
  ['bed-b-wardrobe', 3.93, 9.89, 0.66, 1.15, 1.94, 'cabinet'],
  ['entry-cabinet', 7.32, 12.06, 0.51, 2.32, 0.9, 'cabinet'],
  ['bath-vanity', 11.62, 10.04, 0.43, 1.05, 0.86, 'cabinet'],
  ['bath-toilet', 10.43, 11.52, 0.46, 0.67, 0.44, 'toilet'],
  ['bath-shower', 10.83, 12.71, 1.8, 1.13, 0.045, 'shower'],
  ['gym-treadmill', 12.57, 11.6, 0.77, 1.96, 0.24, 'treadmill'],
  ['gym-bench', 14.12, 12.1, 0.57, 1.44, 0.51, 'bench'],
  ['study-double-desk', 17.83, 11.25, 0.91, 4, 0.75, 'desk'],
  ['study-chair-a', 16.98, 10.25, 0.53, 0.59, 0.94, 'chair'],
  ['study-chair-b', 16.98, 12.16, 0.53, 0.59, 0.94, 'chair'],
  ['study-bookshelf', 15.2, 12.77, 0.56, 1.15, 2.02, 'cabinet'],
];

export const markers = [
  ['spawn-elevator', spawn.x, spawn.z, 0],
  ['entry-inside', 8.3, 12.95, 0],
  ['npc-living-window', 9.9, 0.95, Math.PI],
  ['npc-kitchen', 14.0, 5.45, -Math.PI / 2],
  ['npc-study', 16.02, 11.43, -Math.PI / 2],
  ['dialogue-living-camera', 11.15, 5.15, 0.45],
  ['dialogue-living-target', 9.1, 2.4, 0],
];

export const area = ({ bounds: [x1, z1, x2, z2] }) => (x2 - x1) * (z2 - z1);

export function wallBox(axis, fixed, a, b, bottom, top) {
  const span = b - a;
  const mid = (a + b) / 2;
  return axis === 'x'
    ? [mid, fixed, span, wallWidth, bottom, top]
    : [fixed, mid, wallWidth, span, bottom, top];
}

export function buildWallParts() {
  const parts = [];
  const openings = [];
  for (const [axis, fixed, start, end, gaps] of walls) {
    let cursor = start;
    const solid = (a, b, bottom = 0, top = ceiling) => {
      if (b > a) parts.push(wallBox(axis, fixed, a, b, bottom, top));
    };
    for (const [a, b, kind, id] of gaps) {
      solid(cursor, a);
      const top = kind === 'window' ? 2.72 : 2.25;
      const bottom = kind === 'window' ? 0.14 : 0;
      if (bottom) solid(a, b, 0, bottom);
      solid(a, b, top, ceiling);
      openings.push({ axis, fixed, a, b, bottom, top, kind, id });
      cursor = b;
    }
    solid(cursor, end);
  }
  return { parts, openings };
}

export function collisionBoxes(items = furniture) {
  const { parts, openings } = buildWallParts();
  return [
    ...parts.filter((part) => part[4] < 1.63).map((part) => part.slice(0, 4)),
    ...openings.filter(({ kind }) => kind === 'window')
      .map(({ axis, fixed, a, b }) => wallBox(axis, fixed, a, b, 0, ceiling).slice(0, 4)),
    ...items.filter((item) => item[5] >= 0.2).map((item) => item.slice(1, 5)),
    openFrontDoor,
  ];
}

export function isWalkable(x, z, boxes, radius = playerRadius) {
  const within = (left, top, right, bottom) => x >= left && x <= right && z >= top && z <= bottom;
  if (!within(0, 0, width, depth) && !within(6.9, depth, 9.7, depth + hallDepth)) return false;
  return !boxes.some(([cx, cz, w, d]) => {
    const dx = Math.max(0, Math.abs(x - cx) - w / 2);
    const dz = Math.max(0, Math.abs(z - cz) - d / 2);
    return dx * dx + dz * dz < radius * radius;
  });
}

export function roomAt(x, z) {
  return rooms.find(({ bounds: [x1, z1, x2, z2] }) => x >= x1 && x <= x2 && z >= z1 && z <= z2);
}
