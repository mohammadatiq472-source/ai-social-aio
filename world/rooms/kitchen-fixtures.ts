/**
 * 后厨的规整建筑件：天花板、门、窗、排水沟、灯管、插座。
 *
 * 为什么这些**不用 AI 建模**：
 *
 * 1. AI 图生 3D 擅长有机形状（人脸、粽子叶、布料褶皱），不擅长规整构件。
 *    一面墙用 AI 生成，出来的是"看起来像墙的东西"——边缘不直、厚度不均；
 *    用 box 写出来，边缘是数学意义上的直。
 * 2. 必须能碰撞。项目铁律是渲染与物理读同一份数据（`roomSolids()` 同时产出
 *    网格与碰撞体）。AI 的三角汤做不了精确碰撞，角色会穿墙。
 * 3. 尺寸必须精确。后厨宽 7m、层高 3.2m、台面 0.85m 是设计参数，不是"看起来差不多"。
 * 4. 三角面预算。一面墙参数化 12 个三角面，AI 生成要几万面且没细节。
 *
 * 判断标准：能不能用三句话精确描述尺寸和形状？能 → 参数化；不能 → AI 生成。
 *
 * 所以这个文件里的东西全部是 `RoomStatic` 的 box，与 `jiahao-kitchen.ts` 的
 * 墙体走同一条派生路径，不引入第二套几何来源。
 */
import type { RoomStatic, RoomLight, Vec3 } from '../src/core/room';

/** 一根荧光灯管的尺寸与位置。 */
interface TubeSpec {
  /** 灯管中心点。 */
  pos: Vec3;
  /** 沿 z 方向的长度（米）。 */
  length: number;
}

/**
 * 天花板。
 *
 * 为什么必须有：没有天花板，抬头是一片虚空，"室内"这件事就立不起来。
 * 中心抬到 `height + thickness/2`，底面正好贴墙顶。
 *
 * 用 `trim` 材质（深灰）而不是白色：商用厨房天花板常年熏油，本来就偏暗；
 * 而且深色天花板让下方的暖色灶火更突出。
 */
export function ceiling(width: number, length: number, height: number, thickness = 0.15): RoomStatic[] {
  return [
    {
      type: 'box',
      pos: [0, height + thickness / 2, 0],
      size: [width, thickness, length],
      mat: 'ceiling',
    },
    // 天花板下的横梁：两根，把大平面切开，避免"一整块灰板"的塑料感。
    // 也是廉价的空间尺度参照——看到梁就知道这房间多宽。
    {
      type: 'box',
      pos: [0, height - 0.12, -length / 6],
      size: [width, 0.24, 0.18],
      mat: 'ceiling',
    },
    {
      type: 'box',
      pos: [0, height - 0.12, length / 6],
      size: [width, 0.24, 0.18],
      mat: 'ceiling',
    },
  ];
}

/**
 * 荧光灯管（实体几何，不是光源）。
 *
 * 光本身由 `lights` 里的 `hemi`/`dir` 提供；这里只画**看得见的灯管**，
 * 因为厨房抬头就该看到一排灯管——这是"这是工作场所"最直接的视觉信号。
 *
 * 灯管用 `lamp` 材质（自发光），所以在暗处也亮。
 */
export function lightTubes(width: number, length: number, height: number): RoomStatic[] {
  const specs: TubeSpec[] = [
    { pos: [-width / 4, height - 0.28, -length / 4], length: length / 2.4 },
    { pos: [-width / 4, height - 0.28, length / 4], length: length / 2.4 },
    { pos: [width / 4, height - 0.28, -length / 4], length: length / 2.4 },
    { pos: [width / 4, height - 0.28, length / 4], length: length / 2.4 },
  ];
  const out: RoomStatic[] = [];
  for (const s of specs) {
    // 灯管本体：细长盒
    out.push({
      type: 'box',
      pos: s.pos,
      size: [0.08, 0.08, s.length],
      mat: 'lamp',
    });
    // 吊杆：两根细柱把灯管挂到天花板
    for (const dz of [-s.length / 2 + 0.15, s.length / 2 - 0.15]) {
      out.push({
        type: 'box',
        pos: [s.pos[0], s.pos[1] + 0.14, s.pos[2] + dz],
        size: [0.03, 0.28, 0.03],
        mat: 'trim',
      });
    }
  }
  return out;
}

