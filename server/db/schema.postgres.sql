-- =============================================================================
-- ForgePulse · P002 存储模型（PostgreSQL 目标 DDL）
-- =============================================================================
-- 设计约定（详见 docs/architecture/storage-model.md）：
--   1. 时间统一以 BIGINT 毫秒时间戳存储（observed_at_ms / received_at_ms），
--      避免时区与浮点精度歧义；PG 侧提供 timestamptz 视图（文末）供 BI/人工查询。
--   2. 信号事件为不可变事实：只 INSERT，不 UPDATE；修正通过新增事件表达。
--   3. 唯一约束落在 dedupe_key 上，重复投递由数据库保证幂等。
--   4. 派生结果（process_phase / cycle_record）以稳定业务键为主键，
--      重算采用 UPSERT，因此同一事件序列重复计算不会产生重复行。
--   5. 缺口（data_gap）只能标记，不得用于回填虚构事件。
-- =============================================================================

CREATE TABLE IF NOT EXISTS equipment (
  equipment_id   TEXT PRIMARY KEY,
  kind           TEXT NOT NULL CHECK (kind IN ('press', 'welder')),
  code           TEXT NOT NULL UNIQUE,
  name           TEXT NOT NULL,
  line           TEXT NOT NULL,
  rule_version   TEXT NOT NULL,
  modbus_host    TEXT NOT NULL,
  modbus_port    INTEGER NOT NULL,
  modbus_unit_id INTEGER NOT NULL,
  poll_interval_ms INTEGER NOT NULL,
  created_at_ms  BIGINT NOT NULL,
  updated_at_ms  BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS signal_point (
  point_id       TEXT PRIMARY KEY,
  equipment_id   TEXT NOT NULL REFERENCES equipment (equipment_id) ON DELETE CASCADE,
  channel        TEXT NOT NULL,
  name           TEXT NOT NULL,
  sensor_name    TEXT NOT NULL DEFAULT '',
  register_type  TEXT NOT NULL,
  address        INTEGER NOT NULL,
  active_level   SMALLINT NOT NULL CHECK (active_level IN (0, 1)),
  trigger_edge   TEXT NOT NULL CHECK (trigger_edge IN ('rising', 'falling', 'both')),
  role           TEXT NOT NULL,
  verified       BOOLEAN NOT NULL DEFAULT FALSE,
  simulated      BOOLEAN NOT NULL DEFAULT FALSE,
  created_at_ms  BIGINT NOT NULL,
  updated_at_ms  BIGINT NOT NULL,
  UNIQUE (equipment_id, channel)
);

-- 原始信号事实（不可变）
CREATE TABLE IF NOT EXISTS signal_event (
  event_id       TEXT PRIMARY KEY,
  dedupe_key     TEXT NOT NULL UNIQUE,
  schema_version INTEGER NOT NULL,
  equipment_id   TEXT NOT NULL REFERENCES equipment (equipment_id),
  point_id       TEXT NOT NULL REFERENCES signal_point (point_id),
  channel        TEXT NOT NULL,
  level          SMALLINT NOT NULL CHECK (level IN (0, 1)),
  edge           TEXT NOT NULL CHECK (edge IN ('rising', 'falling')),
  observed_at_ms BIGINT NOT NULL,
  received_at_ms BIGINT NOT NULL,
  sequence       BIGINT,
  quality        TEXT NOT NULL CHECK (quality IN ('good', 'uncertain', 'bad')),
  collector_id   TEXT,
  rule_version   TEXT,
  event_origin   TEXT NOT NULL DEFAULT 'transition'
                 CHECK (event_origin IN ('transition', 'snapshot'))
);

CREATE INDEX IF NOT EXISTS idx_signal_event_equipment_time
  ON signal_event (equipment_id, observed_at_ms DESC, event_id);
CREATE INDEX IF NOT EXISTS idx_signal_event_point_time
  ON signal_event (equipment_id, point_id, observed_at_ms);
CREATE INDEX IF NOT EXISTS idx_signal_event_received
  ON signal_event (received_at_ms);

-- 通信 / 异常 / 系统消息事实（不可变）
CREATE TABLE IF NOT EXISTS system_event (
  event_id       TEXT PRIMARY KEY,
  dedupe_key     TEXT NOT NULL UNIQUE,
  schema_version INTEGER NOT NULL,
  equipment_id   TEXT NOT NULL REFERENCES equipment (equipment_id),
  kind           TEXT NOT NULL CHECK (kind IN ('comm', 'anomaly', 'info')),
  observed_at_ms BIGINT NOT NULL,
  received_at_ms BIGINT NOT NULL,
  sequence       BIGINT,
  quality        TEXT NOT NULL,
  status         TEXT,
  code           TEXT,
  severity       TEXT,
  message        TEXT NOT NULL DEFAULT '',
  latency_ms     INTEGER,
  collector_id   TEXT
);

CREATE INDEX IF NOT EXISTS idx_system_event_equipment_time
  ON system_event (equipment_id, observed_at_ms DESC, event_id);

-- 规则版本（可追溯：历史周期保留其计算时的规则版本）
CREATE TABLE IF NOT EXISTS rule_definition (
  rule_version   TEXT PRIMARY KEY,
  equipment_kind TEXT NOT NULL,
  definition     TEXT NOT NULL,
  verified       BOOLEAN NOT NULL DEFAULT FALSE,
  created_at_ms  BIGINT NOT NULL
);

-- 派生：阶段区间（可追溯到证据事件与规则版本）
CREATE TABLE IF NOT EXISTS process_phase (
  phase_id          TEXT PRIMARY KEY,
  equipment_id      TEXT NOT NULL REFERENCES equipment (equipment_id) ON DELETE CASCADE,
  phase             TEXT NOT NULL,
  entered_at_ms     BIGINT NOT NULL,
  exited_at_ms      BIGINT,
  duration_ms       BIGINT NOT NULL CHECK (duration_ms >= 0),
  inferred          BOOLEAN NOT NULL DEFAULT FALSE,
  rule_version      TEXT NOT NULL REFERENCES rule_definition (rule_version),
  quality           TEXT NOT NULL,
  evidence_event_ids TEXT NOT NULL DEFAULT '[]'
);

CREATE INDEX IF NOT EXISTS idx_process_phase_equipment_time
  ON process_phase (equipment_id, entered_at_ms DESC);

-- 派生：周期记录（主键为跨重算稳定的 cycle_key）
CREATE TABLE IF NOT EXISTS cycle_record (
  cycle_key        TEXT PRIMARY KEY,
  equipment_id     TEXT NOT NULL REFERENCES equipment (equipment_id) ON DELETE CASCADE,
  kind             TEXT NOT NULL,
  seq              INTEGER,
  started_at_ms    BIGINT NOT NULL,
  ended_at_ms      BIGINT NOT NULL,
  total_ms         BIGINT NOT NULL,
  metric_key       TEXT NOT NULL,
  metric_label     TEXT NOT NULL,
  metric_value_ms  BIGINT NOT NULL,
  metric_version   TEXT NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('ok', 'anomaly', 'incomplete')),
  status_note      TEXT,
  quality          TEXT NOT NULL,
  rule_version     TEXT NOT NULL REFERENCES rule_definition (rule_version),
  segments         TEXT NOT NULL DEFAULT '[]',
  evidence_event_ids TEXT NOT NULL DEFAULT '[]',
  CONSTRAINT cycle_time_order CHECK (ended_at_ms >= started_at_ms)
);

