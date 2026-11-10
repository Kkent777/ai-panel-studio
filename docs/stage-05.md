# 阶段 05 · 从现场原话追到模型候选

在浏览器新建「社区雨伞应该当晚归还，还是允许借到次日？」。值班员要求当晚还伞，晚班司机主张次日归还。在直播中的分歧卡上用键盘打开乙方原话，焦点落到方晴的「我主张次日归还，晚班居民今晚还需要用伞。」。这场确定性验收使用真实 React、Node HTTP、Chromium EventSource 和临时 SQLite，仅替换模型调用。[浏览器验收](../frontend/integration/live.spec.ts)

| 在哪里看 | 本次实际读到的值 |
| --- | --- |
| 浏览器发言锚点 | `speech-643ba709-b358-42f8-8fb0-a8b2036cf3a1` |
| 事件 | 房间 `cbdf62b1-b394-4aa2-a182-909aa9940a50` 的第 15 号 `speech.published`；实收的 SSE 数据和事件表的 JSON 相同 |
| 已播实录 | `published_speeches` 的发言 ID 对应该锚点后缀，嘉宾 ID 为 `rider`，序号为 15 |
| 模型提案 | 输入游标为 12，候选 ID 为 `offer-2`，意向为 `rebut`，程序将其标为 `selected`；候选正文与公开原话一致 |

浏览器在游标 12 处被主动断开 SSE。房间继续运行，同一 EventSource 带 `Last-Event-ID: 12` 重连后收到分歧。收尾后整页刷新，另开一位匿名观众，两个页面都读到相同总结。正常调用共有 9 次，分别为阵容 1、开场 1、讨论 6、总结 1，重试 0 次。每次复跑会得到新的房间和发言 ID；Playwright 输出 `ROOM_TRACE`，并随测试结果附上 JSON。

在本地数据库复核其他场次时，以下两个参数分别绑定浏览器地址里的房间 ID 和发言锚点去掉 `speech-` 后的 ID。

```sql
SELECT s.room_id, e.seq, e.payload_json, s.text, s.guest_id,
       c.request_cursor, c.candidate_id, c.intent, c.reply_to, c.decision
FROM published_speeches AS s
JOIN events AS e ON (e.room_id, e.seq) = (s.room_id, s.seq)
JOIN model_candidates AS c ON (c.room_id, c.speech_id) = (s.room_id, s.id)
WHERE s.room_id = ? AND s.id = ?;
```

## 模型与程序各负责什么

| 路径 | 行为 |
| --- | --- |
| 阵容、开场、讨论、总结 | 各有独立模板。SDK 使用 JSON Schema 请求结构化输出，网关以 Zod `safeParse` 核对公开字段及文本。输出不能越过本房的数据库校验。[模板](../backend/prompts.mjs) · [SDK](../backend/model.mjs) · [结构校验](../backend/schemas.mjs) |
| 选择发言人 | 每步模型收到本房议题、阵容、最近至多 12 条已播原话和已有要点。模型提议发言人、意向、回应对象、原话及备用追问。程序核对候选身份和回应目标，优先采纳有有效回应对象的候选，再比较近期参与情况，平局由稳定的嘉宾 ID 打破。无人接话时采用本房主持人的追问。[裁决与写入](../backend/round.mjs) |
| 增量洞察 | 提案须指向本房已播且来自至少两位嘉宾的原话。程序保存有序引用；修订用同一洞察 ID 和新序号更新快照，旧公开帧仍能回放。任何一项校验失败都回滚本次发布。[发布事务](../backend/insights.mjs) · [数据库约束](../db/schema.sql) |
| 运行房间 | 创建者的有效确认认领唯一开播记录；提交后启动任务。检查点和观察者读取分开。模型在写事务外运行，结果提交时再校验进度，重复或迟到的工作不能重播。主持人总结和唯一的结束事件一起提交。[房间入口](../backend/rooms.mjs) · [任务与恢复](../backend/engine.mjs) |
| 广播房间 | `emit` 向事件表追加数据，`transaction` 在 COMMIT 后通知本机订阅。HTTP 从 SQLite 按房间游标回放，写入真实 SSE 线格式；同时定时回查以覆盖通知落空。公开事件只含选中原话和经过校验的洞察。[存储与通知](../backend/store.mjs) · [HTTP/SSE](../backend/http.mjs) |

