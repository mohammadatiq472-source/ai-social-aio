import { foodHeld, heldDish } from './dinner-state.mjs';
import { hasBedroom } from './home-spaces.mjs';

export const linenShelves = { middle: { centerY: .91, label: '放中层' }, lower: { centerY: .43, label: '放下层' } };
export const shelfThickness = .038;
export const linenLocation = ({ bedroom }) => bedroom?.linenAt ?? 'middle';
export const handsOccupied = (home) => linenLocation(home) === 'hand' || Boolean(heldDish(home.dinner)) || foodHeld(home.dinner);

export function validWardrobe(home) {
  const at = home.bedroom.linenAt;
  if (at === undefined) return true;
  if (typeof at !== 'string' || !hasBedroom(home.rooms)) return false;
  if (Object.hasOwn(linenShelves, at)) return true;
  return at === 'hand' && !heldDish(home.dinner) && !foodHeld(home.dinner);
}

export function wardrobeCommands(home, panelClear) {
  if (!hasBedroom(home.rooms) || !home.bedroom.wardrobe || !panelClear) return {};
  const change = (at, label) => ({ label, next: { ...home, bedroom: { ...home.bedroom, linenAt: at } } });
  if (linenLocation(home) === 'hand') {
    return Object.fromEntries(Object.entries(linenShelves).map(([slot, { label }]) => [`wardrobe-${slot}`, change(slot, label)]));
  }
  if (handsOccupied(home)) return { 'wardrobe-take': { label: '手上已有物件', disabled: true } };
  return { 'wardrobe-take': change('hand', '拿浴巾') };
}
