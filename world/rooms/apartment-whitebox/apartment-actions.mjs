import { roomAt } from './plan.mjs';
import { diningPlates, plateAt, plateLocationsAt, plateMoves, plateRack, plateReach, resolvePlateMove } from './dining-plate-plan.mjs';

export const stationRadius = 1.12;

// Coordinates use the apartment floor plan's [x, z] metres.
export const stations = [
  { id: 'entry-light', room: 'entry', point: [8.31, 11.70], title: '玄关开关', actions: ['entry.light'] },
  { id: 'living-light', room: 'living', point: [8.9, 4.77], title: '客厅开关', actions: ['living.light'] },
  { id: 'kitchen-light', room: 'kitchen', point: [12.68, 6.53], title: '厨房开关', actions: ['kitchen.light'] },
  { id: 'fridge', room: 'kitchen', point: [17.02, 4.05], title: '冰箱', summary: '开冰箱、取食材', actions: ['fridge.door', 'fridge.take'] },
  { id: 'sink', room: 'kitchen', point: [17.40, 4.82], title: '水槽', summary: '接水喝水、洗食材、洗餐盘', actions: ['sink.tap', 'sink.wash', 'sink.cup', 'sink.drink', 'sink.dishes'] },
  { id: 'prep', room: 'kitchen', point: [14.10, 5.56], title: '岛台备餐区', actions: ['prep.cut'] },
  { id: 'plate-rack', room: 'kitchen', point: [plateRack.stand.position[0], plateRack.stand.position[2]], title: '餐盘架', summary: '取餐盘、放回餐盘', actions: ['plate.take', 'plate.return'] },
  { id: 'stove', room: 'kitchen', point: [17.40, 6.32], title: '灶台', summary: '开灶、烹饪、装盘', actions: ['stove.power', 'stove.cook', 'stove.plate'] },
  { id: 'table', room: 'dining', point: [13.35, 2.38], title: '餐桌西侧', summary: '按座位摆盘、上菜、吃一份、收餐盘', actions: ['plate.place', 'table.serve', 'table.eat', 'table.clear'] },
  { id: 'table-east', room: 'dining', point: [16.27, 2.36], title: '餐桌东侧', summary: '按座位摆盘', actions: ['plate.place'] },
  { id: 'study-light', room: 'study', point: [16.20, 9.72], title: '书房开关', actions: ['study.light'] },
  { id: 'study-drawer', room: 'study', point: [16.79, 9.54], title: '工位抽屉', summary: '拉开 A 工位抽屉', actions: ['study.drawer'] },
  { id: 'bath-light', room: 'bath-a', point: [10.78, 9.85], title: '次卫开关', actions: ['bath.light'] },
  { id: 'ensuite', room: 'ensuite', point: [2.49, 5.38], title: '主卧独卫开关', actions: ['ensuite.light'] },
  { id: 'primary', room: 'primary', point: [4.66, 3.15], title: '主卧照明', actions: ['primary.light'] },
  { id: 'guest-a', room: 'bed-a', point: [2.54, 10.35], title: '次卧 A 照明', actions: ['guest-a.light'] },
  { id: 'guest-b', room: 'bed-b', point: [5.81, 10.35], title: '次卧 B 照明', actions: ['guest-b.light'] },
  { id: 'gym', room: 'gym', point: [13.43, 10.34], title: '跑步机', summary: '启停跑步机', actions: ['gym.power'] },
  { id: 'display', room: 'living', follows: 'rolling-display', radius: 1.8, title: '移动显示屏', summary: '推屏（E）、投放媒体（F）', actions: ['display.move', 'display.media'] },
];

