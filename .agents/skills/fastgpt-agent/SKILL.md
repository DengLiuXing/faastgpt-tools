---
name: fastgpt-agent
description: 零依赖 Node ESM 工具，供 Agent 用 HTTP API 操控本机 FastGPT：登录会话持久化与自动续期（session.json + refresh）、读取应用详情、搭建/保存/发布工作流与插件、创建/修改/读回 Agent V2（chatAgent 表单式 Agent）、系统工具插件本地安装/卸载/恢复/直接运行（.pkg/.zip）、fork/del、自动排版、用 chatTest 实测、只读查询历史会话与单会话消息记录（history/records）、知识库管理与文档批量导入。关键词：fastgpt、fg.mjs、fg-agent.mjs、fg-tool.mjs、系统工具、本地安装、pkg、seedRandomAdd、Agent V2、chatAgent、fg-builder.mjs、fg-layout.mjs、kb.mjs、session、refresh、detail、publish、create、save、form、templates、chatTest、history、records、历史会话、对话记录、agentAsk、appId、workflowTool、dataset、collection、ingest。
---

# FastGPT Agent 操控工具（零依赖）

本 skill 是 FastGPT 自动化操控的唯一正文（原 `fastgpt-ops` 已于 2026-12-19 并入：启停脚本 `scripts/start-fastgpt.sh`、预处理 `scripts/preprocess.py` 与 `references/` 运维参考）。脚本**零 npm 依赖**（仅 Node 24 内置 `fetch`/`crypto`/`fs`），不需要 ego 浏览器，也不改 FastGPT 源码。

> ⚠️ **调用模型前先问用户（2026-12-19 用户要求）**：用户的模型经费有限。`chatTest`、`kb.mjs search`、`kb.mjs import` 等任何会触发 LLM / embedding / rerank 的操作，**执行前必须向用户说明并获明确同意**（哪怕只调一次）；只读的 `detail` / `list` / `status` / `history` / `records` 和 `mongosh` 读库不受限（`history`/`records` 只查历史数据，不调用模型）。

```
.agents/skills/fastgpt-agent/
├── SKILL.md
├── references/          原 fastgpt-ops 仍在用的深度参考：api-recipes.md / sandbox.md / pitfalls.md
└── scripts/
    ├── fg.mjs              主 CLI：detail/publish/chatTest/history/records/templates/create/save/fork/del/refresh/login
    ├── fg-agent.mjs        Agent V2（chatAgent）CLI：create/save/form（表单式 spec，不是工作流画布）
    ├── fg-tool.mjs         系统工具插件 CLI：list/detail/install/uninstall/restore/run（本地 .pkg/.zip 安装）
    ├── fg-builder.mjs      用节点模板拼 spec（保留入口/出口自动串联）
    ├── fg-layout.mjs       流程图分层自动排版（不重叠）
    ├── kb.mjs              知识库 CLI：list/create/status/import/search/delete
    ├── preprocess.py       制度文档预处理（裸文本 第X章/第X条 → markdown 标题；原 fastgpt-ops 迁入）
    └── start-fastgpt.sh    dev server 启停/体检（--check / --bg / --stop / 前台；原 fastgpt-ops 迁入）
```

> `fg.mjs` 的 `request(method, path, { body })` 现支持 `body` 为 `FormData`（multipart 上传；自动去掉 JSON 的 content-type 让 fetch 生成 boundary），插件包上传依赖它。

## 环境

每次调用显式带 `distro` 与 `workdir`（`.agents/skills/fastgpt-agent/...` 相对工具仓库根 `/home/DLX/coding/FastGPT`；FastGPT 源码位于该仓库下的 `fastgpt/`，文中 `fastgpt/projects/app/...` 等路径均相对工具仓库根）：

```js
wsl({ command: "node .agents/skills/fastgpt-agent/scripts/fg.mjs detail <appId>",
      distro: "FedoraLinux-44", workdir: "/home/DLX/coding/FastGPT" })
```

- 服务：`http://127.0.0.1:3000`（可用 `FG_BASE_URL` 覆盖）
- 会话文件：`/home/DLX/.config/fastgpt/session.json`（权限 600）
  - `{ baseUrl, accessToken, refreshToken, savedAt }`
  - 可用 `FG_SESSION_FILE` 指定其他文件
  - 密码登录默认 `root` / `FastGPT_dlx`，可用 `FG_USER` / `FG_PASS` 覆盖

## 会话与自动续期

每次请求带 `fastgpt-web-request: 1`、`token: <accessToken>`、`x-fastgpt-session-transport: header`。

- 返回 401（或 `code:401`）时自动调用 `POST /api/support/user/account/session/refresh`（header 通道：`x-fastgpt-session-transport: header` + `x-fastgpt-refresh-token: <refreshToken>`），成功后把新 token 回写 `session.json` 并重试原请求一次。
- refresh 也失效时自动回退密码登录：
  `GET /api/support/user/account/session/preLogin?username=...`（拿 `code`）→ `POST /api/support/user/account/session/loginByPassword`，`password` 为单层 SHA-256 hex，`code` 必填，`language: 'zh-CN'`。

## 子命令

```bash
# 读应用详情（节点/边/chatConfig/publishedVersionId），可 --out 文件
... fg.mjs detail <appId> [--out /tmp/detail.json]

# 发布：内部先取 detail，再 POST /api/core/app/version/publish?appId=<id>
# body: { nodes, edges, chatConfig, isPublish, versionName, returnWorkflow:true }
... fg.mjs publish <appId> [versionName] [--no-publish]

# 运行工作流/插件测试：内部先取 detail，再 POST /api/core/chat/chatTest
# 插件入参通过 --vars JSON 传入；--nodes 打印节点输出；--raw 打印原始 SSE
... fg.mjs chatTest <appId> --vars '{"输入数字": 10}' [--message <text>] [--nodes] [--raw]

# 节点模板清单（--id 过滤；--json 返回完整模板；--out 写文件）
... fg.mjs templates [--id code] [--json] [--out /tmp/tpl.json]

# 新建应用/插件/工作流：POST /api/core/app/create（自动发布初始版本）
# spec.json: { name, type, avatar?, intro?, nodes, edges?, chatConfig?, inheritPermission?, parentId? }
# type: plugin | advanced | chatAgent | simple（脚本把 workflow 当 advanced）
... fg.mjs create <spec.json>

# 编辑并发布：取当前 detail，合并 spec 的 nodes/edges/chatConfig，POST version/publish
... fg.mjs save <appId> <spec.json> [versionName] [--no-publish]

# 克隆现有应用（detail 为底，spec 覆盖），新建一个应用
... fg.mjs fork <appId> <spec.json>

# 删除应用
... fg.mjs del <appId>

# 只刷新会话 / 重新登录
... fg.mjs refresh
... fg.mjs login
```

