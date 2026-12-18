/**
 * 网络深圳 · 玩家模型选择界面（紧急需求，2026-11-30）。
 *
 * 为什么要界面而不是快捷键轮换：用户做了多个角色（鲸鱼娘 / DeepSeek 娘 / Gemini 娘 / GPT 娘），
 * 但**只有鲸鱼娘入库**；把"哪些能用、哪些还在制作中"直接摆在界面上，比藏在控制台里诚实。
 *
 * 数据流：
 * - 清单来自 `assets/characters/models.json`（UI 元数据：名字 / 标签 / 备注 / available 提示）；
 * - **真正能不能选由调用方决定**（`onSelect` 里查 `src/assets/registry.ts`，没资产就回失败），
 *   清单里的 `available` 只用来渲染"制作中"的置灰态，不作为安全边界。
 *
 * 纯 DOM、无 three 依赖：便于单测/验收脚本直接调用；样式注入一次，前缀 `mp-` 避免撞车。
 */

export interface ModelOption {
  key: string;
  name: string;
  /** 角标（默认 / 制作中 …）。 */
  tag?: string;
  /** 一行说明（资产来源、进度）。 */
  note?: string;
  /** UI 提示：false 表示置灰不可点。 */
  available?: boolean;
}

export interface ModelPickerOptions {
  models: readonly ModelOption[];
  /** 当前正在使用的模型 key。 */
  current?: string;
  /** 选择回调；返回 false 或抛错视为失败（界面会给出失败提示并保持打开）。 */
  onSelect: (key: string) => boolean | void | Promise<boolean | void>;
  /** 面板挂载点，默认 document.body。 */
  host?: HTMLElement;
  /** 开关快捷键（默认 K；传空字符串关闭）。 */
  openKey?: string;
  /** 面板副标题（默认是通用说明）。 */
  hint?: string;
}

export interface ModelPickerState {
  open: boolean;
  current: string | null;
  busy: string | null;
  error: string | null;
}

export interface ModelPickerHandle {
  open(): void;
  close(): void;
  toggle(): void;
  dispose(): void;
  /** 外部切换成功后同步"使用中"标记。 */
  setCurrent(key: string): void;
  /** 换清单（例如资产下载完再刷新）。 */
  setModels(models: readonly ModelOption[]): void;
  readonly state: ModelPickerState;
}

const STYLE_ID = 'aio-model-picker-style';

