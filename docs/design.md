# 从一条分歧回到本场原话

A、B 都讨论“周末客服是否应该延长人工服务时间？”。首页的两个条目用 `roomId` 区分。打开 A 后，前端以 A 的快照建立嘉宾、发言与洞察的本地索引。点选分歧的两条引用，分别以 `(roomId, speechId)` 定位已播发言，再以 `(roomId, guestId)` 取出发言者的姓名、职业和颜色。刷新页面仍可完成同样的操作。接口文档提供可校验的快照和逐帧示例。[OpenAPI 契约](openapi.yaml)

## 讨论生命周期

```mermaid
stateDiagram-v2
    state "草稿" as draft
    state "生成阵容" as generating
    state "待确认" as awaiting_confirmation
    state "直播" as live
    state "结束" as ended
    state "失败 · 生成阵容" as generation_failed
    state "失败 · 直播中断" as live_failed

    [*] --> draft : 创建议题
    draft --> generating : 创建者请求生成阵容
    generating --> awaiting_confirmation : 后端校验并保存整组嘉宾
    generating --> generation_failed : 调用或阵容校验失败
    generation_failed --> generating : 创建者重试
    awaiting_confirmation --> live : 创建者确认开播
    live --> live : 发表原话或提炼洞察
    live --> ended : 提交主持人的自然语言总结
    live --> live_failed : 重试耗尽或任务中断
    live_failed --> live : 后端按已提交进度恢复
    ended --> [*]
```

失败在存储和 HTTP 中共用 `failed` 状态，用 `generation` 或 `live` 区分恢复路径。阵容须包含一名主持人和议题指定数量的专家，校验通过后整组提交。生成期间重启时，后端将未完成的生成标记为可重试。直播期间重启时，调度器检查本场唯一的开播记录和已提交进度，继续未完成的一步。每步以最新进度为条件提交，过期的模型响应丢弃。模型请求可能因崩溃而重发，已播原话及其引用必须保持原位。

### 创建者确认开播

| 收到 `POST /rooms/{roomId}/start` 时 | 事务行为 | HTTP 结果 |
| --- | --- | --- |
| 已通过本场创建者鉴权，已是 `awaiting_confirmation`，阵容完整，尚无开播记录 | 在同一个 `BEGIN IMMEDIATE` 事务中复核前置条件，切换为 `live`，追加本场唯一的 `room.started`。该持久事件也登记了待推进的直播，提交后调度器才可启动模型请求 | `200`，返回本场 `startSeq`，`replayed=false` |
| 已通过鉴权，已存在本场开播记录 | 返回原来的开播序号。网络重试、两个标签页同时确认、结束或直播失败后的再确认都走这条路径，事件数和任务数保持不变 | `200`，同一 `startSeq`，`replayed=true` |
| 已通过鉴权，尚无开播记录，仍在草稿、生成中或生成失败 | 回滚，无开播事件和模型任务 | `409`，返回当前状态 |

先鉴权，再在写事务中查本场的开播记录，最后判断是否允许首次开播。创建者凭证来自创建响应，服务端仅存摘要。第二位观众可公开读取列表、快照和事件，加入时无需调用开播接口。开播、读快照和订阅的完整响应见[接口契约](openapi.yaml)。

## SQLite 中的房间归属

```mermaid
erDiagram
    ROOMS ||--o{ GUESTS : "确定阵容"
    ROOMS ||--o{ EVENTS : "分配本场序号"
    GUESTS ||--o{ PUBLISHED_SPEECHES : "留下原话"
    ROOMS ||--o{ INSIGHTS : "形成洞察"
    PUBLISHED_SPEECHES ||--o{ CITATIONS : "提供证据"
    INSIGHTS ||--o{ CITATIONS : "按序引用"
    ROOMS {
        text id PK
        text topic
        int expert_count
        int step_limit
        text status
    }
    GUESTS {
        text room_id PK,FK
        text id PK
        text role
        text name
    }
    PUBLISHED_SPEECHES {
        text room_id PK,FK
        text id PK
        text guest_id FK
        int seq FK
        text text
    }
    INSIGHTS {
        text room_id PK,FK
        text id PK
        text kind
        int seq FK
        text text
    }
    CITATIONS {
        text room_id PK,FK
        text insight_id PK,FK
        text speech_id PK,FK
        int position
    }
    EVENTS {
        text room_id PK,FK
        int seq PK
        text type
        text payload_json
    }
    EVENTS ||--o| PUBLISHED_SPEECHES : "公布发言"
    EVENTS ||--o| INSIGHTS : "公布洞察"
```

每个子实体的标识都在房间内解释。引用有两条复合外键，`(room_id, insight_id)` 指向洞察，`(room_id, speech_id)` 指向已播发言。两个父键都是 `(room_id, id)`。候选发言留在后端，校验并播出时才进入已播表。引用始终指向已保存的原话。分歧发布前需检验至少两条引用来自两位不同嘉宾，且发言序号均早于洞察。见[可执行建表脚本](../db/schema.sql)。

