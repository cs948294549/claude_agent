# Agent 调度设计

> 配套文档：[IDEA_AGENT_PLATFORM.md](./IDEA_AGENT_PLATFORM.md)（整体思路与取舍）、[agent-platform-dataflow.drawio](./agent-platform-dataflow.drawio)（流程图）。
> 本文是落地层面的详细设计：数据表、执行模型、超时与失败处理、鉴权、MCP 工具契约。
> 代码位置：`central-server/function_agent/`、`central-server/api/api_agent.py`；容器代码位置：`claude_agent/src/`。

---

## 一、设计前提（已确认）

| # | 决策 | 结论 |
|---|---|---|
| 1 | role → IP:PORT 映射表 | 存数据库表 `agent_endpoints`，前端可维护，改地址不用重启平台 |
| 2 | 容器调平台鉴权 | 复用 `users` 表的 `Bearer <key>:<secret>`，与 `api_mcp.py` 一致 |
| 3 | 后台调度 | 独立调度线程 + 工作线程池，随 `main.py` 启动，同 SyslogService/DataService 的起法 |
| 4 | 平台重启后的 running todo | 标 `failed`，原因记为「平台重启丢失连接」，唤醒 TeamLeader 决策 |
| 5 | 单 todo 超时 | 默认 30 分钟，`agent_endpoints` 按 role 可覆盖 |
| 6 | 失败重试 | 平台不自动重试，一律唤醒 TeamLeader 决定重试 / 改方案 / 放弃 |
| 7 | query 类 todo | 不插队，与 action 一样排队，同一 session 严格串行 |
| 8 | role 取值 | 英文小写（`teamleader` / `network` / `server` / `asset` / `knowledge`），中文名放 `label` 字段 |

两个技术约束：

- **做不到「每个 session 一个 token」**：容器的 `mcp-config.json` 是启动时加载的只读挂载，平台无法在创建 session 时往里注入凭证。所以容器调平台只能用容器级固定凭证，越权防护靠参数校验（`teamleader_session_id` 必须属于该 task）。
- **超时断连是安全的**：平台对同一 session 严格串行（一次只发一条消息、持一条 SSE 流），所以断连触发容器侧 `killSession` 杀掉的必然是本条流对应的进程，不会误杀别的。

---

## 二、数据表

遵循 `scripts/db_create.sql` 的风格：BIGINT 自增主键、`VARCHAR(10)` 存 10 位时间戳、状态用 ENUM、结构化字段用 JSON。

共 6 张表，建表脚本见 `scripts/db_agent.sql`，读写层见 `tables/AgentDB.py`。字段按「现在就有代码会读写它」的标准筛过，没有预留字段。

### 2.1 agent_endpoints —— 角色路由表

平台维护的 `role → IP:PORT` 映射，所有对容器的调用都按它路由。`teamleader` 也是一条普通记录，建任务时按 `role='teamleader'` 查地址。

```sql
CREATE TABLE agent_endpoints (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    role VARCHAR(32) NOT NULL,
    label VARCHAR(64) NOT NULL,
    description TEXT DEFAULT NULL,
    endpoint VARCHAR(128) NOT NULL,
    auth_token VARCHAR(255) DEFAULT NULL,
    max_concurrent INT NOT NULL DEFAULT 5,
    todo_timeout INT NOT NULL DEFAULT 1800,
    enable TINYINT NOT NULL DEFAULT 1,
    created_at VARCHAR(10) NOT NULL,
    updated_at VARCHAR(10) DEFAULT NULL,
    UNIQUE KEY uk_role (role)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
```

| 字段 | 用途 |
|---|---|
| `role` | 路由键，TeamLeader 调 `create_member` 只给 role，平台查这张表拿地址 |
| `label` | 中文名，前端展示（`network` → 网络agent） |
| `description` | 这个角色能干什么，启用中的角色连 role+description 一起写进发给 TeamLeader 的任务消息，它据此决定拆解和分派 |
| `endpoint` | 容器地址，派发和创建 session 都按它调 |
| `auth_token` | 容器 `AGENT_AUTH_TOKEN` 非空时，平台调容器要带这个 |
| `max_concurrent` | 调度器的角色级并发闸门 |
| `todo_timeout` | 看门狗判超时的依据，覆盖全局 1800 秒 |
| `enable` | 容器维护期间置 0，调度器跳过该角色 |

