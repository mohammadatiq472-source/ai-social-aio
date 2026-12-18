import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { bedroomApproach, bedroomDoor, bedroomOpening, bedroomPartition, bedroomRoom, bedroomStations, wardrobeBox } from './home-spaces.mjs';
import { createWardrobeLinen } from './wardrobe-linen.mjs';
import { linenLocation, linenShelves, shelfThickness } from './wardrobe-state.mjs';

export function createBedroomExpansion(scene, materials, handCamera) {
  const group = new THREE.Group();
  const preview = new THREE.Group();
  scene.add(group, preview);
  const { west, east, north, south, height } = bedroomRoom;
  const width = east - west;
  const depth = south - north;
  const cx = (west + east) / 2;
  const cz = (north + south) / 2;
  const plaster = materials.wall(width);
  const oak = materials.floor.clone();
  oak.color.setHex(0xa07d61);
  oak.roughness = .65;
  const fabric = new THREE.MeshStandardMaterial({ color: 0xb8a997, roughness: .87 });
  const wood = new THREE.MeshStandardMaterial({ color: 0x5b4134, roughness: .51 });
  const brass = new THREE.MeshStandardMaterial({ color: 0xa08153, roughness: .37, metalness: .64 });
  const shade = new THREE.MeshStandardMaterial({ color: 0xeee2cd, roughness: .59, emissive: 0xffb96e, emissiveIntensity: 0 });
  const selection = new THREE.MeshBasicMaterial({ color: 0x4488a3, opacity: .25, transparent: true, depthWrite: false });

  function box(parent, size, at, material, radius = 0) {
    const mesh = new THREE.Mesh(radius ? new RoundedBoxGeometry(...size, 2, radius) : new THREE.BoxGeometry(...size), material);
    mesh.position.set(...at);
    mesh.receiveShadow = true;
    parent.add(mesh);
    return mesh;
  }
  function wall(w, d, x, z) {
    const frame = new THREE.Group();
    frame.position.set(x, 0, z);
    box(frame, [w, height, d], [0, height / 2, 0], plaster);
    box(frame, [w + .012, .085, d + .012], [0, .0425, 0], materials.trim);
    group.add(frame);
    return frame;
  }
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(width, depth), materials.floor);
  floor.rotation.x = -Math.PI / 2;
  floor.position.set(cx, 0, cz);
  floor.receiveShadow = true;
  group.add(floor);
  const slab = box(group, [width + .12, .20, depth + .20], [cx, -.102, cz], wood);
  const roof = box(group, [width + .06, .10, depth], [cx, height + .05, cz], materials.ceiling);
  const northWall = wall(width + .10, .10, cx -.05, north - .05);
  const southWall = wall(width + .10, .10, cx -.05, south + .05);
  const eastWall = wall(.10, depth + .20, east + .05, cz);
  const dividers = bedroomPartition.map((part) => wall(part.east - part.west, part.south - part.north,
    (part.west + part.east) / 2, (part.north + part.south) / 2));
  const span = bedroomOpening.south - bedroomOpening.north;
  const openingZ = (bedroomOpening.north + bedroomOpening.south) / 2;
  const lintel = box(group, [.10, height - 2.12, span], [bedroomDoor.x, (height + 2.12) / 2, openingZ], plaster);
  box(group, [.105, .026, span], [bedroomDoor.x, -.013, openingZ], materials.trim);
  const jambs = [bedroomOpening.north + .017, bedroomOpening.south - .017].map((z) =>
    box(group, [.16, 2.12, .035], [bedroomDoor.x, 1.06, z], wood));
  const topFrame = box(group, [.17, .054, span], [bedroomDoor.x, 2.12, openingZ], wood);
  const leaf = new THREE.Group();
  leaf.name = '卧室门铰链';
  leaf.position.set(bedroomDoor.x, 0, bedroomDoor.z);
  group.add(leaf);
  const doorHeight = bedroomDoor.height;
  box(leaf, [bedroomDoor.thickness, doorHeight, bedroomDoor.width], [0, doorHeight / 2 + .017, -bedroomDoor.width / 2], oak, .008);
  for (const side of [-1, 1]) {
    box(leaf, [.011, .15, .051], [side * .025, 1.03, .105 - bedroomDoor.width], brass, .005);
    box(leaf, [.050, .025, .106], [side * .052, 1.06, .145 - bedroomDoor.width], brass, .009);
  }

  box(preview, [width, .05, depth], [cx, -.025, cz], selection);
  box(preview, [bedroomApproach.east - bedroomApproach.west, .009, span], [
    (bedroomApproach.west + bedroomApproach.east) / 2, .009, openingZ,
  ], selection);

  const closetX = (wardrobeBox.west + wardrobeBox.east) / 2;
  const closetZ = (wardrobeBox.north + wardrobeBox.south) / 2;
  const closetDepth = wardrobeBox.east - wardrobeBox.west;
  const closetWidth = wardrobeBox.south - wardrobeBox.north;
  box(group, [.033, 2.18, closetWidth], [wardrobeBox.east - .016, 1.09, closetZ], wood);
  for (const z of [wardrobeBox.north + .019, wardrobeBox.south - .019, closetZ]) {
    box(group, [closetDepth, 2.18, .036], [closetX, 1.09, z], oak, .005);
  }
  for (const y of [.06, linenShelves.lower.centerY, linenShelves.middle.centerY, 1.41, 1.83, 2.17]) {
    box(group, [closetDepth - .045, shelfThickness, closetWidth - .04], [closetX + .022, y, closetZ], oak, .005);
  }
  for (const [y, z, w] of [[1.45, 1.40, .33], [1.53, 1.40, .30]]) {
    box(group, [.30, .08, w], [closetX + .07, y, z], fabric, .016);
  }
  const linen = createWardrobeLinen(group, handCamera, closetX + .055, closetZ + closetWidth / 4);
  const slidingPanel = new THREE.Group();
  group.add(slidingPanel);
  const panelOpenZ = closetZ - closetWidth / 4;
  slidingPanel.position.z = closetZ + closetWidth / 4;
  box(slidingPanel, [.035, 2.08, closetWidth / 2 - .01], [wardrobeBox.west + .024, 1.105, 0], oak, .009);
  box(slidingPanel, [.027, .19, .023], [wardrobeBox.west + .004, 1.13, -.16], brass, .006);
  box(group, [.034, 2.08, closetWidth / 2 - .01], [wardrobeBox.west + .066, 1.105, closetZ - closetWidth / 4], oak, .009);

  const lightZ = bedroomStations.light.z;
  box(group, [.044, .13, .12], [west + .023, 1.28, lightZ], brass, .008);
  box(group, [.185, .09, .19], [west + .127, 1.26, lightZ], shade, .027);
  box(group, [.027, .09, .067], [west + .024, .92, lightZ], brass, .008);
  const light = new THREE.PointLight(0xffbd82, 0, 4.2, 2);
  light.position.set(west + .22, 1.17, lightZ);
  group.add(light);

  function update({ built, pending, building, camera, state, dt, reduceMotion }) {
    group.visible = built;
    linen.update(built, linenLocation({ bedroom: state }), building);
    preview.visible = pending;
    roof.visible = lintel.visible = topFrame.visible = !building;
    slab.visible = building;
    for (const jamb of jambs) jamb.visible = !building;
    const x = camera.position.x - cx;
    const z = camera.position.z - cz;
    const distance = Math.max(.01, Math.hypot(x, z));
    for (const [frame, facing] of [[northWall, -z], [southWall, z], [eastWall, x]]) {
      frame.scale.y = building ? THREE.MathUtils.lerp(1, .21 / height,
        THREE.MathUtils.smoothstep(facing / distance, .08, .37)) : 1;
    }
    for (const divider of dividers) divider.scale.y = building ? .21 / height : 1;
    leaf.scale.y = building ? .21 / height : 1;
    const openAngle = state.door ? bedroomDoor.angle : 0;
    const panelZ = closetZ + (state.wardrobe ? -1 : 1) * closetWidth / 4;
    leaf.rotation.y = reduceMotion || Math.abs(leaf.rotation.y - openAngle) < .004
      ? openAngle : THREE.MathUtils.damp(leaf.rotation.y, openAngle, 13, dt);
    slidingPanel.position.z = reduceMotion || Math.abs(slidingPanel.position.z - panelZ) < .004
      ? panelZ : THREE.MathUtils.damp(slidingPanel.position.z, panelZ, 13, dt);
    shade.emissiveIntensity = state.light ? 1.35 : 0;
    light.intensity = state.light ? 16 : 0;
    return leaf.rotation.y !== openAngle || slidingPanel.position.z !== panelZ;
  }
  return {
    update, linen,
    get doorAngle() { return leaf.rotation.y; },
    get wardrobeZ() { return slidingPanel.position.z; },
    get wardrobeReady() { return Math.abs(slidingPanel.position.z - panelOpenZ) <= .022; },
  };
}
