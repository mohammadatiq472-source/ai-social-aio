import * as THREE from 'three';

const surface = new THREE.PlaneGeometry(1, 1);
const outline = new THREE.BufferGeometry().setFromPoints([
  new THREE.Vector3(-.5, -.5, 0), new THREE.Vector3(.5, -.5, 0),
  new THREE.Vector3(.5, .5, 0), new THREE.Vector3(-.5, .5, 0),
]);

function indicator(color, overlay) {
  const group = new THREE.Group();
  const fill = new THREE.Mesh(surface, new THREE.MeshBasicMaterial({
    color, transparent: true, opacity: overlay ? .48 : .15,
    depthWrite: false, depthTest: !overlay, toneMapped: false,
  }));
  const border = new THREE.LineLoop(outline, new THREE.LineBasicMaterial({
    color, transparent: true, depthWrite: false, depthTest: !overlay, toneMapped: false,
  }));
  fill.renderOrder = border.renderOrder = overlay ? 4 : 1;
  group.rotation.x = -Math.PI / 2;
  group.add(fill, border);
  return { group, fill, border };
}

function show(node, box, elevation) {
  node.position.set((box.west + box.east) / 2, elevation, (box.north + box.south) / 2);
  node.scale.set(Math.max(.006, box.east - box.west), Math.max(.006, box.south - box.north), 1);
  node.visible = true;
}

export function createPlacementFeedback(scene, stage) {
  const footprints = [];
  const marked = [];
  return (boxes = [], issue = {}) => {
    const conflicts = issue.conflicts ?? [];
    for (const { group } of [...footprints, ...marked]) group.visible = false;
    for (const [i, box] of boxes.entries()) {
      const color = issue.reason ? conflicts.length ? 0xa79680 : 0xc15b4a : 0x45936d;
      const entry = footprints[i] ?? (footprints[i] = indicator(color, false));
      scene.add(entry.group);
      entry.fill.material.color.setHex(color);
      entry.border.material.color.setHex(color);
      show(entry.group, box, .008);
    }
    for (const [i, { box }] of conflicts.entries()) {
      const entry = marked[i] ?? (marked[i] = indicator(0xc33f29, true));
      scene.add(entry.group);
      show(entry.group, box, .013);
    }
    stage.dataset.placementConflicts = JSON.stringify(conflicts);
  };
}
