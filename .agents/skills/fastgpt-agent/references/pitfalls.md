# 踩坑清单

> 2026-12-19 自原 `fastgpt-ops/references/` 迁入 `fastgpt-agent/references/`；快照为 2026-11-19，源码行号/旧示例（如 cookie）可能过时，登录一律以 `fg.mjs`/`api-recipes.md` 的 `session/*` 为准。

按「会不会白忙一场」排序。前四条最容易让人以为配置成功了其实没有。

## 1. 沙箱静默丢弃 ⚠️ 最贵

`AGENT_SANDBOX_PROVIDER` 为空时，`skills` / `sandboxEntrypoint` 被丢掉，**不报错、不警告，创建和发布都成功**。

症状：挂了技能，对话时模型完全不知道技能存在。

```bash
# 必须登录态（匿名只返回白名单字段）；header 会话
curl -s -H 'fastgpt-web-request: 1' -H 'x-fastgpt-session-transport: header' -H "token: <accessToken>" \
  http://127.0.0.1:3000/api/common/system/getInitData \
  | python3 -c "import sys,json;print(json.load(sys.stdin)['data']['feConfigs'].get('show_agent_sandbox'))"
```

## 2. `requestUrl` 只写 base → 404

系统模型的 `requestUrl` 被当成 **OpenAI SDK 的 per-request `path`（绝对覆盖）**，SDK 不会帮你拼 `/chat/completions`。

症状：对话返回 `{"error":"404 status code (no body)","choices":[{"message":{"content":"404 status code (no body)"}}]}`。

写法必须是 `https://host/v1/chat/completions` 和 `https://host/v1/embeddings`，不能是 `https://host/v1`。

## 3. `datasets` 为空 → 检索工具不存在

`createWorkflowAgentToolProvider.ts:34-36` 用 `datasetParams?.datasets?.length` 决定是否创建 executor。空数组时**知识库检索工具根本不会被注册**，模型连这个工具都看不到。

症状：问制度问题，模型说「我没有查资料的能力」或直接编造，而不是「检索了但没命中」。

## 4. 密码哈希方向

