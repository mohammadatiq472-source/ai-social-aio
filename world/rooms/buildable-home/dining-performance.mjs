import { Euler, Matrix4, Quaternion, Vector3 } from 'three';
import { PreviewAvatar } from 'charakuru-preview';

const vertical = new Vector3(0, 1, 0);
const forward = new Vector3(0, 0, 1);
// DeepSeek's seated skirt folds forward across the thighs and in across the back of the seat.
// The six rows follow the exported skirt chains, using coordinates relative to the pelvis.
const seatedDrape = [
  [[.008, -.026, .179], [.008, -.030, .337], [.014, -.043, .479], [.018, -.166, .533]],
  [[.175, -.067, .075], [.199, -.039, .249], [.230, -.061, .438], [.235, -.180, .499]],
  [[.139, -.080, -.102], [.226, -.071, -.052], [.267, -.110, -.030], [.280, -.216, .037]],
  [[.006, -.072, -.133], [.009, -.092, -.128], [.013, -.093, -.114], [.014, -.096, -.085]],
  [[-.151, -.081, -.100], [-.217, -.074, -.056], [-.261, -.109, -.027], [-.283, -.215, .045]],
  [[-.185, -.073, .076], [-.215, -.037, .253], [-.241, -.060, .442], [-.244, -.180, .500]],
];
const smooth = (t) => t * t * (3 - 2 * t);
const point = (node) => node.getWorldPosition(new Vector3());
const rotation = (node) => node.getWorldQuaternion(new Quaternion());

function setWorldRotation(node, world) {
  node.quaternion.copy(rotation(node.parent).invert().multiply(world));
  node.updateWorldMatrix(false, true);
}

function aim(node, child, target) {
  const origin = point(node);
  const current = point(child).sub(origin).normalize();
  const desired = target.clone().sub(origin).normalize();
  setWorldRotation(node, new Quaternion().setFromUnitVectors(current, desired).multiply(rotation(node)));
}

function adjustThumb(chain, target, weight) {
  const [base, middle, end] = chain;
  const origin = point(base);
  const current = handTip(end, middle, .012).sub(origin).normalize();
  const desired = target.clone().sub(origin).normalize();
  const adjustment = new Quaternion().setFromUnitVectors(current, desired);
  const trimmed = new Quaternion().rotateTowards(adjustment, .14 * weight);
  setWorldRotation(base, trimmed.multiply(rotation(base)));
}

function reach([upper, lower, end], target, pole) {
  const origin = point(upper);
  const joint = point(lower);
  const a = origin.distanceTo(joint);
  const b = joint.distanceTo(point(end));
  const axis = target.clone().sub(origin);
  const distance = Math.min(Math.max(axis.length(), Math.abs(a - b) + .001), a + b - .001);
  axis.normalize();
  const bend = pole.clone().addScaledVector(axis, -pole.dot(axis)).normalize();
  const along = (a * a + distance * distance - b * b) / (2 * distance);
  aim(upper, lower, origin.clone().addScaledVector(axis, along).addScaledVector(bend, Math.sqrt(Math.max(0, a * a - along * along))));
  aim(lower, end, origin.addScaledVector(axis, distance));
}

function handBasis(direction, across) {
  const x = direction.clone().normalize();
  const z = x.clone().cross(across).normalize();
  const y = z.clone().cross(x);
  return new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(x, y, z));
}

function handTip(distal, middle, extension = .010) {
  const tip = point(distal);
  return tip.addScaledVector(tip.clone().sub(point(middle)).normalize(), extension);
}

function handSkin(avatar, side) {
  const humanoid = avatar.vrm.humanoid;
  const names = ['Hand', 'ThumbProximal', 'ThumbDistal', 'IndexProximal', 'IndexIntermediate', 'IndexDistal',
    'MiddleProximal', 'MiddleIntermediate', 'MiddleDistal', 'RingProximal', 'RingIntermediate', 'RingDistal',
    'LittleProximal', 'LittleIntermediate', 'LittleDistal'];
  const bones = new Map(names.map((name) => [humanoid.getRawBoneNode(side + name), name]));
  const samples = [];
  avatar.model.traverse((mesh) => {
    if (!mesh.isSkinnedMesh) return;
    const { skinIndex, skinWeight } = mesh.geometry.attributes;
    const namesByIndex = mesh.skeleton.bones.map((bone) => bones.get(bone));
    for (let i = 0; i < skinIndex.count; i += 1) {
      let weight = 0;
      let primary = '';
      for (let j = 0; j < 4; j += 1) {
        const label = namesByIndex[skinIndex.getComponent(i, j)];
        const value = skinWeight.getComponent(i, j);
        if (label && value > weight) { weight = value; primary = label; }
      }
      if (weight > .45) samples.push({ mesh, index: i, primary });
    }
  });
  return samples;
}

