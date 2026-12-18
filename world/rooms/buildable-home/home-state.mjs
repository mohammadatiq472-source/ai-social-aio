import { intersects, room, spawn } from '../home-showroom/layout.mjs';
import { chairBounds, chairVariant, diningSeats } from './dining-layout.mjs';
import { allDishesPutAway, dishIds, initialDinner, validDinner } from './dinner-state.mjs';
import { entryCabinet, entrySweep, entrySwitch, entryTray, foyer } from './entry-layout.mjs';
import { doorAtFloor, floors } from './lift-floors.mjs';
import { cartFootprint, cartPose, cartRoute, displayReachable, displayRouteProblem, dockFootprint } from './display-layout.mjs';
import { validWardrobe } from './wardrobe-state.mjs';
import { bedroomApproach, bedroomRoom, bedroomStations, canReachAcrossRooms, containsFloorBox, hasBedroom, hasKitchen,
  hasLivingRoom, homeStructure, homeWalkable, junction, junctionApproach, fridgeSweep, kitchenApproach, kitchenFixtures,
  kitchenRoom, kitchenStations, livingRoom, nearBedroomStation, nearKitchenStation, roomCatalogue, wardrobeBox } from './home-spaces.mjs';

export const storageKey = 'aio-buildable-home-v1';
export const startingCoins = 1000;
export const furnishingCredit = 560;
export const furnishedBed = (home) => Boolean(home.bed && (home.pillow || home.blanket));
const bedroomDefaults = () => ({ door: false, light: false, wardrobe: false });
const entryDefaults = () => ({ door: false, light: false, lift: false });
export const catalogue = {
  single: { label: '橡木单床', price: 260, type: 'bed', asset: 'rumpled-single-bed' },
  double: { label: '软包双人床', price: 420, type: 'bed', asset: 'double-bed' },
  pillow: { label: '条纹腰枕', price: 65, type: 'bedding', asset: 'striped-lumbar-cushion' },
  blanket: { label: '格纹羊毛毯', price: 85, type: 'bedding', asset: 'folded-wool-throw' },
  lamp: { label: '弧形落地灯', price: 150, type: 'lamp', asset: 'floor-lamp' },
  table: { label: '格纹木餐桌', price: 190, type: 'table', asset: 'dining_table' },
  chairs: { label: '胡桃木餐椅 × 2', price: 120, type: 'diningAddon', slot: 'chairs', asset: 'dining-chairs' },
  tableware: { label: '陶瓷杯盘 × 2 组', price: 45, type: 'diningAddon', slot: 'tableware', asset: 'dining-tableware' },
  console: { label: '薄型胡桃木收纳柜', price: 70, type: 'console', asset: 'console' },
  desk: { label: '小书桌与收凳', price: 180, type: 'desk', asset: 'desk' },
  display: { label: '移动屏与充电座', price: 185, type: 'display', asset: 'display' },
  'table-warm': { label: '胡桃木圆角桌', price: 215, type: 'table', asset: 'table-warm' },
  'table-urban': { label: '薄岩板餐桌', price: 225, type: 'table', asset: 'table-urban' },
  'chairs-warm': { label: '环抱软包餐椅 × 2', price: 135, type: 'diningAddon', slot: 'chairs', asset: 'chairs-warm' },
  'chairs-urban': { label: '黑框织物餐椅 × 2', price: 140, type: 'diningAddon', slot: 'chairs', asset: 'chairs-urban' },
  'pendant-warm': { label: '双罩香槟金吊灯', price: 90, type: 'diningAddon', slot: 'pendant', asset: 'pendant-warm' },
  'pendant-urban': { label: '哑黑线形吊灯', price: 95, type: 'diningAddon', slot: 'pendant', asset: 'pendant-urban' },
};
export const compactIds = ['console', 'desk'];
export const doorway = { west: -0.465, east: 0.465, north: 1.0, south: room.south };
export const beddingSlots = { left: '左侧', center: '中间', right: '右侧' };
export const newHome = () => ({
  version: 1, owned: [], bed: null, lamp: null, pillow: false, blanket: false, light: false,
  slots: { pillow: 'center', blanket: 'center' },
  dining: { table: null, chairs: false, tableware: false },
  console: null, desk: null, display: null,
  rooms: [],
  water: { tap: false, cups: [0, 0] },
  dinner: initialDinner(),
  bedroom: bedroomDefaults(),
  entry: entryDefaults(),
  furnishingClaimed: false,
});
export const coins = ({ owned, rooms = [], furnishingClaimed = false }) => startingCoins + (furnishingClaimed ? furnishingCredit : 0)
  - owned.reduce((sum, id) => sum + catalogue[id].price, 0)
  - rooms.reduce((sum, id) => sum + roomCatalogue[id].price, 0);
