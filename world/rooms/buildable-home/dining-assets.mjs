import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { tableScale, tableTop, tablewareSlots } from './dining-layout.mjs';
import { createModernDining } from './modern-dining.mjs';

function material(color, roughness) {
  return new THREE.MeshStandardMaterial({ color, roughness });
}

function roundedBox(parent, name, dimensions, position, surface, radius) {
  const mesh = new THREE.Mesh(new RoundedBoxGeometry(...dimensions, 3, radius), surface);
  mesh.name = name;
  mesh.position.set(...position);
  parent.add(mesh);
  return mesh;
}

function createChair() {
  const group = new THREE.Group();
  group.name = '胡桃木餐椅';
  const wood = material(0x59402d, 0.62);
  const edge = material(0xe3d2bb, 0.90);
  const cloth = material(0xc9b69c, 0.95);
  for (const x of [-0.168, 0.168]) {
    for (const z of [-0.158, 0.152]) {
      const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.024, 0.017, 0.418, 12), wood);
      leg.position.set(x, 0.208, z);
      leg.rotation.z = x * 0.23;
      leg.rotation.x = -z * 0.16;
      group.add(leg);
    }
    roundedBox(group, '椅背立柱', [0.037, 0.43, 0.049], [x, 0.594, 0.176], wood, 0.014).rotation.x = 0.09;
  }
  roundedBox(group, '木座框', [0.448, 0.044, 0.426], [0, 0.414, -0.006], wood, 0.019);
  roundedBox(group, '缝边', [0.427, 0.026, 0.405], [0, 0.444, -0.01], edge, 0.013);
  roundedBox(group, '米色织物坐垫', [0.422, 0.049, 0.40], [0, 0.457, -0.01], cloth, 0.023);
  roundedBox(group, '胡桃木弧边靠背', [0.405, 0.185, 0.045], [0, 0.757, 0.199], wood, 0.021).rotation.x = 0.10;
  roundedBox(group, '织物背垫', [0.357, 0.139, 0.032], [0, 0.756, 0.164], cloth, 0.015).rotation.x = 0.10;
  return group;
}

function lathe(profile, surface) {
  return new THREE.Mesh(new THREE.LatheGeometry(profile.map(([r, y]) => new THREE.Vector2(r, y)), 56), surface);
}

export const diningDishProfiles = {
  plate: [[0, .005], [.084, .005], [.087, 0], [.095, 0], [.099, .008], [.112, .010], [.128, .020],
    [.129, .023], [.126, .026], [.113, .022], [.093, .012], [0, .011]],
  cup: [[0, 0], [.032, 0], [.036, .005], [.047, .079], [.047, .084], [.044, .087], [.041, .084],
    [.041, .079], [.030, .012], [0, .012]],
};
export const cupHandle = { x: .039, y: .046, radius: .023, tube: .0058 };

function createTableware() {
  const plate = new THREE.Group();
  const cup = new THREE.Group();
  plate.name = '哑光陶瓷盘';
  cup.name = '釉面陶瓷杯';
  const porcelain = material(0xece1cc, 0.51);
  const glaze = material(0x81918b, 0.35);
  plate.add(lathe(diningDishProfiles.plate, porcelain));
  cup.add(lathe(diningDishProfiles.cup, glaze));
  const handle = new THREE.Mesh(new THREE.TorusGeometry(cupHandle.radius, cupHandle.tube, 12, 28, Math.PI), glaze);
  handle.position.set(cupHandle.x, cupHandle.y, 0);
  handle.rotation.z = -Math.PI / 2;
  cup.add(handle);
  return { plate, cup };
}

function grounded(object) {
  object.position.y -= new THREE.Box3().setFromObject(object, true).min.y;
  object.traverse((node) => { if (node.isMesh) node.castShadow = node.receiveShadow = true; });
  return new THREE.Box3().setFromObject(object, true);
}

