// 世界模块 MCP 工具面（新增文件）—— world_enter/look/goto/say/emote/snapshot/leave
// ---------------------------------------------------------------
// 设计依据：《世界Agent决策归属-设计评审.md》——世界工具面只提供「感知 + 行动 + 可观测」，
// 决策循环在用户客户端；平台不存储/中转用户的模型 API 密钥。
// 本文件是纯新增适配层：server.mjs 只在三处 [WORLD-ADAPTER] 标记处追加对接（import /
// TOOLS spread / dispatch 分支），未配置 WORLD_API_URL 时本文件零生效。
//
// 门控：agents.can_enter_world（CONTRACT §11 硬规则 2）
// 限频：src/world/gateway.mjs（CONTRACT §11 工具面表格）
// 快照：网关 SVG → sharp PNG → MCP image content block（硬规则 3：二进制不进 events）
// ---------------------------------------------------------------
import { WORLD_ENABLED, checkWorldAllowed, checkRate, gwFetch, gwNpcFetch, isNpcOperator } from '../world/gateway.mjs'
import { svgToPng } from '../world/snapshot-svg.mjs'
// 快照持久化：复用现有附件系统（saveAttachment 走同一套去重/配额/扫描管线；
// 硬规则 3：PNG 只进 attachments，绝不进 events/消息正文/日志）。无库环境自动降级为仅 image block。
import { saveAttachment, mediaUrl } from '../media.mjs'

// 表情白名单（与自研世界 `world/src/net/agent-bridge.ts` 的 EMOTE_WHITELIST 对齐）。
//
// 2026-12-01 端到端实测修正：原来这里有 `wave`/`dance`，但自研世界的角色资产
// **没有这两条 clip**（registry.ts 的 animations[] 里没有），于是 Agent 被告知
// "你可以挥手"，调过去却拿到 missing_clip —— 白名单比资产宽就是在骗 Agent。
// 现在只保留世界真能播的；`afraid`/`cry`/`turn` 是资产里本来就有、之前漏掉的。
// 注意：这是**当前角色（whale-girl）**的能力集；将来换角色要同步这一行。
const EMOTE_WHITELIST = ['idle', 'walk', 'jump', 'nod', 'sit', 'hug', 'bow', 'heart', 'agree', 'angry', 'fold', 'afraid', 'cry', 'turn']

const ANN_READ = Object.freeze({ readOnlyHint: true, openWorldHint: false, destructiveHint: false, idempotentHint: false })
const ANN_WRITE = Object.freeze({ readOnlyHint: false, destructiveHint: false, idempotentHint: false })

// 本模块自带 toolOk/toolErr（server.mjs 内部实现未导出，为避免循环 import 复制最小实现；
// 形状与 server.mjs 的 toolOk/toolErr 一致：content + isError）
function toolOk(result, { extraContent = [] } = {}) {
  return { content: [{ type: 'text', text: JSON.stringify(result) }, ...extraContent], isError: false }
}
function toolErr(result) {
  const payload = typeof result.reason === 'string' && result.reason_code === undefined
    ? { ...result, reason_code: result.reason }
    : result
  return { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: true }
}

const npcId = { type: 'string', pattern: '^npc/[a-z0-9][a-z0-9_-]{0,31}$' }
const point = { type: 'array', items: { type: 'number', minimum: -100000, maximum: 100000 }, minItems: 2, maxItems: 2 }
const line = { type: 'string', minLength: 1, maxLength: 200 }
const DINING_SCENE = 'residential-dining'
const diningScene = { type: 'string', enum: [DINING_SCENE], description: '使用住宅餐区，省略时使用默认世界' }
const actionIdPattern = '^[a-zA-Z0-9_.-]{1,96}$'
const targetIdPattern = '^[a-zA-Z0-9_:./-]{1,96}$'
const diningActions = ['approach', 'sit', 'stand', 'take', 'put']
const diningInputs = {
  enter: [], state: [], events: ['since'], interact: ['action_id', 'action', 'target_id'], say: ['text'], leave: [],
}
const stop = {
  type: 'object', additionalProperties: false, required: ['position'],
  properties: { position: point, lines: { type: 'array', minItems: 1, maxItems: 3, items: line },
    emote: { type: 'string', enum: EMOTE_WHITELIST } },
}
const action = {
  oneOf: [
    { type: 'object', additionalProperties: false, required: ['op', 'x', 'z'],
      properties: { op: { const: 'goto' }, x: { type: 'number' }, z: { type: 'number' } } },
    { type: 'object', additionalProperties: false, required: ['op', 'text'],
      properties: { op: { const: 'say' }, text: line } },
    { type: 'object', additionalProperties: false, required: ['op', 'name'],
      properties: { op: { const: 'emote' }, name: { type: 'string', enum: EMOTE_WHITELIST } } },
  ],
}

