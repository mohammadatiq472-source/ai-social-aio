/**
 * 小地图：朝向向上的圆形地图。投影是纯函数，便于在 node 里断言。
 *
 * 约定与 render/camera.ts 一致：forward = (-sin yaw, 0, -cos yaw)，right = (cos yaw, 0, -sin yaw)。
 * 地图坐标：中心是玩家，屏幕上方 = 玩家朝向。
 */
export interface HudMapData {
  /** 每条路：[宽度(m), x0, z0, x1, z1, …]（区域米制，已简化）。 */
  roads: number[][];
  /** 水面环：[x0, z0, x1, z1, …]。 */
  water: number[][];
}

export function yawFromDirection(fx: number, fz: number): number {
  return Math.atan2(-fx, -fz);
}

/** 世界 (x, z) → 小地图像素 [px, py]；`radius` 为地图半径（像素），`scale` 为像素/米。 */
export function projectToMap(x: number, z: number, cx: number, cz: number, yaw: number,
  scale: number, radius: number): [number, number] {
  const dx = x - cx;
  const dz = z - cz;
  const forward = -(dx * Math.sin(yaw) + dz * Math.cos(yaw));
  const right = dx * Math.cos(yaw) - dz * Math.sin(yaw);
  return [radius + right * scale, radius - forward * scale];
}

/** 折线 [宽度, x0, z0, …] 的包围盒是否与以 (cx, cz) 为中心、半边长 reach 的方框相交。 */
export function roadNear(road: readonly number[], cx: number, cz: number, reach: number): boolean {
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (let i = 1; i < road.length; i += 2) {
    const x = road[i]!, z = road[i + 1]!;
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  return maxX >= cx - reach && minX <= cx + reach && maxZ >= cz - reach && minZ <= cz + reach;
}

export interface MapMarker { x: number; z: number; color: string }

export function drawMinimap(ctx: CanvasRenderingContext2D, map: HudMapData, cx: number, cz: number, yaw: number,
  size: number, metersAcross: number, markers: readonly MapMarker[], palette: { sea: string; water: string; road: string; you: string }): void {
  const radius = size / 2;
  const scale = size / metersAcross;
  const reach = metersAcross * 0.75;
  ctx.clearRect(0, 0, size, size);
  ctx.fillStyle = palette.sea;
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = palette.water;
  for (const ring of map.water) {
    ctx.beginPath();
    for (let i = 0; i < ring.length; i += 2) {
      const [px, py] = projectToMap(ring[i]!, ring[i + 1]!, cx, cz, yaw, scale, radius);
      if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    }
    ctx.closePath();
    ctx.fill();
  }
  ctx.strokeStyle = palette.road;
  ctx.lineCap = 'round';
  for (const road of map.roads) {
    const width = road[0]!;
    // 远处的路整条跳过：按整条折线的包围盒判断（只看首点会把从远处伸到脚下的长路整条丢掉）。
    if (!roadNear(road, cx, cz, reach)) continue;
    ctx.lineWidth = Math.max(1, width * scale);
    ctx.beginPath();
    for (let i = 1; i < road.length; i += 2) {
      const [px, py] = projectToMap(road[i]!, road[i + 1]!, cx, cz, yaw, scale, radius);
      if (i === 1) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    }
    ctx.stroke();
  }
  for (const marker of markers) {
    const [px, py] = projectToMap(marker.x, marker.z, cx, cz, yaw, scale, radius);
    const dx = px - radius, dy = py - radius;
    const d = Math.hypot(dx, dy);
    // 地图外的点吸附到圆周，提示方向。
    const k = d > radius - 8 ? (radius - 8) / d : 1;
    ctx.fillStyle = marker.color;
    ctx.beginPath();
    ctx.arc(radius + dx * k, radius + dy * k, 4, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.fillStyle = palette.you;
  ctx.beginPath();
  ctx.moveTo(radius, radius - 8);
  ctx.lineTo(radius + 6, radius + 6);
  ctx.lineTo(radius, radius + 2);
  ctx.lineTo(radius - 6, radius + 6);
  ctx.closePath();
  ctx.fill();
}
