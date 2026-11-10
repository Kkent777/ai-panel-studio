# AI 圆桌演播厅

观众可以从一条分歧跳回本房两位嘉宾的原话。想先看效果，打开固定的「周末客服」样例即可。想让嘉宾讨论自己的问题，需要在本地启动后端，由 Gemini 生成阵容、发言和总结。

## 应聘材料

[核心 Prompt 记录（PDF 阅读版）](submission/prompt-record.pdf) · [Prompt 原文（Markdown）](submission/prompt-record.md) · [开发工作流说明（PDF）](submission/workflow.pdf)

## 技术分工

| 技术 | 在一场讨论中负责什么 |
| --- | --- |
| React、TypeScript 与 Vite | Vite 启动和构建前端。React 渲染大厅、阵容确认页和演播厅。点选洞察中的引用，页面会将焦点移到同房实录中的对应原话。 |
| Node.js 24 | 本地后端提供 HTTP 和 SSE 接口，检查房主管理凭证、调度每房的模型调用，并在发布前校验发言和引用。 |
| SQLite | 保存每房的阵容、实录、洞察、引用和有序事件。刷新时从库中读取一致的快照，断线后按事件序号补读。 |
| SSE（服务器发送事件） | 浏览器读完快照后，用 EventSource 订阅本房后续的发言、嘉宾状态、洞察和结束事件。客户端断线后可从上次收到的序号续读。 |
| Gemini | 后端通过 Google Gen AI SDK 提交本房议题和上下文，生成阵容、开场及候选发言，提出洞察，收尾时从有依据的句子中选取总结。模型凭据只在后端使用。 |

## 首次安装

在本次检出的仓库根目录打开终端。安装带 npm 的 Node.js **24.x**（已装 nvm 可运行 `nvm install 24 && nvm use 24`），再安装前后端共同锁定的 **pnpm 11.25.0**。SQLite 由 Node 内置的 `node:sqlite` 提供。以下命令适用于 macOS 和 Linux。

```sh
node --version
npm install --global pnpm@11.25.0
pnpm --version
pnpm --dir backend install --frozen-lockfile
pnpm --dir frontend install --frozen-lockfile
```

## 打开样例演播厅