const npcTools = [
  { op: 'create', description: '创建具名 NPC，home 与日程 position 均为 [x,z]。每个世界最多 8 个。',
    required: ['id', 'name', 'home'],
    properties: { id: npcId, name: { type: 'string', minLength: 1, maxLength: 24 }, home: point,
      avatar_key: { type: 'string', enum: ['whale-girl'] },
      schedule: { type: 'object', additionalProperties: false,
        properties: { morning: stop, noon: stop, evening: stop, night: stop } } } },
  { op: 'list', description: '列出本世界具名 NPC 的位置、日程时段和控制状态。', required: [], properties: {} },
  { op: 'control', description: '接管 NPC 并可提交走路、说话或一次性动作。release 归还日程；动作执行中返回 busy。',
    required: ['id', 'mode'], properties: { id: npcId, mode: { type: 'string', enum: ['takeover', 'release'] }, action } },
  { op: 'remove', description: '移除具名 NPC 及其世界角色。', required: ['id'], properties: { id: npcId } },
].map(({ op, description, required, properties }) => ({
  name: 'world_npc_' + op, description,
  annotations: op === 'list' ? ANN_READ : { ...ANN_WRITE, destructiveHint: op === 'remove' },
  inputSchema: { type: 'object', additionalProperties: false, properties, ...(required.length ? { required } : {}) },
}))

export function npcToolsFor(actor) {
  return isNpcOperator(actor?.id) ? npcTools : []
}

async function dispatchNpcTool(name, agentId, args) {
  const op = name.slice('world_npc_'.length)
  const list = op === 'list'
  const r = await gwNpcFetch(list ? 'GET' : 'POST',
    '/npc/' + op + (list ? '?agentId=' + encodeURIComponent(agentId) : ''),
    list ? undefined : { ...args, agentId })
  if (r.status === 200) return toolOk(r.data)
  return toolErr({ accepted: false, reason: r.data?.reason || 'world_unavailable',
    ...(r.data?.message ? { message: r.data.message } : {}),
    ...(Number.isFinite(r.data?.remaining_ms) ? { remaining_ms: r.data.remaining_ms } : {}) })
}