DB 存 **双层** sha256，请求传 **单层**。反了就一直 `account_psw_error`。详见 [api-recipes.md](api-recipes.md#密码哈希的两个方向最容易搞错的地方)。现成脚本：`cd fastgpt/projects/app && MONGODB_URI=... pnpm reset:root-psw '新密码'`。

## 5. 匿名请求只看得到白名单字段

`fastgpt/projects/app/src/pages/api/common/system/getInitData.ts:40-72` 的 `filterFeConfigs(false)` 只返回 `systemTitle` / `favicon` / `scripts` / `isPlus` / `docUrl` / 登录策略（含 sso、oauth）/ 上传上限 / `enable_team_model`。

**不带 cookie 探测任何 feConfigs 字段都可能得到 undefined**，包括 `show_agent_sandbox`、`show_outlink_brand`。

## 6. 缺 CSRF header

所有 API 都要 `fastgpt-web-request: 1`，否则 `{"code":403,"statusText":"csrf_invalid","message":"Missing fastgpt-web-request header"}`。

登录接口（现为 `/api/support/user/account/session/preLogin`、`session/loginByPassword`）也带 `fastgpt-web-request: 1` 和 `x-fastgpt-session-transport: header`（`fg.mjs` 已封装）；其余 web API 同样必须带 CSRF 头。

## 7. dev server 被管道杀死

`pnpm dev 2>&1 | head -60` —— `head` 读够就关闭管道，dev server 收到 SIGPIPE 退出。同理 `sleep` + 长管道也容易挂死。

同时只能有一个 next dev。第二个会报 `Another next dev server is already running` + PID，`kill` 后重启。**换环境变量必须重启**（env 只在进程启动时读一次）。

## 8. `PUT /api/core/app/update` 改不了节点

body schema 里 `chatConfig` / `nodes` / `edges` 都是 `z.never().optional()`（`packages/global/openapi/core/app/common/api.ts:625-628`）。改配置只能走 `POST /api/core/app/version/publish`。

## 9. 建知识库用错模型字段

- 旧字段 `vectorModel` / `agentModel` 现在**仍兼容**（`dataset/create.ts:82-93`），但不要再用；用 `vectorModelId` / `agentModelId`。
- 两个都不传也能建成：会回落到系统默认 embedding / llm 槽位。**回落成功但默认槽位配错**时，症状出在检索阶段而不是创建阶段，排查成本更高。
- 旧文档说"传 `vectorModel` 直接报 513000 modelUnExist"已不准确：只有当 id/名字解析不出来时才报。

## 10. `insertLen: 0` 不是失败

`collection/create/text` 返回 `{"results":{"insertLen":0}}` 是正常的——分块进异步训练队列，约 12 秒后 `dataset_datas` 才有数据。立刻查库会以为没导进去。

## 11. embedding 维度必须 1536

`packages/service/common/vectorDB/pg/index.ts:25` 硬编码 `VECTOR(1536)` / `HALFVEC(1536)`。1024 维模型（如 `BAAI/bge-m3`）塞不进去。

`text-embedding-v3` 只允许 `[64,128,256,512,768,1024]`，**必须用 `text-embedding-v4` + `dimensions: 1536`**。

## 12. 模型名必须与上游一致

上游当前使用 `deepseek-flash`，模型名写错会报 `404 Model not exist.`。

## 13. `ai_models` 直写要 `isActive: true`

`createModel()` 是 `isActive = data.isActive ?? false`（默认停用）。直写 mongo 不给 `isActive: true` 的话，模型在列表里但不可用，对话返回空。

同时 `ai_default_models` 必须有单条 `{scope:'system', defaultModelIds:{llm, embedding}}`，否则应用不知道该用哪个模型。

## 14. `configKeysMap` 与 zod schema 不是一回事

直写模型时按 zod schema 猜字段 → 启动崩在 `formatDbModelToDocumentData`：

```
{"expected":"number","code":"invalid_type","path":["config","quoteMaxToken"],
 "message":"Invalid input: expected number, received undefined"}
```

必须读 `packages/service/core/ai/model/transform.ts:10-46` 的 `configKeysMap` 原文搬字段。llm 的 `maxContext/maxResponse/quoteMaxToken` 三个都是必填 number。

## 15. 制度文档分块三个必踩的坑

- `chunkTriggerType` 不是 `forceChunk` 且文本 < `chunkTriggerMinSize`（默认 1000）→ **整篇单块**
- `chunkSettingMode: 'auto'` 会强制清空 `chunkSplitter`（`packages/global/core/dataset/training/utils.ts:164-172`）
- `chunkSplitMode: 'char'` 会把 `paragraphChunkDeep` 置 0（同文件 :173-181），**标题层级丢失**

> 注意路径：这套逻辑在 **`packages/global`**，不在 `packages/service`（已迁移，老路径搜不到）。

而且章标题必须是 `## 第X章` 形式（`packages/service/common/string/textSplitter.ts:526-541` 的正则 `^#{i}\s[^\n]+\n` 只认 markdown 标题），裸文本「第一章 总则」不会被识别为标题。

**预处理脚本自身的两个正则坑（踩过，代价是 65 篇入库后只剩 22 字符空壳，且全程无报错）**：

- 正文起始标题不能精确匹配 `## 正文`——75 篇里有 15 种变体（`## 正文（由 PDF 附件提取，共 16 页）`、`## 正文（登录后从页面获取）`…），必须用 `^##\s*正文`。
- 条款不能只认加粗——PDF 提取多是裸文本 `第一条 为规范…`，只有少量源文件是 `**第一条**`，正则要写成 `^(?:\*\*)?(第X条)(?:\*\*)?`。

症状特征：库能建、导入返回 200、`ok=75 fail=0`，**只有检索回来发现 chunk 只有标题**。

## 16. 引用拿不到 metadata

引用模板的变量白名单（`packages/service/core/workflow/dispatch/ai/chat/datasetCite.ts:41-50`）只有 `id / q / a / updateTime / source / sourceId / index / synonymMappings`，**没有 `metadata`**。写 `{{metadata.url}}` 会原样输出字面量，不报错。

要显示章节/条款/生效日期/原文链接，得改这个文件，或把 `quoteQA` 整个注入 system prompt。

## 17. `.env.local` 读取可能被安全网拦

部分 agent 运行环境会拦整份读取（`Rule: secret.pattern.env-variant`）。被拦时**不要重试同一个动作**，改用按 key grep：

```bash
grep -n '^AGENT_SANDBOX_' fastgpt/projects/app/.env.local
```

或直接 `node .agents/skills/fastgpt-agent/scripts/start-fastgpt.sh --check` 看体检结果。

## 18. `chatConfig` 加字段会撞 `.strict()`

`packages/global/openapi/core/app/common/api.ts:309` 的 create schema 对 `chatConfig` 是 `.strict()`。想加自定义字段（比如每人格头像）会被拒，只能塞进 `variables`。

## 19. `appId` 放 body → 400

`version/publish` 和 `app/detail` 的 `appId` 在 **query string**（`PublishAppQuerySchema`）。放 body 报 `{"code":400,"message":"Data validation error","zodError":[{"path":["appId"],"expected":"string",...}]}`。

## 20. publish 成功但字段被静默过滤

`POST /api/core/app/version/publish` 返回 `{"code":200}` 只说明**版本写进去了**，不说明你传的每个字段都通过了 zod。

最容易中招的是 `datasets`：写成字符串 ID 数组会被过滤成 `[]`，模型随即说「知识库没有资料」。

**规矩：publish 后立刻 `GET /api/core/app/detail?appId=` 读回目标字段。**

## 21. 知识库缺 `avatar` → 应用编辑页白屏

创建知识库时 `avatar` 在 API schema 里是 `.optional()`（`packages/global/openapi/core/dataset/api.ts:63`），所以 `POST /dataset/create` 不传它也能成功，Mongo 文档里就没有这个键（`packages/service/core/dataset/schema.ts:94` 是裸 `avatar: String`，无默认值）。

但应用编辑页的前端 schema 里它是**必填**：

```ts
// packages/global/core/workflow/type/io.ts:9-30
SelectedDatasetSchema = z.object({
  datasetId: z.string(), avatar: z.string(), name: z.string(),
  vectorModel: z.object({ modelId: z.string().optional(), model: z.string() }),
})
```

详情接口补全时，库存在就返回 `avatar: dataset.avatar`（可能是 undefined），库不存在/无权限才走 `formatFallback` 给默认头像（`packages/service/core/app/utils.ts:334-357`）——**所以"缺 avatar 的老库"这条路径没有被兜住**，编辑页抛：

```
path: ["datasets", 0, "avatar"]
"Invalid input: expected string, received undefined"
```

**后端此时什么都不会报**，只有打开编辑页才炸。

修法一（推荐）：建库时直接传 `avatar`：

```json
{"name":"...","type":"dataset","avatar":"core/dataset/commonDatasetColor"}
```

修法二（补库，不用重建知识库）：

```js
db.datasets.updateOne({_id:ObjectId("<datasetId>")},
  {$set:{avatar:"core/dataset/commonDatasetColor"}})
```

取值见 `packages/global/core/dataset/constants.ts` 的 `DatasetTypeMap[DatasetTypeEnum.dataset].avatar`（界面建库时就是这么填的）。

体检：`db.datasets.find({avatar:{$exists:false}})` 应为空。

## 22. `edges` 写成语义端口 → 400

`{"source":{"kind":"next","nodeId":"start"},"target":{"kind":"target","nodeId":"agent"}}` 是**工作流领域文档**格式（`WorkflowExecutionEdgeSchema`），create / publish 的 body 要的是 Store 格式：

```json
{"source":"start","sourceHandle":"start-source-right","target":"agent","targetHandle":"agent-target-left"}
```

四个字符串字段全必填。报错形态是 `invalid_union` / `No matching discriminator / discriminator:"kind"`，容易误判成节点结构问题。

## 23. 把 agent 节点 outputs 写成三个

模板 outputs 现在只有 `answerText` + `error`（`packages/global/core/workflow/template/system/agent/index.ts:279-294`）。老文档里的 `history` / `reasoningText` 输出已删除，照抄会校验失败。
