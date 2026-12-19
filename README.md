# Claude Agent

HTTP SSE Agent 服务：接收对话请求，调用 Claude CLI 进程（含 MCP 工具与全局 skills），以 Server-Sent Events 流式返回响应。独立于企微机器人部署。

设计文档见 [docs/DESIGN.md](./docs/DESIGN.md)。

## 接口

### 健康检查

```
GET /health
```

返回状态、活跃 session 数与活跃 Claude 进程数。

### 对话（SSE）

```
POST /agent/chat
Content-Type: application/json
Authorization: Bearer <token>    ← AGENT_AUTH_TOKEN 非空时必带

{
  "session_id": "可选，不传则新建",
  "message": "必填，用户消息",
  "trace_id": "必填，串联 agent 处理路径"
}
```

响应为 `text/event-stream`：

- 响应头 `X-Session-Id`：下次请求带回以续接会话
- 响应头 `X-Trace-Id`：与请求 `trace_id` 一致
- 事件 `text`（`data.content` 文本片段）、`tool_use`（`data.name`）、`done`、`error`（`data.message`）

示例：

```bash
curl -N -X POST http://localhost:3001/agent/chat \
  -H 'Content-Type: application/json' \
  -d '{"message":"测试skill","trace_id":"demo-trace-001"}'
```

## 目录结构

```
├── src/           # 服务代码（server、managers、utils）
├── docs/          # 设计文档
├── skills/        # 全局 skills，容器内挂载为 Claude 用户级 skills
├── docker/        # 构建 / 启动 / 日志脚本
├── Dockerfile
├── mcp-config.json
└── .env.example
```

## 部署

```bash
cp .env.example .env      # 填入 CLAUDE_API_KEY 等配置
./docker/app_build.sh     # 构建镜像
./docker/app_start.sh     # 启动容器（默认端口 127.0.0.1:3001）
./docker/logs.sh          # 跟踪日志
```

容器要点：

- 以非 root 用户 `claude` 运行，Claude 进程带 `--dangerously-skip-permissions`
- `skills/`、`mcp-config.json` 为宿主机只读挂载，改动后 `docker restart claude_agent` 生效，无需重建镜像
- `workspace/`、`logs/` 为可写挂载，分别存放各 session 工作目录与应用日志

## 配置

主要环境变量（完整见 `.env.example`）：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `PORT` | 3000 | 容器内监听端口 |
| `CLAUDE_API_KEY` | — | Claude API Key（必填） |
| `CLAUDE_IDLE_TIMEOUT` | 120000 | Claude 进程空闲超时（毫秒） |
| `MCP_CONFIG_PATH` | /app/mcp-config.json | MCP 配置路径 |
| `SESSION_TIMEOUT` | 1800000 | 会话 TTL（毫秒） |
| `MAX_CONCURRENT_SESSIONS` | 20 | 全局并发上限 |
| `AGENT_AUTH_TOKEN` | 空 | 非空时启用 Bearer 认证 |
