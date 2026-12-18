import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { depth, hallDepth, isWalkable, markers, rooms, spawn, width } from '../../world/rooms/apartment-whitebox/plan.mjs';
import { rollingDisplay, walnutCollisions, walnutFurniture, walnutStaticCollisions } from '../../world/rooms/apartment-whitebox/walnut-plan.mjs';
import { walnutLights } from '../../world/rooms/apartment-whitebox/walnut-lighting.mjs';
import { actions, activityPlans, applyAction, dinnerActivity, dispatchApartmentAction, initialState, nearbyStations, stations } from '../../world/rooms/apartment-whitebox/apartment-actions.mjs';
import { diningPlates, plateGrip, plateRack, plateReach } from '../../world/rooms/apartment-whitebox/dining-plate-plan.mjs';

const output = resolve(process.argv[2] ?? 'world/tmp/apartment-walnut');
const binary = await readFile(join(output, 'apartment-walnut.glb'));
assert.equal(binary.toString('ascii', 0, 4), 'glTF');
assert.equal(binary.readUInt32LE(4), 2);
assert.equal(binary.readUInt32LE(8), binary.length);
assert.ok(binary.length <= 8 * 1024 * 1024);
const gltf = JSON.parse(binary.toString('utf8', 20, 20 + binary.readUInt32LE(12)));
const nodes = new Map(gltf.nodes.map((node) => [node.name, node]));
const materials = new Map(gltf.materials.map((material) => [material.name, material]));
const layout = JSON.parse(await readFile(join(output, 'apartment-layout.json'), 'utf8'));
assert.deepEqual(layout.furniture, walnutFurniture);
assert.deepEqual(layout.rollingDisplay, rollingDisplay);
assert.deepEqual(layout.collision.footprints, walnutCollisions);
assert.deepEqual(layout.rooms, rooms);
assert.deepEqual(layout.markers, markers.slice(0, 2));
assert.equal(nodes.get('Furniture_assets').children.length, walnutFurniture.length);
for (const name of ['living-sofa', 'living-media-console', 'Furniture_placeholders', 'living-coffee-table']) {
  assert.equal(nodes.has(name), false, `Old asset still present: ${name}`);
}
for (const name of [rollingDisplay.name, 'rolling_display_surface', 'Walnut_slat_wall', 'Common_area_linear_light']) {
  assert.ok(nodes.has(name), `Asset missing: ${name}`);
}
const detailed = ['dining-table', 'dining-chair-1', 'dining-chair-2', 'dining-chair-3', 'dining-chair-4',
  'kitchen-stool-a', 'kitchen-stool-b', 'study-chair-a', 'study-chair-b',
  'study-drawers-a', 'study-drawers-b', rollingDisplay.dock.name];
