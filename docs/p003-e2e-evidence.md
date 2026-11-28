# P003 端到端协议验证证据（真实 TCP 链路）

- 执行时间：2026-11-28
- 结论：**模拟 Modbus TCP 从站 → 采集端 → IngestionService → 持久化 → API 查询** 全链路打通
- 性质：**模拟协议验证**。硬件（亿佰特 M31 等）尚未到货，本文结论不代表真实模块精度

---

## 1. 复现步骤

```bash
# 1) 服务端（写入接口需要 Token，未配置时返回 503）
INGEST_TOKEN=e2e-token PORT=8095 P002_DB=.data/e2e/e2e.sqlite npm run server

# 2) 四台设备的 Modbus TCP 模拟从站（真 TCP，按 6s 间隔回放动作）
npm run sim -- server/config/simulator.example.json

# 3) 采集端（复制 config 后指向 8095 与同一 Token）
npm run collector -- .data/e2e/collector.json
```

采集端配置见 `server/config/collector.example.json`（4 设备 7 点位，寄存器地址/极性/去抖/轮询全部配置化）。

---

## 2. 采集端输出（节选）

```
[collector] flush batch-collector-01-1795837936684-5: inserted=3 duplicates=0 rejected=0 queue=0
[collector] queue=0/5000 flushed=5 failed=0 retries=0 dropped=0
  - press01 online latency=2ms fails=0
  - press02 online latency=2ms fails=0
  - press03 online latency=2ms fails=0
  - welder01 online latency=2ms fails=0
[collector] flush batch-collector-01-1795837941096-6: inserted=4 duplicates=0 rejected=0 queue=0
[collector] flush batch-collector-01-1795837941899-7: inserted=4 duplicates=0 rejected=0 queue=0
```

## 3. 模拟从站真值日志（节选）

```
[sim] press02 动作 #2: press02.di01=1@1795837934625 press02.di02=1@1795837935526
                      press02.di02=0@1795837936027 press02.di01=0@1795837936379
[sim] welder01 动作 #3: welder01.di01=1@1795837940633 welder01.di01=0@1795837941434
```

真值：压力机下压段 = 1795837935526 − 1795837934625 = **901ms**；焊弧 = 1795837941434 − 1795837940633 = **801ms**。

## 4. 服务端查询结果（`GET /api/v1/cycles`）

```
count 4
  welder01 arc-duration   804 ms ok rule WELDER-RULE-v0.1-demo evidence 2
  press03  press-action   905 ms ok rule PRESS-RULE-v0.1-demo  evidence 4
  press02  press-action   905 ms ok rule PRESS-RULE-v0.1-demo  evidence 4
  press01  press-action   905 ms ok rule PRESS-RULE-v0.1-demo  evidence 4
```

| 指标 | 真值 | 链路结果 | 误差 |
| --- | --- | --- | --- |
| 压力机下压段 | 901ms | 905ms | **+4ms** |
| 焊弧时长 | 801ms | 804ms | **+3ms** |

误差来源：轮询观测（100ms 周期，落在相位内）与去抖窗口（40ms）— 采样必然晚于物理变化，因此误差为**单向正偏**，符合"观测时间 ≠ 物理动作精确时间"的契约约定。

## 5. 落库统计（`GET /api/v1/health`）

```
counts: equipment=4 signal_point=7 signal_event=35 system_event=4
        process_phase=24 cycle_record=8 ingest_batch=9
        equipment_state=4 acquisition_health=4 rule_definition=2
press01 online good lastSignal … gap None
press02 online good lastSignal … gap None
press03 online good lastSignal … gap None
welder01 online good lastSignal … gap None
```

## 6. 写入接口受控验证

```
$ curl -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' \
    -d '{"collectorId":"x","events":[]}' http://127.0.0.1:8095/api/v1/ingest
401     # 无 Bearer Token → 拒绝；服务端未配置 INGEST_TOKEN 时为 503 ingest_disabled
```

## 7. CSV 导出（`GET /api/v1/export/events`）

```
observed_at,equipment_id,equipment_name,kind,channel,point,value,quality,dedupe_key,collector_id
2026-11-28T03:52:10.676Z,press01,压力机 01,comm,,,online,good,press01|comm|1795837930676|online,collector-01
2026-11-28T03:52:10.677Z,press02,压力机 02,comm,,,online,good,press02|comm|1795837930677|online,collector-01
```

## 8. 未验证 / 不能承诺的部分

1. **真实硬件能力**：M31 是否支持输入锁存/计数、最小脉宽、响应抖动，均未验证；因此"短脉冲捕获"只按模拟条件如实记录（见 `docs/p003-verification.md` T12）。
2. **真实网络条件**：本机回环 latency ≈ 2ms；现场交换机、跨网段、丢包重传未验证。
3. **长时间稳定性**：本次为分钟级 smoke，非 24h 浸泡（P007 范围）。
4. **寄存器映射**：模拟布局为测试配置，**不是**亿佰特 M31 正式映射，现场需按手册与实测重新配置。
