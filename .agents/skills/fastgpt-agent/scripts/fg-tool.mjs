#!/usr/bin/env node
/**
 * fg-tool.mjs — FastGPT 系统工具（本地 .pkg/.zip 安装包）管理 CLI。
 *
 * 对应界面：/admin/resources/tool → 系统工具 → 安装工具 → 从本地安装（scope=system，root）。
 * 也支持团队本地安装 API（scope=team，对应 /dashboard/systemTool 的导入弹窗；需要开启
 * enable_team_plugin_upload，当前社区版默认关闭）。
 *
 * Commands:
 *   fg-tool.mjs list [--scope system|team]
 *   fg-tool.mjs detail <toolId> [--scope system|team]
 *   fg-tool.mjs install <file.pkg|file.zip> [more files...] [--scope system|team]
 *   fg-tool.mjs uninstall <toolId> [--scope system|team]
 *   fg-tool.mjs restore <toolId>
 *   fg-tool.mjs run <toolId> [--version v] [--child childId] [--source s] [--input '<json>'] [--time 'YYYY-MM-DD HH:mm:ss']
 *
 * - install 走 HTTP API：upload 解析 → confirm 生效 → list/preview 读回；不调用模型。
 * - uninstall（system）= 管理端把状态置 Offline（卸载，文件保留可 restore）；restore 置回 Normal。
 * - run 直连插件子服务（PLUGIN_BASE_URL + PLUGIN_TOKEN，读 fastgpt/projects/app/.env.local 或环境变量
 *   FG_PLUGIN_BASE_URL / FG_PLUGIN_TOKEN），只做单个工具级调用、不调用 LLM、不消耗 FastGPT 额度；
 *   输入输出协议：POST /api/tool/runStream（{pluginId, version, source, input, systemVar}）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { request } from './fg.mjs';

const SYSTEM_PREFIX = 'systemTool-';

const errText = (j) => {
  if (!j) return '';
  const e = j.error;
  if (typeof e === 'string') return e;
  if (e && typeof e === 'object') {
    if (typeof e.reason === 'object' && e.reason) return e.reason['zh-CN'] || e.reason.en || e.message || JSON.stringify(e);
    if (typeof e.message === 'string') return e.message;
    return JSON.stringify(e);
  }
  if (typeof j.message === 'string' && j.message) return j.message;
  return JSON.stringify(j).slice(0, 800);
};

const api = async (method, urlPath, body) => {
  const j = await request(method, urlPath, body === undefined ? {} : { body });
  if (j.code !== 200) throw new Error(`${method} ${urlPath.split('?')[0]} failed (${j.code}): ${errText(j)}`);
  return j.data;
};

const qs = (obj) => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(obj)) if (v !== undefined && v !== '') q.set(k, String(v));
  return q.toString();
};

const rawPluginId = (toolId) => (toolId.startsWith(SYSTEM_PREFIX) ? toolId.slice(SYSTEM_PREFIX.length) : toolId);
const fullToolId = (pluginId) => (pluginId.startsWith(SYSTEM_PREFIX) ? pluginId : SYSTEM_PREFIX + pluginId);

/* ------------------------------------------------------------------ */
/* list / detail                                                       */
/* ------------------------------------------------------------------ */

const scopeOf = (opts, fallback = 'system') => {
  const s = opts.scope || fallback;
  if (s !== 'system' && s !== 'team') throw new Error('--scope must be "system" or "team"');
  return s;
};

const listSystem = async () => {
  const data = await api('GET', '/api/core/plugin/admin/tool/list');
  return (data || []).map((t) => ({
    id: t.id,
    version: t.version,
    status: t.status,
    isToolSet: t.isToolSet,
    name: t.name,
    intro: t.intro,
    tags: t.tags,
    source: 'system'
  }));
};