**不建的字段**：`health_status`（没有后台探活线程写它）。

### 2.2 agent_tasks —— 任务表

```sql
CREATE TABLE agent_tasks (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    task_id VARCHAR(64) NOT NULL,
    description TEXT NOT NULL,
    trace_id VARCHAR(64) NOT NULL,
    teamleader_session_id VARCHAR(64) DEFAULT NULL,
    todo_version INT NOT NULL DEFAULT 0,
    status ENUM('pending','running','done','failed') NOT NULL DEFAULT 'pending',
    result MEDIUMTEXT DEFAULT NULL,
    created_by VARCHAR(64) DEFAULT NULL,
    created_at VARCHAR(10) NOT NULL,
    updated_at VARCHAR(10) DEFAULT NULL,
    finished_at VARCHAR(10) DEFAULT NULL,
    UNIQUE KEY uk_task_id (task_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
```

| 字段 | 用途 |
|---|---|
| `task_id` | 对外标识（UUID），所有接口和 MCP 工具都用它 |
| `description` | 调用方提交的原始任务描述，发给 TeamLeader 的首条消息主体 |
| `trace_id` | 调容器时透传，日志里 `grep` 它能串起全链路 |
| `teamleader_session_id` | 唤醒 TeamLeader 时 resume 用；也是 `verify_teamleader` 校验的基准 |
| `todo_version` | `submit_todos` 的 `base_version` 与它比对，做并发保护 |
| `result` | `finish_task` 写入，失败原因也写这里 |

### 2.3 agent_sessions —— 会话登记表

核心概念：一个 agent 是常驻容器，session 才是任务。同一容器通过不同 session_id 承载多个任务的上下文，互不干扰。

```sql
CREATE TABLE agent_sessions (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    session_id VARCHAR(64) NOT NULL,
    task_id VARCHAR(64) NOT NULL,
    role VARCHAR(32) NOT NULL,
    session_role ENUM('teamleader','member') NOT NULL DEFAULT 'member',
    endpoint VARCHAR(128) NOT NULL,
    responsibility TEXT DEFAULT NULL,
    busy TINYINT NOT NULL DEFAULT 0,
    current_todo_id VARCHAR(64) DEFAULT NULL,
    created_at VARCHAR(10) NOT NULL,
    last_active_at VARCHAR(10) DEFAULT NULL,
    closed_at VARCHAR(10) DEFAULT NULL,
    UNIQUE KEY uk_session_id (session_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
```

| 字段 | 用途 |
|---|---|
| `session_id` | 容器返回的会话标识，派发时带它 resume |
| `session_role` | 校验 `teamleader_session_id` 时用，防 member 冒充 TeamLeader |
| `endpoint` | 存快照而非每次查路由表：session 已经建在那个容器上，中途改路由不能影响它 |
| `busy` | 平台侧串行的核心：为 1 时调度器跳过不派发 |
| `closed_at` | 非空即已回收 |

**不建的字段**：`status`（与 `busy` + `closed_at` 完全重叠）。

### 2.4 agent_todos —— todo 当前状态表

只存当前状态，一个 task 下 `todo_id` 唯一。多次提交只增行或改行，不产生「批次」概念。串行/并行/汇聚全靠 `deps` 的 DAG 表达。

