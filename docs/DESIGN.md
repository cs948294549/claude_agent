# Claude Agent 设计方案

## 背景

独立于企微机器人的 HTTP Agent 服务，以 SSE（Server-Sent Events）流式返回 Claude 响应，底层调用 Claude 进程，支持多会话并发。

---

## 架构概览

```
Client
  │  POST /agent/chat  { session_id?, message, trace_id }
  │  Accept: text/event-stream
  ▼
HTTP Agent (Express)
  │
  ├─ 解析 session_id（无则新建）
  ├─ spawn Claude 进程
  │      --print --output-format=stream-json
  │      --resume <claude_uuid> / --session-id <new>
  │      --mcp-config ...
  │      --dangerously-skip-permissions
  │
  │  stdin ← message
  │  stdout (stream-json) → 解析 → SSE 事件 → HTTP Response
  └─ 进程退出 → 关闭 SSE 流
```

---

## 请求 / 响应设计

### 请求

```
POST /agent/chat
Content-Type: application/json
Authorization: Bearer <token>

{
  "session_id": "可选，不传则新建会话",
  "message": "用户消息",
  "trace_id": "必填，用于串联所有 agent 的处理路径"
}
```

### 响应头

```
Content-Type: text/event-stream
X-Session-Id: <session_id>    ← 客户端拿这个做下次 resume
X-Trace-Id: <trace_id>        ← 与请求 trace_id 一致，供下游串联
```

### SSE 事件类型

| event | data 字段 | 说明 |
|---|---|---|
| `text` | `content` | 文本片段，流式追加 |
| `tool_use` | `name` | Claude 正在调用工具（可选透出） |
| `done` | — | 本轮结束 |
| `error` | `message` | 错误信息 |

---

## Trace 链路

`trace_id` 为请求必填参数，用于串联一次调用在所有 agent 间的完整处理路径：

- 请求校验：缺失或为空直接返回 400
- 响应头：`X-Trace-Id` 透出
- 日志：HTTP 入口、Claude 进程 spawn、stderr、进程退出均带 `[trace_id]` 前缀，`grep '\[<trace_id>\]'` 可提取全链路

---

## Session 管理

- 服务端维护 `Map<session_id, claude_session_id>`（内存，单实例）
- 第一次请求：生成 `session_id`，用 `--session-id <claude_uuid>` 启动 Claude，init 事件回填真实 claude 会话 ID，建立映射
- 后续请求：带 `session_id` 过来，取出对应 `claude_uuid`，用 `--resume <claude_uuid>` 启动
- TTL：超过一定时间无请求则从 Map 清掉，下次自动开新会话
- 工作目录：每个 session 独立目录 `<WORKSPACE_BASE_PATH>/<session_id>`，Claude 进程以此为 cwd

---

## 并发模型

- **不同 session_id**：完全并发，各自独立 spawn Claude 进程，互不影响
- **同一 session_id**：队列化，同 session 的第二条请求等第一条进程退出后再 `--resume`，防止同一 Claude 会话被并发写入冲突
- **全局并发上限**：超过阈值（默认 20）直接返回 503，防止资源打爆

---

## 进程生命周期

- spawn 参数：`--print --output-format=stream-json --verbose --dangerously-skip-permissions --mcp-config <path>`
- 首个 Claude 进程的 `system/init` 事件携带真实会话 ID，回填到 session 映射供后续 `--resume`
- 空闲超时（默认 120 秒无 stdout 数据）SIGKILL 终止进程
- 客户端断连（`request.on('close')`）：SIGTERM 终止进程，2 秒后仍存活则 SIGKILL

---

## 其他注意点

1. **MCP 配置**：容器内挂载 `mcp-config.json`，宿主机编辑后重启容器生效
2. **认证**：`AGENT_AUTH_TOKEN` 非空时校验 `Authorization: Bearer <token>`
3. **skills**：宿主机 `skills/` 只读挂载到 `/app/claude-home/.claude/skills`，新增/修改 skill 无需重建镜像，重启容器生效
4. **运行用户**：镜像内以非 root 用户 `claude` 运行（Claude 禁止 root 配合 skip-permissions）
5. **多实例扩展**：单实例内存 session 足够；多实例部署时，负载均衡按 session_id 做粘性路由，无需分布式锁

---

## 目录结构

```
claude_agent/
├── src/
│   ├── server.js                       # Express 入口，SSE 路由，trace_id 校验
│   ├── managers/
│   │   ├── claude-process-manager.js   # spawn Claude、stream-json 解析、超时保护
│   │   └── session-manager.js          # session_id ↔ claude 会话映射，TTL 清理
│   └── utils/
│       └── logger.js
├── docs/
│   └── DESIGN.md                       # 本文档
├── skills/                             # 全局 skills，挂载到 claude-home
├── mcp-config.json
├── docker/
│   ├── app_build.sh
│   ├── app_start.sh
│   └── logs.sh
├── Dockerfile
└── README.md
```

---

*最后更新: 2026-12-19*
