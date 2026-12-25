# HTTP API 实测配方

> 2026-12-19 自原 `fastgpt-ops/references/api-recipes.md` 迁入 `fastgpt-agent/references/`。基础快照为 2026-11-19，源码行号可能漂移；登录段已更新为现行 `session/*` 接口。<br>日常操作优先用 `fg.mjs` / `fg-agent.mjs` / `fg-tool.mjs` / `kb.mjs`，本文是底层 HTTP 依据与模型直写参考。

所有请求都要带 header **`fastgpt-web-request: 1`**，否则返回 `{"code":403,"statusText":"csrf_invalid","message":"Missing fastgpt-web-request header"}`。

## 1. 登录与会话（推荐直接用 `fg.mjs`，自动持久化 + refresh）

> 2026-12-19 迁移时更新：旧的 `/account/preLogin`、`/account/loginByPassword` 已 410，以下是当前 `/session/*` 接口；header 会话：请求带 `fastgpt-web-request: 1`、`x-fastgpt-session-transport: header`、`token: <accessToken>`。`fg.mjs` 已封装全部流程（会话文件 `/home/DLX/.config/fastgpt/session.json`，refresh token 走 `POST /api/support/user/account/session/refresh`，header `x-fastgpt-refresh-token`）。

```bash
# 1) 拿预登录码（query 参数；30 秒有效，重新获取会覆盖旧码）
curl -s -H 'fastgpt-web-request: 1' -H 'x-fastgpt-session-transport: header' \
  "http://127.0.0.1:3000/api/support/user/account/session/preLogin?username=root"
# → {"code":200,"data":{"code":"zsxyCC"}}

# 2) 原始密码做一次 SHA-256
node -e 'const c=require("crypto");console.log(c.createHash("sha256").update("<raw>").digest("hex"))'

# 3) 登录，响应 JSON 里拿 token / refreshToken
curl -s -X POST http://127.0.0.1:3000/api/support/user/account/session/loginByPassword \
  -H 'Content-Type: application/json' -H 'fastgpt-web-request: 1' -H 'x-fastgpt-session-transport: header' \
  -d '{"username":"root","password":"<sha256>","code":"<预登录码>","language":"zh-CN"}'
# → {"code":200,"data":{"token":"<accessToken>","refreshToken":"<refreshToken>"}}
```

30 秒来自 `VerificationTtlSeconds.short = 30`（`packages/global/support/user/account/verification/type.ts:24-28`），预登录码走 `verification.upsert({ttlPreset:'short'})`（`packages/service/support/user/account/verification/password/service.ts:63-79`），不是保存在 Redis 的 KV。

### 密码哈希的两个方向（最容易搞错的地方）

`packages/service/support/user/schema.ts:13-14`：

```ts
const hashPasswordValue = (value: unknown) =>
  typeof value === 'string' && value.length > 0 ? hashStr(value) : value;
// password: { type: String, set: hashPasswordValue, get: hashPasswordValue, select: false }
```

- **写库**：setter 再哈希一次 → DB 里是 **sha256(sha256(raw))**
- **查询**：filter 也走 setter → 登录传 **sha256(raw)**，被再哈希后与 DB 比对

所以正确组合是：

| 位置 | 值 |
|---|---|
| DB `users.password` | `sha256(sha256("<raw>"))` |
| 登录请求 `password` 字段 | `sha256("<raw>")` |

**反例**：直接写 `hashStr(raw)` 到 DB（单层）→ 登录永远失败。现成脚本已处理好双层：`fastgpt/projects/app/package.json` 的 `reset:root-psw`（实现在 `fastgpt/projects/app/scripts/reset-root-password.ts`，需要 `MONGODB_URI` 环境变量）。

不是密码错误却报 `account_psw_error` 时，先查这一层。

## 2. 系统配置（验证开关）

```bash
# 必须登录态（匿名只返回白名单字段）；header 会话：token 来自登录/refresh
curl -s -H 'fastgpt-web-request: 1' -H 'x-fastgpt-session-transport: header' -H "token: <accessToken>" \
  http://127.0.0.1:3000/api/common/system/getInitData \
  | python3 -c "import sys,json;print(json.load(sys.stdin)['data']['feConfigs'].get('show_agent_sandbox'))"
```

（或更省事：`node fg-tool.mjs list` / `fg.mjs refresh` 用现成会话。）

**匿名只返回白名单字段**（`getInitData.ts:40-72`），`show_agent_sandbox` 等只有鉴权后才出现。匿名探测看到 `None` 不代表开关没开。

## 3. 建知识库

```bash
POST /api/core/dataset/create
{"name":"...","intro":"...","type":"dataset","avatar":"core/dataset/commonDatasetColor",
 "vectorModelId":"<embedding modelId>","agentModelId":"<llm modelId>"}
# → {"code":200,"data":"<datasetId>"}
```

