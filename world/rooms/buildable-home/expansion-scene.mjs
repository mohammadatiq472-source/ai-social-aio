import * as THREE from 'three';
import { junction, junctionApproach, livingRoom, partition } from './home-spaces.mjs';
import { createLivingFinish } from './living-finish.mjs';

export function createLivingRoomScene(scene, sharedWall, materials) {
  const group = new THREE.Group();
  scene.add(group);
  const height = livingRoom.height;
  const span = livingRoom.east - livingRoom.west;
  const depth = livingRoom.south - livingRoom.north;
  const middle = (livingRoom.west + livingRoom.east) / 2;
  const masonry = materials.wall(span);
  const slabMaterial = new THREE.MeshStandardMaterial({ color: 0x816d5a, roughness: .88 });

  function box(parent, size, at, material) {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(...size), material);
    mesh.position.set(...at);
    mesh.receiveShadow = true;
    parent.add(mesh);
    return mesh;
  }
  function wall(name, size, [x, z]) {
    const section = new THREE.Group();
    section.name = name;
    section.position.set(x, 0, z);
    group.add(section);
    box(section, [size[0], height, size[1]], [0, height / 2, 0], masonry);
    box(section, [size[0] + .014, .085, size[1] + .014], [0, .0425, 0], materials.trim);
    return section;
  }
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(span, depth), materials.floor);
  floor.rotation.x = -Math.PI / 2;
  floor.position.set(middle, 0, 0);
  floor.receiveShadow = true;
  group.add(floor);
  const slab = box(group, [span + .11, .20, depth + .20], [middle - .045, -.101, 0], slabMaterial);
  box(group, [junction.east - junction.west + .004, .032, junction.south - junction.north], [
    (junction.east + junction.west) / 2, -.016, (junction.north + junction.south) / 2,
  ], materials.trim);
  const ceiling = box(group, [span, .10, depth], [middle, height + .05, 0], materials.ceiling);
  const sharedThickness = junction.east - junction.west;
  const north = wall('north', [span + sharedThickness, .10], [middle - sharedThickness / 2, livingRoom.north - .05]);
  const south = wall('south', [span + sharedThickness, .10], [middle - sharedThickness / 2, livingRoom.south + .05]);
  const east = wall('east', [.10, depth], [livingRoom.east + .05, 0]);
  const updateFinish = createLivingFinish(group, materials.scannedMaps);
  const divider = partition.map((segment) => wall('partition', [.10, segment.south - segment.north], [
    (segment.west + segment.east) / 2, (segment.north + segment.south) / 2,
  ]));
  const lintel = box(group, [.10, height - 2.10, junction.south - junction.north], [
    (junction.west + junction.east) / 2, (height + 2.10) / 2, (junction.south + junction.north) / 2,
  ], masonry);

  const proposal = new THREE.Group();
  const translucent = new THREE.MeshBasicMaterial({ color: 0x4488a3, opacity: .25, transparent: true, depthWrite: false });
  box(proposal, [span, .064, depth], [middle, -.032, 0], translucent);
  box(proposal, [span, .045, .029], [middle, .023, livingRoom.north], translucent);
  box(proposal, [span, .045, .029], [middle, .023, livingRoom.south], translucent);
  box(proposal, [.029, .045, depth], [livingRoom.east, .023, 0], translucent);
  box(proposal, [junctionApproach.east - junctionApproach.west, .009, junction.south - junction.north], [
    (junction.west + junction.east) / 2, .009, (junction.south + junction.north) / 2,
  ], translucent);
  scene.add(proposal);

  return function sync(expanded, building, preview, camera, kitchen, bedroom, night) {
    sharedWall.visible = !expanded;
    group.visible = expanded;
    proposal.visible = preview;
    north.visible = !kitchen;
    east.visible = !bedroom;
    slab.visible = building;
    ceiling.visible = lintel.visible = !building;
    for (const wall of divider) wall.scale.y = building ? .21 / height : 1;
    const x = camera.position.x - middle;
    const z = camera.position.z;
    const distance = Math.max(.001, Math.hypot(x, z));
    for (const [wall, facing] of [[north, -z], [south, z], [east, x]]) {
      wall.scale.y = building ? THREE.MathUtils.lerp(1, .21 / height,
        THREE.MathUtils.smoothstep(facing / distance, .08, .37)) : 1;
    }
    updateFinish(night, south.scale.y);
  };
}
