import * as THREE from 'three';
import { furnishedCollisions, furnishedRooms } from './furnished-plan.mjs';
import { createApartment } from './model.mjs';
import { area, collisionBoxes, depth, isWalkable, roomAt, rooms, spawn, width } from './plan.mjs';
import { walnutStaticCollisions } from './walnut-plan.mjs';

const byId = (id) => document.getElementById(id);
const stage = byId('stage');
const list = byId('room-buttons');
const labelLayer = byId('labels');
const overviewButton = byId('overview');
const walkButton = byId('walk');
const resetButton = byId('reset');
const positionLabel = byId('location');
const coarsePointer = matchMedia('(pointer: coarse)').matches;
const furnishings = byId('apartment-furnishings');
const walkOnly = stage.dataset.walkOnly === 'true';

function details(room) {
  if (!list) return;
  byId('room-name').textContent = room.name;
  byId('room-area').textContent = `约 ${area(room).toFixed(1)} m²`;
  byId('room-note').textContent = (furnishings && furnishedRooms[room.id]?.note) || room.note;
}
const firstRoom = rooms.find(({ id }) => id === (furnishings ? 'living' : 'primary'));
details(firstRoom);

async function loadFurnished() {
  const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
  const bytes = Uint8Array.from(atob(furnishings.textContent), (character) => character.charCodeAt(0));
  return (await new GLTFLoader().parseAsync(bytes.buffer, '')).scene;
}

