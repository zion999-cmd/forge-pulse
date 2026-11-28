# 采集资源模型（P004）

- 对应提案：§5（采集资源模型）、§12 V2/V3/V4
- 表：`collector` / `acquisition_endpoint` / `acquisition_channel` / `signal_point` / `signal_binding`

## 1. 为什么要把地址从设备上拿掉

POC 里设备自带 `modbus.host/port/unitId`，隐含"一设备一模块"。
产品现场会出现：一个 I/O 模块带多台设备、一台设备跨两个模块、换模块不改设备身份。
因此把连接信息下沉为 **端点**，把寄存器地址下沉为 **通道**，设备只保留逻辑点位。

```
SignalPoint（逻辑，业务身份）
   └── SignalBinding（时间区间 + 配置版本）
          └── AcquisitionChannel（registerType / address / bit / activeLevel / debounce）
                 └── AcquisitionEndpoint（protocol / host / port / unitId / poll / timeout）
                        └── Collector（运行实例 / configVersion）
```

## 2. 三类"多对多"如何落地

| 场景 | 配置方式 | 代码行为 | 验证 |
| --- | --- | --- | --- |
| 一个端点服务多台设备 | 多个 `signal_point` 的绑定指向同一端点的不同地址 | `compileCollectorDevices()` 按 `equipmentId` 分组，产出多个轮询实例（`instanceId = equipmentId@endpointId`），事件仍按设备归属 | V2 |
| 一台设备用多个端点 | 该设备的不同点位绑定到不同端点 | 同一 `equipmentId` 出现多个轮询实例；事件进入同一设备流，各自带 `quality` / `observedAt` | V3 |
| 一个端点承载多设备多通道 | 通道 `address` 段划分 | 见上 | V2 |

`instanceId` 只用于区分轮询器/健康统计，**不进入事件**（事件仍以 `equipmentId` + `pointId` 表达归属）。

## 3. 换模块不改历史

`signal_binding` 带 `effectiveFrom/effectiveTo/configVersion`：

1. 关闭旧绑定（`effectiveTo = T`）；
2. 新增绑定指向新通道（`effectiveFrom = T`）；
3. `pointId` 不变 → 历史事件、`dedupe_key`、周期证据链全部保持。

配置校验会拒绝同一时刻重叠的活动绑定（`binding.conflict`）。

## 4. 点位扩展（V4）

- 新增点位 = 新增 `signal_point` + `signal_binding`，**不修改既有行**；
- 规则通过角色绑定取信号（`start` / `bottom` / `release` / `arc` / 自定义），与 DI 序号无关；
- 新增 `aux` 点位不进入任何规则角色 → 不产生未定义工艺阶段（V4 断言阶段集合只含已定义键）。

## 5. 采集端配置编译

`server/src/domain/plant.ts`：

```ts
compileCollectorDevices(plant, collectorId, at)
// → CollectorDeviceConfig[]
//   { equipmentId, instanceId, host, port, unitId,
//     pollIntervalMs, timeoutMs, points[] }
```

- 只编译该采集器下、`status=active` 的端点；
- 点位绑定必须在该时刻生效，否则不采集（但保留在配置里，到期自动生效）；
- 输出直接喂给 P003 的 `Collector`，无需改动采集核心。

## 6. 明确不假设的事项

| 禁止假设 | 现状 |
| --- | --- |
| 每台设备一个 IP | 已解耦，端点可共享 |
| 每台设备最多 2 个 DI | V4 验证 3 点 |
| DI-01 必为动作起点 | 由 `signal_role_binding.role` 决定，与序号无关 |
| 采集模块与设备一对一 | V2/V3 验证共享与拆分 |
| 点位序号即地址 | 地址来自通道配置，可任意映射 |