只体验固定回放时，装好前端依赖后从仓库根目录运行 `pnpm --dir frontend dev`。样例随前端提供，无需数据库、后端进程或 API Key。[讨论大厅](http://127.0.0.1:5173/) · [周末客服样例直达](http://127.0.0.1:5173/#/studio/demo-weekend-support)

1. 在大厅的「六人客服团队能否取消周末人工一线」选择「进入演播厅」。初始画面已有一条关于疑似盗号冻结时限的分歧。窄屏用 `Tab` 选中「共识与分歧」，按 `Enter` 打开。
2. 在这条**分歧**卡上，用 `Tab` 移至程砚的「查看甲方原话」，按 `Enter`。焦点进入现场实录 T13，安全工程师程砚说「AI 接首问可以。疑似盗号必须有人马上冻结」。
3. 返回同一分歧卡（窄屏先切回「共识与分歧」），用 `Tab`、`Enter` 激活林岚的「查看乙方原话」。焦点进入 T15，客服主管林岚说「冻结可以等到周一」。

## 启动本地讨论服务

**准备数据库。** 从仓库根目录执行。`db/init.mjs` 初始化默认库。需要样例数据时，再运行 `db/seed.mjs` 导入五场议题与阵容。首次输出 `Imported 5 scenarios; 0 already present.`，原样复跑新增零场。

```sh
mkdir -p backend/data
node db/init.mjs backend/data/roundtable.sqlite
node db/seed.mjs backend/data/roundtable.sqlite
```

五场种子都处于待确认状态，包含背景和嘉宾资料。浏览器固定回放直接读取前端样例。自拟议题也可从空库开始，后端首次启动会自动建目录、建表。换库可用后端环境变量 `ROUNDTABLE_DB` 指定绝对路径。[种子数据](content/seeds/rooms.json) · [导入与重复导入检查](docs/stage-02.md#导入后能查到什么)

**配置 Gemini。** 在这次检出的仓库根目录执行。用本地编辑器打开新建的 `backend/.env`，填写 `GEMINI_API_KEY`，将 `GEMINI_MODEL` 设为该项目可调用的模型。相同位置已有配置时，命令会保留它。

```sh
test -f backend/.env || cp backend/.env.example backend/.env
```

`backend/.env` 仅由本次检出目录的后端进程加载。它被 Git 忽略，新检出需要单独配置。前端只需要公开的 API 地址。更改后端配置后重启后端。[后端配置样例](backend/.env.example)

**启动两个进程。** 两个终端均从同一仓库根目录运行。

```sh
# 终端一，后端 HTTP / SSE，默认 127.0.0.1:3001
pnpm --dir backend start
```

```sh
# 终端二，Vite 前端，默认 127.0.0.1:5173
VITE_API_BASE_URL=http://127.0.0.1:3001 pnpm --dir frontend dev
```

打开大厅，选择「新建讨论」，把「选用样例议题」切换到「自拟议题」，填写问题，选 2–6 位专家，点击「生成嘉宾阵容」。阵容就绪后，检查主持人和专家，由建场者点击「确认开播」。演播厅会陆续收到本房的发言与洞察，分享房间链接可让其他本机浏览器会话只读加入。[讨论大厅](http://127.0.0.1:5173/) · [检查后端房间列表](http://127.0.0.1:3001/rooms)

同一前端仍可从大厅进入固定样例。若自拟议题的按钮显示「保存草稿」，请用上面的 `VITE_API_BASE_URL` 命令重启前端。若显示「生成样例阵容」，请先在下拉框选「自拟议题」。改端口时，前端的 API 地址应指向后端 `PORT`，后端的 `FRONTEND_ORIGIN` 应与浏览器实际打开的前端来源完全一致。

如果 5173 已占用，在两个终端分别用 `FRONTEND_ORIGIN=http://127.0.0.1:5174 pnpm --dir backend start` 和 `VITE_API_BASE_URL=http://127.0.0.1:3001 pnpm --dir frontend dev --port 5174` 启动，然后访问 [5174 上的大厅](http://127.0.0.1:5174/)。只看无 Key 固定样例时，运行 `pnpm --dir frontend dev --port 5174` 即可。

## HTTP 与直播接口

下列路径相对于后端地址，默认是 `http://127.0.0.1:3001`。将 `{roomId}` 替换为建场时取得的 ID。生成阵容和确认开播需要请求头 `Authorization: Bearer <ownerToken>`。分享房间链接时只传房间 ID。

| 方法 | 路径 | 用途及成功响应 |
| --- | --- | --- |
| POST | `/rooms` | 提交议题，可指定专家数和讨论步数。`201` 返回草稿房间的 `roomId` 和 `ownerToken`。明文管理凭证仅在此响应中提供。 |
| GET | `/rooms` | `200` 返回公开房间列表，每项含 ID、议题和状态。同题房间按 ID 区分。 |
| POST | `/rooms/{roomId}/roster` | 房主提交阵容生成任务。`202` 表示已受理，状态为 `generating`。名单就绪后通过 `roster.ready` 事件或快照读取。仅草稿或阵容生成失败的房间可提交。 |
| POST | `/rooms/{roomId}/start` | 房主确认待播阵容。首次开播返回 `200` 和新开播事件的 `startSeq`。双击或超时重试均返回同一序号、当时的房间状态和 `replayed: true`，只启动一场讨论。 |
| GET | `/rooms/{roomId}/snapshot` | 加入或刷新时调用。`200` 返回同一读事务中的房间状态、嘉宾、已播原话、洞察、总结和 `cursor`。游标是快照已经包含的本房最后一个事件序号。 |
| GET | `/rooms/{roomId}/events` | 以 `?after=<cursor>` 建立 SSE 订阅。服务器按序补发并推送本房序号大于游标的事件。自动重连时优先采用 `Last-Event-ID`。已读到结束事件的客户端再次连接时收到 `204`。 |

请求体、权限错误、事件名和逐帧格式见[完整 OpenAPI 契约](docs/openapi.yaml)。

## 验证与限制

- **固定样例。** 在新检出、无 Key 的环境中，Chromium 已在 390×844、1440×900 和 1920×1080 三个视口验证双方的焦点、逐字原话和回看后返回直播。仅启动前端和连接本地 API 的前端均可走这条路径。[浏览器断言](frontend/tests/studio.spec.ts) · [焦点与滚动记录](docs/stage-03.md)
- **大厅与阵容。** 大厅每两秒查询一次房间列表。在另一浏览器开播或结束讨论，已打开的大厅也会更新。新生成的每位嘉宾都有职业和头衔。三种视口均测过 13 场讨论及七人阵容的滚动，Tab 和 Enter 可以直接确认开播。[修复前尺寸](docs/stage-07/layout-before.md) · [修复后尺寸与复跑命令](docs/stage-07/layout-after.md)
- **动态房间。** 用模型替身、真实 HTTP/SSE 和临时 SQLite 可复跑自拟题创建、房主确认和断线续读。阶段 06 的真实 Gemini 完整场归档了 7 条公开原话和主持人总结。阶段 07 的定向实测从归档检查点恢复，只调用一次真实模型生成总结。其他真实房间曾因 429、503 或引用校验失败而中断。[端到端测试](frontend/integration/live.spec.ts) · [真实完整场](docs/stage-06/gemini-room.json) · [总结单次复验](docs/stage-07/gemini-summary.json)
- **四位专家的真实讨论。** 社区图书馆议题中，两位嘉宾分别选择提早开门和午间增开借阅台。浏览器在直播中显示了引用双方原话的分歧卡；主持人随后追问只有两人值班时如何保障休息，下一位专家直接回应。[现场记录与复跑](docs/library-live-check.md)
- **洞察与总结。** 共识和分歧都需要本房至少两位嘉宾的已播陈述。主持人的提问可以交代背景，只有表态才能作为立场证据。发布回归逐项核对同一行动的赞成与反对、被省略的前提，以及洞察正文是否更换了行动。收尾只取本房通过检查的洞察或已播原话。对明确投票、动作及条件能直接对齐的句式，程序可自动发布。含蓄表态、自由转述或复杂前提可能会使有依据的洞察暂缓，仍可从实录核对原话。[发布回归用例](backend/tests/editor-publication.test.mjs) · [阶段 07 验收及适用范围](docs/stage-07.md)
- **改口与撤回。** 嘉宾对同一行动和条件明确改口后，原洞察卡会标出“已撤回”。点“查看撤回原话”可定位到这次发言；原来的两条引用仍能回看。迟到的旧提案不能使用失效立场，新共识或分歧需要仍然有效的来源。[两种发言顺序的实测](docs/stance-retractions.md)
- **运行范围。** 开发服务绑定本机回环地址。前端只运行固定样例时，自拟题保存在当前浏览器会话的草稿中。Gemini 路径需要可用的后端凭据和上游连接。[架构、信任边界与资源预算](docs/design.md#信任边界与资源预算)

复跑浏览器检查时，先在本机安装 Playwright Chromium。已有 Chrome 也可用 `PLAYWRIGHT_CHROMIUM_EXECUTABLE` 指向其可执行文件。按下列顺序执行时，样例与布局使用 5274/15274，动态、逐帧和安全用例分别使用 5187/3187、5193/3193 和 5194/3194。动态测试使用临时 SQLite 和模型替身。

```sh
pnpm --dir backend typecheck
pnpm --dir backend test
pnpm --dir frontend build
pnpm --dir frontend test:events
pnpm --dir frontend exec playwright install chromium
CI=1 PLAYWRIGHT_TEST_PORT=5274 pnpm --dir frontend test:e2e
pnpm --dir frontend exec playwright test --config playwright.live.config.ts
pnpm --dir frontend exec playwright test --config playwright.occupation.config.ts
pnpm --dir frontend exec playwright test --config playwright.security.config.ts
```

## 根据实测安排的后续改进

- **说明模型中断后还能做什么。** 在一次真实 Gemini 讨论中，将最短请求间隔设为 13 秒后没有再遇到 429，但第二步连续三次收到 503，房内只留下两条已播原话。可以在中断页注明停在哪一步、剩余请求预算以及已保存的实录入口，并用同一故障序列验收页面提示。[真实中断房间](docs/stage-06/gemini-paced.json) · [派发与故障经过](docs/stage-06.md#诊断与定向复验)
- **补测手机上嘉宾状态能读多久。** 在 1440×900 的 Chromium 中，修复前「准备发言」和「发言中」的可见时长均为 0 毫秒，修复后一次实测分别为 1,517 和 1,500 毫秒。可在 390 像素宽的屏幕上打开嘉宾席，用相同的逐帧方法测量姓名、状态和关注点同时可见的时长，核对窄屏分栏切换后的读数。[逐帧观测与计数标准](docs/stage-07/visibility.md)

## 从空库复跑

契约检查另需 Python 3.12。以下脚本在临时目录操作，依次校验 SQLite 中的房间与引用、导出快照、OpenAPI、种子和编辑样例。

```sh
work_dir="$(mktemp -d)"
node db/init.mjs "$work_dir/panel.sqlite"
node scripts/check-db.mjs --snapshot-out "$work_dir/room-a.json"
python3.12 -m venv "$work_dir/venv"
"$work_dir/venv/bin/python" -m pip install -r scripts/requirements-openapi.txt
"$work_dir/venv/bin/python" scripts/check-openapi.py --snapshot "$work_dir/room-a.json"
node scripts/check-seeds.mjs
node scripts/check-editor.mjs
node scripts/check-stage06-review.mjs
```

## 设计与验收资料

| 想了解什么 | 从这里开始 |
| --- | --- |
| 讨论如何开播、续读和收尾 | [生命周期与架构](docs/design.md) · [SQLite 实体关系图（ER）](docs/design.md#sqlite-中的房间归属) · [建表 SQL](db/schema.sql) |
| 如何接入真实服务 | [OpenAPI 3.1：HTTP 操作、快照和 SSE](docs/openapi.yaml) · [阶段 01 契约验收](docs/stage-01.md) |
| 固定样例如何编写与核查 | [阶段 02 内容编辑](docs/stage-02.md) · [阶段 03 浏览器实测](docs/stage-03.md) |
| 怎样从网页原话追溯模型候选 | [阶段 04 失败用例](docs/stage-04.md) · [阶段 05 实现与复跑](docs/stage-05.md) |
| 怎么验证两个房间和真实上游 | [阶段 06 双房隔离、安全与 Gemini 实录](docs/stage-06.md) |
| 怎样复核内容发布和嘉宾席状态 | [阶段 07 验收](docs/stage-07.md) · [嘉宾状态可见时长实测](docs/stage-07/visibility.md) |

## 有免费项目时验证 Gemini

若只想核对凭据和模型，下面的脚本从后端目录加载同一份本地配置，发送一条“你好”并输出模型及回复。无凭据会显示 `SKIP`。计费与额度取决于项目和模型。[单请求探测脚本](scripts/probe-gemini.mjs)

```sh
(cd backend && node --env-file-if-exists=.env ../scripts/probe-gemini.mjs)
```
