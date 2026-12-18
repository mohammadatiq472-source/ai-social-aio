import * as THREE from 'three';
import { createBedroom } from '../home-showroom/bedroom-scene.mjs';
import { room, spawn } from '../home-showroom/layout.mjs';
import { createBuildCamera } from './build-camera.mjs';
import { createFurniturePicker } from './furniture-picker.mjs';
import { loadResident } from './resident-review.mjs';
import { createDiningAssets, furniturePreviews } from './dining-assets.mjs';
import { createCompactFurniture } from './compact-furniture.mjs';
import { cartRoute, displayReachable, dockFootprint } from './display-layout.mjs';
import { createHomeDisplay } from './display-runtime.mjs';
import { chairBounds, chairVariant, diningSeats } from './dining-layout.mjs';
import { createDiningRuntime, ghostCopy } from './dining-runtime.mjs';
import { dinnerCommands, dishIds, foodHeld } from './dinner-state.mjs';
import { handsOccupied, linenLocation, wardrobeCommands } from './wardrobe-state.mjs';
import { createPlacementFeedback } from './placement-feedback.mjs';
import { createLivingRoomScene } from './expansion-scene.mjs';
import { createKitchenScene } from './kitchen-scene.mjs';
import { createBedroomExpansion } from './bedroom-expansion.mjs';
import { createBedRest } from './bedroom-rest.mjs';
import { createEntryScene } from './entry-scene.mjs';
import { createEntryControls } from './entry-controls.mjs';
import { entryLeaf, entrySweep, entryZone, foyer, gallery, lift, liftButton, liftMouth } from './entry-layout.mjs';
import { carFloor, createLiftJourney, doorAtFloor, floors, fullyInCabin, groundWalkable } from './lift-floors.mjs';
import { bedroomDoor, bedroomDoorSweep, bedroomRoom, canReachAcrossRooms, fridge, fridgeSweep, hasBedroom, hasKitchen,
  hasLivingRoom, homeStructure, homeWalkable, junction, kitchenRoom, livingRoom, nearBedroomDoor, nearBedroomStation,
  nearKitchenStation } from './home-spaces.mjs';
import { createLayoutExample, examples } from './layout-examples.mjs';
import { catalogue, coins, compactIds, displayProblem, doorway, floorBox, furnishedBed, furnishingCredit, layoutProblem, nearBedSide,
  newHome, nextExpansion, obstaclesOf, propose, proposeChair, proposeExpansion, restore, storageKey } from './home-state.mjs';

const $ = (id) => document.getElementById(id);
const stage = $('stage');
const beddingIds = ['pillow', 'blanket'];
const directions = {
  KeyW: [0, -1], ArrowUp: [0, -1], KeyA: [-1, 0], ArrowLeft: [-1, 0],
  KeyS: [0, 1], ArrowDown: [0, 1], KeyD: [1, 0], ArrowRight: [1, 0],
};
const snap = (number) => Math.round(number * 20) / 20;

