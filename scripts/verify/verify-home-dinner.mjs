import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { dishIds, dinnerCommands, validDinner } from '../../world/rooms/buildable-home/dinner-state.mjs';
import { furnishingCredit, newHome, storageKey } from '../../world/rooms/buildable-home/home-state.mjs';

const seeded = newHome();
seeded.rooms = ['living', 'kitchen'];
seeded.owned = ['table', 'chairs', 'tableware'];
seeded.dining = { table: { id: 'table', x: 4.9, z: .15, turn: 0 }, chairs: true, tableware: true };
let rules = seeded;
const everywhere = { kitchen: true, near: () => true, table: true, end: 0, seat: 0, doorClear: true, fridgeReady: true };
const apply = (id, extra = {}) => {
  const command = dinnerCommands(rules, { ...everywhere, ...extra })[id];
  assert.ok(command, `Unavailable action ${id}`);
  rules = command.next;
  assert.ok(validDinner(rules.dinner, true, true), `Invalid result from ${id}`);
};
assert.equal(dinnerCommands(rules, { ...everywhere, doorClear: false })['meal-fridge'], undefined);
apply('meal-fridge');
assert.equal(dinnerCommands(rules, { ...everywhere, fridgeReady: false })['meal-take'], undefined);
assert.equal(dinnerCommands({ ...rules, dining: { ...rules.dining, chairs: false } }, everywhere)['meal-take'], undefined);
apply('meal-take');
apply('meal-return');
apply('meal-take');
assert.equal(dinnerCommands(rules, everywhere)['dining-plate'], undefined);
rules = { ...rules, water: { ...rules.water, tap: true } };
for (const command of ['meal-rinse', 'meal-cut', 'meal-stove', 'meal-cook', 'meal-finish', 'meal-stove',
  'dining-plate', 'meal-serve', 'dining-plate', 'meal-eat', 'dining-plate', 'meal-sink-place',
  'meal-wash', 'meal-sink-take', 'meal-rack-place', 'meal-rack-plate', 'dining-plate']) apply(command);
assert.equal(rules.dinner.portions, 1);
assert.equal(rules.dinner.items['0:plate'].condition, 'clean');
assert.equal(rules.dinner.items['1:plate'].at, 'table');
assert.equal(validDinner({ ...rules.dinner, items: {
  ...rules.dinner.items, '0:cup': { at: 'hand', condition: 'clean' }, '1:plate': { at: 'hand', condition: 'clean' },
} }, true, true), false);
console.log('PASS dinner rules, door sweep guard, one hand, two portions, independent dishes, wash and rack transitions');

