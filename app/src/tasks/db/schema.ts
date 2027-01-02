export const TASKS_SCHEMA = `
CREATE TABLE IF NOT EXISTS task_states (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  description TEXT NOT NULL DEFAULT '',
  start_time INTEGER NOT NULL,
  end_time INTEGER,
  tool_use_count INTEGER NOT NULL DEFAULT 0,
  token_count INTEGER NOT NULL DEFAULT 0,
  output_file TEXT NOT NULL DEFAULT '',
  output_offset INTEGER NOT NULL DEFAULT 0,
  notified INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  circuit_break_reason TEXT,
  claimed_by TEXT,
  lease_expires_at INTEGER,
  metadata TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS task_audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  old_status TEXT,
  new_status TEXT,
  detail TEXT,
  timestamp INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS task_delivery (
  task_id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'pending',
  channel TEXT,
  deliver_at INTEGER,
  delivered_at INTEGER,
  retry_count INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  notify_policy TEXT NOT NULL DEFAULT 'done_only'
);

CREATE TABLE IF NOT EXISTS task_flow (
  flow_id TEXT PRIMARY KEY,
  sync_mode TEXT NOT NULL DEFAULT 'task_mirrored',
  owner_key TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'queued',
  goal TEXT NOT NULL DEFAULT '',
  current_step TEXT,
  blocked_task_id TEXT,
  state_json TEXT,
  wait_json TEXT,
  cancel_requested_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_task_states_status ON task_states(status);
CREATE INDEX IF NOT EXISTS idx_task_states_type ON task_states(type);
CREATE INDEX IF NOT EXISTS idx_task_states_updated ON task_states(updated_at);
CREATE INDEX IF NOT EXISTS idx_task_audit_task_id ON task_audit_log(task_id);
CREATE INDEX IF NOT EXISTS idx_task_audit_timestamp ON task_audit_log(timestamp);
CREATE INDEX IF NOT EXISTS idx_task_flow_status ON task_flow(status);
CREATE INDEX IF NOT EXISTS idx_task_flow_owner ON task_flow(owner_key);

-- M14（2026-10-30，一致性核查）：原「Phase 2 工作项表 work_items」建表语句已删除 ——
-- 该表全仓零读零写（真实工作项在 app.db 的 workitems 表，见 PdcaWorkItemBridge）。
-- 运行时不再创建或回收该历史表（无兼容策略；历史库如需处理请人工确认）。

-- task_runs: 跟踪每个任务的执行历史记录
CREATE TABLE IF NOT EXISTS task_runs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  started_at INTEGER,
  completed_at INTEGER,
  output TEXT,
  error TEXT,
  FOREIGN KEY (task_id) REFERENCES task_states(id)
);

CREATE INDEX IF NOT EXISTS idx_task_runs_task_id ON task_runs(task_id);
CREATE INDEX IF NOT EXISTS idx_task_runs_status ON task_runs(status);

-- Usage records (Loop Phase 6: /usage 用量统计持久化)
CREATE TABLE IF NOT EXISTS usage_records (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  date TEXT NOT NULL,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  by_model_json TEXT,
  tool_calls_json TEXT,
  sub_agents_json TEXT,
  cost_estimated REAL NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  owner_key TEXT
);

CREATE INDEX IF NOT EXISTS idx_usage_session ON usage_records(session_id);
CREATE INDEX IF NOT EXISTS idx_usage_date ON usage_records(date);
CREATE INDEX IF NOT EXISTS idx_usage_owner ON usage_records(owner_key);

-- goal_metrics: PDCA 循环关键指标（Loop Phase 6: 基准度量；S2 2026-08-13 行粒度扩展）
-- 两类行类型（不互踩字段）：
--   row_type='goal'    → goal 聚合行（原单行语义，stage_id 为 NULL）
--   row_type='stage'   → stage 粒度行（每阶段一行，含 stage_id，StageOrchestrator §4.6 成本双粒度）
-- message 粒度成本由 usage_records 表（会话 usage 行）单独记录，见 GoalMetricsService
--
-- ⚠️ 命名消歧（2026-10-05，goal-entity D6）：本表 goal_id 实为 **PDCA 任务 id**
--   （FOREIGN KEY (goal_id) REFERENCES task_states(id)），与 task_goals 表的**长程目标**
--   是**两个不同实体** ⇒ **不得混用**（读作 pdca_task_id 更准确）。字段名**保留不改**，避免
--   破坏既有 schema 与查询；仅在此显式标注语义边界。
CREATE TABLE IF NOT EXISTS goal_metrics (
  id TEXT PRIMARY KEY,
  goal_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  row_type TEXT NOT NULL DEFAULT 'goal',
  stage_id TEXT,
  max_turns INTEGER,
  total_turns INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  total_cost_usd REAL NOT NULL DEFAULT 0,
  auto_verify_count INTEGER NOT NULL DEFAULT 0,
  auto_verify_pass_count INTEGER NOT NULL DEFAULT 0,
  user_intervention_count INTEGER NOT NULL DEFAULT 0,
  user_satisfaction_rating REAL,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (goal_id) REFERENCES task_states(id)
);

CREATE INDEX IF NOT EXISTS idx_goal_metrics_goal_id ON goal_metrics(goal_id);
CREATE INDEX IF NOT EXISTS idx_goal_metrics_session_id ON goal_metrics(session_id);
CREATE INDEX IF NOT EXISTS idx_goal_metrics_row_type ON goal_metrics(row_type);

-- Phase 3: 审批去重表（幂等保护）
-- ⚠️ 2026-11-04（P0-1 取证）：**从未接线，且不应接线** —— 审批去重已有单一实现：
-- inbox_items 的 pending approval 部分唯一索引（session_id, tool_name, command_hash）
-- + 提交前 findPendingApprovalId() 复用（见 app/src/runtime/InboxManager.ts 与
-- app/tests/runtime/inboxApprovalUniqueIndex.test.ts）。再接本表即第二条轨道
--（architecture.md 双轨制禁止），且无增量能力。因 project_rules §1.5 禁止删库结构 ⇒ 保留，
-- 合并次数改记在卡自身的 metadata.dedupCount。
CREATE TABLE IF NOT EXISTS approval_dedup (
  session_id TEXT NOT NULL,
  approval_type TEXT NOT NULL,
  task_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'processing',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, approval_type, task_id)
);

CREATE INDEX IF NOT EXISTS idx_approval_dedup_status ON approval_dedup(status);

-- review_samples: 任务级评估集样例（方向 4，2026-09-03）
-- PDCA 终态（completed/aborted）落一条结构化样例：PlanStep 完整快照（含 dependsOn/decision/review）、
-- 审查通过率快照、GoalEvaluateGate 收敛判定、成本/时长、自主度启发值、人工决策回填位。
CREATE TABLE IF NOT EXISTS review_samples (
  id TEXT PRIMARY KEY,
  pdca_task_id TEXT NOT NULL,
  session_id TEXT,
  goal_text TEXT NOT NULL,
  stage TEXT NOT NULL,
  steps_json TEXT NOT NULL,
  review_pass_rate INTEGER,
  converged INTEGER,
  confidence REAL,
  reason TEXT,
  human_decision TEXT,
  autonomy_level INTEGER,
  total_tokens INTEGER,
  duration_ms INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_review_samples_pdca_task ON review_samples(pdca_task_id);
`;