CREATE INDEX IF NOT EXISTS idx_cycle_record_equipment_time
  ON cycle_record (equipment_id, started_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_cycle_record_metric
  ON cycle_record (equipment_id, metric_key, started_at_ms DESC);

-- 实时状态快照（可由事件重算覆盖）
CREATE TABLE IF NOT EXISTS equipment_state (
  equipment_id    TEXT PRIMARY KEY REFERENCES equipment (equipment_id) ON DELETE CASCADE,
  comm_status     TEXT NOT NULL,
  phase           TEXT NOT NULL,
  phase_since_ms  BIGINT,
  phase_inferred  BOOLEAN NOT NULL DEFAULT FALSE,
  quality         TEXT NOT NULL,
  quality_reason  TEXT,
  active_cycle_key TEXT,
  last_success_at_ms BIGINT,
  updated_at_ms   BIGINT NOT NULL
);

-- 采集健康
CREATE TABLE IF NOT EXISTS acquisition_health (
  equipment_id         TEXT PRIMARY KEY REFERENCES equipment (equipment_id) ON DELETE CASCADE,
  comm_status          TEXT NOT NULL,
  last_success_at_ms   BIGINT,
  last_signal_at_ms    BIGINT,
  latency_ms           INTEGER,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  quality              TEXT NOT NULL,
  gap_started_at_ms    BIGINT,
  updated_at_ms        BIGINT NOT NULL
);

-- 数据缺口（只能标记，不得回填）
CREATE TABLE IF NOT EXISTS data_gap (
  gap_id        TEXT PRIMARY KEY,
  equipment_id  TEXT NOT NULL REFERENCES equipment (equipment_id) ON DELETE CASCADE,
  from_at_ms    BIGINT NOT NULL,
  to_at_ms      BIGINT,
  reason        TEXT NOT NULL CHECK (reason IN ('comm-loss', 'ingest-failure', 'db-unavailable')),
  quality       TEXT NOT NULL,
  note          TEXT NOT NULL DEFAULT '',
  CONSTRAINT gap_time_order CHECK (to_at_ms IS NULL OR to_at_ms >= from_at_ms)
);

CREATE INDEX IF NOT EXISTS idx_data_gap_equipment_time
  ON data_gap (equipment_id, from_at_ms DESC);

-- 采集批次（用于幂等与可观测性；不作为事实来源）
CREATE TABLE IF NOT EXISTS ingest_batch (
  batch_id          TEXT PRIMARY KEY,
  collector_id      TEXT NOT NULL,
  received_at_ms    BIGINT NOT NULL,
  event_count       INTEGER NOT NULL,
  inserted_count    INTEGER NOT NULL,
  duplicate_count   INTEGER NOT NULL,
  out_of_order_count INTEGER NOT NULL,
  note              TEXT NOT NULL DEFAULT ''
);

-- ---------------------------------------------------------------------------
-- 人工/BI 查询便利视图（PG 专有，Repository 不依赖这些视图）
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW v_signal_event AS
SELECT
  event_id,
  dedupe_key,
  equipment_id,
  point_id,
  channel,
  level,
  edge,
  to_timestamp(observed_at_ms / 1000.0) AS observed_at,
  to_timestamp(received_at_ms / 1000.0) AS received_at,
  quality,
  collector_id
FROM signal_event;

CREATE OR REPLACE VIEW v_cycle_record AS
SELECT
  cycle_key,
  equipment_id,
  kind,
  metric_key,
  metric_value_ms,
  to_timestamp(started_at_ms / 1000.0) AS started_at,
  to_timestamp(ended_at_ms / 1000.0) AS ended_at,
  status,
  quality,
  rule_version
FROM cycle_record;

COMMENT ON TABLE signal_event IS '原始信号事实，不可变；重复投递由 dedupe_key 唯一约束保证幂等';
COMMENT ON TABLE cycle_record IS '派生周期；cycle_key = equipmentId|startedAt|ruleVersion，可跨重算对齐';
COMMENT ON TABLE data_gap IS '采集缺口；缺口区间内禁止派生周期，仅允许标记';