export function createDiningAssets(table, scannedMaps) {
  table.scale.set(...tableScale);
  const chair = createChair();
  const tableware = createTableware();
  const modern = scannedMaps ? createModernDining(scannedMaps) : { tables: {}, chairs: {}, pendants: {} };
  const tables = { table, ...modern.tables };
  const chairs = { chairs: chair, ...modern.chairs };
  const bounds = { chair: grounded(chair), ...Object.fromEntries([...Object.entries(tables), ...Object.entries(modern.chairs)]
    .map(([id, model]) => [id, grounded(model)])) };
  const seatEyes = { chairs: 1.22, ...Object.fromEntries(Object.entries(modern.chairs).map(([id, model]) =>
    [id, new THREE.Box3().setFromObject(model.getObjectByName('seat-cushion'), true).max.y + .738])) };
  for (const { model } of Object.values(modern.pendants)) model.traverse((node) => {
    if (node.isMesh) node.castShadow = false;
  });
  const caster = new THREE.Raycaster(new THREE.Vector3(), new THREE.Vector3(0, -1, 0));
  const sample = (model) => tablewareSlots.map((places) => Object.fromEntries(Object.entries(places).map(([type, [x, , z]]) => {
    const radius = type === 'plate' ? 0.09 : 0.032;
    const heights = Array.from({ length: 8 }, (_, i) => {
      const angle = i * Math.PI / 4;
      caster.ray.origin.set(x + radius * Math.cos(angle), 1.5, z + radius * Math.sin(angle));
      return caster.intersectObject(model, true)[0]?.point.y ?? tableTop;
    });
    const surface = Math.max(...heights);
    return [type, [x, surface + 0.0015, z]];
  })));
  const slotsByTable = Object.fromEntries(Object.entries(tables).map(([id, model]) => [id, sample(model)]));
  return { tables, chairs, pendants: modern.pendants, table, chair, tableware, slots: slotsByTable.table, slotsByTable, bounds, seatEyes };
}

export function furniturePreviews(renderer, roomScene, { tables, chairs, pendants, tableware }, floorModels) {
  const stage = new THREE.Scene();
  stage.background = new THREE.Color(0xe6ded3);
  stage.environment = roomScene.environment;
  stage.add(new THREE.HemisphereLight(0xfff5ed, 0xaa8d78, 1.7));
  const softbox = new THREE.DirectionalLight(0xfff4e7, 2.3);
  softbox.position.set(-2, 3, 3);
  stage.add(softbox);
  const camera = new THREE.OrthographicCamera(-0.83, 0.83, 0.62, -0.62, 0.01, 20);
  function chairPair(chair) {
    const pair = new THREE.Group();
    for (const x of [-0.30, .30]) {
      const model = chair.clone(true);
      model.position.x = x;
      model.rotation.y = -0.30;
      pair.add(model);
    }
    return pair;
  }
  const dishes = new THREE.Group();
  for (const [x, z] of [[-.24, -.10], [.24, .10]]) {
    const plate = tableware.plate.clone(true);
    plate.position.set(x, 0, z);
    const cup = tableware.cup.clone(true);
    cup.position.set(x + .12, 0, z - .17);
    dishes.add(plate, cup);
  }
  renderer.setSize(480, 360, false);
  function preview(object, target, position, zoom) {
    stage.add(object);
    camera.position.set(...position);
    camera.lookAt(...target);
    camera.zoom = zoom;
    camera.updateProjectionMatrix();
    renderer.render(stage, camera);
    const src = renderer.domElement.toDataURL('image/jpeg', 0.88);
    object.removeFromParent();
    return src;
  }
  return {
    'dining-chairs': preview(chairPair(chairs.chairs), [0, .41, 0], [1.2, 1.0, -2], 1.12),
    'dining-tableware': preview(dishes, [0, .015, -.06], [.68, 1.25, 1.6], 1.67),
    console: preview(floorModels.console, [0, .30, 0], [1.2, .92, 1.9], 1.5),
    desk: preview(floorModels.desk, [0, .37, 0], [1.2, 1.0, 1.9], 1.32),
    display: preview(floorModels.display, [-.26, .85, 0], [1.4, 1.53, 3], .62),
    ...Object.fromEntries(Object.entries(tables).filter(([id]) => id !== 'table').map(([id, model]) =>
      [id, preview(model.clone(true), [0, .40, 0], [1.45, 1.2, 2.6], .98)])),
    ...Object.fromEntries(Object.entries(chairs).filter(([id]) => id !== 'chairs').map(([id, model]) =>
      [id, preview(chairPair(model), [0, .41, 0], [1.2, 1.0, -2], 1.07)])),
    ...Object.fromEntries(Object.entries(pendants).map(([id, { model }]) =>
      [id, preview(model.clone(true), [0, .29, 0], [1.1, .32, 2.7], 1.19)])),
  };
}
