// 世界模块：Agent 身体（化身）绑定 · 只读入口。
// ---------------------------------------------------------------
// 单一职责：给定 Agent 的 principal_id，返回它绑定的世界身体 { avatar_id }。
// 写入（仅 Agent 所有者）走 HTTP 路由 PATCH /api/agents/:id/embodiment，
// 本模块只负责读，供 MCP 侧在 world_enter（scene=residential-dining）时注入 avatar_id。
//
// 契约对齐：
//   - examples/world-agent/EMBODIED.md：world_enter 需要 avatar_id；未绑定 → avatar_required。
//   - world/scripts/dining-agent-gateway.mjs：入参只接受 deepseek-quiet / whale-girl，否则 avatar_required。
//   - sql/migrations/033_world_embodiment_profile.sql：本表 + CHECK 约束是同一组字面量。
//
// 为什么返回 { avatar_id } 而不是直接抛异常：world_enter 是 AI 的正式入口，迁移 033 未跑或
//   账号还没选身体时不该把入口打挂——按「未绑定(null)」处理，由调用方决定是否回 avatar_required。
import { query } from '../db.mjs'

// 世界侧化身键字面量（必须与世界资产/网关一致；顺序稳定，前端按此顺序给选项）。
export const EMBODIMENT_AVATAR_IDS = Object.freeze(['deepseek-quiet', 'whale-girl'])

// 调用方传入的 avatar_id 是否是可绑定的字面名；null/空串代表「未绑定/解绑」，单独由调用方处理。
export function isValidAvatarId(value) {
  return EMBODIMENT_AVATAR_IDS.includes(String(value))
}

// 表缺失只提示一次：避免每次 world_enter 都刷日志（[C6]：只记状态，不记任何正文/参数）。
let tableMissing = false

/**
 * 读取 Agent 绑定的世界身体。
 * @param {number|string} agentPrincipalId Agent 的 principal_id
 * @returns {Promise<{ avatar_id: string|null }>} 未绑定/表缺失均返回 { avatar_id: null }
 */
export async function readEmbodimentProfile(agentPrincipalId) {
  const id = Number(agentPrincipalId)
  if (!Number.isSafeInteger(id) || id <= 0) return { avatar_id: null }
  if (tableMissing) return { avatar_id: null }
  try {
    const rows = await query(
      'SELECT avatar_id FROM world_embodiment_profiles WHERE agent_principal_id = $1',
      [id],
    )
    const value = rows?.[0]?.avatar_id
    return { avatar_id: value == null || value === '' ? null : String(value) }
  } catch (err) {
    // 42P01 = undefined_table：迁移 033 还没跑。生产应由迁移兜底，这里只做「不阻断入口」的降级。
    if (err?.code === '42P01') {
      if (!tableMissing) {
        tableMissing = true
        console.warn('[embodiment] world_embodiment_profiles 不存在（迁移 033 未执行），按未绑定处理')
      }
      return { avatar_id: null }
    }
    throw err
  }
}
