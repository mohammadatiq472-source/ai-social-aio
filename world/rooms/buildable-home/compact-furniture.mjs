import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';

export function createCompactFurniture() {
  const grain = document.createElement('canvas');
  grain.width = grain.height = 128;
  const paint = grain.getContext('2d');
  paint.fillStyle = '#755540';
  paint.fillRect(0, 0, 128, 128);
  for (let i = 0; i < 96; i++) {
    const y = (i * 49) % 128;
    paint.strokeStyle = i % 3 === 0 ? '#b1836144' : '#301c1533';
    paint.beginPath();
    paint.moveTo(0, y);
    paint.bezierCurveTo(36, y + Math.sin(i) * 4, 90, y - Math.cos(i) * 3, 128, y);
    paint.stroke();
  }
  const map = new THREE.CanvasTexture(grain);
  map.colorSpace = THREE.SRGBColorSpace;
  const wood = new THREE.MeshStandardMaterial({ map, roughness: .66 });
  const brass = new THREE.MeshStandardMaterial({ color: 0x9d7549, metalness: .68, roughness: .46 });
  const beige = new THREE.MeshStandardMaterial({ color: 0xc6af96, roughness: .89 });
  const ivory = new THREE.MeshStandardMaterial({ color: 0xe9e2d0, roughness: .84 });

  function box(group, size, position, material = wood, radius = .012) {
    const mesh = new THREE.Mesh(new RoundedBoxGeometry(...size, 2, radius), material);
    mesh.position.set(...position);
    mesh.castShadow = mesh.receiveShadow = true;
    group.add(mesh);
  }
  const console = new THREE.Group();
  box(console, [.78, .55, .278], [0, .336, -.012]);
  box(console, [.82, .035, .32], [0, .6285, 0]);
  for (const x of [-.335, .335]) for (const z of [-.105, .105]) {
    box(console, [.045, .073, .044], [x, .0365, z]);
  }
  for (const y of [.215, .463]) {
    box(console, [.743, .234, .022], [0, y, .134]);
    box(console, [.108, .014, .019], [0, y + .055, .154], brass, .006);
  }

  const desk = new THREE.Group();
  box(desk, [1.02, .04, .47], [0, .725, -.055]);
  for (const x of [-.435, .435]) for (const z of [-.23, .116]) {
    box(desk, [.043, .706, .047], [x, .353, z], wood, .009);
  }
  box(desk, [.92, .095, .037], [0, .64, -.251]);
  box(desk, [.31, .074, .315], [.275, .662, -.052]);
  box(desk, [.08, .012, .018], [.275, .668, .113], brass, .005);
  box(desk, [.155, .024, .215], [-.22, .757, -.10], beige);
  box(desk, [.122, .014, .16], [-.19, .776, -.096], ivory, .004);
  const stool = new THREE.Group();
  stool.position.set(-.13, 0, .103);
  box(stool, [.35, .07, .30], [0, .413, 0], beige, .034);
  for (const x of [-.13, .13]) for (const z of [-.107, .107]) {
    box(stool, [.032, .38, .034], [x, .19, z], wood, .007);
  }
  desk.add(stool);
  const models = { console, desk };
  const bounds = Object.fromEntries(Object.entries(models).map(([id, object]) =>
    [id, new THREE.Box3().setFromObject(object, true)]));
  return { models, bounds };
}