const turns = [[1, 0], [0, 1], [-1, 0], [0, -1]];

export function floorBox(bounds, { x, z, turn }) {
  const [c, s] = turns[turn];
  const rotate = (a, b) => [x + a * c + b * s, z - a * s + b * c];
  const corners = [rotate(bounds.min.x, bounds.min.z), rotate(bounds.max.x, bounds.min.z),
    rotate(bounds.min.x, bounds.max.z), rotate(bounds.max.x, bounds.max.z)];
  return {
    west: Math.min(...corners.map(([px]) => px)), east: Math.max(...corners.map(([px]) => px)),
    north: Math.min(...corners.map(([, pz]) => pz)), south: Math.max(...corners.map(([, pz]) => pz)),
  };
}

export function obstaclesOf(home, bounds, { skipDisplay = false } = {}) {
  const { table, chairs } = home.dining;
  return [home.bed && floorBox(bounds[home.bed.id], home.bed), home.lamp && floorBox(bounds.lamp, home.lamp),
    table && floorBox(bounds[table.id], table),
    ...(table && chairs ? diningSeats(table, home.dining.pulled).map((seat) => floorBox(chairBounds(bounds, home.dining), seat)) : []),
    ...compactIds.map((id) => home[id] && floorBox(bounds[id], home[id])),
    ...(!skipDisplay && home.display ? [cartFootprint(cartPose(home.display)), dockFootprint(home.display)] : []),
  ].filter(Boolean);
}

export function displayProblem(home, bounds, resident) {
  const furniture = obstaclesOf(home, bounds, { skipDisplay: true });
  const obstacles = furniture.map((box) => ({ kind: 'displayRoute', box, reason: '这里会挡住移动屏的推行路线。' }));
  obstacles.push({ kind: 'annexDoorway', box: junctionApproach, reason: '移动屏会挡住新房门洞。' });
  if (hasKitchen(home.rooms)) obstacles.push({ kind: 'kitchenDoorway', box: kitchenApproach, reason: '移动屏会挡住厨房开口。' });
  if (hasBedroom(home.rooms)) obstacles.push({ kind: 'bedroomDoor', box: bedroomApproach, reason: '移动屏会挡住卧室门。' });
  if (resident) obstacles.push({ kind: 'resident', box: resident, reason: '这里有住客，请换个位置。' });
  return displayRouteProblem(home.display, home.rooms, obstacles);
}

function overlap(a, b) {
  return { west: Math.max(a.west, b.west), east: Math.min(a.east, b.east),
    north: Math.max(a.north, b.north), south: Math.min(a.south, b.south) };
}

export function entryRoute(boxes, rooms = []) {
  const step = 0.10;
  const origin = [0, 15];
  const queue = [origin];
  const visited = new Set([origin.join(',')]);
  let reachedInterior = false;
  for (const [ix, iz] of queue) {
    const x = ix * step;
    const z = iz * step;
    if (z <= -0.50) reachedInterior = true;
    for (const [a, b] of [[ix - 1, iz], [ix + 1, iz], [ix, iz - 1], [ix, iz + 1]]) {
      const key = `${a},${b}`;
      if (visited.has(key) || !homeWalkable(a * step, b * step, boxes, rooms)
        || !homeWalkable((ix + a) * step / 2, (iz + b) * step / 2, boxes, rooms)) continue;
      visited.add(key);
      queue.push([a, b]);
    }
  }
  return { reachedInterior, points: queue.map(([x, z]) => [x * step, z * step]) };
}

