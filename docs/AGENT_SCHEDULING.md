# Agent 调度设计

> 配套文档：[IDEA_AGENT_PLATFORM.md](./IDEA_AGENT_PLATFORM.md)（整体思路与取舍）、[agent-platform-dataflow.drawio](./agent-platform-dataflow.drawio)（流程图）。
> 本文是落地层面的详细设计：数据表、执行模型、超时与失败处理、鉴权、MCP 工具契约。
> 代码位置：`central-server/function_agent/`、`central-server/api/api_agent.py`。

---

## 一、设计前提（已确认）

| # | 决策 | 结论 |
|---|---|---|
| 1 | role → IP:PORT 映射表 | 存数据库表 `agent_endpoints`，前端可维护，改地址不用重启平台 |
| 2 | 容器调平台鉴权 | 复用 `users` 表的 `Bearer <key>:<secret>`，与 `api_mcp.py` 一致 |
| 3 | 后台调度 | 独立调度线程 + 工作线程池，随 `main.py` 启动，同 SyslogService/DataService 的起法 |
| 4 | 平台重启后的 running todo | 标 `failed`，原因记为「平台重启丢失连接」，唤醒 TeamLeader 决策 |
| 5 | 单 todo 超时 | 默认 30 分钟，`agent_endpoints` 按 role 可覆盖，`agent_todos` 按条可覆盖 |
| 6 | 失败重试 | 平台不自动重试，一律唤醒 TeamLeader 决定重试 / 改方案 / 放弃 |
| 7 | query 类 todo | 不插队，与 action 一样排队，同一 session 严格串行 |
| 8 | role 取值 | 英文小写（`teamleader` / `network` / `server` / `asset` / `knowledge`），中文名放 `label` 字段 |

两个需要澄清的技术约束：

- **做不到「每个 session 一个 token」**：容器的 `mcp-config.json` 是启动时加载的只读挂载，平台无法在创建 session 时往里注入凭证。所以容器调平台只能用容器级固定凭证，越权防护靠参数校验（`teamleader_session_id` 必须属于该 task）。
- **超时断连是安全的**：平台对同一 session 严格串行（一次只发一条消息、持一条 SSE 流），所以断连触发容器侧 `killSession` 杀掉的必然是本条流对应的进程，不会误杀别的。这是平台唯一能放弃一个卡死 todo 的手段。

---

## 二、数据表

遵循 `scripts/db_create.sql` 的风格：BIGINT 自增主键、`VARCHAR(10)` 存 10 位时间戳、状态用 ENUM、结构化字段用 JSON。

共 6 张表。字段按「现在就有代码会读写它」的标准筛过，没有预留字段 —— 将来有需求时加具体字段，比先摆一个空 JSON 当垃圾桶清楚。

### 2.1 agent_endpoints —— 角色路由表

平台维护的 `role → IP:PORT` 映射，所有对容器的调用都按它路由。`teamleader` 也是一条普通记录，建任务时按 `role='teamleader'` 查地址。

```sql
CREATE TABLE agent_endpoints (
    id BIGINT AUTO_INCREMENT PRIMARY KEY COMMENT '记录ID',

    role VARCHAR(32) NOT NULL COMMENT '角色标识：teamleader/network/server/asset/knowledge',
    label VARCHAR(64) NOT NULL COMMENT '角色中文名，前端展示用',
    endpoint VARCHAR(128) NOT NULL COMMENT '容器地址，如 http://10.1.2.3:3001',
    auth_token VARCHAR(255) DEFAULT NULL COMMENT '容器 AGENT_AUTH_TOKEN，为空表示容器未开认证',

    max_concurrent INT NOT NULL DEFAULT 5 COMMENT '该角色同时可执行的 todo 数上限',
    todo_timeout INT NOT NULL DEFAULT 1800 COMMENT '单 todo 超时（秒），覆盖全局默认',
    enable TINYINT NOT NULL DEFAULT 1 COMMENT '是否启用：1=启用，0=停用（容器维护时用，不再派发新 todo）',

    created_at VARCHAR(10) NOT NULL COMMENT '创建时间（10位时间戳）',
    updated_at VARCHAR(10) DEFAULT NULL COMMENT '更新时间（10位时间戳）',

    UNIQUE KEY uk_role (role),
    INDEX idx_enable (enable)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Agent 容器角色路由表';
```

