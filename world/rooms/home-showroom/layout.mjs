export const room = { west: -2.18, east: 2.18, north: -1.93, south: 1.93, height: 2.62 };
export const playerRadius = 0.23;
export const spawn = { x: -0.05, z: 1.50, yaw: -0.08, pitch: -0.14 };
export const bedPose = { x: -0.24, z: -0.67 };
export const movedBedPose = { x: -0.04, z: -0.54 };
export const lampPose = { x: 1.45, z: -1.10 };

export function footprint(bounds, position) {
  return {
    west: bounds.min.x + position.x, east: bounds.max.x + position.x,
    north: bounds.min.z + position.z, south: bounds.max.z + position.z,
  };
}

export function intersects(box, other) {
  return box.west < other.east && box.east > other.west && box.north < other.south && box.south > other.north;
}

export function walkable(x, z, obstacles, perimeter = room) {
  const radius = playerRadius;
  if (x < perimeter.west + radius || x > perimeter.east - radius || z < perimeter.north + radius || z > perimeter.south - radius) return false;
  return obstacles.every((box) => {
    const dx = Math.max(box.west - x, 0, x - box.east);
    const dz = Math.max(box.north - z, 0, z - box.south);
    return dx * dx + dz * dz >= radius * radius;
  });
}

export function clearances(bed) {
  return { west: bed.west - room.west, foot: room.south - bed.south };
}
