import { intersects } from '../home-showroom/layout.mjs';
import { canReachAcrossRooms, containsFloorBox, hasLivingRoom, livingRoom } from './home-spaces.mjs';

const travel = 1.30;
const dockOffset = -.79;
const offset = ({ x, z, turn }, distance) => ({
  x: x + [distance, 0, -distance, 0][turn],
  z: z + [0, -distance, 0, distance][turn],
  turn,
});
const footprint = (pose, halfWidth, halfDepth) => {
  const [w, d] = pose.turn % 2 ? [halfDepth, halfWidth] : [halfWidth, halfDepth];
  return { west: pose.x - w, east: pose.x + w, north: pose.z - d, south: pose.z + d };
};

export const dockPose = (display) => offset(display, dockOffset);
export const cartPose = (display, progress = Number(display.park === 'viewing')) => offset(display, travel * progress);
export const cartFootprint = (pose) => footprint(pose, .42, .25);
export const dockFootprint = (display) => footprint(dockPose(display), .251, .301);
export function cartRoute(display) {
  const start = cartFootprint(cartPose(display, 0));
  const end = cartFootprint(cartPose(display, 1));
  return { west: Math.min(start.west, end.west), east: Math.max(start.east, end.east),
    north: Math.min(start.north, end.north), south: Math.max(start.south, end.south) };
}

export function displayReachable(from, display, rooms, bedroomOpen, entryOpen) {
  const to = cartPose(display);
  return containsFloorBox(livingRoom, { west: from.x, east: from.x, north: from.z, south: from.z })
    && Math.hypot(from.x - to.x, from.z - to.z) <= 1.44
    && canReachAcrossRooms(from, to, rooms, bedroomOpen, entryOpen);
}

export function displayRouteProblem(display, rooms, obstacles) {
  if (!hasLivingRoom(rooms)) return { reason: '先扩建起居餐区。' };
  const start = footprint(cartPose(display, 0), .59, .25);
  const end = footprint(cartPose(display, 1), .59, .25);
  const dock = dockFootprint(display);
  if (![start, end, dock].every((box) => containsFloorBox(livingRoom, box))) {
    return { reason: '移动屏和充电座需要放在起居餐区内。' };
  }
  // The screen overhang also needs clearance along the cart's entire route.
  const clear = { west: Math.min(start.west, end.west), east: Math.max(start.east, end.east),
    north: Math.min(start.north, end.north), south: Math.max(start.south, end.south) };
  const conflicts = [];
  for (const { kind, box, reason } of obstacles) {
    const obstruction = intersects(clear, box) ? clear : intersects(dock, box) ? dock : null;
    if (!obstruction) continue;
    conflicts.push({ kind, reason, box: { west: Math.max(obstruction.west, box.west), east: Math.min(obstruction.east, box.east),
      north: Math.max(obstruction.north, box.north), south: Math.min(obstruction.south, box.south) } });
  }
  if (conflicts.length) {
    return { reason: conflicts[0].reason, conflicts: conflicts.map(({ kind, box }) => ({ kind, box })) };
  }
  return null;
}
