import { dishIds, dishType, heldDish } from './dinner-state.mjs';
import { entryLeaf, entrySweep, entrySwitch, entryTray, entryZone,
  publicSeat, publicSeatApproach } from './entry-layout.mjs';
import { homeWalkable } from './home-spaces.mjs';
import { handsOccupied } from './wardrobe-state.mjs';

export function createEntryControls(player) {
  const near = (point, radius) => Math.hypot(player.x - point.x, player.z - point.z) <= radius;
  let standing;
  const stand = () => {
    if (standing) Object.assign(player, standing);
    standing = undefined;
  };
  function actions(home, commit) {
    if (standing) return { 'public-stand': { label: '起身', run: stand } };
    const commands = {};
    const add = (id, label, run, disabled = false) => { commands[id] = { label, run, disabled }; };
    const toggle = (id, field, label, clear = true) => add(id, label,
      clear ? () => commit({ ...home, entry: { ...home.entry, [field]: !home.entry[field] } }) : undefined, !clear);
    const zone = entryZone(player.x, player.z);
    if ((zone === '' || zone === 'foyer') && near({ x: 0, z: entryLeaf.z }, 1.49)) {
      const clear = homeWalkable(player.x, player.z, [entrySweep], home.rooms);
      toggle('entry-door', 'door', clear ? home.entry.door ? '关家门' : '开家门' : '请让开门扇', clear);
    }
    if (zone === 'foyer' && near(entrySwitch, .99)) toggle('entry-light', 'light', home.entry.light ? '关玄关灯' : '开玄关灯');
    if (zone === 'foyer' && near(entryTray, .91)) {
      const held = heldDish(home.dinner);
      const onTray = dishIds.find((id) => home.dinner.items[id].at === 'tray');
      const move = (id, at) => () => {
        const items = { ...home.dinner.items, [id]: { ...home.dinner.items[id], at } };
        commit({ ...home, dinner: { ...home.dinner, items } });
      };
      if (!onTray && held && dishType(held) === 'cup') add('entry-drop', '把杯放上托盘', move(held, 'tray'));
      if (onTray && !handsOccupied(home)) add('entry-pick', '从托盘拿杯', move(onTray, 'hand'));
    }
    if (zone === 'lounge' && near(publicSeatApproach, .37)) add('public-sit', '坐下休息', () => {
      standing = { ...player };
      Object.assign(player, publicSeat);
    });
    return commands;
  }
  return { actions, stand, get seated() { return Boolean(standing); }, get exitPosition() { return standing; } };
}