const validPose = (pose) => pose && Number.isFinite(pose.x) && Number.isFinite(pose.z)
  && Number.isInteger(pose.turn) && pose.turn >= 0 && pose.turn < 4;
export const nearBedSide = (x, z, bed, box) => bed.turn % 2 === 0
  ? z >= box.north + 0.28 && z <= box.south - 0.28 && Math.min(Math.abs(x - box.west), Math.abs(x - box.east)) <= 0.54
  : x >= box.west + 0.28 && x <= box.east - 0.28 && Math.min(Math.abs(z - box.north), Math.abs(z - box.south)) <= 0.54;

export function layoutProblem(home, bounds, player, resident) {
  if (home.display) {
    const issue = displayProblem(home, bounds, resident);
    if (issue) return issue;
  }
  const boxes = obstaclesOf(home, bounds);
  const expanded = hasLivingRoom(home.rooms);
  const kitchen = hasKitchen(home.rooms);
  const bedroom = hasBedroom(home.rooms);
  const entry = home.rooms.includes(foyer.id);
  if (boxes.some((box) => !containsFloorBox(room, box) && !(expanded && containsFloorBox(livingRoom, box))
    && !(kitchen && containsFloorBox(kitchenRoom, box)) && !(bedroom && containsFloorBox(bedroomRoom, box))
    && !(entry && containsFloorBox(foyer, box)))) {
    return { reason: '家具超出房间。' };
  }
  const conflicts = [];
  for (const box of boxes) {
    if (intersects(box, doorway)) conflicts.push({ kind: 'doorway', box: overlap(box, doorway) });
    if (expanded && intersects(box, junctionApproach)) conflicts.push({ kind: 'annexDoorway', box: overlap(box, junctionApproach) });
    if (kitchen && intersects(box, kitchenApproach)) conflicts.push({ kind: 'kitchenDoorway', box: overlap(box, kitchenApproach) });
    if (kitchen && intersects(box, kitchenFixtures)) conflicts.push({ kind: 'fixtures', box: overlap(box, kitchenFixtures) });
    if (kitchen && intersects(box, fridgeSweep)) conflicts.push({ kind: 'fridge', box: overlap(box, fridgeSweep) });
    if (bedroom && intersects(box, bedroomApproach)) conflicts.push({ kind: 'bedroomDoor', box: overlap(box, bedroomApproach) });
    if (bedroom && intersects(box, wardrobeBox)) conflicts.push({ kind: 'wardrobe', box: overlap(box, wardrobeBox) });
    if (entry && intersects(box, entrySweep)) conflicts.push({ kind: 'entryDoor', box: overlap(box, entrySweep) });
    if (entry && intersects(box, entryCabinet)) conflicts.push({ kind: 'entryCabinet', box: overlap(box, entryCabinet) });
    if (resident && intersects(box, resident)) conflicts.push({ kind: 'resident', box: overlap(box, resident) });
  }
  if (expanded && resident && intersects(resident, junctionApproach)) {
    conflicts.push({ kind: 'resident', box: overlap(resident, junctionApproach) });
  }
  if (conflicts.length) {
    const kind = conflicts[0].kind;
    const reasons = { doorway: '挡住门口通道，请换个位置。', annexDoorway: '挡住新房门洞，请留出两侧通道。',
      kitchenDoorway: '挡住厨房开口，请留出通道。', fixtures: '这里是厨房固定设施。',
      fridge: '挡住冰箱门，请留出开门空间。', bedroomDoor: '挡住卧室门，请留出开门空间。',
      wardrobe: '这里是衣柜的固定位置。', entryDoor: '挡住入户门。', entryCabinet: '这里是玄关柜的位置。',
      resident: '这里有住客，请换个位置。' };
    const reason = reasons[kind];
    return { reason, conflicts };
  }
  for (const [i, box] of boxes.entries()) {
    const other = boxes.slice(i + 1).find((candidate) => intersects(candidate, box));
    if (other) return { reason: '家具位置重叠。', conflicts: [{ kind: 'furniture', box: overlap(box, other) }] };
  }
  const activeWalls = homeStructure(home.rooms, home.dinner.fridge, home.bedroom.door, home.entry.door, doorAtFloor(home.entry, 'home'));
  if (!homeWalkable(player.x, player.z, [...boxes, ...activeWalls], home.rooms)) return { reason: '家具会占到你现在站的位置。' };
  const routeBoxes = home.display ? [...boxes, cartRoute(home.display)] : boxes;
  const route = entryRoute([...routeBoxes, ...homeStructure(home.rooms, true, true, true), ...(resident ? [resident] : [])], home.rooms);
  if (!route.reachedInterior) return { reason: '摆完后无法从门口走进房间。' };
  if (expanded && (!route.points.some(([x, z]) => x >= junction.east + .36 && z > junction.north && z < junction.south)
    || !route.points.some(([x]) => x >= livingRoom.west + 1.35))) {
    return { reason: '新房门洞两侧需要保持通行。' };
  }
  if (kitchen && !Object.keys(kitchenStations).every((station) =>
    route.points.some(([x, z]) => nearKitchenStation({ x, z }, station)))) {
    return { reason: '厨房设备前需要留出操作通道。' };
  }
  if (bedroom && !Object.keys(bedroomStations).every((station) =>
    route.points.some(([x, z]) => nearBedroomStation({ x, z }, station)))) {
    return { reason: '床头灯和衣柜前需要留出走道。' };
  }
  if (entry && (![entrySwitch, entryTray].every((station) => route.points.some(([x, z]) =>
    z >= foyer.north && Math.hypot(x - station.x, z - station.z) <= .94))
    || !route.points.some(([x, z]) => Math.abs(x) < .4 && z > foyer.south + .45))) {
    return { reason: '玄关开关、托盘和出口需要留出走道。' };
  }
  if (home.bed && !route.points.some(([x, z]) => nearBedSide(x, z, home.bed, boxes[0]))) return { reason: '床侧没有可到达的走道。' };
  if (home.lamp && !route.points.some(([x, z]) => Math.hypot(x - home.lamp.x, z - home.lamp.z) <= 1.45
    && canReachAcrossRooms({ x, z }, home.lamp, home.rooms, true, true))) {
    return { reason: '摆完后无法走近落地灯。' };
  }
  if (home.dining.chairs && diningSeats(home.dining.table, home.dining.pulled).some(({ approaches }) =>
    !approaches.some((approach) => route.points.some(([x, z]) => Math.hypot(x - approach.x, z - approach.z) < 0.32)))) {
    return { reason: '餐椅旁需要留出能走到的空间。' };
  }
  if (home.desk) {
    const { x, z, turn } = home.desk;
    const [c, s] = turns[turn];
    if (!route.points.some(([px, pz]) => Math.hypot(px - x - s * .72, pz - z - c * .72) <= .28)) {
      return { reason: '书桌前需要留出能走到的位置。' };
    }
  }
  if (home.display && !['docked', 'viewing'].every((park) =>
    route.points.some(([x, z]) => displayReachable({ x, z }, { ...home.display, park }, home.rooms, true, true)))) {
    return { reason: '充电位和观看位旁都要留出操作空间。' };
  }
  return null;
}

