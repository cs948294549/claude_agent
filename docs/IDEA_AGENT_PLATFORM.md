# Agent 管理平台设计思路

> 本文只记录设计思路与取舍过程，不涉及具体代码实现。后续如落地，另行拆分实现文档。

## 一、要解决的问题

现有 `claude_agent` 是"一问一答"的单 agent HTTP 服务：一个 session 对应一个 Claude 会话，请求进来直接调 Claude 进程，没有任务编排、没有多 agent 协作。

希望往前走一步，做一个 **Agent 管理平台**：接收一个任务后，自动拆解为 todo-list，派生多个子 agent 并行/串行执行，最后汇总结果。平台本身只做"调度 + 状态 + 记录"，不做具体的思考与执行。

---

## 二、核心概念

| 概念 | 说明 |
|---|---|
| 平台（Platform） | 对外的 HTTP 服务，部署时暴露 `IP:PORT`，负责接收任务、管理 session、记录交互 |
| Agent 服务 | **一个 agent 就是一个服务**，运行在一个独立 Docker 容器里；容器内跑的就是现有 `claude_agent` 那套服务 |
| Session | Agent 服务内的一路独立上下文。同一 agent 服务通过不同 `session_id` 可以创建多个互不干扰的 Claude 进程；**一个 session 代表一个任务（或一个任务里的一个角色）** |
| TeamLeader | 平台内置的一个 Agent 服务（容器），负责任务拆解与汇总，是任务的"入口大脑"。它也是多 session 的，不同 session 对应不同任务的拆解 |
| Member | TeamLeader 在平台上创建的会话，落到某个 Agent 服务的某个 `session_id` 上，负责执行具体子任务 |
| Todo | TeamLeader 生成的任务清单项，每项可绑定到一个 Member 的 session |
| Trace | 一个顶层任务从头到尾的链路标识，串起 TeamLeader 与所有 Member 的交互 |

一句话总结分工：**平台管 session 与记录，TeamLeader 管拆解与汇总，Member 管执行，Member 的执行细节由它自己消化。**

> 注意区分：agent 服务（容器）是常驻的、按角色划分的；session 是按任务动态产生的。不是"一任务一容器"，而是"一任务一 session"。

---

## 三、部署形态

- 平台自身是一个服务（单实例），部署时指定监听 IP 与端口，例如 `http://10.x.x.x:8080`。
- 平台内部带一个 TeamLeader 的 Docker 容器（TeamLeader Agent 服务）；其他角色（如网络agent、服务器agent、资产agent、知识库agent）各自也是一个 Docker 容器，本质都是同一种 Agent 服务。
- 每个 Agent 容器启动时都暴露自己的 **IP:PORT**（即其 `claude_agent` 服务的 `/agent/chat`）。平台维护一张 `role → IP:PORT` 的映射表，**平台只有一个，所有对容器的调用都通过这张表按 IP:PORT 进行**——创建 member session、派发 todo 任务都是平台拿对应容器的 IP:PORT 去调接口。
- 每个容器内可同时承载多个 session，每个 session 对应一个独立上下文的 Claude 进程（就是现有 `claude_agent` 的 session 模型）。
- 容器是常驻的、按角色划分的；session 是按任务动态创建和回收的。
- 容器之间的通信走平台暴露的 HTTP 接口，不直接互连——平台是唯一可信的调度与记录中心。
- session 生命周期由平台管理：创建、复用（resume）、空闲回收。容器本身一般常驻，不随任务销毁。

---

## 四、工作流程

### 1. 任务进入

调用方通过平台接口提交任务：

```
POST /tasks  { task_description, trace_id, ... }
```

平台不直接把任务塞给某个 agent，而是**在 TeamLeader 服务上为该任务新建一个 session**，把任务描述发给这个 session。

> 设计点：TeamLeader 是否"一任务一 session"？
> 是。TeamLeader 是一个常驻服务，不同任务的拆解逻辑通过不同 session 隔离——每个任务拿到一个独立的 `session_id`，后续拆解、被唤醒、汇总都带这个 `session_id` 做 resume，上下文互不串。任务结束后回收的是这个 session，不是容器。

### 2. TeamLeader 生成 todo-list 与团队成员

TeamLeader 收到任务后做两件事：

1. 输出一份 todo-list（结构化 JSON：每项含 id、描述、依赖关系、建议角色等）。
2. 根据 todo-list 决定需要哪些团队成员，并**调用平台接口创建成员**。