```sql
CREATE TABLE agent_todos (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    task_id VARCHAR(64) NOT NULL,
    todo_id VARCHAR(64) NOT NULL,
    todo_type ENUM('action','query') NOT NULL DEFAULT 'action',
    title VARCHAR(255) DEFAULT NULL,
    content TEXT NOT NULL,
    deps JSON DEFAULT NULL,
    assignee_session_id VARCHAR(64) NOT NULL,
    status ENUM('pending','ready','running','done','failed','cancelled') NOT NULL DEFAULT 'pending',
    result MEDIUMTEXT DEFAULT NULL,
    error TEXT DEFAULT NULL,
    created_version INT NOT NULL,
    created_at VARCHAR(10) NOT NULL,
    dispatched_at VARCHAR(10) DEFAULT NULL,
    finished_at VARCHAR(10) DEFAULT NULL,
    UNIQUE KEY uk_task_todo (task_id, todo_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
```

| 字段 | 用途 |
|---|---|
| `todo_id` | 由 TeamLeader 自己起（T1、T5），跨多次提交共用同一 id 空间 |
| `todo_type` | action 计入 `all_done` 判定，query 不计入 |
| `deps` | **调度的核心输入**，串行/并行/汇聚全靠它表达 |
| `result` | member 返回的累积文本；也是下游 todo 依赖产出的来源 |
| `created_version` | 由哪版创建，区分 v1 / v2 批次 |
| `dispatched_at` | 看门狗算超时的基准时间 |

**不建的字段**：`timeout`（role 级粒度够用）、`updated_version`（改了什么在快照表里有完整记录）。

### 2.5 agent_todo_versions —— 提交快照表

```sql
CREATE TABLE agent_todo_versions (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    task_id VARCHAR(64) NOT NULL,
    version INT NOT NULL,
    ops JSON NOT NULL,
    snapshot JSON NOT NULL,
    submitted_by VARCHAR(64) NOT NULL,
    created_at VARCHAR(10) NOT NULL,
    UNIQUE KEY uk_task_version (task_id, version)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
```

`ops` 回答「这次改了什么」，`snapshot` 回答「改完长什么样」。两个看似重复，排错时都要。

### 2.6 agent_interactions —— 交互记录表

```sql
CREATE TABLE agent_interactions (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    task_id VARCHAR(64) NOT NULL,
    trace_id VARCHAR(64) DEFAULT NULL,
    todo_id VARCHAR(64) DEFAULT NULL,
    from_party VARCHAR(80) NOT NULL,
    to_party VARCHAR(80) NOT NULL,
    content_type ENUM('command','result','notify','error') NOT NULL,
    payload MEDIUMTEXT NOT NULL,
    created_at VARCHAR(10) NOT NULL,
    INDEX idx_task_id (task_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
```

**存什么**：平台 ↔ TeamLeader、平台 ↔ Member 之间的指令与结果。
**不存什么**：Member 内部的推理过程、工具调用明细、Claude transcript —— 那是容器内部的事，靠 `--resume` 维持。

---

## 三、执行模型

### 3.1 为什么必须异步

`submit_todos` 这个 MCP 调用必须立刻返回。TeamLeader 调完工具就结束这一轮，不能让它阻塞等所有 todo 跑完 —— 否则它等待期间没有 stdout 输出，会被自己容器的 `CLAUDE_IDLE_TIMEOUT` 杀掉。

分成两层：
- **同步层**（HTTP / MCP 请求）：只做校验、落库、往调度队列投信号，立即返回。
- **异步层**（后台线程）：真正的派发与等待。

### 3.2 线程模型

```
main.py 启动
  └─ AgentScheduler.start()
       ├─ 调度线程（单条）
       │    从 signal_queue 取 task_id → 重算 ready → 提交给线程池
       │
       ├─ 工作线程池（size = 全局并发上限，默认 10）
       │    每条 todo 一个线程：
       │      拼消息 → POST /agent/chat → 阻塞读 SSE → done/error → 回调
       │
       └─ 看门狗线程（单条，每 30 秒一轮）
            扫描 running 且超时的 todo → 告警（请求超时由 requests 库自然触发）
```

调度线程只做决策不做 IO，单条够用；阻塞的 SSE 读取都在工作线程里。

### 3.3 调度循环