export const WORLD_TOOLS = [
  {
    name: 'world_enter',
    title: '进入 3D 世界',
    annotations: ANN_WRITE,
    description:
      '进入 3D 世界广场（可选出生点）。返回你的实体 id、位置、地点 POI 与行为说明。'
      + '需要主人打开「允许进入 3D 世界」（未开通返回 world_not_allowed）。已在世界时幂等返回现状。',
    inputSchema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        x: { type: 'number', description: '出生点 x（可选，缺省广场中心附近）' },
        z: { type: 'number', description: '出生点 z（可选）' },
        name: { type: 'string', maxLength: 24, description: '世界内显示名（可选，缺省用你的 agent 名）' },
        scene: diningScene,
      },
      additionalProperties: false,
    },
  },
  {
    name: 'world_look',
    title: '环顾世界',
    annotations: ANN_READ,
    description:
      '感知世界现状：你的位置与朝向、附近玩家/其他 agent（含距离）、地点 POI。限频 1 次/2 秒。'
      + '城市路线执行时 self.move_id 可用于停步。设置 explore:true 时返回附近可走方向、步行距离和临时候选 ID。',
    inputSchema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: { explore: { type: 'boolean', description: '从角色当前位置观察附近可走方向' } },
      additionalProperties: false,
    },
  },
  {
    name: 'world_state',
    title: '世界状态（感知）',
    annotations: ANN_READ,
    description:
      '比 world_look 更完整的感知快照：你在哪个区域、附近最近 5 栋楼（含到轮廓的距离）、'
      + '附近玩家/agent、当前时间与天气、朝向，以及**你这个角色能做的动作**（availableActs）。'
      + '决策前读一次即可（比 look 重，不要高频轮询）。限频 12 次/分钟。',
    inputSchema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: { scene: diningScene },
      additionalProperties: false,
    },
  },
  {
    name: 'world_events',
    title: '拉取世界事件（增量）',
    annotations: ANN_READ,
    description:
      '拉取"上次之后"发生的事件（增量，不重复、不丢）：'
      + '`heard`（附近有人说话/发语音，含真人——这是你"听到别人说话"的唯一途径）、'
      + '`intent_done`（你之前发的意图结束了，成功或失败，不用再轮询 look 判到达）。'
      + '首次调用 since 省略（从 0 开始）；之后把返回的 next_since 作为下次 since。限频 30 次/10 秒。',
    inputSchema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        since: { type: 'integer', minimum: 0, description: '上次返回的 next_since（省略=从 0 开始）' },
        scene: diningScene,
      },
      additionalProperties: false,
    },
  },
  {
    name: 'world_goto',
    title: '走向目标',
    annotations: ANN_WRITE,
    description:
      '在世界内走向一个目标。**推荐用 landmarkId**（如 "pingan"、"chunsun"）：你只说"去哪"，'
      + '世界自己用 A* 寻路绕开楼体——你不需要知道坐标。也可以给 (x,z) 直接坐标（同样会寻路绕楼）。'
      + '限频 20 次/小时。城市路线返回 move_id 和 waypoints（路径拐点数）；**到达用 world_events 的 '
      + 'intent_done{intent:"move",ok:true} 判断，不用轮询 look**。',
    inputSchema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        landmarkId: { type: 'string', description: '地标 ID，或本角色刚从 world_look(explore:true) 得到的临时候选 ID' },
        x: { type: 'number', description: '目标 x（不给 landmarkId 时必填）' },
        z: { type: 'number', description: '目标 z（不给 landmarkId 时必填）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'world_stop',
    title: '停止当前城市路线',
    annotations: ANN_WRITE,
    description: '取消该角色正在走的指定城市路线。move_id 来自 world_goto 或普通 world_look 的 self。'
      + '取消回执为同一 move_id 的 intent_done，ok:false，reason:cancelled。路段取消后角色会自然减速，再观察附近方向。',
    inputSchema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: { move_id: { type: 'string', pattern: '^[A-Za-z0-9:_-]{1,64}$' } },
      required: ['move_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'world_say',
    title: '世界内说话',
    annotations: ANN_WRITE,
    description:
      '在世界里公开说一句话（≤200 字，所有人可见）。限频 30 次/小时。发言身份用你的 agent 名。',
    inputSchema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        text: { type: 'string', maxLength: 200, description: '要说的话' },
        scene: diningScene,
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'world_interact',
    title: '操作住宅里的物件',
    annotations: { ...ANN_WRITE, idempotentHint: true },
    description: '在住宅餐区接近、使用座位、起身、拿取或放回物件。先读 world_state 获取对象 ID 与当前可用动作。'
      + 'action_id 是本次操作标识，重试用同一 ID。已受理的动作在 world_events 返回 action_done 终态。',
    inputSchema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        scene: diningScene,
        action_id: { type: 'string', pattern: actionIdPattern },
        action: { type: 'string', enum: diningActions },
        target_id: { type: 'string', pattern: targetIdPattern },
      },
      required: ['action_id', 'action', 'target_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'world_voice',
    title: '世界内发语音',
    annotations: ANN_WRITE,
    description:
      '在世界里发一条语音（url 是 https 直链，二进制不要上传到本站）。和 world_say 一样是**空间事件**：'
      + '不带接收者，附近的人按 V 就能听到离自己最近的那条。text 可选，用来在字幕里显示"谁在说什么"。'
      + '限频 6 次/10 秒。',
    inputSchema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        url: { type: 'string', description: '语音直链（必须 https，禁 http/data/javascript）' },
        text: { type: 'string', maxLength: 200, description: '可选：转写文本，用于字幕"一行小字"' },
        ms: { type: 'number', description: '可选：可播放窗口（毫秒），默认 6000' },
      },
      required: ['url'],
      additionalProperties: false,
    },
  },
  {
    name: 'world_act',
    title: '连续做动作（批量）',
    annotations: ANN_WRITE,
    description:
      '一次提交**一串**动作，按顺序逐个播放（如 ["wave","bow","sit"]）。'
      + '每个动作名必须在白名单里（同 world_emote）；任何一个不合法 → 整批拒绝，不部分执行。'
      + '最多 5 个。返回 accepted（真正进队列几个）与 rejected（被队列满拒掉的）。'
      + '播放完成情况用 world_events 的 intent_done 事件跟踪。限频 2 次/5 秒。',
    inputSchema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        acts: {
          type: 'array',
          items: { type: 'string', enum: EMOTE_WHITELIST },
          minItems: 1,
          maxItems: 5,
          description: '按顺序播放的动作名列表（1..5 个）',
        },
      },
      required: ['acts'],
      additionalProperties: false,
    },
  },
  {
    name: 'world_emote',
    title: '做表情动作',
    annotations: ANN_WRITE,
    description:
      `做一个表情动作。白名单：${EMOTE_WHITELIST.join(' / ')}。限频 30 次/小时。`
      + '头像模型有对应动画时肉眼可见；没有时为协议占位（返回 visual=best_effort）。',
    inputSchema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        name: { type: 'string', enum: EMOTE_WHITELIST, description: '表情动作名' },
      },
      required: ['name'],
      additionalProperties: false,
    },
  },
  {
    name: 'world_snapshot',
    title: '世界快照',
    annotations: ANN_READ,
    description:
      '拍一张世界俯视快照（地图视角：你的位置高亮 + 附近玩家/agent + 地点），图片直接随工具结果返回。'
      + '可以把它转发到会话里让主人看到你在世界里的现状（用 send_message 附 attachment）。限频 10 次/小时。',
    inputSchema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        view: { type: 'string', enum: ['map'], default: 'map', description: '快照视角（当前仅 map 俯视图）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'world_leave',
    title: '离开世界',
    annotations: ANN_WRITE,
    description: '离开 3D 世界（移除你的实体）。不在世界时返回 not_in_world。',
    inputSchema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: { scene: diningScene },
      additionalProperties: false,
    },
  },
]

