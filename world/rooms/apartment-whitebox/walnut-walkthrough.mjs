import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { RectAreaLightUniformsLib } from 'three/addons/lights/RectAreaLightUniformsLib.js';
import { isWalkable } from './plan.mjs';
import { rollingDisplay, walnutFurniture } from './walnut-plan.mjs';
import { walnutLights } from './walnut-lighting.mjs';

export function lightWalnutApartment(renderer, scene, hemisphere, sun, interiorLights) {
  renderer.toneMapping = THREE.AgXToneMapping;
  renderer.toneMappingExposure = 1.15;
  const pmrem = new THREE.PMREMGenerator(renderer);
  const environment = new RoomEnvironment();
  scene.environment = pmrem.fromScene(environment, 0.07).texture;
  scene.environmentIntensity = 0.20;
  environment.dispose();
  pmrem.dispose();

  hemisphere.color.setHex(0xfff3e7);
  hemisphere.groundColor.setHex(0xa38a73);
  hemisphere.intensity = 0.61;
  // Low-strength overhead bounce keeps contact shadows without an exterior sunbeam.
  sun.color.setHex(0xffebd7);
  sun.intensity = 0.48;
  sun.position.set(12.6, 24, 6.8);
  sun.target.position.set(10, 0.0, 5.3);
  sun.shadow.normalBias = 0.017;
  sun.shadow.mapSize.set(renderer.getPixelRatio() > 1.36 ? 1536 : 2048, renderer.getPixelRatio() > 1.36 ? 1536 : 2048);

  RectAreaLightUniformsLib.init();
  // A fixed-size pool avoids recompiling WebGL shaders on room changes.
  const pool = Array.from({ length: 8 }, () => {
    const light = new THREE.RectAreaLight();
    interiorLights.add(light);
    return light;
  });
  const assigned = new Map();
  let lastX = Infinity;
  let lastZ = Infinity;
  let lastState;
  const circuits = {
    1: 'entryLight', 4: 'livingLight', 5: 'livingLight', 6: 'livingLight', 7: 'livingLight',
    10: 'kitchenLight', 11: 'kitchenLight', 12: 'primaryLight', 13: 'primaryLight',
    14: 'guestALight', 15: 'guestBLight', 16: 'ensuiteLight', 17: 'ensuiteLight',
    18: 'bathLight', 20: 'studyLight', 21: 'studyLight',
  };
  return (x, z, state) => {
    if (state === lastState && Math.hypot(x - lastX, z - lastZ) < 0.12) return;
    lastState = state;
    lastX = x;
    lastZ = z;
    const nearest = walnutLights.map((spec, index) => ({
      spec, index, distance: Math.hypot(x - spec[5][0], z - spec[5][2]),
    })).sort((a, b) => a.distance - b.distance).slice(0, pool.length);
    const wanted = new Set(nearest.map(({ spec }) => spec[0]));
    for (const [name, light] of assigned) {
      if (wanted.has(name)) continue;
      assigned.delete(name);
      light.name = '';
    }
    for (const { spec, index, distance } of nearest) {
      const [name, color, intensity, w, h, from, to] = spec;
      let light = assigned.get(name);
      if (!light) {
        light = pool.find((fixture) => !fixture.name);
        light.name = name;
        light.color.setHex(color);
        light.width = w;
        light.height = h;
        light.position.set(...from);
        light.lookAt(...to);
        assigned.set(name, light);
      }
      light.intensity = state?.[circuits[index]] === false ? 0 : 1.27 * intensity * (1 - THREE.MathUtils.smoothstep(distance, 4.4, 8.5));
    }
  }
}

export function addContactShadows(root) {
  const size = 64;
  const pixels = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const r = Math.hypot((2 * x + 1) / size - 1, (2 * y + 1) / size - 1);
      pixels[(y * size + x) * 4 + 1] = 255 * (1 - THREE.MathUtils.smoothstep(r, 0.12, 1)) ** 2;
    }
  }
  const texture = new THREE.DataTexture(pixels, size, size);
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  const plane = new THREE.PlaneGeometry(1, 1);
  plane.rotateX(-Math.PI / 2);
  const soft = new THREE.MeshBasicMaterial({
    color: 0x23160e, alphaMap: texture, transparent: true, opacity: 0.27, depthWrite: false,
  });
  // An alpha gradient keeps contact visible under broad, shadowless area lighting.
  const footprints = [];
  for (const [id, x, z, width, depth, , kind] of walnutFurniture) {
    if (kind === 'shower' || kind === 'rug' || id === rollingDisplay.name) continue;
    const y = id.startsWith('dining-') || id.startsWith('primary-bed') ? 0.017 : 0.009;
    footprints.push([x, y, z, width + 0.38, depth + 0.38]);
    if (!id.startsWith('dining-chair-')) continue;
    for (const dx of [-0.155, 0.155]) {
      for (const dz of [-0.145, 0.145]) {
        footprints.push([x + dx, y + 0.0003, z + dz, 0.17, 0.17]);
      }
    }
  }
  const contacts = new THREE.InstancedMesh(plane, soft, footprints.length);
  const matrix = new THREE.Matrix4();
  for (const [i, [x, y, z, w, d]] of footprints.entries()) {
    contacts.setMatrixAt(i, matrix.makeScale(w, 1, d).setPosition(x, y, z));
  }
  root.getObjectByName('Furniture_assets').add(contacts);
  const [, , , , , tableHeight] = walnutFurniture.find(([id]) => id === 'dining-table');
  for (let i = 0; i < 4; i += 1) {
    const plateShadow = new THREE.Mesh(plane, soft);
    plateShadow.scale.set(0.31, 1, 0.30);
    plateShadow.position.y = tableHeight + 0.0015;
    root.getObjectByName(`dining-setting-${i}`).add(plateShadow);
  }
}

