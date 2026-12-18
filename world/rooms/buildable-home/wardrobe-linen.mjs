import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { linenShelves, shelfThickness } from './wardrobe-state.mjs';

function towelMaterial() {
  const edge = 16;
  const weave = new Uint8Array(edge * edge * 4);
  for (let y = 0; y < edge; y++) {
    for (let x = 0; x < edge; x++) {
      const value = 213 + (x % 4 < 2 ? 11 : 0) + (y % 4 < 2 ? 8 : 0) + (x * 17 + y * 7) % 9;
      const i = (y * edge + x) * 4;
      weave.set([value, value, value, 255], i);
    }
  }
  const image = new THREE.DataTexture(weave, edge, edge);
  image.colorSpace = THREE.SRGBColorSpace;
  image.wrapS = image.wrapT = THREE.RepeatWrapping;
  image.magFilter = THREE.LinearFilter;
  image.minFilter = THREE.LinearMipmapLinearFilter;
  image.generateMipmaps = true;
  image.repeat.set(34, 32);
  image.needsUpdate = true;
  return new THREE.MeshStandardMaterial({ color: 0xeee0c7, map: image, bumpMap: image, bumpScale: .0007, roughness: .95 });
}

export function createWardrobeLinen(closet, handCamera, x, z) {
  const model = new THREE.Group();
  model.name = 'bedroom-towel';
  const fabric = towelMaterial();
  const hem = fabric.clone();
  hem.color.setHex(0xd8c4a7);
  function fold(size, at, material, radius) {
    const mesh = new THREE.Mesh(new RoundedBoxGeometry(...size, 3, radius), material);
    mesh.position.set(...at);
    mesh.castShadow = mesh.receiveShadow = true;
    model.add(mesh);
  }
  fold([.278, .030, .354], [0, .015, 0], fabric, .013);
  fold([.271, .030, .347], [-.004, .038, .004], fabric, .013);
  fold([.258, .024, .332], [.003, .059, .006], fabric, .010);
  fold([.008, .004, .315], [-.114, .069, .006], hem, .0015);
  fold([.007, .004, .309], [-.101, .071, .006], hem, .0015);
  const bottom = new THREE.Box3().setFromObject(model, true).min.y;
  let location;
  return {
    update(built, at, building) {
      if (!built) {
        model.removeFromParent();
        location = '';
        return;
      }
      if (location !== at) {
        location = at;
        if (at === 'hand') {
          handCamera.add(model);
          model.position.set(.14, -.33, -.52);
          model.rotation.set(.17, -.32, -.12);
        } else {
          closet.add(model);
          model.position.set(x, linenShelves[at].centerY + shelfThickness / 2 - bottom, z);
          model.rotation.set(0, 0, 0);
        }
      }
      model.visible = location !== 'hand' || !building;
    },
    get at() { return location; },
    get heldVisible() { return location === 'hand' && model.visible; },
    get bottom() { return location && location !== 'hand' ? model.position.y + bottom : null; },
  };
}
