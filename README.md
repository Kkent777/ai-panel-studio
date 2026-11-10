# AI 圆桌演播厅 · 数据与接口契约

A、B 同时讨论周末客服。A 场观众刷新后，可以从一条分歧回到本场两位嘉宾说过的话。本阶段提供 SQLite 初始化脚本、六个 HTTP 操作的 OpenAPI 3.1 契约，以及隔离和续接样例。后续 React/TypeScript 前端和独立 Node.js 后端按这些契约实现。

| 入口 | 内容 |
| --- | --- |
| [讨论设计](docs/design.md) | 生命周期、确认开播的重试语义、房间实体关系、信任边界与初始限额 |
| [OpenAPI](docs/openapi.yaml) | 创建议题、生成阵容、开播、房间列表、快照及 SSE 线格式 |
| [SQLite](db/schema.sql) | 复合外键、按房间递增的事件序号与唯一开播记录 |
| [阶段验收记录](docs/stage-01.md) | 实际运行结果、两位嘉宾的原话、待实测项 |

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

## 有免费项目时验证 Gemini

从已确认免费层的后端环境运行以下命令。Key 使用后端环境变量 `GEMINI_API_KEY` 或 `GOOGLE_API_KEY`。可通过 `GEMINI_MODEL` 指定该项目可用的文本模型。默认探测 `gemini-2.5-flash-lite`，发送一条“你好”，输出模型名及实际回复。无 Key 时输出 `SKIP`。免费资格取决于项目和模型。[Gemini 定价](https://ai.google.dev/gemini-api/docs/pricing)

```sh
node scripts/probe-gemini.mjs
# 如果凭证保存在仓库根目录的本地 .env
node --env-file=.env scripts/probe-gemini.mjs
```
