import * as THREE from 'three';
import { PreviewAvatar } from 'charakuru-preview';
import { intersects, walkable } from '../home-showroom/layout.mjs';
import { entryRoute } from './home-state.mjs';

function readAsset(id, name) {
  const node = document.getElementById(id);
  const encoded = node.textContent;
  node.remove();
  if (Uint8Array.fromBase64) return new File([Uint8Array.fromBase64(encoded)], name);
  const decoded = atob(encoded);
  const bytes = new Uint8Array(decoded.length);
  for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i);
  return new File([bytes], name);
}

function findStandingSpot(obstacles, player, canStand) {
  const radius = 0.29;
  const preferred = { x: 0.5, z: -0.75 };
  const candidates = [];
  for (const [x, z] of entryRoute(obstacles).points) {
    const box = { west: x - radius, east: x + radius, north: z - radius, south: z + radius };
    const away = Math.hypot(x - preferred.x, z - preferred.z);
    if (Math.abs(x) > 1.7 || z < -1.48 || z > 0.5
      || obstacles.some((other) => intersects(box, other)) || !walkable(player.x, player.z, [box])) continue;
    candidates.push({ x, z, box, away });
  }
  return candidates.sort((a, b) => a.away - b.away).find(({ box }) => canStand(box));
}

export async function loadResident(scene, stage, obstacles, player, redraw, canStand) {
  const spot = findStandingSpot(obstacles, player, canStand);
  if (!spot) {
    document.getElementById('resident-model').remove();
    document.getElementById('resident-idle').remove();
    stage.dataset.resident = 'no-space';
    return null;
  }
  const avatar = new PreviewAvatar({ scene });
  avatar.setActive(true);
  await avatar.loadVRM(readAsset('resident-model', 'DeepSeek.vrm'));
  await avatar.loadVRMA(readAsset('resident-idle', 'DeepSeek-Idle.vrma'));
  const { x, z, box } = spot;
  const model = avatar.model;
  model.position.set(x, 0, z);
  model.rotation.y += Math.atan2(player.x - x, player.z - z);
  model.updateMatrixWorld(true);

  const marker = new THREE.Mesh(new THREE.RingGeometry(0.25, 0.29, 38),
    new THREE.MeshBasicMaterial({
      color: 0x287889, side: THREE.DoubleSide, transparent: true, depthTest: false, depthWrite: false, toneMapped: false,
    }));
  marker.rotation.x = -Math.PI / 2;
  marker.position.set(x, 0.012, z);
  marker.renderOrder = 5;
  marker.visible = false;
  scene.add(marker);

  const controls = document.getElementById('resident-review');
  const option = document.getElementById('resident-policy');
  let building = false;
  let selecting = false;
  function showForMode() {
    const policy = RESIDENT_COMPARISON ? option.value : 'focus';
    const hide = building && (policy === 'hide' || policy === 'focus' && selecting);
    model.visible = !hide;
    marker.visible = hide;
    stage.dataset.resident = hide ? 'marker' : 'model';
    redraw();
  }
  option.onchange = showForMode;
  avatar.play();
  avatar.tick(1 / 60);
  showForMode();
  stage.dataset.residentPosition = model.position.toArray().join(',');
  stage.dataset.residentId = model.uuid;
  return {
    box,
    sync(mode, placement) {
      building = mode;
      selecting = placement;
      controls.hidden = !RESIDENT_COMPARISON || !building;
      showForMode();
    },
    advance(dt) {
      if (building || !dt) return;
      avatar.tick(dt);
      stage.dataset.residentMotion = avatar.action.time.toFixed(4);
      redraw();
    },
  };
}