字段说明：

| 字段 | 用途 |
|---|---|
| `role` | 路由键。TeamLeader 调 `create_member` 只给 role，平台查这张表拿地址 |
| `label` | 中文名，前端展示（`network` → 网络agent） |
| `endpoint` | 容器地址，派发和创建 session 都按它调 |
| `auth_token` | 容器 `AGENT_AUTH_TOKEN` 非空时，平台调容器要带这个 |
| `max_concurrent` | 调度器的角色级并发闸门 |
| `todo_timeout` | 看门狗判超时的依据，覆盖全局 1800 秒 |
| `enable` | 容器维护期间置 0，调度器跳过该角色 |

**不建的字段**：

- `responsibility`（角色默认职责）——职责由 TeamLeader 调 `create_member` 时传，它比静态配置更懂这次任务要这个角色干什么；表里再存一份会产生「用哪个」的歧义。
- `health_status` / `health_checked_at`（探活结果）——没有后台探活线程来写它，派发时直接调容器、失败就失败。真要做健康面板时再加。

### 2.2 agent_tasks —— 任务表

```sql
CREATE TABLE agent_tasks (
    id BIGINT AUTO_INCREMENT PRIMARY KEY COMMENT '记录ID',

    task_id VARCHAR(64) NOT NULL COMMENT '任务ID（对外标识，UUID）',
    description TEXT NOT NULL COMMENT '调用方提交的任务描述',
    trace_id VARCHAR(64) NOT NULL COMMENT '链路标识，串联全流程日志',

    teamleader_session_id VARCHAR(64) DEFAULT NULL COMMENT 'TeamLeader 会话ID，创建后回填',
    todo_version INT NOT NULL DEFAULT 0 COMMENT '当前 todo-list 版本号',

    status ENUM('pending','running','done','failed') NOT NULL DEFAULT 'pending'
        COMMENT '任务状态',
    result MEDIUMTEXT DEFAULT NULL COMMENT 'TeamLeader 给出的最终结论（失败原因也写这里）',

    created_by VARCHAR(64) DEFAULT NULL COMMENT '提交人',
    created_at VARCHAR(10) NOT NULL COMMENT '创建时间（10位时间戳）',
    updated_at VARCHAR(10) DEFAULT NULL COMMENT '更新时间（10位时间戳）',
    finished_at VARCHAR(10) DEFAULT NULL COMMENT '结束时间（10位时间戳）',

    UNIQUE KEY uk_task_id (task_id),
    INDEX idx_status (status),
    INDEX idx_trace_id (trace_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Agent 任务表';
```

字段说明：

| 字段 | 用途 |
|---|---|
| `task_id` | 对外标识（UUID），所有接口和 MCP 工具都用它 |
| `description` | 调用方提交的原始任务描述，发给 TeamLeader 的首条消息主体 |
| `trace_id` | 调容器时透传，日志里 `grep` 它能串起全链路 |
| `teamleader_session_id` | 唤醒 TeamLeader 时 resume 用；也是 `verify_teamleader` 校验的基准 |
| `todo_version` | `submit_todos` 的 `base_version` 与它比对，做并发保护 |
| `status` | 任务状态机 |
| `result` | `finish_task` 写入，作为任务结果返回调用方 |
| `created_by` | 提交人，用于审计和前端筛选 |

**不建的字段**：

- `error`（失败原因）——任务级失败也是 TeamLeader 调 `finish_task(status='failed', result='...')` 写进 `result` 的，单独一个 error 字段没人写。
- `extra`（调用方附加参数）——目前没有任何已知需求。

### 2.3 agent_sessions —— 会话登记表

核心概念：一个 agent 是常驻容器，session 才是任务。这张表登记每个 session 属于哪个任务、哪个角色、建在哪个容器上。

