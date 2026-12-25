#!/usr/bin/env node
/**
 * fg.mjs — zero-dependency FastGPT ops CLI (Node >= 18 built-ins only).
 *
 * Session: $FG_SESSION_FILE or ~/.config/fastgpt/session.json
 *   { baseUrl, accessToken, refreshToken, savedAt }
 * On 401 it tries POST /api/support/user/account/session/refresh (native header
 * transport), rewrites the session file, and retries once; if the refresh token
 * is dead it falls back to password login (FG_USER / FG_PASS).
 *
 * Commands:
 *   fg.mjs detail   <appId> [--out file]
 *   fg.mjs publish  <appId> [versionName] [--no-publish]
 *   fg.mjs chatTest <appId> [--vars '<json>'] [--message <text>] [--raw]
 *   fg.mjs history  <appId> [--pageSize N] [--offset N] [--json] [--out file]
 *   fg.mjs records  <appId> <chatId> [--latest] [--pageSize N] [--offset N] [--json] [--raw] [--out file]
 *   fg.mjs templates [--out file] [--json]
 *   fg.mjs create   <spec.json>
 *   fg.mjs save     <appId> <spec.json> [versionName] [--no-publish]
 *   fg.mjs fork     <appId> <spec.json> [versionName]
 *   fg.mjs del      <appId>
 *   fg.mjs refresh
 *   fg.mjs login
 *
 * spec.json for create/save:
 *   { name, type, avatar?, intro?, nodes, edges?, chatConfig?, inheritPermission?, parentId? }
 *   type: plugin | advanced | chatAgent | simple
 *   save uses the spec's nodes/edges/chatConfig, falling back to current detail.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

const SESSION_FILE =
  process.env.FG_SESSION_FILE || path.join(os.homedir(), '.config', 'fastgpt', 'session.json');
const DEFAULT_BASE = process.env.FG_BASE_URL || 'http://127.0.0.1:3000';
const FG_USER = process.env.FG_USER || 'root';
const FG_PASS = process.env.FG_PASS || 'FastGPT_dlx';

const loadSession = () => {
  try {
    return JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
  } catch {
    return null;
  }
};

const saveSession = (s) => {
  fs.mkdirSync(path.dirname(SESSION_FILE), { recursive: true });
  fs.writeFileSync(SESSION_FILE, JSON.stringify(s, null, 2));
  fs.chmodSync(SESSION_FILE, 0o600);
};

const baseOf = (s) => (process.env.FG_BASE_URL || s?.baseUrl || DEFAULT_BASE).replace(/\/$/, '');

const authHeaders = (s) => ({
  'content-type': 'application/json',
  'fastgpt-web-request': '1',
  token: s.accessToken,
  'x-fastgpt-session-transport': 'header'
});

async function login(base) {
  const pre = await fetch(
    `${base}/api/support/user/account/session/preLogin?username=${encodeURIComponent(FG_USER)}`,
    { headers: { 'fastgpt-web-request': '1', 'x-fastgpt-session-transport': 'header' } }
  );
  const pj = await pre.json();
  if (pj.code !== 200) throw new Error('preLogin failed: ' + JSON.stringify(pj));
  const password = crypto.createHash('sha256').update(FG_PASS, 'utf8').digest('hex');
  const res = await fetch(`${base}/api/support/user/account/session/loginByPassword`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'fastgpt-web-request': '1',
      'x-fastgpt-session-transport': 'header'
    },
    body: JSON.stringify({ username: FG_USER, password, code: pj.data.code, language: 'zh-CN' })
  });
  const j = await res.json();
  if (j.code !== 200 || !j.data?.token) throw new Error('login failed: ' + JSON.stringify(j));
  const session = {
    baseUrl: base,
    accessToken: j.data.token,
    refreshToken: j.data.refreshToken,
    savedAt: Math.floor(Date.now() / 1000)
  };
  saveSession(session);
  return session;
}

async function refresh(s) {
  if (!s?.refreshToken) return null;
  const r = await fetch(`${baseOf(s)}/api/support/user/account/session/refresh`, {
    method: 'POST',
    headers: { 'x-fastgpt-session-transport': 'header', 'x-fastgpt-refresh-token': s.refreshToken }
  });
  let j;
  try {
    j = await r.json();
  } catch {
    return null;
  }
  if (j.code !== 200 || !j.data?.token) return null;
  const ns = {
    baseUrl: baseOf(s),
    accessToken: j.data.token,
    refreshToken: j.data.refreshToken || s.refreshToken,
    savedAt: Math.floor(Date.now() / 1000)
  };
  saveSession(ns);
  return ns;
}

async function request(method, urlPath, { body, raw = false } = {}) {
  let s = loadSession();
  if (!s?.accessToken) s = await login(baseOf(s));

  // FormData（如插件包上传）：由 fetch 自动生成 multipart boundary，不能手动设 JSON content-type。
  // refresh 后 s 换了，headersOf 每次重新取当前 s 的 token。
  const isFormData = typeof FormData !== 'undefined' && body instanceof FormData;
  const headersOf = () => {
    const h = authHeaders(s);
    if (isFormData) delete h['content-type'];
    return h;
  };
  const call = async () =>
    fetch(baseOf(s) + urlPath, {
      method,
      headers: headersOf(),
      body: body === undefined ? undefined : isFormData ? body : JSON.stringify(body)
    });

  let res = await call();
  let text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  if (res.status === 401 || json?.code === 401) {
    let ns = await refresh(s).catch(() => null);
    if (!ns) ns = await login(baseOf(s));
    s = ns;
    res = await call();
    text = await res.text();
    if (raw) return { res, text };
    try {
      return JSON.parse(text);
    } catch {
      return { code: res.status, raw: text };
    }
  }
  if (raw) return { res, text };
  return json !== null ? json : { code: res.status, raw: text };
}

async function fetchDetail(appId) {
  const j = await request('GET', `/api/core/app/detail?appId=${encodeURIComponent(appId)}`);
  if (j.code !== 200) throw new Error('detail failed: ' + JSON.stringify(j).slice(0, 400));
  return j.data;
}

// detail 读回的 agent 节点里，agent_selectedTools 是水合后的完整 NodeIO（pluginId + inputs[].selectedType），
// 而 /api/core/chat/chatTest 只接受稀疏存盘形状 {id, inputs:[{key,mode}], config}（界面调试也是发表单重建的节点）。
// chatTest 前把水合工具转回稀疏形状；其他节点原样返回。
const AGENT_GENERATED_DENY_RENDER_TYPES = new Set([
  'password', 'selectLLMModel', 'settingLLMModel', 'hidden', 'customVariable', 'custom',
  'addInputParam', 'selectApp', 'selectSkill', 'selectTool', 'selectDataset',
  'selectDatasetParamsModal', 'settingDatasetQuotePrompt', 'datasetTagFilter', 'off'
]);
const canInputBeAgentGenerated = (input) => {
  if (input.canAgentGenerated === false) return false;
  if (input.key === 'system_input_config' || input.key === 'system_forbid_stream') return false;
  if (!Array.isArray(input.renderTypeList)) return false;
  return !input.renderTypeList.some((t) => AGENT_GENERATED_DENY_RENDER_TYPES.has(t));
};
function toolToStored(tool) {
  const id = tool.pluginId ?? tool.id;
  const out = { id };
  for (const k of ['name', 'avatar', 'version', 'source', 'metadataLocale', 'toolConfig']) {
    if (tool[k] !== undefined) out[k] = tool[k];
  }
  if (tool.pluginData?.error) {
    return { ...out, ...(tool.rawInputs !== undefined ? { inputs: tool.rawInputs } : {}), config: tool.config ?? {} };
  }
  const inputs = [];
  const config = {};
  for (const input of tool.inputs ?? []) {
    if (input.key === 'system_forbid_stream') continue;
    if (tool.flowNodeType === 'appModule' && input.key === 'history') continue;
    const agentGenerated = canInputBeAgentGenerated(input) && (input.selectedType ?? input.renderTypeList?.[0]) === 'agentGenerated';
    if (!agentGenerated && input.value !== undefined) config[input.key] = input.value;
    if (canInputBeAgentGenerated(input)) {
      inputs.push({ key: input.key, mode: agentGenerated ? 'agentGenerated' : 'manual' });
    }
  }
  return { ...out, inputs, config };
}
function nodesForChatTest(nodes = []) {
  return nodes.map((node) => {
    if (node.flowNodeType !== 'agent') return node;
    return {
      ...node,
      inputs: (node.inputs || []).map((input) =>
        input.key === 'agent_selectedTools' && Array.isArray(input.value)
          ? { ...input, value: input.value.map(toolToStored) }
          : input
      )
    };
  });
}

function parseChatSse(text) {
  const events = [];
  for (const block of text.split(/\n\n+/)) {
    let event = '';
    const dataLines = [];
    for (const line of block.split(/\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (!event && !dataLines.length) continue;
    const dataText = dataLines.join('\n');
    let data = dataText;
    try {
      data = JSON.parse(dataText);
    } catch {}
    events.push({ event, data });
  }
  let answer = '';
  const nodes = [];
  let variables;
  for (const e of events) {
    if (e.event === 'answer') {
      const delta = e.data?.choices?.[0]?.delta?.content ?? '';
      if (typeof delta === 'string') answer += delta;
    } else if (e.event === 'fastAnswer' && typeof e.data === 'string') {
      answer += e.data;
    } else if (e.event === 'flowNodeResponse') {
      nodes.push(e.data);
    } else if (e.event === 'updateVariables' && e.data && typeof e.data === 'object') {
      variables = { ...(variables || {}), ...e.data };
    }
  }
  return { answer, nodes, variables, events };
}

const args = process.argv.slice(2);
const cmd = args[0];
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const flag = (name) => args.includes(name);
const positional = args
  .slice(1)
  .filter((a, i, arr) => !a.startsWith('--') && !(i > 0 && arr[i - 1].startsWith('--')));

/* ------------------------------------------------------------------ */
/* chat history / records (read-only)                                  */
/* ------------------------------------------------------------------ */