const toggle = (field, on, off) => ({
  field, label: (s) => s[field] ? off : on,
  update: (s, desired) => ({ [field]: desired ?? !s[field] }),
});
const step = (label, reason, when, update) => ({ label: () => label, reason, when, update });
const plateStep = (id, label) => ({
  move: plateMoves[id],
  reason: plateMoves[id].reason,
  label: ({ plateLocations }) => {
    const plate = plateAt(plateLocations, plateMoves[id].from);
    return plate ? label(plate.number) : label('');
  },
  update: (s, _, plate) => ({ plateLocations: { ...s.plateLocations, [plate.id]: plateMoves[id].to } }),
});
export const actions = {
  'entry.light': toggle('entryLight', '开玄关灯', '关玄关灯'),
  'living.light': toggle('livingLight', '开客厅灯', '关客厅灯'),
  'kitchen.light': toggle('kitchenLight', '开厨房灯', '关厨房灯'),
  'study.light': toggle('studyLight', '开书房灯', '关书房灯'),
  'bath.light': toggle('bathLight', '开次卫灯', '关次卫灯'),
  'ensuite.light': toggle('ensuiteLight', '开主卫灯', '关主卫灯'),
  'primary.light': toggle('primaryLight', '开主卧灯', '关主卧灯'),
  'guest-a.light': toggle('guestALight', '开次卧 A 灯', '关次卧 A 灯'),
  'guest-b.light': toggle('guestBLight', '开次卧 B 灯', '关次卧 B 灯'),
  'fridge.door': toggle('fridgeOpen', '打开冰箱', '关上冰箱'),
  'fridge.take': step('取食材', '先开冰箱，台面需有空位', (s) => s.fridgeOpen && s.meal === 'idle', () => ({ meal: 'raw' })),
  'sink.tap': toggle('tap', '打开厨房龙头', '关闭厨房龙头'),
  'sink.wash': step('清洗食材', '需要取出食材并打开龙头', (s) => s.tap && s.meal === 'raw', () => ({ meal: 'washed' })),
  'sink.cup': step('接一杯水', '需要开龙头和空杯', (s) => s.tap && !s.cup, () => ({ cup: true })),
  'sink.drink': step('喝一口水', '先接一杯水', (s) => s.cup, () => ({ cup: false })),
  'sink.dishes': step('清洗餐具', '先收走用过的餐盘并开龙头', (s) => s.tap && s.meal === 'dirty', () => ({ meal: 'idle', plateLocations: plateLocationsAt('rack') })),
  'prep.cut': step('切配食材', '先清洗食材', (s) => s.meal === 'washed', () => ({ meal: 'prepped' })),
  'stove.power': toggle('stove', '开启灶台', '关闭灶台'),
  'stove.cook': step('烹饪', '需要切好的食材和开着的灶台', (s) => s.stove && s.meal === 'prepped', () => ({ meal: 'cooked' })),
  'stove.plate': step('出锅装盘', '先完成烹饪', (s) => s.meal === 'cooked', () => ({ meal: 'plated' })),
  'plate.take': plateStep('plate.take', (n) => n ? `取 ${n} 号餐盘` : '取餐盘'),
  'plate.place': plateStep('plate.place', (n) => n ? `摆到 ${n} 号位` : '摆放餐盘'),
  'plate.return': plateStep('plate.return', () => '放回餐盘架'),
  'table.serve': step('把菜端上桌', '须摆齐四个餐盘并出锅装盘', (s) => s.meal === 'plated' && diningPlates.every(({ id }) => s.plateLocations[id] === 'table'), () => ({ meal: 'served', portions: 4 })),
  'table.eat': step('吃一份', '桌上没有可取用的餐食', (s) => s.meal === 'served' && s.portions > 0, (s) => ({ portions: s.portions - 1 })),
  'table.clear': step('收餐盘', '等桌上的四份餐食用完', (s) => s.meal === 'served' && s.portions === 0, () => ({ meal: 'dirty', plateLocations: plateLocationsAt('sink') })),
  'study.drawer': toggle('drawerOpen', '拉开抽屉', '关闭抽屉'),
  'gym.power': toggle('treadmill', '启动跑步机', '停下跑步机'),
};