- `vectorModelId` / `agentModelId` 都是 **optional**：不传会回落到系统默认 embedding / llm 槽位（`dataset/create.ts:82-93`）。
- `vectorModel` / `agentModel` 是旧字段，**仍然兼容**（解析失败才算错），优先用 `xxxId`。
- `avatar` 不传不会报错，但**库里就没有这个键** → 应用编辑页白屏，见 pitfalls #21。**建库时直接传**，别留坑。
- 新增 `vlmModelId`（图片理解模型），不传回落默认 `datasetImageLLM` 槽位。

## 4. 导入文本

```bash
POST /api/core/dataset/collection/create/text
{"datasetId":"...","name":"制度文件名","text":"<markdown>",
 "trainingType":"chunk","chunkSettingMode":"custom","chunkSplitMode":"paragraph",
 "paragraphChunkDeep":3,"paragraphChunkMinSize":100,"chunkSize":420,
 "chunkTriggerType":"forceChunk","indexPrefixTitle":true,"chunkSplitter":"",
 "metadata":{"effective_date":"2024-12-31","url":"https://...","publisher":"..."}}
# → {"code":200,"data":{"collectionId":"...","results":{"insertLen":0}}}
```

字段来源：`CreateTextCollectionBodySchema` = `ChunkSettingsSchema + {datasetId, name, text, metadata?...}`（`packages/global/openapi/core/dataset/collection/createApi.ts:38-50`、`packages/global/core/dataset/type.ts:84-116`）。

`insertLen: 0` 是正常的——分块走异步训练队列，约 12 秒后落库。collection 名会被改成 `${name}.txt`。

## 5. 测试检索

```bash
POST /api/core/dataset/searchTest
{"datasetId":"...","text":"新生入学要办什么手续"}
# → {"list":[{q,id,collectionId,sourceName,score:[{type,value}],retrievalRank,...}], duration, searchMode}
```

返回项里**有 `sourceName`（文件名），没有 `section`/`clause`/`effective_date`**；`metadata` 只在写入时带了才会出现。

## 6. 建应用

```bash
POST /api/core/app/create
{"name":"...","type":"chatAgent","avatar":"/icon/logo.svg","intro":"...",
 "nodes":[...],"edges":[...],"chatConfig":{...}}
# → {"code":200,"data":"<appId>"}
```

- 接受 `authToken` **或** `authApiKey`（OpenAPI key）
- **create 内部无条件建 `isPublish:true` 版本并回写 `publishedVersionId`**（`app/create.ts:337,347`），不需要再 publish
- `type` 合法值：`simple` / `chatAgent` / `advanced`（= workflow，**没有字面量 `workflow`**），见 `packages/global/core/app/constants.ts:12-26`
- 节点必填：`nodeId`、`flowNodeType`、`name`、`colorSchema`、`inputs`、`outputs`（`position` 可选，`packages/global/openapi/core/workflow/node.ts:102-200`）

### ⚠️ `edges` 必须是 Store 格式（最高频的 400）

```json
[
  {"source":"start","sourceHandle":"start-source-right",
   "target":"agent","targetHandle":"agent-target-left"}
]
```

四个字段**全部必填**（`StoreEdgeItemTypeSchema`，`packages/global/core/workflow/type/edge.ts:3-16`）；publish 同样如此（`AppVersionEdgesSchema = z.array(StoreEdgeItemTypeSchema)`，`openapi/core/app/version/api.ts:33`）。

`{"source":{"kind":"next","nodeId":"start"}, "target":{"kind":"target","nodeId":"agent"}}` 是**工作流领域文档格式**（`WorkflowExecutionEdgeSchema`），只用于 workflow 文档/迁移，**API 入口不支持**，会报 `invalid_union`。

## 7. 改已存在应用

**⚠️ `appId` 必须放 query string，不能放 body。**

```bash
# 读详情
GET /api/core/app/detail?appId=<id>

# 发布（写新版本）
POST /api/core/app/version/publish?appId=<id>
{"nodes":[...],"edges":[...],"chatConfig":{...},"isPublish":true,"versionName":"..."}
# → {"code":200,"data":null}
```

放 body 会报：

```
{"code":400,"message":"Data validation error",
 "zodError":[{"path":["appId"],"expected":"string",
              "message":"Invalid input: expected string, received undefined"}]}
```

`PUT /api/core/app/update` 改不了这些——它的 body 里 `chatConfig` / `nodes` / `edges` 都是 `z.never()`（`packages/global/openapi/core/app/common/api.ts:625-628`）。

### 发布返回 200 不代表字段生效