const CSS = `
.mp-backdrop { position: fixed; inset: 0; z-index: 60; display: none; align-items: center; justify-content: center;
  background: rgba(8, 14, 20, 0.62); backdrop-filter: blur(2px) }
.mp-backdrop[data-open="true"] { display: flex }
.mp-panel { width: min(680px, calc(100vw - 40px)); max-height: min(74vh, 640px); display: flex; flex-direction: column;
  border-radius: 16px; border: 1px solid rgba(174, 200, 197, 0.28); overflow: hidden;
  background: linear-gradient(180deg, #16232c 0%, #101a22 100%); color: #eef3f2;
  box-shadow: 0 24px 70px rgba(0, 0, 0, 0.5); font-family: "Microsoft YaHei", system-ui, sans-serif }
.mp-head { padding: 16px 18px 10px }
.mp-title { margin: 0; font-size: 17px; font-weight: 650 }
.mp-sub { margin: 6px 0 0; font-size: 12.5px; color: #9fb6bb }
.mp-close { position: absolute; top: 10px; right: 12px; width: 32px; height: 32px; border-radius: 9px;
  border: 1px solid rgba(174, 200, 197, 0.28); background: #1b2b34; color: #cfe0e2; font-size: 16px; cursor: pointer }
.mp-close:hover { background: #243941 }
.mp-grid { padding: 6px 18px 12px; overflow-y: auto; display: grid; gap: 10px;
  grid-template-columns: repeat(auto-fill, minmax(196px, 1fr)) }
.mp-card { position: relative; text-align: left; padding: 12px 13px; border-radius: 12px; cursor: pointer;
  border: 1px solid rgba(174, 200, 197, 0.22); background: #182831; color: inherit; font: inherit;
  transition: border-color .12s, background .12s, transform .12s }
.mp-card:hover:not(:disabled) { border-color: #7fc6b8; background: #1e3139; transform: translateY(-1px) }
.mp-card:focus-visible { outline: 2px solid #8fd3c4; outline-offset: 2px }
.mp-card[data-current="true"] { border-color: #f2dfb6; background: #23313a }
.mp-card:disabled { cursor: not-allowed; opacity: 0.55 }
.mp-card[data-busy="true"] { cursor: progress }
.mp-name { font-size: 15px; font-weight: 650; display: flex; align-items: center; gap: 7px; flex-wrap: wrap }
.mp-tag { font-size: 11px; padding: 1.5px 7px; border-radius: 999px; background: #2c4550; color: #cfe0e2;
  white-space: nowrap; flex: 0 0 auto }
.mp-card[data-current="true"] .mp-tag { background: #f2dfb6; color: #122027 }
.mp-note { margin-top: 6px; font-size: 12px; line-height: 1.45; color: #93a9ae }
.mp-status { min-height: 18px; padding: 0 18px 14px; font-size: 12.5px; color: #f2dfb6 }
.mp-status[data-error="true"] { color: #ff9d8a }
.mp-trigger { position: fixed; right: 18px; bottom: 64px; z-index: 55; padding: 9px 13px; border-radius: 10px;
  border: 1px solid rgba(174, 200, 197, 0.3); background: rgba(18, 32, 39, 0.88); color: #dcebea;
  font-family: "Microsoft YaHei", system-ui, sans-serif; font-size: 13px; cursor: pointer }
.mp-trigger:hover { background: rgba(32, 55, 64, 0.95) }
.mp-trigger kbd { font: inherit; font-size: 11.5px; padding: 0 4px; border-radius: 4px; background: #2c4550 }
@media (max-width: 620px) {
  .mp-panel { width: calc(100vw - 20px); max-height: 78vh }
  .mp-grid { grid-template-columns: 1fr 1fr; padding: 4px 12px 10px }
  .mp-trigger { bottom: 128px; right: 12px }
}
`;

function injectStyle(): void {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  document.head.appendChild(style);
}

