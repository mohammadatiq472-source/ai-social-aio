import { playerRadius, room, walkable } from '../home-showroom/layout.mjs';
import { entryStructure, entryWalkable, foyer, homeMouth } from './entry-layout.mjs';

const doorwayWidth = 1.20;
const doorwayCenter = 0.93;
const opening = { north: doorwayCenter - doorwayWidth / 2, south: doorwayCenter + doorwayWidth / 2 };

export const livingRoom = {
  id: 'living', label: '起居餐区', price: 280, height: room.height,
  west: room.east + .10, east: room.east + .10 + 4.80, north: room.north, south: room.south,
};
export const kitchenRoom = {
  id: 'kitchen', parent: 'living', label: '开放厨房', price: 160, height: room.height,
  west: livingRoom.west, east: livingRoom.east, north: room.north - 1.85, south: room.north - .10,
};
export const bedroomRoom = {
  id: 'bedroom', parent: 'kitchen', label: '独立卧室', price: 180, height: room.height,
  west: livingRoom.east + .10, east: livingRoom.east + .10 + 3.82, north: livingRoom.north, south: livingRoom.south,
};
export const roomCatalogue = { living: livingRoom, kitchen: kitchenRoom, bedroom: bedroomRoom, foyer };
export const junction = { west: room.east, east: livingRoom.west, ...opening };
export const junctionApproach = { west: junction.west - .67, east: junction.east + .67, ...opening };
export const partition = [
  { west: junction.west, east: junction.east, north: room.north, south: opening.north },
  { west: junction.west, east: junction.east, north: opening.south, south: room.south },
];
const expandedPerimeter = { ...room, east: livingRoom.east };
const kitchenPerimeter = { ...expandedPerimeter, north: kitchenRoom.north };
const bedroomPerimeter = { ...expandedPerimeter, east: bedroomRoom.east };
export const bedroomOpening = { west: livingRoom.east, east: bedroomRoom.west, ...opening };
export const bedroomDoor = {
  x: (bedroomOpening.west + bedroomOpening.east) / 2, z: bedroomOpening.south - .035,
  width: bedroomOpening.south - bedroomOpening.north - .07, height: 2.08, thickness: .045, angle: -Math.PI / 2,
};
export const bedroomDoorSweep = { west: bedroomOpening.west, east: bedroomDoor.x + bedroomDoor.width + .045,
  north: bedroomOpening.north - .015, south: bedroomOpening.south };
export const bedroomApproach = { ...bedroomDoorSweep, west: bedroomOpening.west - .55, east: bedroomDoorSweep.east + .18 };
export const bedroomPartition = [
  { ...bedroomOpening, north: bedroomRoom.north, south: bedroomOpening.north },
  { ...bedroomOpening, north: bedroomOpening.south, south: bedroomRoom.south },
];
const bedroomOpenLeaf = { west: bedroomDoor.x - .025, east: bedroomDoor.x + bedroomDoor.width,
  north: bedroomDoor.z - .025, south: bedroomDoor.z + .025 };
export const wardrobeBox = { west: bedroomRoom.east - .56, east: bedroomRoom.east - .035, north: .56, south: 1.72 };
export const bedroomStations = {
  light: { x: bedroomRoom.west + .08, z: -.94 },
  wardrobe: { x: wardrobeBox.west, z: (wardrobeBox.north + wardrobeBox.south) / 2 },
};
export function nearBedroomDoor(player) {
  return Math.hypot(player.x - bedroomDoor.x, player.z - (bedroomOpening.north + bedroomOpening.south) / 2) <= 1.60;
}

export function nearBedroomStation(player, station) {
  const { x, z } = bedroomStations[station];
  return player.x >= bedroomRoom.west && Math.hypot(player.x - x, player.z - z) <= 1.05;
}
export const kitchenOpening = { west: 4.30, east: 6.30, north: kitchenRoom.south, south: livingRoom.north };
export const kitchenApproach = { ...kitchenOpening, north: kitchenOpening.north - .60, south: kitchenOpening.south + .65 };
export const kitchenPartition = [
  { ...kitchenOpening, west: livingRoom.west, east: kitchenOpening.west },
  { ...kitchenOpening, west: kitchenOpening.east, east: livingRoom.east },
];
export const kitchenFixtures = { west: kitchenRoom.west + .12, east: kitchenRoom.east - .12,
  north: kitchenRoom.north + .025, south: kitchenRoom.north + .57 };
