# `interact/` — 交互层（M10）

## 这层管什么

玩家与世界的交互：坐下/起身、推箱子、点角色切焦点。

| 文件 | 职责 |
|---|---|
| `player.ts` | `PlayerController`：把键盘输入 + 座位状态 + 物理控制器粘起来，**唯一**写玩家 transform 的地方 |
| `scene.ts` | 座位标记、道具网格的渲染同步 |
| `bind.ts` | 键盘/鼠标事件绑定 |
| `probe.ts` | 验收探针（`__interactDebug`） |
| `points.ts` | 通用互动点注册表（T-070）：`InteractPoint` + `InteractRegistry`，纯逻辑 |
| `index.ts` | 对外导出 |

## 对外暴露什么

```ts
import { PlayerController } from './interact/player';
```

## 互动点统一框架（T-070，`points.ts`）

后续售货机 / 介绍牌 / 拍照点 / 收集品共用这一层；座位、打招呼、车辆**继续走原路径**，
不要为了统一把这三种搬进来。

```ts
import { InteractRegistry, INTERACT_PRIORITY } from './interact/points';

const registry = new InteractRegistry();
registry.add({
  id: 'vending/coco-park-1', kind: 'vending',
  pos: [-484.5, 0.12, 348.2], radius: 2.2,
  prompt: '买水', priority: INTERACT_PRIORITY.other,
  onUse({ point, pos, source, now }) { /* 投币/出水，不碰 DOM */ },
});
```

接入现有 prompts（**不改 PromptBar**）：

```ts
const point = registry.nearest([heroPos[0], heroPos[1] - CAPSULE_CENTER_HEIGHT, heroPos[2]], 4);
prompts.set('points', point ? { key: 'E', text: point.prompt, priority: point.priority } : null);
// E 键：先让座/车/打招呼处理；都没消费时
if (point) point.onUse({ point, pos: heroFeet, source: 'keyboard', now: performance.now() });
```

规则：

1. **优先级**：上车 30 > 坐下 20 > 打招呼 15 > 其它互动点 10。`nearest()` 先比优先级、
   再比水平距离、最后按注册顺序；不要用纯最近距离，否则 10 优先级的牌子会抢掉上车提示。
2. **距离只看水平面**：y 忽略，`radius` 与 `maxDist` 取较小值。
3. **同 id 覆盖**：重复 `add()` 不新增第二条；不同种类的点可以放在同一位置，由优先级裁决。
4. **`onUse` 不碰 DOM / three / 物理**：动画、音效、背包由调用方在 `ctx` 里做；文案一律由
   PromptBar 用 `textContent` 写。
5. 新任务（T-071–T-074）只往注册表里 `add`，接入监听写接口申请；不要在点位回调里直接
   `window.addEventListener`。

## ⚠️ 谁不该碰这里

- **不要绕过 `PlayerController.step()` 直接调 `controller.update()`**。
  它内部做了"坐着时方向位清零、但仍然喂物理"的门控，
  跳过它会导致"坐着时角色失去贴地/坡度校正"。

## 硬约束（改这里之前必读）

1. **`teleport()` 必须同时设 `setTranslation` 与 `setNextKinematicTranslation`**。
   只设一个会让物理与实体表脱节，表现为"坐下瞬间弹回原地"（实测踩过）。
2. **坐下/起身的吸附在物理步里做，不在事件里做**。
   事件里做会让"坐着"状态与物理位置错开一帧。
3. **`CAPSULE_CENTER_HEIGHT = 0.85`**（= halfHeight 0.55 + radius 0.30）。
   座位高度换算依赖它，改胶囊尺寸必须同步改。
4. **`standFromSeatId` 要在清 `state.seatId` 之前存**。顺序反了会导致
   `step()` 里找不到座位、人原地站起来（实测踩过）。
5. **起身要吸附到座位前方**，不能原地起身 —— 否则人还在座位 1.2m 内，按 E 会立刻又坐下。

## 验收

```bash
node tools/verify-interact.mjs    # 17/17（需 dev server）
```

覆盖：E 坐下/起身 / 重复按 E / 推箱子 / 点角色切焦点 / 焦点缓动 / 座位高亮。
