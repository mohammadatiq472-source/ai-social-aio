import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  asphaltMaterial,
  facadeMaterial,
  installWindowEmissiveShader,
  pavingMaterial,
  sidewalkMaterial,
  type SurfaceMaps,
} from './materials';
import type { PbrRegistry } from './pbr';

function fakeMaps(): SurfaceMaps {
  return {
    color: new THREE.Texture(),
    normal: new THREE.Texture(),
    arm: new THREE.Texture(),
  };
}

function stubCanvasDocument(): () => void {
  const previous = (globalThis as { document?: unknown }).document;
  const context = new Proxy({}, { get: () => () => undefined, set: () => true }) as unknown as CanvasRenderingContext2D;
  const canvas = { width: 512, height: 512, getContext: () => context } as unknown as HTMLCanvasElement;
  (globalThis as { document?: unknown }).document = { createElement: () => canvas };
  return () => { (globalThis as { document?: unknown }).document = previous; };
}

describe('地面与立面材质参数调校', () => {
  it('paving / sidewalk / asphalt 具备预期 envMapIntensity、色偏与法线强度', () => {
    const maps = fakeMaps();
    const paving = pavingMaterial(maps);
    expect(paving.envMapIntensity).toBeCloseTo(0.28, 6);
    paving.dispose();

    const sidewalk = sidewalkMaterial(maps);
    expect(sidewalk.envMapIntensity).toBeCloseTo(0.28, 6);
    expect(sidewalk.color.getHex()).toBe(0xc5c0b6);
    expect(sidewalk.normalScale.x).toBeCloseTo(0.4, 6);
    expect(sidewalk.normalScale.y).toBeCloseTo(0.4, 6);
    sidewalk.dispose();

    const asphalt = asphaltMaterial(maps);
    expect(asphalt.envMapIntensity).toBeCloseTo(0.35, 6);
    asphalt.dispose();

    Object.values(maps).forEach((t) => t.dispose());
  });

  it('facadeMaterial：stone 零 clearcoat、office 降 clearcoat，PBR 与程序化两分支一致', () => {
    const pbrMaps = fakeMaps();
    const pbr: PbrRegistry = {
      'facade-glass-a': pbrMaps,
      'facade-concrete': pbrMaps,
      'facade-brick': pbrMaps,
    };
    const pbrGlass = facadeMaterial('glass', undefined as unknown as CanvasImageSource, 'cool', undefined, pbr);
    const pbrOffice = facadeMaterial('office', undefined as unknown as CanvasImageSource, 'cool', undefined, pbr);
    const pbrStone = facadeMaterial('stone', undefined as unknown as CanvasImageSource, 'cool', undefined, pbr);
    expect(pbrGlass.clearcoat).toBeCloseTo(0.6, 6);
    expect(pbrGlass.envMapIntensity).toBeCloseTo(2.2, 6);
    expect(pbrOffice.clearcoat).toBeCloseTo(0.08, 6);
    expect(pbrOffice.envMapIntensity).toBeCloseTo(0.95, 6);
    expect(pbrStone.clearcoat).toBe(0);
    expect(pbrStone.envMapIntensity).toBeCloseTo(0.65, 6);
    pbrGlass.dispose();
    pbrOffice.dispose();
    pbrStone.dispose();

    const restore = stubCanvasDocument();
    try {
      let stoneFill = '';
      const fillStyles: string[] = [];
      const ctx = new Proxy(
        {},
        {
          get(_target, prop) {
            if (prop === 'fillRect') return () => { if (!stoneFill && fillStyles.length === 1) stoneFill = fillStyles[0]!; };
            return () => undefined;
          },
          set(_target, prop, value) {
            if (prop === 'fillStyle') fillStyles.push(String(value));
            return true;
          },
        },
      ) as unknown as CanvasRenderingContext2D;
      const canvasEl = { width: 512, height: 512, getContext: () => ctx } as unknown as HTMLCanvasElement;
      (globalThis as { document?: unknown }).document = { createElement: () => canvasEl };

      const procGlass = facadeMaterial('glass', {} as CanvasImageSource, 'cool');
      const procOffice = facadeMaterial('office', {} as CanvasImageSource, 'cool');
      const procStone = facadeMaterial('stone', {} as CanvasImageSource, 'cool');
      expect(procGlass.clearcoat).toBeCloseTo(0.6, 6);
      expect(procGlass.envMapIntensity).toBeCloseTo(2.2, 6);
      expect(procOffice.clearcoat).toBeCloseTo(0.08, 6);
      expect(procOffice.envMapIntensity).toBeCloseTo(0.95, 6);
      expect(procStone.clearcoat).toBe(0);
      expect(procStone.envMapIntensity).toBeCloseTo(0.65, 6);
      // stone cool 基色（level=1）从 #8f8371 暖调到 #9b8e7c → rgb(155,142,124)
      expect(fillStyles).toContain('rgb(155,142,124)');
      for (const mat of [procGlass, procOffice, procStone]) {
        mat.emissiveMap?.dispose();
        const maps = new Set([mat.map, mat.normalMap, mat.roughnessMap, mat.metalnessMap]);
        mat.dispose();
        maps.forEach((m) => m?.dispose());
      }
    } finally {
      restore();
      Object.values(pbrMaps).forEach((t) => t.dispose());
    }
  });

  it('installWindowEmissiveShader 注入 0–1.8m 底部 ground-AO 着色', () => {
    const material = new THREE.MeshPhysicalMaterial();
    installWindowEmissiveShader(material);
    const shader = {
      vertexShader: '#include <begin_vertex>\n',
      fragmentShader: '#include <color_fragment>\n#include <emissivemap_fragment>\n',
    };
    (material.onBeforeCompile as unknown as (s: typeof shader, r: unknown) => void)(shader, null);
    expect(shader.vertexShader).toContain('varying float vWorldY;');
    expect(shader.vertexShader).toContain('vWorldY = (modelMatrix * facadeWorldPos).y;');
    expect(shader.fragmentShader).toContain('varying float vWorldY;');
    expect(shader.fragmentShader).toContain('mix(0.82, 1.0, smoothstep(0.0, 1.8, vWorldY))');
    material.dispose();
  });
});