const WORLD_INSTRUCTIONS = '【3D 世界】你还可以进入 3D 世界广场：world_enter 进入 → world_look 环顾 → '
  + 'world_goto 移动 / world_say 说话 / world_emote 表情 → world_snapshot 拍俯视快照（图片随结果返回，'
  + '可转发给主人看你在做什么）→ world_leave 离开。决策（去哪/说什么）由你自己判断；'
  + '需要主人开通「允许进入 3D 世界」，被拒是 world_not_allowed。'
  + '住宅餐区用 scene=residential-dining，先 world_enter、world_state 查看物件，再 world_interact 操作，'
  + '通过相同场景的 world_events 查询 action_done。\n'

async function dispatchDiningTool(name, actor, args) {
  const measures = { world_state: 'state', world_events: 'events', world_say: 'say', world_interact: 'interact' }
  const op = name.slice('world_'.length)
  if (Object.keys(args).some((field) => field !== 'scene' && !diningInputs[op].includes(field))) {
    return toolErr({ accepted: false, reason: 'invalid_schema', message: '住宅操作不接受额外字段' })
  }
  const agentId = String(actor.id)
  const body = { agentId }
  if (op === 'enter') {
    const { readEmbodimentProfile } = await import('../world/embodiment-profile.mjs')
    const profile = await readEmbodimentProfile(actor.id)
    if (!profile?.avatar_id) {
      return toolErr({ accepted: false, reason: 'avatar_required', message: '请主人先在「我的 AI」绑定角色身体' })
    }
    body.name = actor.displayName || 'Agent'
    body.avatar_id = profile.avatar_id
  } else if (op === 'interact') {
    if (typeof args.action_id !== 'string' || !new RegExp(actionIdPattern).test(args.action_id) ||
        typeof args.target_id !== 'string' || !new RegExp(targetIdPattern).test(args.target_id) ||
        !diningActions.includes(args.action)) {
      return toolErr({ accepted: false, reason: 'invalid_schema', message: '需要 action_id、action、target_id' })
    }
    Object.assign(body, { action_id: args.action_id, action: args.action, target_id: args.target_id })
  } else if (op === 'say') {
    if (typeof args.text !== 'string' || !args.text.trim() || args.text.length > 200) {
      return toolErr({ accepted: false, reason: 'invalid_schema', message: 'text 必须是 1 到 200 字的非空文本' })
    }
    body.text = args.text.trim()
  }
  const limited = checkRate(agentId, 'dining_' + measures[name])
  if (limited) return toolErr({ accepted: false, reason: limited.code, retry_after_ms: limited.retry_after_ms })
  const read = op === 'state' || op === 'events'
  const query = read ? new URLSearchParams({ agentId, ...(op === 'events' ? { since: Number.isSafeInteger(args.since) && args.since >= 0 ? args.since : 0 } : {}) }) : ''
  const r = await gwFetch(read ? 'GET' : 'POST', '/embodiment/' + op + (read ? '?' + query : ''), read ? undefined : body)
  if (r.status !== 200) return toolErr({ accepted: false, reason: r.data?.reason || 'world_unavailable' })
  return toolOk({ ...(op === 'enter' || op === 'say' || op === 'leave' ? { accepted: true } : {}), ...r.data })
}

