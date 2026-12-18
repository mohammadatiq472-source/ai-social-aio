import { playerRadius, room, walkable } from '../home-showroom/layout.mjs';

export const foyer = { id: 'foyer', parent: 'bedroom', label: '玄关与楼道', price: 0, height: room.height,
  west: -1.15, east: 1.15, north: room.south + .10, south: room.south + 2.50 };
export const gallery = { west: -4.60, east: 5.00, north: foyer.south + .10, south: 6.75, height: room.height };
export const lift = { west: -4.50, east: -2.50, north: gallery.south + .10, south: 8.54, height: room.height };
export const homeMouth = { west: -.465, east: .465, north: room.south, south: foyer.north };
export const galleryMouth = { west: -.68, east: .68, north: foyer.south, south: gallery.north };
export const liftMouth = { west: -4.12, east: -2.88, north: gallery.south, south: lift.north };
export const entryLeaf = { x: -.423, z: (homeMouth.north + homeMouth.south) / 2, width: .846, angle: -Math.PI / 2 };
export const entrySweep = { west: -.46, east: .46, north: entryLeaf.z - .03, south: entryLeaf.z + entryLeaf.width + .05 };
const openedLeaf = { west: entryLeaf.x - .028, east: entryLeaf.x + .028, north: entryLeaf.z, south: entryLeaf.z + entryLeaf.width };
export const entryCabinet = { west: .73, east: 1.115, north: 2.96, south: 4.10 };
export const entryTray = { x: .921, y: .912, z: 3.14 };
export const entrySwitch = { x: 1.08, z: 2.64 };
export const publicBench = { west: 2.84, east: 4.55, north: 6.07, south: 6.66 };
export const publicSeat = { x: 3.76, z: 6.23, yaw: 0, pitch: -.13 };
export const publicSeatApproach = { x: 3.76, z: 5.70 };
export const liftButton = { x: -2.70, z: 6.68 };

export function splitWall(box, mouth) {
  return [{ ...mouth, west: box.west, east: mouth.west }, { ...mouth, west: mouth.east, east: box.east }];
}
const homePartition = splitWall(room, homeMouth);
const foyerPartition = splitWall(gallery, galleryMouth);
const liftPartition = splitWall(gallery, liftMouth);
export function entryStructure(doorOpen, liftOpen) {
  return [...homePartition, ...foyerPartition, ...liftPartition, entryCabinet, publicBench,
    doorOpen ? openedLeaf : homeMouth, ...(liftOpen ? [] : [liftMouth])];
}
const foyerPassage = { ...foyer, north: room.south - playerRadius * 2, south: gallery.north + playerRadius * 2 };
const cabinPassage = { ...lift, north: gallery.south - playerRadius * 2 };
export function entryWalkable(x, z, obstacles) {
  if (z < gallery.north + playerRadius) return walkable(x, z, obstacles, foyerPassage);
  if (z > gallery.south - playerRadius) return walkable(x, z, obstacles, cabinPassage);
  return walkable(x, z, obstacles, gallery);
}

export function entryZone(x, z) {
  if (z < foyer.north) return '';
  if (z < gallery.north) return 'foyer';
  if (z >= lift.north) return 'lift';
  return x < -1.75 ? 'elevator-hall' : x > 2.60 ? 'lounge' : 'gallery';
}
