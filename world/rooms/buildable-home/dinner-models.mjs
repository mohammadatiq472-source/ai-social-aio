import * as THREE from 'three';

const tomato = new THREE.MeshStandardMaterial({ color: 0xb84f34, roughness: .56 });
const pepper = new THREE.MeshStandardMaterial({ color: 0xd7a16a, roughness: .64 });
const herbs = new THREE.MeshStandardMaterial({ color: 0x577539, roughness: .74 });
const cooked = new THREE.MeshStandardMaterial({ color: 0xa94b29, roughness: .36 });
const ceramic = new THREE.MeshStandardMaterial({ color: 0xc8c3aa, roughness: .56 });
const piece = new THREE.SphereGeometry(1, 12, 8);
const tray = new THREE.CylinderGeometry(.12, .09, .025, 36);

function ingredient(group, material, size, at) {
  const mesh = new THREE.Mesh(piece, material);
  mesh.scale.set(...size);
  mesh.position.set(...at);
  group.add(mesh);
}

export function mealPortion(prepared = false) {
  const group = new THREE.Group();
  const positions = [[-.04, -.01], [0, .02], [.04, -.023], [.015, -.046], [-.034, .042], [.052, .029]];
  positions.forEach(([x, z], i) => {
    const y = .008 + (i % 2) * .006;
    ingredient(group, i % 3 ? (prepared ? tomato : cooked) : pepper, [.034, .014, .028], [x, y, z]);
    ingredient(group, herbs, [.015, .004, .007], [x + .009, y + .012, z]);
  });
  return group;
}

export function ingredients() {
  const group = new THREE.Group();
  const plate = new THREE.Mesh(tray, ceramic);
  plate.position.y = .0125;
  group.add(plate);
  for (const [x, z] of [[-.047, .026], [.018, .028], [.049, -.035]]) {
    ingredient(group, tomato, [.032, .027, .031], [x, .047, z]);
    ingredient(group, herbs, [.012, .004, .013], [x, .074, z]);
  }
  ingredient(group, herbs, [.083, .009, .015], [-.018, .032, -.046]);
  return group;
}