const listTeam = async () => {
  // source=team 只返回团队自制工具（source=teamId:xxx）；团队可见的系统工具通过 source=all 返回。
  const data = await api('GET', `/api/core/plugin/team/tool/list?${qs({ source: 'all', includeDeleted: true, includeDebug: false })}`);
  return (data || []).map((t) => ({
    id: t.id,
    version: t.version,
    status: t.status,
    isToolSet: t.isToolSet,
    name: t.name,
    intro: t.intro,
    tags: t.tags,
    source: t.source,
    registrySource: t.registrySource,
    teamInstallStatus: t.teamInstallStatus,
    installedVersion: t.installedVersion,
    canManage: t.canManage
  }));
};

const listTools = async (scope) => (scope === 'team' ? listTeam() : listSystem());

const detailTool = async (toolId, scope) => {
  if (scope === 'team') {
    // 团队接口：source=system 表示团队可见的系统插件（内置/团队安装），source=teamId:xxx 表示团队自建
    const id = fullToolId(toolId);
    const items = await listTeam();
    const item = items.find((t) => t.id === id || t.id === toolId);
    const isTeamSource = Boolean(item && String(item.source || '').startsWith('teamId:'));
    const source = isTeamSource ? item.source : 'system';
    const d = await api('GET', `/api/core/plugin/team/tool/detail?${qs({ toolId: item?.id || id, source, lang: 'zh-CN' })}`);
    return d;
  }
  // system：admin 详情（含状态）；顺带取 preview 读取 schema 转出来的 inputs/outputs
  const d = await api('GET', `/api/core/plugin/admin/tool/detail?${qs({ toolId, lang: 'zh-CN' })}`);
  let preview;
  try {
    preview = await api('GET', `/api/core/app/tool/getPreviewNode?${qs({ appId: toolId, getLatestVersion: 'true', lang: 'zh-CN' })}`);
  } catch {
    preview = undefined;
  }
  return { ...d, ...(preview ? { preview: { name: preview.name, inputs: preview.inputs, outputs: preview.outputs, version: preview.version } } : {}) };
};

/* ------------------------------------------------------------------ */
/* install / uninstall / restore                                       */
/* ------------------------------------------------------------------ */

