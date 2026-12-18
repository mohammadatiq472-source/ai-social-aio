import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { MaterialFx } from './shader-fx';

/**
 * 材质特效的契约：注入标记、共享 uniform、A/B 开关只改 uniform 值（不触发重编译）。
 * 真正的 GLSL 效果由 `scripts/verify/verify-material-fx.py` 用像素差验证。
 */
describe('材质特效（湿地面 / 玻璃菲涅尔）', () => {
  it('注入后带 fx 标记与固定 program cacheKey', () => {
    const fx = new MaterialFx();
    const wet = fx.wet(new THREE.MeshStandardMaterial());
    const glass = fx.glass(new THREE.MeshPhysicalMaterial());
    expect((wet.userData as { fx?: string }).fx).toBe('wet');
    expect((glass.userData as { fx?: string }).fx).toBe('glass');
    expect(typeof wet.onBeforeCompile).toBe('function');
    expect(wet.customProgramCacheKey()).toContain('aio-fx-wet-v3');
    expect(glass.customProgramCacheKey()).toContain('aio-fx-glass-v3');
  });

  it('A/B 开关只改共享 uniform 值', () => {
    const fx = new MaterialFx();
    expect(fx.state).toMatchObject({ wet: true, glass: true, wetMaterials: 0, glassMaterials: 0 });
    fx.set({ wet: false });
    expect(fx.uniforms.uFxWet.value).toBe(0);
    expect(fx.state.wet).toBe(false);
    fx.set({ glass: false });
    expect(fx.uniforms.uFxGlass.value).toBe(0);
    fx.set({ wet: true, glass: true });
    expect(fx.uniforms.uFxWet.value).toBe(1);
    expect(fx.uniforms.uFxGlass.value).toBe(1);
  });

  it('组合已有 onBeforeCompile（不覆盖逐窗亮灯补丁）', () => {
    const fx = new MaterialFx();
    const material = new THREE.MeshPhysicalMaterial();
    let previousCalls = 0;
    material.onBeforeCompile = () => { previousCalls += 1; };
    material.customProgramCacheKey = () => 'city-window-emissive-v1';
    fx.glass(material);
    material.onBeforeCompile({ vertexShader: '', fragmentShader: '', uniforms: {} } as never, {} as never);
    expect(previousCalls).toBe(1);
    expect(material.customProgramCacheKey()).toBe('city-window-emissive-v1|aio-fx-glass-v3');
  });

  it('招牌只在夜间 + 开关打开时亮', () => {
    const fx = new MaterialFx();
    fx.signs(new THREE.MeshStandardMaterial({ vertexColors: true }));
    expect(fx.uniforms.uFxSigns.value).toBe(0);
    fx.setNight(true);
    expect(fx.uniforms.uFxSigns.value).toBe(1);
    fx.set({ signs: false });
    expect(fx.uniforms.uFxSigns.value).toBe(0);
    fx.set({ signs: true });
    fx.setNight(false);
    expect(fx.uniforms.uFxSigns.value).toBe(0);
  });

  it('计数：注册了几个材质就报几个', () => {
    const fx = new MaterialFx();
    fx.wet(new THREE.MeshStandardMaterial());
    fx.wet(new THREE.MeshStandardMaterial());
    fx.glass(new THREE.MeshPhysicalMaterial());
    expect(fx.state.wetMaterials).toBe(2);
    expect(fx.state.glassMaterials).toBe(1);
  });

  it('湿地面晴天保持缎面粗糙度 0.42、雨天压低到 0.06', () => {
    const fx = new MaterialFx();
    const wet = fx.wet(new THREE.MeshStandardMaterial());
    const shader = {
      vertexShader: '#include <begin_vertex>\n',
      fragmentShader: '#include <roughnessmap_fragment>\n#include <normal_fragment_maps>\n',
      uniforms: {} as Record<string, unknown>,
    };
    wet.onBeforeCompile(shader as never, {} as never);
    expect(shader.fragmentShader).toContain('mix(0.42, 0.06, uFxRain)');
    expect(shader.fragmentShader).not.toContain('mix(0.02, 0.05, uFxRain)');
  });
});