export function proposeExpansion(home, bounds, player, resident) {
  const expansion = nextExpansion(home.rooms);
  if (!expansion) return { reason: '可扩建区域已经建好。' };
  if (coins(home) < expansion.price) return { reason: '游戏币余额不足。' };
  const next = { ...home, rooms: [...home.rooms, expansion.id] };
  return layoutProblem(next, bounds, player, resident) ?? { next, cost: expansion.price };
}

export function nextExpansion(rooms) {
  return Object.values(roomCatalogue).find(({ id, parent }) => !rooms.includes(id) && (!parent || rooms.includes(parent)));
}

export function proposeChair(home, index, bounds, player, resident, occupied) {
  const { table, chairs, pulled = [false, false] } = home.dining;
  if (!table || !chairs || ![0, 1].includes(index)) return { reason: '这里没有餐椅。' };
  if (index === occupied) return { reason: '餐椅正在使用。' };
  const from = diningSeats(table, pulled)[index];
  const positions = [...pulled];
  positions[index] = !positions[index];
  const to = diningSeats(table, positions)[index];
  const start = floorBox(chairBounds(bounds, home.dining), from);
  const end = floorBox(chairBounds(bounds, home.dining), to);
  const sweep = { west: Math.min(start.west, end.west), east: Math.max(start.east, end.east),
    north: Math.min(start.north, end.north), south: Math.max(start.south, end.south) };
  if (!homeWalkable(player.x, player.z, [sweep], home.rooms)) {
    return { reason: '请让开餐椅的移动范围。' };
  }
  const next = { ...home, dining: { ...home.dining, pulled: positions } };
  return layoutProblem(next, bounds, player, resident) ?? { next, from };
}