const installTool = async (files, scope) => {
  if (!files.length) throw new Error('missing package file (.pkg or .zip)');
  const form = new FormData();
  for (const f of files) {
    const abs = path.resolve(f);
    let st;
    try {
      st = fs.statSync(abs);
    } catch (e) {
      throw new Error(`cannot read package ${f}: ${e.message}`);
    }
    if (!st.isFile()) throw new Error(`not a file: ${f}`);
    const ext = path.extname(abs).toLowerCase();
    if (ext !== '.pkg' && ext !== '.zip') throw new Error(`unsupported file extension "${ext}" (expected .pkg or .zip): ${f}`);
    form.append('file', new Blob([fs.readFileSync(abs)], { type: 'application/octet-stream' }), path.basename(abs));
  }

  const base = scope === 'team' ? '/api/core/plugin/team' : '/api/core/plugin/admin';
  const j = await request('POST', `${base}/pkg/upload`, { body: form });
  if (j.code !== 200) throw new Error(`upload failed (${j.code}): ${errText(j)}`);
  const result = j.data || {};
  const plugins = result.plugins || [];
  const failed = result.failed || [];
  const parsed = plugins.map((p) => ({
    pluginId: p.pluginId,
    toolId: fullToolId(p.pluginId),
    version: p.version,
    etag: p.etag,
    type: p.type,
    name: p.name,
    description: p.description
  }));

  let confirm = null;
  let confirmError;
  if (parsed.length > 0) {
    const toolIds = parsed.map((p) => ({
      pluginId: p.toolId,
      version: p.version,
      etag: p.etag,
      ...(scope === 'team' ? { permission: plugins.find((x) => fullToolId(x.pluginId) === p.toolId)?.permission } : {})
    }));
    const c = await request('POST', `${base}/pkg/confirm`, { body: { toolIds } });
    if (c.code !== 200) confirmError = `confirm failed (${c.code}): ${errText(c)}`;
    else confirm = 'ok';
  }

  // 写后读回：list + preview
  const items = await listTools(scope);
  const checks = parsed.map((p) => {
    const hit = items.find((t) => t.id === p.toolId);
    const installed = scope === 'team'
      ? Boolean(hit && hit.teamInstallStatus !== 'deleted')
      : Boolean(hit && hit.status !== 'Offline');
    return {
      toolId: p.toolId,
      version: p.version,
      foundInList: Boolean(hit),
      installed,
      status: hit?.status,
      registrySource: hit?.registrySource,
      teamInstallStatus: hit?.teamInstallStatus
    };
  });
  let previews = [];
  if (parsed.length > 0 && checks.every((c) => c.installed)) {
    previews = await Promise.all(
      parsed.map(async (p) => {
        try {
          const pv = await api('GET', `/api/core/app/tool/getPreviewNode?${qs({ appId: p.toolId, getLatestVersion: 'true', lang: 'zh-CN' })}`);
          return { toolId: p.toolId, ok: true, version: pv.version, inputs: (pv.inputs || []).map((i) => i.key), outputs: (pv.outputs || []).map((o) => o.id || o.key) };
        } catch (e) {
          return { toolId: p.toolId, ok: false, error: e.message };
        }
      })
    );
  }

  const ok = !confirmError && failed.length === 0 && parsed.length > 0 && checks.every((c) => c.installed) && previews.every((p) => p.ok);
  return {
    ok,
    scope,
    installed: parsed.map((p) => ({ toolId: p.toolId, pluginId: p.pluginId, version: p.version, etag: p.etag, type: p.type, name: p.name })),
    ...(failed.length ? { failed } : {}),
    confirm,
    ...(confirmError ? { confirmError } : {}),
    readback: checks,
    ...(previews.length ? { preview: previews } : {}),
    ...(parsed.length === 0 ? { hint: 'upload returned no parsed plugins; see failed' } : {})
  };
};

const uninstallTool = async (toolId, scope) => {
  let before;
  if (scope === 'system') {
    const d = await api('GET', `/api/core/plugin/admin/tool/detail?${qs({ toolId, lang: 'zh-CN' })}`);
    before = { status: d.status, version: d.version };
    const body = { id: toolId, status: 'Offline' };
    if (Array.isArray(d.children) && d.children.length > 0) {
      body.children = d.children.map((c) => ({ id: c.id, systemKeyCost: c.systemKeyCost }));
    }
    await api('PUT', '/api/core/plugin/admin/tool/update', body);
    const items = await listSystem();
    const hit = items.find((t) => t.id === toolId);
    const ok = Boolean(hit && hit.status === 'Offline');
    return { ok, scope, toolId, before, status: hit?.status };
  }
  const d = await detailTool(toolId, scope);
  before = { status: d.status, version: d.version };
  await api('POST', '/api/core/plugin/team/tool/delete', { pluginId: toolId });
  const items = await listTeam();
  const hit = items.find((t) => t.id === toolId);
  const ok = !hit || hit.teamInstallStatus === 'deleted';
  return { ok, scope, toolId, before, status: hit?.status, teamInstallStatus: hit?.teamInstallStatus };
};

const restoreTool = async (toolId) => {
  const d = await api('GET', `/api/core/plugin/admin/tool/detail?${qs({ toolId, lang: 'zh-CN' })}`);
  if (d.source !== 'system') throw new Error(`restore only supports system tools; got source "${d.source}"`);
  await api('PUT', '/api/core/plugin/admin/tool/update', { id: toolId, status: 'Normal' });
  const items = await listSystem();
  const hit = items.find((t) => t.id === toolId);
  let previewOk = false;
  let previewErr;
  if (hit && hit.status === 'Normal') {
    try {
      await api('GET', `/api/core/app/tool/getPreviewNode?${qs({ appId: toolId, getLatestVersion: 'true', lang: 'zh-CN' })}`);
      previewOk = true;
    } catch (e) {
      previewErr = e.message;
    }
  }
  return { ok: Boolean(hit && hit.status === 'Normal' && previewOk), toolId, status: hit?.status, version: hit?.version, previewOk, ...(previewErr ? { previewErr } : {}) };
};