/**
 * B 风格淡窗格（T-024）：默认关、只给显式调用 facadeGrid 的材质注入。
 * 真正的像素差由 `scripts/verify/verify-material-fx.py` 在 ?style=b 页面里验证。
 */
describe('B 风格楼体淡窗格（facadeGrid）', () => {
  const compile = (material: THREE.Material) => {
    const shader = {
      vertexShader: '#include <beginnormal_vertex>\n#include <begin_vertex>\n',
      fragmentShader: '#include <roughnessmap_fragment>\n#include <dithering_fragment>\n',
      uniforms: {} as Record<string, unknown>,
    };
    material.onBeforeCompile(shader as never, {} as never);
    return shader;
  };

  it('默认关，set({grid}) 往返只改共享 uniform', () => {
    const fx = new MaterialFx();
    expect(fx.state).toMatchObject({ grid: false, gridMaterials: 0 });
    expect(fx.uniforms.uFxGrid.value).toBe(0);
    fx.set({ grid: true });
    expect(fx.state.grid).toBe(true);
    expect(fx.uniforms.uFxGrid.value).toBe(1);
    fx.set({ grid: false });
    expect(fx.state.grid).toBe(false);
    expect(fx.uniforms.uFxGrid.value).toBe(0);
  });

  it('facadeGrid 注入世界坐标线 + 竖直面/首层/远景门槛，挂 grid 的 cacheKey', () => {
    const fx = new MaterialFx();
    const material = fx.facadeGrid(new THREE.MeshStandardMaterial());
    expect((material.userData as { fx?: string }).fx).toBe('grid');
    expect(material.customProgramCacheKey()).toContain('aio-fx-grid-v3');
    const shader = compile(material);
    expect(shader.uniforms['uFxGrid']).toBe(fx.uniforms.uFxGrid);
    expect(shader.vertexShader).toContain('vFxGridWorld');
    expect(shader.vertexShader).toContain('vFxGridNormal');
    expect(shader.fragmentShader).toContain('fxGridLine');
    // 参数：层高 3.2 / 柱距 3.6 / 首层 4.5 / 远景 400 / 压暗 0.12
    expect(shader.fragmentShader).toContain('3.2');
    expect(shader.fragmentShader).toContain('3.6');
    expect(shader.fragmentShader).toContain('4.5');
    expect(shader.fragmentShader).toContain('400.0');
    expect(shader.fragmentShader).toContain('0.12');
    expect(shader.fragmentShader).toContain('step(abs(fxGridN.y), 0.3)');
  });

  it('没调 facadeGrid 的材质 shader 源不含任何 grid 代码', () => {
    const fx = new MaterialFx();
    const wet = compile(fx.wet(new THREE.MeshStandardMaterial()));
    const glass = compile(fx.glass(new THREE.MeshPhysicalMaterial()));
    for (const shader of [wet, glass]) {
      expect(shader.vertexShader).not.toContain('fxGrid');
      expect(shader.fragmentShader).not.toContain('fxGrid');
      expect(shader.uniforms['uFxGrid']).toBeUndefined();
    }
    expect(fx.state.gridMaterials).toBe(0);
  });

  it('同一材质重复调用 facadeGrid 只注入一次', () => {
    const fx = new MaterialFx();
    const material = fx.facadeGrid(new THREE.MeshStandardMaterial());
    fx.facadeGrid(material);
    const shader = compile(material);
    expect(shader.vertexShader.match(/vFxGridWorld/g)?.length).toBe(2); // 声明 1 + 赋值 1
    expect(shader.fragmentShader.match(/float fxGridLine\(/g)?.length).toBe(1);
  });
});

/**
 * T-028：B 风格夜间亮窗。GLSL 的像素效果由 verify-material-fx.py 在 ?style=b&time=night 里验；
 * 这里守开关/亮度 uniform、白天不生效的结构与"格子哈希确定、约 35%"。
 */
describe('B 风格夜间亮窗（T-028）', () => {
  const compile = (material: THREE.Material) => {
    const shader = {
      vertexShader: '#include <beginnormal_vertex>\n#include <begin_vertex>\n',
      fragmentShader: '#include <roughnessmap_fragment>\n#include <emissivemap_fragment>\n',
      uniforms: {} as Record<string, unknown>,
    };
    material.onBeforeCompile(shader as never, {} as never);
    return shader;
  };

  it('默认：windows 开、nightGain 0（白天不亮窗）', () => {
    const fx = new MaterialFx();
    expect(fx.state).toMatchObject({ windows: true, nightGain: 0 });
    expect(fx.uniforms.uFxWindows.value).toBe(1);
    expect(fx.uniforms.uFxNightGain.value).toBe(0);
  });

  it('setNight 推 0/1；setNightGain 可给黄昏 0.5 并夹到 [0,1]', () => {
    const fx = new MaterialFx();
    fx.setNight(true);
    expect(fx.state.nightGain).toBe(1);
    fx.setNight(false);
    expect(fx.state.nightGain).toBe(0);
    fx.setNight(false, 0.5);
    expect(fx.state.nightGain).toBe(0.5);
    fx.setNightGain(2);
    expect(fx.state.nightGain).toBe(1);
    fx.setNightGain(-1);
    expect(fx.state.nightGain).toBe(0);
    fx.setNightGain(Number.NaN);
    expect(fx.state.nightGain).toBe(0);
  });

  it('windows 开关与 nightGain 都可经 set() 往返', () => {
    const fx = new MaterialFx();
    fx.set({ windows: false });
    expect(fx.uniforms.uFxWindows.value).toBe(0);
    fx.set({ windows: true });
    expect(fx.uniforms.uFxWindows.value).toBe(1);
    fx.set({ nightGain: 0.5 });
    expect(fx.state.nightGain).toBe(0.5);
  });

  it('亮窗注入受 uFxWindows 与 uFxNightGain 双重门控（白天天级为 0）', () => {
    const fx = new MaterialFx();
    const shader = compile(fx.facadeGrid(new THREE.MeshStandardMaterial()));
    expect(shader.uniforms['uFxWindows']).toBe(fx.uniforms.uFxWindows);
    expect(shader.uniforms['uFxNightGain']).toBe(fx.uniforms.uFxNightGain);
    expect(shader.fragmentShader).toContain('if (uFxWindows > 0.0 && uFxNightGain > 0.0)');
    expect(shader.fragmentShader).toContain('float fxHash(vec2 p)');  // 亮窗用到的哈希必须随补丁注入
    expect(shader.fragmentShader).toContain('totalEmissiveRadiance += fxWinWarm * fxWinMask * uFxNightGain;');
    // T-024 的窗格线还在，白天只靠 uFxNightGain=0 让这一支不产生像素
    expect(shader.fragmentShader).toContain('diffuseColor.rgb *= 1.0 - 0.12 * fxGridMask;');
    // 亮窗只画竖直面、首层以上，600m 外整片均匀（不闪）
    expect(shader.fragmentShader).toContain('fxWinMask *= fxGridVertical * step(4.5, vFxGridWorld.y);');
    expect(shader.fragmentShader).toContain('smoothstep(600.0, 900.0');
    // 暖金用线性空间分量（0xffc46b 的线性等值）；直接填 sRGB 分量会被 ACES 冲白
    expect(shader.fragmentShader).toContain('mix(vec3(1.0, 0.553, 0.148), vec3(1.0, 0.765, 0.443),');
    // 不含时间项：同格每次刷新同色
    const block = shader.fragmentShader.slice(shader.fragmentShader.indexOf('if (uFxWindows'));
    expect(block.slice(0, block.indexOf('totalEmissiveRadiance'))).not.toContain('uFxTime');
  });

  it('格子哈希：同格同结果，约 35% 亮（GLSL 同式的 JS 镜像）', () => {
    const hash = (x: number, y: number) => {
      const value = Math.sin(x * 127.1 + y * 311.7) * 43758.5453123;
      return value - Math.floor(value);
    };
    let lit = 0;
    let total = 0;
    for (let column = -200; column <= 200; column++) {
      for (let floor = 1; floor <= 40; floor++) {
        if (hash(column, floor) >= 0.65) lit++;
        total++;
      }
    }
    expect(hash(7, 3)).toBe(hash(7, 3));
    expect(lit / total).toBeGreaterThan(0.30);
    expect(lit / total).toBeLessThan(0.40);
  });
});