const CHAT_PAGE_SIZE_MAX = 500;

const readPaginationOpts = ({ defaultPageSize = 20 } = {}) => {
  const readInt = (name, fallback, min) => {
    if (!args.includes(name)) return fallback;
    const raw = opt(name);
    if (raw === undefined) throw new Error(`missing value for ${name}`);
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > CHAT_PAGE_SIZE_MAX) {
      throw new Error(`${name} must be an integer between ${min} and ${CHAT_PAGE_SIZE_MAX}`);
    }
    return n;
  };
  return {
    pageSize: readInt('--pageSize', defaultPageSize, 1),
    offset: readInt('--offset', 0, 0)
  };
};

const parseAgentAskInteractive = (interactive) => {
  if (!interactive || interactive.type !== 'agentAsk') return undefined;
  let parsed = interactive.params?.arguments;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch (e) {
      return {
        type: 'agentAsk',
        parseError: e?.message || 'invalid arguments JSON',
        rawArguments: interactive.params.arguments
      };
    }
  }
  if (!parsed || typeof parsed !== 'object') {
    return { type: 'agentAsk', parseError: 'arguments is not an object' };
  }
  const questions = Array.isArray(parsed.questions)
    ? parsed.questions.map((q) => ({
        question: q?.question ?? '',
        options: Array.isArray(q?.options)
          ? q.options.map((o) => ({ summary: o?.summary ?? '', value: o?.value ?? '' }))
          : []
      }))
    : [];
  return {
    type: 'agentAsk',
    ...(parsed.reason !== undefined ? { reason: parsed.reason } : {}),
    ...(parsed.blockerType !== undefined ? { blockerType: parsed.blockerType } : {}),
    questions
  };
};