## 读取历史会话与对话记录（history / records，只读）

用于 Agent 读取真实/测试会话做回归与提示词验证；**只读，不触发模型/embedding，不新增对话记录**，无需额外授权。

```bash
# 会话列表：默认 pageSize=20 / offset=0；--pageSize 上限 500
node .agents/skills/fastgpt-agent/scripts/fg.mjs history <appId> [--pageSize 5] [--offset 0] [--json] [--out /tmp/histories.json]

# 单会话记录：chatId 或 --latest 取该应用最近一条会话
node .agents/skills/fastgpt-agent/scripts/fg.mjs records <appId> <chatId> [--json] [--out /tmp/records.json]
node .agents/skills/fastgpt-agent/scripts/fg.mjs records <appId> --latest [--json]
node .agents/skills/fastgpt-agent/scripts/fg.mjs records <appId> <chatId> --raw [--out /tmp/raw.json]  # 原始 API data
```

- `history --json` 返回 `{ appId, total, offset, pageSize, list:[{ chatId, title, customTitle, updateTime, top, hasBeenRead, chatGenerateStatus }] }`；默认打印 `total=...` + 每行更新时间/chatId/标题。
- `records --json` 返回 `{ appId, chatId, total, offset, pageSize, list:[{ dataId, role:'human'|'ai', time, text, emptyText, reasoning?, toolCalls:[], cites:[], interactive?, interactives? }] }`。
  - `text` 是 AI 回答/学生问题正文；`emptyText:true` 表示该消息只有选择题卡片或工具调用等，没有正文。
  - `interactive.type='agentAsk'` 由持久化卡片解析出 `{ reason?, blockerType?, questions:[{ question, options:[{ summary, value }] }] }`；`params.arguments` 解析失败时返回 `{ type:'agentAsk', parseError, rawArguments }`，不影响同记录其他字段/其他消息。
  - `cites` 从正文 `[id](CITE)` 提取去重后的引用分块 id；`toolCalls` 提取 `functionName/toolName/name`（如 `dataset_search`、`systemTool-*`）；`reasoning` 为模型推理文本（默认文本输出不显示）。
- 默认文本输出是 Agent 易读转录：`[time] HUMAN/AI (dataId=...)` + 正文 + `tools:`/`cites:` + `<ask_user blockerType=...>` 问题与选项列表；`--out` 写 JSON（`--raw` 时写原始 data）。
- 参数校验：`--pageSize` 1..500、`--offset` >=0、非整数报错；接口 `code!==200` 或 chatId 查不到任何记录（`total===0`，含错误 chatId）抛错并退出码 1。
- HTTP 细节：`history` 走 `POST /api/core/chat/history/getHistories`，body `{ appId, sourceType:'app', pageSize, offset }`（分页必须在 body，query 会触发 offset NaN / appUnExist）；`records` 走 `POST /api/core/chat/record/getPaginationRecords`，body `{ appId, sourceType:'app', chatId, type:'normal', pageSize, offset }`。

## 用模板拼节点（fg-builder.mjs）

```bash
# 1. 拉模板清单
... fg.mjs templates --out /tmp/tpl-all.json --json >/dev/null
# 2. 用 Builder 生成 spec（保留 pluginInput/pluginOutput，在中间插入模板节点）
node .agents/skills/fastgpt-agent/scripts/fg-builder.mjs \
  /tmp/detail.json /tmp/tpl-all.json --out /tmp/spec.json \
  --type plugin --keep pluginInput,pluginOutput --new /tmp/new-nodes.json --name 新工具
# 3. 创建并测试
... fg.mjs create /tmp/spec.json
... fg.mjs chatTest <newId> --vars '{"输入数字":10}' --nodes
```

`new-nodes.json` 每项：`{ templateId, nodeId?, name?, inputs?, outputs?, position? }`；`inputs`/`outputs` 是该模板项的 key → 覆盖值（例如 `{"data1":{"value":["pluginInput","输入数字"],"valueType":"number"}}`）。Builder 自动把保留的入口/出口与新节点串成边（Store 格式）；也会把 keep 节点里指向旧节点 id 的引用改到新节点（若用 `--keep` 且 spec 节点 `outputs` 有值需注意）。

其他细节：模板的 `outputs` 里动态输出用 `id` 引用（如 code 的 `qLUQfhG0ILRX` = `result`）；插件输出输入 `value` 是 `["<上游nodeId>","<输出key或id>"]`。workflow(advanced) 里 `assigned-answer` 的 `text` 引用 `["<code nodeId>","qLUQfhG0ILRX"]`。开始节点 `workflowStart` 的 `userChatInput` 默认 `valueType:string`，要当数字用时改成 `number` + `renderTypeList:["numberInput"]`、输出 `valueType:number`。

## 流程图自动排版（fg-layout.mjs）

FastGPT 卡片宽 440–666px、高可达 ~1515px，坐标是左上角；旧 builder 固定步长 `x+=480, y+=60` 必重叠。`fg-layout.mjs`（零依赖）按边做最长路径分层（左→右列 = 深度），列内按父节点顺序（barycenter）堆叠，列宽 666、`gapX 200`、`gapY 80`、起点 `(300, -150)`；高度估计按 `flowNodeType` + 输入数（已按 2026-12-18 实测校准，偏保守），并做矩形重叠检测，有重叠 exitCode 1。

