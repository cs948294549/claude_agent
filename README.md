# Claude Agent

HTTP SSE Agent 服务：接收对话请求，调用 Claude CLI 进程（含 MCP 工具与角色 skills），以 Server-Sent Events 流式返回响应。

配套平台设计文档见 [docs/AGENT_SCHEDULING.md](./docs/AGENT_SCHEDULING.md)。服务层设计见 [docs/DESIGN.md](./docs/DESIGN.md)。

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
  "session_id": "可选，不传则新建，传了则 resume 该会话",
  "message": "必填，用户消息",
  "trace_id": "必填，串联全链路日志"
}
```

响应为 `text/event-stream`：

- 响应头 `X-Session-Id`：下次请求带回以续接会话（新建时必须保存）
- 事件 `text`（`data.content` 文本片段）、`tool_use`（`data.name`）、`done`、`error`（`data.message`）

## 目录结构

```
├── src/                      # 服务代码（server、managers、utils）
├── docs/                     # 设计文档
├── roles/                    # 角色配置（每角色一个目录）
│   ├── teamleader/
│   │   ├── mcp-config.json   # 必须挂 agent_platform MCP server
│   │   └── skills/           # 角色专属 skill（如 teamleader-role.md）
│   └── network/
│       ├── mcp-config.json
│       └── skills/
├── skills/                   # 通用 skills（角色目录为空时使用）
├── docker/                   # 构建 / 启动 / 日志脚本
├── Dockerfile
└── .env.example
```

## 部署

### 1. 准备配置

```bash
# 复制并填写 CLAUDE_API_KEY、SESSION_TIMEOUT、CLAUDE_IDLE_TIMEOUT 等
cp .env.example .env

# 按角色填写 MCP 地址和 token
vi roles/teamleader/mcp-config.json   # 必须配好 agent_platform server
vi roles/network/mcp-config.json
```

### 2. 构建镜像

```bash
./docker/app_build.sh           # 默认 tag: v1
./docker/app_build.sh v2        # 指定 tag
```

一份镜像供所有角色共用，启动时按角色挂不同的配置和 skills。

### 3. 启动各角色容器

```bash
# 格式: ./docker/app_start.sh <角色> <镜像标签> <宿主机端口>
./docker/app_start.sh teamleader v1 3001
./docker/app_start.sh network    v1 3002
```

脚本会自动：
- 挂载 `roles/<角色>/mcp-config.json` 到容器的 `/app/mcp-config.json`
- 挂载 `roles/<角色>/skills/` 到容器的 Claude skills 目录（只读）
- 日志和工作区按角色隔离到 `data/<角色>/`
- 容器命名为 `claude_agent_<角色>`，同一台机器可同时跑多个角色

### 4. 查看日志

```bash
./docker/logs.sh teamleader
./docker/logs.sh network 100   # 显示最后 100 行
```

### 5. 在 Agent 平台注册

把各容器地址填到平台的角色路由表（`agent_endpoints`）：

| role | 容器地址 |
|---|---|
| teamleader | http://\<host\>:3001 |
| network | http://\<host\>:3002 |

## 关键环境变量

| 变量 | 说明 | teamleader 建议值 | member 建议值 |
|---|---|---|---|
| `CLAUDE_API_KEY` | Anthropic API Key | 必填 | 必填 |
| `CLAUDE_IDLE_TIMEOUT` | 进程空闲超时（毫秒）。TeamLeader 调 MCP 工具期间无输出，必须调大 | ≥ 600000 | 按任务时长 |
| `SESSION_TIMEOUT` | 会话超时（毫秒）。member session 提前建好等上游，不能被 30 分钟清掉 | 1800000 | ≥ 任务最长时长 |
| `MAX_CONCURRENT_SESSIONS` | 全局并发 session 上限 | 20 | 20 |
| `AGENT_AUTH_TOKEN` | 容器认证 token，非空时 /agent/chat 需要 Bearer token | 建议配置 | 建议配置 |

## 注意事项

- **TeamLeader 容器必须配 `agent_platform` MCP server**（见 `roles/teamleader/mcp-config.json`），否则它无法调平台接口创建成员和提交任务
- **`mcp-config.json` 在 `.gitignore` 里**，含 token，不提交到 git；部署时用 `roles/<角色>/mcp-config.json` 挂载
- 每个角色容器名为 `claude_agent_<角色>`，互不干扰，可共存于同一台机器
- 新增角色时在 `roles/` 下建目录，填好 `mcp-config.json` 和 `skills/`，然后在平台角色路由表里注册
