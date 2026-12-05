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
  kind           TEXT NOT NULL CHECK (kind IN ('press', 'welder', 'unclassified')),
  code           TEXT NOT NULL UNIQUE,
  name           TEXT NOT NULL,
  line           TEXT NOT NULL,
  rule_version   TEXT NOT NULL,
  modbus_host    TEXT NOT NULL,
  modbus_port    INTEGER NOT NULL,
  modbus_unit_id INTEGER NOT NULL,
  poll_interval_ms INTEGER NOT NULL,
  created_at_ms  INTEGER NOT NULL,
  updated_at_ms  INTEGER NOT NULL,
  -- P004：产品级扩展（老库由迁移脚本补齐）
  equipment_type_id TEXT,
  status         TEXT NOT NULL DEFAULT 'active'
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
  -- P004：逻辑点位身份（老库由迁移脚本补齐）
  code           TEXT,
  signal_type    TEXT NOT NULL DEFAULT 'boolean',
  unit           TEXT,
  metadata       TEXT NOT NULL DEFAULT '{}',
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
  evidence_event_ids TEXT NOT NULL DEFAULT '[]',
  calc_version      TEXT NOT NULL DEFAULT 'derive-v1'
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
  calc_version      TEXT NOT NULL DEFAULT 'derive-v1',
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

-- =============================================================================
-- P004 产品领域模型（资源层级 / 采集资源 / 规则编排 / OEE 基础 / 配置版本）
-- 说明：历史事实表（signal_event / system_event / cycle_record / process_phase /
--       data_gap / ingest_batch）保持不变；本段只做**新增**，不修改既有事实。
-- =============================================================================

-- ---------------- 资源层级 ----------------
CREATE TABLE IF NOT EXISTS factory (
  factory_id    TEXT PRIMARY KEY,
  code          TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('active', 'inactive')),
  timezone      TEXT NOT NULL,
  metadata      TEXT NOT NULL DEFAULT '{}',
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS workshop (
  workshop_id   TEXT PRIMARY KEY,
  factory_id    TEXT NOT NULL REFERENCES factory (factory_id),
  code          TEXT NOT NULL,
  name          TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('active', 'inactive')),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  UNIQUE (factory_id, code)
);

CREATE TABLE IF NOT EXISTS production_line (
  line_id       TEXT PRIMARY KEY,
  workshop_id   TEXT NOT NULL REFERENCES workshop (workshop_id),
  code          TEXT NOT NULL,
  name          TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('active', 'inactive')),
  metadata      TEXT NOT NULL DEFAULT '{}',
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  UNIQUE (workshop_id, code)
);

CREATE TABLE IF NOT EXISTS equipment_type (
  equipment_type_id TEXT PRIMARY KEY,
  code              TEXT NOT NULL UNIQUE,
  name              TEXT NOT NULL,
  category          TEXT NOT NULL,
  metadata          TEXT NOT NULL DEFAULT '{}',
  created_at_ms     INTEGER NOT NULL
);

-- 设备归属（时间区间）：历史统计按区间归属，不随当前产线漂移
CREATE TABLE IF NOT EXISTS equipment_assignment (
  assignment_id     TEXT PRIMARY KEY,
  equipment_id      TEXT NOT NULL REFERENCES equipment (equipment_id) ON DELETE CASCADE,
  line_id           TEXT NOT NULL REFERENCES production_line (line_id),
  effective_from_ms INTEGER NOT NULL,
  effective_to_ms   INTEGER,
  note              TEXT NOT NULL DEFAULT '',
  CONSTRAINT assignment_time_order CHECK (effective_to_ms IS NULL OR effective_to_ms > effective_from_ms)
);

CREATE INDEX IF NOT EXISTS idx_equipment_assignment_equipment
  ON equipment_assignment (equipment_id, effective_from_ms DESC);
CREATE INDEX IF NOT EXISTS idx_equipment_assignment_line
  ON equipment_assignment (line_id, effective_from_ms DESC);

-- ---------------- 采集资源 ----------------
CREATE TABLE IF NOT EXISTS collector (
  collector_id   TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('active', 'inactive')),
  config_version TEXT NOT NULL DEFAULT '',
  metadata       TEXT NOT NULL DEFAULT '{}',
  created_at_ms  INTEGER NOT NULL,
  updated_at_ms  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS acquisition_endpoint (
  endpoint_id     TEXT PRIMARY KEY,
  collector_id    TEXT NOT NULL REFERENCES collector (collector_id) ON DELETE CASCADE,
  protocol        TEXT NOT NULL,
  host            TEXT NOT NULL,
  port            INTEGER NOT NULL,
  unit_id         INTEGER NOT NULL,
  poll_interval_ms INTEGER NOT NULL,
  timeout_ms      INTEGER NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('active', 'inactive')),
  note            TEXT NOT NULL DEFAULT '',
  updated_at_ms   INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_acquisition_endpoint_collector
  ON acquisition_endpoint (collector_id, status);