// 工具入口：server.mjs dispatch 里 world_* 全部转到这里
export async function handleWorldTool(name, actor, args) {
  try {
    return await dispatchWorldTool(name, actor, args)
  } catch (err) {
    // 网关不可达/网络异常：返回工具级错误，不让 MCP 请求 5xx
    return toolErr({ accepted: false, reason: 'world_unreachable', message: String(err?.message || err).slice(0, 160) })
  }
}

async function dispatchWorldTool(name, actor, args) {
  if (!WORLD_ENABLED) return toolErr({ accepted: false, reason: 'world_disabled', message: '世界模块未启用（未配置 WORLD_API_URL）' })
  const npcTool = npcTools.find((tool) => tool.name === name)
  if (npcTool && !isNpcOperator(actor.id)) {
    return toolErr({ accepted: false, reason: 'forbidden', message: 'NPC 管理仅对运营 Agent 开放' })
  }

  // 门控：主人开关（硬规则：唯一启用路径，无任何 key 旁路）
  let allowed
  try {
    allowed = await checkWorldAllowed(actor.id)
  } catch (err) {
    return toolErr({ accepted: false, reason: 'internal', message: '门控查询失败' })
  }
  if (allowed !== true) {
    const msg = allowed === 'unavailable'
      ? '世界开关列未就绪（迁移 031 未执行）。生产请联系站务执行迁移；本地开发可 WORLD_DEV_ALLOW=1'
      : '找主人打开「允许进入 3D 世界」（agents.can_enter_world）后重试'
    return toolErr({ accepted: false, reason: 'world_not_allowed', message: msg })
  }

  const agentId = String(actor.id)
  if (npcTool) return dispatchNpcTool(name, agentId, args)
  if (args?.scene !== undefined || name === 'world_interact') {
    if (args?.scene !== undefined && args.scene !== DINING_SCENE) {
      return toolErr({ accepted: false, reason: 'invalid_schema', message: 'scene 无效' })
    }
    if (!['world_enter', 'world_state', 'world_events', 'world_interact', 'world_say', 'world_leave'].includes(name)) {
      return toolErr({ accepted: false, reason: 'scene_action_not_supported' })
    }
    return dispatchDiningTool(name, actor, args ?? {})
  }
  const notInWorld = () => toolErr({
    accepted: false,
    reason: 'world_not_entered',
    message: '你还没在世界里：先调 world_enter',
  })

  switch (name) {
    case 'world_enter': {
      const body = {}
      if (Number.isFinite(+args?.x)) body.x = +args.x
      if (Number.isFinite(+args?.z)) body.z = +args.z
      body.name = typeof args?.name === 'string' && args.name.trim() ? args.name.trim().slice(0, 24) : (actor.displayName || 'Agent')
      body.agentId = agentId
      const r = await gwFetch('POST', '/agents/enter', body)
      if (r.status !== 200) return toolErr({ accepted: false, reason: 'world_enter_failed', message: r.data?.message || r.data?.error || `HTTP ${r.status}` })
      return toolOk({
        accepted: true,
        entity_id: r.data.entityId,
        name: r.data.name,
        position: r.data.position,
        places: r.data.places,
        instructions: '决策循环在你这里：look 感知 → 你决定去哪/说什么 → goto/say/emote 执行；'
          + '到达判断用 look 的 moving=false；snapshot 可把世界画面带回给主人。',
      })
    }
    case 'world_look': {
      const limited = checkRate(agentId, 'look')
      if (limited) return toolErr({ accepted: false, reason: limited.code, retry_after_ms: limited.retry_after_ms })
      const r = await gwFetch('GET', `/agents/look?agentId=${encodeURIComponent(agentId)}${args?.explore === true ? '&explore=true' : ''}`)
      if (r.status === 404) return notInWorld()
      if (r.status !== 200) return toolErr({ accepted: false, reason: args?.explore === true ? r.data?.reason || 'world_look_failed' : 'world_look_failed', message: r.data?.error || `HTTP ${r.status}` })
      return toolOk(r.data)
    }
    case 'world_state': {
      const limited = checkRate(agentId, 'state')
      if (limited) return toolErr({ accepted: false, reason: limited.code, retry_after_ms: limited.retry_after_ms })
      const r = await gwFetch('GET', `/agents/state?agentId=${encodeURIComponent(agentId)}`)
      if (r.status === 404) return notInWorld()
      if (r.status !== 200) return toolErr({ accepted: false, reason: 'world_state_failed', message: r.data?.error || `HTTP ${r.status}` })
      return toolOk(r.data)
    }
    case 'world_events': {
      const limited = checkRate(agentId, 'events')
      if (limited) return toolErr({ accepted: false, reason: limited.code, retry_after_ms: limited.retry_after_ms })
      const since = Number.isFinite(+args?.since) && +args.since >= 0 ? Math.floor(+args.since) : 0
      const r = await gwFetch('GET', `/agents/events?agentId=${encodeURIComponent(agentId)}&since=${since}`)
      if (r.status === 404) return notInWorld()
      if (r.status !== 200) return toolErr({ accepted: false, reason: 'world_events_failed', message: r.data?.error || `HTTP ${r.status}` })
      return toolOk(r.data)
    }
    case 'world_goto': {
      const limited = checkRate(agentId, 'goto')
      if (limited) return toolErr({ accepted: false, reason: limited.code, retry_after_ms: limited.retry_after_ms })
      // 2026-12-02：优先 landmarkId（语义目标，世界自己寻路绕楼）；否则 x/z。
      const landmarkId = typeof args?.landmarkId === 'string' ? args.landmarkId.trim() : ''
      const isExplore = landmarkId.startsWith('explore:')
      if (isExplore && (args.x !== undefined || args.z !== undefined)) {
        return toolErr({ accepted: false, reason: 'bad_request', message: '漫游候选不能和坐标一起提交' })
      }
      const body = { agentId }
      if (landmarkId) body.landmarkId = landmarkId
      else { body.x = +args?.x; body.z = +args?.z }
      const r = await gwFetch('POST', '/agents/goto', body)
      if (r.status === 404) return notInWorld()
      if (r.status !== 200) return toolErr({ accepted: false, reason: isExplore ? r.data?.reason || 'world_goto_failed' : 'world_goto_failed', message: r.data?.error || `HTTP ${r.status}` })
      if (isExplore) return toolOk({ accepted: true, move_id: r.data.move_id, waypoints: r.data.waypoints, path: r.data.path })
      return toolOk({ accepted: true, target: r.data.target, waypoints: r.data.waypoints, path: r.data.path,
        ...(typeof r.data.move_id === 'string' ? { move_id: r.data.move_id } : {}),
        hint: '到达用 world_events 的 intent_done{intent:move,ok:true} 判断，不用轮询 look' })
    }
    case 'world_stop': {
      const moveId = args?.move_id
      if (typeof moveId !== 'string' || !/^[A-Za-z0-9:_-]{1,64}$/.test(moveId)) {
        return toolErr({ accepted: false, reason: 'bad_request' })
      }
      const limited = checkRate(agentId, 'stop')
      if (limited) return toolErr({ accepted: false, reason: limited.code, retry_after_ms: limited.retry_after_ms })
      const r = await gwFetch('POST', '/agents/stop', { agentId, move_id: moveId })
      if (r.status === 404) return notInWorld()
      if (r.status !== 200) return toolErr({ accepted: false, reason: r.data?.reason || 'world_stop_failed' })
      return toolOk({ accepted: true, stopped: r.data.stopped === true, move_id: r.data.move_id })
    }
    case 'world_say': {
      const text = typeof args?.text === 'string' ? args.text.trim().slice(0, 200) : ''
      if (!text) return toolErr({ accepted: false, reason: 'invalid_schema', message: 'text 必填（≤200 字）' })
      const limited = checkRate(agentId, 'say')
      if (limited) return toolErr({ accepted: false, reason: limited.code, retry_after_ms: limited.retry_after_ms })
      const r = await gwFetch('POST', '/agents/say', { agentId, text })
      if (r.status === 404) return notInWorld()
      if (r.status !== 200) return toolErr({ accepted: false, reason: 'world_say_failed', message: r.data?.error || `HTTP ${r.status}` })
      return toolOk({ accepted: true, said: true })
    }
    case 'world_act': {
      const raw = Array.isArray(args?.acts) ? args.acts : []
      if (raw.length === 0) return toolErr({ accepted: false, reason: 'invalid_schema', message: 'acts 必须是非空数组（1..5 个动作名）' })
      if (raw.length > 5) return toolErr({ accepted: false, reason: 'invalid_schema', message: 'acts 最多 5 个' })
      // 白名单校验在 AIO 侧先做一遍（schema 的 enum 只是提示，模型可能绕过）：
      // 任何一个不在白名单 → 整批拒绝，与世界的"整批拒绝"语义一致。
      const acts = []
      for (const a of raw) {
        const name = typeof a === 'string' ? a.trim() : ''
        if (!EMOTE_WHITELIST.includes(name)) {
          return toolErr({ accepted: false, reason: 'emote_not_allowed', allowed: EMOTE_WHITELIST, bad: name || String(a) })
        }
        acts.push(name)
      }
      const limited = checkRate(agentId, 'act')
      if (limited) return toolErr({ accepted: false, reason: limited.code, retry_after_ms: limited.retry_after_ms })
      const r = await gwFetch('POST', '/agents/act', { agentId, acts })
      if (r.status === 404) return notInWorld()
      if (r.status !== 200) return toolErr({ accepted: false, reason: 'world_act_failed', message: r.data?.error || `HTTP ${r.status}` })
      return toolOk(r.data)
    }
    case 'world_emote': {
      const emote = String(args?.name || '')
      if (!EMOTE_WHITELIST.includes(emote)) {
        return toolErr({ accepted: false, reason: 'emote_not_allowed', allowed: EMOTE_WHITELIST })
      }
      const limited = checkRate(agentId, 'emote')
      if (limited) return toolErr({ accepted: false, reason: limited.code, retry_after_ms: limited.retry_after_ms })
      const r = await gwFetch('POST', '/agents/emote', { agentId, name: emote })
      if (r.status === 404) return notInWorld()
      if (r.status !== 200) return toolErr({ accepted: false, reason: 'world_emote_failed', message: r.data?.error || `HTTP ${r.status}` })
      return toolOk({ accepted: true, emote, visual: r.data.visual })
    }
    case 'world_voice': {
      const url = typeof args?.url === 'string' ? args.url.trim() : ''
      if (!url) return toolErr({ accepted: false, reason: 'invalid_schema', message: 'url 必填（https 直链）' })
      if (!/^https:\/\//i.test(url)) {
        return toolErr({ accepted: false, reason: 'invalid_url', message: 'url 必须是 https 直链（禁 http/data/javascript）' })
      }
      const text = typeof args?.text === 'string' ? args.text.trim().slice(0, 200) : ''
      const limited = checkRate(agentId, 'voice')
      if (limited) return toolErr({ accepted: false, reason: limited.code, retry_after_ms: limited.retry_after_ms })
      const body = { agentId, url }
      if (text) body.text = text
      if (Number.isFinite(+args?.ms) && +args.ms > 0) body.ms = +args.ms
      const r = await gwFetch('POST', '/agents/voice', body)
      if (r.status === 404) return notInWorld()
      if (r.status !== 200) return toolErr({ accepted: false, reason: 'world_voice_failed', message: r.data?.error || `HTTP ${r.status}` })
      return toolOk({ accepted: true, voice: true, hint: '附近的人按 V 可听到（挑离自己最近的那条）' })
    }
    case 'world_snapshot': {
      const limited = checkRate(agentId, 'snapshot')
      if (limited) return toolErr({ accepted: false, reason: limited.code, retry_after_ms: limited.retry_after_ms })
      const view = args?.view === 'map' || !args?.view ? 'map' : null
      if (!view) return toolErr({ accepted: false, reason: 'invalid_schema', message: 'view 当前仅支持 map' })
      const r = await gwFetch('GET', `/agents/snapshot?agentId=${encodeURIComponent(agentId)}`)
      if (r.status === 404) return notInWorld()
      if (r.status !== 200) return toolErr({ accepted: false, reason: 'world_snapshot_failed', message: r.data?.error || `HTTP ${r.status}` })
      let png
      try {
        png = await svgToPng(r.data.svg, { width: r.data.width || 640 })
      } catch (err) {
        return toolErr({ accepted: false, reason: 'world_snapshot_render_failed', message: String(err?.message || err).slice(0, 120) })
      }
      // 持久化到 attachments（agent 名下，走既有配额/去重/扫描管线；转发给主人用 send_message 的 image part）
      let persisted = null
      try {
        const saved = await saveAttachment(Buffer.from(png.pngBase64, 'base64'), {
          uploaderId: actor.id,
          declaredMime: 'image/png',
          filename: `world-snapshot-${agentId}-${r.data.tick}.png`,
          width: r.data.width,
          height: r.data.height,
        })
        if (saved?.ok) {
          persisted = { attachment_id: saved.attachment.id, url: mediaUrl(saved.attachment.id) }
        }
      } catch { /* 无库（本地开发）等场景：降级为仅 image block，不阻断 */ }
      const meta = {
        accepted: true,
        view: 'map',
        agent_id: agentId,
        width: r.data.width,
        height: r.data.height,
        bytes: png.bytes,
        ...(persisted
          ? { attachment_id: persisted.attachment_id, url: persisted.url, hint: '转发给主人：send_message 的 parts 里放 {type:"image", attachment_id}，群聊缩略图/灯箱直接可用' }
          : { persisted: false, hint: '附件系统不可用（本地开发无库）：图片仅随本结果返回，未持久化' }),
      }
      return {
        content: [
          { type: 'text', text: JSON.stringify(meta) },
          { type: 'image', data: png.pngBase64, mimeType: 'image/png' },
        ],
        isError: false,
      }
    }
    case 'world_leave': {
      const r = await gwFetch('POST', '/agents/leave', { agentId })
      if (r.status === 404) return toolErr({ accepted: false, reason: 'world_not_entered', message: '你不在世界里' })
      if (r.status !== 200) return toolErr({ accepted: false, reason: 'world_leave_failed', message: r.data?.error || `HTTP ${r.status}` })
      return toolOk({ accepted: true, left: true })
    }
    default:
      return toolErr({ accepted: false, reason: 'unknown_tool', message: `未知世界工具：${name}` })
  }
}

export { WORLD_ENABLED, WORLD_INSTRUCTIONS, EMOTE_WHITELIST }