```bash
# 已有应用重排并发布（detail → 重算 position → save）
node .agents/skills/fastgpt-agent/scripts/fg.mjs detail <appId> --out /tmp/d.json
node .agents/skills/fastgpt-agent/scripts/fg-layout.mjs /tmp/d.json --out /tmp/layout-spec.json
node .agents/skills/fastgpt-agent/scripts/fg.mjs save <appId> /tmp/layout-spec.json <versionName>
# 作为库：import { autoLayout, estimateNodeHeight } from './fg-layout.mjs'; autoLayout({ nodes, edges }) 直接改 node.position，返回 { columns, order, overlaps }
```

- `fg-builder.mjs` 生成的 spec 默认已走 `autoLayout`（不重叠；`--no-layout` 才回退旧的 480/60 步长）。
- 实测（ego 浏览器量 offsetWidth/Height，按真实矩形判交）：谷歌搜索工具 6b2520e590cbee25eacb6058 已重排并发布 — x=300/1166/2032/2898、y=-150，真实矩形无重叠；英文翻译 6b240c0aad6c73f43e93399b、谷歌搜索(advanced) 6b24c43b220f4a1c037fc55e、种子随机加数测试 6b251c1e90cbee25eacb5436、测试小工具 6b2135a566bfde4c70d2f9d7 已用 detail 算出不重叠坐标（尚未发布）。
- 分支图/环/孤立节点已用 mock 图回归：同列上下堆叠、无重叠。

## Agent V2（fg-agent.mjs）

`AppTypeEnum.chatAgent`（界面里的「对话 Agent V2 / Agent」）在界面和产品形态上是**表单式 Agent**（AI 配置 / 虚拟机 / 技能 / 工具 / 知识库 / 文件上传 / 开场白……），不是工作流画布；服务端只是把它持久化成 `workflowStartNodeId` + `7BdojPlukIQw`（agent）两节点一条边。`fg-agent.mjs` 面向表单 spec 读写，调用方不碰 nodes/edges。普通工作流（advanced）继续用 `fg.mjs create` + `fg-builder.mjs`。

```bash
AG=.agents/skills/fastgpt-agent/scripts/fg-agent.mjs

# 创建（初始版本由服务端自动发布）
node $AG create <spec.json> [--json]          # 输出 {ok, appId, name, type, avatar, intro, publishedVersionId, warnings, mismatches}
# 修改并发布；spec 是局部覆盖，只改给出的字段；读回不一致则 exit 1
node $AG save <appId> <spec.json> [versionName] [--no-publish] [--json]
# 读回表单（spec 形状，可直接回灌 save）
node $AG form <appId> [--json]
```

- 三个命令只走 HTTP（复用 `fg.mjs` 的 `request`/`fetchDetail` 会话与续期），**不调用模型**；`--json` 时输出完整 detail。
- `save` 默认发布（`isPublish:true`，`publishedVersionId` 指向新版本）；`--no-publish` 只存草稿不动发布指针。改 name/avatar/intro 走 `/api/core/app/update`（与版本保存分开）；`save` 的 spec 不接受 `inheritPermission`/`parentId`。
- 返回 `ok:false` + `mismatches` 说明写后读回与预期不一致；`warnings` 是被忽略的字段。

### spec（表单形状）

```json
{
  "name": "智能导员-学业规划师",
  "avatar": "core/app/type/agentFill",
  "intro": "……",
  "aiSettings": {
    "modelId": "6b1ff86003549104229d5da4",
    "systemPrompt": "……",
    "aiChatReasoning": true,
    "aiChatReasoningEffort": "high",
    "useAgentSandbox": false,
    "sandboxEntrypoint": "/app/run"
  },
  "selectedTools": [
    "systemTool-getTime",
    { "id": "systemTool-mathExprVal" },
    { "id": "systemTool-mathExprVal", "inputs": [{ "key": "expr", "mode": "manual" }], "config": { "expr": "1+2" } }
  ],
  "dataset": {
    "datasets": [{ "datasetId": "6b25407a90cbee25eacbad46" }],
    "searchMode": "embedding", "limit": 3000, "similarity": 0.4,
    "usingReRank": false, "rerankWeight": 0.5, "rerankCandidateNum": 100,
    "datasetSearchUsingExtensionQuery": false, "datasetSearchExtensionBg": "", "authTmbId": false
  },
  "selectedAgentSkills": [],
  "chatConfig": { "welcomeText": "你好", "welcomeConfig": { "welcomeText": "你好", "welcomeQuestions": ["q1"] } }
}
```

- 只有 `name` 必填（create）。`avatar` 缺省 `core/app/type/agentFill`；`intro` 缺省 `""`；`chatConfig` 缺省 `{}`（服务端读回时补默认值）；`inheritPermission` 缺省 true，`parentId` 可选。
- `aiSettings.modelId` 省略时服务端 `formatModels(fallback)` 回退到系统默认 llm（当前 `6b1ff86003549104229d5da4`），读回确认。`aiChatReasoning` 缺省 true；`useAgentSandbox` 缺省 false；`aiChatReasoningEffort` 允许 `none|minimal|low|medium|high|xhigh`；`sandboxEntrypoint` 会 trim，空串不写。
- `dataset` 缺省等于 `getDefaultAppForm().dataset`（embedding / limit 3000 / similarity 0.4 / usingReRank false / rerankWeight 0.5 / rerankCandidateNum 100 / 问题优化关 / authTmbId false / datasets []）。`datasets` 存盘只写 `{datasetId}`（或带 name/avatar/vectorModel 的快照），读回由服务端补全名称、头像、向量模型。`searchMode`：`embedding|fullTextRecall|mixedRecall`。
- `chatConfig` 是顶层对话配置（不是 aiSettings）：`welcomeText`、`welcomeConfig{welcomeText,welcomeQuestions}`、`questionGuide`、`ttsConfig`、`whisperConfig`、`chatInputGuide`、`autoExecute`、`fileSelectConfig`、`variables`、`entryPoints` 等。脚本只写 `welcomeText` 时会与 `welcomeConfig.welcomeText` 双写（编辑器同款逻辑，否则运行时读 `welcomeConfig.welcomeText` 会拿到旧值）。`form` 读回会按 `getAppChatConfig` + `ChatAgent/index.tsx` 本地默认补齐 `fileSelectConfig`（可上传普通文件）。
- `selectedAgentSkills`：`[{skillId, source?, name?, description?, avatar?}]`；只有非空时才写 `skills` hidden input（当前库 `agent_skills=0`，仅离线验证了组装）。