```
触发（提交 todo / todo 完成 / 重启恢复）
  ↓
重算 ready 集合
  ready 条件：status=pending 且所有 deps 对应 todo 都 done
  ↓
过滤：
  - assignee session 的 busy=1 → 跳过（同一 session 严格串行）
  - 该 role 在跑的数量 ≥ max_concurrent → 跳过
  - 全局在跑数量 ≥ 全局上限 → 跳过
  ↓
派发：标 todo=running、session.busy=1，提交线程池
  ↓
（工作线程）收到 done / error
  ↓
落结果、释放 busy、发送待发队列消息、投信号重新调度
  ↓
无 ready 且无 running 时，判断唤醒条件
```

### 3.4 派发消息的组成

发给 TeamLeader 的首条任务消息（`build_task_message`）包含：任务 ID、TeamLeader session ID、任务内容、**可用成员角色**、工作方式。其中角色清单由平台从 `agent_endpoints` 读启用中的记录动态拼出：

```
【可用成员角色】
- network（网络agent）：网络设备配置、互联、IP 规划，可查询设备并提交变更工单
- server（服务器agent）：服务器安装、基础配置、纳管
（以上是平台已登记的角色，create_member 的 role 只能从这里面选，没有合适的就不要硬凑）
```

TeamLeader 据此决定拆解几步、建哪些 member，而不是从工具描述里猜角色名。`create_member` 传入未登记的角色时，错误信息里会列出可用角色，方便它自己纠正。

发给 member 的派发消息：

```
【任务】T2 网络设备配置
【编号】T2（v1）
【内容】<todo.content>
【依赖项产出】
  --- T1 资产采购登记 ---
  <T1 的 result 全文>
```

依赖产出必须带上，否则下游 member 拿不到上游信息。

`type=query` 的 todo 额外加前缀：
```
[QUERY-ONLY] 本轮仅回答以下问题，不要执行任何操作、不要修改任何配置。
```

### 3.5 唤醒 TeamLeader

三种事件走同一个入口：平台 resume TeamLeader 的 session，消息固定三段。

| 事件 | 触发条件 | 数据段内容 |
|---|---|---|
| `query_result` | 某条 `type=query` 的 todo 完成 | 问题 + 回答原文 |
| `all_done` | 所有 action todo 都终结，且无 ready / running | 全部 todo 状态汇总 |
| `todo_failed` | 某条 todo failed | 失败原因、被阻塞的下游列表 |

**关键点：`all_done` 只是唤醒条件，不是任务结束。** TeamLeader 可能继续提交新 todo。任务真正结束要它显式调 `finish_task`，平台才收尾、回收 session。

---

## 四、超时与失败

### 4.1 超时两层配置

优先级从高到低：`agent_endpoints.todo_timeout` → 全局默认 1800 秒。

超时处理：`requests` 库的连接超时设为 30 秒（`timeout=(30, None)`，read 无限等待），工作线程读 SSE 时若超时会抛异常，标 todo `failed`，唤醒 TeamLeader。

### 4.2 失败不自动重试

无论是执行失败、连接失败还是超时，平台都不重试，一律唤醒 TeamLeader（`todo_failed`）。

理由：网络/服务器配置类操作重复下发有副作用（重复建工单、重复配设备）。让 TeamLeader 先查现状再决定重试、改方案还是放弃。

TeamLeader 要重试就提交 `add` 一条新 todo，或提交 `update` 把状态改回 pending。

### 4.3 下游阻塞

依赖项为 `failed` 或 `cancelled` 时，下游永远不会 ready。在 `todo_failed` 事件数据段里列出被阻塞的下游，提示 TeamLeader。

### 4.4 平台重启恢复

启动时：
1. `reset_all_busy()`：清掉所有 `busy=1` 的 session 标记
2. 扫描 `status=running` 的 todo：标 `failed`，error 写「平台重启，连接丢失，实际执行状态未知」
3. 受影响的任务投调度信号，唤醒 TeamLeader

不自动重新派发，让 TeamLeader 先确认实际状态再决定。

### 4.5 变更与取消

容器侧只有 `/agent/chat`，消息发出去收不回，所以：