export function mountModelPicker(options: ModelPickerOptions): ModelPickerHandle {
  injectStyle();
  const host = options.host ?? document.body;
  const openKey = (options.openKey ?? 'k').toLowerCase();

  const state: ModelPickerState = {
    open: false,
    current: options.current ?? null,
    busy: null,
    error: null,
  };
  let models: readonly ModelOption[] = options.models;

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'mp-trigger';
  trigger.id = 'aio-model-trigger';
  trigger.innerHTML = `模型选择${openKey ? ` <kbd>${openKey.toUpperCase()}</kbd>` : ''}`;
  trigger.setAttribute('aria-haspopup', 'dialog');
  trigger.setAttribute('aria-expanded', 'false');

  const backdrop = document.createElement('div');
  backdrop.className = 'mp-backdrop';
  backdrop.dataset['open'] = 'false';

  const panel = document.createElement('div');
  panel.className = 'mp-panel';
  panel.id = 'aio-model-picker';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'true');
  panel.setAttribute('aria-labelledby', 'aio-model-picker-title');
  panel.style.position = 'relative';

  const head = document.createElement('div');
  head.className = 'mp-head';
  head.innerHTML = '<h2 class="mp-title" id="aio-model-picker-title">选择你的形象</h2>'
    + `<p class="mp-sub">${escapeHtml(options.hint
      ?? '在网络深圳里用哪个角色走动。带「制作中」的是还没入库的模型，点不了。')}</p>`;

  const closeButton = document.createElement('button');
  closeButton.type = 'button';
  closeButton.className = 'mp-close';
  closeButton.id = 'aio-model-close';
  closeButton.setAttribute('aria-label', '关闭');
  closeButton.textContent = '×';

  const grid = document.createElement('div');
  grid.className = 'mp-grid';
  grid.id = 'aio-model-grid';

  const status = document.createElement('div');
  status.className = 'mp-status';
  status.id = 'aio-model-status';
  status.setAttribute('role', 'status');

  panel.append(head, closeButton, grid, status);
  backdrop.append(panel);
  host.append(trigger, backdrop);

  const render = (): void => {
    grid.textContent = '';
    for (const model of models) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'mp-card';
      card.dataset['model'] = model.key;
      card.dataset['current'] = String(state.current === model.key);
      card.dataset['busy'] = String(state.busy === model.key);
      card.disabled = model.available === false || state.busy !== null;
      const isCurrent = state.current === model.key;
      const tag = isCurrent ? '使用中' : model.tag;
      card.innerHTML = `<span class="mp-name">${escapeHtml(model.name)}${tag ? `<span class="mp-tag">${escapeHtml(tag)}</span>` : ''}</span>`
        + (model.note ? `<span class="mp-note">${escapeHtml(model.note)}</span>` : '');
      card.setAttribute('aria-pressed', String(isCurrent));
      card.addEventListener('click', () => void choose(model));
      grid.appendChild(card);
    }
    status.dataset['error'] = String(Boolean(state.error));
    status.textContent = state.error ?? (state.busy ? '正在加载模型…' : '');
  };

  const choose = async (model: ModelOption): Promise<void> => {
    if (model.available === false || state.busy) return;
    if (state.current === model.key) {
      state.error = null;
      render();
      return;
    }
    state.busy = model.key;
    state.error = null;
    render();
    try {
      const result = await options.onSelect(model.key);
      if (result === false) {
        state.error = `「${model.name}」暂时不可用（资产未入库或加载失败）`;
        state.busy = null;
        render();
        return;
      }
      state.current = model.key;
      state.busy = null;
      render();
      close();
    } catch (error) {
      state.error = `「${model.name}」加载失败：${String((error as Error)?.message ?? error).slice(0, 90)}`;
      state.busy = null;
      render();
    }
  };

  const open = (): void => {
    if (state.open) return;
    state.open = true;
    state.error = null;
    render();
    backdrop.dataset['open'] = 'true';
    trigger.setAttribute('aria-expanded', 'true');
    (grid.querySelector('.mp-card:not([disabled])') as HTMLElement | null)?.focus();
  };

  const close = (): void => {
    if (!state.open) return;
    state.open = false;
    backdrop.dataset['open'] = 'false';
    trigger.setAttribute('aria-expanded', 'false');
    trigger.focus();
  };

  const toggle = (): void => (state.open ? close() : open());

  const onKeyDown = (event: KeyboardEvent): void => {
    const target = event.target as HTMLElement | null;
    const typing = Boolean(target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable));
    if (typing) return;
    if (openKey && event.key.toLowerCase() === openKey) {
      event.preventDefault();
      toggle();
      return;
    }
    if (event.key === 'Escape' && state.open) {
      event.preventDefault();
      close();
    }
  };

  const onBackdropClick = (event: MouseEvent): void => {
    if (event.target === backdrop) close();
  };

  trigger.addEventListener('click', toggle);
  closeButton.addEventListener('click', close);
  backdrop.addEventListener('click', onBackdropClick);
  window.addEventListener('keydown', onKeyDown, true);
  render();

  return {
    open,
    close,
    toggle,
    dispose(): void {
      window.removeEventListener('keydown', onKeyDown, true);
      backdrop.removeEventListener('click', onBackdropClick);
      trigger.remove();
      backdrop.remove();
      document.getElementById(STYLE_ID)?.remove();
    },
    setCurrent(key: string): void {
      state.current = key;
      render();
    },
    setModels(next: readonly ModelOption[]): void {
      models = next;
      render();
    },
    state,
  };
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, char => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as Record<string, string>
  )[char] ?? char);
}