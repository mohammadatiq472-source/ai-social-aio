import { useEffect, useState } from 'react'
import { api, ApiError } from '../../api'

/** 世界身体的显示名：键是后端/世界侧稳定字面量，这里只做展示，不改值。 */
const AVATAR_LABELS: Record<string, string> = {
  'deepseek-quiet': 'DeepSeek quiet',
  'whale-girl': 'Whale girl',
}

interface EmbodimentSettingsProps {
  agentId: number
  notify: (text: string, kind?: 'info' | 'success' | 'error') => void
  disabled?: boolean
}

/**
 * 「我的 AI」里给一只 Agent 选世界身体。
 * 自读取：挂载时 GET /api/agents/:id/embodiment；改动即保存 PATCH，成功后本地更新。
 * 复用 AgentsView 已有的 agent-row__switch 行布局与 input 下拉样式，不需要新增 CSS。
 */
export function EmbodimentSettings({ agentId, notify, disabled = false }: EmbodimentSettingsProps) {
  const [avatarId, setAvatarId] = useState<string | null>(null)
  const [avatars, setAvatars] = useState<string[]>([])
  const [roomEnabled, setRoomEnabled] = useState(false)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [roomBusy, setRoomBusy] = useState(false)
  const [migrationMissing, setMigrationMissing] = useState(false)

  useEffect(() => {
    let alive = true
    setLoading(true)
    api.agentEmbodiment(agentId)
      .then((res) => {
        if (!alive) return
        setAvatarId(res.avatarId)
        setAvatars(Array.isArray(res.avatars) ? res.avatars : [])
        setRoomEnabled(res.roomEnabled === true)
      })
      .catch((err) => {
        if (!alive) return
        if (err instanceof ApiError && err.code === 'migration_required') setMigrationMissing(true)
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [agentId])

  async function change(nextValue: string) {
    if (busy) return
    const next = nextValue === '' ? null : nextValue
    setBusy(true)
    try {
      await api.setAgentEmbodiment(agentId, next)
      setAvatarId(next)
      notify(next ? '已为它选好世界身体' : '已解绑世界身体（进入住宅餐区会提示未绑定）', 'success')
    } catch (err) {
      if (err instanceof ApiError && err.code === 'migration_required') {
        setMigrationMissing(true)
        notify('先执行迁移 033 才能保存世界身体', 'error')
      } else {
        notify(err instanceof ApiError ? err.message : '保存世界身体失败', 'error')
      }
    } finally {
      setBusy(false)
    }
  }

  /** 每个浏览器从主人会话换取短时住宅票据，房间按 Agent 身份匹配。 */
  async function openRoom() {
    if (roomBusy) return
    setRoomBusy(true)
    try {
      const { url } = await api.agentRoom(agentId)
      window.open(url, '_blank', 'noopener,noreferrer')
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.code === 'avatar_required') notify('先给它选一个世界身体再进住宅', 'error')
        else if (err.code === 'world_not_allowed') notify('先打开「允许进入 3D 世界」', 'error')
        else if (err.code === 'world_disabled') {
          setRoomEnabled(false)
          notify('本实例没有开启住宅房间', 'error')
        } else notify(err.message, 'error')
      } else {
        notify('进入住宅失败，请重试', 'error')
      }
    } finally {
      setRoomBusy(false)
    }
  }

  const hint = migrationMissing
    ? '迁移 033 未执行：暂时无法保存世界身体'
    : avatarId
      ? `进 3D 世界时用这个身体：${AVATAR_LABELS[avatarId] ?? avatarId}`
      : '未绑定：AI 进住宅餐区时会提示「未绑定身体」，先在这里选一个'

  const options = avatars.length > 0 ? avatars : Object.keys(AVATAR_LABELS)

  return (
    <div className="agent-row__switch">
      <span className="agent-row__switch-text">
        世界身体
        <small>{hint}</small>
      </span>
      <span style={{ marginLeft: 'auto', display: 'flex', gap: 8, alignItems: 'center' }}>
        <select
          className="input"
          style={{ width: 'auto', minWidth: 140 }}
          aria-label="选择世界身体"
          value={avatarId ?? ''}
          disabled={disabled || busy || loading || migrationMissing}
          onChange={(event) => void change(event.target.value)}
        >
          <option value="">未绑定</option>
          {options.map((id) => (
            <option key={id} value={id}>
              {AVATAR_LABELS[id] ?? id}
            </option>
          ))}
        </select>
        {roomEnabled ? (
          <button
            type="button"
            className="btn btn--sm"
            disabled={disabled || roomBusy || loading || !avatarId}
            title={!avatarId ? '先选一个世界身体' : '打开这只 AI 的住宅，另一个浏览器也可从这里加入同一间'}
            onClick={() => void openRoom()}
          >
            {roomBusy ? '打开中…' : '进入住宅'}
          </button>
        ) : null}
      </span>
    </div>
  )
}