平台提供成员创建接口（也是本项目对外暴露的接口）：

```
POST /agents/members  { parent_task_id, role, responsibility, prompt, ... }
  → 返回 { session_id }
```

其中 `role` 决定路由到哪个角色的 Agent 服务，`prompt` 是给新 session 的首条消息（即"你是 xxx，职责是 xxx，接下来你要处理 xxx，稍后将会推送任务"）。平台在对应角色的 Agent 服务上**新建一个 session**（不是起新容器），返回 `session_id`。TeamLeader 把 `session_id` 记录在 todo 项上，后续通过 `session_id` 复用（reuse session）保持与该 Member 的上下文连续性。

**session 绑定关系怎么建立**（todo 与 session 如何对应）：

1. 任务进入时平台在 TeamLeader 服务上建 session，记录 `teamleader_session_id` 与该 task 的绑定。TeamLeader 之后每次调平台接口都带上自己的 `session_id`，平台据此识别"这是哪个任务的 TeamLeader"，并校验它确实是该 task 的 teamleader session。
2. TeamLeader 调 `POST /agents/members` 创建成员，平台创建 session 并落库 `session_id ↔ task_id ↔ role`，把 `session_id` 返回。
3. TeamLeader 提交 todo 时，每项带 `assignee_session_id`，值就是第 2 步返回的 `session_id`。平台校验这个 session 属于同一 task。

也就是说绑定不是靠角色名去猜，而是**平台发 id、TeamLeader 回填 id**，平台手里有这张表可以校验，todo 与 session 的对应关系是显式的。

> 设计点：创建 Member session 走平台接口，还是 TeamLeader 直接调 Agent 服务？
> 倾向：**走平台接口**，由平台内部再调用对应角色 Agent 服务的对话接口。
> - TeamLeader 不直接调 Agent 服务：TeamLeader 不应该知道各 Agent 服务的地址/拓扑，平台按 `role` 路由即可；Agent 服务本身就是通用的 `claude_agent`，不认识 task/role 这些概念，创建 session 对它来说就是一次不带 `session_id` 的普通对话。
> - 走平台才能让平台成为唯一真相源：创建 session 本身是一条要落库的 Interaction，session↔task↔role 的登记、并发上限、角色白名单、鉴权都在平台这一层统一做。
> - 若 TeamLeader 直连 Agent 服务，平台要么不知道新 session 的存在（调度不了），要么还得让 Agent 回调平台登记——多一条链路，且绕过了限额与鉴权。
> - 代价是多一跳转发，但换来的是拓扑隐藏和状态收敛，值得。

> 设计点：为什么由 TeamLeader 主动调接口创建，而不是平台按 todo-list 批量建？
> 因为"需要几个成员、各自什么角色、给什么初始 prompt"本身就是拆解决策的一部分，让 TeamLeader 自己决定更自然；平台只需做鉴权、限额、落库。

### 3. 平台调度与初次生成后的完整时序

采用**平台调度**：TeamLeader 只提交 todo-list 和成员创建请求，不直接派发；派发由平台调度器做。这样状态只在平台一处，避免两边各自维护"谁做到哪了"。

调度规则：

- **ready 条件**：todo 的所有 `depends_on` 都处于 done。
- **串行 / 并行 / 汇聚**：不单独设"串行并行"字段，全靠 `depends_on` 的 DAG 表达——T2 依赖 T1 就是串行；T2、T3 都只依赖 T1 就是 T1 完成后并行；T4 依赖 T2、T3 就是汇聚。纯业务顺序（无数据依赖）也用 depends_on 表达。
- **并发**：同一批 ready 的 todo 并发派发，受全局并发上限约束。
- **失败**：todo 失败标 failed，依赖它的下游不再 ready，平台唤醒 TeamLeader 重新决策（重试 / 改 todo-list / 放弃）。
- **派发要带依赖产出**：下游 todo 的派发消息里附带依赖项的结果摘要，否则 member 拿不到上游信息。

初次生成后的完整时序：

