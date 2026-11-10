# AI 圆桌演播厅

A、B 同时讨论周末客服。A 场观众刷新后，可以从一条分歧回到本场两位嘉宾说过的话。可运行的 React/TypeScript 前端包含讨论大厅、阵容确认页与演播厅。五场虚构讨论提供交互样例，真实服务按独立的 HTTP/SSE 契约接入。

| 入口 | 内容 |
| --- | --- |
| [阶段 06 双房、安全与 Gemini 审稿](docs/stage-06.md) | 跨房隔离、职业兼容、攻击与故障实验、真实房间逐字稿及审稿 |
| [阶段 05 讨论引擎与端到端实证](docs/stage-05.md) | 自拟题、六个 HTTP/SSE 操作、候选反查、红转绿与故障恢复 |
| [阶段 04 讨论引擎红灯](docs/stage-04.md) | Vitest 业务用例、期望与实际、阶段 03 回归结果及复跑命令 |
| [阶段 03 前端与浏览器验收](docs/stage-03.md) | 三种宽度的截图、焦点与滚动坐标、测试命令 |
| [讨论设计](docs/design.md) | 生命周期、确认开播的重试语义、房间实体关系、信任边界与初始限额 |
| [OpenAPI](docs/openapi.yaml) | 创建议题、生成阵容、开播、房间列表、快照及 SSE 线格式 |
| [SQLite](db/schema.sql) | 复合外键、按房间递增的事件序号与唯一开播记录 |
| [阶段 01 验收记录](docs/stage-01.md) | 实际运行结果、两位嘉宾的原话、待实测项 |
| [五场议题与阵容](content/seeds/rooms.json) | 决策背景、各方立场和改变判断的条件 |
| [阶段 02 内容与审稿](docs/stage-02.md) | 编辑前后对照、黄金样例、项目 Skill 和独立试审结果 |

## 启动本地讨论服务

使用 Node.js 24 和 pnpm 11。在两个终端从仓库根目录分别启动后端和前端。

```sh
cd backend
pnpm install --frozen-lockfile
cp -n .env.example .env
# 在此目录的 .env 中填写 GEMINI_API_KEY，可指定 GEMINI_MODEL。
pnpm start
```

```sh
cd frontend
pnpm install --frozen-lockfile
VITE_API_BASE_URL=http://127.0.0.1:3001 pnpm dev
```

在大厅选择「新建讨论」，填入自拟议题和专家数，生成阵容后确认开播。默认服务绑定 `127.0.0.1:3001`，数据库位于 `backend/data/roundtable.sqlite`。前端端口自定义时，后端用 `FRONTEND_ORIGIN` 配置完整来源。无凭证也可运行确定性浏览器验收。[本地讨论大厅](http://127.0.0.1:5173/) · [验收命令与实际记录](docs/stage-05.md)

## 打开样例演播厅

使用 Node.js 24 和 pnpm 11。在仓库根目录运行以下命令，再打开[本地讨论大厅](http://127.0.0.1:5173/)。

```sh
cd frontend
pnpm install --frozen-lockfile
pnpm dev
```

选择「进入演播厅」，在「共识与分歧」中查看原话。选择「查看阵容 → 确认开播」可从较早的样例片段开始，按「下一事件」观察嘉宾举手、开始发言、提交原话和发布洞察。窄屏使用顶部三个按钮切换分栏。现有样例无需后端或 API Key。[演播厅样例直达](http://127.0.0.1:5173/#/studio/demo-weekend-support)

## 从空库复跑

在仓库根目录使用 Node.js 24 LTS 和 Python 3.12。Node 脚本使用内置的 `node:sqlite`。以下命令新建临时目录并初始化一个可供检查的数据库。验收脚本另外创建和清理自己的临时双房间数据库。

```sh
work_dir="$(mktemp -d)"
node db/init.mjs "$work_dir/panel.sqlite"
node scripts/check-db.mjs --snapshot-out "$work_dir/room-a.json"
python3 -m venv "$work_dir/venv"
"$work_dir/venv/bin/python" -m pip install -r scripts/requirements-openapi.txt
"$work_dir/venv/bin/python" scripts/check-openapi.py --snapshot "$work_dir/room-a.json"
```

`check-db.mjs` 覆盖真实 SQLite 写入、外键拒绝和重新连接后的证据查询。`check-openapi.py` 解析文档、校验规范与样例，检查分歧引用和 SSE 帧，再用快照响应的 schema 校验刚从 SQLite 导出的 A 场数据。打开独立的 SQLite CLI 连接查看数据时，同样先执行 `PRAGMA foreign_keys=ON`。

## 导入五场样例，复核编辑结果

在仓库根目录运行。第一条命令会初始化数据库，随后写入五场样例的背景与阵容。每场一位主持人、四位专家，状态为待确认。相同数据重复导入时新增零场。

```sh
node db/seed.mjs "$(mktemp -d)/samples.sqlite"
node scripts/check-seeds.mjs
node scripts/check-editor.mjs
```

普通初始化只创建业务表。真实房间由创建者提交议题，通过本房阵容接口生成嘉宾，开播后根据已播内容继续讨论。固定台词仅用于标有「虚构讨论样例」的界面演示和编辑评测。[内容说明与试审方法](docs/stage-02.md)

## 阶段 01 的单请求探测

从已确认免费层的后端环境运行以下命令。Key 使用后端环境变量 `GEMINI_API_KEY` 或 `GOOGLE_API_KEY`。可通过 `GEMINI_MODEL` 指定该项目可用的文本模型。默认探测 `gemini-2.5-flash-lite`，发送一条“你好”，输出模型名及实际回复。无 Key 时输出 `SKIP`。免费资格取决于项目和模型。[Gemini 定价](https://ai.google.dev/gemini-api/docs/pricing)

```sh
node scripts/probe-gemini.mjs
# 如果凭证保存在仓库根目录的本地 .env
node --env-file=.env scripts/probe-gemini.mjs
```
