/**
 * 手机桌面小组件的文案（2026-11-25，T-010）。
 *
 * 为什么要抽出来：两块小组件原来在 `phone.ts#refreshWidgets` 里临时拼字符串，只在进入桌面时刷一次。
 * 把"拼文案"变成纯函数之后，单测能覆盖边界（已到达、m/km 切换、街上），验收脚本也能拿同一份
 * 函数去对 DOM；`phone.ts` 的接线由 Lead 做（不在本任务写域内）。
 *
 * 口径（与 phone.ts 现有的 `formatDistance` / `nearestLabel` 逐字一致，避免接线后文案漂移）：
 * - 没有航点：「还没有目的地」；出发 12m 内：「已到达 <名字>」；
 * - 距离 < 950m 用「N m」（四舍五入），否则「N.N km」（一位小数；950 显示 0.9 km，因为
 *   0.95 的二进制表示是 0.9499…，toFixed(1) 舍到 0.9——这是 phone.ts 原样的行为，保持不变）；
 * - 「你在」：最近地标、且严格小于 260m（等于 260 算街上）；没有就是「街上」。
 */

export interface WidgetTarget { x: number; z: number; label: string }
export interface WidgetPoint { x: number; z: number }
export interface WidgetLandmark { name: string; x: number; z: number }

/** 到达判定半径（米）：小于它显示「已到达」。 */
export const WIDGET_ARRIVE_METERS = 12;
/** 「你在」默认半径（米），与 phone.ts 的 nearestLabel 一致。 */
export const WIDGET_WHERE_RADIUS = 260;

/** 与 phone.ts `formatDistance` 同口径：< 950m 取整米，否则一位小数的 km。 */
function formatMeters(meters: number): string {
  return meters >= 950 ? `${(meters / 1000).toFixed(1)} km` : `${Math.round(meters)} m`;
}

/** 行程小组件：「还没有目的地」/「已到达 <名字>」/「<名字> · <距离>」。 */
export function tripText(target: WidgetTarget | null, player: WidgetPoint): string {
  if (!target) return '还没有目的地';
  const distance = Math.hypot(target.x - player.x, target.z - player.z);
  if (distance < WIDGET_ARRIVE_METERS) return `已到达 ${target.label}`;
  return `${target.label} · ${formatMeters(distance)}`;
}

/** 「你在」小组件：最近地标的名字；半径外（或没有地标）就是「街上」。 */
export function whereText(
  landmarks: readonly WidgetLandmark[],
  player: WidgetPoint,
  radius: number = WIDGET_WHERE_RADIUS,
): string {
  let best: { name: string; distance: number } | null = null;
  for (const landmark of landmarks) {
    const distance = Math.hypot(landmark.x - player.x, landmark.z - player.z);
    if (distance < radius && (!best || distance < best.distance)) best = { name: landmark.name, distance };
  }
  return best?.name ?? '街上';
}