export const sinkPosition = { x: 5.22, z: kitchenFixtures.south };
export const fridge = { hingeX: 2.49, width: .70, openAngle: 1.34, z: kitchenFixtures.south };
export const fridgeSweep = { west: fridge.hingeX - .025, east: fridge.hingeX + fridge.width + .02,
  north: fridge.z, south: fridge.z + fridge.width + .02 };
export const kitchenStations = {
  fridge: { x: 3.21, z: fridge.z },
  rack: { x: 3.65, z: kitchenFixtures.south },
  board: { x: 4.17, z: kitchenFixtures.south },
  sink: sinkPosition,
  stove: { x: 6.20, z: kitchenFixtures.south },
};
export function nearKitchenStation(player, station) {
  const { x, z } = kitchenStations[station];
  return player.z < kitchenRoom.south && Math.hypot(player.x - x, player.z - z) <= .76;
}

export const faucetOutlet = {
  x: sinkPosition.x, y: 1.16, z: (kitchenFixtures.north + kitchenFixtures.south) / 2 + .015,
};

export function hasLivingRoom(rooms) {
  return rooms.includes(livingRoom.id);
}

export function hasKitchen(rooms) {
  return rooms.includes(kitchenRoom.id);
}

export function hasBedroom(rooms) {
  return rooms.includes(bedroomRoom.id);
}

export function homeStructure(rooms, fridgeOpen = false, bedroomOpen = false, entryOpen = false, liftOpen = false) {
  const boxes = hasLivingRoom(rooms) ? [...partition] : [];
  if (hasKitchen(rooms)) {
    boxes.push(...kitchenPartition, kitchenFixtures);
    if (fridgeOpen) boxes.push(fridgeSweep);
  }
  if (hasBedroom(rooms)) boxes.push(...bedroomPartition, wardrobeBox, bedroomOpen ? bedroomOpenLeaf : bedroomOpening);
  if (rooms.includes(foyer.id)) boxes.push(...entryStructure(entryOpen, liftOpen));
  return boxes;
}

export function containsFloorBox(floor, box) {
  const wallClearance = .035;
  return box.west >= floor.west + wallClearance && box.east <= floor.east - wallClearance
    && box.north >= floor.north + wallClearance && box.south <= floor.south - wallClearance;
}

export function homeWalkable(x, z, obstacles, rooms) {
  if (rooms.includes(foyer.id) && z > room.south - playerRadius) return entryWalkable(x, z, obstacles);
  if (hasKitchen(rooms) && z < livingRoom.north + playerRadius) {
    if (x < kitchenRoom.west + playerRadius || x > kitchenRoom.east - playerRadius) return false;
    return walkable(x, z, obstacles, kitchenPerimeter);
  }
  if (hasBedroom(rooms)) return walkable(x, z, obstacles, bedroomPerimeter);
  return hasLivingRoom(rooms)
    ? walkable(x, z, obstacles, expandedPerimeter)
    : walkable(x, z, obstacles);
}

export function canReachAcrossRooms(from, to, rooms = [], bedroomOpen = false, entryOpen = false) {
  const entry = (homeMouth.south + homeMouth.north) / 2;
  if (rooms.includes(foyer.id) && (from.z > entry || to.z > entry)) {
    if (from.z > entry && to.z > entry) return true;
    const t = (entry - from.z) / (to.z - from.z);
    const x = from.x + t * (to.x - from.x);
    if (!entryOpen || x <= homeMouth.west || x >= homeMouth.east) return false;
  }
  const center = (junction.west + junction.east) / 2;
  if ((from.x < center) !== (to.x < center)) {
    const t = (center - from.x) / (to.x - from.x);
    const z = from.z + t * (to.z - from.z);
    if (z <= junction.north || z >= junction.south) return false;
  }
  const north = (kitchenOpening.north + kitchenOpening.south) / 2;
  if (hasKitchen(rooms) && (from.z < north) !== (to.z < north)) {
    const t = (north - from.z) / (to.z - from.z);
    const x = from.x + t * (to.x - from.x);
    if (x <= kitchenOpening.west || x >= kitchenOpening.east) return false;
  }
  if (hasBedroom(rooms) && (from.x < bedroomDoor.x) !== (to.x < bedroomDoor.x)) {
    const t = (bedroomDoor.x - from.x) / (to.x - from.x);
    const z = from.z + t * (to.z - from.z);
    if (!bedroomOpen || z <= bedroomOpening.north || z >= bedroomOpening.south) return false;
  }
  return true;
}