| member 状态 | 处理 |
|---|---|
| pending | 不用通知，派发时自然读最新版 |
| running | 变更/取消消息进平台侧待发队列，本轮结束后发 |
| done | TeamLeader 决定是否新开 todo 重做 |

---

## 五、鉴权

### 5.1 容器 → 平台（调 MCP）

复用 `users` 表的 `Bearer <key>:<secret>`，与 `api/api_mcp.py` 一致。给 agent 平台建一个专用账号，容器的 `mcp-config.json` 写：

```json
{
  "mcpServers": {
    "agent_platform": {
      "type": "http",
      "url": "http://<平台IP>:<端口>/api/agent/mcp",
      "headers": { "Authorization": "Bearer <key>:<secret>" }
    }
  }
}
```

### 5.2 越权防护靠参数校验

| 校验项 | 规则 |
|---|---|
| `teamleader_session_id` | 必须是 `session_role='teamleader'` 且 `task_id` 匹配 |
| `assignee_session_id` | 必须是同一 `task_id` 下已创建的 session |
| `base_version` | 必须等于 `agent_tasks.todo_version`，否则拒绝 |
| `deps` 中的 todo_id | 必须在同一 task 下存在 |
| 依赖图 | DFS 判环，有环拒绝 |

### 5.3 平台 → 容器

调容器 `/agent/chat` 时，若 `agent_endpoints.auth_token` 非空，带 `Authorization: Bearer <token>`。

### 5.4 调用方 → 平台（SSE 事件流）

`GET /agent/tasks/events` 走 query 参数传 token（`?token=<JWT>`），因为 `EventSource` 浏览器原生 API 不支持自定义请求头。后端在该路由内单独 `verify_access_token`，已从主认证流程排除。

---

## 六、MCP 工具契约

平台暴露 6 个工具给 TeamLeader（定义见 `function_agent/agent_interface.py`）。

| 工具 | 用途 | 关键约束 |
|---|---|---|
| `create_member` | 按 role 创建 member session | 只建角色不下发任务，返回 session_id |
| `submit_todos` | 提交 / 增量更新 todo-list | 增量语义，省略不受影响，取消须显式 cancel |
| `get_todo_result` | 读某条 todo 的结果 | **获取信息的首选**，读库不打扰 member |
| `list_todos` | 列出 todo 与状态 | 用于了解进度、确认可依赖项，同时返回当前 version |
| `get_task` | 读任务详情 | 被唤醒后回顾全局 |
| `finish_task` | 给出结论、结束任务 | 确认目标达成才调，调后不可再改 |

### 6.1 信息获取的两条路径

1. **读结果（主路径）**：`get_todo_result` 直接从库里取，不打扰 member。
2. **追问（备选）**：结果里缺细节时，提交一条 `type=query` 的 todo 去问，复用整套调度管道。

### 6.2 submit_todos 增量语义

```json
{
  "task_id": "...",
  "teamleader_session_id": "...",
  "base_version": 1,
  "ops": [
    {"op": "add",    "todo": {"id": "T5", "content": "...", "deps": ["T2"], "assignee_session_id": "..."}},
    {"op": "update", "todo": {"id": "T3", "content": "改过的内容"}},
    {"op": "cancel", "todo_id": "T4"}
  ]
}
```

- 省略的 todo 不受影响
- 只有 `status=pending/ready` 的 todo 能 update，已派发或已结束的不能改内容
- `base_version` 与当前版本不一致时拒绝，调用方需先 `list_todos` 获取最新版本重试

---

## 七、调用方交互

### 7.1 提交即返回

```
POST /api/agent/tasks/create  { description, trace_id }
  → 立即返回 { task_id, status: "pending", trace_id }
  → 后台：建 TeamLeader session → 发任务描述 → 等拆解 → 落 todo-list → 调度
```

### 7.2 事件流（SSE）

```
GET /api/agent/tasks/events?task_id=<id>&token=<JWT>
Accept: text/event-stream
```

断线后带 `?after_seq=<n>` 或 `Last-Event-ID` 重连，平台补发之后的事件（内存保留最近 500 条）。补不上时先发 `resync` 事件，客户端重新拉全量状态。