```
TeamLeader 生成 todo-list
  → 调 POST /tasks/{task_id}/todos 提交（带 teamleader_session_id，version=1）
  → 平台校验：依赖是否存在、有无环、assignee_session_id 是否属于本任务
  → 落库，记 Interaction
  → 调度器计算 ready 集合：depends_on 为空的 todo
  → 对 ready 的 todo 逐个派发：调对应 member 的 session（/agent/chat，带 session_id resume）
      派发消息 = todo id + version + 任务描述 + 依赖项的结果摘要
  → member 执行，平台保持这条 SSE 连接
  → 收到 done：该 todo 标记 done，结果落库
  → 重新计算 ready → 派发下一批
  → 全部 done（或失败阻塞）→ 唤醒 TeamLeader 汇总
```

注意：**通知 member 发生在该 todo 就绪的那一刻**，不是 todo-list 生成的那一刻；todo-list 生成时只有依赖为空的 todo 会被立刻派发，其余 member 继续待命。

### 4. 完成判定

平台派发时就是 member 那次 `/agent/chat` 的调用方，手里持有这条 SSE 流：收到 `done` 即视为该 todo 完成，累积的文本作为结果落库；收到 `error` 或连接异常则标失败。不需要 member 再额外回调平台。之后平台更新 todo 状态、记录 Interaction、重新调度，全部完成后唤醒 TeamLeader。

### 5. todo-list 的多次提交与执行中变更

前提：todo-list 存在平台，**平台是唯一真相源**。todo-list 不是一次定稿——第一批完成后，TeamLeader 可能根据结果再补一批新 todo（甚至新建 member session），也可能修改/取消未完成的 todo。所以提交接口要支持**多次、增量提交**：

```
POST /tasks/{task_id}/todos
  { teamleader_session_id, base_version, ops: [
      { op: "add",    todo: {...} },
      { op: "update", todo: {...} },
      { op: "cancel", todo_id: "..." }
  ] }
  → 平台按 op 落库、记 Interaction、重新调度
```

- 每次提交 version + 1；平台保留每次提交的快照历史（Interaction），当前状态以最新版为准。
- **增量语义**：省略的 todo 不受影响，取消必须显式 `cancel`，避免 TeamLeader 漏写导致误删。
- `add` 的新 todo 可以依赖已完成的老 todo，也可以指向新建的 member session（新建 member 仍走同一个 `POST /agents/members` 接口）；如果依赖项已经 done，新 todo 立即可派发。
- 老 todo 的 running/done/failed 状态不被 update 影响；update 修改依赖时平台校验不会形成环。
- 每次提交后平台都重新计算 ready 集合并调度。

执行中的变更按成员状态分别处理：

| 成员状态 | 处理方式 |
|---|---|
| 未派发（pending） | **不需要通知**。平台派发时永远读最新版 todo，派发内容天然是最新的 |
| 已派发、执行中（running） | 当前这一轮**停不下来**（见下方说明）。变更消息先进入平台侧的待发队列，等该 member 本轮结束（收到 done/error）后再作为新消息发到它的 `session_id`，member 在下一轮读到后调整 |
| 已取消 | 平台不再派发；若正在执行，同样只能在本轮结束后发「已取消」消息让它停止后续动作。真要立刻停，只能用断连语义硬杀进程（见下） |
| 已完成 | 若变更影响到已完成结果，由 TeamLeader 决定是 resume 同一 session 重做，还是新建 session 重来 |

**关于「取消」：现有服务没有显式取消接口**

现有 `claude_agent` 的接口只有 `/agent/chat` 和 `/health`，消息写进 Claude 进程的 stdin 后会跑完这一轮，没有中途打断的能力；服务端也没有清理 `session.queue` 的接口。目前唯一能终止进程的路径是：

- 客户端断开 SSE 连接 → `req.on('close')` → `killSession`（SIGTERM，2 秒后 SIGKILL）
- 进程空闲超时（`CLAUDE_IDLE_TIMEOUT`）自动 SIGKILL

所以设计上要按"消息发出去就收不回"来约束：

1. **平台侧串行，不依赖服务端队列**：平台对同一个 member session 同时只发一条消息，收到本轮结束再发下一条。这样平台自己就知道该 session 当前在跑哪条消息、有没有积压，而不是把多条消息丢给服务端队列排队。
2. **变更通知是"下一轮生效"，不是即时打断**：todo 更新/取消消息进平台侧待发队列，本轮 done 后再发。member 的 system prompt / 首条指令里应约定：每轮开始先看有没有更新消息，收到取消/变更就按最新要求执行。
3. **紧急停止只能硬杀**：平台主动断开该次 SSE 连接即可触发 `killSession`。代价是当前轮被硬中断、拿不到正常结果，Claude 会话可能停在半途，后续 resume 是否干净有不确定性——所以只用于"方向完全错了、没必要等它做完"的场景，不能当常规取消手段。
4. **如果需要干净的取消**：得在服务端新增能力（如 cancel 接口：清理该 session 队列 + 终止当前进程），这属于后续可选改造，不在现有接口范围内。