export function connectRollingDisplay(root, stage, player, collisions) {
  const cart = root.getObjectByName(rollingDisplay.name);
  const screen = root.getObjectByName('rolling_display_surface');
  const connector = root.getObjectByName('display_dock_connector');
  const dockIndicator = root.getObjectByName('display_dock_indicator');
  if (!cart || !screen?.isMesh || !connector || !dockIndicator?.isMesh) {
    throw new Error('Apartment GLB is missing the rolling display or its charging dock');
  }
  const move = document.getElementById('move-display');
  const cast = document.getElementById('cast-display');
  const input = document.getElementById('media-file');
  const controls = document.getElementById('display-controls');
  const feedback = document.getElementById('media-feedback');
  const dockFeedback = document.getElementById('dock-feedback');
  dockIndicator.material = dockIndicator.material.clone();
  const defaultMaterial = screen.material;
  const activeMaterial = new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false });
  const boxes = [...collisions, [...rollingDisplay.parking, ...rollingDisplay.footprint]];
  const collider = boxes.at(-1);
  let target = null;
  let video = null;
  let url = null;
  let generation = 0;
  let contentChanged = false;
  let lastNear = false;
  stage.dataset.display = 'parking';

  const near = () => Math.hypot(player.x - collider[0], player.z - collider[1]) < 1.8;
  function connectDock(connected) {
    connector.visible = connected;
    const status = dockIndicator.material;
    status.color.setHex(connected ? 0x8cddac : 0x815744);
    status.emissive.setHex(connected ? 0x6ecb9a : 0x49281a);
    status.emissiveIntensity = connected ? 1.35 : 0.22;
    stage.dataset.dock = connected ? 'connected' : 'empty';
    dockFeedback.hidden = !connected || !near();
    contentChanged = true;
  }
  connectDock(true);
  function tell(message) {
    feedback.textContent = message;
    feedback.hidden = !message || !near();
  }
  function moveDisplay() {
    if (!near() || target) return;
    const next = stage.dataset.display === 'parking' ? 'presentation' : 'parking';
    target = { stop: next, position: rollingDisplay[next] };
    stage.dataset.display = 'moving';
    connectDock(false);
    move.disabled = true;
    tell('');
  }
  function castMedia() {
    if (near()) input.click();
  }
  move.addEventListener('click', moveDisplay);
  cast.addEventListener('click', castMedia);
  window.addEventListener('keydown', (event) => {
    if (event.repeat || event.ctrlKey || event.metaKey || event.altKey || document.querySelector('dialog[open]')) return;
    if (event.code === 'KeyE') moveDisplay();
    if (event.code === 'KeyF') castMedia();
  });

  function clearMedia() {
    if (video) {
      video.pause();
      video.removeAttribute('src');
      video.load();
      video = null;
    }
    if (url) {
      URL.revokeObjectURL(url);
      url = null;
    }
    activeMaterial.map?.dispose();
    activeMaterial.map = null;
    screen.material = defaultMaterial;
    delete stage.dataset.media;
  }
  input.addEventListener('change', async () => {
    const [file] = input.files;
    input.value = '';
    if (!file) return;
    const token = ++generation;
    clearMedia();
    contentChanged = true;
    tell('');
    try {
      url = URL.createObjectURL(file);
      let texture;
      const isVideo = file.type.startsWith('video/');
      if (isVideo) {
        video = document.createElement('video');
        video.muted = true;
        video.loop = true;
        video.playsInline = true;
        video.src = url;
        await video.play();
        if (token !== generation) return;
        texture = new THREE.VideoTexture(video);
      } else if (file.type.startsWith('image/')) {
        texture = await new THREE.TextureLoader().loadAsync(url);
        if (token !== generation) {
          texture.dispose();
          return;
        }
      } else {
        throw new Error('Unsupported media type');
      }
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.flipY = false;
      activeMaterial.map = texture;
      activeMaterial.needsUpdate = true;
      screen.material = activeMaterial;
      stage.dataset.media = isVideo ? 'video' : 'image';
      contentChanged = true;
      tell(isVideo ? '本地视频播放中 · 静音' : '本地图片已投放');
    } catch {
      if (token !== generation) return;
      clearMedia();
      contentChanged = true;
      tell('这个文件暂时无法播放');
    }
  });

  function update(dt) {
    let moved = false;
    let stopped = false;
    if (target) {
      const dx = target.position[0] - collider[0];
      const dz = target.position[1] - collider[1];
      const remaining = Math.hypot(dx, dz);
      const progress = remaining > 0 ? Math.min(1, 2.05 * dt / remaining) : 1;
      const next = [collider[0] + dx * progress, collider[1] + dz * progress, ...rollingDisplay.footprint];
      if (isWalkable(player.x, player.z, [next])) {
        [collider[0], collider[1]] = next;
        cart.position.x = next[0];
        cart.position.z = next[1];
        moved = true;
        if (progress === 1) {
          stage.dataset.display = target.stop;
          connectDock(target.stop === 'parking');
          target = null;
          move.disabled = false;
          stopped = true;
        }
      } else if (!feedback.textContent && near()) {
        tell('请让开推车的移动路线');
      }
    }
    const isNear = near();
    if (lastNear !== isNear) {
      lastNear = isNear;
      controls.hidden = !isNear;
      feedback.hidden = !isNear || !feedback.textContent;
      dockFeedback.hidden = !isNear || stage.dataset.dock !== 'connected';
    }
    const render = moved || contentChanged || Boolean(video && !video.paused && video.readyState >= 2);
    contentChanged = false;
    return { render, stopped };
  }

  return { boxes, update };
}