export function propose(home, id, pose, bounds, player = spawn, resident) {
  if (!Object.hasOwn(catalogue, id)) return { reason: '无法识别这件家具。' };
  const { type, price, slot } = catalogue[id];
  const cost = home.owned.includes(id) ? 0 : price;
  if (cost > coins(home)) return { reason: '游戏币余额不足。' };
  if (type === 'bedding' && !home.bed) return { reason: '先摆一张床，再放床品。' };
  if (type === 'bedding' && !Object.hasOwn(beddingSlots, pose)) return { reason: '请选择床品位置。' };
  if (type === 'diningAddon' && !home.dining.table) return { reason: '先摆一张餐桌。' };
  if (type !== 'bedding' && type !== 'diningAddon' && !validPose(pose)) return { reason: '请在地面选一个位置。' };
  const next = { ...home, owned: cost ? [...home.owned, id] : home.owned };
  if (type === 'bedding') {
    next[id] = true;
    next.slots = { ...home.slots, [id]: pose };
  } else if (type === 'diningAddon') {
    next.dining = { ...home.dining };
    if (slot === 'chairs') {
      next.dining.chairs = true;
      if (id === 'chairs') delete next.dining.chairId;
      else next.dining.chairId = id;
    } else if (slot === 'pendant') {
      next.dining.pendant = id;
      next.dining.pendantOn = home.dining.pendantOn ?? true;
    } else next.dining.tableware = true;
  } else {
    const placement = { id, x: pose.x, z: pose.z, turn: pose.turn };
    if (type === 'table') next.dining = { ...home.dining, table: placement };
    else if (type === 'display') next.display = { ...placement, park: 'docked', power: home.display?.power ?? false };
    else next[type] = placement;
  }
  if (id === 'lamp' && !home.lamp) next.light = true;
  const issue = type === 'bedding' ? null : layoutProblem(next, bounds, player, resident);
  return issue ?? { next, cost };
}