### selectedTools 写法（重要）

- **极简写法**：字符串 `"systemTool-x"` 或 `{ id }` → 脚本调只读预览接口 `GET /api/core/app/tool/getPreviewNode?appId=<toolId>&getLatestVersion=true&lang=zh-CN` 补全 `name/avatar/version/source/metadataLocale/toolConfig/inputs/config`，再存成稀疏形状（对应 `serializeAgentTool`）：`{id, name, avatar, version, metadataLocale, toolConfig, inputs:[{key,mode}], config:{...}}`。系统工具固化预览版本；个人/团队插件写 `version:""`（跟随最新发布版，与 UI `getNewToolPreviewNode` 一致）。找不到工具直接报错。
- **默认来源**：不写 `inputs` 时按 UI 新加工具的规则 `initToolInputTypeByDefaultMode(forceDefaultMode)`：`defaultToAgentGenerated:true` 或 `userChatInput` → `agentGenerated`，其余有手填控件的项 → `manual`。已知结果：`systemTool-mathExprVal` 的 `expr` 默认 `agentGenerated`；`systemTool-getTime` 无 inputs；个人插件「英文翻译」的 `text` 默认 `manual`。
- **固定参数（manual）**：要钉死某参数，必须同时写 `inputs:[{key,mode:"manual"}]` 和 `config:{key:value}`；只给 `config` 而 mode 仍是 `agentGenerated` 时脚本会丢弃该值并 warning（服务端 `filterToolConfiguredParams` 同规则）。
- `inputs` 里的 key 必须是预览里 `canInputBeAgentGenerated` 为真的项（排除 hidden/password/selectTool 等及 `system_forbid_stream`/`system_input_config`），否则报错并列出可选 key。缺必填 manual 值会 warning。
- 也支持**完整存盘对象**（`{id,name,inputs:[{key,mode}],config}` 齐全，例如 `form` 输出里读回的工具可直接回灌 `save`），此时不查预览。
- **不要把 detail 读回的水合对象原样回写**：读回对象是完整 NodeIO（含 `pluginId`、`inputs[].selectedType/value`、无 `config`），直接存盘会让 `AgentToolSchema.safeParse` 失败或丢配置。`form` 已自动用 `toolToStored` 把它转回稀疏形状。
- 工具对象里不要放 token/secret；`system_input_config` 不是工具配置项。

### 踩坑 / 事实（源码核对 + 实测）

- `temperature`、`maxHistories`、`maxToken`、`aiChatTopP`、`isResponseAnswerText` 目前 Agent V2 运行时不读取（`AgentLoop` 适配器 `adapter/runtime.ts` 的 llmParams 没有 temperature，`useUserContext` 没传 history）。脚本遇到会 **warning 并忽略**，不写 hidden input 伪造「已生效」；`form` 若在旧数据里发现 `temperature`/`history` 会照实读出来。
- 存盘形状以 `agent-empty.json`（`.dev/agent-create/`）为准：agent inputs 顺序为 `modelId, systemPrompt, fileUrlList, aiChatVision, aiChatAudio, aiChatVideo, aiChatExtractFiles, aiChatReasoning, aiChatReasoningEffort, userChatInput, agent_selectedTools, agent_datasetParams, useAgentSandbox, sandboxEntrypoint`（`skills` 非空才追加）；`aiChatReasoningEffort`/`sandboxEntrypoint` 即使无值也写空壳 input（与 UI `agentForm2AppWorkflow` 一致）。离线 round-trip 与 `agent-empty.json` 的 nodes/edges 逐字节相等。
- `save` 重建 nodes 时不会带出旧数据里的 `temperature`/`history`/`aiChatTopP` 等 UI 不产出的 hidden input；旧数据只读回不伪造。
- 实测（2026-12-19，不调用模型）：
  - `create .dev/agent-create/agent-spec.json` → `智能导员-学业规划师` `6b2647289ce41cd50aeb91df`：`fg-agent form` 读回 modelId/prompt/2 工具（mathExprVal `expr` agentGenerated、getTime 空 inputs）/学工制度（名称、头像、vectorModel 已补全）/reasoning true/sandbox false 全部一致；warnings 提示 temperature、maxHistories 被忽略。ego 打开 `/app/detail?appId=…` 看到的是 Agent V2 表单页：AI 配置、数学公式执行+获取当前时间、学工制度（语义检索 3000 / 0.4 / 重排关）、文件上传开启、对话开场白。
  - `save … agent-spec-save.json v-test-20261219`（只给 systemPrompt）→ 返回 `ok:true`、新 `publishedVersionId`，`fg.mjs detail` 读回 prompt 已变，工具/知识库/模型/chatConfig 未丢。
  - `save … --no-publish` → 新草稿 `versionId`，`publishedVersionId` 不变，草稿 prompt 已更新；`version/list?pageSize=1` 读回 `versionName`/`isPublish` 正确。
  - 只给 `chatConfig.welcomeText` 的局部 save → `welcomeText` 与 `welcomeConfig.welcomeText` 同步更新，之前的 prompt/工具/知识库保留。
  - `form` 输出改 systemPrompt 再 `save`（回灌）→ `ok:true`，manual 工具配置 `{inputs:[{key:expr,mode:manual}],config:{expr:"2+3"}}` 保留。
  - 极简 spec（只 name+systemPrompt，无 modelId）→ 读回 modelId 自动回退为 `6b1ff86003549104229d5da4`，默认头像 `core/app/type/agentFill`、intro 空。
  - 未知 aiSettings 字段（如 `foo`）报错退出 1；非法工具输入 key 报错并列出可选 key。
  - 以上 3 个临时应用已删除；`ego测试Agent`、`测试功能` 未动（注：ego 浏览器打开 `ego测试Agent` 表单页时触发过一次前端自动草稿保存 `app:auto_save` `6b2647526305634cc4d02ac6`，发布指针与空配置未变）。`chatTest` 未跑（需另行同意）。
  - `chatTest` 实测（2026-12-19 17:20，用户同意后）：`fg-agent.mjs create` 建临时应用 `fg-agent chatTest 临时验证` `6b264be79ce41cd50aeb9ce6`（挂学工制度 + mathExprVal + getTime）→
    - **踩坑**：原 `fg.mjs chatTest` 直接把 detail 里的水合工具对象塞进 `/api/core/chat/chatTest`，返回 400 `Data validation error`（`nodes[1].inputs[10].value Invalid input`）——该接口只收稀疏 `{id, inputs:[{key,mode}], config}`（界面调试也是发表单重建的节点）。已修 `fg.mjs`：新增 `nodesForChatTest`/`toolToStored`，chatTest 前把 agent 的 `agent_selectedTools` 转回稀疏形状（其他节点/输入不动）。
    - 修复后 `fg.mjs chatTest <id> --message '国家奖学金多久发一次？'` → HTTP 200，模型先调 `dataset_search`（命中 `59_2019-01-09_武汉科技大学研究生国家奖学金评审实施细则.md`、`37_2020-09-21_武汉科技大学本科生国家奖学金管理暂行办法.md`），再答「按学年评审，每学年一次，一次性发放；本科生每年12月31日前发到银行卡，研究生中央财政到账后一次性发放」，正文带 CITE 引用（`[id](CITE)`，正文角标仍需前端渲染/源码白名单，见 REBUILD-STATUS）。
    - `fg.mjs chatTest <id> --message '请用数学公式工具计算 12*8，再用获取当前时间工具告诉我现在几点；简要回答。' --nodes` → 200；`数学公式执行` toolInput `{expr:"12*8"}` → `{result:96}`；`获取当前时间` → `{time:"2026-12-20 01:21:27 Sunday"}`；最终回答 `12*8 = 96；现在是 2026年12月20日（周日）01:21:27…`。两个系统工具均被 Agent 自主调用成功。
    - 临时应用测后已 `fg.mjs del`（软删）；`usages` 新增 3 条、`chats` 3 条测试会话留在库中（软删应用不级联清 chats/usages，属正常）。库计数：apps 8、app_versions 30（含 ego 自动草稿）、datasets 4。