for (const id of detailed) {
  assert.equal(nodes.get(id)?.extras?.design_revision, 'walnut-detail', `Missing detailed asset ${id}`);
  assert.ok(nodes.get(id).children?.length);
}
for (const name of ['display_dock_connector', 'display_dock_indicator']) assert.ok(nodes.get(name)?.mesh !== undefined);
const getFurniture = (id) => walnutFurniture.find(([name]) => name === id);
const [, deskX, deskZ, deskW, deskD] = getFurniture('study-double-desk');
for (const side of ['a', 'b']) {
  const [, x, z, w, d, height] = getFurniture(`study-drawers-${side}`);
  const [, , chairZ, , chairD] = getFurniture(`study-chair-${side}`);
  assert.ok(Math.abs(x - deskX) + w / 2 <= deskW / 2 && Math.abs(z - deskZ) + d / 2 <= deskD / 2);
  assert.ok(Math.abs(z - chairZ) - (d + chairD) / 2 >= 0.22);
  assert.ok(height < 0.688);
}
console.log('PASS dining suite, workstation drawer clearance and independent dock geometry');
for (const matName of ['Cream mineral plaster', 'Natural walnut veneer', 'Continuous wide plank floor', 'Brushed ivory quartz', 'Honed ivory stone', 'Warm mineral bathroom tile']) {
  const mat = materials.get(matName);
  assert.ok(mat?.pbrMetallicRoughness?.baseColorTexture && mat.pbrMetallicRoughness.metallicRoughnessTexture && mat.normalTexture, matName);
}
for (const matName of ['Undyed linen upholstery', 'Heavy flax curtain', 'Translucent linen voile',
  'Oat short-pile wool', 'Satin brushed champagne brass', 'Matte ivory stoneware', 'Unglazed terracotta']) {
  const mat = materials.get(matName);
  assert.ok(mat?.pbrMetallicRoughness?.baseColorTexture && mat.pbrMetallicRoughness.metallicRoughnessTexture && mat.normalTexture, matName);
}
const voile = materials.get('Translucent linen voile');
assert.equal(voile.alphaMode, 'BLEND');
assert.ok(voile.doubleSided && voile.pbrMetallicRoughness.baseColorFactor[3] > 0.5 && voile.pbrMetallicRoughness.baseColorFactor[3] < 1);
assert.ok(materials.get('Satin brushed champagne brass').extensions.KHR_materials_anisotropy.anisotropyStrength > 0.35);
for (const facing of ['north', 'corner']) {
  for (const suffix of ['voile_mesh', 'linen_left', 'linen_right']) assert.ok(nodes.has(`Dining_${facing}_${suffix}`));
}
assert.ok(nodes.get('Dining_short_pile_wool_rug_mesh')?.mesh !== undefined);
console.log('PASS linen layers, wool, matte tableware, and anisotropic brass exported with texture maps');
assert.equal(layout.windows.length, 10);
assert.deepEqual(layout.lighting, walnutLights);
assert.equal(layout.story, undefined);
assert.equal(layout.interaction.version, 3);
assert.deepEqual(layout.interaction.stations, stations);
assert.deepEqual(layout.interaction.activities, activityPlans);
assert.equal(stations.length, 19);
assert.equal(Object.keys(actions).length, 28);
assert.equal(new Set(stations.flatMap(({ actions: ids }) => ids)).size, 30);
assert.deepEqual(layout.interaction.plateHandling, { rack: plateRack, reach: plateReach, plates: diningPlates, grip: plateGrip, forward: '-Z at yaw 0' });
assert.equal(activityPlans.length, 5);
assert.equal(dinnerActivity.id, 'four-person-dinner');
assert.equal(dinnerActivity.handoff.phase, 'awaiting-character-animation');
assert.deepEqual(dinnerActivity.handoff.order, ['character-animation', 'agent-integration']);
assert.ok(nodes.has('bath-shower') && nodes.has('primary-shower'));
assert.equal(stations.some(({ id }) => id === 'shower'), false);
assert.equal(layout.interaction.actions.some(({ id }) => id.startsWith('shower.')), false);
assert.equal(layout.interaction.diningSeats.length, 4);
const [tableX, , tableZ] = nodes.get('dining-table').translation;
for (const { id, center: [x, z], setting } of layout.interaction.diningSeats) {
  const [chairX, , chairZ] = nodes.get(id).translation;
  const [plateX, , plateZ] = nodes.get(setting).translation;
  assert.ok(Math.hypot(x - chairX, z - chairZ) < 0.001, `Seat coordinate mismatch: ${id}`);
  assert.equal(Math.sign(x - tableX), Math.sign(plateX), `Seat is on the wrong side of the table: ${id}`);
  assert.equal(Math.sign(z - tableZ), Math.sign(plateZ), `Plate is across the table from chair: ${id}`);
}
function verifyAnchor({ id, position, yaw }, parent, prefix = '') {
  const node = nodes.get(prefix + id);
  assert.ok(node && parent.children.some((i) => gltf.nodes[i] === node), `Missing anchor ${prefix + id}`);
  assert.ok(node.translation.every((value, i) => Math.abs(value - position[i]) < 0.001), `Anchor translation mismatch: ${id}`);
  const [, ry, , rw] = node.rotation ?? [0, 0, 0, 1];
  assert.ok(Math.abs(1 - Math.abs(ry * Math.sin(yaw / 2) + rw * Math.cos(yaw / 2))) < 0.0001, `Anchor yaw mismatch: ${id}`);
}
const anchorRoot = nodes.get('Dining_interaction_anchors');
verifyAnchor(plateRack.stand, anchorRoot);
assert.ok(nodes.get(plateRack.node));
for (const plate of diningPlates) {
  const movable = nodes.get(plate.id);
  assert.ok(movable?.children.some((i) => gltf.nodes[i].mesh !== undefined), `Missing movable ceramic ${plate.id}`);
  verifyAnchor({ id: plate.id, position: plate.rack.position, yaw: plate.rack.yaw }, nodes.get('Interior_details'));
  for (const grip of Object.values(plateGrip)) verifyAnchor(grip, movable, `${plate.id}-`);
  for (const key of ['rack', 'table', 'sink', 'stand', 'seat']) verifyAnchor(plate[key], anchorRoot);
  const pose = nodes.get(plate.setting).translation;
  assert.ok(Math.hypot(plate.table.position[0] - tableX - pose[0], plate.table.position[2] - tableZ - pose[2]) < 0.001);
  assert.equal(layout.interaction.diningSeats.find(({ id }) => id === plate.chair).plate, plate.id);
}
console.log('PASS four independently movable plates, eight grip markers and rack, table, basin, stand and seat transforms');
assert.deepEqual(new Set(layout.interaction.actions.map(({ id }) => id)), new Set(stations.flatMap(({ actions: ids }) => ids)));
assert.ok(gltf.nodes.every(({ name }) => !/^(npc-|dialogue-|resident-)/.test(name)));
for (const name of ['fridge-hinge', 'study-drawers-a-pullout', ...Array.from({ length: 4 }, (_, i) => `dining-setting-${i}`)]) {
  assert.ok(nodes.has(name), `Independently movable GLB node missing: ${name}`);
}
const fresh = initialState();
const actorAt = ({ position: [x, , z] }) => ({ x, z });
const [firstPlate, secondPlate] = diningPlates;
const grab = dispatchApartmentAction(fresh, { id: 'plate.take', position: actorAt(plateRack.stand), plateId: firstPlate.id });
assert.equal(grab.ok, true);
assert.equal(grab.move.commitEvent, 'plate.grasped');
assert.equal(fresh.plateLocations[firstPlate.id], 'rack');
assert.equal(grab.state.plateLocations[firstPlate.id], 'carried');
assert.equal(applyAction(fresh, 'plate.take', actorAt(plateRack.stand), undefined, secondPlate.id), null);
assert.equal(applyAction(grab.state, 'plate.take', actorAt(plateRack.stand)), null);
assert.equal(applyAction(grab.state, 'plate.place', actorAt(plateRack.stand)), null);
assert.equal(applyAction(grab.state, 'plate.place', actorAt(secondPlate.stand)), null);
assert.deepEqual(applyAction(grab.state, 'plate.return', actorAt(plateRack.stand)), fresh);
const placed = dispatchApartmentAction(grab.state, { id: 'plate.place', position: actorAt(firstPlate.stand), plateId: firstPlate.id });
assert.equal(placed.ok, true);
assert.equal(placed.move.commitEvent, 'plate.released');
assert.equal(placed.state.plateLocations[firstPlate.id], 'table');
assert.equal(applyAction(placed.state, 'plate.place', actorAt(firstPlate.stand)), null);
assert.equal(applyAction(fresh, 'fridge.take'), null);
assert.equal(applyAction(fresh, 'fridge.door', spawn), null);
assert.equal(applyAction(fresh, 'sink.drink'), null);
assert.equal(applyAction(fresh, 'shower.wash'), null);
assert.equal(applyAction(fresh, 'table.serve'), null);
assert.equal(applyAction(fresh, 'table.clear'), null);
assert.equal(applyAction(fresh, 'entry.light', undefined, true).entryLight, true);
assert.equal(applyAction(fresh, 'entry.light', undefined, false).entryLight, false);
for (const { name, steps } of activityPlans) {
  let state = initialState();
  for (const { id, desired, plateId } of steps.filter(({ id }) => !id.startsWith('display.'))) {
    state = applyAction(state, id, undefined, desired, plateId);
    assert.ok(state, `Activity ${name} cannot reach ${id}`);
  }
  if (name === '四人晚餐') assert.deepEqual(state, fresh);
}
assert.ok(nearbyStations(17.02, 4.28).some(({ id }) => id === 'fridge'));
const closedWindows = [...nodes.values()].filter((node) => node.extras?.window_closed === true);
assert.equal(closedWindows.length, layout.windows.length);
assert.ok(nodes.has('Corridor_flush_strip_west') && nodes.has('Corridor_flush_strip_east'));
assert.equal(nodes.has('corridor_ceiling_fixture'), false);
const lining = materials.get('Opaque warm curtain lining');
assert.ok(lining && (!lining.alphaMode || lining.alphaMode === 'OPAQUE'));
const liningIndex = gltf.materials.indexOf(lining);
for (const windowNode of closedWindows) {
  assert.ok(gltf.meshes[gltf.nodes[windowNode.children[0]].mesh].primitives.some(({ material }) => material === liningIndex));
  for (const side of ['linen_left', 'linen_right', 'voile_mesh']) {
    assert.ok(nodes.has(windowNode.name.replace('closed_window', side)));
  }
}
console.log('PASS all 10 apertures have opaque lining and closed inner layers, shared lighting configuration');
const floorMaterial = (name) => gltf.meshes[nodes.get(name).mesh].primitives[0].material;
assert.equal(floorMaterial('floor_living'), floorMaterial('floor_dining'));
assert.equal(floorMaterial('floor_living'), floorMaterial('floor_kitchen'));
console.log(`PASS GLB ${binary.length} bytes, PBR wall/wood/stone maps, continuous public floor, no sofa or TV cabinet`);