```sql
CREATE TABLE agent_sessions (
    id BIGINT AUTO_INCREMENT PRIMARY KEY COMMENT '记录ID',

    session_id VARCHAR(64) NOT NULL COMMENT '容器返回的 X-Session-Id',
    task_id VARCHAR(64) NOT NULL COMMENT '所属任务ID',
    role VARCHAR(32) NOT NULL COMMENT '角色标识',
    session_role ENUM('teamleader','member') NOT NULL DEFAULT 'member'
        COMMENT '会话身份：teamleader 还是 member',
    endpoint VARCHAR(128) NOT NULL COMMENT '创建时所用的容器地址（快照，防路由表变更）',
    responsibility TEXT DEFAULT NULL COMMENT '创建时下发的职责描述',

    busy TINYINT NOT NULL DEFAULT 0 COMMENT '是否正在执行：1=忙，0=闲。平台侧串行靠它',
    current_todo_id VARCHAR(64) DEFAULT NULL COMMENT '当前正在执行的 todo id',

    created_at VARCHAR(10) NOT NULL COMMENT '创建时间（10位时间戳）',
    last_active_at VARCHAR(10) DEFAULT NULL COMMENT '最后活跃时间（10位时间戳）',
    closed_at VARCHAR(10) DEFAULT NULL COMMENT '回收时间（10位时间戳），非空即已回收',

    UNIQUE KEY uk_session_id (session_id),
    INDEX idx_task_id (task_id),
    INDEX idx_task_role (task_id, role)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Agent 会话登记表';
```

字段说明：

| 字段 | 用途 |
|---|---|
| `session_id` | 容器返回的会话标识，派发时带它 resume |
| `task_id` | 归属任务，越权校验的依据 |
| `role` | 这个 session 是什么角色 |
| `session_role` | 校验 `teamleader_session_id` 时用，防 member 冒充 TeamLeader 提交 todo |
| `endpoint` | **存快照而非每次查路由表**：session 已经建在那个容器上了，中途改路由表不能把已有 session 指到别处 |
| `responsibility` | 创建时下发的职责，排查「这个 member 当初被交代了什么」 |
| `busy` | 平台侧串行的核心：为 1 时调度器跳过不派发 |
| `current_todo_id` | 当前在跑哪条，看门狗判超时和排查用 |
| `closed_at` | 非空即已回收，不需要额外的状态字段 |

**不建的字段**：

- `status`（idle/running/closed）——与 `busy` + `closed_at` 完全重叠：`busy=1` 就是 running，`closed_at` 非空就是 closed，其余是 idle。两个字段表达同一件事必然会不一致。

### 2.4 agent_todos —— todo 当前状态表

只存**当前状态**，一个 task 下 `todo_id` 唯一。多次提交只增行或改行，不产生「批次」概念。

```sql
CREATE TABLE agent_todos (
    id BIGINT AUTO_INCREMENT PRIMARY KEY COMMENT '记录ID',

    task_id VARCHAR(64) NOT NULL COMMENT '所属任务ID',
    todo_id VARCHAR(64) NOT NULL COMMENT 'todo 标识，任务内唯一，如 T1/T5',

    todo_type ENUM('action','query') NOT NULL DEFAULT 'action'
        COMMENT '类型：action=执行任务（计入完成度），query=只问话（不计入）',
    title VARCHAR(255) DEFAULT NULL COMMENT '简短标题，唤醒消息与列表展示用',
    content TEXT NOT NULL COMMENT '任务描述或问题内容，派发消息的主体',
    deps JSON DEFAULT NULL COMMENT '依赖的 todo_id 列表，如 ["T2","T3"]；空表示立即可派发',

    assignee_session_id VARCHAR(64) NOT NULL COMMENT '负责执行的会话ID',

    status ENUM('pending','ready','running','done','failed','cancelled')
        NOT NULL DEFAULT 'pending' COMMENT 'todo 状态',
    result MEDIUMTEXT DEFAULT NULL COMMENT '执行结果（member 返回的累积文本）',
    error TEXT DEFAULT NULL COMMENT '失败原因，写进 todo_failed 唤醒消息',

    created_version INT NOT NULL COMMENT '由哪个版本的提交创建',

    created_at VARCHAR(10) NOT NULL COMMENT '创建时间（10位时间戳）',
    dispatched_at VARCHAR(10) DEFAULT NULL COMMENT '派发时间（10位时间戳），看门狗算超时的基准',
    finished_at VARCHAR(10) DEFAULT NULL COMMENT '结束时间（10位时间戳）',

    UNIQUE KEY uk_task_todo (task_id, todo_id),
    INDEX idx_task_status (task_id, status),
    INDEX idx_assignee (assignee_session_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Agent todo 当前状态表';
```

