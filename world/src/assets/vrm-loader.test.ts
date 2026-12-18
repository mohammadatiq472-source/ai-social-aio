import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { requireAsset, XIAOXI } from './registry';

function readPublicAsset(path: string): Buffer {
  return readFileSync(new URL(`../../public/${path}`, import.meta.url));
}

function gltfJson(bytes: Buffer) {
  expect(bytes.toString('ascii', 0, 4)).toBe('glTF');
  return JSON.parse(bytes.toString('utf8', 20, 20 + bytes.readUInt32LE(12)));
}

describe('小汐 VRM 与 VRMA 资产', () => {
  it('模型与住宅 2K 指纹相同，保留身体、眼球和弹簧链', () => {
    expect(requireAsset('xiaoxi')).toBe(XIAOXI);
    const bytes = readPublicAsset(XIAOXI.url);
    expect(bytes.length).toBe(XIAOXI.bytes);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(XIAOXI.sha256);
    const { VRMC_vrm, VRMC_springBone } = gltfJson(bytes).extensions;
    expect(VRMC_vrm.specVersion).toBe('1.0');
    const bones = Object.keys(VRMC_vrm.humanoid.humanBones);
    expect(bones.filter((name) => !name.endsWith('Eye'))).toHaveLength(52);
    expect(bones.filter((name) => name.endsWith('Eye')).sort()).toEqual(['leftEye', 'rightEye']);
    expect(VRMC_springBone.springs).toHaveLength(15);
  });

  it('登记的五段动作均有有效的 VRM Animation 数据', () => {
    expect(Object.keys(XIAOXI.animationUrls)).toEqual(XIAOXI.animations);
    for (const url of Object.values(XIAOXI.animationUrls)) {
      const json = gltfJson(readPublicAsset(url));
      expect(json.extensionsUsed).toContain('VRMC_vrm_animation');
      expect(json.extensions.VRMC_vrm_animation.humanoid.humanBones.hips).toBeDefined();
      expect(json.animations[0].channels.length).toBeGreaterThan(0);
    }
  });
});
