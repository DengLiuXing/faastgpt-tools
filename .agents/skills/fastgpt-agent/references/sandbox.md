# 沙箱

> 2026-12-19 自原 `fastgpt-ops/references/sandbox.md` 迁入 `fastgpt-agent/references/`。基础快照为 2026-11-19（含当时 PID 等会变的值），配置方法仍适用；本机当前 env 现状见 Windows `ENVIRONMENT.md` §3。

## 为什么默认不生效

```
AGENT_SANDBOX_PROVIDER 为空
  → hasAgentSandboxConfig() = false              (packages/service/env.ts:549)
  → feConfigs.show_agent_sandbox = false         (packages/service/common/system/tools.ts:52)
  → resolveAppSandboxAvailability 返回 systemDisabled
  → skills / sandboxEntrypoint / selectedSkills 被静默丢弃
                                                 (dispatch/ai/agent/index.ts:195-201)
```

**静默丢弃是关键坑**：不报错、不警告，应用创建和发布都成功，但技能和虚拟机根本没生效。

精确范围（`packages/service/core/workflow/dispatch/ai/agent/index.ts:195-201`）：

```ts
const effectiveUseAgentSandbox = isAppChat
  ? appSandboxAvailability?.available === true
  : sandboxRequested;
const effectiveSkillIds = effectiveUseAgentSandbox ? skillIds : [];
const effectiveSelectedSkills = effectiveUseAgentSandbox ? selectedSkills : [];
const effectiveSandboxEntrypoint =
  effectiveUseAgentSandbox && useAgentSandbox ? sandboxEntrypoint : undefined;
```

受影响：`skills` `selectedSkills` `sandboxEntrypoint` `sandboxClient`。
**不受影响**：`read_files`（附件解析）、`dataset_search`（知识库）、executor 类的普通工具——它们与沙箱无关。

## 怎么开

**写进 `fastgpt/projects/app/.env.local`，一条 `pnpm dev` 就能启动，不用每次传环境变量**：

```ini
# fastgpt/projects/app/.env.local:49 与 :67
AGENT_SANDBOX_PROVIDER=opensandbox
AGENT_SANDBOX_OPENSANDBOX_IMAGE=ghcr.io/labring/fastgpt-agent-sandbox:v0.3.1
```

`next dev` 启动时自动加载 `.env.local`（`@next/env` 按 `.env.$(NODE_ENV).local → .env.local → .env.$(NODE_ENV) → .env` 顺序，**已存在的进程环境变量优先**）。所以：

- 平时直接在 `fastgpt/projects/app` 下 `pnpm dev` 即可，沙箱自动生效，无需任何 `export`。
- 要临时换 provider/镜像，启动前 `export` 同名变量覆盖即可。
- 该文件在 `.gitignore` 的 `.env*.local` 里，不会提交。

一次性改法（`sed` 按键名盲改，不需要读出文件内容）：

```bash
cd /home/DLX/coding/FastGPT/fastgpt/projects/app
sed -i \
  -e 's|^AGENT_SANDBOX_PROVIDER=.*|AGENT_SANDBOX_PROVIDER=opensandbox|' \
  -e 's|^AGENT_SANDBOX_OPENSANDBOX_IMAGE=.*|AGENT_SANDBOX_OPENSANDBOX_IMAGE=ghcr.io/labring/fastgpt-agent-sandbox:v0.3.1|' \
  .env.local
```

**镜像 tag 必须改**：`.env.template:67` 的默认值是
`registry.cn-hangzhou.aliyuncs.com/fastgpt/fastgpt-agent-sandbox:v0.1`，这个 tag 在阿里云/ghcr 上都不存在。仓库 `deploy/dev/docker-compose.yml:355` 用的是 `ghcr.io/labring/fastgpt-agent-sandbox:v0.3.1`，cn 版（`docker-compose.cn.yml:355`）用阿里云同名 tag `...:v0.3.1`，**以 compose 为准**。tag 错了的表现是：创建沙箱一路 404 重试直到 `Redirect chain timed out (overallTimeoutMs=120000)`，整个对话 HTTP 请求超时。

env 只在进程启动时读一次，改完必须重启。换 provider 时若 3000 端口被旧进程占着，会报：

```
⨯ Another next dev server is already running.
- PID: 96524
```

`kill 96524` 后重启。

