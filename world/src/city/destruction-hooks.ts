/**
 * 城市侧建筑与沿街表皮破坏/隐藏状态容器（2026-12-18）。
 *
 * 定位（方案 A · 城市侧底线契约）：
 * - 独立、零 DOM / 零 Rapier / 零渲染依赖，只管「哪栋楼、哪件表皮当前应被隐藏」以及增量快照导入导出；
 * - 机甲、战斗、修仙法术、碎片粒子与多人事件转发全部由玩法/网络层在外部调用本接口驱动；
 * - 所有隐藏状态都按稳定键（`buildingId` 与 `propId`）维护，支持单人 `localStorage` 持久化与未来跨局/联机同步。
 */

export interface DestructionSnapshot {
  version: 1;
  scene: string;
  buildings: string[];
  props: string[];
}

export class CityDestructionStore {
  private readonly buildings = new Set<string>();
  private readonly props = new Set<string>();
  private readonly listeners = new Set<() => void>();

  /** 隐藏整栋建筑（同时级联隐藏所有归属该 `buildingId` 的沿街件、套件实例与室内入口）。 */
  hideBuilding(buildingId: string): boolean {
    const id = buildingId.trim();
    if (!id || this.buildings.has(id)) return false;
    this.buildings.add(id);
    this.emit();
    return true;
  }

  /** 仅隐藏单件沿街表皮/设施（不影响所属建筑主体）。 */
  hideProp(propId: string): boolean {
    const id = propId.trim();
    if (!id || this.props.has(id)) return false;
    this.props.add(id);
    this.emit();
    return true;
  }

  restoreBuilding(buildingId: string): boolean {
    const id = buildingId.trim();
    if (!id || !this.buildings.delete(id)) return false;
    this.emit();
    return true;
  }

  restoreProp(propId: string): boolean {
    const id = propId.trim();
    if (!id || !this.props.delete(id)) return false;
    this.emit();
    return true;
  }

  reset(): boolean {
    if (this.buildings.size === 0 && this.props.size === 0) return false;
    this.buildings.clear();
    this.props.clear();
    this.emit();
    return true;
  }

  isBuildingHidden(buildingId: string | null | undefined): boolean {
    return typeof buildingId === 'string' && buildingId.length > 0 && this.buildings.has(buildingId);
  }

  isPropHidden(propId: string, buildingId?: string | null): boolean {
    if (this.props.has(propId)) return true;
    return this.isBuildingHidden(buildingId);
  }

  hiddenBuildings(): ReadonlySet<string> {
    return this.buildings;
  }

  hiddenProps(): ReadonlySet<string> {
    return this.props;
  }

  exportSnapshot(scene: string): DestructionSnapshot {
    return {
      version: 1,
      scene,
      buildings: [...this.buildings].sort(),
      props: [...this.props].sort(),
    };
  }

  importSnapshot(snapshot: unknown): void {
    if (!snapshot || typeof snapshot !== 'object') {
      throw new Error('Invalid DestructionSnapshot: expected object');
    }
    const raw = snapshot as Partial<DestructionSnapshot>;
    if (raw.version !== 1) {
      throw new Error(`Unsupported DestructionSnapshot version: ${String(raw.version)}`);
    }
    if (!Array.isArray(raw.buildings) || !Array.isArray(raw.props)) {
      throw new Error('Invalid DestructionSnapshot: buildings and props must be string arrays');
    }
    const nextBuildings = new Set<string>();
    for (const item of raw.buildings) {
      if (typeof item === 'string' && item.trim()) nextBuildings.add(item.trim());
    }
    const nextProps = new Set<string>();
    for (const item of raw.props) {
      if (typeof item === 'string' && item.trim()) nextProps.add(item.trim());
    }

    const sameBuildings = nextBuildings.size === this.buildings.size
      && [...nextBuildings].every(id => this.buildings.has(id));
    const sameProps = nextProps.size === this.props.size
      && [...nextProps].every(id => this.props.has(id));
    if (sameBuildings && sameProps) return;

    this.buildings.clear();
    for (const id of nextBuildings) this.buildings.add(id);
    this.props.clear();
    for (const id of nextProps) this.props.add(id);
    this.emit();
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}