`code-simplifier` 复审把选择专家、判定主持人是否可追问的逻辑集中到纯函数 `adjudicateCandidates`，由 `selectSpeaker` 作排序决定。承担写库副作用的 `publishSelection` 单独保存嘉宾状态、公开原话及私有候选。保留落选候选能说明为何选中乙方，同时避免未播文本进入浏览器。重构前后均运行原 04 的四个测试文件加 `trace.test.mjs`，相同 30 项全部通过，随后执行后端类型检查。

## 红灯与故障验收

开工从 `020cfa7` 执行 Vitest，原 24 项为 11 绿、13 红，退出码 1。13 个失败包括阵容与确认 5 个、调度 4 个、洞察 2 个、时序 2 个；现在 24 项全部通过。[逐例红转绿记录](stage-05-results.md)

| 新增用例先观察到的结果 | 实现后的结果 |
| --- | --- |
| 直播中再次生成阵容触发重复嘉宾 SQLite 错误，live 退回 generating，游标 4→5，阵容调用 0→1 | 原子认领只接受 draft 或生成阶段失败；直播房返回 409，整个快照与四类调用数相同 |
| 单步短场只发生阵容调用，开场、讨论和总结均为零 | 四类正常调用各一次，单个 `room.ended` 与自然语言总结均已持久化，两位观众读取不消费额度 |
| 截断 429 正文时 SDK 丢失状态码；未配置 Key 时曾误扣一次尝试 | 适配器直接保留响应头与状态码，单次 SDK 调用不会私自重试；缺凭证时出网和计费尝试均为零 |
| 并发推进、洞察修订、未提交事务通知、私有候选追溯的断言曾失败 | 同轮只能提交一次；公开原话、来源和候选能从不同读路径一致取回；回滚不通知 SSE |
| 子进程在模型请求中被终止，未完成尝试曾遗留在 started 状态 | 重开文件标记中断，从已提交开场续播；旧开场、原话、开播序号和已结束房间均保留 |

同一 Node 后端的项目级模型并发为 1，房间在排队或退避期间让出调用名额。每场总尝试上限为 `stepLimit + 6`，默认短场即 9 次正常调用加 3 次额外尝试。单次请求默认超时 30 秒；每个操作最多尝试 3 次。429 优先按有效的 `Retry-After` 等待，超过 60 秒中断本次工作。缺少有效提示时从 1 秒开始指数退避，间隔上限 8 秒。私有尝试记录保存阶段、房间、次数、结果与时延，日志不写 Key、模型输入、候选或上游响应正文。A 房限流耗尽、超时迟到、返回非法提案时，B 房均能按自己的预算收尾。[网关](../backend/gateway.mjs) · [双房故障和重启测试](../backend/tests/recovery.test.mjs)

## 复跑与真实模型状态

按 [README 启动两个进程](../README.md#启动本地讨论服务)。创建返回 201，申请生成阵容即时返回 202 和 generating；只有模型完成且完整名单已提交后，快照才进入 awaiting_confirmation。写操作校验回环 Host 和端口、允许的浏览器 Origin，以及本房管理凭证。读操作使用公开快照和 SSE。[六个操作与线格式](openapi.yaml)

```sh
(cd backend && pnpm install --frozen-lockfile && pnpm test && pnpm typecheck)
(cd frontend && pnpm install --frozen-lockfile && pnpm build && pnpm test:events)
(cd frontend && pnpm exec playwright install chromium && pnpm test:e2e)
(cd frontend && pnpm exec playwright test --config playwright.live.config.ts)
```

本地后端 10 个测试文件共 58 项全部通过，后端类型检查通过。前端回归包含 03 的 2 项事件测试和三种宽度下的 12 项浏览器测试，另有上述自拟题的完整浏览器验收。OpenAPI 3.1 校验了 27 个媒体示例、6 帧 SSE 和从 SQLite 实际导出的快照。安装了 Chrome 的机器也可将 `PLAYWRIGHT_CHROMIUM_EXECUTABLE` 指向可执行文件。

本机未配置 `GEMINI_API_KEY`。已实际运行下列短场命令，结果为 `SKIP`，真实调用 0 次、重试 0 次。默认模型 `gemini-3.1-flash-lite` 在 Google 定价表中有免费层，实际项目可用性与真实提案质量待实测。指定已确认免费项目的后端 Key 后，同一命令会输出模型、正常调用总数、重试总数及本场结果；单次调用日志可按阶段复核。[Google 定价](https://ai.google.dev/gemini-api/docs/pricing?hl=en) · [真实短场入口](../backend/model-smoke.mjs)

```sh
cd backend
node --env-file-if-exists=.env model-smoke.mjs --free-project
```
