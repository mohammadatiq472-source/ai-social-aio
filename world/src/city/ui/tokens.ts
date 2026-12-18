/**
 * 宝安 HUD 的设计 Token 与样式（「湾区夜航」：深海蓝底、信号青、勒杜鹃紫红）。
 *
 * 为什么样式写在这里而不是 index.html：index.html 是公共脊柱；HUD 属于 city 写域，
 * 自己注入一份带 id 的 <style>，dispose 时移除，不影响其它场景。
 * z 层级用区间变量，不写裸数字：常驻 HUD 1–15，专项 20–26，大地图/菜单 30–40，Toast 10050。
 */
export const HUD_STYLE_ID = 'ba-hud-style';

export const HUD_CSS = `
:root {
  --ba-ink: #08131d; --ba-sea: #0c2233;
  --ba-glass: rgba(12, 34, 51, 0.28); --ba-glass-strong: rgba(8, 19, 29, 0.72);
  --ba-edge: rgba(255, 255, 255, 0.16); --ba-edge-top: rgba(255, 255, 255, 0.38);
  --ba-text: #eef6f7; --ba-dim: rgba(238, 246, 247, 0.62);
  --ba-signal: #5ef2d6; --ba-bougain: #e84a7f; --ba-amber: #ffc35c; --ba-danger: #ff8a7a;
  --ba-radius: 4px; --ba-radius-card: 12px;
  --ba-ease: cubic-bezier(.2, .8, .2, 1); --ba-stagger: 50ms;
  --ba-z-hud: 5; --ba-z-tip: 8; --ba-z-card: 32; --ba-z-toast: 10050;
  --ba-font: Inter, "Noto Sans SC", system-ui, sans-serif;
  --ba-font-display: "Barlow Condensed", Inter, "Noto Sans SC", sans-serif;
}
#ba-hud { position: fixed; inset: 0; pointer-events: none; z-index: var(--ba-z-hud); font-family: var(--ba-font); color: var(--ba-text); }
#ba-hud[data-hidden='true'] > * { opacity: 0 !important; }
/* 建筑信息卡（#city-pick，右上 top:96）打开时让出小地图（右上 top:84 200×200）。 */
#ba-hud[data-pick-open='true'] #ba-minimap { opacity: 0; pointer-events: none; }
#ba-hud > * { transition: opacity .45s var(--ba-ease), transform .6s var(--ba-ease); animation: ba-in .6s var(--ba-ease) both; animation-delay: calc(var(--i, 0) * var(--ba-stagger)); }
.ba-glass { background: var(--ba-glass); backdrop-filter: blur(10px) saturate(1.2); -webkit-backdrop-filter: blur(10px) saturate(1.2);
  border: 1px solid var(--ba-edge); border-top-color: var(--ba-edge-top); border-radius: var(--ba-radius); }
/* 左上留给调试面板（dev / ?debug=1），右上 16–56px 是场景切换栏：片区名放顶部居中，小地图放在切换栏下面。 */
#ba-region { position: absolute; top: 16px; left: 50%; transform: translateX(-50%); padding: 8px 18px; text-align: center; }
#ba-region .zh { display: block; font-size: 18px; font-weight: 700; letter-spacing: .04em; }
#ba-region .en { display: block; font-family: var(--ba-font-display); font-size: 12px; letter-spacing: .18em; color: var(--ba-signal); text-transform: uppercase; }
#ba-minimap { position: absolute; top: 84px; right: 16px; width: 200px; height: 200px; border-radius: 50%; overflow: hidden; padding: 0; }
#ba-minimap canvas { width: 100%; height: 100%; display: block; }
#ba-minimap .ba-north { position: absolute; top: 4px; left: 50%; transform: translateX(-50%); font: 700 11px var(--ba-font-display); color: var(--ba-signal); }
#ba-tip { position: absolute; left: 50%; bottom: 96px; transform: translateX(-50%); padding: 8px 14px; display: flex; gap: 10px; align-items: center; z-index: var(--ba-z-tip); }
#ba-tip[hidden] { display: none; }
.ba-kbd { display: inline-grid; place-items: center; min-width: 24px; height: 24px; padding: 0 6px; border-radius: 3px;
  border: 1px solid var(--ba-edge-top); background: rgba(255,255,255,.08); font: 700 12px var(--ba-font-display); color: var(--ba-text); }
#ba-keys { position: absolute; right: 16px; bottom: 16px; padding: 6px 10px; display: flex; gap: 12px; font-size: 12px; color: var(--ba-dim); }
#ba-card { position: fixed; inset: auto auto 50% 50%; transform: translate(-50%, 50%); width: min(420px, calc(100vw - 32px)); margin: 0;
  padding: 22px 24px 18px; color: var(--ba-text); background: var(--ba-glass-strong); border: 1px solid var(--ba-edge); border-top-color: var(--ba-edge-top);
  border-radius: var(--ba-radius-card); font-family: var(--ba-font); z-index: var(--ba-z-card); pointer-events: auto; }
#ba-card::backdrop { background: rgba(8, 19, 29, .35); }
#ba-card .eyebrow { font: 700 11px var(--ba-font-display); letter-spacing: .2em; color: var(--ba-signal); text-transform: uppercase; }
#ba-card h2 { margin: 4px 0 8px; font-size: 22px; }
#ba-card p { margin: 0 0 12px; color: var(--ba-dim); line-height: 1.6; }
#ba-card ul { margin: 0 0 14px; padding: 0; list-style: none; display: grid; gap: 6px; }
#ba-card li { display: flex; gap: 8px; align-items: center; }
#ba-card button { min-height: 36px; padding: 4px 14px; border-radius: var(--ba-radius); border: 1px solid var(--ba-edge-top);
  background: transparent; color: var(--ba-text); cursor: pointer; font: inherit; }
#ba-card button:focus-visible { outline: 2px solid var(--ba-signal); outline-offset: 2px; }
@keyframes ba-in { from { opacity: 0; transform: translateY(-12px); } }
@media (prefers-reduced-motion: reduce) { #ba-hud > * { animation: none; transition: none; } }
@media (max-width: 720px) { #ba-minimap { width: 140px; height: 140px; } #ba-keys { display: none; } }
`;

export function injectHudStyles(doc: Document): HTMLStyleElement {
  const existing = doc.getElementById(HUD_STYLE_ID);
  if (existing instanceof HTMLStyleElement) return existing;
  const style = doc.createElement('style');
  style.id = HUD_STYLE_ID;
  style.textContent = HUD_CSS;
  doc.head.append(style);
  return style;
}
