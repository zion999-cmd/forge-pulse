-- =============================================================================
-- ForgePulse · P002 存储模型（SQLite 适配，用于最小可运行验证）
-- =============================================================================
-- 与 schema.postgres.sql 表/列一一对应（scripts/verify-p002.ts 会做一致性校验）。
-- 方言差异：
--   BIGINT   -> INTEGER（毫秒时间戳）
--   SMALLINT -> INTEGER
--   BOOLEAN  -> INTEGER (0/1)
--   TEXT 存 JSON（segments / evidence_event_ids）
--   PG 的时间视图与 COMMENT 不适用
-- 目标生产库仍为 PostgreSQL；本文件只服务于无 PG 环境下的可执行验证。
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
  created_at_ms  INTEGER NOT NULL,
  updated_at_ms  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS signal_point (
  point_id       TEXT PRIMARY KEY,
  equipment_id   TEXT NOT NULL REFERENCES equipment (equipment_id) ON DELETE CASCADE,
  channel        TEXT NOT NULL,
  name           TEXT NOT NULL,
  sensor_name    TEXT NOT NULL DEFAULT '',
  register_type  TEXT NOT NULL,
  address        INTEGER NOT NULL,
  active_level   INTEGER NOT NULL CHECK (active_level IN (0, 1)),
  trigger_edge   TEXT NOT NULL CHECK (trigger_edge IN ('rising', 'falling', 'both')),
  role           TEXT NOT NULL,
  verified       INTEGER NOT NULL DEFAULT 0,
  simulated      INTEGER NOT NULL DEFAULT 0,
  created_at_ms  INTEGER NOT NULL,
  updated_at_ms  INTEGER NOT NULL,
  UNIQUE (equipment_id, channel)
);

CREATE TABLE IF NOT EXISTS signal_event (
  event_id       TEXT PRIMARY KEY,
  dedupe_key     TEXT NOT NULL UNIQUE,
  schema_version INTEGER NOT NULL,
  equipment_id   TEXT NOT NULL REFERENCES equipment (equipment_id),
  point_id       TEXT NOT NULL REFERENCES signal_point (point_id),
  channel        TEXT NOT NULL,
  level          INTEGER NOT NULL CHECK (level IN (0, 1)),
  edge           TEXT NOT NULL CHECK (edge IN ('rising', 'falling')),
  observed_at_ms INTEGER NOT NULL,
  received_at_ms INTEGER NOT NULL,
  sequence       INTEGER,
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

CREATE TABLE IF NOT EXISTS system_event (
  event_id       TEXT PRIMARY KEY,
  dedupe_key     TEXT NOT NULL UNIQUE,
  schema_version INTEGER NOT NULL,
  equipment_id   TEXT NOT NULL REFERENCES equipment (equipment_id),
  kind           TEXT NOT NULL CHECK (kind IN ('comm', 'anomaly', 'info')),
  observed_at_ms INTEGER NOT NULL,
  received_at_ms INTEGER NOT NULL,
  sequence       INTEGER,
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

CREATE TABLE IF NOT EXISTS rule_definition (
  rule_version   TEXT PRIMARY KEY,
  equipment_kind TEXT NOT NULL,
  definition     TEXT NOT NULL,
  verified       INTEGER NOT NULL DEFAULT 0,
  created_at_ms  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS process_phase (
  phase_id          TEXT PRIMARY KEY,
  equipment_id      TEXT NOT NULL REFERENCES equipment (equipment_id) ON DELETE CASCADE,
  phase             TEXT NOT NULL,
  entered_at_ms     INTEGER NOT NULL,
  exited_at_ms      INTEGER,
  duration_ms       INTEGER NOT NULL CHECK (duration_ms >= 0),
  inferred          INTEGER NOT NULL DEFAULT 0,
  rule_version      TEXT NOT NULL REFERENCES rule_definition (rule_version),
  quality           TEXT NOT NULL,
  evidence_event_ids TEXT NOT NULL DEFAULT '[]'
);

CREATE INDEX IF NOT EXISTS idx_process_phase_equipment_time
  ON process_phase (equipment_id, entered_at_ms DESC);

CREATE TABLE IF NOT EXISTS cycle_record (
  cycle_key        TEXT PRIMARY KEY,
  equipment_id     TEXT NOT NULL REFERENCES equipment (equipment_id) ON DELETE CASCADE,
  kind             TEXT NOT NULL,
  seq              INTEGER,
  started_at_ms    INTEGER NOT NULL,
  ended_at_ms      INTEGER NOT NULL,
  total_ms         INTEGER NOT NULL,
  metric_key       TEXT NOT NULL,
  metric_label     TEXT NOT NULL,
  metric_value_ms  INTEGER NOT NULL,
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

CREATE TABLE IF NOT EXISTS equipment_state (
  equipment_id    TEXT PRIMARY KEY REFERENCES equipment (equipment_id) ON DELETE CASCADE,
  comm_status     TEXT NOT NULL,
  phase           TEXT NOT NULL,
  phase_since_ms  INTEGER,
  phase_inferred  INTEGER NOT NULL DEFAULT 0,
  quality         TEXT NOT NULL,
  quality_reason  TEXT,
  active_cycle_key TEXT,
  last_success_at_ms INTEGER,
  updated_at_ms   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS acquisition_health (
  equipment_id         TEXT PRIMARY KEY REFERENCES equipment (equipment_id) ON DELETE CASCADE,
  comm_status          TEXT NOT NULL,
  last_success_at_ms   INTEGER,
  last_signal_at_ms    INTEGER,
  latency_ms           INTEGER,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  quality              TEXT NOT NULL,
  gap_started_at_ms    INTEGER,
  updated_at_ms        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS data_gap (
  gap_id        TEXT PRIMARY KEY,
  equipment_id  TEXT NOT NULL REFERENCES equipment (equipment_id) ON DELETE CASCADE,
  from_at_ms    INTEGER NOT NULL,
  to_at_ms      INTEGER,
  reason        TEXT NOT NULL CHECK (reason IN ('comm-loss', 'ingest-failure', 'db-unavailable')),
  quality       TEXT NOT NULL,
  note          TEXT NOT NULL DEFAULT '',
  CONSTRAINT gap_time_order CHECK (to_at_ms IS NULL OR to_at_ms >= from_at_ms)
);

CREATE INDEX IF NOT EXISTS idx_data_gap_equipment_time
  ON data_gap (equipment_id, from_at_ms DESC);

CREATE TABLE IF NOT EXISTS ingest_batch (
  batch_id          TEXT PRIMARY KEY,
  collector_id      TEXT NOT NULL,
  received_at_ms    INTEGER NOT NULL,
  event_count       INTEGER NOT NULL,
  inserted_count    INTEGER NOT NULL,
  duplicate_count   INTEGER NOT NULL,
  out_of_order_count INTEGER NOT NULL,
  note              TEXT NOT NULL DEFAULT ''
);