- 待办：`skills`、个人/团队插件真实挂载、rerank/问题优化模型参数只做了离线/预览级核对，未创建带这些配置的真实应用；`form --json` 与其他命令的 `--json` 语义未单独实现（`form` 始终 pretty JSON）。

## 系统工具插件本地安装（fg-tool.mjs）

界面上的「从本地安装」有两处入口，走的是不同 scope：

- `/admin/resources/tool`（管理员 → 系统资源 → 系统工具 → + 安装工具 → 从本地安装）：`scope=system`（默认），root 会话即可，当前实例可用。
- `/dashboard/systemTool`（系统工具页右上「安装工具」→ 从本地安装）：`scope=team`，**仅当 `feConfigs.enable_team_plugin_upload !== false` 且 `canManageTeamPlugins` 为真才渲染**。社区版该开关恒为 `false`（`/api/admin/system/config/get?domain=feature` 的 `effectiveConfig.enableTeamPluginUpload=false`，overrides 不可写），实测 `POST /api/core/plugin/team/pkg/upload` → `code:500046 teamPluginInstallDisabled`。所以本机请用 `/admin/resources/tool` 或脚本默认 scope=system。

```bash
T=.agents/skills/fastgpt-agent/scripts/fg-tool.mjs
node $T list [--scope system|team]                                  # 工具列表（admin /api/core/plugin/admin/tool/list 或 team/tool/list?source=all）
node $T detail <toolId> [--scope system|team]                       # 详情；system scope 附带 preview(inputs/outputs)
node $T install <file.pkg|file.zip> [more...] [--scope system|team] # 上传解析 → 确认安装 → 读回 list + preview；输出 {ok,installed,confirm,readback,preview}
node $T uninstall <toolId> [--scope system|team]                    # system: 状态置 Offline（禁用）；team: POST team/tool/delete
node $T restore <toolId>                                            # 仅 system: 状态置回 Normal 并校验 preview 可读
node $T run <toolId> [--version v] [--child id] [--source s] [--input '{"k":v}'] [--time 'YYYY-MM-DD HH:mm:ss']
```