其他关键点：

1. **调度时读最新版**：pending 的 todo 不用推送，因为平台调度器每次都从库里读最新内容派发。
2. **变更消息走同一 session 通道**：Member 就是 session，平台用 `session_id` 调对话接口发消息（resume）。消息格式固定，带 todo id + version。
3. **version 校验**：todo 带版本号，member 完成回调时带回自己执行的 version，平台据此判断结果是否基于最新版；过期结果可要求重做。
4. **TeamLeader 不直连 Member**：变更通知同样由平台发出，TeamLeader 只负责提交新版 todo-list。
5. **兜底校验**：Member 完成回调前，平台可要求它确认当前 todo 版本；或 Member 主动拉一次平台 todo 状态（pull）作为兜底，但主路径用平台 push。

### 6. 汇总与收尾

所有 todo 完成后，平台唤醒 TeamLeader 汇总结果（带 TeamLeader 那个 `session_id` 做 resume）；TeamLeader 输出最终答复，平台将其作为任务结果返回调用方。之后按策略回收各 session（容器常驻不销毁）。

---

## 五、记录边界（重要）

这是设计里最需要说清楚的一条：**平台记录"交互"，不记录"执行过程"**。

### 平台存储

- 任务元信息：任务描述、状态、创建/完成时间、trace_id
- 参与者关系：TeamLeader 与每个 Member 的 `session_id`、角色、父子关系
- todo-list 及其状态流转（pending / running / done / failed）
- **交互消息**：平台与 TeamLeader 之间、平台与 Member 之间的请求/响应（谁在什么时间给谁发了什么指令、返回了什么结果）
- 状态机变更事件、错误事件

### 平台不存储

- Member 内部的推理过程、工具调用明细、中间文件
- Claude 会话的完整 transcript（那是容器内 Claude 自己的事，靠 `--resume` 维持）

> 为什么这样划：平台要做的是"审计与编排"，不是"重放执行"。Member 的执行细节体量大、变化快，存到平台里会让平台变成重型日志库，也耦合了具体 agent 实现。保持平台轻量，Member 自洽。

---

## 六、数据模型草案（概念层面）

```
Task
  id, description, status, trace_id, created_at, updated_at
  teamleader_session_id

Todo
  id, task_id, title, description, depends_on[], status
  assignee_session_id (可空，指派后回填)

Session（即一个 Agent 实例的上下文）
  session_id, task_id, role (teamleader | member)
  agent_service (所在容器/服务标识)
  status, created_at, last_active_at

Interaction
  id, task_id, from (platform | teamleader | member:<session_id>)
  to (...), content_type (command | result | notify | error)
  payload, created_at
```

---

## 七、需要进一步讨论的开放问题

1. **TeamLeader 与 Member 的通信协议**：纯 HTTP 请求/响应，还是引入异步消息队列？Member 执行时间长，触发子任务大概率是异步的，平台需要支持"派发即返回，完成另行通知"。
2. **依赖与并发**：todo 之间可能串行也可能并行，平台调度器要不要做成一个简单的 DAG 执行器？并发上限如何与各 Agent 服务的容器资源挂钩。
3. **失败与重试**：Member 失败时，是重试同一 session，还是新建 session 重来？重试次数上限谁定（TeamLeader 还是平台）？
4. **Session TTL**：member session 提前创建后可能要等上游做完才轮到自己。`SESSION_TIMEOUT` 默认 30 分钟会把空闲 session 清掉，所以部署时要把该参数调大（按最长依赖链的等待时间留足余量），避免上下文丢失。
5. **鉴权与配额**：Member 调平台接口用什么身份（每 session 一个 token？），创建 session 要不要限额防失控。
6. **嵌套拆解**：Member 是否允许再派生子 session（递归），还是严格两层（Leader → Member）。倾向先做两层。
7. **平台单点**：平台自身挂了，进行中的任务怎么恢复——状态都在平台落库，重启后能否从 todo 状态继续。
8. **与现有 `claude_agent` 的关系**：Agent 服务直接复用现有镜像与 `/agent/chat` 接口（session 模型现成），平台只做一层编排，减少新代码。

