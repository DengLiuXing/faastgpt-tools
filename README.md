# faastgpt-tools

本机 FastGPT 的**运维与自动化工具 + 知识资产仓库**,与 FastGPT 源码分开管理。

- 远程:`https://github.com/DengLiuXing/faastgpt-tools.git`
- 默认工作目录:`/home/DLX/coding/FastGPT`(下文所有相对路径均以此为根)
- FastGPT 源码 checkout 在同级 `fastgpt/` 子目录,有自己的 `.git`,已被本仓库忽略

## 目录内容

```
.
├── .agents/skills/fastgpt-agent/   # 零依赖 Node ESM 操控工具（核心）
│   ├── SKILL.md                    # 唯一正文：全部命令、spec 格式、踩坑与实测记录
│   ├── references/                 # 深度参考：api-recipes / sandbox / pitfalls
│   └── scripts/                    # 8 个脚本，见下表
├── assets/
│   ├── agents/亲切导员.json         # 「亲切导员」Agent V2 的导出配置
│   └── Knowledge/                  # 知识库原始资料
│       ├── 学工制度/                # 151 个文件（docs/ + raw/）
│       ├── 计科制度/                # 39 个文件
│       └── 学工高频QA/              # 20 个文件
├── fastgpt/                        # 本地 FastGPT 源码（独立 git，不纳入本仓库）
└── .dev/ .codebuddy/               # 本地临时目录，已忽略
```

### 脚本一览

| 脚本 | 用途 |
|------|------|
| `fg.mjs` | 主 CLI：`detail` / `publish` / `chatTest` / `history` / `records` / `templates` / `create` / `save` / `fork` / `del` / `refresh` / `login` |
| `fg-agent.mjs` | Agent V2（chatAgent）表单式 CLI：`create` / `save` / `form` |
| `fg-tool.mjs` | 系统工具插件 CLI：`list` / `detail` / `install` / `uninstall` / `restore` / `run`（支持本地 `.pkg` / `.zip`） |
| `fg-builder.mjs` | 用节点模板拼应用 spec，自动串联入口/出口与排版 |
| `fg-layout.mjs` | 流程图分层自动排版（防节点重叠） |
| `kb.mjs` | 知识库 CLI：`list` / `create` / `status` / `import` / `search` / `delete` |
| `preprocess.py` | 制度文档预处理（裸文本「第X章 / 第X条」→ markdown 标题） |
| `start-fastgpt.sh` | dev server 启停与体检（`--check` / `--bg` / `--stop` / 前台） |

全部脚本零 npm 依赖,只用 Node 24 内置 `fetch`/`crypto`/`fs`(`preprocess.py` 需 Python 3),不修改 FastGPT 源码。

## 环境约定

- FastGPT 服务:`http://127.0.0.1:3000`(`FG_BASE_URL` 可覆盖)
- 会话文件:`/home/DLX/.config/fastgpt/session.json`(权限 600,`FG_SESSION_FILE` 可覆盖)
- 登录默认 `root`,密码与 `FG_USER` / `FG_PASS` 环境变量一致;401 时自动 refresh,再失败自动回退密码登录
- FastGPT 是**源码开发模式**:dev server 跑在本机 node 进程,依赖容器在 `fastgpt/deploy/dev/docker-compose.yml`,本体不在容器里

## 常用操作

所有命令在仓库根 `/home/DLX/coding/FastGPT` 执行。

### 1. 启停开发服务

```bash
S=.agents/skills/fastgpt-agent/scripts/start-fastgpt.sh
bash $S --check   # 体检：容器 / 模型 / 沙箱配置 / 端口
bash $S --bg      # 后台启动（约 50–60 秒可用）
bash $S --stop    # 停止
```

也可在 `fastgpt/` 目录直接 `pnpm dev`(执行 `build:workers && next dev`)。换环境变量必须重启;不要用 `pnpm dev | head`(SIGPIPE 会杀服务)。

### 2. 读/改/测应用