每个连接在开始事务前执行 `PRAGMA foreign_keys=ON` 并读取设置确认值为 1。发布事务同时提交事件、业务行、引用和进度。按房间分配连续递增的序号。写入冲突或任何一项校验失败时整笔回滚。公开读取始终指定路径中的房间 ID。[SQLite 外键规范](https://www.sqlite.org/foreignkeys.html)

## 刷新与第二位观众

| 场景 | 客户端与服务端的约定 | 验收观察 |
| --- | --- | --- |
| 观众首次打开 A | 单个读事务组装 A 的公开快照与 `cursor`（该视图中最后的本场序号，空日志为 0）。使用 `EventSource` 订阅 A 的 `events?after=cursor` | 服务端按序发送已提交且 `seq > cursor` 的 A 事件，包括快照返回与建连之间新到的事件 |
| 同一个 EventSource 自动重连 | 浏览器带上最后分派的 `Last-Event-ID`，服务端优先使用该值，再考虑 URL 上较旧的 `after` | 客户端按 `(roomId, seq)` 去重。每次读取都从持久日志继续，唤醒通知只用于缩短等待 |
| 整页刷新，或从 B 切换到 A | 关闭旧订阅，丢弃旧视图和晚到回调。根据路由重读 A 的快照，使用其游标创建新的 EventSource | 原来播过的分歧、双方原话和嘉宾都在快照内。追溯时无需重新调用 Gemini |
| 第二位观众加入同一场直播 | 列表进入已有 A，执行与首位观众相同的读取流程。可同时观察 B 的日志继续增长 | 两名观众看到同一场的嘉宾、原话和分歧。加入前后 A 的开播记录仍为一条，模型任务数不因观众增加 |

SSE 的每个命名事件包含 `id`、`event`、JSON 格式的 `data` 及结尾空行。浏览器对新建和自动重连的 EventSource 有不同的游标行为。[WHATWG 事件流规范](https://html.spec.whatwg.org/multipage/server-sent-events.html)

## 信任边界与资源预算

```mermaid
flowchart LR
    subgraph browser["浏览器 · React / TypeScript"]
        view["创建者表单与观众演播厅"]
    end
    subgraph server["本地 Node.js 后端 · 独立进程"]
        api["HTTP 与 SSE · 鉴权和只读投影"]
        worker["房间调度器 · 构造模型请求"]
        writer["校验器与事务写入"]
        env["后端环境变量 · Gemini Key"]
    end
    subgraph storage["本机 SQLite · 后端独占文件"]
        db[("业务记录和房间事件日志")]
    end
    subgraph external["外部模型服务"]
        model["Gemini"]
    end
    view -->|"创建议题、提交创建者命令"| api
    api -->|"校验后的创建或管理命令"| writer
    db -->|"仅该房间的公开投影和事件"| api
    api -->|"JSON 快照、SSE"| view
    db -->|"待执行的房间与进度"| worker
    env -->|"仅服务端模型适配器读取"| worker
    worker -->|"HTTPS：议题、角色及本场上下文"| model
    model -->|"候选阵容、发言、洞察或总结"| worker
    worker -->|"候选结果和预期房间进度"| writer
    writer -->|"事务提交公开事件及对应业务行"| db
```

前后端独立运行。开发地址约定为前端 `http://127.0.0.1:5173`、后端 `http://127.0.0.1:3001`。后端绑定回环地址，跨源请求仅允许配置的前端源。创建者凭证限定房间。后端模型适配器在请求头中使用 Gemini Key。数据库文件、环境变量、调度进度和原始模型响应都留在服务端。后端依据当前任务决定房间和事件名，只把通过字段、归属和引用校验的公开投影写入日志。前端将模型文本按普通文本渲染。

| 资源 | 初始约束 | 选择依据 |
| --- | --- | --- |
| 议题 | 去首尾空白后 1–300 个 Unicode 码点 | 容纳决策背景和一个明确问题，也给每次重发议题限定输入成本 |
| 专家人数 | 2–6 名，默认 4 名，另有 1 名主持人 | 两人可形成有出处的分歧。六名专家加主持人仍能逐人展示立场，角色上下文规模有界 |
| 讨论步数 | 1–12 步，默认 6 步 | 一步推进一次讨论决策，开场和收尾各另计，避免主持人和专家循环追加回复 |
| Gemini 项目级并发 | 每项目最多 1 个在途请求 | 本地 MVP 以一个后端进程持有共享队列，A、B 各自保持直播状态，按房间轮转取下一次请求。429 时遵守服务端退避提示，有界重试后记录失败 |

这些是产品初值。项目的 RPM、TPM、RPD 与可用模型以其实际额度为准，串行调度仍需处理限流。[Gemini 项目限额](https://ai.google.dev/gemini-api/docs/rate-limits)