// 将一条持久化会话记录整理成 Agent 易读/可断言的形状；解析失败只影响该字段，不破坏整条结果。
const normalizeChatRecord = (item) => {
  const values = Array.isArray(item?.value) ? item.value : [];
  let text = '';
  const reasoningParts = [];
  const toolCalls = [];
  const asks = [];

  for (const v of values) {
    if (!v || typeof v !== 'object') continue;
    if (v.type === 'text' && typeof v.text?.content === 'string') text += v.text.content;
    if (typeof v.reasoning === 'string' && v.reasoning) reasoningParts.push(v.reasoning);
    else if (typeof v.reasoning?.content === 'string' && v.reasoning.content) {
      reasoningParts.push(v.reasoning.content);
    }
    const toolList = Array.isArray(v.tools) ? v.tools : v.tool ? [v.tool] : [];
    for (const t of toolList) {
      const name = t?.functionName || t?.toolName || t?.name || t?.id;
      if (typeof name === 'string' && name && !toolCalls.includes(name)) toolCalls.push(name);
    }
    const ask = parseAgentAskInteractive(v.interactive);
    if (ask) asks.push(ask);
  }

  const cites = [];
  for (const m of text.matchAll(/\[([^\]\s]+)\]\(CITE\)/g)) {
    if (!cites.includes(m[1])) cites.push(m[1]);
  }

  const rawRole = String(item?.obj || '').toLowerCase();
  const out = {
    dataId: item?.dataId,
    role: rawRole === 'ai' ? 'ai' : rawRole === 'human' ? 'human' : rawRole,
    time: item?.time,
    text,
    emptyText: text.length === 0,
    toolCalls,
    cites
  };
  if (reasoningParts.length) out.reasoning = reasoningParts.join('\n\n');
  if (asks.length) {
    out.interactive = asks[0];
    if (asks.length > 1) out.interactives = asks;
  }
  return out;
};

