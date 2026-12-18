import * as THREE from 'three';
import { floorBox, nearBedSide } from './home-state.mjs';
import { bedroomRoom } from './home-spaces.mjs';

export function createBedRest(player, models, bounds) {
  const meshes = Object.fromEntries(Object.entries(models).map(([id, model]) => {
    const parts = [];
    model.traverse((part) => { if (part.isMesh) parts.push(part); });
    return [id, parts];
  }));
  const ray = new THREE.Raycaster();
  const down = new THREE.Vector3(0, -1, 0);
  let session;
  let lastPoint;

  function site(bed) {
    if (!bed || bed.x < bedroomRoom.west || player.x < bedroomRoom.west) return null;
    if (lastPoint?.bed === bed && lastPoint.x === player.x && lastPoint.z === player.z) return lastPoint.contact;
    const contact = measure(bed);
    lastPoint = { bed, x: player.x, z: player.z, contact };
    return contact;
  }
  function measure(bed) {
    const box = floorBox(bounds[bed.id], bed);
    if (!nearBedSide(player.x, player.z, bed, box)) return null;
    const model = models[bed.id];
    model.updateWorldMatrix(true, true);
    const local = model.worldToLocal(new THREE.Vector3(player.x, model.position.y, player.z));
    const { min, max } = bounds[bed.id];
    const fromLeft = local.x < (min.x + max.x) / 2;
    const z = THREE.MathUtils.clamp(local.z, min.z + .43, max.z - .38);
    const x = fromLeft ? min.x + .21 : max.x - .21;
    const probe = (a, b) => {
      const pos = model.localToWorld(new THREE.Vector3(a, 2, b));
      ray.set(pos, down);
      const contact = ray.intersectObjects(meshes[bed.id], false).find(({ point }) => point.y > .26 && point.y < 1.02);
      return contact?.point ?? null;
    };
    const seat = probe(x, z);
    const head = probe((min.x + max.x) / 2, min.z + .56);
    if (!seat || !head) return null;
    return { seat, head, yaw: bed.turn * Math.PI / 2 + (fromLeft ? Math.PI / 2 : -Math.PI / 2),
      lyingYaw: bed.turn * Math.PI / 2, side: fromLeft ? 'left' : 'right' };
  }

  return {
    site,
    start(contact) {
      session = { original: { ...player }, contact, mode: 'sit' };
      Object.assign(player, { x: contact.seat.x, z: contact.seat.z, yaw: contact.yaw, pitch: -.20 });
    },
    lie() {
      const { contact } = session;
      session.mode = 'lie';
      Object.assign(player, { x: contact.head.x, z: contact.head.z, yaw: contact.lyingYaw, pitch: .84 });
    },
    stand() {
      if (!session) return;
      Object.assign(player, session.original);
      session = undefined;
    },
    get mode() { return session?.mode ?? ''; },
    get exitPosition() { return session?.original; },
    get eye() {
      if (!session) return undefined;
      return session.mode === 'sit' ? session.contact.seat.y + .58 : session.contact.head.y + .19;
    },
    get side() { return session?.contact.side ?? ''; },
  };
}