- **install（scope=system）三步**：① `POST /api/core/plugin/admin/pkg/upload`，multipart 字段名 `file`，`.pkg` 或 `.zip`（zip 内含 `manifest.json` + `index.js` 等）；响应 `data.plugins[{pluginId,version,etag,type,name,...}]` + `data.failed[]`，`pluginId` 是**无前缀原始 id**（如 `seedRandomAdd`），`etag` 是服务端算的 8 位 hex（直接拿来用，不要自己算）。② `POST /api/core/plugin/admin/pkg/confirm` body `{toolIds:[{pluginId:"systemTool-<id>",version,etag}]}`（handler 会 strip 掉 `systemTool-` 前缀；可以多个）。③ 读回 `admin/tool/list` 看 `id:"systemTool-<id>"` 且 `status:"Normal"`，再调 `/api/core/app/tool/getPreviewNode?appId=systemTool-<id>&getLatestVersion=true&lang=zh-CN` 确认 `inputs/outputs` 已出现。任何一步 `code!==200` 或读回不一致脚本抛错/`ok:false`、exit 1。
- **`--scope team` 语义**：`team/tool/list` 的 `source` 参数接受 `all|system|team`；`source=team` 只返回团队自制工具（`source:"teamId:xxx"`），**可见的系统内置/团队安装插件要用 `source=all`**。team `detail` 的 `source` 传 `system` 或 `teamId:xxx`；不传 `source` 默认按 system。脚本已按此处理。
- **uninstall 是「禁用」不是物理删除**：`PUT /api/core/plugin/admin/tool/update {id:"systemTool-<id>", status:"Offline", children:[...]}`。之后 admin 列表仍有该条目但 `status:"Offline"`，team 列表不再返回它，`getPreviewNode` → 500 `获取工具详情失败`，`run` 直连插件服务 → HTTP 400 `获取插件失败`。`restore` 发 `{id, status:"Normal"}` 恢复（可回滚）。管理员卸载只动本地 `system_plugin_tools` 记录状态；插件服务 DB `plugin_installations` 记录保留（`fg-plugin` 无独立删除路由）。
- **run 不调用 LLM、不消耗模型额度**：直连 `fastgpt-plugin` 容器（`PLUGIN_BASE_URL` 默认 `http://localhost:3004`，`PLUGIN_TOKEN` 从 `fastgpt/projects/app/.env.local` 解析或 `FG_PLUGIN_BASE_URL`/`FG_PLUGIN_TOKEN` 环境变量覆盖；令牌不回显、不写入仓库）。协议 `POST /api/tool/runStream`，headers `Authorization: Bearer <token>`、`Accept: text/event-stream`，body `{pluginId, version, source:"system", input:{...}, systemVar:{invokeToken:"", time, app:{id,name}, chat:{chatId}}}`，`invokeToken` 必填 string；响应是单行 JSON `{"type":"response","data":{...}}`（或 SSE 行）。插件服务跑在独立容器，**不感知 FastGPT 侧 Offline**，所以禁用后 `run` 仍可能成功——是否生效以 FastGPT 列表/preview 为准。
- **JSON Schema 元数据**：manifest `inputSchema.properties.<key>` 用 `title/description/x-i18n/title+description/isToolParam:true`；`isToolParam:true` 让 FastGPT 预览把该参数渲染成 agentGenerated(numberInput/reference)，Agent 才会把参数交给模型生成。`outputSchema` 允许 `type:["number","null"]`（zod `z.number().nullable()`），FastGPT 预览会把联合类型显示为 `valueType:"any"`；另有自动附加的 `system_error_text` 输出。
- **运行时校验**：插件服务调用 handler 前**不会**按 inputSchema 做 zod 校验（实测传字符串 `base:"abc"`、缺 `seed` 都会到达 handler，得到与工作流 code 节点一致的结构化 `errorMessage`）；handler 收到原始 JSON。所以工具逻辑要自己做类型/范围校验。
- **复刻工作流工具「种子随机加数测试」的参考实现**：`.dev/agent-create/plugin-seed-random-add/`（`.dev/` 不入库）——`build.mjs` 用 zod + esbuild 生成 manifest/index.js/logo/README 并 `zip` 成 `.pkg`；`run-cases.mjs` 15 个直连用例；`index.source.mjs`/`manifest.json` 为生成物。算法与 app `6b251c1e90cbee25eacb5436` 的 code 节点逐行一致（splitmix32，`base` 须 >1 整数，`seed` 有限数，失败返回 `{result:null,random:null,errorMessage}`）。构建依赖：本机已有 esbuild `0.25.12`、zod `4.6.7` 及从 `fastgpt-plugin` 容器复制的 `@fastgpt-plugin/sdk-factory@1.2.0-beta.4`（`.dev/agent-create/plugin-sdk/`）。
- **README 详情页 `Failed to fetch` 排查（2026-12-19 20:30）**：`/admin/resources/tool` 打开已安装的 `systemTool-seedRandomAdd` 时，前端 `fetchRemoteMarkdown(readmeUrl)` 报 `TypeError: Failed to fetch`。原因是本机 `fastgpt-public` 桶**没有桶级 CORS 配置**（AWS SDK `GetBucketCors` → `NoSuchCORSConfiguration`；带 `Origin: http://localhost:3000` 的 GET 200 但响应无 `Access-Control-Allow-Origin`，内置 `mathExprVal` 的 `README.zh-CN.md` 同样如此）；RustFS 的 `RUSTFS_CONSOLE_CORS_ALLOWED_ORIGINS=*` 只作用于 :9001 控制台。**与插件包无关**：`GET http://localhost:9000/fastgpt-public/system/plugin/seedRandomAdd/0.1.0/68c38e2b/README.md` 直接返回 200 `text/markdown` 238B。修复需给公开桶加 CORS 规则（允许 `http://localhost:3000` 的 GET/HEAD；用户 20:33 选择暂不改，仅保留结论），或改前端走同源代理（未做）。另：插件服务只认 `README.md`/`README.en.md`/`README.zh-CN.md`/`README.zh-Hant.md`；本测试包只放了 `README.md`，故 `readmeUrls` 为 undefined、`readmeUrl` 回退到 `README.md`（能用，但无按语言切换；要 i18n 需同时提供 `README.zh-CN.md` + `README.en.md`）。诊断脚本 `.dev/agent-create/plugin-seed-random-add/check-cors.mjs`（只读 BucketCors/BucketPolicy/PublicAccessBlock）。
- **实测（2026-12-19，用户授权后；无 LLM 调用）**：
  - 构建 `.dev/agent-create/plugin-seed-random-add/dist/seedRandomAdd@0.1.0@local.pkg`（120KB，zip 内 manifest.json/index.js/logo.svg/README.md）。
  - `fg-tool.mjs install ...` → `ok:true`，`pluginId:"seedRandomAdd"`、`version:"0.1.0"`、`etag:"68c38e2b"`；读回 `systemTool-seedRandomAdd status:"Normal"`；预览 `inputs: base(整数,number,agentGenerated), seed(随机数种子,number,agentGenerated)`，`outputs: result, random, errorMessage, system_error_text`。
  - `run systemTool-seedRandomAdd --input '{"base":5,"seed":42}'` → `{result:5.128483301028609,random:0.12848330102860928,errorMessage:""}`（与原始工作流代码离线算出的期望值一致）；15 个用例（含 `seed:42` 确定性、`seed:43` 不同、`seed:1.9` 截断、`base:1/-3/2.5/"abc"/true` → `整数必须是大于 1 的整数`、`seed:"abc"`/缺省 → `随机数种子必须是有限数字`）全部通过。
  - `uninstall systemTool-seedRandomAdd` → `status:"Offline"`，admin 5 条（含 Offline）、team 4 条、preview 500、run 400；`restore` → `Normal`，preview 200，15 用例复跑通过。
  - 库状态：FastGPT `system_plugin_tools` 1 条（本轮）；插件服务库 `fastgpt-plugin` `system_plugins`/`plugin_installations` 各 5 条（原 4 + `seedRandomAdd@0.1.0/68c38e2b/active`）。**测试插件 `systemTool-seedRandomAdd` 当前为 Normal 留在实例中**（处置待用户确认：保留使用或 `fg-tool.mjs uninstall systemTool-seedRandomAdd` 禁用）。
  - 以上全部为 HTTP API + 插件服务直连，**未调用任何 LLM/embedding**；`fg.mjs chatTest` 未在本轮跑。