字段说明：

| 字段 | 用途 |
|---|---|
| `task_id` + `todo_id` | 联合唯一。`todo_id` 由 TeamLeader 自己起（T1、T5），跨多次提交共用同一 id 空间 |
| `todo_type` | action 计入 `all_done` 判定，query 不计入 |
| `title` | 唤醒消息里列 todo 状态时用，没有它就得截断 `content` |
| `content` | 派发消息的主体 |
| `deps` | **调度的核心输入**，串行/并行/汇聚全靠它表达 |
| `assignee_session_id` | 派给谁，派发时按它查 session 的 `endpoint` |
| `status` | 其中 `ready` 是瞬时状态，几乎不落库，但保留它能区分「依赖没满足」和「依赖满足了但被并发上限卡住」 |
| `result` | member 返回的累积文本；也是下游 todo 依赖产出的来源 |
| `error` | 失败原因，写进 `todo_failed` 唤醒消息 |
| `created_version` | 由哪版创建，用于区分 v1 批次和 v2 批次 |
| `dispatched_at` | 看门狗算超时的基准时间 |

**不建的字段**：

- `timeout`（单条超时）——TeamLeader 不会也不该为每条 todo 估超时，role 级的粒度够用。
- `updated_version`（最后被哪版改过）——改了什么在 `agent_todo_versions.ops` 里有完整记录，这个字段只能告诉你「被改过」，信息量太低。

### 2.5 agent_todo_versions —— 提交快照表

```sql
CREATE TABLE agent_todo_versions (
    id BIGINT AUTO_INCREMENT PRIMARY KEY COMMENT '记录ID',

    task_id VARCHAR(64) NOT NULL COMMENT '所属任务ID',
    version INT NOT NULL COMMENT '版本号，每次提交 +1',

    ops JSON NOT NULL COMMENT '本次提交的操作列表（add/update/cancel 原文）',
    snapshot JSON NOT NULL COMMENT '提交后的完整 todo 列表快照',
    submitted_by VARCHAR(64) NOT NULL COMMENT '提交者 session_id（TeamLeader）',

    created_at VARCHAR(10) NOT NULL COMMENT '提交时间（10位时间戳）',

    UNIQUE KEY uk_task_version (task_id, version),
    INDEX idx_task_id (task_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Agent todo 提交快照表';
```

字段说明：

| 字段 | 用途 |
|---|---|
| `version` | 每次提交 +1，与 `agent_tasks.todo_version` 对齐 |
| `ops` | 回答「这次改了什么」 |
| `snapshot` | 回答「改完长什么样」。v1 是 4 条的快照，v2 是 7 条的快照 |
| `submitted_by` | 提交者，当前只会是 TeamLeader |

`ops` 和 `snapshot` 看似重复，但排错时两个都要：一个看意图，一个看结果。这张表没有可删字段。

### 2.6 agent_interactions —— 交互记录表

平台「记录交互不记录执行过程」这条原则的落地。

```sql
CREATE TABLE agent_interactions (
    id BIGINT AUTO_INCREMENT PRIMARY KEY COMMENT '记录ID',

    task_id VARCHAR(64) NOT NULL COMMENT '所属任务ID',
    trace_id VARCHAR(64) DEFAULT NULL COMMENT '链路标识，与容器日志对齐',
    todo_id VARCHAR(64) DEFAULT NULL COMMENT '关联的 todo（创建 member、唤醒时为空）',

    from_party VARCHAR(80) NOT NULL COMMENT '发起方：platform / teamleader:<sid> / member:<sid>',
    to_party VARCHAR(80) NOT NULL COMMENT '接收方：同上',
    content_type ENUM('command','result','notify','error') NOT NULL
        COMMENT '类型：command=指令，result=结果，notify=通知，error=错误',

    payload MEDIUMTEXT NOT NULL COMMENT '消息内容',
    created_at VARCHAR(10) NOT NULL COMMENT '发生时间（10位时间戳）',

    INDEX idx_task_id (task_id),
    INDEX idx_task_todo (task_id, todo_id),
    INDEX idx_trace_id (trace_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Agent 交互记录表';
```