const provenance = JSON.parse(await readFile(join(output, 'asset-provenance.json'), 'utf8'));
for (const id of ['white_stucco_02', 'black_walnut_veneer_01', 'oak_wood_planks', 'rough_linen', 'poly_wool_herringbone', 'interior_tiles', 'terrazzo_tiles']) {
  const source = provenance.find((item) => item.id === id);
  assert.ok(source?.license === 'CC0-1.0' && source.files.length === 3);
  assert.ok(source.files.every(({ sha256, bytes }) => /^[a-f0-9]{64}$/.test(sha256) && bytes > 0));
  assert.ok(gltf.images.some(({ name }) => name?.includes(id)), `Source maps missing in GLB: ${id}`);
}
const n = 10;
const columns = width * n + 1;
const rows = (depth + hallDepth) * n + 1;
const cell = (x, z) => Math.round(z * n) * columns + Math.round(x * n);
for (const position of [rollingDisplay.parking, rollingDisplay.presentation]) {
  const boxes = [...walnutStaticCollisions, [...position, ...rollingDisplay.footprint]];
  const queue = [cell(spawn.x, spawn.z)];
  const visited = new Set(queue);
  for (let i = 0; i < queue.length; i += 1) {
    const x = queue[i] % columns;
    const z = Math.floor(queue[i] / columns);
    for (const [a, b] of [[x - 1, z], [x + 1, z], [x, z - 1], [x, z + 1]]) {
      const key = b * columns + a;
      if (a < 0 || a >= columns || b < 0 || b >= rows || visited.has(key)) continue;
      if (!isWalkable(a / n, b / n, boxes)) continue;
      visited.add(key);
      queue.push(key);
    }
  }
  for (const { id, point } of rooms) assert.ok(visited.has(cell(...point)), `Room obstructed: ${id}`);
  for (const [id, x, z] of markers) assert.ok(isWalkable(x, z, boxes), `Marker obstructed: ${id}`);
  for (const { id, position: [x, , z] } of [plateRack.stand, ...diningPlates.map(({ stand }) => stand)]) {
    assert.ok(isWalkable(x, z, boxes) && visited.has(cell(x, z)), `Plate approach obstructed: ${id}`);
  }
  for (const station of stations.filter(({ id }) => id !== 'display')) {
    assert.ok(isWalkable(...station.point, boxes) && visited.has(cell(...station.point)), `Station obstructed: ${station.id}`);
  }
}
console.log('PASS all 13 rooms, 18 static interaction stations and all plate approaches accessible at both display positions');

