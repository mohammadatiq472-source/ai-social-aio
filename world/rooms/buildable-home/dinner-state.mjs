export const dishIds = ['0:cup', '0:plate', '1:cup', '1:plate'];
export const dishType = (id) => id.split(':')[1];
export const dishIndex = (id) => Number(id[0]);
const itemLabel = { cup: '杯', plate: '盘' };

export function initialDinner() {
  return {
    fridge: false,
    stove: false,
    prep: 'idle',
    portions: 0,
    eaten: 0,
    completed: false,
    items: Object.fromEntries(dishIds.map((id) => [id, { at: 'table', condition: 'clean' }])),
  };
}

export const foodHeld = ({ prep }) => prep === 'raw' || prep === 'washed';
export const heldDish = ({ items }) => dishIds.find((id) => items[id].at === 'hand');
export const allDishesPutAway = (items) => dishIds.every((id) => items?.[id]?.at === 'rack' && items[id].condition === 'clean');

export function validDinner(dinner, kitchen, tableware, entry = false) {
  if (!dinner || typeof dinner.fridge !== 'boolean' || typeof dinner.stove !== 'boolean'
    || !['idle', 'raw', 'washed', 'chopped', 'cooked', 'ready'].includes(dinner.prep)
    || (dinner.prep === 'ready' ? ![1, 2].includes(dinner.portions) : dinner.portions !== 0)
    || ![0, 1, 2].includes(dinner.eaten) || typeof dinner.completed !== 'boolean'
    || !dinner.items || Object.keys(dinner.items).length !== dishIds.length) return false;
  const { items } = dinner;
  if (!dishIds.every((id) => {
    const item = items[id];
    return item && ['table', 'hand', 'sink', 'rack', 'tray'].includes(item.at)
      && ['clean', 'served', 'used'].includes(item.condition)
      && (item.condition !== 'served' || dishType(id) === 'plate' && ['hand', 'table'].includes(item.at))
      && (item.at !== 'rack' || item.condition === 'clean')
      && (item.at !== 'tray' || entry && dishType(id) === 'cup')
      && (kitchen || !['sink', 'rack'].includes(item.at))
      && (tableware || item.at === 'table' && item.condition === 'clean');
  })) return false;
  return dishIds.filter((id) => items[id].at === 'hand').length + Number(foodHeld(dinner)) <= 1
    && dishIds.filter((id) => items[id].at === 'sink').length <= 1
    && dishIds.filter((id) => items[id].at === 'tray').length <= 1
    && (kitchen || !dinner.fridge && !dinner.stove && !dinner.completed && dinner.eaten === 0 && dinner.prep === 'idle'
      && dishIds.every((id) => items[id].condition === 'clean'))
    && (tableware || dinner.prep === 'idle' && !dinner.stove);
}

// Commands are resolved against the current position, hand and slot every time they are used.
export function dinnerCommands(home, context) {
  const { dinner, water, dining } = home;
  const { fridge, stove, prep, portions, items } = dinner;
  const held = heldDish(dinner);
  const inHand = held ? items[held] : null;
  const inSink = dishIds.find((id) => items[id].at === 'sink');
  const handFree = !held && !foodHeld(dinner) && !context.handBusy;
  const commands = {};
  const add = (id, label, next, waterState = water) => {
    commands[id] = { label, next: { ...home, dinner: { ...dinner, ...next }, water: waterState } };
  };
  const change = (id, patch) => ({ ...items, [id]: { ...items[id], ...patch } });
  const readyPlate = context.seat !== null ? `${context.seat}:plate` : null;
  const plateTaken = dishIds.some((id) => dishType(id) === 'plate' && items[id].condition !== 'clean');
  const moveDish = (id, itemId, at, label) => add(id, label, { items: change(itemId, { at }) });

  if (context.table && dining.tableware && !foodHeld(dinner)) {
    for (const type of ['cup', 'plate']) {
      const action = `dining-${type}`;
      if (held && dishType(held) === type) moveDish(action, held, 'table', `放回${itemLabel[type]}`);
      if (!handFree) continue;
      const id = [context.end, 1 - context.end].map((i) => `${i}:${type}`).find((item) => items[item].at === 'table');
      if (id) moveDish(action, id, 'hand', `拿${itemLabel[type]}`);
    }
  }
  if (!context.kitchen) return commands;
  if (context.near('fridge')) {
    if (context.doorClear) add('meal-fridge', fridge ? '关冰箱' : '开冰箱', { fridge: !fridge });
    if (fridge && context.fridgeReady && handFree && dining.chairs && dining.tableware
      && prep === 'idle' && !plateTaken && !stove && !inSink) {
      add('meal-take', '拿食材', { prep: 'raw', eaten: 0 });
    }
    if (fridge && context.fridgeReady && prep === 'raw') add('meal-return', '放回食材', { prep: 'idle' });
  }
  if (context.near('board') && prep === 'washed') add('meal-cut', '切配', { prep: 'chopped' });
  if (context.near('stove')) {
    if (stove || prep === 'chopped') add('meal-stove', stove ? '关灶' : '开灶', { stove: !stove });
    if (stove && prep === 'chopped' && handFree) add('meal-cook', '烹饪', { prep: 'cooked' });
    if (prep === 'cooked' && handFree) add('meal-finish', '出锅', { prep: 'ready', portions: 2 });
    if (portions && inHand?.condition === 'clean' && dishType(held) === 'plate') {
      add('meal-serve', '盛一份', {
        portions: portions - 1, prep: portions === 1 ? 'idle' : prep, items: change(held, { condition: 'served' }),
      });
    }
  }
  if (context.near('sink')) {
    if (water.tap && prep === 'raw' && !inSink) add('meal-rinse', '洗食材', { prep: 'washed' });
    if (!inSink && inHand && inHand.condition !== 'served') {
      moveDish('meal-sink-place', held, 'sink', `放下${itemLabel[dishType(held)]}`);
    }
    if (handFree && inSink) {
      moveDish('meal-sink-take', inSink, 'hand', `拿回${itemLabel[dishType(inSink)]}`);
      if (water.tap && (items[inSink].condition === 'used' || dishType(inSink) === 'cup' && water.cups[dishIndex(inSink)])) {
        const cups = water.cups.map((level, index) => dishType(inSink) === 'cup' && index === dishIndex(inSink) ? 0 : level);
        add('meal-wash', '清洗餐具', { items: change(inSink, { condition: 'clean' }) }, { ...water, cups });
      }
    }
  }
  if (context.near('rack') && dining.tableware) {
    if (inHand?.condition === 'clean' && !(dishType(held) === 'cup' && water.cups[dishIndex(held)])) {
      const items = change(held, { at: 'rack' });
      add('meal-rack-place', `收好${itemLabel[dishType(held)]}`, {
        items, completed: dinner.completed || dinner.eaten === 2 && allDishesPutAway(items),
      });
    }
    if (handFree) {
      for (const type of ['cup', 'plate']) {
        const indices = type === 'plate' ? [1, 0] : [0, 1];
        const id = indices.map((index) => `${index}:${type}`).find((item) => items[item].at === 'rack');
        if (id) moveDish(`meal-rack-${type}`, id, 'hand', `从架上拿${itemLabel[type]}`);
      }
    }
  }
  if (handFree && readyPlate && items[readyPlate].at === 'table' && items[readyPlate].condition === 'served') {
    add('meal-eat', '吃这份', { items: change(readyPlate, { condition: 'used' }), eaten: Math.min(2, dinner.eaten + 1) });
  }
  return commands;
}