## 知识库（kb.mjs）

建应用的配套：建库 → 批量导入 → 查状态 → 检索实测。与 `fg.mjs` 同目录、共用会话/续期（`import { request, baseOf, loadSession, refresh, login } from './fg.mjs'`）。
文档预处理（`preprocess.py`，原 fastgpt-ops 迁入）：`python3 .agents/skills/fastgpt-agent/scripts/preprocess.py <源md目录> <输出docs目录> <index.json>`（规则见下节与 `references/pitfalls.md` #15）；随后用 `kb.mjs import` 导入，不再使用旧 `ingest.mjs`（已随 fastgpt-ops 删除）。

```bash
KB=.agents/skills/fastgpt-agent/scripts/kb.mjs

node $KB list [--key text] [--json]
ID=$(node $KB create "学工制度-知识库" --intro "为学生工作助手提供依据")   # stdout 只输出 datasetId
node $KB import $ID <index.json> --docs <docs目录> [--expect-chunks 1659]  # 默认目标非空直接报错
node $KB import $ID <index.json> --docs <docs目录> --force --expect-chunks 1659
node $KB import $ID <index.json> --docs <docs目录> --training-type qa [--qa-prompt 'text'] [--chunk-size 8000]
node $KB status $ID
node $KB search $ID "国家奖学金多久发一次" --mode mixedRecall --n 5
node $KB delete $ID --yes                                                  # 不可逆
```

导入流水线（`kb.mjs import`）：校验 index（数组、`file` 存在、无重复）→ `collection/listV2` 翻页（`pageSize` 上限 100）→ 非空默认报错，`--force` 每 15 个一批 `collection/delete` 并轮询清空 → 每条并发 4：`POST file/presignDatasetFilePostUrl {filename,datasetId,size}` → `PUT url` 上传字节 → `POST collection/create/fileId {datasetId,fileId:key,metadata, ...CHUNK_SETTINGS}`（失败重试一次）→ 轮询到 `集合数==index.length && 分块合计>0 && 训练中==0 && 异常==0`，等 8s 复查稳定；`--expect-chunks N` 断言分块总数；`--no-wait` 只提交，`--timeout min` 默认 15。

Chunk 配置（`kb.mjs` 顶部 `CHUNK_SETTINGS`，制度文档调教）：`chunkTriggerType:'forceChunk'`、`chunkTriggerMinSize:1000`（否则 <1000 字整篇一块）、`chunkSettingMode:'custom'`（`auto` 清空 splitter 等）、`chunkSplitMode:'paragraph'`、`paragraphChunkDeep:3`、`chunkSize:420`、`indexSize:512`、`indexPrefixTitle:true`、`customPdfParse:true`。

QA 模式（`--training-type qa`，与 UI 切「QA 拆分」一致）：`trainingType:'qa'`、`chunkSize` 默认 8000（= UI 切 qa 时 `getLLMDefaultChunkSize` 上限；服务端 custom 模式直接采用该值，是喂给 LLM 的原文段大小而非最终问答大小）；`--qa-prompt` 不传时服务端回退 `Prompt_AgentQA.description`；`--chunk-size` 可覆盖。服务端 `formatCollectionParamsByDataset` 会自动剥离 `chunkTriggerType/chunkTriggerMinSize/dataEnhanceCollectionName/imageIndex/autoIndexes`，集合以 `TrainingModeEnum.qa` 入队由 `generateDatasetQa` LLM 裂变生成 QA 对写入 `dataset_datas`（已实测 1 篇 500 字文档 → 15 条 QA）。注意 QA 训练比 chunk 慢（需 LLM 调用），等待时间视文档量调大 `--timeout`。

知识库坑：

- `localFile` multipart 中文名乱码（latin1）→ 一律 presign → PUT → `create/fileId`。
- 预设 `url` 可能是相对路径，`PUT` 前拼 `baseOf(session)`。
- 训练异步：刚提交 `dataAmount=0, trainingAmount>0`；`hasError` 要训练结束才可信。75 篇约 1 分钟。
- `presignDatasetFilePostUrl` 超分片阈值返回 `uploadMode: multipart`，`kb.mjs` 只支持 single PUT，会明确报错。
- `index.json` 的 metadata 会随块入库，但默认引用模板不显示（需改 `datasetCite.ts` 白名单，未做）。

## 运维：启停 / 沙箱 / 模型（原 fastgpt-ops 迁入）

原 `fastgpt-ops` 已于 2026-12-19 并入本 skill 并删除：保留了 `scripts/start-fastgpt.sh`、`scripts/preprocess.py` 和 `references/{api-recipes,sandbox,pitfalls}.md`；旧 `ingest.mjs`（被 `kb.mjs import` 取代）、`environment.md`（被 Windows `ENVIRONMENT.md` 取代）、`agent-node.md`（Agent V2 改用 `fg-agent.mjs`）和旧实例快照不再保留。references 的基础快照是 2026-11-19，源码行号可能漂移。

### 启停

- 本机是源码开发模式（`pnpm dev` = `pnpm run build:workers && next dev`），依赖容器在 `deploy/dev/docker-compose.yml`，FastGPT 本体不在容器里。
- 用 `scripts/start-fastgpt.sh`，别手敲 `pnpm dev`：
  - `--check` 只体检：7 个必需容器 Up、`ai_models` 启用 ≥2 且默认 llm 槽位已配、`AGENT_SANDBOX_PROVIDER`、沙箱镜像、端口占用。
  - `--bg` 后台启动（`setsid nohup pnpm dev > local/logs/dev.log`，pid 写 `local/dev.pid`，轮询到 200 后调用 `verify_sandbox()`）；`--stop` 同时清理 pidfile 进程与端口监听进程；无参数前台。
  - 约 50–60 秒可用。换 env 必须重启；不要 `pnpm dev | head`（SIGPIPE 会杀服务）。
