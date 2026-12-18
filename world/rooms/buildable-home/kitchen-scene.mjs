import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { faucetOutlet, fridge, kitchenFixtures, kitchenOpening, kitchenPartition, kitchenRoom, kitchenStations } from './home-spaces.mjs';
import { foodHeld } from './dinner-state.mjs';
import { ingredients, mealPortion } from './dinner-models.mjs';

export function createKitchenScene(scene, materials, eye) {
  const group = new THREE.Group();
  group.name = '开放厨房';
  scene.add(group);
  const preview = new THREE.Group();
  scene.add(preview);
  const height = kitchenRoom.height;
  const span = kitchenRoom.east - kitchenRoom.west;
  const depth = kitchenRoom.south - kitchenRoom.north;
  const cx = (kitchenRoom.west + kitchenRoom.east) / 2;
  const cz = (kitchenRoom.north + kitchenRoom.south) / 2;
  const stone = new THREE.MeshStandardMaterial({ color: 0xcec3af, roughness: .47 });
  const ivory = new THREE.MeshStandardMaterial({ color: 0xd6ccba, roughness: .59 });
  const wood = new THREE.MeshStandardMaterial({ color: 0x69503e, roughness: .68 });
  const steel = new THREE.MeshStandardMaterial({ color: 0x8a969b, roughness: .31, metalness: .72 });
  const dark = new THREE.MeshStandardMaterial({ color: 0x252724, roughness: .28 });
  const glaze = new THREE.MeshStandardMaterial({ color: 0x657b73, roughness: .5 });
  const selection = new THREE.MeshBasicMaterial({ color: 0x4488a3, opacity: .25, transparent: true, depthWrite: false });
  const wall = materials.wall(span);

  function box(parent, size, position, material, round = 0) {
    const geometry = round ? new RoundedBoxGeometry(...size, 2, round) : new THREE.BoxGeometry(...size);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(...position);
    mesh.receiveShadow = true;
    parent.add(mesh);
    return mesh;
  }
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(span, depth), materials.floor);
  floor.position.set(cx, 0, cz);
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  group.add(floor);
  box(group, [span + .1, .20, depth + .1], [cx, -.101, cz - .05], materials.trim);
  box(group, [kitchenOpening.east - kitchenOpening.west, .04, .103], [
    (kitchenOpening.west + kitchenOpening.east) / 2, -.02, (kitchenOpening.north + kitchenOpening.south) / 2,
  ], materials.trim);
  const roof = box(group, [span, .1, depth], [cx, height + .05, cz], materials.ceiling);
  const north = box(group, [span + .2, height, .10], [cx, height / 2, kitchenRoom.north - .05], wall);
  const side = [kitchenRoom.west - .05, kitchenRoom.east + .05].map((x) =>
    box(group, [.10, height, depth + .10], [x, height / 2, cz + .05], wall));
  const split = kitchenPartition.map(({ west, east, north, south }) => box(group, [east - west, height, south - north],
    [(west + east) / 2, height / 2, (north + south) / 2], wall));
  box(preview, [span, .05, depth], [cx, -.025, cz], selection);
  box(preview, [kitchenOpening.east - kitchenOpening.west, .01, 1.03],
    [(kitchenOpening.east + kitchenOpening.west) / 2, .008, kitchenOpening.south], selection);

  const run = group;
  const front = kitchenFixtures.south;
  const back = kitchenFixtures.north;
  const cabinetZ = (front + back) / 2;
  const cabinetDepth = front - back;
  const center = fridge.hingeX + fridge.width / 2;
  box(run, [fridge.width, 1.88, .038], [center, .94, back + .023], ivory, .013);
  for (const sign of [-1, 1]) {
    box(run, [.037, 1.88, cabinetDepth], [center + sign * (fridge.width - .037) / 2, .94, cabinetZ], ivory, .011);
  }
  for (const y of [.08, .64, 1.17, 1.40, 1.85]) {
    box(run, [.63, .04, cabinetDepth - .045], [center, y, cabinetZ - .006], y === .64 || y === 1.17 ? steel : ivory, .01);
  }
  const fridgeDoor = new THREE.Group();
  fridgeDoor.name = '冰箱门铰链';
  fridgeDoor.position.set(fridge.hingeX, 0, fridge.z);
  run.add(fridgeDoor);
  for (const [height, y, gripY] of [[1.32, .69, 1.17], [.51, 1.62, 1.72]]) {
    box(fridgeDoor, [fridge.width, height, .048], [fridge.width / 2, y, .004], ivory, .014);
    box(fridgeDoor, [.16, .022, .027], [fridge.width - .20, gripY, .036], steel, .009);
  }
  const availableFood = ingredients();
  availableFood.position.set(center, 1.19, cabinetZ + .025);
  run.add(availableFood);
  box(run, [3.57, .09, cabinetDepth - .057], [5.08, .045, cabinetZ - .025], dark, .008);
  box(run, [3.57, .679, cabinetDepth], [5.08, .430, cabinetZ], wood, .018);
  box(run, [3.61, .24, .025], [5.08, 1.013, back + .005], stone, .006);
  const strip = new THREE.MeshStandardMaterial({ color: 0xffeee0, roughness: .62, emissive: 0xffdeb2, emissiveIntensity: 0 });
  box(run, [3.54, .054, .25], [5.08, 1.65, back + .128], wood, .007);
  box(run, [3.42, .010, .023], [5.08, 1.618, back + .229], strip, .003);
  const taskLights = [3.96, 5.08, 6.20].map((x) => {
    const light = new THREE.SpotLight(0xffe6ca, 0, 2, .88, .9, 2);
    light.position.set(x, 1.606, back + .25);
    light.target.position.set(x, .87, cabinetZ);
    run.add(light, light.target);
    return light;
  });
  for (const x of [3.7, 4.55, 5.40, 6.25]) {
    box(run, [.80, .68, .025], [x, .455, front - .01], wood, .012);
    box(run, [.16, .017, .025], [x, .70, front + .004], steel, .006);
  }
  const { x: dx, y: outletY, z: bowlZ } = faucetOutlet;
  const opening = { west: dx - .265, east: dx + .265, north: bowlZ - .15, south: bowlZ + .15 };
  for (const [west, east, north, south] of [
    [3.28, opening.west, back, front], [opening.east, 6.88, back, front],
    [opening.west, opening.east, back, opening.north], [opening.west, opening.east, opening.south, front],
  ]) {
    box(run, [east - west, .043, south - north], [(east + west) / 2, .873, (north + south) / 2], stone);
  }
  // The sink interior is recessed below the surrounding counter surface.
  box(run, [.53, .022, .30], [dx, .788, bowlZ], steel, .009);
  for (const sign of [-1, 1]) {
    box(run, [.016, .095, .30], [dx + sign * .258, .831, bowlZ], steel);
    box(run, [.53, .095, .016], [dx, .831, bowlZ + sign * .143], steel);
  }
  const drain = new THREE.Mesh(new THREE.CylinderGeometry(.028, .032, .005, 22), dark);
  drain.position.set(dx, .801, bowlZ);
  run.add(drain);
  const faucet = new THREE.CatmullRomCurve3([
    new THREE.Vector3(dx, .89, back + .062), new THREE.Vector3(dx, 1.14, back + .062),
    new THREE.Vector3(dx, 1.23, back + .15), new THREE.Vector3(dx, outletY, bowlZ),
  ]);
  run.add(new THREE.Mesh(new THREE.TubeGeometry(faucet, 24, .018, 10, false), steel));
  box(run, [.075, .019, .024], [dx + .08, .96, back + .065], steel, .008);
  const water = new THREE.Mesh(new THREE.CylinderGeometry(.008, .014, 1, 12), new THREE.MeshStandardMaterial({
    color: 0x9ad9ed, opacity: .65, transparent: true, roughness: .15, depthWrite: false,
  }));
  group.add(water);
  const boardX = kitchenStations.board.x;
  box(run, [.36, .019, .24], [boardX, .905, bowlZ], wood, .008);
  const chopped = mealPortion(true);
  chopped.position.set(boardX, .922, bowlZ);
  run.add(chopped);
  const inHand = ingredients();
  inHand.position.set(.23, -.25, -.46);
  eye.add(inHand);
  box(run, [.46, .028, .46], [kitchenStations.rack.x, .909, cabinetZ], wood, .012);
  box(run, [.46, .085, .020], [kitchenStations.rack.x, .95, cabinetZ - .22], wood, .010);
  box(run, [.57, .020, .42], [6.34, .904, bowlZ], dark, .012);
  for (const x of [6.20, 6.46]) {
    const ring = new THREE.Mesh(new THREE.TorusGeometry(.071, .005, 8, 28), steel);
    ring.rotation.x = -Math.PI / 2;
    ring.position.set(x, .916, bowlZ);
    run.add(ring);
  }
  const stoveX = kitchenStations.stove.x;
  const heat = new THREE.Mesh(new THREE.TorusGeometry(.094, .005, 8, 32),
    new THREE.MeshBasicMaterial({ color: 0xdb572b }));
  heat.rotation.x = -Math.PI / 2;
  heat.position.set(stoveX, .920, bowlZ);
  run.add(heat);
  const pot = new THREE.Mesh(new THREE.LatheGeometry([
    [0, 0], [.068, 0], [.09, .01], [.095, .095], [.09, .095], [.084, .013], [0, .013],
  ].map(([r, y]) => new THREE.Vector2(r, y)), 36), glaze);
  pot.position.set(stoveX, .918, bowlZ);
  run.add(pot);
  for (const side of [-1, 1]) box(run, [.054, .016, .036], [stoveX + side * .112, .988, bowlZ], steel, .008);
  const potMeal = mealPortion();
  potMeal.position.set(stoveX, .96, bowlZ);
  potMeal.scale.setScalar(.80);
  run.add(potMeal);

  function update({ built, building, pending, camera, tapOpen, cupUnderWater, dinner, dt, reduceMotion, night }) {
    group.visible = built;
    preview.visible = pending;
    strip.emissiveIntensity = night ? 1.5 : .12;
    for (const light of taskLights) light.intensity = night ? 8.5 : 0;
    roof.visible = !building;
    water.visible = tapOpen;
    const angle = dinner.fridge ? -fridge.openAngle : 0;
    fridgeDoor.rotation.y = reduceMotion || Math.abs(angle - fridgeDoor.rotation.y) < .004
      ? angle : THREE.MathUtils.damp(fridgeDoor.rotation.y, angle, 13, dt);
    availableFood.visible = dinner.prep === 'idle';
    chopped.visible = dinner.prep === 'chopped';
    heat.visible = dinner.stove;
    potMeal.visible = dinner.prep === 'cooked' || dinner.prep === 'ready';
    potMeal.scale.setScalar(dinner.portions === 1 ? .58 : .80);
    inHand.visible = built && !building && foodHeld(dinner);
    inHand.rotation.x = -eye.rotation.x;
    const streamLength = cupUnderWater ? .046 : .36;
    water.position.set(dx, outletY - streamLength / 2, bowlZ);
    water.scale.y = streamLength;
    const lower = (mesh, cut) => {
      mesh.scale.y = cut ? .21 / height : 1;
      mesh.position.y = cut ? .105 : height / 2;
    };
    lower(north, building && camera.position.z < cz);
    lower(side[0], building && camera.position.x < cx);
    lower(side[1], building && camera.position.x > cx);
    for (const part of split) lower(part, building);
    return Math.abs(angle - fridgeDoor.rotation.y) > 0;
  }
  return { update, get fridgeAngle() { return fridgeDoor.rotation.y; } };
}
