import * as THREE from 'three';
import { buildWallParts, ceiling, depth, furniture, hallDepth, markers, openFrontDoor, rooms, wallBox, width } from './plan.mjs';

const palette = {
  shell: 0xf4f3ef, trim: 0x526477, white: 0xf8f8f6, graphite: 0x7d8c9a,
  soft: 0xb8c9d4, oak: 0xd7c9b6, stone: 0xc8c4bd, tile: 0xcbd8db,
  glass: 0x84b9d8, marker: 0x2a6c92,
};

const roomFinish = {
  elevator: 'stone', entry: 'stone', living: 'oak', dining: 'oak', kitchen: 'stone',
  corridor: 'oak', primary: 'oak', ensuite: 'tile', 'bed-a': 'oak', 'bed-b': 'oak',
  'bath-a': 'tile', gym: 'soft', study: 'oak',
};

export function createApartment({ cutaway = false, includeFurniture = true, gameplayMarkers = markers } = {}) {
  const root = new THREE.Group();
  root.name = 'Apartment_whitebox';
  const materials = Object.fromEntries(Object.entries(palette).map(([name, color]) => [
    name, new THREE.MeshStandardMaterial({ name, color, roughness: 0.86 }),
  ]));
  const glass = materials.glass;
  glass.transparent = true;
  glass.opacity = 0.27;
  glass.depthWrite = false;
  glass.side = THREE.DoubleSide;

  const group = (name, parent = root) => {
    const node = new THREE.Group();
    node.name = name;
    parent.add(node);
    return node;
  };
  const box = (parent, name, x, y, z, w, h, d, finish) => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), materials[finish]);
    mesh.name = name;
    mesh.position.set(x, y, z);
    parent.add(mesh);
    return mesh;
  };
  const slab = (parent, name, [x1, z1, x2, z2], y, h, finish, inset = 0) =>
    box(parent, name, (x1 + x2) / 2, y, (z1 + z2) / 2, x2 - x1 - inset, h, z2 - z1 - inset, finish);

  const floors = group('Floor_and_zones');
  slab(floors, 'apartment_slab', [0, 0, width, depth], -0.14, 0.27, 'graphite');
  slab(floors, 'elevator_landing_slab', [6.9, depth, 9.7, depth + hallDepth], -0.14, 0.27, 'graphite');
  slab(floors, 'living_approach', [6.2, 5.5, 12, 7.3], -0.01, 0.02, 'oak');
  slab(floors, 'suite_approach', [4, 4.55, 6.2, 7.3], -0.01, 0.02, 'oak');
  for (const room of rooms) {
    slab(floors, `floor_${room.id}`, room.bounds, -0.008, 0.016, roomFinish[room.id]);
  }
  if (!cutaway) {
    const ceilings = group('Ceilings');
    slab(ceilings, 'apartment_ceiling', [0, 0, width, depth], ceiling + 0.055, 0.11, 'shell');
    slab(ceilings, 'elevator_ceiling', [6.9, depth, 9.7, depth + hallDepth], ceiling + 0.055, 0.11, 'shell');
  }

  const shell = group('Walls');
  const { openings, parts } = buildWallParts();
  const wallLimit = cutaway ? 0.82 : ceiling;
  for (const [i, [x, z, w, d, bottom, top]] of parts.entries()) {
    const visibleTop = Math.min(top, wallLimit);
    if (bottom < visibleTop) {
      box(shell, `wall_${i}`, x, (bottom + visibleTop) / 2, z, w, visibleTop - bottom, d, 'shell');
    }
  }

  const frames = group('Door_and_window_frames');
  for (const [i, { axis, fixed, a, b, bottom, top, kind, id }] of openings.entries()) {
    const name = id || `window-${i}`;
    const visibleTop = cutaway ? (kind === 'window' ? 0.72 : 0.51) : top;
    const frameStrip = (suffix, start, end, low, high, finish, thickness = 0.062) => {
      const [x, z, w, d] = wallBox(axis, fixed, start, end, low, high);
      box(frames, `${name}_${suffix}`, x, (low + high) / 2, z, axis === 'x' ? w : thickness,
        high - low, axis === 'x' ? thickness : d, finish);
    };
    frameStrip('jamb_a', a, a + 0.045, bottom, visibleTop, 'trim');
    frameStrip('jamb_b', b - 0.045, b, bottom, visibleTop, 'trim');
    frameStrip('head', a, b, visibleTop - 0.035, visibleTop, 'trim');
    if (kind === 'window') {
      frameStrip('sill', a, b, bottom, bottom + 0.035, 'trim');
      frameStrip('pane', a + 0.04, b - 0.04, bottom + 0.035, visibleTop - 0.035, 'glass', 0.018);
      for (let j = 1, spans = Math.ceil((b - a) / 1.75); j < spans; j += 1) {
        const bar = a + (b - a) * j / spans;
        frameStrip(`mullion_${j}`, bar - 0.018, bar + 0.018, bottom, visibleTop, 'trim');
      }
    } else {
      frameStrip('threshold', a, b, 0.002, 0.011, id === 'front-door' ? 'marker' : 'stone', 0.15);
    }
  }

  const doors = group('Doors');
  const [doorX, doorZ, doorWidth, doorDepth] = openFrontDoor;
  box(doors, 'open_front_door', doorX, cutaway ? 0.33 : 1.1, doorZ, doorWidth, cutaway ? 0.66 : 2.2, doorDepth, 'oak');
  box(doors, 'elevator_frame', 8.3, cutaway ? 0.33 : 1.21, 16.08, 1.87, cutaway ? 0.66 : 2.42, 0.14, 'trim');
  for (const [index, x] of [7.875, 8.725].entries()) {
    box(doors, `elevator_leaf_${index}`, x, cutaway ? 0.31 : 1.13, 15.99, 0.835, cutaway ? 0.62 : 2.25, 0.065, 'soft');
  }

  const furnishings = includeFurniture ? group('Furniture_placeholders') : null;
  for (const [id, x, z, w, d, h, type] of includeFurniture ? furniture : []) {
    const node = group(id, furnishings);
    node.position.set(x, 0, z);
    const piece = (name, px, py, pz, pw, ph, pd, finish) =>
      box(node, name, px, py, pz, pw, ph, pd, finish);
    const legs = (height, finish = 'graphite') => {
      for (const lx of [-w * 0.38, w * 0.38]) {
        for (const lz of [-d * 0.38, d * 0.38]) {
          piece('leg', lx, height / 2, lz, 0.06, height, 0.06, finish);
        }
      }
    };
    switch (type) {
      case 'bed':
        piece('bed_base', 0, 0.17, 0, w, 0.34, d, 'oak');
        piece('mattress', 0, h - 0.13, 0, w - 0.08, 0.26, d - 0.08, 'white');
        piece('blanket', 0, h + 0.014, d * 0.18, w - 0.11, 0.028, d * 0.59, 'soft');
        piece('headboard', 0, h * 0.75, -d / 2 + 0.046, w, h * 1.5, 0.092, 'oak');
        for (const px of w > 1.6 ? [-w * 0.23, w * 0.23] : [0]) {
          piece('pillow', px, h + 0.04, -d * 0.29, w > 1.6 ? 0.66 : 0.58, 0.08, 0.37, 'white');
        }
        break;
      case 'sofa':
        piece('seat', 0, 0.26, 0, w, 0.41, d, 'soft');
        piece('back', -w * 0.37, 0.57, 0, 0.23, 0.52, d, 'graphite');
        for (const pz of [-d / 2 + 0.09, d / 2 - 0.09]) {
          piece('arm', 0, 0.39, pz, w, 0.62, 0.18, 'soft');
        }
        break;
      case 'chair':
        legs(0.42);
        piece('seat', 0, 0.45, 0, w, 0.08, d, 'soft');
        piece('back', 0, (h + 0.49) / 2, d / 2 - 0.04, w, h - 0.49, 0.08, 'soft');
        if (id.startsWith('study')) node.rotation.y = -Math.PI / 2;
        break;
      case 'table':
      case 'desk':
      case 'bench':
        legs(h - 0.065);
        piece('top', 0, h - 0.035, 0, w, 0.07, d, type === 'bench' ? 'graphite' : 'oak');
        if (type === 'desk') {
          for (const pz of [-1, 1]) {
            piece('monitor', w * 0.22, h + 0.27, pz, 0.045, 0.36, 0.63, 'trim');
            piece('keyboard', -w * 0.15, h + 0.016, pz, 0.16, 0.032, 0.37, 'soft');
          }
        }
        break;
      case 'vanity':
        piece('counter', 0, h / 2, 0, w, h, d, 'white');
        for (const px of [-w * 0.24, w * 0.24]) {
          piece('basin', px, h + 0.017, 0, 0.48, 0.034, d - 0.09, 'tile');
          piece('tap', px, h + 0.083, d * 0.4, 0.045, 0.166, 0.045, 'graphite');
        }
        break;
      case 'tub':
        piece('basin', 0, 0.16, 0, w, 0.32, d, 'white');
        for (const px of [-w / 2 + 0.07, w / 2 - 0.07]) {
          piece('long_rim', px, h / 2, 0, 0.14, h, d, 'white');
        }
        for (const pz of [-d / 2 + 0.072, d / 2 - 0.072]) {
          piece('short_rim', 0, h / 2, pz, w - 0.28, h, 0.144, 'white');
        }
        break;
      case 'shower':
        piece('tray', 0, h / 2, 0, w, h, d, 'tile');
        piece('glass_screen', 0, cutaway ? 0.27 : 0.82, -d / 2 + 0.02, w * 0.57, cutaway ? 0.48 : 1.58, 0.018, 'glass');
        break;
      case 'toilet':
        piece('base', 0, h * 0.43, 0.06, w * 0.85, h * 0.86, d * 0.8, 'white');
        piece('tank', 0, h * 0.72, -d * 0.33, w, h * 1.44, d * 0.33, 'white');
        break;
      case 'treadmill':
        piece('belt', 0, h / 2, 0, w, h, d, 'graphite');
        for (const px of [-w * 0.37, w * 0.37]) {
          piece('rail', px, 0.54, -d * 0.36, 0.065, 1.08, 0.065, 'trim');
        }
        piece('console', 0, 1.08, -d * 0.38, w, 0.095, 0.25, 'soft');
        break;
      default:
        piece('body', 0, h / 2 - 0.028, 0, w, h - 0.056, d, 'white');
        piece('cap', 0, h - 0.028, 0, w, 0.056, d, 'stone');
    }
  }

  const pointNodes = group('Gameplay_markers');
  for (const [name, x, z, yaw] of gameplayMarkers) {
    const marker = group(name, pointNodes);
    marker.position.set(x, name === 'dialogue-living-camera' ? 1.58 : 0, z);
    marker.rotation.y = yaw;
  }
  return root;
}