export const TABLE_NAMES = {
  TASK_STATES: 'task_states',
  TASK_AUDIT_LOG: 'task_audit_log',
  TASK_DELIVERY: 'task_delivery',
  TASK_FLOW: 'task_flow',
  TASK_RUNS: 'task_runs',
  USAGE_RECORDS: 'usage_records',
  GOAL_METRICS: 'goal_metrics',
  REVIEW_SAMPLES: 'review_samples',
};

// FTS5 schema (单独导出，允许运行时降级)
export const FTS5_SCHEMA = `
CREATE VIRTUAL TABLE IF NOT EXISTS task_states_fts USING fts5(
  description, error, metadata,
  tokenize='porter unicode61'
);
`;

export const KANBAN_SCHEMA = `
CREATE TABLE IF NOT EXISTS kanban_cards (
  id TEXT PRIMARY KEY,
  owner_key TEXT NOT NULL DEFAULT 'local:local',
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  column_id TEXT NOT NULL DEFAULT 'todo',
  assignee TEXT,
  priority TEXT NOT NULL DEFAULT 'medium',
  tags TEXT,
  parent_task_id TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  metadata TEXT,
  blocked_by TEXT DEFAULT '[]',
  revision INTEGER NOT NULL DEFAULT 1,
  owner_agent_id TEXT,
  owner_name TEXT,
  write_scopes TEXT DEFAULT '[]',
  team_id TEXT,
  deleted_at INTEGER,
  FOREIGN KEY (parent_task_id) REFERENCES task_states(id)
);

CREATE INDEX IF NOT EXISTS idx_kanban_column ON kanban_cards(column_id);
CREATE INDEX IF NOT EXISTS idx_kanban_assignee ON kanban_cards(assignee);
CREATE INDEX IF NOT EXISTS idx_kanban_owner ON kanban_cards(owner_key);
CREATE INDEX IF NOT EXISTS idx_kanban_team ON kanban_cards(team_id);
CREATE INDEX IF NOT EXISTS idx_kanban_deleted ON kanban_cards(deleted_at);
`;