const on = (id) => ({ id, desired: true });
const off = (id) => ({ id, desired: false });
const activity = (name, steps) => ({ name, steps: steps.map((step) => typeof step === 'string' ? { id: step } : step) });
export const dinnerActivity = {
  ...activity('四人晚餐', [
    on('fridge.door'), 'fridge.take', off('fridge.door'),
    on('sink.tap'), 'sink.wash', off('sink.tap'), 'prep.cut',
    on('stove.power'), 'stove.cook', 'stove.plate', off('stove.power'),
    ...diningPlates.flatMap(({ id: plateId }) => [{ id: 'plate.take', plateId }, { id: 'plate.place', plateId }]),
    'table.serve', ...Array(4).fill('table.eat'), 'table.clear',
    on('sink.tap'), 'sink.dishes', off('sink.tap'),
  ]),
  id: 'four-person-dinner',
  handoff: {
    phase: 'awaiting-character-animation',
    order: ['character-animation', 'agent-integration'],
    seats: 4,
    props: 'interaction.plateHandling',
  },
};
export const activityPlans = [
  dinnerActivity,
  activity('接水喝水', [on('sink.tap'), 'sink.cup', off('sink.tap'), 'sink.drink']),
  activity('双人工位准备', [on('study.light'), on('study.drawer')]),
  activity('屏幕共用', [on('living.light'), 'display.move', 'display.media']),
  activity('跑步机热身', [on('gym.power'), off('gym.power')]),
];

export function initialState() {
  return {
    entryLight: true, livingLight: true, kitchenLight: true, studyLight: true, bathLight: true,
    ensuiteLight: true, primaryLight: true, guestALight: true, guestBLight: true,
    fridgeOpen: false, tap: false, cup: false, stove: false, plateLocations: plateLocationsAt('rack'), drawerOpen: false,
    treadmill: false, portions: 0, meal: 'idle',
  };
}

export function nearbyStations(x, z) {
  const room = roomAt(x, z)?.id;
  return stations
    .filter((station) => station.point && station.room === room && Math.hypot(x - station.point[0], z - station.point[1]) <= stationRadius)
    .sort((a, b) => Math.hypot(x - a.point[0], z - a.point[1]) - Math.hypot(x - b.point[0], z - b.point[1]));
}

function checkAction(state, { id, position, desired, plateId }) {
  const action = actions[id];
  if (!Object.hasOwn(actions, id)) return { reason: '未知动作' };
  if (desired !== undefined && (!action.field || typeof desired !== 'boolean')) return { reason: '此动作不接受开关值' };
  if (plateId !== undefined && !action.move) return { reason: '此动作不接受餐盘编号' };
  if (position && !nearbyStations(position.x, position.z).some((station) => station.actions.includes(id))) {
    return { reason: '请先走到物件附近' };
  }
  if (action.when && !action.when(state)) return { reason: action.reason };
  if (!action.move) return { action };
  const plate = resolvePlateMove(state.plateLocations, action.move, plateId);
  if (!plate) return { reason: action.reason };
  const { position: [x, , z] } = action.move.to === 'table' ? plate.stand : plateRack.stand;
  if (position && Math.hypot(x - position.x, z - position.z) > plateReach) {
    return { reason: action.move.to === 'table' ? `请走到餐桌 ${plate.number} 号位旁` : '请走到餐盘架正前方' };
  }
  return { action, plate };
}

export function actionProblem(state, command) {
  return checkAction(state, command).reason;
}

export function dispatchApartmentAction(state, command) {
  const { action, plate, reason } = checkAction(state, command);
  if (reason) return { ok: false, reason };
  return {
    ok: true,
    state: { ...state, ...action.update(state, command.desired, plate) },
    ...(plate && { move: { id: command.id, plateId: plate.id, ...action.move } }),
  };
}

export function applyAction(state, id, position, desired, plateId) {
  return dispatchApartmentAction(state, { id, position, desired, plateId }).state ?? null;
}