---

## 八、示例：上线机房（拆解与数据流）

用一个具体场景把上面的流程走一遍，方便理解。

**场景**：上线一个新机房，涉及四类工作——资产采购/登记、网络设备配置、服务器配置、知识库更新。

**示例 agent 角色**：

| 角色 | 职责 |
|---|---|
| 客服（知识库）agent | 把上线结果（机房信息、设备清单、网段等）沉淀进知识库 |
| 网络agent | 网络设备配置、互联、IP 规划 |
| 服务器agent | 服务器安装、基础配置、纳管 |
| 资产agent | 资产采购、到货登记、CMDB 入库 |

### 8.1 TeamLeader 生成的 todo-list（示例）

| todo | 描述 | 负责 agent | 依赖 |
|---|---|---|---|
| T1 | 机房资产采购与登记 | 资产agent | 无 |
| T2 | 网络设备配置与联调 | 网络agent | T1 |
| T3 | 服务器安装与基础配置 | 服务器agent | T1 |
| T4 | 更新机房/设备知识库 | 客服（知识库）agent | T2、T3 |

TeamLeader 拆解完后，调用平台 `POST /agents/members` 在对应角色的 Agent 服务上创建 4 个 Member session，拿到 4 个 `session_id`，分别回填到 T1~T4 上。

### 8.2 数据流走向

流程图见同目录的 [agent-platform-dataflow.drawio](./agent-platform-dataflow.drawio)（可用 draw.io / diagrams.net 打开，页签一为数据流，页签二为 todo 多次提交调度，页签三为整体架构）。文字版：

```
调用方 ──提交任务──▶ 平台
平台 ──在 TeamLeader 服务上新建 session 并转发──▶ TeamLeader(session)
TeamLeader(session) ──拆解，生成 todo-list──▶ 调平台 POST /agents/members 创建 4 个 Member session
平台 ──在各角色 Agent 服务上建 session，返回 session_id──▶ 调度器
调度器 ──T1 无依赖，先派发──▶ 资产agent(session)
资产agent(session) ──完成，回调平台──▶ 平台更新 T1=done
平台 ──T1 done 唤醒依赖 T2/T3，并行派发──▶ 网络agent(session)、服务器agent(session)
网络agent / 服务器agent ──完成，回调平台──▶ 平台更新 T2/T3=done
平台 ──T2/T3 都 done，派发 T4──▶ 客服（知识库）agent(session)
客服（知识库）agent ──完成，回调平台──▶ 平台更新 T4=done
平台 ──全部 todo done，resume TeamLeader session──▶ TeamLeader 汇总
TeamLeader ──输出总结──▶ 平台 ──返回调用方──▶ 回收各 session（容器常驻）
```

### 8.3 每一步在平台上记录了什么

| 步骤 | 平台落库（Interaction） | 不落库（Member 内部） |
|---|---|---|
| 任务进入 | Task 记录、trace_id | — |
| TeamLeader 拆解 | TeamLeader 的响应（todo-list） | TeamLeader 内部思考 |
| 创建成员 | 4 个 session 记录、session_id、请求参数 | session 创建细节 |
| 派发 T1 | 平台→资产agent session 的指令 | 资产agent 查 CMDB、写工单等工具调用 |
| T1 完成 | 资产agent→平台的结果、T1 状态变更 | 资产agent 内部重试/中间过程 |
| 派发 T2/T3 | 两条指令交互 | 各自设备配置执行过程 |
| 派发 T4 | 平台→知识库agent session 指令 | 知识库文档写入过程 |
| 汇总 | TeamLeader 汇总结果、Task 终态 | — |

### 8.4 两次提交的调度流程（v1 四个任务 + v2 三个任务）

对应图：[agent-platform-dataflow.drawio](./agent-platform-dataflow.drawio) 的第二个页签「todo 多次提交调度」。

**平台规则**：没有"批次"实体，只有一个 task 下的 todo 表；每次提交是一组 `ops` 产生一个 version 并记 Interaction 快照；todo id 跨提交共用同一空间；每次提交后和每个 todo 完成后都重算 ready 集合；老 todo 的状态不受后续提交影响。

