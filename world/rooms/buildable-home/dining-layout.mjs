export const tableScale = [0.55, 0.92, 0.59];
export const tableTop = 0.814 * tableScale[1];
export const chairTravel = .24;
const tableEnds = { 'table-warm': 1.00, 'table-urban': 1.04 };
export const chairVariant = (dining) => dining.chairId ?? 'chairs';
export const chairBounds = (bounds, dining) => bounds[chairVariant(dining) === 'chairs' ? 'chair' : chairVariant(dining)];
export const tablewareSlots = [
  { plate: [-0.26, tableTop, 0.17], cup: [-0.06, tableTop, 0.26] },
  { plate: [0.36, tableTop, -0.13], cup: [0.14, tableTop, -0.24] },
];

function offset(table, x, z) {
  const angle = table.turn * Math.PI / 2;
  return { x: table.x + x * Math.cos(angle) + z * Math.sin(angle), z: table.z - x * Math.sin(angle) + z * Math.cos(angle) };
}

export function diningSeats(table, pulled = []) {
  return [-1, 1].map((side, index) => {
    const shift = pulled[index] ? chairTravel : 0;
    const width = side * ((tableEnds[table.id] ?? .93) + shift);
    const approach = offset(table, width + side * .54, 0);
    return {
      ...offset(table, width, 0),
      approach,
      approaches: [approach, offset(table, width, -.63), offset(table, width, .63)],
      turn: (table.turn + (side === -1 ? 3 : 1)) % 4,
      index,
      pulled: Boolean(pulled[index]),
    };
  });
}