**事件类型**：

| event | 触发时机 | data |
|---|---|---|
| `task_created` | 任务落库 | `task_id`、`description` |
| `plan_ready` | TeamLeader 拆解完成 | `version`、完整 todo 列表 |
| `todo_dispatched` | 某 todo 派发给 member | `todo_id`、`title`、`role` |
| `todo_done` | 某 todo 完成 | `todo_id`、`title`、`result` 全文 |
| `todo_failed` | 某 todo 失败 | `todo_id`、`error`、被阻塞的下游 |
| `plan_updated` | TeamLeader 提交新 todo | `version`、`ops` 摘要 |
| `leader_message` | TeamLeader 对追加消息的回复 | `message` |
| `task_done` | TeamLeader 调 `finish_task` | `status`、`result` |

### 7.3 中途追加消息

```
POST /api/agent/tasks/message  { task_id, message }
  → 平台 resume TeamLeader session，把消息发过去
  → TeamLeader 可能调 submit_todos 改 todo-list
  → 回复通过 leader_message 事件推给调用方，同时接口同步返回回复内容
```

对话对象是 TeamLeader，不是 member。已派发的 todo 停不下来，只能等本轮结束。

### 7.4 其他查询接口

| 接口 | 用途 |
|---|---|
| `POST /api/agent/tasks/list` | 任务列表，支持按 status 筛选 |
| `POST /api/agent/tasks/detail` | 任务详情，含 todo 列表和成员会话 |
| `POST /api/agent/tasks/todos` | todo 列表，支持按 status/type 筛选 |
| `POST /api/agent/tasks/todo_detail` | 单条 todo 完整结果 |
| `POST /api/agent/tasks/interactions` | 交互记录时间线 |
| `POST /api/agent/tasks/sessions` | 会话列表 |
| `POST /api/agent/tasks/versions` | todo-list 历次提交快照 |
| `GET /api/agent/stats` | 调度器运行状态 |

---

## 八、容器侧配置要求

平台正常工作依赖容器侧几个参数调整：

| 参数 | 容器 | 建议值 | 原因 |
|---|---|---|---|
| `SESSION_TIMEOUT` | 所有 | ≥ 任务最长时长 | member session 提前创建后可能等很久才轮到，默认 30 分钟会被清掉 |
| `CLAUDE_IDLE_TIMEOUT` | TeamLeader | ≥ 600000（10 分钟） | 调 MCP 工具期间没有 stdout 输出，默认 120 秒会被自己杀掉 |
| `CLAUDE_IDLE_TIMEOUT` | member | 按任务特点调 | 设备交互类任务中间可能长时间无输出 |
| `mcp-config.json` | TeamLeader | 加 `agent_platform` server | 必须，否则 TeamLeader 没法调平台工具 |
| `MAX_CONCURRENT_SESSIONS` | 所有 | ≥ 该 role 的 `max_concurrent` | 容器侧上限不能低于平台侧派发上限 |

### 8.1 容器侧关键修复（claude_agent）

实现过程中发现并修复的几个容器侧问题，已合入代码：

| 问题 | 现象 | 修复 |
|---|---|---|
| `req.on('close')` 误触发 | POST body 读完后 Node.js 触发 close，导致进程被立刻 kill | 改为 `res.on('close')`，只在响应流真正关闭时触发 |
| 进程退出时 buffer 未 flush | stream-json 最后一行没有尾部换行，退出时留在 buffer 里丢失 | 在 `exit` 事件里先 flush `outputBuffer` 再调 `onDone` |
| `handleMessage` 立刻 resolve | 函数体是回调式，`async` 函数不等回调就 resolve | 改为手动 `new Promise`，在 `exit`/`error` 事件里 `resolve` |
| SSE 连接无数据被掐断 | Claude 进程启动期间（约 3 秒）无输出，连接被 TCP 层关闭 | 每 2 秒发一个 SSE 注释行 `": keepalive\n\n"` |
| 中文乱码 | `requests` 对 `text/*` 默认 ISO-8859-1 解码 | 响应头改为 `Content-Type: text/event-stream; charset=utf-8` |
| session resume 失败 | `HOME` 写死 `/app/claude-home`，本地开发时 Claude 会话存到了不存在的路径 | 改为 `process.env.CLAUDE_HOME \|\| '/app/claude-home'`，本地开发在 `.env` 里配 `CLAUDE_HOME` |

