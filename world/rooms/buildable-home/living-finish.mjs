import * as THREE from 'three';
import { livingRoom } from './home-spaces.mjs';

function curtainPanel(width, height, folds, amplitude, material) {
  const geometry = new THREE.PlaneGeometry(width, height, folds * 12, 16);
  const positions = geometry.getAttribute('position');
  for (let i = 0; i < positions.count; i++) {
    const u = positions.getX(i) / width + .5;
    const t = positions.getY(i) / height + .5;
    const angle = u * folds * Math.PI * 2 + .20 * Math.sin(t * 4.5 + u * 9);
    positions.setZ(i, Math.sin(angle) * (amplitude * (.67 + .33 * t)));
    positions.setY(i, positions.getY(i) + (1 - t) ** 7 * .008 * Math.cos(angle));
  }
  geometry.computeVertexNormals();
  const panel = new THREE.Mesh(geometry, material);
  panel.receiveShadow = true;
  return panel;
}

export function createLivingFinish(group, scannedMaps) {
  const curtains = new THREE.Group();
  const center = (livingRoom.west + livingRoom.east) / 2 + .24;
  const roof = livingRoom.height;
  curtains.position.set(center, (roof - .050) / 2 + .012, livingRoom.south - .08);
  const voile = scannedMaps('rough_linen', 5, 5, .075);
  const drape = scannedMaps('rough_linen', 1.2, 5, .24);
  const sheer = new THREE.MeshStandardMaterial({
    color: 0xf1eee6, ...voile, roughness: 1, side: THREE.DoubleSide, emissive: 0xfff3df, emissiveMap: voile.map,
  });
  const linen = new THREE.MeshStandardMaterial({
    color: 0xb6a58f, ...drape, roughness: 1, side: THREE.DoubleSide,
  });
  const height = roof - .065;
  const inner = curtainPanel(2.90, height, 29, .021, sheer);
  inner.position.z = .033;
  curtains.add(inner);
  for (const side of [-1, 1]) {
    const outer = curtainPanel(.64, height, 7, .036, linen);
    outer.position.set(side * 1.46, 0, -.038);
    curtains.add(outer);
  }
  group.add(curtains);

  const day = new THREE.SpotLight(0xfff5e5, 0, 6.2, .82, 1, 2);
  day.position.set(center, 2.34, livingRoom.south - .12);
  day.target.position.set(center - .12, .16, -.70);
  const cove = new THREE.PointLight(0xffdab1, 0, 4.6, 2);
  cove.position.set(livingRoom.west + .42, 2.34, -.84);
  group.add(day, day.target, cove);
  return function update(night, wallHeight) {
    curtains.visible = wallHeight > .73;
    sheer.emissiveIntensity = night ? .018 : .36;
    day.intensity = night ? 0 : 14;
    cove.intensity = night ? 4.2 : 0;
  };
}