async function start() {
  const { renderer, scene, canvas, walls, doorTop, roof, furniture, lamp, light, bulb, bulbAnchor,
    lampBounds, boundsByBed, modelsByBed, accessories, fitted, diningTable, displayKit, roomMaterials, setNight } = await createBedroom(stage, { alternateSlots: true });
  scene.background.setHex(0xffffff);
  canvas.setAttribute('aria-label', '住宅三维画面');
  const diningAssets = createDiningAssets(diningTable, roomMaterials.scannedMaps);
  const compact = createCompactFurniture();
  const bounds = { ...boundsByBed, lamp: lampBounds, ...diningAssets.bounds, ...compact.bounds };
  const models = { ...modelsByBed, lamp, ...compact.models };
  const floorCamera = new THREE.PerspectiveCamera(61, 1, 0.04, 22);
  scene.add(floorCamera);
  const player = { ...spawn };
  const keys = new Set();
  let drag;
  const buildPointers = new Set();
  let buildTap = null;
  let building = false;
  let fillStarted = null;
  let needsFrame = true;
  let priorRaw;
  let home = newHome();
  let loadError = '';
  const redraw = (shadows = false) => {
    if (shadows) renderer.shadowMap.needsUpdate = true;
    needsFrame = true;
  };
  const display = createHomeDisplay(displayKit, furniture, stage, redraw, (message) => {
    loadError = message;
    redraw();
  });
  const example = LAYOUT_REVIEW ? (location.hash.slice(1) || 'studio') : '';
  try {
    if (LAYOUT_REVIEW) {
      home = createLayoutExample(example, bounds, player);
    } else {
      priorRaw = localStorage.getItem(storageKey);
      home = restore(priorRaw, bounds);
    }
  } catch {
    loadError = '存档无法读取。当前显示空房。';
  }
  if (LAYOUT_REVIEW) {
    stage.dataset.example = Object.hasOwn(examples, example) ? example : '';
    stage.dataset.layoutBounds = JSON.stringify(bounds);
    stage.dataset.layoutError = loadError;
    $('layout-links').hidden = false;
    for (const link of $('layout-links').querySelectorAll('a')) {
      if (link.hash.slice(1) === example) link.setAttribute('aria-current', 'page');
      link.onclick = (event) => {
        event.preventDefault();
        if (link.hash !== location.hash) {
          window.history.replaceState(null, '', link.hash);
          location.reload();
        }
      };
    }
  }
  let colliders = [];
  let selection = null;
  let expansionPending = null;
  const history = [];
  const picker = new THREE.Raycaster();
  const floor = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  const slab = new THREE.Mesh(new THREE.BoxGeometry(room.east - room.west + 0.20, 0.20, room.south - room.north + 0.20),
    new THREE.MeshStandardMaterial({ color: 0x816d5a, roughness: 0.88 }));
  slab.position.y = -0.101;
  slab.visible = false;
  scene.add(slab);
  const guide = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({
    color: 0xecbc79, transparent: true, opacity: 0.32, depthWrite: false,
  }));
  guide.rotation.x = -Math.PI / 2;
  guide.position.set(0, 0.004, (doorway.north + doorway.south) / 2);
  guide.scale.set(doorway.east - doorway.west, doorway.south - doorway.north, 1);
  guide.visible = false;
  scene.add(guide);
  const showPlacement = createPlacementFeedback(scene, stage);
  const ghost = new THREE.Group();
  scene.add(ghost);
  const ghosts = Object.fromEntries(Object.entries(models).map(([id, model]) => {
    return [id, { clone: ghostCopy(model), y: model.position.y }];
  }));
  const displayGhost = ghostCopy(display.preview);
  const ghostBedding = Object.fromEntries(accessories.map(({ prop }, i) => {
    const clone = prop.clone(true);
    clone.traverse((node) => { if (node.isMesh) node.castShadow = false; });
    return [beddingIds[i], clone];
  }));
  const baselineY = Object.fromEntries(Object.entries(models).map(([id, object]) => [id, object.position.y]));
  const shop = $('shop');
  const previewData = $('furniture-previews');
  const previews = { ...JSON.parse(previewData.textContent), ...furniturePreviews(renderer, scene, diningAssets, {
    ...compact.models, display: display.preview,
  }) };
  const openFurniturePicker = createFurniturePicker(shop, previews, (id) => {
    const { slot } = catalogue[id];
    const placed = slot === 'chairs' ? home.dining.chairs && chairVariant(home.dining) === id
      : slot === 'pendant' ? home.dining.pendant === id
        : home.bed?.id === id || home.lamp?.id === id || home[id] === true
          || home.dining.table?.id === id || home.dining[id] === true || home[id]?.id === id;
    if (placed) return '已摆放';
    return home.owned.includes(id) ? '已拥有' : `${catalogue[id].price} 币`;
  }, choose);
  previewData.remove();

  const dining = createDiningRuntime(diningAssets, furniture, floorCamera, player, stage, redraw);
  const furnitureMoving = () => display.moving || dining.chairMoving;
  const resident = await loadResident(scene, stage, obstaclesOf(home, bounds), player, redraw,
    (box) => !layoutProblem(home, bounds, player, box));
  const buildView = createBuildCamera(canvas, walls, doorTop, redraw);
  const updateLivingRoom = createLivingRoomScene(scene, walls.east, roomMaterials);
  const kitchenScene = createKitchenScene(scene, roomMaterials, floorCamera);
  const bedroomScene = createBedroomExpansion(scene, roomMaterials, floorCamera);
  const entryScene = createEntryScene(scene, roomMaterials);
  const entryControls = createEntryControls(player);
  const journey = createLiftJourney();
  const atHomeFloor = () => journey.floor === 'home' && !journey.aboard;
  const bedRest = createBedRest(player, modelsByBed, boundsByBed);
  const exitPosition = () => atHomeFloor() ? entryControls.exitPosition ?? bedRest.exitPosition ?? dining.exitPosition : spawn;
  const expandButton = $('expand-home');
  const tapButton = $('kitchen-tap');
  const fillButton = $('kitchen-fill');
  const drinkButton = $('kitchen-drink');
  const grantButton = $('furnishing-grant');
  const dinnerButtons = [...document.querySelectorAll('[data-dinner]')];
  const kitchenHud = $('kitchen-hud');
  const kitchenButtons = [...kitchenHud.querySelectorAll('button')];
  const bedroomHud = $('bedroom-hud');
  const bedroomButtons = Object.fromEntries([...bedroomHud.querySelectorAll('button')].map((button) => [button.id, button]));
  const entryHud = $('entry-hud');
  const entryButtons = [...entryHud.querySelectorAll('button')];
  const displayMove = $('display-move');
  const displayPower = $('display-power');
  const displayMedia = $('display-media');
  const displayFile = $('display-file');
  const roomBuilt = () => hasLivingRoom(home.rooms);
  const kitchenBuilt = () => hasKitchen(home.rooms);
  const bedroomBuilt = () => hasBedroom(home.rooms);
  const entryBuilt = () => home.rooms.includes(foyer.id);
  function saveEntry(next) {
    loadError = commit({ ...home, entry: next });
    redraw();
    return loadError;
  }
  function liftActions() {
    const aboard = fullyInCabin(player);
    const floor = journey.floor;
    const carHere = carFloor(home.entry) === floor;
    const related = aboard || (floor === 'home' ? entryZone(player.x, player.z) === 'elevator-hall' : player.z < liftMouth.south)
      && Math.hypot(player.x - liftButton.x, player.z - liftButton.z) <= 1.50;
    if (!related || journey.busy || entryControls.seated) return {};
    if (!carHere) return { 'entry-lift': { label: '呼叫电梯', run: () => journey.start(home.entry, floor, false, saveEntry) } };

    const clear = floor === 'home' ? homeWalkable(player.x, player.z, [liftMouth], home.rooms)
      : groundWalkable(player.x, player.z, false);
    const actions = {
      'entry-lift': {
        label: clear ? home.entry.lift ? '关电梯门' : aboard ? '开电梯门' : '呼叫电梯' : '请让开电梯门',
        run: clear ? () => saveEntry({ ...home.entry, lift: !home.entry.lift }) : undefined, disabled: !clear,
      },
    };
    if (aboard && clear) {
      const to = floor === 'home' ? 'ground' : 'home';
      actions[`lift-to-${to}`] = { label: floors[to].label, run: () => journey.start(home.entry, to, true, saveEntry) };
    }
    return actions;
  }
  function entryActions() {
    if (building || !entryBuilt() || dining.seated || bedRest.mode || fillStarted !== null || journey.aboard || furnitureMoving()) return {};
    return {
      ...(atHomeFloor() ? entryControls.actions(home, (next) => { loadError = commit(next); redraw(); }) : {}),
      ...liftActions(),
    };
  }
  function syncExpansion() {
    const expanded = roomBuilt();
    const nextRoom = nextExpansion(home.rooms);
    expandButton.hidden = !nextRoom || Boolean(selection || expansionPending);
    expandButton.title = nextRoom ? `查看${nextRoom.label}扩建` : '';
    const layoutEast = bedroomBuilt() || expansionPending?.id === 'bedroom' ? bedroomRoom.east
      : expanded || expansionPending?.id === 'living' ? livingRoom.east : room.east;
    const kitchenDepth = kitchenBuilt() || expansionPending?.id === 'kitchen' ? room.north - kitchenRoom.north : 0;
    const showEntry = entryBuilt() || expansionPending?.id === foyer.id;
    buildView.setExtraWidth(layoutEast - room.east, kitchenDepth, showEntry ? room.west - gallery.west : 0,
      showEntry ? lift.south - room.south : 0);
    stage.dataset.expansion = expanded ? 'built' : expansionPending ? 'preview' : '';
    stage.dataset.kitchen = kitchenBuilt() ? 'built' : expansionPending?.id === 'kitchen' ? 'preview' : '';
    stage.dataset.bedroom = bedroomBuilt() ? 'built' : expansionPending?.id === 'bedroom' ? 'preview' : '';
    stage.dataset.foyer = entryBuilt() ? 'built' : expansionPending?.id === foyer.id ? 'preview' : '';
    redraw(true);
  }
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const nearDisplay = () => !building && atHomeFloor() && home.display && fillStarted === null && !dining.chairMoving
    && !dining.seated && !bedRest.mode && !entryControls.seated
    && displayReachable(player, home.display, home.rooms, home.bedroom.door, home.entry.door);

  function pushDisplay() {
    if (!nearDisplay() || display.moving) return;
    const route = cartRoute(home.display);
    const issue = displayProblem(home, bounds, resident?.box);
    if (issue || !homeWalkable(player.x, player.z, [route], home.rooms)) {
      loadError = issue?.reason ?? '请让开移动屏的推行路线。';
      redraw();
      return;
    }
    keys.clear();
    loadError = '';
    display.move((park) => commit({ ...home, display: { ...home.display, park } }));
  }
  const nearLamp = () => atHomeFloor() && home.lamp && Math.hypot(player.x - home.lamp.x, player.z - home.lamp.z) <= 1.45
    && canReachAcrossRooms(player, home.lamp, home.rooms, home.bedroom.door, home.entry.door);
  const nearSink = () => atHomeFloor() && kitchenBuilt() && nearKitchenStation(player, 'sink');
  const sinkFree = () => dishIds.every((id) => home.dinner.items[id].at !== 'sink');
  function currentDinnerCommands() {
    if (building || !atHomeFloor() || bedRest.mode || entryControls.seated || fillStarted !== null || furnitureMoving()) return {};
    return dinnerCommands(home, {
      ...dining.tableContext(),
      handBusy: linenLocation(home) === 'hand',
      kitchen: kitchenBuilt(),
      near: (station) => !dining.seated && nearKitchenStation(player, station),
      doorClear: homeWalkable(player.x, player.z, [fridgeSweep], home.rooms),
      fridgeReady: kitchenScene.fridgeAngle < -fridge.openAngle * .85,
    });
  }
  function useDinnerCommand(id) {
    const action = currentDinnerCommands()[id];
    if (!action) return;
    loadError = commit(action.next);
    redraw();
  }
  const canClaim = () => !building && atHomeFloor() && !bedRest.mode && fillStarted === null && !home.furnishingClaimed && !furnitureMoving()
    && ((kitchenBuilt() && home.dinner.completed && nearKitchenStation(player, 'rack'))
      || (furnishedBed(home) && nearBedSide(player.x, player.z, home.bed, floorBox(bounds[home.bed.id], home.bed))));

  function bedroomActions() {
    if (building || !atHomeFloor() || !bedroomBuilt() || dining.seated || fillStarted !== null || furnitureMoving()) return {};
    const { door, light, wardrobe } = home.bedroom;
    const actions = {};
    const toggle = (key, label) => {
      actions[`bedroom-${key}`] = { label, run: () => {
        loadError = commit({ ...home, bedroom: { ...home.bedroom, [key]: !home.bedroom[key] } });
        redraw();
      } };
    };
    if (bedRest.mode || nearBedroomStation(player, 'light')) toggle('light', light ? '关床头灯' : '开床头灯');
    if (bedRest.mode) {
      if (bedRest.mode === 'sit') actions['bedroom-lie'] = { label: '躺下', run: () => bedRest.lie() };
      actions['bedroom-stand'] = { label: '起身', run: () => bedRest.stand() };
      return actions;
    }
    if (nearBedroomDoor(player)) {
      const clear = homeWalkable(player.x, player.z, [bedroomDoorSweep], home.rooms);
      if (clear) toggle('door', door ? '关卧室门' : '开卧室门');
      else actions['bedroom-door'] = { label: '让开门扇', disabled: true };
    }
    if (nearBedroomStation(player, 'wardrobe')) {
      toggle('wardrobe', wardrobe ? '关衣柜' : '开衣柜');
      for (const [id, action] of Object.entries(wardrobeCommands(home, bedroomScene.wardrobeReady))) {
        actions[id] = { ...action, run: action.next ? () => {
          loadError = commit(action.next);
          redraw();
        } : undefined };
      }
    }
    if (!handsOccupied(home)) {
      const contact = bedRest.site(home.bed);
      if (contact) actions['bedroom-sit'] = { label: '坐床边', run: () => bedRest.start(contact) };
    }
    return actions;
  }
  function updateWater(action) {
    if (journey.aboard) return;
    if (building || fillStarted !== null || !kitchenBuilt() || furnitureMoving()) return;
    const water = { ...home.water, cups: [...home.water.cups] };
    const i = dining.heldCupIndex;
    if (action === 'tap' && nearSink()) water.tap = !water.tap;
    else if (action === 'fill' && nearSink() && sinkFree() && water.tap && i !== null && !water.cups[i]) {
      if (!reducedMotion.matches) {
        fillStarted = performance.now();
        keys.clear();
        redraw();
        return;
      }
      water.cups[i] = 1;
    }
    else if (action === 'drink' && i !== null && water.cups[i]) {
      water.cups[i] = 0;
      const cup = `${i}:cup`;
      const items = { ...home.dinner.items, [cup]: { ...home.dinner.items[cup], condition: 'used' } };
      loadError = commit({ ...home, water, dinner: { ...home.dinner, items } });
      redraw();
      return;
    }
    else return;
    loadError = commit({ ...home, water });
    redraw();
  }
  function advanceFill(now) {
    if (fillStarted === null) return false;
    const elapsed = now - fillStarted;
    const reach = THREE.MathUtils.smoothstep(elapsed, 0, 340)
      * (1 - THREE.MathUtils.smoothstep(elapsed, 1120, 1460));
    const level = THREE.MathUtils.clamp((elapsed - 340) / 780, 0, 1);
    dining.updateFill(reach, level);
    redraw();
    if (elapsed < 1460) return elapsed >= 340 && elapsed < 1120;
    fillStarted = null;
    const cups = [...home.water.cups];
    cups[dining.heldCupIndex] = 1;
    loadError = commit({ ...home, water: { ...home.water, cups } });
    if (loadError) dining.updateFill(0, 0);
    return false;
  }
  const onFloor = (id, object, pose) => {
    object.position.set(pose.x, baselineY[id], pose.z);
    object.rotation.y = pose.turn * Math.PI / 2;
  };

  function renderState() {
    for (const model of Object.values(models)) model.removeFromParent();
    for (const { prop } of accessories) prop.removeFromParent();
    if (home.bed) {
      const { id } = home.bed;
      const model = models[id];
      onFloor(id, model, home.bed);
      furniture.add(model);
      const { slots, throwMesh } = fitted[id];
      if (throwMesh) throwMesh.visible = !home.blanket;
      for (const [i, { prop, initialY }] of accessories.entries()) {
        const anchor = slots[i][home.slots[beddingIds[i]]];
        prop.position.set(anchor.x, anchor.y + initialY, anchor.z);
        if (home[beddingIds[i]]) model.add(prop);
      }
      stage.dataset.beddingParents = accessories.map(({ prop }) => prop.parent === model ? id : '').join(',');
    } else stage.dataset.beddingParents = ',';
    if (home.lamp) {
      onFloor('lamp', lamp, home.lamp);
      furniture.add(lamp);
      lamp.updateWorldMatrix(true, true);
      light.position.copy(lamp.localToWorld(bulbAnchor.clone())).y -= 0.11;
    }
    const diningCount = dining.render(home.dining, home.rooms, home.water, home.dinner, home.bedroom.door, home.entry.door);
    const compactPlaced = compactIds.filter((id) => home[id]);
    for (const id of compactPlaced) {
      onFloor(id, models[id], home[id]);
      furniture.add(models[id]);
    }
    display.sync(home.display);
    light.intensity = home.light ? 20 : 0;
    bulb.material.emissive.setHex(home.light ? 0xffcc92 : 0x000000);
    bulb.material.emissiveIntensity = home.light ? 1.5 : 0;
    colliders = obstaclesOf(home, bounds);
    colliders.push(...homeStructure(home.rooms, false, home.bedroom.door, home.entry.door, doorAtFloor(home.entry, 'home')));
    if (resident) colliders.push(resident.box);
    $('coins').textContent = coins(home);
    $('ambience').hidden = !roomBuilt();
    $('ambience').textContent = home.night ? '日间' : '夜间';
    setNight(home.night);
    Object.assign(stage.dataset, {
      bed: home.bed?.id ?? '', bedPose: home.bed ? JSON.stringify(home.bed) : '',
      night: String(Boolean(home.night)),
      bedFootprint: home.bed ? JSON.stringify(floorBox(bounds[home.bed.id], home.bed)) : '',
      lampPose: home.lamp ? JSON.stringify(home.lamp) : '',
      pillow: String(home.pillow), blanket: String(home.blanket), light: String(home.light),
      bedGround: home.bed ? new THREE.Box3().setFromObject(models[home.bed.id], true).min.y.toFixed(5) : '',
      lampGround: home.lamp ? new THREE.Box3().setFromObject(lamp, true).min.y.toFixed(5) : '',
      pillowSlot: home.slots.pillow, blanketSlot: home.slots.blanket,
      pillowWorld: home.pillow ? accessories[0].prop.getWorldPosition(new THREE.Vector3()).toArray().join(',') : '',
      blanketWorld: home.blanket ? accessories[1].prop.getWorldPosition(new THREE.Vector3()).toArray().join(',') : '',
      placedCount: String(Number(Boolean(home.bed)) + Number(Boolean(home.lamp)) + Number(home.pillow) + Number(home.blanket) + diningCount
        + compactPlaced.reduce((count, id) => count + (id === 'desk' ? 2 : 1), 0) + (home.display ? 2 : 0)),
      consolePose: JSON.stringify(home.console), deskPose: JSON.stringify(home.desk),
      tapOpen: String(home.water.tap), waterLevels: home.water.cups.join(','),
      mealPrep: home.dinner.prep, mealPortions: String(home.dinner.portions), stoveOn: String(home.dinner.stove),
      mealDishes: JSON.stringify(home.dinner.items), mealFoodHeld: String(foodHeld(home.dinner)),
      bedroomDoorOpen: String(home.bedroom.door), bedroomLightOn: String(home.bedroom.light),
      bedroomWardrobeOpen: String(home.bedroom.wardrobe), furnishingClaimed: String(home.furnishingClaimed),
      entryDoorOpen: String(home.entry.door), entryLightOn: String(home.entry.light), liftOpen: String(home.entry.lift),
    });
    syncExpansion();
    redraw(true);
  }

  function commit(next) {
    try {
      if (!LAYOUT_REVIEW) {
        if (localStorage.getItem(storageKey) !== priorRaw) return '存档已在另一个页面更新，请刷新后重试。';
        const raw = JSON.stringify(next);
        localStorage.setItem(storageKey, raw);
        priorRaw = raw;
      }
    } catch {
      return '浏览器无法保存，本次操作未提交。';
    }
    home = next;
    loadError = '';
    renderState();
    return '';
  }

  function clearPreview() {
    selection = null;
    expansionPending = null;
    resident?.sync(building, false);
    ghost.clear();
    showPlacement();
    $('undo').hidden = history.length === 0;
    $('confirm').disabled = true;
    $('confirm').hidden = $('rotate').hidden = $('cancel').hidden = true;
    $('bedding-slots').hidden = true;
    $('preview-info').textContent = '';
    $('preview-info').hidden = true;
    $('preview-info').dataset.blocked = 'false';
    stage.dataset.preview = '';
    syncExpansion();
    redraw();
  }

  function choose(id) {
    if (expansionPending) clearPreview();
    const { type } = catalogue[id];
    const existing = type === 'table' || type === 'diningAddon' ? home.dining.table : home[type];
    const pose = type === 'bedding' ? home.slots[id] : existing ? { x: existing.x, z: existing.z, turn: existing.turn } : null;
    selection = { id, pose, aimed: type !== 'bedding' && Boolean(pose) };
    expandButton.hidden = true;
    preview();
  }

  function putGhost(id, pose) {
    const { clone, y } = ghosts[id];
    clone.position.set(pose.x, y, pose.z);
    clone.rotation.y = pose.turn * Math.PI / 2;
    ghost.add(clone);
  }

  function preview() {
    ghost.clear();
    const footprints = [];
    const { id, pose, aimed } = selection;
    resident?.sync(building, true);
    const { type, slot } = catalogue[id];
    $('bedding-slots').hidden = type !== 'bedding' || !home.bed;
    for (const button of $('bedding-slots').querySelectorAll('[data-slot]')) button.setAttribute('aria-pressed', String(button.dataset.slot === pose));
    const result = proposePlacement(id, pose);
    if (type === 'bedding') {
      if (home.bed && (!home[id] || home.slots[id] !== pose)) {
        const { id: bedId, turn, x, z } = home.bed;
        const i = beddingIds.indexOf(id);
        const anchor = fitted[bedId].slots[i][pose];
        const previewProp = ghostBedding[id];
        ghost.position.set(x, baselineY[bedId], z);
        ghost.rotation.y = turn * Math.PI / 2;
        ghost.add(previewProp);
        previewProp.position.set(anchor.x, anchor.y + accessories[i].initialY, anchor.z);
      }
    } else {
      ghost.position.set(0, 0, 0);
      ghost.rotation.y = 0;
      if (pose && (type === 'table' || type === 'diningAddon')) {
        const pickedTable = { ...pose, id: type === 'table' ? id : home.dining.table.id };
        const chairStyle = slot === 'chairs' ? id : type === 'table' && home.dining.chairs ? chairVariant(home.dining) : null;
        const pendant = slot === 'pendant' ? id : type === 'table' ? home.dining.pendant : null;
        dining.preview(ghost, pickedTable, type === 'table', chairStyle,
          id === 'tableware' || type === 'table' && home.dining.tableware, home.dining.pulled, pendant);
        if (type === 'table') footprints.push(floorBox(bounds[id], pose));
        if (chairStyle) footprints.push(...diningSeats(pickedTable, home.dining.pulled).map((seat) =>
          floorBox(chairBounds(bounds, { chairId: chairStyle }), seat)));
      } else if (pose) {
        if (type === 'display') {
          ghost.add(displayGhost);
          displayGhost.position.set(pose.x, 0, pose.z);
          displayGhost.rotation.y = pose.turn * Math.PI / 2;
          footprints.push(dockFootprint(pose), cartRoute(pose));
        } else {
          putGhost(id, pose);
          footprints.push(floorBox(bounds[id], pose));
        }
      }
    }
    const message = type !== 'bedding' && type !== 'diningAddon' && !pose ? '点地面摆放'
      : result.reason || (aimed ? '' : type === 'bedding' ? '选床品位置' : '点地面摆放');
    showPlacement(footprints, result);
    stage.dataset.preview = result.reason ? 'blocked' : aimed ? 'valid' : 'unconfirmed';
    $('preview-info').dataset.blocked = String(Boolean(result.reason && pose));
    $('preview-info').textContent = message;
    $('preview-info').hidden = !message;
    $('confirm').textContent = result.cost ? `放置 · ${result.cost} 币` : '放置';
    $('confirm').disabled = Boolean(result.reason) || !aimed;
    $('rotate').disabled = !pose;
    $('rotate').hidden = type === 'bedding' || type === 'diningAddon';
    $('confirm').hidden = $('cancel').hidden = false;
    redraw();
  }

  function proposePlacement(id, pose) {
    const table = home.dining.table;
    const { type, slot } = catalogue[id];
    if (dining.seated && (type === 'table' && pose &&
      (id !== table.id || pose.x !== table.x || pose.z !== table.z || pose.turn !== table.turn)
      || slot === 'chairs' && id !== chairVariant(home.dining))) {
      return { reason: '餐椅正在使用，请起身后再移动餐桌。' };
    }
    if (bedRest.mode && ['bed', 'bedding'].includes(catalogue[id].type)) return { reason: '床位正在使用，请起身后再调整。' };
    return propose(home, id, pose, bounds, exitPosition(), resident?.box);
  }

  function rotate() {
    if (!selection?.pose || $('rotate').hidden) return;
    selection.pose.turn = (selection.pose.turn + 1) % 4;
    preview();
  }

  function aimPlacement(event, confirm) {
    if (!selection || !buildView.ready || catalogue[selection.id].type === 'diningAddon') return;
    const rect = canvas.getBoundingClientRect();
    buildView.camera.updateMatrixWorld();
    picker.setFromCamera(new THREE.Vector2(
      (event.clientX - rect.left) / rect.width * 2 - 1,
      1 - (event.clientY - rect.top) / rect.height * 2,
    ), buildView.camera);
    if (catalogue[selection.id].type === 'bedding') {
      if (!confirm || !home.bed) return;
      const bed = models[home.bed.id];
      const contact = picker.intersectObject(bed, true).find(({ object }) => object.visible);
      selection.aimed = Boolean(contact);
      if (contact) {
        const localX = bed.worldToLocal(contact.point.clone()).x;
        const slots = fitted[home.bed.id].slots[beddingIds.indexOf(selection.id)];
        selection.pose = Object.keys(slots).reduce((best, side) =>
          Math.abs(slots[side].x - localX) < Math.abs(slots[best].x - localX) ? side : best, 'center');
      }
      preview();
      return;
    }
    const hit = picker.ray.intersectPlane(floor, new THREE.Vector3());
    if (!hit) return;
    const next = { x: snap(hit.x), z: snap(hit.z), turn: selection.pose?.turn ?? (selection.id === 'lamp' ? 2 : 0) };
    if (!confirm && selection.aimed) return;
    if (!confirm && selection.pose?.x === next.x && selection.pose.z === next.z) return;
    selection.pose = next;
    selection.aimed = confirm;
    preview();
  }

  function confirm() {
    if (!expansionPending && !selection?.aimed) return;
    const { next, reason } = expansionPending ? proposeExpansion(home, bounds, exitPosition(), resident?.box)
      : proposePlacement(selection.id, selection.pose);
    const previous = home;
    if (!reason && JSON.stringify(next) === JSON.stringify(previous)) {
      clearPreview();
      return;
    }
    const failure = reason ?? commit(next);
    if (failure) {
      $('preview-info').textContent = failure;
      $('preview-info').dataset.blocked = 'true';
      $('preview-info').hidden = false;
      return;
    }
    history.push(previous);
    if (history.length > 20) history.shift();
    clearPreview();
  }

  function previewExpansion() {
    const nextRoom = nextExpansion(home.rooms);
    if (!building || !buildView.ready || !nextRoom) return;
    clearPreview();
    expansionPending = nextRoom;
    syncExpansion();
    const result = proposeExpansion(home, bounds, exitPosition(), resident?.box);
    showPlacement([], result);
    const area = (nextRoom.east - nextRoom.west) * (nextRoom.south - nextRoom.north);
    $('preview-info').textContent = result.reason ?? `${nextRoom.label} · ${area.toFixed(1)} ㎡`;
    $('preview-info').dataset.blocked = String(Boolean(result.reason));
    $('preview-info').hidden = false;
    $('confirm').disabled = Boolean(result.reason);
    $('confirm').textContent = nextRoom.price ? `建造 · ${nextRoom.price} 币` : '接通';
    $('confirm').hidden = $('cancel').hidden = false;
  }

  function undo() {
    if (!building || shop.open || !history.length) return;
    const failure = commit(history.at(-1));
    if (failure) {
      $('preview-info').textContent = failure;
      $('preview-info').dataset.blocked = 'true';
      $('preview-info').hidden = false;
      return;
    }
    history.pop();
    clearPreview();
  }

  function switchLight() {
    if (building || !nearLamp() || furnitureMoving()) return;
    loadError = commit({ ...home, light: !home.light });
    redraw();
  }

  function mode() {
    if (fillStarted !== null || journey.busy || furnitureMoving()) return;
    building = !building;
    dining.setBuilding(building);
    history.length = 0;
    $('home').dataset.mode = building ? 'build' : 'walk';
    $('walk-hud').hidden = building;
    $('mode').textContent = building ? '返回' : '建造';
    $('build-hud').hidden = $('view-tools').hidden = !building;
    roof.visible = !building;
    slab.visible = building;
    guide.visible = building;
    resizeStage();
    if (building) buildView.enter(floorCamera, performance.now(), reducedMotion.matches);
    else buildView.leave();
    keys.clear();
    if (drag && canvas.hasPointerCapture(drag.id)) canvas.releasePointerCapture(drag.id);
    drag = undefined;
    buildPointers.clear();
    buildTap = null;
    clearPreview();
    redraw(true);
  }

  $('mode').onclick = mode;
  $('ambience').onclick = () => {
    if (roomBuilt() && !journey.busy && !furnitureMoving()) {
      loadError = commit({ ...home, night: !home.night });
      redraw();
    }
  };
  const diningUnavailable = () => fillStarted !== null || !atHomeFloor() || Boolean(bedRest.mode)
    || entryControls.seated || furnitureMoving();
  $('dining-chair-move').onclick = () => {
    if (diningUnavailable()) return;
    const seat = dining.chairNearby();
    if (!seat) return;
    const result = proposeChair(home, seat.index, bounds, player, resident?.box, dining.seatIndex);
    loadError = result.reason ?? commit(result.next);
    if (!loadError) {
      keys.clear();
      dining.animateChair(seat.index, result.from);
    }
    redraw();
  };
  expandButton.onclick = previewExpansion;
  tapButton.onclick = () => updateWater('tap');
  fillButton.onclick = () => updateWater('fill');
  drinkButton.onclick = () => updateWater('drink');
  for (const button of dinnerButtons) button.onclick = () => useDinnerCommand(button.id);
  grantButton.onclick = () => {
    if (!canClaim()) return;
    loadError = commit({ ...home, furnishingClaimed: true });
    redraw();
  };
  for (const [id, button] of Object.entries(bedroomButtons)) button.onclick = () => {
    bedroomActions()[id]?.run?.();
    keys.clear();
    redraw();
  };
  for (const button of entryButtons) button.onclick = () => {
    entryActions()[button.id]?.run?.();
    keys.clear();
    redraw();
  };
  $('open-shop').onclick = () => openFurniturePicker(selection?.id);
  $('rotate').onclick = rotate;
  $('undo').onclick = undo;
  $('confirm').onclick = confirm;
  $('cancel').onclick = () => clearPreview();
  for (const button of $('bedding-slots').querySelectorAll('[data-slot]')) button.onclick = () => {
    selection.pose = button.dataset.slot;
    selection.aimed = true;
    preview();
  };
  $('switch').onclick = switchLight;
  $('dining-pendant').onclick = () => {
    if (building || diningUnavailable() || !home.dining.pendant || !dining.tableContext().table) return;
    loadError = commit({ ...home, dining: { ...home.dining, pendantOn: !home.dining.pendantOn } });
    redraw();
  };
  displayMove.onclick = pushDisplay;
  displayPower.onclick = () => {
    if (!nearDisplay() || display.moving) return;
    loadError = commit({ ...home, display: { ...home.display, power: !home.display.power } });
    redraw();
  };
  displayMedia.onclick = () => {
    if (nearDisplay() && !display.moving && home.display.power) displayFile.click();
  };
  displayFile.onchange = () => {
    if (nearDisplay() && !display.moving) {
      loadError = '';
      display.useFile(displayFile.files[0]);
    }
    displayFile.value = '';
  };
  $('reset').onclick = () => {
    if (fillStarted !== null || !atHomeFloor() || furnitureMoving()) return;
    dining.leaveInteraction();
    bedRest.stand();
    entryControls.stand();
    Object.assign(player, spawn);
    keys.clear();
    redraw();
  };
  $('view-reset').onclick = () => { if (buildView.ready) buildView.resetView(); };
  $('view-in').onclick = () => { if (buildView.ready) buildView.zoom(0.82); };
  $('view-out').onclick = () => { if (buildView.ready) buildView.zoom(1 / 0.82); };
  canvas.onpointerdown = (event) => {
    if (building) {
      if (!buildView.ready) return;
      buildPointers.add(event.pointerId);
      buildTap = buildPointers.size === 1 && event.button === 0
        ? { id: event.pointerId, x: event.clientX, y: event.clientY } : null;
      return;
    }
    if (event.button !== 0 || fillStarted !== null) return;
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY };
    canvas.setPointerCapture(event.pointerId);
  };
  canvas.onpointermove = (event) => {
    if (building) {
      if (buildTap?.id === event.pointerId && Math.hypot(event.clientX - buildTap.x, event.clientY - buildTap.y) > 5) buildTap = null;
      if (!buildPointers.size && event.pointerType === 'mouse') aimPlacement(event, false);
      return;
    }
    if (drag?.id !== event.pointerId || fillStarted !== null) return;
    player.yaw -= (event.clientX - drag.x) * 0.005;
    player.pitch = THREE.MathUtils.clamp(player.pitch - (event.clientY - drag.y) * 0.005, -1.24, 1.24);
    drag.x = event.clientX;
    drag.y = event.clientY;
    redraw();
  };
  function clearPointer(event) {
    buildPointers.delete(event.pointerId);
    if (buildTap?.id === event.pointerId) buildTap = null;
    if (drag?.id === event.pointerId) drag = undefined;
  }
  canvas.onpointerup = (event) => {
    const tap = buildTap;
    clearPointer(event);
    if (building && tap?.id === event.pointerId && Math.hypot(event.clientX - tap.x, event.clientY - tap.y) <= 5) aimPlacement(event, true);
  };
  canvas.onpointercancel = canvas.onlostpointercapture = clearPointer;
  window.addEventListener('keydown', (event) => {
    if (building && !shop.open && (event.ctrlKey || event.metaKey) && !event.shiftKey && event.code === 'KeyZ') {
      event.preventDefault();
      undo();
      return;
    }
    if (shop.open || event.target instanceof HTMLSelectElement || event.altKey || event.ctrlKey || event.metaKey) return;
    if (building) {
      if (event.code === 'Escape') clearPreview();
      if (event.code === 'KeyR') rotate();
      if (!event.code.startsWith('Arrow') || !selection || $('rotate').hidden) return;
      event.preventDefault();
      const [dx, dz] = directions[event.code];
      const base = selection.pose ?? { x: 0, z: -0.5, turn: 0 };
      selection.pose = { x: snap(base.x + dx * 0.10), z: snap(base.z + dz * 0.10), turn: base.turn };
      selection.aimed = true;
      preview();
      return;
    }
    if (fillStarted !== null) return;
    if (event.code === 'KeyE' && !event.repeat) {
      const foyerLight = entryActions()['entry-light'];
      const bedroomLight = bedroomActions()['bedroom-light'];
      if (foyerLight) foyerLight.run();
      else if (bedroomLight) bedroomLight.run();
      else switchLight();
    }
    if (!Object.hasOwn(directions, event.code)) return;
    event.preventDefault();
    keys.add(event.code);
  });
  window.addEventListener('keyup', (event) => keys.delete(event.code));
  window.addEventListener('blur', () => keys.clear());
  document.addEventListener('visibilitychange', () => keys.clear());
  for (const button of document.querySelectorAll('[data-key]')) {
    button.onpointerdown = (event) => { button.setPointerCapture(event.pointerId); keys.add(button.dataset.key); };
    button.onlostpointercapture = () => keys.delete(button.dataset.key);
  }
  function resizeStage() {
    const { clientWidth, clientHeight } = stage;
    const aspect = Math.max(1, clientWidth) / Math.max(1, clientHeight);
    renderer.setSize(clientWidth, clientHeight, false);
    floorCamera.aspect = aspect;
    floorCamera.updateProjectionMatrix();
    buildView.resize(aspect);
    redraw();
  }
  new ResizeObserver(resizeStage).observe(stage);
  renderState();
  $('mode').disabled = false;
  $('reset').hidden = false;
  if (LAYOUT_REVIEW) {
    resizeStage();
    floorCamera.position.set(player.x, 1.58, player.z);
    floorCamera.rotation.set(player.pitch, player.yaw, 0, 'YXZ');
    mode();
  }

  let last = performance.now();
  renderer.setAnimationLoop((now) => {
    const dt = Math.min(0.045, (now - last) / 1000);
    last = now;
    if (building) buildView.advance(now);
    resident?.advance(dt);
    display.advance(dt, reducedMotion.matches);
    dining.advanceChair(dt, reducedMotion.matches);
    if (journey.busy) {
      journey.advance(home.entry, dt, entryScene.slide < .012 && entryScene.lowerSlide < .012, reducedMotion.matches, saveEntry);
      redraw();
    }
    const cupUnderWater = advanceFill(now);
    const filling = fillStarted !== null;
    if (!building && !filling && !journey.aboard && !furnitureMoving() && !dining.seated && !bedRest.mode && !entryControls.seated && keys.size) {
      const held = (a, b) => Number(keys.has(a) || keys.has(b));
      const v = held('KeyW', 'ArrowUp') - held('KeyS', 'ArrowDown');
      const h = held('KeyD', 'ArrowRight') - held('KeyA', 'ArrowLeft');
      if (h || v) {
        const step = 1.8 * dt / Math.hypot(v, h);
        const dx = (h * Math.cos(player.yaw) - v * Math.sin(player.yaw)) * step;
        const dz = (-h * Math.sin(player.yaw) - v * Math.cos(player.yaw)) * step;
        let obstacles = kitchenBuilt() && (home.dinner.fridge || kitchenScene.fridgeAngle < -.004)
          ? [...colliders, fridgeSweep] : colliders;
        if (bedroomBuilt() && Math.abs(bedroomScene.doorAngle - (home.bedroom.door ? bedroomDoor.angle : 0)) > .06) {
          obstacles = [...obstacles, bedroomDoorSweep];
        }
        if (entryBuilt()) {
          if (Math.abs(entryScene.angle - (home.entry.door ? entryLeaf.angle : 0)) > .06) obstacles = [...obstacles, entrySweep];
          if (entryScene.slide < .965 && doorAtFloor(home.entry, 'home')) obstacles = [...obstacles, liftMouth];
        }
        const walkable = atHomeFloor() ? (x, z) => homeWalkable(x, z, obstacles, home.rooms)
          : (x, z) => groundWalkable(x, z, doorAtFloor(home.entry, 'ground') && entryScene.lowerSlide >= .965);
        if (walkable(player.x + dx, player.z)) player.x += dx;
        if (walkable(player.x, player.z + dz)) player.z += dz;
        redraw();
      }
    }
    if (!needsFrame) return;
    const entrance = entryActions();
    for (const button of entryButtons) {
      const action = entrance[button.id];
      button.hidden = !action;
      button.disabled = Boolean(action?.disabled);
      if (action && button.textContent !== action.label) button.textContent = action.label;
    }
    entryHud.hidden = Object.keys(entrance).length === 0;
    $('help').textContent = loadError || (journey.aboard ? '电梯运行中…'
      : home.bed || home.lamp || home.dining.table || home.display ? 'WASD 走动 · 拖动转头' : '打开建造模式布置家具');
    const commands = currentDinnerCommands();
    for (const button of dinnerButtons) {
      const action = commands[button.id];
      button.hidden = !action;
      if (action && button.textContent !== action.label) button.textContent = action.label;
    }
    dining.updateHud(diningUnavailable(), commands);
    const atDisplay = Boolean(nearDisplay());
    displayMove.hidden = !atDisplay;
    displayMove.disabled = displayPower.disabled = displayMedia.disabled = display.moving;
    displayMove.textContent = display.moving ? '移动中…' : home.display?.park === 'viewing' ? '推回充电位' : '推到观看位';
    displayPower.hidden = !atDisplay;
    displayPower.textContent = home.display?.power ? '关屏' : '开屏';
    displayMedia.hidden = !atDisplay || !home.display.power;
    $('mode').disabled = filling || journey.busy || furnitureMoving();
    $('reset').disabled = filling || !atHomeFloor() || furnitureMoving();
    const atSink = !building && nearSink();
    const filledCup = dining.heldCupIndex !== null && Boolean(home.water.cups[dining.heldCupIndex]);
    tapButton.hidden = !atSink;
    tapButton.disabled = filling;
    tapButton.textContent = home.water.tap ? '关水' : '开水';
    fillButton.hidden = !atSink || !sinkFree() || !home.water.tap || dining.heldCupIndex === null || filledCup;
    fillButton.disabled = filling;
    fillButton.textContent = filling ? '接水中…' : '接水';
    drinkButton.hidden = building || journey.aboard || !filledCup;
    grantButton.hidden = !canClaim();
    grantButton.textContent = `领取布置金 · ${furnishingCredit} 币`;
    kitchenHud.hidden = kitchenButtons.every((button) => button.hidden);
    const carHeight = journey.carHeight(home.entry);
    const floorY = journey.aboard ? carHeight : floors[journey.floor].y;
    floorCamera.position.set(player.x, floorY + (bedRest.eye ?? (dining.seated ? dining.eyeHeight : entryControls.seated ? 1.22 : 1.58)), player.z);
    floorCamera.rotation.set(player.pitch, player.yaw, 0, 'YXZ');
    if (!building && !filling) dining.updateCarryPose();
    stage.dataset.x = player.x.toFixed(4);
    stage.dataset.z = player.z.toFixed(4);
    const activeCamera = building ? buildView.camera : floorCamera;
    updateLivingRoom(roomBuilt(), building, expansionPending?.id === 'living', activeCamera, kitchenBuilt(), bedroomBuilt(), home.night);
    const doorMoving = kitchenScene.update({
      built: kitchenBuilt(), building, pending: expansionPending?.id === 'kitchen', camera: activeCamera,
      tapOpen: home.water.tap, cupUnderWater, dinner: home.dinner, dt, reduceMotion: reducedMotion.matches, night: home.night,
    });
    const bedroomMoving = bedroomScene.update({
      built: bedroomBuilt(), pending: expansionPending?.id === 'bedroom', building, camera: activeCamera,
      state: home.bedroom, dt, reduceMotion: reducedMotion.matches,
    });
    const bedActions = bedroomActions();
    for (const [id, button] of Object.entries(bedroomButtons)) {
      const action = bedActions[id];
      button.hidden = !action;
      button.disabled = Boolean(action?.disabled);
      if (action && button.textContent !== action.label) button.textContent = action.label;
    }
    bedroomHud.hidden = Object.keys(bedActions).length === 0;
    $('switch').hidden = !nearLamp() || Boolean(bedActions['bedroom-light']);
    $('switch').textContent = home.light ? '关灯 · E' : '开灯 · E';
    const entryMoving = entryScene.update({
      built: entryBuilt(), pending: expansionPending?.id === foyer.id, building, camera: activeCamera,
      state: home.entry, dt, reduced: reducedMotion.matches, visitorFloor: journey.floor, carHeight,
    });
    renderer.render(scene, activeCamera);
    stage.dataset.view = building ? (buildView.ready ? 'orbit' : 'lifting') : 'walk';
    stage.dataset.cameraPosition = activeCamera.position.toArray().join(',');
    stage.dataset.cameraHeading = activeCamera.quaternion.toArray().join(',');
    const exterior = !atHomeFloor() ? journey.aboard || player.z >= lift.north ? 'lift' : 'ground-lobby'
      : entryBuilt() ? entryZone(player.x, player.z) : '';
    stage.dataset.room = exterior || (bedroomBuilt() && player.x >= bedroomRoom.west ? bedroomRoom.id
      : player.z < kitchenRoom.south ? kitchenRoom.id
      : player.x >= junction.east ? livingRoom.id : player.x > junction.west ? 'junction' : 'starter');
    stage.dataset.entryDoorAngle = entryScene.angle.toFixed(3);
    stage.dataset.liftSlide = (journey.floor === 'home' ? entryScene.slide : entryScene.lowerSlide).toFixed(3);
    stage.dataset.liftY = carHeight.toFixed(3);
    stage.dataset.liftMoving = String(journey.busy);
    stage.dataset.floor = journey.floor;
    stage.dataset.publicSeated = String(entryControls.seated);
    stage.dataset.filling = String(filling);
    stage.dataset.cupUnderWater = String(cupUnderWater);
    stage.dataset.fridgeAngle = kitchenScene.fridgeAngle.toFixed(3);
    stage.dataset.bedroomDoorAngle = bedroomScene.doorAngle.toFixed(3);
    stage.dataset.wardrobeZ = bedroomScene.wardrobeZ.toFixed(3);
    stage.dataset.wardrobeLinen = bedroomScene.linen.at;
    stage.dataset.wardrobeLinenBottom = bedroomScene.linen.bottom?.toFixed(4) ?? '';
    stage.dataset.wardrobeLinenHeldVisible = String(bedroomScene.linen.heldVisible);
    stage.dataset.bedRest = bedRest.mode;
    stage.dataset.bedRestSide = bedRest.side;
    stage.dataset.wallHeights = JSON.stringify(Object.fromEntries(Object.entries(walls)
      .map(([name, wall]) => [name, wall.scale.y * room.height])));
    stage.dataset.viewProjection = building ? new THREE.Matrix4().multiplyMatrices(
      activeCamera.projectionMatrix, activeCamera.matrixWorldInverse,
    ).toArray().join(',') : '';
    stage.dataset.ready = 'true';
    needsFrame = doorMoving || bedroomMoving || entryMoving || journey.busy;
  });
}

start().catch((error) => {
  console.error(error);
  $('help').textContent = '住宅加载失败，请用支持 WebGL 的 Chrome 或 Edge 打开。';
});