---

## 九、代码结构

```
central-server/
├── api/
│   └── api_agent.py                 # 任务管理 API（18 个路由）+ /agent/mcp MCP 端点
├── function_agent/
│   ├── __init__.py                  # 模块导出
│   ├── agent_interface.py           # MCP 工具定义（6 个）与分发表
│   ├── func_task.py                 # Task 生命周期、唤醒 TeamLeader、交互落库
│   ├── func_member.py               # session 创建、role 路由、身份校验、回收
│   ├── func_todo.py                 # 增量提交、DFS 环检测、ready 计算、依赖产出
│   ├── func_scheduler.py            # 调度线程、派发、完成回调、看门狗、重启恢复
│   ├── func_event.py                # 事件总线：环形缓冲、SSE 订阅、seq 补发
│   └── func_agent_client.py         # 容器 /agent/chat SSE 客户端、消息模板
├── tables/
│   └── AgentDB.py                   # 六张表的读写
└── scripts/
    └── db_agent.sql                 # 建表脚本

claude_agent/
├── src/
│   ├── server.js                    # HTTP 服务、SSE 保活、路由
│   └── managers/
│       ├── claude-process-manager.js  # spawn Claude CLI、解析 stream-json
│       └── session-manager.js         # session 创建、TTL 清理
├── roles/
│   ├── teamleader/
│   │   ├── mcp-config.json          # 必须含 agent_platform server
│   │   └── skills/teamleader-role.md
│   └── network/
│       ├── mcp-config.json
│       └── skills/network-role.md
└── docker/
    ├── app_build.sh                 # 构建镜像（npm install --omit=dev）
    └── app_start.sh                 # 按角色启动：./app_start.sh <role> <tag> <port>

chen_vue/src/
├── api/mapis/agent_interface.js     # 前端 API 封装
└── view/pages/agent/
    ├── agent_platform.vue           # 入口页（三个 tab）
    └── agent_sub/
        ├── endpoint_sub.vue         # 角色路由管理
        ├── task_list_sub.vue        # 任务列表与发布
        ├── task_detail_sub.vue      # 任务详情、SSE 实时进度、追加消息
        └── session_sub.vue          # 会话列表与调度器状态
```

**启用调度器**：`config/config.py` 加 `agent_enable = True`，`main.py` 随启动自动拉起。

---

## 十、已完成 / 待定

### 已完成

- 六张表建表脚本（`scripts/db_agent.sql`）
- 后端全部模块（`function_agent/`、`tables/AgentDB.py`、`api/api_agent.py`）
- 前端三个页面（角色管理、任务发布与详情、会话监控）
- 容器侧修复（SSE 保活、buffer flush、乱码）
- 多角色容器部署方案（`roles/` 目录 + `app_start.sh` 按角色启动）

### 待定

1. **嵌套拆解**：当前严格两层（TeamLeader → Member），如需放开要在 `agent_sessions` 加 `parent_session_id`。
2. **多实例部署**：当前平台单实例（内存线程池 + 事件总线）。多实例需要分布式锁或按 task_id 分片，事件总线换 Redis pub/sub。
3. **容器侧 cancel 接口**：干净的取消需要容器新增清队列 + 终止当前进程的能力。
4. **事件历史兜底**：内存保留最近 500 条，超出后断线重连会收到 resync，可选择回查 `agent_interactions` 兜底。
5. **更多角色**：在 `roles/` 下建目录，填好 `mcp-config.json` 和 `skills/`，然后在 `agent_endpoints` 表注册即可。

---

*最后更新: 2026-12-21*