**存什么**：平台 ↔ TeamLeader、平台 ↔ Member 之间的指令与结果、状态变更、错误。
**不存什么**：Member 内部的推理过程、工具调用明细、Claude transcript —— 那是容器内部的事，靠 `--resume` 维持。

字段已是最小集，无可删。

---

## 三、执行模型

### 3.1 为什么必须异步

`submit_todos` 这个 MCP 调用必须立刻返回。TeamLeader 调完工具就结束这一轮，不能让它阻塞等所有 todo 跑完 —— 否则它等待期间没有 stdout 输出，会被自己容器的 `CLAUDE_IDLE_TIMEOUT` 杀掉。

所以分成两层：

- **同步层**（HTTP / MCP 请求）：只做校验、落库、往调度队列投一个信号，立即返回。
- **异步层**（后台线程）：真正的派发与等待。

### 3.2 线程模型

```
main.py 启动
  └─ AgentScheduler.start()
       ├─ 调度线程（单条）
       │    从 signal_queue 取 task_id → 重算 ready → 提交给线程池
       │    （信号来源：submit_todos、todo 完成、超时检查）
       │
       ├─ 工作线程池（size = 全局并发上限，默认 10）
       │    每条 todo 一个线程：
       │      拼消息 → POST /agent/chat → 阻塞读 SSE → done/error → 回调
       │
       └─ 看门狗线程（单条，每 30 秒一轮）
            扫描 running 且超时的 todo → 断连 → 标 failed → 投信号
```

调度线程只做决策不做 IO，所以单条够用；真正阻塞的 SSE 读取都在工作线程里。

### 3.3 调度循环

```
触发（提交 todo / todo 完成 / 超时）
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
（工作线程）收到 done / error / 超时
  ↓
落结果、释放 busy、发送待发队列里的消息、投信号重新调度
  ↓
无 ready 且无 running 时，判断唤醒条件
```

### 3.4 派发消息的组成

```
【任务】T2 网络设备配置
【版本】v1
【内容】<todo.content>
【依赖产出】
  - T1 资产采购登记：<T1 的 result 摘要>
```

依赖产出必须带上，否则下游 member 拿不到上游信息（例如网络 agent 需要资产 agent 登记的设备清单）。

`type=query` 的 todo 额外加前缀：

```
[QUERY-ONLY] 本轮仅回答以下问题，不要执行任何操作。
```

### 3.5 唤醒 TeamLeader

三种事件都走同一个入口：平台 resume TeamLeader 的 session，消息固定三段。

```
【事件】all_done
【数据】
  T1 资产采购登记 ✓ done
  T2 网络设备配置 ✓ done
  T3 服务器配置   ✓ done
  T4 更新知识库   ✓ done
【可用动作】
  - 继续补充 todo：submit_todos（base_version=1）
  - 读取某条结果：get_todo_result
  - 结束任务：finish_task
```

| 事件 | 触发条件 | 数据段内容 |
|---|---|---|
| `query_result` | 某条 `type=query` 的 todo 完成 | 问题 + 回答原文 |
| `all_done` | 所有 action todo 都 done，且无 ready / running | 全部 todo 状态汇总 |
| `todo_failed` | 某条 todo failed（含超时） | 失败 todo 的 id、内容、错误原因、被阻塞的下游列表 |

**关键点：`all_done` 只是唤醒条件，不是任务结束。** TeamLeader 可能继续提交新 todo。任务真正结束要它显式调 `finish_task`，平台才收尾、回收 session。

---

## 四、超时与失败

### 4.1 超时三层配置

优先级从高到低：`agent_todos.timeout` → `agent_endpoints.todo_timeout` → 全局默认 1800 秒（30 分钟）。

超时处理：看门狗断开该条 SSE 连接（触发容器侧 `killSession`），标 `failed`，error 写「执行超时（1800秒）」，唤醒 TeamLeader。