const requireWorld = createRequire(new URL('../../world/package.json', import.meta.url));
const { chromium, devices } = requireWorld('playwright');
const sharp = requireWorld('sharp');
const browser = await chromium.launch({ channel: 'chrome', args: ['--enable-unsafe-swiftshader'] });
const url = pathToFileURL(join(output, 'index.html')).href;
const stageReady = '#stage[data-ready="true"][data-walk-only="true"]';

async function walkAxis(page, axis, destination) {
  const field = axis === 'x' ? 'walkX' : 'walkZ';
  const current = await page.locator('#stage').evaluate((stage, name) => Number(stage.dataset[name]), field);
  if (Math.abs(current - destination) < 0.04) return;
  const direction = Math.sign(destination - current);
  const key = axis === 'x' ? (direction > 0 ? 'd' : 'a') : (direction > 0 ? 's' : 'w');
  await page.keyboard.down(key);
  try {
    await page.waitForFunction(
      ([name, wanted, sign]) => (Number(document.getElementById('stage').dataset[name]) - wanted) * sign >= 0,
      [field, destination, direction],
      { timeout: 35000 },
    );
  } finally {
    await page.keyboard.up(key);
  }
}

async function aim(page, dx, dy) {
  await page.mouse.move(720, 410);
  await page.mouse.down();
  await page.mouse.move(720 + dx, 410 + dy, { steps: 5 });
  await page.mouse.up();
}