async function startPreview() {
  const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 1.65));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.shadowMap.autoUpdate = false;
  stage.prepend(renderer.domElement);
  const canvas = renderer.domElement;
  canvas.setAttribute('aria-label', '公寓三维画面');

  const scene = new THREE.Scene();
  const overviewModel = walkOnly ? null : createApartment({ cutaway: true, includeFurniture: !furnishings });
  const walkModel = furnishings ? await loadFurnished() : createApartment();
  if (furnishings) {
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.08;
    if (overviewModel) {
      overviewModel.getObjectByName('Floor_and_zones').removeFromParent();
      for (const name of ['Floor_and_zones', 'Furniture_assets', 'Interior_details', 'Light_fixtures']) {
        const group = walkModel.getObjectByName(name);
        if (!group) throw new Error(`Apartment GLB is missing ${name}`);
        const clone = group.clone(true);
        if (name === 'Light_fixtures') {
          for (const fixture of [...clone.children]) {
            if (fixture.name.endsWith('_ceiling_fixture')) fixture.removeFromParent();
          }
        }
        overviewModel.add(clone);
      }
    }
    walkModel.traverse((node) => {
      if (!node.isMesh) return;
      const parent = node.parent;
      node.castShadow = parent?.name !== 'Ceilings' && !node.material.transparent;
      node.receiveShadow = !node.material.transparent;
    });
    stage.dataset.furnished = 'true';
  }
  if (overviewModel) scene.add(overviewModel);
  scene.add(walkModel);
  const ambient = new THREE.HemisphereLight(0xf7fbff, furnishings ? 0xa5947f : 0x9cabb5, furnishings ? 1.47 : 2.05);
  const sun = new THREE.DirectionalLight(0xffeed3, furnishings ? 2.05 : 2.15);
  sun.position.set(1, 26, -5);
  sun.target.position.set(width / 2, 0, depth / 2);
  Object.assign(sun.shadow.camera, { left: -17, right: 17, top: 17, bottom: -17, near: 0.4, far: 55 });
  sun.shadow.mapSize.set(1536, 1536);
  sun.shadow.normalBias = 0.022;
  scene.add(ambient, sun, sun.target);
  overviewModel?.traverse((node) => {
    if (node.isMesh && !node.material.transparent) {
      node.castShadow = true;
      node.receiveShadow = true;
    }
  });
  const interiorLights = new THREE.Group();
  const walnut = walkOnly ? await import('./walnut-walkthrough.mjs') : null;
  let updateRoomLights;
  if (walnut) {
    updateRoomLights = walnut.lightWalnutApartment(renderer, scene, ambient, sun, interiorLights);
    walnut.addContactShadows(walkModel);
    scene.add(interiorLights);
  } else if (furnishings) {
    for (const [x, z, energy, distance] of [
      [8.8, 2.3, 17, 5.5], [15.35, 1.75, 16, 4.7], [16.0, 5.4, 18, 4.5],
      [2.8, 1.7, 15, 4.6], [2.0, 5.9, 11, 3.3], [16.7, 11.4, 15, 4.5],
      [8.25, 11.4, 11, 4.3], [12.45, 10.65, 12, 4], [3.2, 11, 12, 4.4],
    ]) {
      const light = new THREE.PointLight(0xffdfb7, energy, distance, 2);
      light.position.set(x, 2.53, z);
      interiorLights.add(light);
    }
    scene.add(interiorLights);
  }

  const city = new THREE.Group();
  const towerGeometry = new THREE.BoxGeometry(1, 1, 1);
  const windows = [];
  const addWindowBands = (tower, east) => {
    const { position, scale } = tower;
    const roof = position.y + scale.y / 2;
    for (let y = Math.max(-19, roof - 20); y < roof - 0.7; y += 1.26) {
      for (const column of [-0.31, 0, 0.31]) {
        windows.push(east
          ? [position.x - scale.x / 2 - 0.01, y, position.z + scale.z * column, 0.022, 0.43, scale.z * 0.22]
          : [position.x + scale.x * column, y, position.z + scale.z / 2 + 0.01, scale.x * 0.22, 0.43, 0.022]);
      }
    }
  };
  for (let i = 0; !walkOnly && i < 42; i += 1) {
    const row = Math.floor(i / 14);
    const height = 8 + ((i * 19 + 11) % (furnishings ? 33 : 24));
    const finish = 0x7b94a8 + ((i * 7) % 26) * 0x010101;
    const tower = new THREE.Mesh(towerGeometry, new THREE.MeshLambertMaterial({ color: finish }));
    tower.scale.set(2.35 + (i % 3) * 0.5, height, 2.5 + (i % 4) * 0.47);
    tower.position.set((i % 14 - 6) * 5.5 + row * 2.2, height / 2 - 31 - row * 3, -16 - row * 13);
    city.add(tower);
    if (furnishings) {
      const otherSide = tower.clone();
      otherSide.position.set(29 + row * 13, tower.position.y - 2, (i % 14 - 5) * 5 + 11);
      city.add(otherSide);
      addWindowBands(tower, false);
      addWindowBands(otherSide, true);
    }
  }
  if (windows.length) {
    const facades = new THREE.InstancedMesh(towerGeometry, new THREE.MeshBasicMaterial({ color: 0xffffff }), windows.length);
    const transform = new THREE.Object3D();
    const color = new THREE.Color();
    for (const [index, [x, y, z, w, h, d]] of windows.entries()) {
      transform.position.set(x, y, z);
      transform.scale.set(w, h, d);
      transform.updateMatrix();
      facades.setMatrixAt(index, transform.matrix);
      color.setHex(index % 7 === 1 ? 0xb6c5c9 : index % 5 === 0 ? 0x8298a6 : 0x657f91);
      facades.setColorAt(index, color);
    }
    city.add(facades);
  }
  scene.add(city);

  const focus = new THREE.Mesh(
    new THREE.PlaneGeometry(1, 1),
    new THREE.MeshBasicMaterial({ color: 0x347aa1, transparent: true, opacity: 0.20, depthWrite: false }),
  );
  focus.rotation.x = -Math.PI / 2;
  scene.add(focus);

  const ortho = new THREE.OrthographicCamera(-14, 14, 11, -11, 0.1, 110);
  const perspective = new THREE.PerspectiveCamera(64, 1, 0.045, 100);
  perspective.rotation.order = 'YXZ';
  if (walkOnly) scene.add(perspective);
  const planCenter = new THREE.Vector3(width / 2, 0, 7.65);
  const anchor = new THREE.Vector3();
  const overview = { angle: 0.24, zoom: 1 };
  const player = { ...spawn, pitch: 0 };
  const rolling = walnut?.connectRollingDisplay(walkModel, stage, player, walnutStaticCollisions);
  const collisions = rolling?.boxes ?? (furnishings ? [...collisionBoxes(), ...furnishedCollisions] : collisionBoxes());
  const keys = new Set();
  const household = walkOnly ? (await import('./household-walkthrough.mjs')).mountHousehold(walkModel, stage, player, perspective, () => keys.clear()) : null;
  const labelButtons = new Map();
  const roomButtons = new Map();
  const movementKeys = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
  let mode = walkOnly ? 'walk' : 'overview';
  let activeRoom = firstRoom.id;
  let frameNeeded = true;
  let viewportWidth = 1;
  let viewportHeight = 1;
  let drag = null;
  let lastFrame = 0;
  let currentPosition = '';
  let locationId = '';

  function updateOverviewCamera() {
    const aspect = viewportWidth / viewportHeight;
    const diagonal = Math.max(10.3, 11.05 / aspect) / overview.zoom;
    ortho.left = -diagonal * aspect;
    ortho.right = diagonal * aspect;
    ortho.top = diagonal;
    ortho.bottom = -diagonal;
    ortho.position.copy(planCenter).add(new THREE.Vector3(
      Math.sin(overview.angle) * 23, 29, Math.cos(overview.angle) * 23,
    ));
    ortho.lookAt(planCenter);
    ortho.updateProjectionMatrix();
    ortho.updateMatrixWorld();
  }

  function updateLabels() {
    for (const room of rooms) {
      const [x1, z1, x2, z2] = room.bounds;
      anchor.set((x1 + x2) / 2, 1.05, (z1 + z2) / 2).project(ortho);
      const button = labelButtons.get(room.id);
      button.style.left = `${(anchor.x * 0.5 + 0.5) * 100}%`;
      button.style.top = `${(-anchor.y * 0.5 + 0.5) * 100}%`;
      button.hidden = Math.abs(anchor.x) > 0.96 || Math.abs(anchor.y) > 0.94;
    }
  }

  function selectRoom(room) {
    activeRoom = room.id;
    details(room);
    const [x1, z1, x2, z2] = room.bounds;
    focus.position.set((x1 + x2) / 2, 0.006, (z1 + z2) / 2);
    focus.scale.set(x2 - x1 - 0.08, z2 - z1 - 0.08, 1);
    for (const buttons of [roomButtons, labelButtons]) {
      for (const [id, button] of buttons) button.setAttribute('aria-pressed', String(id === activeRoom));
    }
    frameNeeded = true;
  }

  function gotoRoom(room) {
    selectRoom(room);
    if (mode !== 'walk') return;
    const preset = furnishings && furnishedRooms[room.id]?.view;
    if (preset) {
      [player.x, player.z, player.yaw, player.pitch] = preset;
      return;
    }
    [player.x, player.z] = room.point;
    player.yaw = { study: -Math.PI / 2, ensuite: Math.PI }[room.id] ?? 0;
    player.pitch = room.id === 'study' || room.id === 'ensuite' ? -0.23 : 0;
  }

  for (const room of walkOnly ? [] : rooms) {
    for (const [parent, buttons] of [[list, roomButtons], [labelLayer, labelButtons]]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.room = room.id;
      button.textContent = room.name;
      if (parent === labelLayer) button.className = 'map-label';
      button.addEventListener('click', () => gotoRoom(room));
      buttons.set(room.id, button);
      parent.append(button);
    }
  }

  function resetPlayer() {
    Object.assign(player, spawn, { pitch: 0 });
    keys.clear();
    selectRoom(rooms[0]);
  }

  function setMode(next) {
    if (stage.dataset.ready && mode === next) return;
    mode = next;
    const walking = mode === 'walk';
    stage.dataset.mode = mode;
    overviewButton?.setAttribute('aria-pressed', String(!walking));
    walkButton?.setAttribute('aria-pressed', String(walking));
    if (labelLayer) labelLayer.hidden = walking;
    positionLabel.hidden = !walking;
    resetButton.hidden = !walking;
    byId('crosshair').hidden = !walking;
    byId('hint').textContent = walking
      ? (coarsePointer ? '按住方向键移动 · 拖动画面转头' : 'W A S D 或方向键移动 · 拖动画面转头')
      : '点房间查看面积 · 拖动旋转 · 滚轮缩放';
    if (overviewModel) overviewModel.visible = !walking;
    walkModel.visible = walking;
    city.visible = walking && !walkOnly;
    interiorLights.visible = walking;
    focus.visible = !walking;
    sun.castShadow = Boolean(furnishings) || !walking;
    renderer.shadowMap.enabled = sun.castShadow;
    renderer.shadowMap.needsUpdate = true;
    scene.background = walking ? new THREE.Color(walkOnly ? 0x342b23 : 0xc6d9e6) : null;
    scene.fog = walking && !walkOnly ? new THREE.Fog(0xc6d9e6, 28, 100) : null;
    keys.clear();
    if (walking) resetPlayer();
    frameNeeded = true;
  }
  overviewButton?.addEventListener('click', () => setMode('overview'));
  walkButton?.addEventListener('click', () => setMode('walk'));
  resetButton.addEventListener('click', resetPlayer);

  function resize() {
    viewportWidth = Math.max(1, stage.clientWidth);
    viewportHeight = Math.max(1, stage.clientHeight);
    renderer.setSize(viewportWidth, viewportHeight, false);
    perspective.aspect = viewportWidth / viewportHeight;
    perspective.updateProjectionMatrix();
    frameNeeded = true;
  }
  new ResizeObserver(resize).observe(stage);
  resize();

  canvas.addEventListener('pointerdown', (event) => {
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY };
    canvas.setPointerCapture(event.pointerId);
  });
  canvas.addEventListener('pointermove', (event) => {
    if (drag?.id !== event.pointerId) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (mode === 'walk') {
      player.yaw -= dx * 0.005;
      player.pitch = THREE.MathUtils.clamp(player.pitch - dy * 0.005, -1.32, 1.32);
    } else {
      overview.angle -= dx * 0.009;
    }
    drag.x = event.clientX;
    drag.y = event.clientY;
    frameNeeded = true;
  });
  canvas.addEventListener('lostpointercapture', () => { drag = null; });
  canvas.addEventListener('wheel', (event) => {
    if (mode !== 'overview') return;
    event.preventDefault();
    overview.zoom = THREE.MathUtils.clamp(overview.zoom * Math.exp(-event.deltaY * 0.001), 0.77, 1.52);
    frameNeeded = true;
  }, { passive: false });

  window.addEventListener('keydown', (event) => {
    if (mode !== 'walk' || household?.opened || !movementKeys.has(event.code) || event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    keys.add(event.code);
  });
  window.addEventListener('keyup', (event) => keys.delete(event.code));
  window.addEventListener('blur', () => keys.clear());
  document.addEventListener('visibilitychange', () => keys.clear());
  for (const button of document.querySelectorAll('[data-key]')) {
    button.addEventListener('pointerdown', (event) => {
      button.setPointerCapture(event.pointerId);
      keys.add(button.dataset.key);
    });
    button.addEventListener('lostpointercapture', () => keys.delete(button.dataset.key));
  }

  function move(dt) {
    const held = (a, b) => Number(keys.has(a) || keys.has(b));
    const vertical = held('KeyW', 'ArrowUp') - held('KeyS', 'ArrowDown');
    const horizontal = held('KeyD', 'ArrowRight') - held('KeyA', 'ArrowLeft');
    if (!vertical && !horizontal) return;
    const step = 2.45 * dt / Math.hypot(vertical, horizontal);
    const dx = (horizontal * Math.cos(player.yaw) - vertical * Math.sin(player.yaw)) * step;
    const dz = (-horizontal * Math.sin(player.yaw) - vertical * Math.cos(player.yaw)) * step;
    if (isWalkable(player.x + dx, player.z, collisions)) player.x += dx;
    if (isWalkable(player.x, player.z + dz, collisions)) player.z += dz;
  }

  function draw(now) {
    requestAnimationFrame(draw);
    const dt = Math.min(0.035, (now - lastFrame) / 1000);
    lastFrame = now;
    if (mode === 'walk' && keys.size) {
      move(dt);
      frameNeeded = true;
    }
    if (rolling) {
      const update = rolling.update(dt);
      frameNeeded ||= update.render;
      if (update.stopped) renderer.shadowMap.needsUpdate = true;
    }
    if (household) {
      const update = household.update(dt);
      frameNeeded ||= update.render;
      if (update.shadow) renderer.shadowMap.needsUpdate = true;
    }
    if (!frameNeeded) return;
    frameNeeded = false;
    if (mode === 'overview') {
      updateOverviewCamera();
      updateLabels();
      renderer.render(scene, ortho);
    } else {
      perspective.position.set(player.x, 1.64, player.z);
      perspective.rotation.set(player.pitch, player.yaw, 0);
      updateRoomLights?.(player.x, player.z, household?.state);
      const room = roomAt(player.x, player.z);
      if (room && room.id !== activeRoom) selectRoom(room);
      const place = room?.name || '过厅';
      if (currentPosition !== place) {
        currentPosition = place;
        positionLabel.textContent = walkOnly ? place : `当前位置 · ${place}`;
      }
      const id = room?.id || 'passage';
      if (locationId !== id) {
        locationId = id;
        stage.dataset.location = id;
      }
      if (walkOnly) {
        stage.dataset.walkX = player.x.toFixed(3);
        stage.dataset.walkZ = player.z.toFixed(3);
      }
      renderer.render(scene, perspective);
    }
    stage.dataset.ready = 'true';
  }

  setMode(walkOnly ? 'walk' : 'overview');
  if (!walkOnly) selectRoom(firstRoom);
  requestAnimationFrame(draw);
}

startPreview().catch((error) => {
  byId('fallback').hidden = false;
  console.error(error);
});