- `verify_sandbox()` 2026-12-19 迁移时已改为现行 `/api/support/user/account/session/{preLogin,loginByPassword}` + header token；密码默认与 `fg.mjs` 一致（`FASTGPT_ROOT_PASSWORD` 可覆盖，置空跳过）；输出 `show_agent_sandbox = True` 即 Agent V2 虚拟机可用。

### 沙箱

- `AGENT_SANDBOX_PROVIDER` 为空 → `show_agent_sandbox=false` → `skills`/`useAgentSandbox`/`sandbox_*` 被静默丢弃（不报错、发布仍成功）；改了 `fastgpt/projects/app/.env.local` 必须重启。
- 当前（见 Windows `ENVIRONMENT.md` §3）：`AGENT_SANDBOX_PROVIDER=opensandbox`、镜像 `ghcr.io/labring/fastgpt-agent-sandbox:v0.3.1`；完整变量/opensandbox 配置/healthcheck 误报见 `references/sandbox.md`。
- `read_files`、`dataset_search` 不依赖沙箱。

### 模型直写（少用，优先走界面或现有配置）

- 系统模型 `requestUrl` 会被当成 OpenAI SDK 的 per-request path：必须写完整端点（`.../v1/chat/completions`、`.../v1/embeddings`），只写 base 会 404。
- 直写 mongo `ai_models` 必须 `isActive:true`、`scope:'system'`，`config` 按 `configKeysMap` 原文搬（llm 的 `maxContext/maxResponse/quoteMaxToken` 必填 number，凭 schema 猜会让启动崩）；`ai_default_models` 要有 `{scope:'system', defaultModelIds:{llm, embedding}}`；embedding 必须 1536 维（PG `VECTOR(1536)`）。完整样例见 `references/api-recipes.md` §9、`references/pitfalls.md` #11–14。

### 参考

- `references/api-recipes.md`：HTTP 配方（登录已更新为 session 接口；建库/导入/搜索/建应用/publish/对话/模型直写）。
- `references/pitfalls.md`：踩坑清单（旧的 cookie 示例可能过时，登录以 `fg.mjs` 为准）。
- `references/sandbox.md`：沙箱配置细节。

## 硬约束（踩过的坑）

- 发布、chatTest 路由使用 `authToken`（登录态），**不认 API key**。
- `appId` 放 query，不放 body。
- 发布时 `edges` 用 detail 返回的 Store 格式，不要手造：`{ source, sourceHandle: "<id>-source-right", target, targetHandle: "<id>-target-left" }`。
- chatTest 的 `nodes` 直接取 detail 返回的 `nodes`（⚠️ 2026-12-19 修正：Agent 节点里的 `agent_selectedTools` 在 detail 里是水合后的完整 NodeIO，而 chatTest 接口只收稀疏形状；`fg.mjs chatTest` 现在会自动经 `nodesForChatTest` 转回稀疏 `{id,inputs:[{key,mode}],config}` 再发，其他节点原样）；body 必须带 `chatId`（不传时脚本自动生成 `fg-<ts>`），也带 `appId/appName/messages`。
- 插件（`type: "plugin"`）的入参通过 `variables` 字段按 key 传入，例如 `{"输入数字": 10}`；脚本把 `--vars` 原样放进 `variables`。
- 响应是 SSE：脚本解析 `event: answer` 的 `choices[0].delta.content` 拼接正文；`--nodes` 时打印 `flowNodeResponse` 里每个节点的 `pluginOutput`/`customOutputs`。

## 已实测（2026-12-18）

- `chatTest 6b22aa04632fbc7c364032bd --vars '{"输入数字":10}' --nodes` → 代码节点输出 `result: 10.387858746520445`，插件输出 `sum` 同值（测试工具：传入数字 + `Math.random()` 随机数）。
- `chatTest` 曾因请求体缺 `chatId` 被服务端 400 拒绝（Zod：`chatId` 必须是 string）；脚本现已自动补 `chatId`。
- `publish` 实测返回 `code:200`、`nodes:3`、`edges:2`；随后 `detail` 的 `publishedVersionId` 已更新。
- 故意把 `accessToken` 改成无效值后 `detail` 仍成功：脚本自动 refresh 并回写 `session.json`。
- `fork 6b22aa04... /tmp/fork-spec.json` → 新建 `随机加和测试副本` `6b24c1da220f4a1c037fb7e6`，chatTest `输入数字=10` → `sum=10.471656730898452`，随后 `del` 删除成功。
- `fg-builder.mjs` 从模板拼出 plugin spec → `create` 得到 `randomSum` 应用 `6b24c224220f4a1c037fb96e`，chatTest `输入数字=10` → `result=10.087119308821077`、`random=0.08711930882107755`、`pluginOutput.sum` 同 result（输入 `输入数字` 引用插件开始输出 `输入数字`，插件输出 `sum` 引用 code 输出 `qLUQfhG0ILRX`）。随后 `del`。
- `create` 建 advanced 工作流 `随机加和工作流测试`（workflowStart `userChatInput:number` → code 随机加和 → answerNode）→ `save` 修正两轮 → `chatTest --message 5` 输出 `customInputs {data1:5,data2:5}`、`result=5.615522073278267`、`textOutput=5.615522073278267`，随后 `del`。踩坑：初始设 `chatConfig:{autoExecute:...}` 没被全支持，start input 必须改 `valueType:number`+`renderTypeList:["numberInput"]`、outputs 的 `valueType` 也要改 number，否则 `customInputs.data1` 丢失变 null；answer 的 `text` input `value` 必须引用 code 的输出 id `qLUQfhG0ILRX`（`["codeRandomSum","qLUQfhG0ILRX"]`），且 `selectedType:"reference"`。

## 相关应用（实例快照）

- `测试工具`（`plugin`）：appId `6b22aa04632fbc7c364032bd`；插件开始 `输入数字:number` → 代码运行（`Number(data1) + Math.random()`）→ 插件输出 `sum`。
- `英文翻译`（`plugin`）：appId `6b240c0aad6c73f43e93399b`，节点 pluginInput → translateChat → pluginOutput，publishedVersionId 由 detail 查询。