export async function createDiningPerformer(scene, files) {
  const avatar = new PreviewAvatar({ scene });
  avatar.setActive(true);
  await avatar.loadVRM(files.model);
  await avatar.loadVRMA(files.idle);
  const idle = avatar.action.getClip();
  await avatar.loadVRMA(files.walk);
  const walk = avatar.action;
  const idleAction = avatar.mixer.clipAction(idle);
  const model = avatar.model;
  const root = model.quaternion.clone();
  const humanoid = avatar.vrm.humanoid;
  const get = (name) => humanoid.getNormalizedBoneNode(name);
  const hips = get('hips');
  const spine = get('spine');
  const chest = get('chest');
  const legs = ['left', 'right'].map((side) => ['UpperLeg', 'LowerLeg', 'Foot'].map((name) => get(side + name)));
  const arms = ['left', 'right'].map((side) => ['UpperArm', 'LowerArm', 'Hand'].map((name) => get(side + name)));
  const indexFinger = ['rightIndexIntermediate', 'rightIndexDistal'].map(get);
  const thumb = ['rightThumbMetacarpal', 'rightThumbProximal', 'rightThumbDistal'].map(get);
  const normalized = Object.values(humanoid.normalizedHumanBones).map(({ node }) => node);
  const hipRest = hips.position.clone();
  const feetRest = legs.map(([, , foot]) => model.worldToLocal(point(foot)));
  const rest = normalized.map((node) => ({ node, quaternion: node.quaternion.clone() }));
  const thumbRest = thumb[0].quaternion.clone();
  const skin = handSkin(avatar, 'right');
  const skinPoint = new Vector3();
  const rawHips = humanoid.getRawBoneNode('hips');
  const skirt = seatedDrape.map((_, i) => {
    const index = i + 1;
    const base = model.getObjectByName(`Skirt_${index}_1`);
    const chain = [base, model.getObjectByName(`Skirt_${index}_2`), model.getObjectByName(`Skirt_${index}_3`),
      model.getObjectByName(`Skirt_${index}_3_CharakitEnd`)];
    return { chain, rest: chain.map((node) => ({ position: node.position.clone(), quaternion: node.quaternion.clone() })) };
  });
  let active;

  model.traverse((node) => { if (node.isMesh) { node.frustumCulled = false; node.castShadow = node.receiveShadow = true; } });

  function play(action, dt) {
    if (active !== action) {
      avatar.mixer.stopAllAction();
      for (const { node, quaternion } of rest) node.quaternion.copy(quaternion);
      hips.position.copy(hipRest);
      active = action;
      avatar.action = action;
      avatar.play();
    }
    avatar.tick(dt);
  }

  function pose({ x, z, yaw, walkSpeed, sitting, seat, contact, lean }, dt) {
    for (const { chain, rest: original } of skirt) chain.forEach((node, i) => node.position.copy(original[i].position));
    model.position.set(x, 0, z);
    model.quaternion.setFromAxisAngle(vertical, yaw).multiply(root);
    model.updateMatrixWorld(true);
    walk.timeScale = walkSpeed ? .88 : 1;
    thumb[0].quaternion.copy(thumbRest);
    play(walkSpeed ? walk : idleAction, dt);
    avatar.mixer.update(0);
    hips.position.x = hipRest.x;
    hips.position.z = hipRest.z;
    if (walkSpeed) {
      for (const { node, quaternion } of rest) {
        if (/thumb|index|middle|ring|little/i.test(node.name)) node.quaternion.copy(quaternion);
      }
    }
    if (!sitting && !seat) {
      avatar.vrm.update(0);
      return;
    }
    const front = forward.clone().applyAxisAngle(vertical, yaw);
    const across = new Vector3(1, 0, 0).applyAxisAngle(vertical, yaw);
    const bend = sitting * (.13 + lean * (contact?.kind === 'cup' ? .78 : .63));
    hips.position.z += sitting * lean * (contact?.kind === 'cup' ? .054 : .012);
    hips.position.y = hipRest.y + (seat.hipY - hipRest.y) * sitting;
    hips.quaternion.identity();
    spine.quaternion.setFromEuler(new Euler(bend * .55, 0, 0));
    chest.quaternion.setFromEuler(new Euler(bend * .45, 0, 0));
    model.updateMatrixWorld(true);
    legs.forEach((leg, i) => {
      const foot = feetRest[i];
      const target = new Vector3(seat.x, foot.y, seat.z).addScaledVector(across, foot.x).addScaledVector(front, seat.footForward);
      reach(leg, target, front);
      setWorldRotation(leg[2], rotation(model));
    });
    if (sitting > .001) {
      arms.forEach((arm, i) => {
        const side = i === 0 ? 1 : -1;
        const wrist = arm[2];
        const defaultWrist = new Vector3(x, .77, z).addScaledVector(across, side * .185).addScaledVector(front, .27);
        const pole = across.clone().multiplyScalar(side * .75).addScaledVector(vertical, -.9);
        if (i !== 1 || !contact) {
          reach(arm, point(wrist).lerp(defaultWrist, sitting), pole);
          return;
        }
        const currentTip = handTip(indexFinger[1], indexFinger[0]);
        const currentThumb = handTip(thumb[2], thumb[1], .012);
        const pinch = handBasis(currentThumb.sub(currentTip), currentTip.clone().sub(point(wrist)));
        const goal = handBasis(contact.thumb.clone().sub(contact.point), contact.direction);
        const change = goal.multiply(pinch.invert());
        const handRotation = change.clone().multiply(rotation(wrist));
        const tipOffset = currentTip.sub(point(wrist)).applyQuaternion(change);
        const handTarget = contact.point.clone().sub(tipOffset);
        reach(arm, defaultWrist.lerp(handTarget, contact.weight), pole);
        const pose = rotation(wrist).slerp(handRotation, contact.weight);
        setWorldRotation(wrist, pose);
        adjustThumb(thumb, contact.thumb, contact.weight);
      });
    }
    avatar.vrm.update(0);
    if (sitting > .001) {
      const pelvis = model.worldToLocal(point(rawHips));
      for (const [i, { chain, rest: original }] of skirt.entries()) {
        const initial = chain.map((node) => ({ position: point(node), rotation: rotation(node) }));
        const target = seatedDrape[i].map((offset) => model.localToWorld(new Vector3(...offset).add(pelvis)));
        for (const [j, node] of chain.entries()) {
          node.position.copy(node.parent.worldToLocal(initial[j].position.lerp(target[j], sitting)));
          node.quaternion.copy(original[j].quaternion);
          node.updateWorldMatrix(true, true);
          if (j < chain.length - 1) aim(node, chain[j + 1], target[j + 1]);
          setWorldRotation(node, initial[j].rotation.slerp(rotation(node), sitting));
        }
      }
    }
    model.updateMatrixWorld(true);
  }

  return {
    model,
    vrm: avatar.vrm,
    pose,
    measurements(dish, surfaceDistance, gripDistance = surfaceDistance) {
      avatar.model.updateMatrixWorld(true);
      const [middle, distal] = indexFinger;
      const distances = { index: Infinity, thumb: Infinity, nearest: Infinity, penetration: 0 };
      for (const { mesh, index, primary } of skin) {
        mesh.getVertexPosition(index, skinPoint);
        mesh.localToWorld(skinPoint);
        dish.worldToLocal(skinPoint);
        const gap = surfaceDistance(skinPoint);
        distances.nearest = Math.min(distances.nearest, Math.abs(gap));
        if (primary === 'IndexDistal') distances.index = Math.min(distances.index, Math.abs(gripDistance(skinPoint)));
        if (primary === 'ThumbDistal') distances.thumb = Math.min(distances.thumb, Math.abs(gripDistance(skinPoint)));
        distances.penetration = Math.min(distances.penetration, gap);
      }
      return { tip: handTip(distal, middle).toArray(), hips: point(rawHips).toArray(),
        feet: legs.map((leg) => point(leg[2]).toArray()), skinSamples: skin.length, ...distances };
    },
  };
}

export { smooth };