### 4.2 失败不自动重试

无论是执行失败、连接失败还是超时，平台都不重试，一律唤醒 TeamLeader（`todo_failed`）。

理由：网络 / 服务器配置类操作重复下发有副作用（重复建工单、重复配设备）。让 TeamLeader 先查现状再决定重试、改方案还是放弃，比平台盲目重试安全。

TeamLeader 要重试就提交 `update` 操作把该 todo 改回 pending，或者 `add` 一条新 todo。

### 4.3 下游阻塞

依赖项为 `failed` 或 `cancelled` 时，下游永远不会 ready。这些 todo 保持 pending 挂着，在 `todo_failed` 事件的数据段里列出来，提示 TeamLeader 哪些被阻塞了。

### 4.4 平台重启恢复

启动时扫描 `status=running` 的 todo：标 `failed`，error 写「平台重启，连接丢失，实际执行状态未知」，然后按任务唤醒 TeamLeader。

不自动重新派发，因为平台无法判断 member 到底执行到哪一步了 —— 让 TeamLeader 先查实际状态（比如查设备当前配置）再决定。

### 4.5 变更与取消

容器侧只有 `/agent/chat`，消息发出去就收不回，所以：

| member 状态 | 处理 |
|---|---|
| pending | 不用通知，派发时自然读最新版 |
| running | 变更消息进平台侧待发队列，本轮结束后再发 |
| cancelled 且 running | 同上，只能下一轮生效 |
| done | TeamLeader 决定是否新开 todo 重做 |

紧急停止只能硬杀（断连触发 `killSession`），代价是当前轮拿不到结果、Claude 会话可能停在半途。只用于「方向完全错了」的场景，不是常规取消手段。

---

## 五、鉴权

### 5.1 容器 → 平台

复用 `users` 表的 `Bearer <key>:<secret>`，与 `api/api_mcp.py` 的 `mcp_auth_required` 一致。给 agent 平台建一个专用账号，容器的 `mcp-config.json` 写死 header：

```json
{
  "mcpServers": {
    "agent_platform": {
      "type": "http",
      "url": "http://<平台IP>:<端口>/agent/mcp",
      "headers": { "Authorization": "Bearer agent_platform:<secret>" }
    }
  }
}
```

### 5.2 越权防护靠参数校验

容器级凭证无法区分是哪个 session 在调，所以每个写操作都要校验：

| 校验项 | 规则 |
|---|---|
| `teamleader_session_id` | 必须是 `agent_sessions` 里 `session_role='teamleader'` 且 `task_id` 匹配的记录 |
| `assignee_session_id` | 必须是同一 `task_id` 下已创建的 session |
| `base_version` | 必须等于 `agent_tasks.todo_version`，否则拒绝（并发保护） |
| `deps` 中的 todo_id | 必须在同一 task 下存在 |
| 依赖图 | 拓扑排序判环，有环拒绝 |

### 5.3 平台 → 容器

平台调容器 `/agent/chat` 时，若 `agent_endpoints.auth_token` 非空，带 `Authorization: Bearer <token>`。

---

## 六、MCP 工具契约

平台暴露 6 个工具给 TeamLeader（定义见 `function_agent/agent_interface.py`）。

| 工具 | 用途 | 关键约束 |
|---|---|---|
| `create_member` | 按 role 创建 member session | 只建角色不下发任务，返回 session_id |
| `submit_todos` | 提交 / 增量更新 todo-list | 增量语义，省略不受影响，取消须显式 |
| `get_todo_result` | 读某条 todo 的结果 | **获取信息的首选**，读库不打扰 member |
| `list_todos` | 列出 todo 与状态 | 用于了解进度、确认可依赖项 |
| `get_task` | 读任务详情 | 被唤醒后回顾全局 |
| `finish_task` | 给出结论、结束任务 | 只有确认目标达成才调 |

### 6.1 信息获取的两条路径

1. **读结果（主路径）**：`get_todo_result` 直接从库里取，不打扰 member。
2. **追问（备选）**：结果里缺细节时，提交一条 `type=query` 的 todo 去问。

