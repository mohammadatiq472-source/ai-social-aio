import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { entryCabinet, entryLeaf, entrySwitch, entryTray, foyer, gallery, galleryMouth, homeMouth,
  lift, liftButton, liftMouth, publicBench, splitWall } from './entry-layout.mjs';
import { doorAtFloor, floors, groundLobby, groundPlanters } from './lift-floors.mjs';

export function createEntryScene(scene, materials) {
  const space = new THREE.Group();
  const plan = new THREE.Group();
  const ground = new THREE.Group();
  const car = new THREE.Group();
  ground.position.y = floors.ground.y;
  space.add(car);
  scene.add(space, plan, ground);
  const height = foyer.height;
  const trims = materials.trim;
  const plaster = materials.wall(3.8);
  const stone = new THREE.MeshStandardMaterial({ color: 0xc5b7a4, roughness: .74 });
  const panel = new THREE.MeshStandardMaterial({ color: 0x6b5244, roughness: .63 });
  const textile = new THREE.MeshStandardMaterial({ color: 0x847361, roughness: .88 });
  const brass = new THREE.MeshStandardMaterial({ color: 0xab8a54, metalness: .66, roughness: .34 });
  const steel = new THREE.MeshStandardMaterial({ color: 0xa09a90, metalness: .73, roughness: .36 });
  const frosted = new THREE.MeshStandardMaterial({ color: 0xe5d9c4, emissive: 0xffd0a0, emissiveIntensity: .66, roughness: .42 });
  const glow = frosted.clone();
  const preview = new THREE.MeshBasicMaterial({ color: 0x4488a3, opacity: .25, transparent: true, depthWrite: false });
  const cuts = [];
  const lids = [];
  const slabs = [];

  function box(parent, size, xyz, material, radius = 0) {
    const mesh = new THREE.Mesh(radius ? new RoundedBoxGeometry(...size, 2, radius) : new THREE.BoxGeometry(...size), material);
    mesh.position.set(...xyz);
    mesh.receiveShadow = true;
    parent.add(mesh);
    return mesh;
  }
  function floor(boxArea, material) {
    const { west, east, north, south } = boxArea;
    const cx = (west + east) / 2;
    const cz = (north + south) / 2;
    const span = east - west;
    const depth = south - north;
    box(space, [span, .025, depth], [cx, -.0125, cz], material);
    slabs.push(box(space, [span + .08, .18, depth + .08], [cx, -.115, cz], panel));
    lids.push(box(space, [span + .10, .10, depth + .10], [cx, height + .05, cz], materials.ceiling));
    box(plan, [span, .042, depth], [cx, -.021, cz], preview);
  }
  function wall(w, d, x, z, facing = null, material = plaster) {
    const section = new THREE.Group();
    section.position.set(x, 0, z);
    space.add(section);
    box(section, [w, height, d], [0, height / 2, 0], material);
    box(section, [w + .015, .075, d + .015], [0, .0375, 0], trims);
    cuts.push({ section, facing, x, z });
  }
  function seam(area, mouth, material) {
    for (const side of splitWall(area, mouth)) {
      wall(side.east - side.west, side.south - side.north, (side.west + side.east) / 2,
        (side.north + side.south) / 2, null, material);
    }
    const span = mouth.east - mouth.west;
    const x = (mouth.west + mouth.east) / 2;
    const z = (mouth.south + mouth.north) / 2;
    box(space, [span, .025, .105], [x, -.0125, z], brass);
    lids.push(box(space, [span, height - 2.12, .10], [x, (height + 2.12) / 2, z], material));
  }
  for (const [area, material] of [[foyer, materials.floor], [gallery, stone]]) floor(area, material);
  for (const area of [foyer, gallery]) {
    const z = (area.south + area.north) / 2;
    for (const side of [-1, 1]) {
      const x = side < 0 ? area.west - .05 : area.east + .05;
      wall(.10, area.south - area.north + .10, x, z, [side, 0]);
    }
  }
  seam(gallery, galleryMouth, plaster);
  seam(gallery, liftMouth, panel);
  box(space, [homeMouth.east - homeMouth.west, .026, .107], [0, -.013, entryLeaf.z], brass);

  const leaf = new THREE.Group();
  leaf.position.set(entryLeaf.x, 0, entryLeaf.z);
  space.add(leaf);
  box(leaf, [entryLeaf.width, 2.06, .047], [entryLeaf.width / 2, 1.047, 0], panel, .008);
  for (const sign of [-1, 1]) {
    box(leaf, [.060, .17, .011], [entryLeaf.width - .10, 1.05, sign * .026], brass, .005);
    box(leaf, [.12, .025, .053], [entryLeaf.width - .14, 1.075, sign * .05], brass, .009);
  }

  const { west, east, north, south } = entryCabinet;
  const cabinetX = (east + west) / 2;
  const cabinetZ = (south + north) / 2;
  box(space, [east - west, .87, south - north], [cabinetX, .435, cabinetZ], panel, .02);
  box(space, [east - west + .014, .033, south - north + .014], [cabinetX, .883, cabinetZ], stone, .01);
  for (const z of [3.22, 3.79]) box(space, [.028, .019, .16], [west - .01, .70, z], brass, .007);
  box(space, [.208, .019, .285], [entryTray.x, entryTray.y - .01, entryTray.z], brass, .008);
  for (const side of [-1, 1]) box(space, [.012, .026, .285], [entryTray.x + side * .101, entryTray.y, entryTray.z], brass);
  lids.push(box(space, [.035, .10, .08], [entrySwitch.x, 1.06, entrySwitch.z], brass, .006));
  lids.push(box(space, [.15, .18, .20], [.997, 1.76, entrySwitch.z], glow, .02));
  const light = new THREE.PointLight(0xffc28a, 0, 3.85, 2);
  light.position.set(.84, 1.73, entrySwitch.z);
  space.add(light);

  const centerLift = (liftMouth.west + liftMouth.east) / 2;
  const span = liftMouth.east - liftMouth.west;
  function sliding(parent, z) {
    return [-1, 1].map((side) => {
      const center = centerLift + side * span / 4;
      const mesh = box(parent, [span / 2, 2.10, .049], [center, 1.07, z], steel, .008);
      return { mesh, side, center };
    });
  }
  const homePanels = sliding(space, gallery.south + .047);
  const groundPanels = sliding(ground, gallery.south + .047);
  const carPanels = sliding(car, lift.north + .035);
  const carCenterZ = (lift.north + lift.south) / 2;
  const carWidth = lift.east - lift.west;
  const carDepth = lift.south - lift.north;
  box(car, [carWidth, .15, carDepth], [centerLift, -.075, carCenterZ], stone);
  const carTop = box(car, [carWidth, .08, carDepth], [centerLift, height - .13, carCenterZ], panel);
  const carWalls = [box(car, [carWidth, height, .10], [centerLift, height / 2, lift.south + .045], panel)];
  for (const x of [lift.west - .04, lift.east + .04]) {
    carWalls.push(box(car, [.08, height, carDepth], [x, height / 2, carCenterZ], plaster));
  }
  for (const side of splitWall(lift, liftMouth)) {
    carWalls.push(box(car, [side.east - side.west, height, .055], [
      (side.west + side.east) / 2, height / 2, lift.north + .035,
    ], panel));
  }
  const carHeader = box(car, [span, .35, .06], [centerLift, 2.24, lift.north + .035], panel);
  lids.push(box(space, [.091, .22, .032], [liftButton.x, 1.14, liftButton.z], panel, .009));
  lids.push(box(space, [.038, .038, .022], [liftButton.x, 1.14, liftButton.z - .018], brass, .014));
  const carDetails = [
    box(car, [.037, .22, .115], [lift.east - .027, 1.16, 7.24], steel, .01),
    box(car, [.021, .025, .031], [lift.east - .049, 1.12, 7.24], frosted, .006),
    box(car, [.021, .025, .031], [lift.east - .049, 1.20, 7.24], frosted, .006),
    box(car, [.83, .046, .36], [centerLift, 2.42, 7.61], frosted),
  ];
  const carLight = new THREE.PointLight(0xffecd3, 4, 3.8);
  carLight.position.set(centerLift, 2.30, 7.61);
  car.add(carLight);
  for (const x of [-3.35, -.2, 3.55]) {
    lids.push(box(space, [1.36, .041, .132], [x, 2.52, 5.62], frosted));
    const fill = new THREE.PointLight(0xffe0bb, 5, 4.4, 2);
    fill.position.set(x, 2.46, 5.62);
    space.add(fill);
  }
  box(space, [1.62, .13, .51], [3.695, .26, 6.363], panel, .019);
  box(space, [1.71, .20, .59], [3.695, .426, 6.365], textile, .039);
  box(space, [1.71, .37, .13], [3.695, .69, publicBench.south - .07], textile, .040);
  for (const x of [3.01, 4.38]) box(space, [.08, .22, .36], [x, .11, 6.37], brass, .010);

  function sign(label, at, rotation = 0, parent = space, width = .70) {
    const canvas = document.createElement('canvas');
    canvas.width = 384;
    canvas.height = 96;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#564439';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#fff1dc';
    ctx.font = '36px "Microsoft YaHei", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, canvas.width / 2, canvas.height / 2);
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(width, width / 4), new THREE.MeshBasicMaterial({ map: texture }));
    mesh.position.set(...at);
    mesh.rotation.y = rotation;
    parent.add(mesh);
    if (parent === space) lids.push(mesh);
  }
  sign('住宅 01', [0, 2.22, gallery.north + .002]);
  sign('电梯厅', [centerLift, 2.27, gallery.south - .007], Math.PI);
  sign('休息廊', [3.7, 1.37, gallery.south - .007], Math.PI);

  const gx = (groundLobby.west + groundLobby.east) / 2;
  const gz = (groundLobby.north + groundLobby.south) / 2;
  const gw = groundLobby.east - groundLobby.west;
  const gd = groundLobby.south - groundLobby.north;
  box(ground, [gw, .06, gd], [gx, -.03, gz], stone);
  box(ground, [gw + .2, .10, gd + .2], [gx, height + .05, gz], materials.ceiling);
  box(ground, [gw + .2, height, .10], [gx, height / 2, groundLobby.north - .05], plaster);
  for (const x of [groundLobby.west - .05, groundLobby.east + .05]) {
    box(ground, [.10, height, gd + .10], [x, height / 2, gz], plaster);
  }
  for (const side of splitWall(groundLobby, liftMouth)) {
    box(ground, [side.east - side.west, height, .10], [(side.west + side.east) / 2, height / 2, gallery.south + .05], panel);
  }
  box(ground, [span, height - 2.12, .10], [centerLift, (height + 2.12) / 2, gallery.south + .05], panel);
  box(ground, [span, .026, .105], [centerLift, -.013, gallery.south + .05], brass);
  box(ground, [.091, .22, .032], [liftButton.x, 1.14, liftButton.z], panel, .009);
  box(ground, [.038, .038, .022], [liftButton.x, 1.14, liftButton.z - .018], brass, .014);
  for (const x of [-4.1, -1.80, .46]) {
    box(ground, [1.54, .04, .11], [x, 2.49, 4.23], frosted);
    const pool = new THREE.PointLight(0xffe6c9, 7, 5.8);
    pool.position.set(x, 2.4, 4.23);
    ground.add(pool);
  }
  for (let x = -2.22; x < 1.05; x += .12) {
    box(ground, [.047, 2.35, .042], [x, 1.17, groundLobby.north + .023], panel);
  }
  box(ground, [2.28, .009, 3.27], [-.71, .004, 4.30],
    new THREE.MeshStandardMaterial({ color: 0xaa9280, roughness: .96 }), .005);
  const terracotta = new THREE.MeshStandardMaterial({ color: 0x956b58, roughness: .77 });
  const olive = new THREE.MeshStandardMaterial({ color: 0x566747, roughness: .76 });
  const potShape = new THREE.CylinderGeometry(.206, .157, .41, 24);
  const leafShape = new THREE.SphereGeometry(1, 12, 8);
  for (const { x, z } of groundPlanters) {
    const pot = new THREE.Mesh(potShape, terracotta);
    pot.position.set(x, .205, z);
    ground.add(pot);
    for (let i = 0; i < 12; i++) {
      const a = i * 2.39996;
      const blade = new THREE.Mesh(leafShape, olive);
      blade.scale.set(.057, .215, .026);
      blade.position.set(x + Math.cos(a) * .067, .61 + (i % 4) * .079, z + Math.sin(a) * .067);
      blade.rotation.set(Math.sin(a) * .47, a, Math.cos(a) * .42);
      ground.add(blade);
    }
  }
  sign('首层大堂', [-.62, 1.54, groundLobby.north + .056], 0, ground, 1.21);
  sign('1 · 电梯', [centerLift, 2.27, gallery.south - .007], Math.PI, ground);

  let slide = 0;
  let lowerSlide = 0;
  function update({ built, pending, building, camera, dt, reduced, state, visitorFloor, carHeight }) {
    space.visible = built;
    plan.visible = pending;
    ground.visible = built && !building && visitorFloor === 'ground';
    if (!built) return false;
    car.position.y = carHeight;
    car.visible = !building || carHeight > -.08;
    carTop.visible = carHeader.visible = !building;
    for (const part of carDetails) part.visible = !building;
    for (const wall of carWalls) {
      wall.scale.y = building ? .21 / height : 1;
      wall.position.y = building ? .105 : height / 2;
    }
    for (const lid of lids) lid.visible = !building;
    for (const slab of slabs) slab.visible = building;
    for (const { section, facing, x, z } of cuts) {
      const near = !facing || (camera.position.x - x) * facing[0] + (camera.position.z - z) * facing[1] > 0;
      section.scale.y = building && near ? .2 / height : 1;
    }
    leaf.scale.y = building ? .2 / height : 1;
    const angle = state.door ? entryLeaf.angle : 0;
    const opening = Number(doorAtFloor(state, 'home'));
    const lowerOpening = Number(doorAtFloor(state, 'ground'));
    const step = (from, to) => reduced || Math.abs(from - to) < .004 ? to : THREE.MathUtils.damp(from, to, 14, dt);
    leaf.rotation.y = step(leaf.rotation.y, angle);
    slide = step(slide, opening);
    lowerSlide = step(lowerSlide, lowerOpening);
    const carSlide = carHeight > -1 ? slide : lowerSlide;
    for (const [panels, openness] of [[homePanels, slide], [groundPanels, lowerSlide], [carPanels, carSlide]]) {
      for (const { mesh, side, center } of panels) {
        mesh.position.x = center + side * span / 2 * openness;
        mesh.scale.y = building ? .10 : 1;
        mesh.position.y = building ? .11 : 1.07;
      }
    }
    glow.emissiveIntensity = state.light ? 1.45 : 0;
    light.intensity = state.light ? 12 : 0;
    return leaf.rotation.y !== angle || slide !== opening || lowerSlide !== lowerOpening;
  }
  return { update, get angle() { return leaf.rotation.y; }, get slide() { return slide; }, get lowerSlide() { return lowerSlide; } };
}