CREATE TABLE IF NOT EXISTS acquisition_channel (
  channel_id    TEXT PRIMARY KEY,
  endpoint_id   TEXT NOT NULL REFERENCES acquisition_endpoint (endpoint_id) ON DELETE CASCADE,
  register_type TEXT NOT NULL CHECK (register_type IN ('discrete-input', 'coil', 'input-register', 'holding-register')),
  address       INTEGER NOT NULL CHECK (address >= 0),
  bit           INTEGER,
  data_type     TEXT NOT NULL DEFAULT 'boolean',
  active_level  INTEGER NOT NULL DEFAULT 1 CHECK (active_level IN (0, 1)),
  debounce_ms   INTEGER NOT NULL DEFAULT 0,
  updated_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_acquisition_channel_endpoint
  ON acquisition_channel (endpoint_id, register_type, address);

-- 逻辑点位 → 物理通道（带生效时间与配置版本；换模块只改绑定）
CREATE TABLE IF NOT EXISTS signal_binding (
  binding_id        TEXT PRIMARY KEY,
  point_id          TEXT NOT NULL REFERENCES signal_point (point_id) ON DELETE CASCADE,
  channel_id        TEXT NOT NULL REFERENCES acquisition_channel (channel_id),
  effective_from_ms INTEGER NOT NULL,
  effective_to_ms   INTEGER,
  config_version    TEXT NOT NULL DEFAULT '',
  note              TEXT NOT NULL DEFAULT '',
  CONSTRAINT signal_binding_time_order CHECK (effective_to_ms IS NULL OR effective_to_ms > effective_from_ms)
);

CREATE INDEX IF NOT EXISTS idx_signal_binding_point
  ON signal_binding (point_id, effective_from_ms DESC);

-- ---------------- 规则编排 ----------------
-- 规则模板（设备类型 → 实现键）
CREATE TABLE IF NOT EXISTS rule_template (
  rule_id           TEXT PRIMARY KEY,
  name              TEXT NOT NULL,
  equipment_type_id TEXT NOT NULL REFERENCES equipment_type (equipment_type_id),
  implementation_key TEXT NOT NULL,
  description       TEXT NOT NULL DEFAULT '',
  created_at_ms     INTEGER NOT NULL
);

-- 不可变规则版本
CREATE TABLE IF NOT EXISTS rule_version_def (
  rule_version_id TEXT PRIMARY KEY,
  rule_id         TEXT NOT NULL REFERENCES rule_template (rule_id),
  version         TEXT NOT NULL,
  schema_version  INTEGER NOT NULL DEFAULT 1,
  parameters      TEXT NOT NULL DEFAULT '{}',
  verified        INTEGER NOT NULL DEFAULT 0,
  created_at_ms   INTEGER NOT NULL,
  UNIQUE (rule_id, version)
);

-- 规则版本 → 设备（时间区间）
CREATE TABLE IF NOT EXISTS equipment_rule_binding (
  binding_id        TEXT PRIMARY KEY,
  equipment_id      TEXT NOT NULL REFERENCES equipment (equipment_id) ON DELETE CASCADE,
  rule_version_id   TEXT NOT NULL REFERENCES rule_version_def (rule_version_id),
  effective_from_ms INTEGER NOT NULL,
  effective_to_ms   INTEGER,
  note              TEXT NOT NULL DEFAULT '',
  CONSTRAINT rule_binding_time_order CHECK (effective_to_ms IS NULL OR effective_to_ms > effective_from_ms)
);

CREATE INDEX IF NOT EXISTS idx_equipment_rule_binding_equipment
  ON equipment_rule_binding (equipment_id, effective_from_ms DESC);

-- 规则角色 → 逻辑点位（规则按角色取值，不依赖 DI 序号）
CREATE TABLE IF NOT EXISTS signal_role_binding (
  binding_id      TEXT PRIMARY KEY,
  equipment_id    TEXT NOT NULL REFERENCES equipment (equipment_id) ON DELETE CASCADE,
  rule_version_id TEXT NOT NULL REFERENCES rule_version_def (rule_version_id) ON DELETE CASCADE,
  role            TEXT NOT NULL,
  point_id        TEXT NOT NULL REFERENCES signal_point (point_id),
  UNIQUE (equipment_id, rule_version_id, role)
);

CREATE TABLE IF NOT EXISTS process_phase_definition (
  phase_key        TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  description      TEXT NOT NULL DEFAULT '',
  measurement_type TEXT NOT NULL DEFAULT 'duration',
  metadata         TEXT NOT NULL DEFAULT '{}'
);

-- ---------------- OEE 基础模型（结构 + 数据来源，不计算方法） ----------------
CREATE TABLE IF NOT EXISTS shift_definition (
  shift_definition_id TEXT PRIMARY KEY,
  line_id             TEXT REFERENCES production_line (line_id),
  code                TEXT NOT NULL,
  name                TEXT NOT NULL,
  start_time          TEXT NOT NULL,
  end_time            TEXT NOT NULL,
  crosses_midnight    INTEGER NOT NULL DEFAULT 0,
  breaks              TEXT NOT NULL DEFAULT '[]',
  created_at_ms       INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS shift_instance (
  shift_instance_id   TEXT PRIMARY KEY,
  shift_definition_id TEXT NOT NULL REFERENCES shift_definition (shift_definition_id),
  line_id             TEXT NOT NULL REFERENCES production_line (line_id),
  started_at_ms       INTEGER NOT NULL,
  ended_at_ms         INTEGER NOT NULL,
  note                TEXT NOT NULL DEFAULT '',
  CONSTRAINT shift_instance_order CHECK (ended_at_ms > started_at_ms)
);

CREATE TABLE IF NOT EXISTS production_context (
  production_context_id TEXT PRIMARY KEY,
  equipment_id          TEXT NOT NULL REFERENCES equipment (equipment_id) ON DELETE CASCADE,
  effective_from_ms     INTEGER NOT NULL,
  effective_to_ms       INTEGER,
  product_ref           TEXT,
  work_order_ref        TEXT,
  planned_cycle_ms      INTEGER,
  target_quantity       INTEGER,
  source                TEXT NOT NULL CHECK (source IN ('manual', 'mes', 'import')),
  note                  TEXT NOT NULL DEFAULT '',
  CONSTRAINT production_context_order CHECK (effective_to_ms IS NULL OR effective_to_ms > effective_from_ms)
);

CREATE INDEX IF NOT EXISTS idx_production_context_equipment
  ON production_context (equipment_id, effective_from_ms DESC);

CREATE TABLE IF NOT EXISTS equipment_operating_state (
  state_id        TEXT PRIMARY KEY,
  equipment_id    TEXT NOT NULL REFERENCES equipment (equipment_id) ON DELETE CASCADE,
  state           TEXT NOT NULL CHECK (state IN ('running', 'idle', 'stopped', 'fault', 'unknown')),
  source          TEXT NOT NULL CHECK (source IN ('plc', 'sensor', 'rule-derived', 'manual')),
  started_at_ms   INTEGER NOT NULL,
  ended_at_ms     INTEGER,
  note            TEXT NOT NULL DEFAULT '',
  evidence        TEXT NOT NULL DEFAULT '[]',
  CONSTRAINT operating_state_order CHECK (ended_at_ms IS NULL OR ended_at_ms > started_at_ms)
);

CREATE INDEX IF NOT EXISTS idx_operating_state_equipment
  ON equipment_operating_state (equipment_id, started_at_ms DESC);

CREATE TABLE IF NOT EXISTS downtime_reason_definition (
  reason_id   TEXT PRIMARY KEY,
  code        TEXT NOT NULL UNIQUE,
  name        TEXT NOT NULL,
  category    TEXT NOT NULL,
  metadata    TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS downtime_record (
  downtime_id      TEXT PRIMARY KEY,
  equipment_id     TEXT NOT NULL REFERENCES equipment (equipment_id) ON DELETE CASCADE,
  reason_id        TEXT REFERENCES downtime_reason_definition (reason_id),
  started_at_ms    INTEGER NOT NULL,
  ended_at_ms      INTEGER,
  source           TEXT NOT NULL,
  confirmed        INTEGER NOT NULL DEFAULT 0,
  evidence         TEXT NOT NULL DEFAULT '[]',
  note             TEXT NOT NULL DEFAULT '',
  CONSTRAINT downtime_order CHECK (ended_at_ms IS NULL OR ended_at_ms > started_at_ms)
);

CREATE INDEX IF NOT EXISTS idx_downtime_equipment
  ON downtime_record (equipment_id, started_at_ms DESC);

CREATE TABLE IF NOT EXISTS count_record (
  count_id              TEXT PRIMARY KEY,
  equipment_id          TEXT NOT NULL REFERENCES equipment (equipment_id) ON DELETE CASCADE,
  kind                  TEXT NOT NULL CHECK (kind IN ('production', 'good', 'scrap', 'rework')),
  quantity              INTEGER NOT NULL CHECK (quantity >= 0),
  started_at_ms         INTEGER NOT NULL,
  ended_at_ms           INTEGER NOT NULL,
  source                TEXT NOT NULL CHECK (source IN ('plc', 'sensor', 'manual', 'mes')),
  production_context_id TEXT REFERENCES production_context (production_context_id),
  evidence              TEXT NOT NULL DEFAULT '[]',
  CONSTRAINT count_order CHECK (ended_at_ms >= started_at_ms)
);

CREATE INDEX IF NOT EXISTS idx_count_record_equipment
  ON count_record (equipment_id, started_at_ms DESC);

CREATE TABLE IF NOT EXISTS metric_definition (
  metric_id   TEXT PRIMARY KEY,
  key         TEXT NOT NULL,
  name        TEXT NOT NULL,
  unit        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  UNIQUE (key, name)
);

CREATE TABLE IF NOT EXISTS metric_rule_version (
  metric_rule_version_id TEXT PRIMARY KEY,
  metric_id              TEXT NOT NULL REFERENCES metric_definition (metric_id),
  version                TEXT NOT NULL,
  requires               TEXT NOT NULL DEFAULT '[]',
  formula                TEXT NOT NULL DEFAULT '',
  verified               INTEGER NOT NULL DEFAULT 0,
  effective_from_ms      INTEGER NOT NULL,
  effective_to_ms        INTEGER,
  UNIQUE (metric_id, version)
);

-- ---------------- 配置版本（草稿 → 校验 → 生效 → 历史 → 回滚） ----------------
CREATE TABLE IF NOT EXISTS config_version (
  config_version_id TEXT PRIMARY KEY,
  kind              TEXT NOT NULL,
  version           TEXT NOT NULL,
  status            TEXT NOT NULL CHECK (status IN ('draft', 'approved', 'active', 'archived', 'rejected')),
  payload           TEXT NOT NULL,
  issues            TEXT NOT NULL DEFAULT '[]',
  created_at_ms     INTEGER NOT NULL,
  activated_at_ms   INTEGER,
  note              TEXT NOT NULL DEFAULT '',
  submitted_by                   TEXT,
  approved_by                    TEXT,
  approved_at_ms                 INTEGER,
  approved_digest                TEXT,
  content_digest                 TEXT,
  effective_from_ms              INTEGER,
  effective_to_ms                INTEGER,
  data_source_mode               TEXT,
  field_verified                 INTEGER,
  activated_by                   TEXT,
  origin                         TEXT NOT NULL DEFAULT 'submit',
  source_config_version_id       TEXT,
  process_profile_json           TEXT,
  -- P011 W2-R01（017）：未来发布计划（scheduled plan）的执行证据
  scheduled_at_ms                INTEGER,
  apply_attempts                 INTEGER NOT NULL DEFAULT 0,
  apply_failure_code             TEXT,
  apply_failure_at_ms            INTEGER,
  apply_failure_detail           TEXT,
  superseded_by_config_version_id TEXT
);

CREATE TABLE IF NOT EXISTS config_version_scope (
  config_version_id TEXT NOT NULL,
  equipment_id      TEXT NOT NULL,
  PRIMARY KEY (config_version_id, equipment_id)
);

CREATE INDEX IF NOT EXISTS idx_config_version_scope_equipment
  ON config_version_scope (equipment_id);

CREATE INDEX IF NOT EXISTS idx_config_version_kind
  ON config_version (kind, status, created_at_ms DESC);

-- =============================================================================
-- P005.3 Replay Manifest 与配置审计（与 migrations/003 同源，幂等）
-- =============================================================================

CREATE TABLE IF NOT EXISTS replay_manifest (
  replay_id          TEXT PRIMARY KEY,
  created_at_ms      INTEGER NOT NULL,
  source             TEXT NOT NULL,
  replay_mode        TEXT NOT NULL CHECK (replay_mode IN ('verify', 'compare')),
  equipment_ids      TEXT NOT NULL DEFAULT '[]',
  range_from_ms      INTEGER NOT NULL,
  range_to_ms        INTEGER NOT NULL,
  event_count        INTEGER NOT NULL DEFAULT 0,
  event_digest       TEXT NOT NULL DEFAULT '',
  config_version_id  TEXT,
  config_snapshot    TEXT NOT NULL DEFAULT '{}',
  rule_versions      TEXT NOT NULL DEFAULT '[]',
  calculator_version TEXT NOT NULL,
  ordering_version   TEXT NOT NULL,
  evaluation_at_ms   INTEGER NOT NULL,
  status             TEXT NOT NULL CHECK (status IN ('created', 'running', 'completed', 'failed', 'cancelled')),
  started_at_ms      INTEGER,
  finished_at_ms     INTEGER,
  duration_ms        INTEGER,
  error_code         TEXT,
  error_message      TEXT,
  report             TEXT NOT NULL DEFAULT '{}',
  report_digest      TEXT,
  verification_status TEXT NOT NULL DEFAULT 'not-applicable',
  drift_of           TEXT,
  compare_baseline_rule TEXT,
  compare_candidate_rule TEXT,
  input_snapshot_at_ms INTEGER,
  actor              TEXT NOT NULL DEFAULT 'system'
);

CREATE INDEX IF NOT EXISTS idx_replay_manifest_created ON replay_manifest (created_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_replay_manifest_status ON replay_manifest (status, created_at_ms DESC);

CREATE TABLE IF NOT EXISTS config_audit (
  audit_id     TEXT PRIMARY KEY,
  at_ms        INTEGER NOT NULL,
  operation    TEXT NOT NULL,
  target_kind  TEXT NOT NULL,
  target_id    TEXT NOT NULL,
  from_version TEXT,
  to_version   TEXT,
  actor        TEXT NOT NULL,
  result       TEXT NOT NULL CHECK (result IN ('success', 'failure')),
  error_code   TEXT,
  detail       TEXT NOT NULL DEFAULT '{}',
  request_id   TEXT,
  trace_id     TEXT,
  scope_equipment_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_config_audit_target ON config_audit (target_kind, target_id, at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_config_audit_time ON config_audit (at_ms DESC);

-- ==================================================================
-- P009 · 版本化工艺内核持久化（影子 / Process Replay / 权威路由）
-- ==================================================================

CREATE TABLE IF NOT EXISTS process_snapshot (
  snapshot_id        TEXT PRIMARY KEY,
  equipment_id       TEXT NOT NULL,
  profile_version_id TEXT NOT NULL,
  profile_json       TEXT NOT NULL,
  plan_json          TEXT NOT NULL,
  bindings_json      TEXT NOT NULL,
  capabilities_json  TEXT NOT NULL,
  plan_digest        TEXT NOT NULL,
  policy_json        TEXT NOT NULL,
  policy_digest      TEXT NOT NULL,
  policy_version     TEXT NOT NULL,
  engine_version     TEXT NOT NULL,
  ordering_version   TEXT NOT NULL,
  effective_from_ms  INTEGER NOT NULL,
  effective_to_ms    INTEGER,
  approved_by        TEXT,
  published_at_ms    INTEGER NOT NULL,
  content_digest     TEXT NOT NULL,
  UNIQUE (equipment_id, profile_version_id, policy_digest)
);

CREATE TABLE IF NOT EXISTS process_run (
  run_id           TEXT PRIMARY KEY,
  mode             TEXT NOT NULL CHECK (mode IN ('SHADOW', 'REPLAY', 'PRIMARY_VALIDATION')),
  equipment_id     TEXT NOT NULL,
  snapshot_id      TEXT NOT NULL,
  from_ms          INTEGER NOT NULL,
  to_ms            INTEGER NOT NULL,
  evaluation_at_ms INTEGER NOT NULL,
  watermark_ms     INTEGER,
  input_digest     TEXT NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('COMPLETE', 'PROVISIONAL', 'INDETERMINATE', 'FAILED')),
  error_code       TEXT,
  result_digest    TEXT,
  evidence_digest  TEXT,
  provenance_json  TEXT NOT NULL,
  started_at_ms    INTEGER NOT NULL,
  finished_at_ms   INTEGER,
  retry_count      INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS process_checkpoint (
  equipment_id        TEXT NOT NULL,
  profile_version_id  TEXT NOT NULL,
  policy_digest       TEXT NOT NULL,
  state_json          TEXT NOT NULL,
  state_digest        TEXT NOT NULL,
  cursor_ms           INTEGER NOT NULL,
  finalized_through_ms INTEGER,
  updated_at_ms       INTEGER NOT NULL,
  PRIMARY KEY (equipment_id, profile_version_id, policy_digest)
);

CREATE TABLE IF NOT EXISTS process_derived (
  instance_id       TEXT PRIMARY KEY,
  run_id            TEXT NOT NULL,
  equipment_id      TEXT NOT NULL,
  profile_version_id TEXT NOT NULL,
  kind              TEXT NOT NULL CHECK (kind IN ('phase', 'action', 'cycle', 'anomaly')),
  definition_id     TEXT NOT NULL,
  start_at_ms       INTEGER NOT NULL,
  end_at_ms         INTEGER,
  lifecycle_status  TEXT NOT NULL,
  evaluation_status TEXT NOT NULL,
  count_candidate   INTEGER,
  payload_json      TEXT NOT NULL,
  result_digest     TEXT NOT NULL,
  revision          INTEGER NOT NULL DEFAULT 1,
  recorded_at_ms    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_process_derived_window ON process_derived (equipment_id, start_at_ms);

CREATE TABLE IF NOT EXISTS process_authority (
  authority_id      TEXT PRIMARY KEY,
  equipment_id      TEXT NOT NULL,
  authority         TEXT NOT NULL CHECK (authority IN ('LEGACY_PRIMARY', 'PROCESS_PRIMARY')),
  effective_from_ms INTEGER NOT NULL,
  approved_by       TEXT,
  reason            TEXT NOT NULL,
  created_at_ms     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_process_authority_equipment ON process_authority (equipment_id, effective_from_ms);

CREATE TABLE IF NOT EXISTS process_replay_manifest_v2 (
  replay_id       TEXT PRIMARY KEY,
  engine_family   TEXT NOT NULL,
  equipment_id    TEXT NOT NULL,
  snapshot_id     TEXT NOT NULL,
  from_ms         INTEGER NOT NULL,
  to_ms           INTEGER NOT NULL,
  event_count     INTEGER NOT NULL,
  input_digest    TEXT NOT NULL,
  watermark_ms    INTEGER,
  evaluation_at_ms INTEGER NOT NULL,
  status          TEXT NOT NULL,
  error_code      TEXT,
  result_digest   TEXT,
  output_json     TEXT,
  created_at_ms   INTEGER NOT NULL,
  request_digest  TEXT
);

CREATE TABLE IF NOT EXISTS process_comparison (
  comparison_id  TEXT PRIMARY KEY,
  equipment_id   TEXT NOT NULL,
  run_id         TEXT NOT NULL,
  comparability  TEXT NOT NULL CHECK (comparability IN ('COMPARABLE', 'PARTIAL', 'NOT_COMPARABLE')),
  matched        INTEGER NOT NULL,
  mismatched     INTEGER NOT NULL,
  not_comparable INTEGER NOT NULL,
  payload_json   TEXT NOT NULL,
  created_at_ms  INTEGER NOT NULL
);

-- P009 F03：派生结果追加式修订（历史 revision 保留；latest 可确定性取得）
CREATE TABLE IF NOT EXISTS process_derived_revision (
  derived_key        TEXT NOT NULL,
  revision           INTEGER NOT NULL,
  run_id             TEXT NOT NULL,
  equipment_id       TEXT NOT NULL,
  profile_version_id TEXT NOT NULL,
  policy_digest      TEXT NOT NULL,
  engine_version     TEXT NOT NULL,
  kind               TEXT NOT NULL CHECK (kind IN ('phase', 'action', 'cycle', 'anomaly')),
  definition_id      TEXT NOT NULL,
  start_at_ms        INTEGER NOT NULL,
  end_at_ms          INTEGER,
  lifecycle_status   TEXT NOT NULL,
  evaluation_status  TEXT NOT NULL,
  count_candidate    INTEGER,
  payload_json       TEXT NOT NULL,
  content_digest     TEXT NOT NULL,
  recorded_at_ms     INTEGER NOT NULL,
  PRIMARY KEY (derived_key, revision)
);
CREATE INDEX IF NOT EXISTS idx_derived_revision_latest ON process_derived_revision (equipment_id, kind, start_at_ms);


-- P009 F06：影子任务持久化队列（重启可恢复、背压、人工恢复）
CREATE TABLE IF NOT EXISTS process_shadow_job (
  job_key          TEXT PRIMARY KEY,
  equipment_id     TEXT NOT NULL,
  snapshot_id      TEXT NOT NULL,
  event_ids_json   TEXT NOT NULL DEFAULT '[]',
  input_digest     TEXT NOT NULL,
  from_ms          INTEGER NOT NULL,
  to_ms            INTEGER NOT NULL,
  evaluation_at_ms INTEGER NOT NULL,
  watermark_ms     INTEGER,
  status           TEXT NOT NULL CHECK (status IN ('QUEUED','RUNNING','SUCCEEDED','FAILED','BACKPRESSURE','NEEDS_ATTENTION')),
  attempts         INTEGER NOT NULL DEFAULT 0,
  max_attempts     INTEGER NOT NULL DEFAULT 3,
  last_error       TEXT,
  revision         INTEGER NOT NULL DEFAULT 1,
  run_id           TEXT,
  created_at_ms    INTEGER NOT NULL,
  updated_at_ms    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_shadow_job_status ON process_shadow_job (status, updated_at_ms);

-- =============================================================================
-- P011 W4（018）· 外部集成：导入收据（幂等/重试/失败诊断）与对账运行摘要
-- 说明：只记录**外部身份 ↔ 业务事实**的对应与处理收据；事实本身仍只在 business_fact（不建第二套账本）。
CREATE TABLE IF NOT EXISTS integration_ingest_receipt (
  receipt_id        TEXT PRIMARY KEY,
  source            TEXT NOT NULL,
  adapter_version   TEXT NOT NULL,
  external_id       TEXT NOT NULL,
  external_version  TEXT NOT NULL,
  external_kind     TEXT NOT NULL,
  equipment_id      TEXT NOT NULL,
  content_digest    TEXT NOT NULL,
  identity_key      TEXT NOT NULL,
  result            TEXT NOT NULL CHECK (result IN ('IMPORTED','IDEMPOTENT_REPLAY','CONFLICT','REJECTED','FAILED')),
  error_code        TEXT,
  error_message     TEXT,
  fact_id           TEXT,
  root_fact_id      TEXT,
  revision          INTEGER,
  reason_code       TEXT,
  evidence_refs     TEXT NOT NULL DEFAULT '[]',
  attempts          INTEGER NOT NULL DEFAULT 0,
  correlation_id    TEXT,
  at_ms             INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_integration_receipt_identity
  ON integration_ingest_receipt (source, external_id, external_version, at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_integration_receipt_source_time
  ON integration_ingest_receipt (source, at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_integration_receipt_identity_key
  ON integration_ingest_receipt (identity_key);

CREATE TABLE IF NOT EXISTS integration_reconcile_run (
  run_id            TEXT PRIMARY KEY,
  source            TEXT NOT NULL,
  at_ms             INTEGER NOT NULL,
  external_count    INTEGER NOT NULL,
  summary_json      TEXT NOT NULL,
  summary_digest    TEXT NOT NULL,
  actor             TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_integration_reconcile_source_time
  ON integration_reconcile_run (source, at_ms DESC);

-- P010 W5-A 冻结设计：业务事实账本 / 策略 / 授权 / 指标评价（迁移 012 + 013）
-- 与 schema.postgres.sql 表/列一一对应；方言差异：BIGINT→INTEGER、JSONB→TEXT、
-- DOUBLE PRECISION→REAL。CHECK 约束两方言语义一致。
-- =============================================================================

-- 012_business_fact_ledger · 事实账本（PK 即 expectedRevision CAS；可空唯一阻止分叉）
CREATE TABLE IF NOT EXISTS business_fact (
  root_fact_id      TEXT   NOT NULL,
  revision          INTEGER NOT NULL,
  fact_id           TEXT   NOT NULL,
  kind              TEXT   NOT NULL,
  equipment_id      TEXT   NOT NULL,
  effective_from_ms INTEGER NOT NULL,
  effective_to_ms   INTEGER,
  payload_json      TEXT   NOT NULL,
  source            TEXT   NOT NULL,
  source_ref        TEXT   NOT NULL,
  recorded_at_ms    INTEGER NOT NULL,
  recorded_by       TEXT   NOT NULL,
  confirmed_at_ms   INTEGER,
  confirmed_by      TEXT,
  status            TEXT   NOT NULL,
  replaces_fact_id  TEXT,
  reason            TEXT   NOT NULL DEFAULT '',
  evidence_refs     TEXT   NOT NULL DEFAULT '[]',
  idempotency_key   TEXT   NOT NULL,
  content_digest    TEXT   NOT NULL,
  applied_at_ms     INTEGER NOT NULL,
  PRIMARY KEY (root_fact_id, revision),
  CONSTRAINT business_fact_revision_order CHECK (revision >= 1),
  CONSTRAINT business_fact_interval_order CHECK (effective_to_ms IS NULL OR effective_to_ms > effective_from_ms),
  CONSTRAINT business_fact_replacement CHECK (
    (revision = 1 AND replaces_fact_id IS NULL) OR (revision > 1 AND replaces_fact_id IS NOT NULL)
  ),
  CONSTRAINT business_fact_no_self_replace CHECK (replaces_fact_id IS NULL OR replaces_fact_id <> fact_id),
  CONSTRAINT business_fact_confirmation CHECK (
    status <> 'CONFIRMED' OR (confirmed_by IS NOT NULL AND confirmed_at_ms IS NOT NULL)
  ),
  CONSTRAINT business_fact_status CHECK (status IN ('DRAFT','CONFIRMED','SUPERSEDED','REJECTED')),
  CONSTRAINT business_fact_source CHECK (
    source IN ('MANUAL','PLC','SENSOR','RULE_DERIVED','MES','QMS','OTHER_SYSTEM')
  ),
  CONSTRAINT business_fact_kind CHECK (
    kind IN ('shift.template','shift.occurrence','planned.stop','production.context','ideal.cycle',
             'production.count','quality.count','operating.state','downtime.event','downtime.reason')
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_business_fact_id ON business_fact (fact_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_business_fact_idem ON business_fact (idempotency_key);
CREATE UNIQUE INDEX IF NOT EXISTS idx_business_fact_replace ON business_fact (replaces_fact_id);
CREATE INDEX IF NOT EXISTS idx_business_fact_scope_time ON business_fact (equipment_id, kind, effective_from_ms, effective_to_ms);
CREATE INDEX IF NOT EXISTS idx_business_fact_status ON business_fact (equipment_id, status, effective_from_ms);

CREATE TABLE IF NOT EXISTS business_fact_supersession (
  fact_id                TEXT PRIMARY KEY,
  superseded_by_revision INTEGER NOT NULL,
  superseded_by_fact_id  TEXT NOT NULL,
  superseded_at_ms       INTEGER NOT NULL,
  CONSTRAINT business_fact_supersession_revision CHECK (superseded_by_revision >= 2)
);
CREATE INDEX IF NOT EXISTS idx_business_fact_supersession_successor ON business_fact_supersession (superseded_by_fact_id);

CREATE TABLE IF NOT EXISTS business_policy (
  policy_id            TEXT   NOT NULL,
  version              TEXT   NOT NULL,
  kind                 TEXT   NOT NULL,
  status               TEXT   NOT NULL,
  approved_by          TEXT,
  approved_at_ms       INTEGER,
  scope_kinds          TEXT   NOT NULL DEFAULT '[]',
  scope_equipment_ids  TEXT   NOT NULL DEFAULT '[]',
  precedence_json      TEXT   NOT NULL DEFAULT '[]',
  content_digest       TEXT   NOT NULL,
  created_at_ms        INTEGER NOT NULL,
  PRIMARY KEY (policy_id, version),
  CONSTRAINT business_policy_status CHECK (status IN ('APPROVED','DRAFT')),
  CONSTRAINT business_policy_approval CHECK (
    status <> 'APPROVED' OR (approved_by IS NOT NULL AND approved_at_ms IS NOT NULL)
  )
);

CREATE TABLE IF NOT EXISTS business_approval_policy (
  policy_id      TEXT   NOT NULL,
  version        TEXT   NOT NULL,
  status         TEXT   NOT NULL,
  approved_by    TEXT,
  approved_at_ms INTEGER,
  bindings_json  TEXT   NOT NULL DEFAULT '[]',
  content_digest TEXT   NOT NULL,
  created_at_ms  INTEGER NOT NULL,
  PRIMARY KEY (policy_id, version),
  CONSTRAINT business_approval_policy_status CHECK (status IN ('APPROVED','DRAFT')),
  CONSTRAINT business_approval_policy_approval CHECK (
    status <> 'APPROVED' OR (approved_by IS NOT NULL AND approved_at_ms IS NOT NULL)
  )
);

CREATE TABLE IF NOT EXISTS business_principal (
  subject        TEXT   PRIMARY KEY,
  display_name   TEXT   NOT NULL DEFAULT '',
  kind           TEXT   NOT NULL,
  status         TEXT   NOT NULL,
  created_at_ms  INTEGER NOT NULL,
  disabled_at_ms INTEGER,
  CONSTRAINT business_principal_kind CHECK (kind IN ('USER','SERVICE')),
  CONSTRAINT business_principal_status CHECK (status IN ('ACTIVE','DISABLED'))
);

CREATE TABLE IF NOT EXISTS business_credential (
  credential_id TEXT   PRIMARY KEY,
  subject       TEXT   NOT NULL REFERENCES business_principal (subject),
  token_digest  TEXT   NOT NULL,
  token_bits    INTEGER NOT NULL DEFAULT 256,
  created_at_ms INTEGER NOT NULL,
  revoked_at_ms INTEGER,
  expires_at_ms INTEGER,
  CONSTRAINT business_credential_token_bits CHECK (token_bits >= 128)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_business_credential_digest ON business_credential (token_digest);
CREATE INDEX IF NOT EXISTS idx_business_credential_subject ON business_credential (subject, revoked_at_ms);

CREATE TABLE IF NOT EXISTS business_role_grant (
  grant_id      TEXT   PRIMARY KEY,
  subject       TEXT   NOT NULL REFERENCES business_principal (subject),
  role          TEXT   NOT NULL,
  scope_kind    TEXT   NOT NULL,
  scope_id      TEXT   NOT NULL,
  granted_by    TEXT   NOT NULL,
  granted_at_ms INTEGER NOT NULL,
  revoked_at_ms INTEGER,
  CONSTRAINT business_role_grant_role CHECK (role IN ('recorder','confirmer','approver','reader')),
  CONSTRAINT business_role_grant_scope CHECK (scope_kind IN ('EQUIPMENT','LINE','PLANT'))
);
CREATE INDEX IF NOT EXISTS idx_business_role_grant_subject ON business_role_grant (subject, role, scope_id);
CREATE INDEX IF NOT EXISTS idx_business_role_grant_scope ON business_role_grant (scope_kind, scope_id, revoked_at_ms);

CREATE TABLE IF NOT EXISTS metric_evaluation (
  evaluation_key      TEXT   NOT NULL,
  revision            INTEGER NOT NULL,
  evaluation_id       TEXT   NOT NULL,
  metric_key          TEXT   NOT NULL,
  equipment_id        TEXT   NOT NULL,
  window_from_ms      INTEGER NOT NULL,
  window_to_ms        INTEGER NOT NULL,
  context_ref         TEXT,
  definition_version  TEXT   NOT NULL,
  statistical_basis   TEXT   NOT NULL,
  value               REAL,
  readiness           TEXT   NOT NULL,
  reason_codes        TEXT   NOT NULL DEFAULT '[]',
  missing_inputs      TEXT   NOT NULL DEFAULT '[]',
  input_facts_digest  TEXT   NOT NULL,
  input_digest        TEXT   NOT NULL,
  identity_digest     TEXT   NOT NULL,
  fact_set_digest     TEXT   NOT NULL,
  result_digest       TEXT   NOT NULL,
  snapshot_json       TEXT   NOT NULL,
  snapshot_digest     TEXT   NOT NULL,
  replay_input_json   TEXT   NOT NULL,
  replay_input_digest TEXT   NOT NULL,
  replayability       TEXT   NOT NULL DEFAULT 'COMPLETE',
  basis_mode          TEXT   NOT NULL DEFAULT 'ORIGINAL',
  evaluation_at_ms    INTEGER NOT NULL,
  created_at_ms       INTEGER NOT NULL,
  recorded_by         TEXT   NOT NULL,
  PRIMARY KEY (evaluation_key, revision),
  CONSTRAINT metric_evaluation_revision_order CHECK (revision >= 1),
  CONSTRAINT metric_evaluation_window_order CHECK (window_to_ms > window_from_ms),
  CONSTRAINT metric_evaluation_readiness CHECK (
    readiness IN ('READY','ESTIMATED','INSUFFICIENT_DATA','INVALID')
  ),
  CONSTRAINT metric_evaluation_statistical_basis CHECK (statistical_basis IN ('PLANNED_PRODUCTION','WINDOW')),
  CONSTRAINT metric_evaluation_replayability CHECK (replayability IN ('COMPLETE','PARTIAL','IRRECOVERABLE')),
  CONSTRAINT metric_evaluation_basis_mode CHECK (basis_mode IN ('ORIGINAL','CURRENT'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_metric_evaluation_id ON metric_evaluation (evaluation_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_metric_evaluation_identity ON metric_evaluation (evaluation_key, identity_digest);
CREATE INDEX IF NOT EXISTS idx_metric_evaluation_scope ON metric_evaluation (equipment_id, metric_key, window_from_ms DESC);

CREATE TABLE IF NOT EXISTS metric_evaluation_evidence (
  evaluation_key TEXT    NOT NULL,
  revision       INTEGER NOT NULL,
  fact_id        TEXT    NOT NULL,
  fact_revision  INTEGER NOT NULL,
  content_digest TEXT    NOT NULL,
  roles          TEXT    NOT NULL DEFAULT '[]',
  used_by        TEXT    NOT NULL DEFAULT '[]',
  PRIMARY KEY (evaluation_key, revision, fact_id, fact_revision),
  CONSTRAINT metric_evaluation_evidence_revision_order CHECK (revision >= 1),
  CONSTRAINT metric_evaluation_evidence_fact_revision CHECK (fact_revision >= 1)
);
CREATE INDEX IF NOT EXISTS idx_metric_evaluation_evidence_fact ON metric_evaluation_evidence (fact_id, fact_revision);

-- 014 · W5-B6 正式生产计数闭环（D-B6-1/D-B6-2 落地）
-- SQLite 无 NUMERIC 精度语义：用 REAL，但服务层以十进制字符串规范化后比较（见 countMapping.ts）
CREATE TABLE IF NOT EXISTS business_count_mapping (
  mapping_id             TEXT   NOT NULL,
  version                TEXT   NOT NULL,
  quantity_per_candidate REAL   NOT NULL,
  unit                   TEXT   NOT NULL,
  count_slot_id          TEXT   NOT NULL,
  status                 TEXT   NOT NULL,
  approved_by            TEXT,
  approved_at_ms         INTEGER,
  approval_ref           TEXT,
  equipment_ids_json     TEXT   NOT NULL DEFAULT '[]',
  candidate_scope_json   TEXT   NOT NULL DEFAULT '[]',
  content_digest         TEXT   NOT NULL,
  created_at_ms          INTEGER NOT NULL,
  PRIMARY KEY (mapping_id, version),
  CONSTRAINT business_count_mapping_status CHECK (status IN ('APPROVED','DRAFT','RETIRED')),
  CONSTRAINT business_count_mapping_approval CHECK (
    status <> 'APPROVED' OR (approved_by IS NOT NULL AND approved_at_ms IS NOT NULL AND approval_ref IS NOT NULL)
  ),
  CONSTRAINT business_count_mapping_quantity CHECK (quantity_per_candidate > 0),
  CONSTRAINT business_count_mapping_identity CHECK (
    length(mapping_id) > 0 AND length(version) > 0 AND length(unit) > 0
    AND length(count_slot_id) > 0 AND length(content_digest) > 0
  )
);
CREATE INDEX IF NOT EXISTS idx_business_count_mapping_scope ON business_count_mapping (status, count_slot_id);

CREATE TABLE IF NOT EXISTS business_cycle_candidate_claim (
  equipment_id           TEXT   NOT NULL,
  candidate_instance_id  TEXT   NOT NULL,
  fact_id                TEXT   NOT NULL,
  derived_key            TEXT   NOT NULL,
  derived_revision       INTEGER NOT NULL,
  content_digest         TEXT   NOT NULL,
  claimed_at_ms          INTEGER NOT NULL,
  -- 多候选确认产生的 N 条 claim 共享**同一个** production.count.fact_id：
  -- fact_id 只保留普通查询索引（不做唯一约束），唯一性只在候选身份上。
  CONSTRAINT business_cycle_candidate_claim_identity UNIQUE (equipment_id, candidate_instance_id),
  CONSTRAINT business_cycle_candidate_claim_revision CHECK (derived_revision >= 1)
);
CREATE INDEX IF NOT EXISTS idx_business_cycle_candidate_claim_derived ON business_cycle_candidate_claim (derived_key);
CREATE INDEX IF NOT EXISTS idx_business_cycle_candidate_claim_fact ON business_cycle_candidate_claim (fact_id);

-- P012 / W2-2：平台账号密码凭据（scrypt + 每用户唯一盐；禁止明文/普通 SHA-256）
CREATE TABLE IF NOT EXISTS business_password_credential (
  subject TEXT PRIMARY KEY,
  algorithm TEXT NOT NULL,
  params_json TEXT NOT NULL,
  salt TEXT NOT NULL,
  hash TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  CONSTRAINT business_password_credential_algo CHECK (algorithm IN ('scrypt'))
);

-- P012 / W2-2：服务端会话（只存 session token 的 SHA-256 摘要；过期/撤销即失效）
CREATE TABLE IF NOT EXISTS business_session (
  session_id TEXT PRIMARY KEY,
  subject TEXT NOT NULL,
  token_digest TEXT NOT NULL UNIQUE,
  issued_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  revoked_at_ms INTEGER,
  last_seen_at_ms INTEGER,
  user_agent_hash TEXT,
  client_ip_hash TEXT
);
CREATE INDEX IF NOT EXISTS idx_business_session_subject ON business_session (subject);
CREATE INDEX IF NOT EXISTS idx_business_session_expires ON business_session (expires_at_ms);

-- P012 / W2-2：初始管理员一次性初始化标记（单行；完成后永不重复执行；不含任何密码材料）
CREATE TABLE IF NOT EXISTS platform_bootstrap (
  bootstrap_key TEXT PRIMARY KEY,
  subject TEXT NOT NULL,
  completed_at_ms INTEGER NOT NULL,
  actor_note TEXT,
  CONSTRAINT platform_bootstrap_single CHECK (bootstrap_key = 'admin')
);
