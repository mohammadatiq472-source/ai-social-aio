import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { PBR_KEYS, PBR_TILE_METERS, disposePbrRegistry, type PbrRegistry } from './pbr';
import { facadeMaterial, seaBridgeMaterial, shellPanelMaterial, SHELL_PANEL_OPACITY } from './materials';

/** 造一张假贴图（node 没有 DOM，但 Texture 本身不需要图片源就能建）。 */
function fakeTexture(): THREE.Texture {
  return new THREE.Texture();
}

function fakeSet(): { color: THREE.Texture; normal: THREE.Texture; arm: THREE.Texture } {
  return { color: fakeTexture(), normal: fakeTexture(), arm: fakeTexture() };
}

describe('外部贴图注册表（Tripo 手工贴图接入）', () => {
  it('每个 key 都有平铺尺寸，且尺寸合理（1–10m）', () => {
    for (const key of PBR_KEYS) {
      const meters = PBR_TILE_METERS[key];
      expect(meters, key).toBeGreaterThanOrEqual(1);
      expect(meters, key).toBeLessThanOrEqual(10);
    }
    // key 不重复（重复会让 registry 里后一个覆盖前一个，静默丢贴图）。
    expect(new Set(PBR_KEYS).size).toBe(PBR_KEYS.length);
  });

  it('空 registry 是合法状态：三个材质都回退到程序化版本', () => {
    const empty: PbrRegistry = {};
    const sea = seaBridgeMaterial(empty);
    expect(sea.map).toBeNull();
    expect(sea.vertexColors).toBe(true);
    // 回退时保留原来的手调参数（这是"没贴图也能看"的基础）。
    expect(sea.envMapIntensity).toBeCloseTo(0.55, 3);
    sea.dispose();

    const shell = shellPanelMaterial(empty);
    expect(shell.map).toBeNull();
    expect(shell.transparent).toBe(true);
    expect(shell.opacity).toBeCloseTo(SHELL_PANEL_OPACITY, 3);
    shell.dispose();
  });

  it('不给参数也不崩（旧调用点零改动）', () => {
    expect(() => seaBridgeMaterial()).not.toThrow();
    expect(() => shellPanelMaterial()).not.toThrow();
  });

  it('有贴图时材质接上 map，并且粗糙度/金属度改由 arm 贴图驱动', () => {
    const pbr: PbrRegistry = { 'seabridge-deck': fakeSet() };
    const sea = seaBridgeMaterial(pbr);
    expect(sea.map).not.toBeNull();
    expect(sea.normalMap).not.toBeNull();
    expect(sea.roughnessMap).not.toBeNull();
    expect(sea.metalnessMap).not.toBeNull();
    // arm 贴图接管后，标量要设成 1（否则贴图值会被再乘一次，整体过暗）。
    expect(sea.roughness).toBe(1);
    expect(sea.metalness).toBe(1);
    sea.dispose();
  });

  it('春茧有膜贴图时仍保持半透明（真实春茧透光，不能被贴图吃掉）', () => {
    const pbr: PbrRegistry = { 'cocoon-membrane': fakeSet() };
    const shell = shellPanelMaterial(pbr);
    expect(shell.map).not.toBeNull();
    expect(shell.transparent).toBe(true);
    expect(shell.opacity).toBeCloseTo(SHELL_PANEL_OPACITY, 3);
    // 有贴图时基色必须是白色，否则贴图会被乘暗。
    expect(shell.color.getHex()).toBe(0xffffff);
    shell.dispose();
  });

  it('立面：有外部贴图就走 PBR 分支，不再画 canvas atlas', () => {
    const pbr: PbrRegistry = { 'facade-glass-a': fakeSet() };
    // node 没有 document；如果走了 canvas 分支会抛错 —— 这正是要断言的。
    const material = facadeMaterial('glass', undefined as unknown as CanvasImageSource, 'cool', undefined, pbr);
    expect(material.map).not.toBeNull();
    expect(material.name).toContain('pbr');
    material.dispose();
  });

  it('只给 color 也能用（很多 Tripo 输出只有 albedo）', () => {
    const pbr: PbrRegistry = { 'seabridge-deck': { color: fakeTexture() } };
    const sea = seaBridgeMaterial(pbr);
    expect(sea.map).not.toBeNull();
    expect(sea.normalMap).toBeNull();
    expect(sea.roughnessMap).toBeNull();
    // 没有 arm 时保留标量粗糙度，不能变成 1（会变成全镜面或全哑光）。
    expect(sea.roughness).toBeCloseTo(0.72, 3);
    sea.dispose();
  });

  it('dispose 会释放全部纹理（含只给了 color 的）', () => {
    const full = fakeSet();
    const onlyColor = { color: fakeTexture() };
    const pbr: PbrRegistry = { 'seabridge-deck': full, 'cocoon-membrane': onlyColor };
    let disposed = 0;
    for (const tex of [full.color, full.normal, full.arm, onlyColor.color]) {
      tex.addEventListener('dispose', () => { disposed++; });
    }
    disposePbrRegistry(pbr);
    expect(disposed).toBe(4);
  });
});
