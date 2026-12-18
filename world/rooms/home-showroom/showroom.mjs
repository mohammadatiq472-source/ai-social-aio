import * as THREE from 'three';
import { createBedroom } from './bedroom-scene.mjs';
import { bedPose, clearances, footprint, intersects, lampPose, movedBedPose, room, spawn, walkable } from './layout.mjs';

const byId = (id) => document.getElementById(id);
const stage = byId('stage');
const measurements = byId('measurements');
const feedback = byId('feedback');

async function start() {
  const { renderer, scene, canvas, eastWall, southWall, roof, furniture, light, bulb, lampBox, lampBounds,
    modelsByBed, boundsByBed, accessories, fitted } = await createBedroom(stage);

  const camera = new THREE.PerspectiveCamera(61, 1, 0.04, 22);
  const overviewCamera = new THREE.OrthographicCamera(-4, 4, 2.5, -2.5, 0.08, 28);
  overviewCamera.position.set(4.6, 6.8, 6.5);
  overviewCamera.lookAt(0, 0.3, 0);
  const player = { ...spawn };
  const keys = new Set();
  const inputKeys = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowLeft', 'ArrowDown', 'ArrowRight']);
  let style = 'single';
  let pose = bedPose;
  let textiles = true;
  let illuminated = true;
  let overview = false;
  let bedBox;
  let needsFrame = true;
  let drag;

  const pressed = (id, on) => byId(id).setAttribute('aria-pressed', String(on));
  const changeScene = () => { renderer.shadowMap.needsUpdate = true; needsFrame = true; };
  function furnish(nextStyle, nextPose) {
    const nextBox = footprint(boundsByBed[nextStyle], nextPose);
    if (intersects(nextBox, lampBox) || !walkable(player.x, player.z, [nextBox, lampBox])) {
      feedback.textContent = '换放位置会挡住家具或你现在站的位置。';
      stage.dataset.placement = 'blocked';
      return;
    }
    const old = modelsByBed[style];
    old.removeFromParent();
    style = nextStyle;
    pose = nextPose;
    bedBox = nextBox;
    const model = modelsByBed[style];
    model.position.x = pose.x;
    model.position.z = pose.z;
    furniture.add(model);
    const { sockets, throwMesh } = fitted[style];
    if (throwMesh) throwMesh.visible = !textiles;
    for (const [i, { prop, initialY }] of accessories.entries()) {
      const anchor = sockets[i];
      model.add(prop);
      prop.position.set(anchor.x, anchor.y + initialY, anchor.z);
      prop.visible = textiles;
    }
    model.updateWorldMatrix(true, true);
    const bedBounds = boundsByBed[style];
    const { west, foot } = clearances(bedBox);
    const lampGap = lampBox.west - bedBox.east;
    measurements.textContent = `床占地 ${(bedBox.east - bedBox.west).toFixed(2)} × ${(bedBox.south - bedBox.north).toFixed(2)} m · 左侧 ${west.toFixed(2)} m · 床尾 ${foot.toFixed(2)} m · 灯旁 ${lampGap.toFixed(2)} m`;
    Object.assign(stage.dataset, {
      bed: style, bedX: String(pose.x), bedZ: String(pose.z), floorGap: String(bedBounds.min.y),
      lampFloorGap: String(lampBounds.min.y),
      textiles: String(textiles), placement: 'valid', westClearance: west.toFixed(4), footClearance: foot.toFixed(4),
      lampClearance: lampGap.toFixed(4), bedEast: bedBox.east.toFixed(4), lampWest: lampBox.west.toFixed(4),
      pillowWorld: accessories[0].prop.getWorldPosition(new THREE.Vector3()).toArray().join(','),
      blanketWorld: accessories[1].prop.getWorldPosition(new THREE.Vector3()).toArray().join(','),
      contacts: sockets.map(({ samples, gap }) => `${samples}/${gap.toFixed(4)}`).join(','),
    });
    pressed('single', style === 'single');
    pressed('double', style === 'double');
    pressed('bedding', textiles);
    pressed('shift', pose === movedBedPose);
    feedback.textContent = '';
    changeScene();
  }
  function lightSwitch(value) {
    illuminated = value;
    light.intensity = illuminated ? 20 : 0;
    bulb.material.emissive.setHex(illuminated ? 0xffcc92 : 0x000000);
    bulb.material.emissiveIntensity = illuminated ? 1.5 : 0;
    stage.dataset.lamp = String(illuminated);
    pressed('lamp', illuminated);
    changeScene();
  }
  furnish(style, pose);
  lightSwitch(true);
  byId('single').onclick = () => furnish('single', pose);
  byId('double').onclick = () => furnish('double', pose);
  byId('shift').onclick = () => furnish(style, pose === bedPose ? movedBedPose : bedPose);
  byId('bedding').onclick = () => { textiles = !textiles; furnish(style, pose); };
  byId('lamp').onclick = () => lightSwitch(!illuminated);
  byId('view').onclick = () => {
    overview = !overview;
    eastWall.visible = southWall.visible = roof.visible = !overview;
    pressed('view', overview);
    stage.dataset.view = overview ? 'overview' : 'walk';
    keys.clear();
    changeScene();
  };
  byId('reset').onclick = () => { Object.assign(player, spawn); keys.clear(); needsFrame = true; };
  window.addEventListener('keydown', (event) => {
    if (event.code === 'KeyE' && !event.repeat && !overview && Math.hypot(player.x - lampPose.x, player.z - lampPose.z) <= 1.45) lightSwitch(!illuminated);
    if (!inputKeys.has(event.code) || overview || event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    keys.add(event.code);
  });
  window.addEventListener('keyup', (event) => keys.delete(event.code));
  window.addEventListener('blur', () => keys.clear());
  document.addEventListener('visibilitychange', () => keys.clear());
  for (const button of document.querySelectorAll('[data-key]')) {
    button.onpointerdown = (event) => {
      if (overview) return;
      button.setPointerCapture(event.pointerId);
      keys.add(button.dataset.key);
    };
    button.onlostpointercapture = () => keys.delete(button.dataset.key);
  }
  canvas.onpointerdown = (event) => {
    if (overview) return;
    drag = { x: event.clientX, y: event.clientY, id: event.pointerId };
    canvas.setPointerCapture(event.pointerId);
  };
  canvas.onpointermove = (event) => {
    if (overview || drag?.id !== event.pointerId) return;
    player.yaw -= (event.clientX - drag.x) * 0.005;
    player.pitch = THREE.MathUtils.clamp(player.pitch - (event.clientY - drag.y) * 0.005, -1.24, 1.24);
    drag.x = event.clientX;
    drag.y = event.clientY;
    needsFrame = true;
  };
  canvas.onlostpointercapture = () => { drag = undefined; };
  new ResizeObserver(() => {
    const { clientWidth, clientHeight } = stage;
    const aspect = Math.max(1, clientWidth) / Math.max(1, clientHeight);
    renderer.setSize(clientWidth, clientHeight, false);
    camera.aspect = aspect;
    camera.updateProjectionMatrix();
    const half = Math.max(2.75, 3.28 / aspect);
    Object.assign(overviewCamera, { top: half, bottom: -half, left: -half * aspect, right: half * aspect });
    overviewCamera.updateProjectionMatrix();
    needsFrame = true;
  }).observe(stage);

  let last = performance.now();
  renderer.setAnimationLoop((now) => {
    const dt = Math.min(0.045, (now - last) / 1000);
    last = now;
    if (!overview && keys.size) {
      const held = (a, b) => Number(keys.has(a) || keys.has(b));
      const v = held('KeyW', 'ArrowUp') - held('KeyS', 'ArrowDown');
      const h = held('KeyD', 'ArrowRight') - held('KeyA', 'ArrowLeft');
      if (v || h) {
        const step = 1.8 * dt / Math.hypot(v, h);
        const dx = (h * Math.cos(player.yaw) - v * Math.sin(player.yaw)) * step;
        const dz = (-h * Math.sin(player.yaw) - v * Math.cos(player.yaw)) * step;
        if (walkable(player.x + dx, player.z, [bedBox, lampBox])) player.x += dx;
        if (walkable(player.x, player.z + dz, [bedBox, lampBox])) player.z += dz;
        needsFrame = true;
      }
    }
    if (!needsFrame) return;
    camera.position.set(player.x, 1.58, player.z);
    camera.rotation.set(player.pitch, player.yaw, 0, 'YXZ');
    stage.dataset.x = player.x.toFixed(4);
    stage.dataset.z = player.z.toFixed(4);
    renderer.render(scene, overview ? overviewCamera : camera);
    stage.dataset.ready = 'true';
    needsFrame = false;
  });
}

start().catch((error) => {
  console.error(error);
  measurements.textContent = '样间载入失败。请在支持 WebGL 的 Chrome 或 Edge 打开。';
});