query 复用整套调度管道，不另开链路。这样做的好处：
- TeamLeader 提交完就结束这一轮，不挂着等 → 不会被自己的 idle timeout 杀掉
- 排队由调度器统一管 → 不会和 member 正在执行的任务抢同一个 session
- 问询自动进 `agent_interactions`，有记录
- 可以一次提交多个 query 给不同 member，天然并发

query 发给 member 时**复用它执行任务的那个 session**（不新开）—— member 要记得自己干过什么才答得出细节，这本来就是提问的目的。用 `[QUERY-ONLY]` 前缀约束它本轮只回答不执行。

### 6.2 query 不计入完成度

`type=query` 的 todo 不参与 `all_done` 判定，UI 上单独归类。它只是借调度器这条管道走一趟。

---

## 七、调用方交互

任务动辄跑几十分钟，不能让调用方提交后干等到结束才看到结果。本章定调用方这一侧的三件事：提交即返回、订阅事件流、中途追加消息。

**关键前提：平台本来就持有实时流**。平台调容器 `/agent/chat` 拿到的就是 SSE，member 的文本是流式出来的。所以做实时反馈不需要新增数据源。

**转发 ≠ 存储**。向调用方实时转发事件不违反「平台不存执行过程」的原则 —— 转发的内容不落库，落库的仍只有交互记录。

### 7.1 提交即返回

`POST /agent/tasks` 落库后立刻返回 `task_id`，不等 TeamLeader 拆解。拆解在后台异步跑。

```
POST /agent/tasks  { description, trace_id }
  → 立即返回 { task_id, status: "pending" }
  → 后台：建 TeamLeader session → 发任务描述 → 等拆解 → 落 todo-list → 调度
```

调用方马上拿到句柄，可以立刻订阅事件流。

### 7.2 事件流（SSE）

```
GET /agent/tasks/{task_id}/events
Accept: text/event-stream
```

调用方自己决定订不订：前端订阅看实时进度，脚本调用可以不订、事后查接口。

断线后可带 `?after_seq=<n>` 重连，平台补发之后的事件（事件在内存里保留最近 N 条，落库的事件记录可兜底）。

**事件类型**：

| event | 触发时机 | data |
|---|---|---|
| `task_created` | 任务落库 | `task_id`、`description` |
| `plan_ready` | TeamLeader 拆解完成、todo-list 落库 | `version`、完整 todo 列表（id/title/deps/role） |
| `todo_dispatched` | 某 todo 派发给 member | `todo_id`、`title`、`role` |
| `todo_done` | 某 todo 完成 | `todo_id`、`title`、`result` 全文 |
| `todo_failed` | 某 todo 失败或超时 | `todo_id`、`title`、`error`、被阻塞的下游列表 |
| `plan_updated` | TeamLeader 提交新一批 todo | `version`、`ops` 摘要、新增/取消的 todo |
| `leader_message` | TeamLeader 对追加消息的回复 | `message` |
| `task_done` | TeamLeader 调 `finish_task` | `status`、`result` |

**不推 member 的实时输出**。四个 member 并行时文本混在一起刷屏，可读性反而差，而且会让平台变成重型消息转发器。`todo_done` 事件带完整 `result`，粒度足够。

**`plan_ready` 是最有价值的反馈点**：TeamLeader 拆解通常几十秒就出来，用户这时就能判断拆解得对不对，比等几十分钟看结果有用得多。

### 7.3 中途追加消息

这是交互性的关键缺口 —— 用户看到 todo-list 不满意、或中途想补充信息，需要一个入口。

```
POST /agent/tasks/{task_id}/message  { "message": "T3 先别做，等我确认机柜位" }
  → 平台 resume TeamLeader session，把消息发过去
  → TeamLeader 可能调 submit_todos 改 todo-list
  → 回复通过 leader_message 事件推给调用方
```

几个要点：

1. **对话对象是 TeamLeader，不是 member**。用户该对话的是「项目经理」而不是「干活的人」。想让某个 member 做什么，由 TeamLeader 翻译成 todo。
2. **TeamLeader 通常是空闲的**。它拆解完就结束了那一轮，所以追加消息一般不用排队。若恰好正忙（在处理唤醒），按平台侧串行规则排队，本轮结束后发。
3. **已派发的 todo 停不下来**。用户说「T3 先别做」时若 T3 已在执行，只能等本轮结束 —— 这是容器侧没有 cancel 接口的既有约束（见 4.5）。TeamLeader 可以把它标 cancel，阻止后续动作。
4. **追加消息要记 Interaction**，`from_party` 写 `user:<created_by>`。

