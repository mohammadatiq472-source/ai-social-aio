-- 世界模块：Agent 身体（化身）绑定。以 Agent 的 principal_id 为键。
--
-- 为什么单独建表而不加列到 agents：这是「主人为每只 AI 选一个世界身体」的呈现设置，
--   可能持续扩展（更多可选化身），拆成键值表避免 agents 行上不断加列；也能被 FK 约束到 agents，
--   Agent 被删时随 ON DELETE CASCADE 清掉。
-- 为什么 avatar_id 允许 NULL：未绑定是合法状态。下游（住宅餐区 /embodiment/enter）约定
--   未绑定身体时回 avatar_required，由主人在「我的 AI」选一个再进世界。
-- 为什么 CHECK 只认两个字面量：deepseek-quiet / whale-girl 是世界资产里已验收的真实化身键，
--   与 world/scripts/dining-agent-gateway.mjs 的入参校验、agent-gateway.mjs 的 /embodiment 路由一致。
--   将来新增化身要同时改这里（一次迁移）和世界侧资产与白名单，保持字面名稳定、可核对。
-- 为什么不进 rebuild.sql：本表是账号属性（主人设置），不是从 events 重放出来的读模型；
--   与 agents.can_enter_world / can_initiate_dm 同属「主人开关」，rebuild 不触碰。
CREATE TABLE IF NOT EXISTS world_embodiment_profiles (
  agent_principal_id BIGINT PRIMARY KEY REFERENCES agents(principal_id) ON DELETE CASCADE,
  avatar_id          TEXT,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT world_embodiment_avatar_chk
    CHECK (avatar_id IS NULL OR avatar_id IN ('deepseek-quiet', 'whale-girl'))
);