## 相关环境变量（`.env.template`，按需改）

| 变量 | 默认 | 说明 |
|---|---|---|
| `AGENT_SANDBOX_PROVIDER` | 空 | `opensandbox` / `sealos`，空 = 全关 |
| `AGENT_SANDBOX_OPENSANDBOX_BASEURL` | `http://localhost:8090` | opensandbox 服务端 |
| `AGENT_SANDBOX_OPENSANDBOX_API_KEY` | `my_secure_sandbox_key_123` | 必须与 compose `configs.opensandbox-config` 一致 |
| `AGENT_SANDBOX_OPENSANDBOX_RUNTIME` | `docker` | |
| `AGENT_SANDBOX_OPENSANDBOX_IMAGE` | 阿里云 `v0.1`（错） | 改 ghcr `v0.3.1` |
| `AGENT_SANDBOX_OPENSANDBOX_USE_SERVER_PROXY` | `true` | 走 agent-sandbox-proxy |
| `AGENT_SANDBOX_OPENSANDBOX_VOLUME_MANAGER_URL/TOKEN` | `http://localhost:3005` / `vmtoken` | |
| `AGENT_SANDBOX_CPU_COUNT` / `MEMORY_MIB` / `STORAGE_SIZE_GI` | 1 / 2048 / 1 | 单会话资源 |
| `AGENT_SANDBOX_MAX` / `MAX_PER_TEAM` | 100 / 空 | 并发上限 |
| `AGENT_SANDBOX_SUSPEND_MINUTES` / `ARCHIVE_INACTIVE_DAYS` | 60 / 7 | 挂起与归档 |
| `AGENT_SANDBOX_PROXY_SECRET` / `PROXY_URL` / `PREVIEW_PROXY_URL` | `default_fastgpt_agent_sandbox_proxy_secret` / `ws://localhost:3006` / `http://localhost:3006` | 与 compose 的 `x-agent-sandbox-proxy-secret` 一致 |
| `AGENT_SANDBOX_NPM_REGISTRY` / `PYPI_INDEX_URL` / `APT_MIRROR` | 空 | 沙箱内装包加速 |

## 套餐门槛为什么放行

`packages/service/support/permission/teamLimit.ts`：

```ts
export const checkTeamSandboxPermission = async (teamId) => {
  if (!global.subPlans?.standard) return;      // ← 开源版在这里就返回了
  const { standard } = await getTeamStandPlan({ teamId });
  if (standard && !standard?.enableSandbox) return Promise.reject(TeamErrEnum.sandboxNotSupport);
};
```

`global.subPlans` 由 `packages/service/common/system/tools.ts:74` 从配置文件读，开源版没有配置它（`packages/service/global.d.ts` 声明为 `SubPlanType | undefined`），所以**第一行短路，直接放行**。

## 三态拒绝原因

`packages/service/core/ai/sandbox/application/availability.ts` 的 `resolveAppSandboxAvailability`（:21 起）按顺序判断：

| reason | 条件 | 修法 |
|---|---|---|
| `systemDisabled` | `!global.feConfigs?.show_agent_sandbox`（:28） | 启动时设 `AGENT_SANDBOX_PROVIDER` 并重启 |
| `appDisabled` | `!appEnabled`（节点 `useAgentSandbox` 为 false） | 置 true，或关联技能 |
| `teamPlanUnavailable` | `checkTeamSandboxPermission` 抛错（:49） | 开源版不会触发 |

注释原文：「系统和应用开关优先于套餐查询，避免关闭状态下产生无意义的权限请求。套餐查询异常统一视为套餐不可用，由调用方静默降级，不能中断普通对话。」

## 关联技能 = 自动开沙箱

`dispatch/ai/agent/index.ts:177-178`：

```ts
const hasSandboxRuntimeDependency = !!editSkillId || skillIds.length > 0;
const sandboxRequested = hasSandboxRuntimeDependency || !!useAgentSandbox;
```

只要 `skills` 里有已发布的技能，`useAgentSandbox` 不勾也会要沙箱。文档 `guide/build/skill/integration.mdx` 原文：「关联技能会自动启用所需虚拟机，并在关联期间保持虚拟机开启状态」。

注意 `effectiveSandboxEntrypoint` 仍要求 `useAgentSandbox` 为 true —— 光挂技能不会跑入口脚本。

## 沙箱内可用的系统工具（8 个）

