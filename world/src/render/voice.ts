/**
 * 语音播放器（2026-12-02）。
 *
 * 需求原话：「agent 也可以发语音……按那个空缺的键，播放那个语音实现对话的功能……
 * 只需要有一行小字，这样出现一下就够了……至于放谁的，那肯定是靠近之后选取靠近那一个人放出来」。
 *
 * 所以这个模块只做三件事：
 *   1. 从**当前所有 actor** 里挑出"离玩家最近、且语音还没过期"的那一个；
 *   2. 用 `Audio` 播它的 `url`；
 *   3. 播的时候往字幕条推一行「谁：说了什么」。
 *
 * ───────────────────── 三个刻意的决定 ─────────────────────
 *
 * 1. **不缓存、不预加载、不排队。** 按一次 V 就播一次最近的那条。
 *    需求是"出现一下就够"，做队列/缓存会引入"为什么我按了没反应"的状态机，
 *    而这里根本没有要维护的状态。
 *
 * 2. **同一时刻只播一条。** 新的一次按 V 会先停掉上一条——否则连按会把声音叠在一起，
 *    听起来像卡带。这也符合"多人对话以后再说"的边界。
 *
 * 3. **`Audio` 失败不抛。** 浏览器可能因为自动播放策略拒绝（用户还没交互过页面），
 *    也可能 URL 404。两种情况都只 `console.warn`，绝不让渲染循环崩——
 *    这条与 `agent-bridge` 的"坏帧不崩"是同一条纪律。
 *
 * 为什么不用 `speechSynthesis`：那是 TTS（把文字念出来），而 Agent 发的是**已经合成好的
 * 音频**（`url` 指向 mp3/ogg）。用 TTS 会把"Agent 的声音"变成"浏览器的声音"，音色不对。
 */

import type { ActorState } from '../core/types';

/** 挑"最近的、可播的语音"需要的最小世界读接口（`World` 天然满足）。 */
export interface VoiceSource {
  listActors(): ActorState[];
}

export interface VoicePick {
  id: string;
  name: string;
  url: string;
  text?: string;
  /** 到玩家的水平距离（米）。 */
  dist: number;
}

/**
 * 挑出离玩家最近、且语音未过期的 actor。
 *
 * `now` 是**世界时间（秒）**，不是 `performance.now()`——`Voice.until` 用的是世界时间，
 * 混用两种时钟会让"过期判定"永远错（这是本项目里反复踩过的坑，见 `Bubble.until` 注释）。
 *
 * 纯函数：同样的输入 → 同样的输出（单测靠这条做确定性断言）。
 */
export function pickNearestVoice(
  source: VoiceSource,
  playerPos: readonly [number, number, number],
  worldTime: number,
): VoicePick | null {
  let best: VoicePick | null = null;
  for (const a of source.listActors()) {
    const v = a.voice;
    if (!v || !v.url) continue;
    if (!(v.until > worldTime)) continue; // 已过期
    const dx = a.transform.p[0] - playerPos[0];
    const dz = a.transform.p[2] - playerPos[2];
    const dist = Math.hypot(dx, dz);
    if (!best || dist < best.dist) {
      best = {
        id: a.id,
        name: a.name,
        url: v.url,
        ...(v.text ? { text: v.text } : {}),
        dist,
      };
    }
  }
  return best;
}

/** 播放器：持有当前那条 `Audio`，保证同一时刻只有一条在响。 */
export class VoicePlayer {
  private current: HTMLAudioElement | null = null;
  private currentUrl = '';

  /**
   * 播一条。返回是否真的开始播（`false` = 没有可播的，或浏览器拒绝）。
   *
   * 为什么返回 boolean：调用方（`main.ts`）要据此决定"要不要推那行小字"——
   * 没播出来却推了字幕，会让人以为"它说话了但没声音"，比不推更迷惑。
   */
  play(pick: VoicePick): boolean {
    try {
      // 同一条正在播：重复按 V 不重头播（否则会一直"卡"在开头）。
      if (this.current && this.currentUrl === pick.url && !this.current.paused) return true;
      this.stop();
      const audio = new Audio(pick.url);
      this.current = audio;
      this.currentUrl = pick.url;
      // `play()` 返回 Promise：自动播放被拒时 reject，必须接住，否则是 unhandled rejection。
      void audio.play().catch((err: unknown) => {
        console.warn('[voice] 播放失败（可能是自动播放策略或 URL 不可达）', String(err));
      });
      audio.addEventListener('ended', () => {
        if (this.current === audio) {
          this.current = null;
          this.currentUrl = '';
        }
      });
      return true;
    } catch (err) {
      console.warn('[voice] 创建 Audio 失败', String(err));
      return false;
    }
  }

  stop(): void {
    if (!this.current) return;
    try {
      this.current.pause();
      this.current.currentTime = 0;
    } catch { /* 已卸载 */ }
    this.current = null;
    this.currentUrl = '';
  }

  get playing(): boolean {
    return this.current !== null && !this.current.paused;
  }

  dispose(): void {
    this.stop();
  }
}
