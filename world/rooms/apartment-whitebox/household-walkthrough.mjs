import * as THREE from 'three';
import { actionProblem, actions, dinnerActivity, dispatchApartmentAction, initialState, nearbyStations, stations } from './apartment-actions.mjs';
import { diningPlates, plateAt } from './dining-plate-plan.mjs';
import { roomAt, rooms } from './plan.mjs';
import { walnutFurniture } from './walnut-plan.mjs';

const mealLabel = {
  raw: '已取食材', washed: '食材已清洗', prepped: '已切配', cooked: '已烹饪',
  plated: '已出锅装盘', served: '餐桌剩余', dirty: '待清洗餐具',
};

export function mountHousehold(root, stage, player, camera, clearMovement) {
  const prompt = document.getElementById('household-prompt');
  const dialog = document.getElementById('household-dialog');
  const index = document.getElementById('interaction-index');
  const indexRows = document.getElementById('interaction-rooms');
  const controls = document.getElementById('household-controls');
  const status = document.getElementById('household-status');
  const carryStatus = document.getElementById('plate-carry-status');
  const fixture = (name) => {
    const node = root.getObjectByName(name);
    if (!node) throw new Error(`Missing household fixture: ${name}`);
    return node;
  };
  const fridge = fixture('fridge-hinge');
  const drawer = fixture('study-drawers-a-pullout');
  const plates = diningPlates.map((plate) => ({
    ...plate, object: fixture(plate.id), placeSetting: fixture(plate.setting),
    anchors: Object.fromEntries(['rack', 'table', 'sink'].map((location) => [location, fixture(plate[location].id)])),
  }));
  const counter = fixture('kitchen-counter');
  const island = fixture('kitchen-island');
  const gym = fixture('gym-treadmill');
  const interiorFridge = fixture('kitchen-fridge');
  const diffuserGroups = {
    entryLight: ['entry_ceiling_fixture'],
    livingLight: ['Common_area_linear_light', 'dining_pendant', 'Walnut_slat_wall'],
    kitchenLight: ['Kitchen_counter_task_strip', 'island_pendant'],
    studyLight: ['Study_linear_task_light'],
    bathLight: ['bath_a_ceiling_fixture'],
    ensuiteLight: ['ensuite_ceiling_fixture'],
    primaryLight: ['primary_ceiling_fixture'],
    guestALight: ['bed_a_ceiling_fixture', 'guest_a_reading_light'],
    guestBLight: ['bed_b_ceiling_fixture', 'guest_b_reading_light'],
  };
  const diffusers = Object.fromEntries(Object.entries(diffuserGroups).map(([circuit, names]) => {
    const materials = [];
    for (const name of names) fixture(name).traverse((object) => {
      if (!object.isMesh || !object.material?.name?.startsWith('Warm frosted diffuser')) return;
      object.material = object.material.clone();
      materials.push([object.material, object.material.emissiveIntensity]);
    });
    return [circuit, materials];
  }));
  const food = new THREE.MeshStandardMaterial({ color: 0x9f432b, roughness: 0.64 });
  const greens = new THREE.MeshStandardMaterial({ color: 0x596f31, roughness: 0.74 });
  const china = new THREE.MeshStandardMaterial({ color: 0xdad0bc, roughness: 0.71 });
  const panBody = new THREE.MeshStandardMaterial({ color: 0x292727, roughness: 0.58, metalness: 0.42 });
  const water = new THREE.MeshBasicMaterial({ color: 0xcde5ee, opacity: 0.56, transparent: true, depthWrite: false });
  const red = new THREE.MeshBasicMaterial({ color: 0xf4753a });
  const green = new THREE.MeshBasicMaterial({ color: 0x79caab });
  const belt = new THREE.MeshStandardMaterial({ color: 0x444247, roughness: 0.95 });
  const position = (name) => walnutFurniture.find(([id]) => name === id);
  const [, , , , , counterHeight] = position('kitchen-counter');
  const [, , , , , islandHeight] = position('kitchen-island');

  function mesh(parent, geometry, material, x, y, z) {
    const object = new THREE.Mesh(geometry, material);
    object.position.set(x, y, z);
    parent.add(object);
    return object;
  }

  const foodShape = new THREE.SphereGeometry(0.037, 12, 8);
  function contents(parent, x, y, z, scale = 1, pieces = false) {
    const plate = new THREE.Group();
    parent.add(plate);
    plate.position.set(x, y, z);
    plate.scale.setScalar(scale);
    for (let i = 0; i < 5; i += 1) {
      const angle = i * 2.4;
      const ingredient = mesh(plate, foodShape, i % 2 ? greens : food, Math.cos(angle) * 0.055, 0.024, Math.sin(angle) * 0.045);
      ingredient.scale.set(1.02, pieces ? 0.38 : 0.85, i % 2 ? 0.77 : 1.02);
    }
    return plate;
  }
  const servings = plates.map(({ object }) => contents(object, 0, 0.021, 0, 0.8, true));
  const targetMarker = mesh(root, new THREE.RingGeometry(0.144, 0.174, 36), new THREE.MeshBasicMaterial({
    color: 0xf4c787, transparent: true, opacity: 0.94, depthWrite: false,
  }), 0, 0, 0);
  targetMarker.rotation.x = -Math.PI / 2;
  targetMarker.renderOrder = 1;
  const carrySocket = new THREE.Group();
  carrySocket.position.set(0.21, -0.248, -0.63);
  carrySocket.rotation.x = -0.12;
  camera.add(carrySocket);
  const fridgeFood = contents(interiorFridge, -0.06, 1.33, 0, 1.32);
  const basinFood = contents(counter, -0.09, counterHeight + 0.028, -0.63);
  const prepFood = contents(island, 0.35, islandHeight + 0.067, -0.04, 0.94, true);
  const counterFood = contents(counter, -0.07, counterHeight + 0.047, 0.49, 1, true);
  const pan = mesh(counter, new THREE.CylinderGeometry(0.135, 0.105, 0.033, 28), panBody, -0.07, counterHeight + 0.039, 0.49);
  const servingPlate = mesh(counter, new THREE.CylinderGeometry(0.113, 0.088, 0.022, 28), china, -0.07, counterHeight + 0.032, 0.49);
  const cupSection = [[0, 0], [0.031, 0], [0.039, 0.081], [0.035, 0.081], [0.027, 0.006], [0, 0.006]];
  const cup = mesh(counter, new THREE.LatheGeometry(cupSection.map(([x, y]) => new THREE.Vector2(x, y)), 24), china,
    -0.10, counterHeight + 0.015, -0.91);
  const cupWater = mesh(cup, new THREE.CylinderGeometry(0.032, 0.032, 0.002, 20), water, 0, 0.063, 0);
  const stream = mesh(counter, new THREE.CylinderGeometry(0.006, 0.009, 0.143, 9), water, 0.238, counterHeight + 0.085, -0.71);
  const hob = mesh(counter, new THREE.TorusGeometry(0.093, 0.004, 5, 28), red, -0.139, counterHeight + 0.042, 0.54);
  hob.rotation.x = Math.PI / 2;
  const gymDisplay = mesh(gym, new THREE.BoxGeometry(0.093, 0.004, 0.052), green, 0, 1.284, -0.81);
  const treads = Array.from({ length: 5 }, (_, i) => mesh(gym, new THREE.BoxGeometry(0.54, 0.002, 0.011), belt, 0, 0.31, i * 0.27 - 0.60));
  let state = initialState();
  let changed = true;
  let plateShadowsDirty = true;
  let lastNearby = '';
  let beltOffset = 0;

  function sync() {
    const { plateLocations, ...sceneState } = state;
    for (const [key, value] of Object.entries(sceneState)) stage.dataset[key] = String(value);
    const held = plateAt(plateLocations, 'carried');
    const countOnTable = plates.filter(({ id }) => plateLocations[id] === 'table').length;
    stage.dataset.plateCarry = held?.id ?? '';
    stage.dataset.plateCountOnTable = String(countOnTable);
    stage.dataset.plates = String(countOnTable === plates.length);
    carryStatus.hidden = !held;
    if (held) {
      const [x, , z] = held.stand.position;
      targetMarker.position.set(x, 0.021, z);
      carryStatus.textContent = `手中有 ${held.number} 号餐盘 · 去餐桌 ${x < held.table.position[0] ? '西' : '东'}侧`;
    }
    targetMarker.visible = Boolean(held);
    for (const [circuit, bulbs] of Object.entries(diffusers)) {
      for (const [bulb, intensity] of bulbs) bulb.emissiveIntensity = state[circuit] ? intensity : 0;
    }
    for (const [i, { id, number, object, placeSetting, anchors }] of plates.entries()) {
      const location = plateLocations[id];
      const carrying = location === 'carried';
      const parent = carrying ? carrySocket : anchors[location];
      const onTable = location === 'table';
      stage.dataset[`plate${number}`] = location;
      if (object.parent !== parent) {
        parent.add(object);
        object.position.set(0, 0, 0);
        object.quaternion.identity();
        object.traverse((node) => { if (node.isMesh) node.castShadow = !carrying; });
        plateShadowsDirty = true;
      }
      placeSetting.visible = onTable;
      servings[i].visible = onTable && state.meal === 'served' && number <= state.portions;
    }
    fridgeFood.visible = state.meal === 'idle';
    basinFood.visible = ['raw', 'washed'].includes(state.meal);
    prepFood.visible = state.meal === 'prepped';
    counterFood.visible = ['cooked', 'plated'].includes(state.meal);
    pan.visible = state.meal === 'cooked';
    servingPlate.visible = state.meal === 'plated';
    cupWater.visible = state.cup;
    stream.visible = state.tap;
    hob.visible = state.stove;
    gymDisplay.visible = state.treadmill;
  }
  sync();

  for (const room of rooms) {
    const roomStations = stations.filter((station) => station.room === room.id);
    if (!roomStations.length) continue;
    const row = document.createElement('div');
    row.dataset.room = room.id;
    const area = document.createElement('dt');
    area.textContent = room.name;
    const objects = document.createElement('dd');
    objects.textContent = roomStations.map(({ summary, title }) => summary ?? title).join(' · ');
    row.append(area, objects);
    indexRows.append(row);
  }
  const handoff = document.getElementById('interaction-handoff');
  handoff.textContent = `${dinnerActivity.name} · 待接人物动作，随后接入 Agent`;
  document.getElementById('show-interactions').addEventListener('click', () => {
    clearMovement();
    const currentRoom = roomAt(player.x, player.z)?.id;
    for (const row of indexRows.children) {
      if (row.dataset.room === currentRoom) row.querySelector('dt').setAttribute('aria-current', 'location');
      else row.querySelector('dt').removeAttribute('aria-current');
    }
    index.showModal();
  });

  function refreshButtons(message = '') {
    const meal = state.meal === 'served' ? `餐桌剩余 ${state.portions} 份` : mealLabel[state.meal];
    status.textContent = [message, meal].filter(Boolean).join(' · ');
    for (const button of controls.querySelectorAll('button[data-action]')) {
      const action = actions[button.dataset.action];
      button.textContent = action.label(state);
      const problem = actionProblem(state, { id: button.dataset.action, position: player });
      button.disabled = Boolean(problem);
      button.title = problem ?? '';
      button.setAttribute('aria-label', problem ? `${button.textContent}，${problem}` : button.textContent);
    }
  }

  function open() {
    if (dialog.open || index.open) return;
    const nearby = nearbyStations(player.x, player.z);
    if (!nearby.length) return;
    clearMovement();
    controls.replaceChildren();
    for (const station of nearby) {
      const group = document.createElement('fieldset');
      const label = document.createElement('legend');
      label.textContent = station.title;
      group.append(label);
      for (const id of station.actions) {
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.action = id;
        group.append(button);
      }
      controls.append(group);
    }
    refreshButtons();
    dialog.showModal();
  }

  controls.addEventListener('click', (event) => {
    const id = event.target.closest('button[data-action]')?.dataset.action;
    if (!id) return;
    const result = dispatchApartmentAction(state, { id, position: player });
    if (!result.ok) return;
    const message = `✓ ${actions[id].label(state)}`;
    state = result.state;
    if (result.move) stage.dataset.plateEvent = result.move.commitEvent;
    sync();
    refreshButtons(message);
    changed = true;
  });
  prompt.addEventListener('click', open);
  window.addEventListener('keydown', (event) => {
    if (event.code !== 'KeyR' || event.repeat || event.ctrlKey || event.altKey || event.metaKey) return;
    if (dialog.open) dialog.close();
    else open();
  });

  return {
    get opened() { return dialog.open || index.open; },
    get state() { return state; },
    update(dt) {
      const nearby = nearbyStations(player.x, player.z).map(({ title }) => title).join('、');
      if (nearby !== lastNearby) {
        prompt.hidden = !nearby;
        prompt.textContent = nearby ? `${nearby} · R 操作` : '';
        lastNearby = nearby;
      }
      const animate = (value, target) => {
        const distance = target - value;
        if (Math.abs(distance) < 0.00001) return 0;
        return Math.abs(distance) < 0.005 ? distance : distance * Math.min(1, dt * 13);
      };
      const turn = animate(fridge.rotation.y, state.fridgeOpen ? -1.56 : 0);
      const slide = animate(drawer.position.x, state.drawerOpen ? -0.26 : 0);
      fridge.rotation.y += turn;
      drawer.position.x += slide;
      const running = state.treadmill && Math.hypot(player.x - 12.57, player.z - 11.6) < 3.5;
      if (running) {
        beltOffset = (beltOffset + dt * 0.84) % 0.27;
        treads.forEach((line, index) => { line.position.z = index * 0.27 + beltOffset - 0.60; });
      }
      const render = changed || !!turn || !!slide || running;
      const shadow = !!turn || !!slide || plateShadowsDirty;
      changed = false;
      plateShadowsDirty = false;
      return { render, shadow };
    },
  };
}