async function fetchChatHistories(appId, { pageSize = 20, offset = 0 } = {}) {
  if (!appId) throw new Error('missing appId');
  const j = await request('POST', '/api/core/chat/history/getHistories', {
    body: { appId, sourceType: 'app', pageSize, offset }
  });
  if (j.code !== 200) throw new Error('history failed: ' + JSON.stringify(j).slice(0, 800));
  return {
    appId,
    total: j.data?.total ?? 0,
    offset,
    pageSize,
    list: (j.data?.list || []).map((x) => ({
      chatId: x.chatId,
      title: x.title ?? '',
      customTitle: x.customTitle ?? '',
      updateTime: x.updateTime,
      top: Boolean(x.top),
      hasBeenRead: x.hasBeenRead,
      chatGenerateStatus: x.chatGenerateStatus
    }))
  };
}

async function fetchChatRecords(appId, chatId, { pageSize = 20, offset = 0 } = {}) {
  if (!appId) throw new Error('missing appId');
  if (!chatId) throw new Error('missing chatId');
  const j = await request('POST', '/api/core/chat/record/getPaginationRecords', {
    body: { appId, sourceType: 'app', chatId, type: 'normal', pageSize, offset }
  });
  if (j.code !== 200) throw new Error('records failed: ' + JSON.stringify(j).slice(0, 800));
  const list = (j.data?.list || []).map(normalizeChatRecord);
  return {
    appId,
    chatId,
    total: j.data?.total ?? list.length,
    offset,
    pageSize,
    list,
    raw: j.data
  };
}

const formatHistoryText = (res) => {
  const lines = [`total=${res.total} offset=${res.offset} pageSize=${res.pageSize}`];
  if (!res.list.length) {
    lines.push('(no chats)');
    return lines.join('\n');
  }
  res.list.forEach((x, i) => {
    lines.push(
      `${i + 1}. ${x.updateTime || '-'}  ${x.chatId}  ${x.title || '(untitled)'}${x.top ? '  [top]' : ''}`
    );
  });
  return lines.join('\n');
};

const formatRecordsText = (res) => {
  const lines = [`chatId=${res.chatId} total=${res.total} offset=${res.offset} pageSize=${res.pageSize}`];
  for (const item of res.list) {
    lines.push('');
    lines.push(`[${item.time || '-'}] ${String(item.role || '').toUpperCase()} (dataId=${item.dataId || '-'})`);
    lines.push(item.text || '(empty text)');
    if (item.toolCalls.length) lines.push(`tools: ${item.toolCalls.join(', ')}`);
    if (item.cites.length) lines.push(`cites: ${item.cites.join(', ')}`);
    if (item.interactive) {
      const ask = item.interactive;
      if (ask.parseError) {
        lines.push(`<ask_user parseError=${ask.parseError}>`);
        if (ask.rawArguments) lines.push(`raw: ${ask.rawArguments}`);
      } else {
        lines.push(
          `<ask_user blockerType=${ask.blockerType || '-'}${ask.reason ? ` reason=${ask.reason}` : ''}>`
        );
        ask.questions.forEach((q, qi) => {
          lines.push(`  ${qi + 1}. ${q.question}`);
          q.options.forEach((o) => lines.push(`     - ${o.summary}${o.value ? ` — ${o.value}` : ''}`));
        });
      }
    }
  }
  return lines.join('\n');
};