/**
 * 后门（他每天走出去赶地铁的那扇门）。
 *
 * 放在 +z 尽头墙的左侧，与出菜口错开。
 * 用三块几何表示"一扇关着的门"：门板 + 门框上沿 + 门把手。
 * 不真的开门洞——那需要在墙上挖洞，而 `Room.static` 只有实心 box。
 * 视觉上门板比墙面凸出 2cm，颜色更深，读起来就是一扇门。
 */
export function backDoor(
  length: number,
  wallThickness: number,
  x: number,
  doorWidth = 1.0,
  doorHeight = 2.05,
): RoomStatic[] {
  const z = length / 2 - wallThickness / 2 - 0.02;
  return [
    // 门板
    {
      type: 'box',
      pos: [x, doorHeight / 2, z],
      size: [doorWidth, doorHeight, 0.06],
      mat: 'door',
    },
    // 门框上沿
    {
      type: 'box',
      pos: [x, doorHeight + 0.06, z],
      size: [doorWidth + 0.16, 0.12, 0.1],
      mat: 'trim',
    },
    // 门框两侧
    {
      type: 'box',
      pos: [x - doorWidth / 2 - 0.06, doorHeight / 2, z],
      size: [0.12, doorHeight, 0.1],
      mat: 'trim',
    },
    {
      type: 'box',
      pos: [x + doorWidth / 2 + 0.06, doorHeight / 2, z],
      size: [0.12, doorHeight, 0.1],
      mat: 'trim',
    },
    // 门把手（横杆）
    {
      type: 'box',
      pos: [x - doorWidth / 2 + 0.14, 1.02, z + 0.06],
      size: [0.12, 0.04, 0.06],
      mat: 'metal',
    },
  ];
}

/**
 * 地面排水沟。
 *
 * 后厨标志件：一条沿墙的不锈钢明沟，上面盖格栅。
 * 位置贴灶台一侧墙脚（x 最小侧），因为冲地时水往那边流。
 *
 * 用两个盒：沟槽本体（深色，视觉上下沉）+ 格栅（多条细横杆）。
 * 格栅不做真的镂空——`Room.static` 是实心 box，镂空要靠渲染层贴图，
 * 这里用交替的明暗盒近似，远看读得出来。
 */
export function floorDrain(length: number, halfWidth: number): RoomStatic[] {
  const out: RoomStatic[] = [];
  const x = -halfWidth + 0.42;
  const gutterLength = length - 1.6;
  // 沟槽：比地面低一点的深色长条
  out.push({
    type: 'box',
    pos: [x, 0.015, 0],
    size: [0.22, 0.03, gutterLength],
    mat: 'drain',
  });
  // 格栅横杆：每 0.2m 一根，视觉上就是"格栅"
  const step = 0.2;
  const count = Math.floor(gutterLength / step);
  for (let i = 0; i < count; i++) {
    const z = -gutterLength / 2 + i * step + step / 2;
    out.push({
      type: 'box',
      pos: [x, 0.035, z],
      size: [0.24, 0.012, 0.06],
      mat: 'metal',
    });
  }
  return out;
}

/**
 * 墙上的插座与开关。
 *
 * 小件，但缺了整个墙面会"空得不像话"。
 * 沿灶台侧墙每 2m 一个插座，离地 1.1m（比家用高，厨房台面挡）。
 */
export function wallOutlets(length: number, halfWidth: number, wallThickness: number): RoomStatic[] {
  const out: RoomStatic[] = [];
  const x = -halfWidth + wallThickness / 2 + 0.01;
  const spacing = 2;
  const count = Math.floor((length - 2) / spacing);
  for (let i = 0; i < count; i++) {
    const z = -length / 2 + 1 + i * spacing;
    out.push({
      type: 'box',
      pos: [x, 1.1, z],
      size: [0.02, 0.1, 0.08],
      mat: 'outlet',
    });
  }
  return out;
}

/**
 * 后厨的灯光补充：灯管本身的光。
 *
 * `hemi` + `dir` 是环境光；这里加两盏 `point` 贴在灯管位置，
 * 让灯管下方有真实的明暗过渡（否则灯管只是"画上去的一根白条"）。
 *
 * 强度刻意压低（0.35）：主光仍是灶火和顶光，灯管只负责"补匀"。
 */
export function lightTubeLights(width: number, length: number, height: number): RoomLight[] {
  return [
    { type: 'point', position: [-width / 4, height - 0.5, -length / 4], color: '#eaf2ff', intensity: 0.35 },
    { type: 'point', position: [width / 4, height - 0.5, length / 4], color: '#eaf2ff', intensity: 0.35 },
  ];
}