**第一次提交 v1（4 个任务）**

```
POST /tasks/{id}/todos
{ teamleader_session_id, base_version: 0, ops: [
    add T1 资产采购登记   deps=[]
    add T2 网络设备配置   deps=[T1]
    add T3 服务器配置     deps=[T1]
    add T4 更新知识库     deps=[T2,T3]
]}
→ 校验依赖存在 / 无环 / assignee session 属于本任务 → 落库 version=1

t0  ready={T1}          → 派发 T1
t1  T1 done             → ready={T2,T3} → 并行派发 T2、T3
t2  T2 done             → T4 还差 T3，无新 ready
t3  T3 done             → ready={T4}    → 派发 T4
t4  T4 done             → v1 全部 done → 唤醒 TeamLeader 汇总
```

**第二次提交 v2（3 个任务）**

```
POST /tasks/{id}/todos
{ teamleader_session_id, base_version: 1, ops: [
    add T5 监控接入     deps=[T1]
    add T6 上线验收测试 deps=[T5]     ← assignee 可指向新建的 member session
    add T7 更新运维文档 deps=[T4,T6]
]}
→ T1、T4 为老 id（允许依赖）；T5~T7 为新 id → 落库 version=2，快照为 T1~T7 共 7 条

t5  ready={T5}（T1 已 done）→ 派发 T5
t6  T5 done → ready={T6}    → 派发 T6
t7  T6 done → ready={T7}    → 派发 T7
t8  T7 done → T1~T7 全部 done → 唤醒 TeamLeader 汇总 → 返回调用方 → 回收 session
```

**最终状态表**

| todo | 状态 | deps | 来源版本 |
|---|---|---|---|
| T1 | done | [] | v1 |
| T2 | done | [T1] | v1 |
| T3 | done | [T1] | v1 |
| T4 | done | [T2,T3] | v1 |
| T5 | done | [T1] | v2 |
| T6 | done | [T5] | v2 |
| T7 | done | [T4,T6] | v2 |

**要点**

1. **v2 不必等 v1 全部结束**：平台不区分批次，永远只看当前 todo 表的依赖和状态。若 v2 在 T2 完成时就提交、且新 todo 依赖的是已完成的 T2，会立刻派发，与 v1 剩余任务并行。
2. **id 全局唯一**：新提交的 id 撞已有 id 按 update 语义处理；依赖里可引用老 id。
3. **快照按 version 存**：v1 是 4 条快照，v2 是 7 条快照，可追溯每次提交改了什么。
4. **权限校验**：`teamleader_session_id` 必须属于该 task；`assignee_session_id` 必须是本 task 下创建过的 session（新 session 需先调 `POST /agents/members` 拿 id）。
5. **每个 done 都触发重算**：依赖链逐级自动推进。

### 8.5 从这个示例看出的几个设计点

1. **依赖决定派发顺序**：T1 是所有工作的前提，平台调度器必须能识别 todo 的依赖关系，T1 没 done 之前不能派发 T2/T3。这说明 todo-list 的 `depends_on` 字段不是可选的，而是调度核心输入。
2. **并行度由 todo 自然产生**：T2 和 T3 互不依赖，可以并行，平台并发上限在这一层生效。
3. **每个 Member session 只干一类事**：角色边界清晰（网络 / 服务器 / 资产 / 知识库），所以每个 session 的上下文不会太杂，resume 时也稳定；同一角色服务可同时挂多个任务的 session，互不干扰。
4. **知识库更新放最后**：它依赖前面所有结果，天然是汇聚节点；如果前面失败，T4 不该被派发。
5. **平台不存执行过程**：资产agent 怎么查 CMDB、网络agent 怎么下发配置，平台都不关心，只记录"给它的指令"和"它返回的结果"。

---

## 九、小结

整体思路是把系统拆成三层职责：

- **平台**：session 编排 + 状态机 + 交互记录（唯一真相源）
- **TeamLeader**：拆解、派发意图、汇总
- **Member**：执行，自洽

所有跨 agent 的交互都经过平台，平台记录"谁对谁说了什么、结果是什么"，但不关心 Member 内部怎么想、怎么做的。这样平台保持轻量、可审计，Member 的实现可以独立演进。Agent 服务是常驻容器，任务是 session，任务之间靠 session 隔离。

---

*最后更新: 2026-12-19*