export function restore(raw, bounds) {
  if (raw === null) return newHome();
  const data = JSON.parse(raw);
  if (!data || data.version !== 1 || !Array.isArray(data.owned)
    || data.owned.some((id) => !Object.hasOwn(catalogue, id))
    || new Set(data.owned).size !== data.owned.length) throw new Error('Invalid home inventory');
  if (data.rooms === undefined) data.rooms = [];
  if (data.furnishingClaimed === undefined) data.furnishingClaimed = false;
  if (typeof data.furnishingClaimed !== 'boolean') throw new Error('Invalid furnishing credit');
  if (!Array.isArray(data.rooms) || data.rooms.some((id) => !Object.hasOwn(roomCatalogue, id))
    || data.rooms.some((id) => roomCatalogue[id].parent && !data.rooms.includes(roomCatalogue[id].parent))
    || new Set(data.rooms).size !== data.rooms.length || coins(data) < 0) throw new Error('Invalid home rooms or balance');
  if (data.night !== undefined && (typeof data.night !== 'boolean' || !hasLivingRoom(data.rooms))) throw new Error('Invalid house lighting');
  if (data.water === undefined) data.water = newHome().water;
  if (!data.water || typeof data.water.tap !== 'boolean' || !Array.isArray(data.water.cups) || data.water.cups.length !== 2
    || data.water.cups.some((level) => ![0, 1].includes(level))
    || (!hasKitchen(data.rooms) && (data.water.tap || data.water.cups.some(Boolean)))) throw new Error('Invalid water state');
  for (const id of ['pillow', 'blanket', 'light']) {
    if (typeof data[id] !== 'boolean') throw new Error('Invalid home item state');
  }
  if (!data.slots || !['pillow', 'blanket'].every((id) => Object.hasOwn(beddingSlots, data.slots[id]))) {
    throw new Error('Invalid bedding positions');
  }
  if (data.dining === undefined) data.dining = newHome().dining;
  for (const id of compactIds) if (data[id] === undefined) data[id] = null;
  if (data.display === undefined) data.display = null;
  if (data.display !== null && (!validPose(data.display) || data.display.id !== 'display' || !data.owned.includes('display')
    || !['docked', 'viewing'].includes(data.display.park) || typeof data.display.power !== 'boolean')) {
    throw new Error('Invalid display placement');
  }
  const dining = data.dining;
  if (!dining || !['chairs', 'tableware'].every((id) => typeof dining[id] === 'boolean')
    || (dining.chairs && (!dining.table || !data.owned.includes(chairVariant(dining)) || catalogue[chairVariant(dining)]?.slot !== 'chairs'))
    || (dining.chairId !== undefined && !dining.chairs)
    || (dining.tableware && (!dining.table || !data.owned.includes('tableware')))
    || (dining.pendant !== undefined && (!dining.table || !data.owned.includes(dining.pendant) || catalogue[dining.pendant]?.slot !== 'pendant'
      || typeof dining.pendantOn !== 'boolean'))
    || (dining.pendant === undefined && dining.pendantOn !== undefined)
    || (dining.pulled !== undefined && (!dining.chairs || !Array.isArray(dining.pulled) || dining.pulled.length !== 2
      || dining.pulled.some((side) => typeof side !== 'boolean')))
    || dining.table !== null && (!validPose(dining.table) || catalogue[dining.table.id]?.type !== 'table' || !data.owned.includes(dining.table.id))
    || (!dining.tableware && data.water.cups.some(Boolean))) {
    throw new Error('Invalid dining layout');
  }
  if (data.dinner === undefined) data.dinner = initialDinner();
  if (data.dinner && data.dinner.eaten === undefined) {
    data.dinner.eaten = dishIds.filter((id) => id.endsWith(':plate') && data.dinner.items?.[id]?.condition === 'used').length;
  }
  if (data.dinner && data.dinner.completed === undefined) {
    data.dinner.completed = hasKitchen(data.rooms) && allDishesPutAway(data.dinner.items);
  }
  if (!validDinner(data.dinner, hasKitchen(data.rooms), dining.tableware, data.rooms.includes(foyer.id))) throw new Error('Invalid dinner state');
  if (data.bedroom === undefined) data.bedroom = bedroomDefaults();
  if (!data.bedroom || Object.keys(bedroomDefaults()).some((name) =>
    typeof data.bedroom[name] !== 'boolean' || (!hasBedroom(data.rooms) && data.bedroom[name])) || !validWardrobe(data)) {
    throw new Error('Invalid bedroom state');
  }
  if (data.entry === undefined) data.entry = entryDefaults();
  if (!data.entry || Object.keys(entryDefaults()).some((name) =>
    typeof data.entry[name] !== 'boolean' || (!data.rooms.includes(foyer.id) && data.entry[name]))
    || (data.entry.liftFloor !== undefined && (!data.rooms.includes(foyer.id) || !Object.hasOwn(floors, data.entry.liftFloor)))) {
    throw new Error('Invalid entry state');
  }
  for (const name of ['bed', 'lamp', ...compactIds]) {
    const pose = data[name];
    if (pose !== null && (!validPose(pose) || !data.owned.includes(pose.id) || catalogue[pose.id].type !== name)) {
      throw new Error('Invalid home placement');
    }
  }
  if (data.furnishingClaimed && !data.dinner.completed && !furnishedBed(data)) throw new Error('Invalid furnishing credit');
  if ((data.pillow || data.blanket) && !data.bed || data.light && !data.lamp
    || ['pillow', 'blanket'].some((id) => data[id] && !data.owned.includes(id)) || layoutProblem(data, bounds, spawn)) {
    throw new Error('Invalid home layout');
  }
  return data;
}