const main = async () => {
  if (!cmd || flag('--help') || cmd === 'help') {
    console.log(
      'usage: fg.mjs detail <appId> | publish <appId> [versionName] [--no-publish] | chatTest <appId> [--vars json] [--message text] [--raw] | history <appId> [--pageSize N] [--offset N] [--json] [--out file] | records <appId> <chatId> [--latest] [--pageSize N] [--offset N] [--json] [--raw] [--out file] | templates [--out file] [--json] | create <spec.json> | save <appId> <spec.json> [versionName] [--no-publish] | fork <appId> <spec.json> | del <appId> | refresh | login'
    );
    return;
  }

  if (cmd === 'login') {
    const s = await login(baseOf(loadSession()));
    console.log(JSON.stringify({ ok: true, file: SESSION_FILE, savedAt: s.savedAt }));
    return;
  }
  if (cmd === 'refresh') {
    const s = loadSession();
    const ns = await refresh(s);
    console.log(JSON.stringify(ns ? { ok: true, savedAt: ns.savedAt } : { ok: false, error: 'refresh failed' }));
    if (!ns) process.exitCode = 1;
    return;
  }

  if (cmd === 'templates') {
    const j = await request('GET', '/api/core/workflow/getTemplateBundle');
    if (j.code !== 200) throw new Error('templates failed: ' + JSON.stringify(j).slice(0, 400));
    const items = j.data?.items || [];
    const id = opt('--id');
    const out = opt('--out');
    const selected = id ? items.filter((it) => it.ref?.templateId === id) : items;
    if (out) fs.writeFileSync(out, JSON.stringify(j.data, null, 2));
    if (flag('--json')) {
      console.log(JSON.stringify(selected, null, 2));
    } else {
      for (const it of selected) {
        const t = it.template || {};
        console.log(
          [
            it.ref?.kind || '',
            it.ref?.templateId ?? '',
            t.flowNodeType || '',
            t.name || '',
            'inputs:' + (t.inputs?.length ?? 0),
            'outputs:' + (t.outputs?.length ?? 0)
          ].join('\t')
        );
      }
    }
    return;
  }

  if (cmd === 'history') {
    const targetAppId = positional[0];
    if (!targetAppId) {
      throw new Error('usage: fg.mjs history <appId> [--pageSize N] [--offset N] [--json] [--out file]');
    }
    const { pageSize, offset } = readPaginationOpts();
    const result = await fetchChatHistories(targetAppId, { pageSize, offset });
    const out = opt('--out');
    if (out) fs.writeFileSync(out, JSON.stringify(result, null, 2));
    if (flag('--json')) console.log(JSON.stringify(result, null, 2));
    else console.log(formatHistoryText(result));
    return;
  }

  if (cmd === 'records') {
    const targetAppId = positional[0];
    if (!targetAppId) {
      throw new Error(
        'usage: fg.mjs records <appId> <chatId> [--latest] [--pageSize N] [--offset N] [--json] [--raw] [--out file]'
      );
    }
    let chatId = positional[1];
    if (!chatId && flag('--latest')) {
      const latest = await fetchChatHistories(targetAppId, { pageSize: 1, offset: 0 });
      chatId = latest.list[0]?.chatId;
      if (!chatId) throw new Error(`no chats found for app ${targetAppId}`);
    }
    if (!chatId) throw new Error('missing chatId (pass a chatId or --latest)');
    const { pageSize, offset } = readPaginationOpts();
    const result = await fetchChatRecords(targetAppId, chatId, { pageSize, offset });
    if (result.total === 0) {
      throw new Error(`no records found for chat ${chatId} (check appId/chatId)`);
    }
    const out = opt('--out');
    const normalized = { ...result };
    delete normalized.raw;
    if (out) fs.writeFileSync(out, JSON.stringify(flag('--raw') ? result.raw : normalized, null, 2));
    if (flag('--raw')) {
      console.log(JSON.stringify(result.raw, null, 2));
    } else if (flag('--json')) {
      console.log(JSON.stringify(normalized, null, 2));
    } else {
      console.log(formatRecordsText(result));
    }
    return;
  }

  const appId = positional[0];
  if (!appId) throw new Error('missing appId');

  const typeMap = { workflow: 'advanced' };
  const loadSpec = (p) => {
    if (!p) throw new Error('missing spec.json');
    const spec = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (spec.type && typeMap[spec.type]) spec.type = typeMap[spec.type];
    if (spec.edges) {
      spec.edges = spec.edges.map((e) =>
        Array.isArray(e) && e.length === 2 && typeof e[0] === 'string'
          ? {
              source: e[0],
              sourceHandle: `${e[0]}-source-right`,
              target: e[1],
              targetHandle: `${e[1]}-target-left`
            }
          : e
      );
    }
    return spec;
  };

  const summarize = (data) => ({
    appId: data._id || data.appId,
    name: data.name,
    type: data.type,
    publishedVersionId: data.publishedVersionId,
    nodes: (data.nodes || []).map((n) => ({
      nodeId: n.nodeId,
      flowNodeType: n.flowNodeType,
      name: n.name,
      inputs: (n.inputs || []).map((i) => i.key),
      outputs: (n.outputs || []).map((o) => o.id || o.key)
    })),
    edges: (data.edges || []).map((e) => `${e.source}->${e.target}`)
  });

  if (cmd === 'fork') {
    // fork <appId> <spec.json> [versionName]: create new app from detail + overrides
    const spec = loadSpec(positional[1]);
    const current = await fetchDetail(appId);
    const body = {
      ...spec,
      name: spec.name ?? current.name,
      type: spec.type ?? current.type,
      nodes: spec.nodes ?? current.nodes,
      edges: spec.edges ?? current.edges,
      chatConfig: spec.chatConfig ?? current.chatConfig,
      inheritPermission: spec.inheritPermission ?? current.inheritPermission ?? true,
      ...(spec.avatar !== undefined ? { avatar: spec.avatar } : { avatar: current.avatar }),
      ...(spec.intro !== undefined ? { intro: spec.intro } : { intro: current.intro }),
      ...(spec.parentId !== undefined ? { parentId: spec.parentId } : current.parentId ? { parentId: current.parentId } : {})
    };
    delete body.versionName;
    const j = await request('POST', '/api/core/app/create', { body });
    if (j.code !== 200) throw new Error('create failed: ' + JSON.stringify(j).slice(0, 1200));
    const created = j.data;
    const newId = typeof created === 'string' ? created : created?._id || created?.appId;
    if (!newId) throw new Error('create returned no appId: ' + JSON.stringify(j).slice(0, 400));
    const data = await fetchDetail(newId);
    if (flag('--json')) console.log(JSON.stringify(data, null, 2));
    else console.log(JSON.stringify({ ok: true, createdId: newId, sourceId: appId, ...summarize(data) }, null, 2));
    return;
  }

  if (cmd === 'del' || cmd === 'delete') {
    const j = await request('DELETE', `/api/core/app/del?appId=${encodeURIComponent(appId)}`);
    if (j.code !== 200) throw new Error('delete failed: ' + JSON.stringify(j).slice(0, 800));
    console.log(JSON.stringify({ ok: true, deleted: appId, data: j.data }, null, 2));
    return;
  }

  if (cmd === 'create') {
    const spec = loadSpec(positional[0]);
    const body = {
      name: spec.name,
      type: spec.type,
      inheritPermission: spec.inheritPermission ?? true,
      ...(spec.avatar !== undefined ? { avatar: spec.avatar } : {}),
      ...(spec.intro !== undefined ? { intro: spec.intro } : {}),
      ...(spec.parentId !== undefined ? { parentId: spec.parentId } : {}),
      ...(spec.nodes !== undefined ? { nodes: spec.nodes } : {}),
      ...(spec.edges !== undefined ? { edges: spec.edges } : {}),
      ...(spec.chatConfig !== undefined ? { chatConfig: spec.chatConfig } : {}),
      ...(spec.referenceSnapshots !== undefined ? { referenceSnapshots: spec.referenceSnapshots } : {}),
      ...(spec.templateId !== undefined ? { templateId: spec.templateId } : {})
    };
    const j = await request('POST', '/api/core/app/create', { body });
    if (j.code !== 200) throw new Error('create failed: ' + JSON.stringify(j).slice(0, 1200));
    const created = j.data;
    const newId = typeof created === 'string' ? created : created?._id || created?.appId;
    if (!newId) throw new Error('create returned no appId: ' + JSON.stringify(j).slice(0, 400));
    const data = await fetchDetail(newId);
    if (flag('--json')) console.log(JSON.stringify(data, null, 2));
    else console.log(JSON.stringify({ ok: true, createdId: newId, ...summarize(data) }, null, 2));
    return;
  }

  if (cmd === 'save') {
    const specPath = positional[1];
    const spec = loadSpec(specPath);
    const current = await fetchDetail(appId);
    const versionName = positional[2] || spec.versionName || `v-${new Date().toISOString().slice(0, 10)}`;
    const isPublish = !flag('--no-publish');
    const j = await request('POST', `/api/core/app/version/publish?appId=${encodeURIComponent(appId)}`, {
      body: {
        nodes: spec.nodes ?? current.nodes,
        edges: spec.edges ?? current.edges,
        chatConfig: spec.chatConfig ?? current.chatConfig,
        isPublish,
        versionName,
        returnWorkflow: true
      }
    });
    if (j.code !== 200) throw new Error('save failed: ' + JSON.stringify(j).slice(0, 1200));
    const data = await fetchDetail(appId);
    console.log(
      JSON.stringify(
        {
          ok: true,
          isPublish,
          versionName,
          publishVersionId: j.data?.publishVersionId,
          ...summarize(data)
        },
        null,
        2
      )
    );
    return;
  }

  if (cmd === 'detail') {
    const data = await fetchDetail(appId);
    const out = opt('--out');
    const text = JSON.stringify(data, null, 2);
    if (out) fs.writeFileSync(out, text);
    console.log(
      out
        ? JSON.stringify({ ok: true, out, bytes: text.length, name: data.name, type: data.type, publishedVersionId: data.publishedVersionId })
        : text
    );
    return;
  }

  if (cmd === 'publish') {
    const data = await fetchDetail(appId);
    const versionName = positional[1] || opt('--versionName') || `v-${new Date().toISOString().slice(0, 10)}`;
    const isPublish = !flag('--no-publish');
    const j = await request('POST', `/api/core/app/version/publish?appId=${encodeURIComponent(appId)}`, {
      body: {
        nodes: data.nodes,
        edges: data.edges,
        chatConfig: data.chatConfig,
        isPublish,
        versionName,
        returnWorkflow: true
      }
    });
    if (j.code !== 200) throw new Error('publish failed: ' + JSON.stringify(j).slice(0, 800));
    console.log(
      JSON.stringify(
        {
          code: j.code,
          isPublish,
          versionName,
          nodes: j.data?.workflow?.nodes?.length,
          edges: j.data?.workflow?.edges?.length,
          publishVersionId: j.data?.publishVersionId,
          publishedVersionId: j.data?.publishedVersionId,
          raw: flag('--json') ? j : undefined
        },
        null,
        2
      )
    );
    return;
  }

  if (cmd === 'chatTest') {
    const data = await fetchDetail(appId);
    let variables = {};
    if (opt('--vars')) variables = JSON.parse(opt('--vars'));
    const message = opt('--message') || 'test';
    const chatId = opt('--chatId') || `fg-${Date.now().toString(36)}`;
    const body = {
      appId,
      appName: data.name || 'test',
      chatId,
      nodes: nodesForChatTest(data.nodes),
      edges: data.edges,
      chatConfig: data.chatConfig || {},
      messages: [{ role: 'user', content: message }],
      variables,
      stream: true
    };
    const { res, text } = await request('POST', '/api/core/chat/chatTest', { body, raw: true });
    if (flag('--raw')) console.log(text);
    const parsed = parseChatSse(text);
    console.log(
      JSON.stringify(
        {
          httpStatus: res.status,
          answer: parsed.answer,
          variables: parsed.variables,
          nodes: flag('--nodes')
            ? parsed.nodes
            : parsed.nodes.map((n) => ({ moduleName: n?.moduleName, runningTime: n?.runningTime, output: n?.output })),
          rawPreview: res.ok ? undefined : text.slice(0, 800)
        },
        null,
        2
      )
    );
    return;
  }

  throw new Error('unknown command: ' + cmd);
};

export {
  loadSession,
  saveSession,
  baseOf,
  login,
  refresh,
  request,
  fetchDetail,
  fetchChatHistories,
  fetchChatRecords,
  normalizeChatRecord,
  formatHistoryText,
  formatRecordsText,
  nodesForChatTest,
  toolToStored
};

// 作为库被其他脚本 import 时不执行 CLI
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((e) => {
    console.error(e.message || e);
    process.exitCode = 1;
  });
}