`packages/service/core/ai/sandbox/application/toolCall/index.ts` 的 `ToolMap`：

`sandbox_shell`、`sandbox_read_file`、`sandbox_write_file`、`sandbox_edit_file`、`sandbox_ls`、`sandbox_find`、`sandbox_grep`、`sandbox_get_file_url`

（历史上是 9 个，已合并；不要按 9 个写断言。）

## 基础设施检查

```bash
# opensandbox 服务端（认证头是 OPEN-SANDBOX-API-KEY，不是 X-API-Key）
curl -s -m 5 -H 'OPEN-SANDBOX-API-KEY: my_secure_sandbox_key_123' http://127.0.0.1:8090/health
# → {"status":"healthy"}

# volume-manager（healthcheck 报 unhealthy 是误报）
curl -s -m 5 -H 'Authorization: Bearer vmtoken' http://127.0.0.1:3005/health
# → {"status":"ok"}

# 运行时镜像：三个都要在（沙箱本体 + execd + egress）
docker images --format '{{.Repository}}:{{.Tag}}' | grep -E 'agent-sandbox|execd|egress'
# ghcr.io/labring/fastgpt-agent-sandbox:v0.3.1
# opensandbox/execd:release-1.2.0
# opensandbox/egress:release-1.2.0
```

缺镜像就拉（ghcr 通常比阿里云快）：

```bash
docker pull ghcr.io/labring/fastgpt-agent-sandbox:v0.3.1
docker pull opensandbox/execd:release-1.2.0
docker pull opensandbox/egress:release-1.2.0
```

**别在前台跑 `docker pull`**：代理慢时单个 pull 能挂 5 分钟以上，会吃掉工具超时。用后台执行或 `nohup ... &` + 轮询日志。

### 手工验证沙箱能起来（最快判断法）

```bash
curl -s -X POST -H 'OPEN-SANDBOX-API-KEY: my_secure_sandbox_key_123' \
  -H 'Content-Type: application/json' \
  -d '{"image":{"uri":"ghcr.io/labring/fastgpt-agent-sandbox:v0.3.1"},
       "entrypoint":["/bin/sh","-c","sleep 3600"],"timeout":600,
       "resourceLimits":{"cpuCount":"1","memoryMiB":"2048","storageSize":"1"}}' \
  http://127.0.0.1:8090/sandboxes
```

健康时 **2 秒**返回 `{"status":{"state":"Running",...}}`。三个注意点：
- API key 头是 `OPEN-SANDBOX-API-KEY`
- 路径是 `/sandboxes`（不是 `/api/v1/sandboxes`）
- `entrypoint` 与 `resourceLimits` 都必填，且 `resourceLimits` 三个值都是**字符串**（`"1"` 不是 `1`）

手工建完记得删：`curl -X DELETE -H 'OPEN-SANDBOX-API-KEY: ...' http://127.0.0.1:8090/sandboxes/<id>`（返回 204）。

## 验证开关真的开了

```bash
# 必须登录态（匿名只返回白名单字段）；header 会话：token 由 fg.mjs/登录接口取得
curl -s -H 'fastgpt-web-request: 1' -H 'x-fastgpt-session-transport: header' -H "token: <accessToken>" \
  http://127.0.0.1:3000/api/common/system/getInitData \
  | python3 -c "import sys,json;print(json.load(sys.stdin)['data']['feConfigs'].get('show_agent_sandbox'))"
# → True
```

**必须带登录态**。匿名请求只返回白名单字段（`fastgpt/projects/app/src/pages/api/common/system/getInitData.ts:40-72`），看不到 `show_agent_sandbox`，容易误判成没开。

## 虚拟机内部结构（来自文档 `agentv2/vm.mdx`）

```
<workspaceRoot>/sessions/<chatId>/     会话隔离
<workspaceRoot>/projects/<versionId>/  已发布技能版本包
user_files/                            用户上传附件，自动注入
```

准备顺序固定：**技能包注入 → 文件注入 → 应用启动脚本 → 技能入口脚本**。技能包解压到 `.tmp-<versionId>-<random>` 后原子替换。应用启动脚本按 SHA-256 哈希去重（`~/.fastgpt/runtime/state.json`）。所有命令 base64 编码后在容器内解码执行。会话级沙箱**跨多轮对话保留**工作区文件与已初始化技能环境。