`version/publish` 对 `datasets` 这类嵌套字段会**静默过滤**——schema 不匹配的值被丢掉，接口照样返回 `{"code":200}`。字符串数组 `["6afd..."]` 会被过滤成 `[]`（`normalizeDatasetSelectValue` 只接受对象，`packages/global/common/workflow/input.ts:17-25`）。

**每次 publish 之后必须 `GET detail?appId=` 读回目标字段确认。** 这条不是洁癖：写错 datasets 时 detail 读回来是 `[]`，模型于是说「知识库没有资料」，但面板上看一切正常。

### 保存时知识库会被压缩成 `{datasetId}`（这是正常的）

`beforeUpdateAppFormat` 把所有知识库选择值压成 `[{datasetId}]`（`packages/service/core/app/controller.ts:64-73`），详情接口再用 `formatSelectedDatasetValue` 实时补全 `avatar/name/vectorModel`（`packages/service/core/app/utils.ts:307-364`，`fetchLiveByViewer` → `authDatasetByTmbId`）。

推论：

1. publish 时传 `{"datasetId":"..."}` 就够（多余字段会被裁掉）；
2. detail 读回来的 datasets 会是完整对象，**不要因为字段"多出来"以为写错了**；
3. 无权限/已删除的知识库会走 `formatFallback`，返回 `error: 'resource_missing' | 'resource_no_permission'` 和默认头像。

## 8. 对话

```bash
POST /api/v1/chat/completions
{"appId":"...","chatId":"<16位>","stream":false,
 "messages":[{"role":"user","content":"..."}],
 "variables":{"persona":"..."}}
# → {"choices":[{"message":{"content":"...","reasoning_content":"..."}}]}
```

支持的其它字段：`detail`、`customUid`、`responseChatItemId`、`metadata`、`showSkillReferences`、`retainDatasetCite`、`authProxy`（`fastgpt/projects/app/src/pages/api/v1/chat/completions.ts:101-118`）。

| 症状 | 原因 |
|---|---|
| `404 status code (no body)` | 模型 `requestUrl` 只写了 base，没写完整端点 |
| 空字符串 | `ai_default_models` 的 `llm` 槽没填，或模型 `isActive: false` |
| `csrf_invalid` | 少了 `fastgpt-web-request: 1` |

## 9. 写模型（mongo 直写）

```js
// 必须先读 configKeysMap 原文：packages/service/core/ai/model/transform.ts:10-46
// llm 键：maxContext maxResponse quoteMaxToken maxTemperature showTopP responseFormatList
//         showStopSign censor vision audio video reasoning reasoningEffort functionCall
//         toolChoice defaultSystemChatPrompt defaultConfig fieldMap
// embedding 键：defaultToken maxToken weight hidden vision normalization batchSize
//               defaultConfig dbConfig queryConfig
// rerank 键：maxToken defaultConfig

db.ai_models.insertOne({
  model: 'deepseek-flash',           // 使用当前上游模型名
  type: 'llm', provider: 'DeepSeek', name: '...',
  scope: 'system', isActive: true,       // createModel 默认 false，直写必须显式给
  sortOrder: 0,
  requestUrl: 'https://.../compatible-mode/v1/chat/completions',  // 完整端点
  requestAuth: '<key>',
  config: { maxContext:1000000, maxResponse:384000, quoteMaxToken:960000, ... }
});
db.ai_default_models.insertOne({
  scope: 'system', teamId: null,
  defaultModelIds: { llm: '<llmId>', embedding: '<embId>' },
  catalogRevision: 2
});
```

`LLMModelConfigSchema` 里 `maxContext/maxResponse/quoteMaxToken` 是**必填 number**（`packages/global/core/ai/model/schema.ts:68-72`），其余可空。

embedding 必须 **1536 维**（`packages/service/common/vectorDB/pg/index.ts:25` 硬编码 `VECTOR(1536)`），且 `config.defaultConfig.dimensions = 1536`。

## 10. 绕开 aiproxy 的原理

系统模型的 `requestUrl` 被 `getLegacyOpenAIRequestOptions` 转成 OpenAI SDK 的 per-request `path` 覆盖（`packages/service/core/ai/legacy/requestUrl.ts:36,49`），直接命中上游，不经过 aiproxy（所以本机 `fastgpt-aiproxy` 容器 Exited 也不影响对话）。同时 `getAiproxyScopeHeaders` 在 `hasLegacyRequestUrl` 时返回 `{}`，不加代理头。

`requestAuth` 为空时仍会发 `Authorization: null` —— 代码注释解释：「未配置 requestAuth 也必须用 null 清除客户端默认的 AIPROXY_API_TOKEN，否则会把代理令牌发给用户指定的地址。」
