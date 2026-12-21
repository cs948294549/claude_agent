---
name: zabbix-traffic-anomaly-check
description: 检测 Zabbix 自定义 95th 配额主机（dc07/dc09/dc03-95th-quota）的出口流量是否异常。用户说"检查下流量有没有异常""看下 current_bps 流量"或要求判断某出口/接口是否有异常流量时使用。
---

# 95th 配额流量异常检测

用 MCP 工具 `query_zabbix_port_traffic` 查询自定义主机上的 `current_bps` / `percentile_95th` 监控项，对比基线和阈值判断是否存在异常流量。

## 监控对象（固定不变）

三台主机，每台两个监控项：

| 主机 | 流量监控项 | 基线监控项 |
|---|---|---|
| `dc07-95th-quota` | `current_bps.eth1_47` | `percentile_95th.eth1_47` |
| `dc09-95th-quota` | `current_bps.eth1_47` | `percentile_95th.eth1_47` |
| `dc03-95th-quota` | `current_bps.eth1_47` | `percentile_95th.eth1_47` |

- `current_bps.eth1_47`：当前实时流量（bps，1 分钟 1 个点）
- `percentile_95th.eth1_47`：95 峰值（bps），正常基线参考

## 检测步骤

对三台主机分别执行：

1. **24 小时总览**：查 `current_bps.eth1_47` 最近 1440 分钟，取 `max`、`avg`、`top` 峰值点。
2. **最近 1 小时**：查 `current_bps.eth1_47` 最近 60 分钟，判断异常是否仍在持续。
3. **取基线**：查 `percentile_95th.eth1_47` 最近 1440 分钟，得到 95 基线值。
4. **看波形（可选）**：传 `raw=true` 拉某段时间的原始采样点，确认是毛刺还是持续突发。

调用示例：

```
query_zabbix_port_traffic(host="dc07-95th-quota", item_key="current_bps.eth1_47", last_minutes=1440, top_n=10)
```

## 判定规则

满足任一条件判为异常：

- 峰值 `max` 超过 95 基线（`percentile_95th`）的 2 倍，或超过 2 Gbps（基线通常 ~1 Gbps）；
- 最近 60 分钟 Top 点里多个点持续在 2 倍基线以上 → 持续性异常，而非偶发毛刺。

正常参考：基线约 1 Gbps 上下波动，95 峰值稳定在 ~0.95 Gbps，无 4 Gbps 以上的持续尖峰。

## 输出要求

用简短表格按主机汇总 24h 和最近 1h 的峰值/均值、95 基线，列出 Top 峰值时间点，给出每台是否异常、是否持续的结论及判定依据。

若需定位流量来源，可用 `query_flow_traffic` 查对应出口的明细 IP，或传 `raw=true` 查看具体波形。