const requireWorld = createRequire(new URL('../../world/package.json', import.meta.url));
const { chromium } = requireWorld('playwright');
const sharp = requireWorld('sharp');
const output = resolve(process.argv[2] ?? 'D:/AIO-Buildable-Home-20261129');
const recording = process.argv.includes('--record');
const hardware = process.argv.includes('--hardware');
const browser = await chromium.launch({
  channel: 'chrome', args: hardware ? ['--use-angle=d3d11']
    : ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
try {
  const page = await browser.newPage({
    offline: true, viewport: { width: 880, height: 572 }, reducedMotion: 'reduce',
    ...(recording ? { recordVideo: { dir: join(output, 'dinner-recording'), size: { width: 720, height: 468 } } } : {}),
  });
  const errors = [];
  const external = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (entry) => { if (entry.type() === 'error' || /context lost/i.test(entry.text())) errors.push(entry.text()); });
  page.on('request', (request) => { if (/^https?:/.test(request.url())) external.push(request.url()); });
  await page.addInitScript(({ key, home }) => {
    if (location.protocol === 'file:' && !localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(home));
  }, { key: storageKey, home: seeded });
  const button = (id) => page.locator(`#${id}`);
  const stage = button('stage');
  const state = () => stage.evaluate((node) => ({ ...node.dataset }));
  const save = () => page.evaluate((key) => JSON.parse(localStorage.getItem(key)), storageKey);
  const dishes = async () => JSON.parse((await state()).mealDishes);
  const view = (name) => page.locator(`#stage[data-view=${name}]`).waitFor();
  const ready = () => page.locator('#stage[data-ready=true][data-kitchen=built]').waitFor({ timeout: 90000 });
  const frame = () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));

  async function click(id) {
    try {
      await button(id).click({ timeout: 16000 });
      await frame();
    } catch (error) {
      const { x, z, room, mealPrep, diningHeldId, mealDishes } = await state();
      throw new Error(`Could not use ${id} at (${x}, ${z}) in ${room}, ${mealPrep}, hand ${diningHeldId}, dishes ${mealDishes}`, { cause: error });
    }
  }

  async function walk(axis, target) {
    const from = Number((await state())[axis]);
    if (Math.abs(from - target) < .045) return;
    const sign = Math.sign(target - from);
    const key = axis === 'x' ? sign > 0 ? 'd' : 'a' : sign > 0 ? 's' : 'w';
    await page.keyboard.down(key);
    try {
      await page.waitForFunction(([coord, direction, end]) =>
        (Number(document.querySelector('#stage').dataset[coord]) - end) * direction >= 0,
      [axis, sign, target], { timeout: 55000 });
    } catch (error) {
      const { x, z } = await state();
      throw new Error(`Walking ${key} to ${axis}=${target} stopped at (${x}, ${z})`, { cause: error });
    } finally {
      await page.keyboard.up(key);
    }
  }

  async function drag(dx, dy) {
    await page.mouse.move(440, 275);
    await page.mouse.down();
    await page.mouse.move(440 + dx, 275 + dy);
    await page.mouse.up();
    await frame();
  }

  async function shot(name) {
    const png = await page.screenshot({ path: join(output, name) });
    const sample = await sharp(png).extract({ left: 117, top: 80, width: 645, height: 405 }).toBuffer();
    assert.ok((await sharp(sample).stats()).channels.some((channel) => channel.stdev > 10), `Blank scene for ${name}`);
  }

  async function enterKitchen() {
    await drag(-16, 0);
    await walk('z', 1.04);
    await walk('x', 3.29);
    await walk('z', -1.44);
    await walk('x', 5.20);
    await walk('z', -2.63);
    assert.equal((await state()).room, 'kitchen');
  }

  async function tableFromKitchen(index) {
    await walk('x', index ? 5.32 : 4.84);
    await walk('z', -.99);
    if (!index) await walk('x', 4.40);
    assert.equal((await state()).room, 'living');
  }

  async function kitchenFromTable(x) {
    await walk('x', 5.19);
    await walk('z', -2.60);
    if (Math.abs(x - 5.19) > .1) await walk('x', x);
    assert.equal((await state()).room, 'kitchen');
  }

  async function sitEat(index) {
    await walk('x', index ? 6.46 : 3.41);
    await walk('z', .12);
    await click('dining-seat');
    assert.equal((await state()).diningSeated, 'true');
    await click('meal-eat');
    assert.equal((await dishes())[`${index}:plate`].condition, 'used');
    assert.ok(await button('meal-eat').isHidden());
    await click('dining-seat');
    await walk('z', -.98);
  }

  async function washAndRack(id) {
    await click('meal-sink-place');
    assert.equal((await dishes())[id].at, 'sink');
    assert.ok(await button('meal-wash').isHidden());
    await click('kitchen-tap');
    await click('meal-wash');
    assert.deepEqual((await dishes())[id], { at: 'sink', condition: 'clean' });
    await click('kitchen-tap');
    await click('meal-sink-take');
    await walk('x', 3.91);
    await click('meal-rack-place');
    assert.equal((await dishes())[id].at, 'rack');
  }

  await page.goto(pathToFileURL(join(output, 'index.html')).href);
  await ready().catch((error) => { throw new Error(errors.join('\n') || error.message); });
  assert.equal(await button('coins').textContent(), '205');
  await enterKitchen();
  await walk('x', 3.63);
  assert.ok(await button('meal-take').isHidden());
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await click('meal-fridge');
  await page.waitForFunction(() => Number(document.querySelector('#stage').dataset.fridgeAngle) < -1.3);
  assert.ok(Number((await state()).fridgeAngle) < -1.3);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await drag(-105, 38);
  await shot('24-dinner-open-fridge.png');
  await drag(105, -38);
  await page.keyboard.down('a');
  try { await page.waitForTimeout(1000); } finally { await page.keyboard.up('a'); }
  assert.ok(Number((await state()).x) >= 3.43, 'open fridge sweep must stop the player');
  await click('meal-take');
  await click('meal-fridge');
  assert.equal((await state()).mealPrep, 'raw');
  const raw = await save();
  const handPosition = (await state()).cameraPosition;
  await click('mode');
  await view('orbit');
  assert.ok(await button('meal-cut').isHidden());
  await click('mode');
  await view('walk');
  assert.deepEqual(await save(), raw);
  assert.equal((await state()).cameraPosition, handPosition);
  assert.equal((await state()).mealFoodHeld, 'true');
  await walk('x', 5.20);
  assert.ok(await button('meal-rinse').isHidden());
  await click('kitchen-tap');
  await click('meal-rinse');
  await click('kitchen-tap');
  await walk('x', 4.17);
  await click('meal-cut');
  assert.equal((await state()).mealPrep, 'chopped');
  const chopped = await save();
  await page.reload();
  await ready().catch((error) => { throw new Error(errors.join('\n') || error.message); });
  assert.deepEqual(await save(), chopped);
  await enterKitchen();
  await walk('x', 6.23);
  assert.ok(await button('meal-cook').isHidden());
  for (const command of ['meal-stove', 'meal-cook', 'meal-finish', 'meal-stove']) await click(command);
  assert.equal((await state()).mealPortions, '2');
  assert.equal((await state()).stoveOn, 'false');
  console.log('PASS actual fridge leaf and blocked sweep, take ingredients, build round-trip, rinse, cut, refresh and resume, cook two portions');

  for (const index of [0, 1]) {
    await tableFromKitchen(index);
    await click('dining-plate');
    assert.equal((await state()).diningHeldId, `${index}:plate`);
    await kitchenFromTable(6.20);
    await click('meal-serve');
    assert.equal((await state()).mealPortions, String(1 - index));
    await tableFromKitchen(index);
    await click('dining-plate');
    assert.deepEqual((await dishes())[`${index}:plate`], { at: 'table', condition: 'served' });
    if (!index) await kitchenFromTable(5.19);
  }
  await drag(-280, 35);
  await drag(-280, 40);
  await shot('25-dinner-two-portions.png');
  await drag(280, -35);
  await drag(280, -40);
  await sitEat(1);
  assert.equal((await dishes())['0:plate'].condition, 'served');
  await sitEat(0);
  assert.equal((await dishes())['1:plate'].condition, 'used');
  console.log('PASS actual hand-to-stove-to-table transfers, two independent meals, both chairs and one portion consumed per seat');

  for (const index of [0, 1]) {
    await walk('x', index ? 5.30 : 4.42);
    await click('dining-plate');
    const id = `${index}:plate`;
    assert.equal((await state()).diningHeldId, id);
    await kitchenFromTable(5.19);
    await washAndRack(id);
    await tableFromKitchen(index);
  }
  for (const index of [1, 0]) {
    await walk('x', index ? 5.30 : 4.42);
    const id = `${index}:cup`;
    await click('dining-cup');
    assert.equal((await state()).diningHeldId, id);
    await kitchenFromTable(5.19);
    await click('kitchen-tap');
    await click('kitchen-fill');
    await click('kitchen-drink');
    await click('kitchen-tap');
    await washAndRack(id);
    if (index) await tableFromKitchen(0);
  }
  await drag(-80, 78);
  await shot('26-dinner-clean-rack.png');
  const cleaned = await save();
  assert.deepEqual(cleaned.water, { tap: false, cups: [0, 0] });
  for (const id of dishIds) assert.deepEqual(cleaned.dinner.items[id], { at: 'rack', condition: 'clean' });
  assert.equal(cleaned.dinner.completed, true);
  assert.equal(await button('coins').textContent(), '205');
  await click('furnishing-grant');
  const funded = await save();
  assert.equal(funded.furnishingClaimed, true);
  assert.ok(await button('furnishing-grant').isHidden());
  await page.reload();
  await ready();
  assert.deepEqual(await save(), funded);
  assert.equal(Number(await button('coins').textContent()), 205 + furnishingCredit);
  assert.deepEqual(await dishes(), cleaned.dinner.items);
  assert.deepEqual(errors, []);
  assert.deepEqual(external, []);
  console.log('PASS wash two plates and two cups individually, return all four to the rack, claim furnishing credit once, and persist locations and balance');
  if (recording) {
    const video = page.video();
    await page.close();
    console.log(`Replay: ${await video.path()}`);
  }
} finally {
  await browser.close();
}