/* ------------------------------------------------------------------ */
/* run：直连插件子服务                                                  */
/* ------------------------------------------------------------------ */

const readEnvFile = (file) => {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return {};
  }
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
};

const pluginServiceConfig = () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, '../../../..');
  const envCandidates = process.env.FG_PLUGIN_ENV_FILE
    ? [process.env.FG_PLUGIN_ENV_FILE]
    : [
        path.join(repoRoot, 'fastgpt/projects/app/.env.local'),
        path.join(repoRoot, 'projects/app/.env.local')
      ];
  const envFile = envCandidates.find((file) => fs.existsSync(file)) || envCandidates[0];
  const env = readEnvFile(envFile);
  const baseUrl = (process.env.FG_PLUGIN_BASE_URL || env.PLUGIN_BASE_URL || 'http://localhost:3004').replace(/\/$/, '');
  const token = process.env.FG_PLUGIN_TOKEN || env.PLUGIN_TOKEN;
  if (!token) throw new Error(`PLUGIN_TOKEN not found (set FG_PLUGIN_TOKEN or check ${envFile})`);
  return { baseUrl, token };
};

const pad = (n) => String(n).padStart(2, '0');
const formatLocalTime = (d = new Date()) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

const runTool = async (toolId, opts) => {
  if (!toolId) throw new Error('missing toolId');
  const source = opts.source || 'system';
  const { baseUrl, token } = pluginServiceConfig();
  let version = opts.version;
  if (version === undefined && source === 'system') {
    const items = await listSystem();
    const hit = items.find((t) => t.id === toolId || t.id === fullToolId(toolId));
    if (hit) version = hit.version;
  }
  let input;
  try {
    input = opts.input === undefined ? {} : JSON.parse(opts.input);
  } catch (e) {
    throw new Error(`--input must be valid JSON: ${e.message}`);
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('--input must be a JSON object');
  const body = {
    pluginId: rawPluginId(toolId),
    version: version ?? '',
    source,
    input,
    ...(opts.child ? { childId: opts.child } : {}),
    systemVar: {
      time: opts.time || formatLocalTime(),
      invokeToken: '',
      app: { id: '', name: '' },
      chat: { chatId: '' }
    }
  };
  const res = await fetch(`${baseUrl}/api/tool/runStream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream', authorization: `Bearer ${token}` },
    body: JSON.stringify(body)
  });
  const text = await res.text();
  const parseErr = (j) => {
    const e = j?.error;
    if (e) {
      if (e.reason && typeof e.reason === 'object') return e.reason['zh-CN'] || e.reason.en || e.message || JSON.stringify(e);
      return e.message || JSON.stringify(e);
    }
    return j?.message || JSON.stringify(j).slice(0, 600);
  };
  let whole;
  try {
    whole = JSON.parse(text);
  } catch {
    whole = undefined;
  }
  if (!res.ok || (whole && whole.error)) {
    throw new Error(`plugin service error (HTTP ${res.status}): ${parseErr(whole) || text.slice(0, 400)}`);
  }
  const messages = [];
  if (whole) messages.push(whole);
  else {
    for (const line of text.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      try {
        messages.push(JSON.parse(t));
      } catch {
        // 非 JSON 行（例如空行/心跳）忽略
      }
    }
  }
  const terminal = messages.find((m) => m && (m.type === 'response' || m.type === 'error'));
  if (!terminal) throw new Error(`no terminal event in plugin response: ${text.slice(0, 400)}`);
  if (terminal.type === 'error') {
    let detail = terminal.data;
    try {
      const parsed = JSON.parse(String(detail));
      if (Array.isArray(parsed)) detail = parsed.map((x) => `${(x.path || []).join('.')}: ${x.message}`).join('; ');
    } catch {}
    throw new Error(`tool returned error: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
  }
  return { ok: true, toolId, pluginId: body.pluginId, version: body.version, source, ...(opts.child ? { childId: opts.child } : {}), input, output: terminal.data, streamMessages: messages.length - 1 };
};

/* ------------------------------------------------------------------ */
/* CLI                                                                 */
/* ------------------------------------------------------------------ */

const usage = () => {
  console.log([
    'usage:',
    '  fg-tool.mjs list [--scope system|team]',
    '  fg-tool.mjs detail <toolId> [--scope system|team]',
    '  fg-tool.mjs install <file.pkg|file.zip> [more files...] [--scope system|team]',
    '  fg-tool.mjs uninstall <toolId> [--scope system|team]',
    '  fg-tool.mjs restore <toolId>',
    "  fg-tool.mjs run <toolId> [--version v] [--child id] [--source s] [--input '<json>'] [--time 'YYYY-MM-DD HH:mm:ss']",
    '',
    'scope: system=系统工具（root 管理员 /admin/resources/tool，默认）；team=团队工具（需 enable_team_plugin_upload）'
  ].join('\n'));
};

const parseArgv = (argv) => {
  const flags = new Set();
  const opts = {};
  const positional = [];
  const valueOpts = new Set(['scope', 'version', 'child', 'source', 'input', 'time']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      positional.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    const key = eq >= 0 ? a.slice(2, eq) : a.slice(2);
    if (valueOpts.has(key)) {
      const v = eq >= 0 ? a.slice(eq + 1) : argv[++i];
      if (v === undefined) throw new Error(`--${key} requires a value`);
      opts[key] = v;
    } else {
      flags.add(key);
    }
  }
  return { cmd: positional[0], positional: positional.slice(1), opts, flags };
};

const main = async () => {
  const { cmd, positional, opts, flags } = parseArgv(process.argv.slice(2));
  if (!cmd || cmd === 'help' || flags.has('help')) return usage();
  if (cmd === 'list') {
    const scope = scopeOf(opts);
    const items = await listTools(scope);
    console.log(JSON.stringify({ ok: true, scope, count: items.length, tools: items }, null, 2));
    return;
  }
  if (cmd === 'detail') {
    if (!positional[0]) throw new Error('missing toolId');
    const scope = scopeOf(opts);
    const d = await detailTool(positional[0], scope);
    console.log(JSON.stringify(d, null, 2));
    return;
  }
  if (cmd === 'install') {
    if (!positional.length) throw new Error('missing package file');
    const scope = scopeOf(opts);
    const out = await installTool(positional, scope);
    console.log(JSON.stringify(out, null, 2));
    if (!out.ok) process.exitCode = 1;
    return;
  }
  if (cmd === 'uninstall') {
    if (!positional[0]) throw new Error('missing toolId');
    const scope = scopeOf(opts);
    const out = await uninstallTool(positional[0], scope);
    console.log(JSON.stringify(out, null, 2));
    if (!out.ok) process.exitCode = 1;
    return;
  }
  if (cmd === 'restore') {
    if (!positional[0]) throw new Error('missing toolId');
    const out = await restoreTool(positional[0]);
    console.log(JSON.stringify(out, null, 2));
    if (!out.ok) process.exitCode = 1;
    return;
  }
  if (cmd === 'run') {
    if (!positional[0]) throw new Error('missing toolId');
    const out = await runTool(positional[0], opts);
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  throw new Error('unknown command: ' + cmd);
};

export { listTools, detailTool, installTool, uninstallTool, restoreTool, runTool, readEnvFile };

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((e) => {
    console.error(e.message || e);
    process.exitCode = 1;
  });
}
