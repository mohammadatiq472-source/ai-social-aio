/**
 * 城市里能坐下的座位（T-043，2026-11-26）。
 *
 * 为什么单独一层：`props/placement.ts` 只算"长椅放哪、朝哪"，而 `core/room.ts` 的房间系统只认
 * `seats: RoomSeat[]`（`{id,pos,rot}`）。中间要有人把「一条长椅」翻译成「两个座位」——
 * 就是这个文件，纯函数、不碰 three、不读 DOM，单测守着。
 *
 * 约定：
 * - 每张长椅 2 个座位，沿椅面长度方向（长椅朝向的**右手垂直方向**）各偏 `SEAT_SPACING/2`；
 * - 座位朝向 `rot` 与长椅一致（坐下时人面朝长椅朝向，即面朝道路）；
 * - 座位 y 取铺装面高度（福田 `street.pavingHeight` = 0.12），坐姿抬升由 `interact/index.ts#sitPose` 负责；
 * - 长椅本身在摆放阶段已被约束"不在车道、不压楼"（T-014/T-022），座位只沿椅面偏移 ±0.45m，
 *   仍在人行道上；单测会用 futian 真实路网再核一遍。
 *
 * 挂载（接口申请，见任务进度）：runtime.ts 在 `mountStreetLayers()` 拿到 `placements` 后
 *   `this.room.seats.push(...seatsFromBenches(placements))` 即可；`PlayerController` / 交互探针
 *   都直接引用同一个 `room.seats` 数组，后面的 push 会自动被看到。
 */
import type { PropPlacement } from './placement';

/** 房间系统要的座位形状（与 `core/room.ts#RoomSeat` 同构，避免两处定义漂移）。 */
export interface CitySeat {
  id: string;
  pos: [number, number, number];
  rot: number;
}

/** 两个座位沿椅面的间距（米）。长椅长约 1.8m，各距中心 0.45。 */
export const SEAT_SPACING = 0.9;
/** 福田铺装面高度（`futian.json` 的 `street.pavingHeight`）。 */
export const DEFAULT_PAVING_HEIGHT = 0.12;

export interface SeatOptions {
  /** 铺装面高度（米）；座位落在这个高度上。 */
  pavingHeight?: number;
  /** 两个座位的间距（米）。 */
  spacing?: number;
  /**
   * 可选：判断某个 (x,z) 是否不可放（例如"落进车行道"）。
   * 长椅中心已在摆放阶段避开车道，但沿椅面偏 0.45m 后，窄路口的座位仍可能压进 4m 支路
   * （futian 实测 1 张）。给了一侧被挡就把两张座位移到另一侧，仍保持 2 个座位。
   */
  blocked?: (x: number, z: number) => boolean;
}

type BenchLike = Pick<PropPlacement, 'x' | 'z' | 'yaw'> & { kind?: string };

/**
 * 长椅摆放 → 座位。`benches` 可以混入其它 kind（按 `kind === 'bench'` 过滤；
 * 没有 kind 字段则全部当作长椅，方便单测传最小对象）。
 */
export function seatsFromBenches(benches: readonly BenchLike[], options: SeatOptions = {}): CitySeat[] {
  const paving = options.pavingHeight ?? DEFAULT_PAVING_HEIGHT;
  const half = (options.spacing ?? SEAT_SPACING) / 2;
  const seats: CitySeat[] = [];
  let benchIndex = 0;
  for (const bench of benches) {
    if (bench.kind !== undefined && bench.kind !== 'bench') continue;
    // 椅面长度方向 = 朝向的右手垂直方向：forward=(sin,cos)，右手 = (cos,-sin)（three 的 Y 轴向上、+Z 前）。
    const lx = Math.cos(bench.yaw);
    const lz = -Math.sin(bench.yaw);
    // 候选排布：先沿椅面对称（左/右各半个间距）；若一侧被挡，两张一起挪到另一侧。
    const placements = [[-half, half], [half, half * 3], [-half * 3, -half]] as const;
    const free = (offset: number) => !options.blocked?.(bench.x + lx * offset, bench.z + lz * offset);
    const chosen = placements.find(pair => free(pair[0]) && free(pair[1])) ?? placements[0];
    for (const index of [0, 1] as const) {
      const offset = chosen[index];
      seats.push({
        // 按左右序号命名：被挡的长椅两张座位会挪到同一侧（offset 同号），按 offset 正负命名会重名。
        id: `bench-${benchIndex}-${index === 0 ? 'l' : 'r'}`,
        pos: [bench.x + lx * offset, paving, bench.z + lz * offset],
        rot: bench.yaw,
      });
    }
    benchIndex += 1;
  }
  return seats;
}

/** 可进入候选（只输出清单，室内场景下一个任务做）。坐标由 futian.json 的楼/地标现算得出。 */
export interface EnterableCandidate {
  id: string;
  name: string;
  /** 门口站位（本地米坐标，y = 铺装面）。 */
  pos: [number, number, number];
  /** 为什么选它 / 怎么算的。 */
  reason: string;
}

/**
 * 出生点附近 3 处可进入候选。坐标推导（2026-11-26，futian.json）：
 * - pafc-lobby：平安金融中心南塔外环上离最近车行道最近的顶点，向路面外移 2.5m；
 * - coco-park：OSM「福田 COCO Park」零售面质心最近的楼（商场）外环同理取门口；
 * - civic-center：深圳市民中心楼外环同理（离出生点约 1.2km，是任务点名的地标，超出 300m 如实标注）。
 */
export const ENTERABLE_CANDIDATES: readonly EnterableCandidate[] = [
  {
    id: 'pafc-lobby',
    name: '平安金融中心大堂',
    pos: [-371.6, 0.12, 613.9],
    reason: 'CBD 塔楼大堂（T-040 tw_lobby 主入口位置）；塔楼外环朝最近道路的路缘点。离出生点约 248m。',
  },
  {
    id: 'coco-park',
    name: '福田 COCO Park',
    pos: [-484.5, 0.12, 348.2],
    reason: 'OSM retail 面「福田 COCO Park」质心最近的商场楼；外环朝路路缘点。离出生点约 171m。',
  },
  {
    id: 'civic-center',
    name: '市民中心',
    pos: [120.9, 0.12, -754.5],
    reason: '深圳市民中心楼外环朝路路缘点（roofWave 大屋顶下方）。离出生点约 1.21km，任务点名地标，超出 300m。',
  },
];