### 7.4 轮询兜底

不订阅事件流的调用方，用这几个接口查状态：

| 接口 | 用途 |
|---|---|
| `GET /agent/tasks/{id}` | 任务状态、当前 version、最终结论 |
| `GET /agent/tasks/{id}/todos` | todo 清单与各自状态 |
| `GET /agent/tasks/{id}/interactions` | 交互记录时间线 |

### 7.5 这几条对执行模型的影响

- `create_task` 从同步改为异步：落库返回后，由调度线程接管「建 TeamLeader session → 发任务 → 等拆解」。
- 平台需要一个**事件总线**：调度线程和工作线程产生事件，SSE 连接订阅。单实例内存实现即可（与第 3 章的线程模型同属一个进程）。
- 事件要带递增 `seq`，供断线重连补发。

---

## 八、容器侧配置要求

平台正常工作依赖容器侧几个参数调整：

| 参数 | 容器 | 建议值 | 原因 |
|---|---|---|---|
| `SESSION_TIMEOUT` | 所有 | ≥ 任务最长时长 | member session 提前创建后可能等很久才轮到，默认 30 分钟会被清掉导致上下文丢失 |
| `CLAUDE_IDLE_TIMEOUT` | TeamLeader | ≥ 600000（10 分钟） | TeamLeader 调 MCP 工具期间没有 stdout 输出，默认 120 秒会被自己杀掉 |
| `CLAUDE_IDLE_TIMEOUT` | member | 按任务特点调 | 设备交互类任务中间可能长时间无输出 |
| `mcp-config.json` | TeamLeader | 加 `agent_platform` | 必须挂平台 MCP server，否则 TeamLeader 没法调平台 |
| `MAX_CONCURRENT_SESSIONS` | 所有 | ≥ 该 role 的 `max_concurrent` | 容器侧上限不能低于平台侧派发上限 |

---

## 九、代码结构

```
central-server/
├── api/
│   └── api_agent.py                 # 任务管理 API + /agent/mcp 端点
├── function_agent/
│   ├── __init__.py
│   ├── agent_interface.py           # MCP 工具定义与分发表
│   ├── func_task.py                 # Task 生命周期、唤醒、交互落库
│   ├── func_member.py               # session 创建、role 路由、身份校验、回收
│   ├── func_todo.py                 # 增量提交、版本快照、ready 计算、依赖产出
│   ├── func_scheduler.py            # 调度线程、派发、完成回调、看门狗、重启恢复
│   ├── func_event.py                # 事件总线：产生事件、SSE 订阅、断线补发
│   └── func_agent_client.py         # 容器 /agent/chat 的 SSE 客户端、消息模板
├── tables/
│   └── AgentDB.py                   # 六张表的读写（待建）
└── scripts/
    └── db_agent.sql                 # 建表脚本（待建）
```

---

## 十、遗留待定

1. **前端界面**：任务列表、todo DAG 可视化、交互记录时间线。本文只定了接口，UI 另行设计。
2. **`agent_endpoints` 的初始化**：手工插入还是提供管理接口，取决于前端是否做这个页面。
3. **嵌套拆解**：当前严格两层（TeamLeader → Member），member 不能再派生。如果将来要放开，`agent_sessions` 需要加 `parent_session_id`。
4. **多实例部署**：当前设计是平台单实例（内存里有线程池、待发队列、事件总线）。多实例要引入分布式锁或按 task_id 分片，事件总线也要换成 Redis pub/sub。
5. **容器侧 cancel 接口**：干净的取消需要容器新增能力（清队列 + 终止当前进程），属于 `claude_agent` 的可选改造。
6. **事件留存量**：SSE 断线重连靠内存里保留的最近 N 条事件补发，N 取多少、超出后是否回查 `agent_interactions` 兜底，待定。

---

*最后更新: 2026-12-21*