async function captureRoom(page, id, dx, dy) {
  await page.waitForSelector(`#stage[data-location="${id}"]`);
  await aim(page, dx, dy);
  await page.screenshot({ path: join(output, `${id}.png`) });
  await aim(page, -dx, -dy);
  console.log(`PASS walked into and reviewed ${id}`);
}

async function openActions(page) {
  await page.locator('#household-prompt').waitFor({ state: 'visible' });
  await page.keyboard.press('r');
  const dialog = page.getByRole('dialog', { name: '操作附近物件' });
  await dialog.waitFor();
  return dialog;
}

async function perform(dialog, ...ids) {
  for (const id of ids) await dialog.locator(`[data-action="${id}"]`).click();
}

async function closeActions(page) {
  await page.locator('#household-close').click();
  await page.locator('#household-dialog').waitFor({ state: 'hidden' });
}

try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, offline: true });
  const external = [];
  const errors = [];
  page.on('request', (request) => { if (/^https?:/.test(request.url())) external.push(request.url()); });
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
  await page.goto(url);
  await page.waitForSelector(stageReady, { timeout: 60000 }).catch((error) => {
    throw new Error(`Preview did not start. Browser errors: ${errors.join(' | ')}`, { cause: error });
  });
  assert.equal(await page.locator('aside, #room-buttons, #overview, #labels, #story-dialog').count(), 0);
  const canvas = await page.locator('canvas').boundingBox();
  assert.equal(canvas.width, 1440);
  assert.equal(canvas.height, 900);
  await page.waitForSelector('#stage[data-location="elevator"][data-mode="walk"]');
  await page.getByRole('button', { name: '互动点', exact: true }).click();
  const index = page.getByRole('dialog', { name: '公寓互动点' });
  await index.waitFor();
  assert.equal(await index.locator('dl > div').count(), new Set(stations.map(({ room }) => room)).size);
  assert.match(await index.locator('[data-room="kitchen"]').textContent(), /接水喝水.*烹饪/);
  assert.match(await index.locator('[data-room="gym"]').textContent(), /跑步机/);
  assert.match(await index.locator('[data-room="living"]').textContent(), /推屏.*投放媒体/);
  assert.match(await index.locator('#interaction-handoff').textContent(), /四人晚餐.*人物动作.*Agent/);
  assert.doesNotMatch(await index.textContent(), /洗澡|淋浴|花洒/);
  await page.keyboard.press('r');
  assert.ok(await index.isVisible());
  await page.screenshot({ path: join(output, 'interaction-index.png') });
  await page.keyboard.press('Escape');
  await index.waitFor({ state: 'hidden' });
  console.log('PASS interaction directory exposes all active rooms, dinner handoff, and no shower operation');
  await captureRoom(page, 'elevator', -615, 9);
  await walkAxis(page, 'z', 11.71);
  await captureRoom(page, 'entry', -430, 45);
  const lightShot = { clip: { x: 360, y: 180, width: 720, height: 350 } };
  const lit = await page.screenshot(lightShot);
  await perform(await openActions(page), 'entry.light');
  await page.waitForSelector('#stage[data-entry-light="false"]');
  await closeActions(page);
  const unlit = await page.screenshot(lightShot);
  const samples = await Promise.all([lit, unlit].map((shot) => sharp(shot).raw().toBuffer()));
  const meanDiff = samples[0].reduce((sum, value, i) => sum + Math.abs(value - samples[1][i]), 0) / samples[0].length;
  assert.ok(meanDiff > 1.5, `Light switch did not change scene brightness: ${meanDiff}`);
  console.log(`PASS entry lights change rendered pixels (mean RGB delta ${meanDiff.toFixed(2)})`);
  await perform(await openActions(page), 'entry.light');
  await closeActions(page);
  await walkAxis(page, 'z', 8.17);
  await captureRoom(page, 'corridor', -311, 9);
  await walkAxis(page, 'z', 4.65);
  await page.waitForSelector('#stage[data-location="living"]');
  console.log('PASS offline fullscreen first-person walk from elevator into living room');

  await walkAxis(page, 'z', 5.37);
  await aim(page, 185, 10);
  await page.screenshot({ path: join(output, 'open-living.png') });
  await aim(page, -185, -10);
  await walkAxis(page, 'z', 4.65);
  await page.getByRole('button', { name: '移动显示屏' }).waitFor({ state: 'visible' });
  await page.waitForSelector('#stage[data-display="parking"][data-dock="connected"]');
  assert.ok(await page.getByText('已接入充电底座').isVisible());
  await aim(page, -198, 115);
  await page.screenshot({ path: join(output, 'charging-dock.png') });
  await aim(page, 198, -115);
  await page.keyboard.press('e');
  await page.waitForSelector('#stage[data-display="presentation"][data-dock="empty"]', { timeout: 18000 });

  await page.getByRole('button', { name: '回电梯厅' }).click();
  await page.waitForSelector('#stage[data-location="elevator"]');
  await walkAxis(page, 'z', 5.52);
  await walkAxis(page, 'x', 10.36);
  await page.getByRole('button', { name: '投放本地媒体' }).waitFor({ state: 'visible' });
  const mediaImage = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 128;
    canvas.height = 72;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#381f30';
    ctx.fillRect(0, 0, 128, 72);
    ctx.fillStyle = '#e9ce94';
    ctx.fillRect(25, 18, 78, 36);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  await page.locator('#media-file').setInputFiles({ name: 'local-sample.png', mimeType: 'image/png', buffer: Buffer.from(mediaImage, 'base64') });
  await page.waitForSelector('#stage[data-media="image"]');
  await page.screenshot({ path: join(output, 'rolling-display.png') });
  // 32×18 two-frame VP8 fixture generated with FFmpeg from a solid-color
  // source and drawbox. A headless canvas recorder can emit header-only WebM.
  const mediaVideo = Buffer.from(
    'GkXfowEAAAAAAAAfQoaBAUL3gQFC8oEEQvOBCEKChHdlYm1Ch4ECQoWBAhhTgGcB/////////xFNm3RALE27i1OrhBVJqWZTrIHlTbuMU6uEFlSua1OsggEjTbuMU6uEElTDZ1OsggFq7AEAAAAAAACqAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmAQAAAAAAADIq17GDD0JATYCNTGF2ZjU4LjI0LjEwMVdBjUxhdmY1OC4yNC4xMDHsAQAAAAAAAAIAABZUrmsBAAAAAAAAO64BAAAAAAAAMteBAXPFgQGcgQAitZyDdW5khoVWX1ZQOIOBASPjg4QO5rKA4AEAAAAAAAAGsIEguoESElTDZwEAAAAAAAB7c3MBAAAAAAAALmPAAQAAAAAAAABnyAEAAAAAAAAaRaOHRU5DT0RFUkSHjUxhdmY1OC4yNC4xMDFzcwEAAAAAAAA5Y8ABAAAAAAAABGPFgQFnyAEAAAAAAAAhRaOHRU5DT0RFUkSHlExhdmM1OC40Mi4xMDIgbGlidnB4H0O2dQEAAAAAAADU54EAo0CygQAAgLAFAJ0BKiAAEgAARwiFhYiFhIgCAgLsvgfoH4q0oHwAaGA0k3/n/5f4PPIlGKUFhzLtNFo+HYD+/i8T//9+r2P/z//75nDn6LA4K7TL5BBINPf/eDT6+iyLK5HbYfjcEiV//x17XodtaE8T0Z1lMuQN+gqdBrsXhS///ULm/9HpDhU7+kL9f/xY+mCf6G0Hr9Qt+v/4uNM2+z+iEkB127EWB8I0JMHlAsO/oTFEAKOagQD6ANEBAAEQEAAYAB5AL/QAuMcAlwRa4AA=',
    'base64',
  );
  await page.locator('#media-file').setInputFiles({ name: 'local-sample.webm', mimeType: 'video/webm', buffer: mediaVideo });
  await page.waitForSelector('#stage[data-media="video"]');
  await page.keyboard.press('e');
  await page.waitForSelector('#stage[data-display="parking"][data-dock="connected"]', { timeout: 18000 });
  console.log('PASS cart docks, disconnects, redocks, and retains local image and video playback');

  await page.getByRole('button', { name: '回电梯厅' }).click();
  await walkAxis(page, 'z', 6.78);
  await walkAxis(page, 'x', 13.51);
  await walkAxis(page, 'z', 4.29);
  await aim(page, 98, 46);
  await page.screenshot({ path: join(output, 'walnut-dining.png') });
  await aim(page, -98, -46);
  await walkAxis(page, 'x', 13.19);
  await walkAxis(page, 'z', 2.40);
  let dialog = await openActions(page);
  assert.ok(await dialog.locator('[data-action="table.serve"]').isDisabled());
  assert.ok(await dialog.locator('[data-action="plate.place"]').isDisabled());
  await closeActions(page);
  await aim(page, 268, 93);
  await page.screenshot({ path: join(output, 'dining-material-detail.png') });
  await aim(page, -268, -93);
  await walkAxis(page, 'z', 4.22);
  await walkAxis(page, 'x', 17.02);
  dialog = await openActions(page);
  assert.ok(await dialog.locator('[data-action="fridge.take"]').isDisabled());
  await perform(dialog, 'fridge.door');
  await page.waitForSelector('#stage[data-fridge-open="true"]');
  await closeActions(page);
  await aim(page, 143, 17);
  await page.screenshot({ path: join(output, 'kitchen-fridge-open.png') });
  await aim(page, -143, -17);
  await perform(await openActions(page), 'fridge.take', 'fridge.door', 'sink.tap', 'sink.cup');
  await page.waitForSelector('#stage[data-cup="true"]');
  await perform(dialog, 'sink.drink', 'sink.wash', 'sink.tap');
  await page.waitForSelector('#stage[data-meal="washed"][data-cup="false"][data-tap="false"]');
  await closeActions(page);
  await walkAxis(page, 'x', 14.11);
  await walkAxis(page, 'z', 5.48);
  await perform(await openActions(page), 'prep.cut');
  await closeActions(page);
  await walkAxis(page, 'z', 4.22);
  await walkAxis(page, 'x', 17.40);
  await walkAxis(page, 'z', 5.53);
  dialog = await openActions(page);
  assert.ok(await dialog.locator('[data-action="stove.cook"]').isDisabled());
  await perform(dialog, 'stove.power', 'stove.cook', 'stove.plate', 'stove.power');
  await page.waitForSelector('#stage[data-meal="plated"][data-stove="false"]');
  await closeActions(page);
  for (const [i, plate] of diningPlates.entries()) {
    await walkAxis(page, 'z', plateRack.stand.position[2]);
    await walkAxis(page, 'x', plateRack.stand.position[0]);
    if (i === 0) {
      await aim(page, -628, 135);
      await page.screenshot({ path: join(output, 'plate-rack.png') });
      await aim(page, 628, -135);
    }
    dialog = await openActions(page);
    await perform(dialog, 'plate.take');
    assert.ok(await dialog.locator('[data-action="plate.take"]').isDisabled());
    if (i === 0) {
      await perform(dialog, 'plate.return');
      await page.waitForSelector('#stage[data-plate-carry=""][data-plate1="rack"]');
      await perform(dialog, 'plate.take');
    }
    await page.waitForSelector(`#stage[data-plate-carry="${plate.id}"][data-plate-event="plate.grasped"]`);
    await closeActions(page);
    const [standX, , standZ] = plate.stand.position;
    await walkAxis(page, 'x', standX < 15 ? standX - 0.045 : standX + 0.05);
    await walkAxis(page, 'z', standZ);
    if (i === 0) {
      await aim(page, 314, 92);
      const carryPhoto = await page.screenshot({ path: join(output, 'plate-carry.png') });
      await perform(await openActions(page), 'plate.place');
      await closeActions(page);
      const placedPhoto = await page.screenshot({ path: join(output, 'plate-placed.png') });
      const crop = { left: 760, top: 665, width: 350, height: 177 };
      const samples = await Promise.all([carryPhoto, placedPhoto].map((shot) => sharp(shot).extract(crop).raw().toBuffer()));
      const diff = samples[0].reduce((sum, value, p) => sum + Math.abs(value - samples[1][p]), 0) / samples[0].length;
      assert.ok(diff > 3, `Carried plate did not change view pixels: ${diff}`);
      await aim(page, -314, -92);
    } else {
      await perform(await openActions(page), 'plate.place');
      await closeActions(page);
    }
    await page.waitForSelector(`#stage[data-plate-carry=""][data-plate${plate.number}="table"][data-plate-count-on-table="${i + 1}"][data-plate-event="plate.released"]`);
  }
  console.log('PASS walked each of the four real plates from the rack to its own seat, verified put-back and rendered carry');
  await walkAxis(page, 'z', 4.23);
  await walkAxis(page, 'x', 13.22);
  await walkAxis(page, 'z', 2.45);
  dialog = await openActions(page);
  await perform(dialog, 'table.serve');
  await page.waitForSelector('#stage[data-portions="4"]');
  assert.ok(await dialog.locator('[data-action="table.clear"]').isDisabled());
  await page.screenshot({ path: join(output, 'table-controls.png') });
  await closeActions(page);
  await aim(page, 268, 93);
  await page.screenshot({ path: join(output, 'dinner-served.png') });
  await aim(page, -268, -93);
  await perform(await openActions(page), ...Array(4).fill('table.eat'), 'table.clear');
  await page.waitForSelector('#stage[data-portions="0"][data-meal="dirty"][data-plates="false"]');
  await closeActions(page);
  await walkAxis(page, 'z', 4.23);
  await walkAxis(page, 'x', 17.02);
  await perform(await openActions(page), 'sink.tap', 'sink.dishes', 'sink.tap');
  await page.waitForSelector('#stage[data-meal="idle"][data-tap="false"]');
  await closeActions(page);
  console.log('PASS four-portion dinner from fridge through cleanup and drink-water loop, with prerequisite guards');

  await page.getByRole('button', { name: '回电梯厅' }).click();
  await walkAxis(page, 'z', 8.18);
  await walkAxis(page, 'x', 16.15);
  await walkAxis(page, 'z', 11.3);
  await page.waitForSelector('#stage[data-location="study"]');
  await walkAxis(page, 'x', 15.17);
  await aim(page, 314, 38);
  await page.screenshot({ path: join(output, 'walnut-study.png') });
  await aim(page, -314, -38);
  await walkAxis(page, 'z', 9.9);
  await walkAxis(page, 'x', 16.15);
  await perform(await openActions(page), 'study.drawer');
  await page.waitForSelector('#stage[data-drawer-open="true"]');
  await perform(page.getByRole('dialog'), 'study.drawer');
  await closeActions(page);
  await walkAxis(page, 'z', 8.19);
  for (const [id, x, z, dx, dy] of [
    ['gym', 13.47, 10.39, -605, 42],
    ['bath-a', 10.76, 10.32, 540, 54],
    ['bed-b', 5.80, 10.40, -485, 40],
    ['bed-a', 2.52, 10.41, -486, 40],
  ]) {
    await walkAxis(page, 'x', x);
    await walkAxis(page, 'z', z);
    await captureRoom(page, id, dx, dy);
    if (id === 'gym') {
      const controls = await openActions(page);
      await perform(controls, 'gym.power');
      await page.waitForSelector('#stage[data-treadmill="true"]');
      await perform(controls, 'gym.power');
      await closeActions(page);
    }
    if (id === 'bath-a') {
      await perform(await openActions(page), 'bath.light');
      await page.waitForSelector('#stage[data-bath-light="false"]');
      await perform(page.getByRole('dialog'), 'bath.light');
      await closeActions(page);
      await walkAxis(page, 'x', 11.12);
      await walkAxis(page, 'z', 11.12);
      await page.locator('#household-prompt').waitFor({ state: 'hidden' });
      await page.keyboard.press('r');
      assert.equal(await page.locator('#household-dialog').isVisible(), false);
      await walkAxis(page, 'z', 10.14);
      await walkAxis(page, 'x', 10.76);
    }
    await walkAxis(page, 'z', 8.18);
  }
  await walkAxis(page, 'x', 5.10);
  await walkAxis(page, 'z', 3.57);
  await captureRoom(page, 'primary', -207, 35);
  await walkAxis(page, 'x', 2.77);
  await walkAxis(page, 'z', 5.43);
  await captureRoom(page, 'ensuite', -591, 51);
  console.log('PASS drawer, treadmill and bath light work, shower and dialogue actions absent');
  assert.deepEqual(errors, []);
  assert.deepEqual(external, []);
  console.log('PASS physically walked to both walnut desk seats, screenshots captured, no browser errors or external requests');

  await page.close();
  const mobile = await browser.newPage({ ...devices['Pixel 5'], offline: true });
  await mobile.goto(url);
  await mobile.waitForSelector(stageReady, { timeout: 60000 });
  assert.ok(await mobile.getByRole('button', { name: '前进' }).isVisible());
  assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth === innerWidth));
  await mobile.getByRole('button', { name: '互动点', exact: true }).tap();
  const mobileIndex = mobile.getByRole('dialog', { name: '公寓互动点' });
  assert.ok(await mobileIndex.isVisible());
  await mobileIndex.getByRole('button', { name: '返回漫游' }).tap();
  await mobileIndex.waitFor({ state: 'hidden' });
  console.log('PASS emulated mobile fullscreen and touch-move controls');
  await mobile.close();

  if (process.env.APARTMENT_WALNUT_URL) {
    const dev = await browser.newPage();
    const response = await dev.goto(process.env.APARTMENT_WALNUT_URL);
    assert.equal(response.status(), 200);
    await dev.waitForSelector(stageReady, { timeout: 60000 });
    console.log('PASS walnut view on the existing AIO local service');
  }
} finally {
  await browser.close();
}