```bash
FG=.agents/skills/fastgpt-agent/scripts/fg.mjs
node $FG detail <appId> [--out /tmp/detail.json]
node $FG publish <appId> [versionName]
node $FG chatTest <appId> --vars '{"输入数字": 10}' [--nodes]
node $FG templates --id code --json
node $FG create <spec.json>
node $FG save <appId> <spec.json> [versionName]
node $FG fork <appId> <spec.json>
node $FG del <appId>

# 只读查历史会话与对话记录（不调用模型）
node $FG history <appId> [--pageSize 5]
node $FG records <appId> --latest
```

### 3. Agent V2（表单式 Agent）

```bash
AG=.agents/skills/fastgpt-agent/scripts/fg-agent.mjs
node $AG create <spec.json>          # 创建并自动发布初始版本
node $AG save <appId> <spec.json>    # 局部覆盖并发布（--no-publish 只存草稿）
node $AG form <appId>                # 读回表单 spec，可直接回灌 save
```

`assets/agents/亲切导员.json` 是一份可用的 spec 样例(表单形状,含 `aiSettings`、`selectedTools`、`dataset`、`chatConfig`)。

### 4. 系统工具插件

```bash
T=.agents/skills/fastgpt-agent/scripts/fg-tool.mjs
node $T list
node $T install <file.pkg|file.zip>    # 默认 scope=system，走 /admin/resources/tool
node $T uninstall <toolId>             # 实际上是禁用（Offline），可 restore
node $T restore <toolId>
node $T run <toolId> --input '{"k":v}' # 直连插件服务，不调用 LLM
```

### 5. 知识库导入

```bash
KB=.agents/skills/fastgpt-agent/scripts/kb.mjs
python3 .agents/skills/fastgpt-agent/scripts/preprocess.py <源md目录> <输出docs目录> <index.json>
node $KB list
ID=$(node $KB create "学工制度-知识库")
node $KB import $ID <index.json> --docs <docs目录> [--expect-chunks N]
node $KB status $ID
node $KB search $ID "国家奖学金多久发一次" --mode mixedRecall --n 5
```

制度文档预处理很关键:FastGPT 按 markdown 标题切分,裸文本「第X章 / 第X条」必须先转成 `##` / `###`。导入默认目标非空会报错,覆盖需 `--force`。

## 重要约定

1. **模型费用**:`chatTest`、`kb.mjs search`、`kb.mjs import` 等任何会触发 LLM / embedding / rerank 的操作,**执行前必须先向用户说明并获明确同意**。只读的 `detail` / `list` / `status` / `history` / `records` 不受限。
2. **API 契约**:发布与 chatTest 走登录态 `authToken`,不认 API key;`appId` 放 query 不放 body;发布时 `edges` 用 detail 返回的 Store 格式;chatTest 的 body 必须带 `chatId`。
3. **沙箱开关**:`AGENT_SANDBOX_PROVIDER` 为空时 `skills` / `useAgentSandbox` / `sandbox_*` 会被静默丢弃(不报错、发布仍成功)。`read_files`、`dataset_search` 不依赖沙箱。
4. **模型直写**:`requestUrl` 是完整端点(含 `/v1/chat/completions` 等),不能只写 base;直写 `ai_models` 必须 `isActive:true`,embedding 需 1536 维(PG `VECTOR(1536)`)。

## 深入文档

- `.agents/skills/fastgpt-agent/SKILL.md` — 全部命令、spec 字段、报错处理与实测记录(最全)
- `.agents/skills/fastgpt-agent/references/api-recipes.md` — HTTP API 配方
- `.agents/skills/fastgpt-agent/references/pitfalls.md` — 踩坑清单
- `.agents/skills/fastgpt-agent/references/sandbox.md` — 沙箱配置细节
- FastGPT 官方开发文档见 `fastgpt/document/content/self-host/dev.mdx` 与 https://doc.fastgpt.cn/zh-CN/self-host/dev
