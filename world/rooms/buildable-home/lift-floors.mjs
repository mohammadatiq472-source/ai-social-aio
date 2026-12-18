import { playerRadius, walkable } from '../home-showroom/layout.mjs';
import { lift, liftMouth, splitWall } from './entry-layout.mjs';

export const floors = { home: { y: 0, label: '住宅层' }, ground: { y: -3.35, label: '首层' } };
export const groundLobby = { west: -5.18, east: 1.60, north: 2.46, south: liftMouth.north };
export const groundPlanters = [-2.95, .83].map((x) => ({ x, z: 2.94 }));
const planterBoxes = groundPlanters.map(({ x, z }) => ({ west: x - .24, east: x + .24, north: z - .24, south: z + .24 }));
const groundWall = splitWall(groundLobby, liftMouth);
const groundObstacles = [...groundWall, ...planterBoxes];
const groundClosed = [...groundObstacles, liftMouth];
const groundCabinPassage = { ...lift, north: liftMouth.north - playerRadius * 2 };
export const carFloor = (entry) => entry.liftFloor ?? 'home';
export const doorAtFloor = (entry, floor) => carFloor(entry) === floor && entry.lift;
export const fullyInCabin = (player) => player.x > lift.west + playerRadius && player.x < lift.east - playerRadius
  && player.z >= lift.north + playerRadius && player.z < lift.south - playerRadius;

export function groundWalkable(x, z, doorsReady) {
  const obstacles = doorsReady ? groundObstacles : groundClosed;
  return walkable(x, z, obstacles, z > groundLobby.south - playerRadius ? groundCabinPassage : groundLobby);
}

export function createLiftJourney() {
  let floor = 'home';
  let trip;
  const finish = (entry, commit) => {
    const { to, aboard } = trip;
    trip = undefined;
    if (!commit({ ...entry, liftFloor: to, lift: true }) && aboard) floor = to;
  };
  return {
    start(entry, to, aboard, commit) {
      const from = carFloor(entry);
      if (trip || from === to || !Object.hasOwn(floors, to)) return false;
      if (commit({ ...entry, lift: false })) return false;
      trip = { from, to, aboard, elapsed: 0 };
      return true;
    },
    advance(entry, dt, shut, reduced, commit) {
      if (!trip || !shut) return;
      trip.elapsed = Math.min(1, trip.elapsed + dt / (reduced ? .42 : 1.58));
      if (trip.elapsed === 1) finish(entry, commit);
    },
    carHeight(entry) {
      if (!trip) return floors[carFloor(entry)].y;
      const { from, to, elapsed } = trip;
      const eased = elapsed * elapsed * (3 - 2 * elapsed);
      return floors[from].y + (floors[to].y - floors[from].y) * eased;
    },
    get floor() { return floor; },
    get busy() { return Boolean(trip); },
    get aboard() { return Boolean(trip?.aboard); },
  };
}
