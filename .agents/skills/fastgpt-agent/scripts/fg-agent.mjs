#!/usr/bin/env node
/**
 * fg-agent.mjs — FastGPT Agent V2（AppTypeEnum.chatAgent）创建 / 修改 / 表单读回。
 *
 * Agent V2 在界面上是「表单式 Agent」（AI 模型、提示词、工具、知识库、开场白……），
 * 不是工作流画布。服务端把它存成 workflowStart + agent 两个节点，本脚本负责
 * spec（表单形状）⇄ 存储形状的转换，调用方不需要写 nodes / edges。
 * 工作流 / 插件请继续用 fg.mjs create / save。
 *
 * Commands:
 *   fg-agent.mjs create <spec.json> [--json]
 *   fg-agent.mjs save   <appId> <spec.json> [versionName] [--no-publish] [--json]
 *   fg-agent.mjs form   <appId> [--json]
 *
 * create / save / form 只做 HTTP 读写，不调用任何模型。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { request, fetchDetail } from './fg.mjs';

const DEFAULT_AVATAR = 'core/app/type/agentFill';
const START_NODE_ID = 'workflowStartNodeId';
const AGENT_NODE_ID = '7BdojPlukIQw';

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const readJson = (p) => {
  let text;
  try {
    text = fs.readFileSync(p, 'utf8');
  } catch (e) {
    throw new Error(`cannot read spec ${p}: ${e.message}`);
  }
  let spec;
  try {
    spec = JSON.parse(text);
  } catch (e) {
    throw new Error(`spec ${p} is not valid JSON: ${e.message}`);
  }
  if (!isObj(spec)) throw new Error('spec must be a JSON object');
  return spec;
};

/* ------------------------------------------------------------------ */
/* aiSettings                                                          */
/* ------------------------------------------------------------------ */

// Agent V2 的运行时（AgentLoop 适配器）目前不读取这些字段；写入也不会生效，只提示不落库。
const AI_SETTING_IGNORED = {
  temperature: 'Agent V2 当前不读取 temperature',
  maxHistories: 'Agent V2 当前不读取 maxHistories',
  maxToken: 'Agent V2 当前不读取 maxToken',
  aiChatTopP: 'Agent V2 当前不读取 aiChatTopP',
  isResponseAnswerText: 'Agent V2 当前不读取 isResponseAnswerText'
};
const AI_SETTING_KEYS = [
  'modelId',
  'systemPrompt',
  'aiChatReasoning',
  'aiChatReasoningEffort',
  'useAgentSandbox',
  'sandboxEntrypoint'
];
const REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'];

const normalizeAiSettings = (input, warnings) => {
  if (input === undefined) return {};
  if (!isObj(input)) throw new Error('aiSettings must be an object');
  const out = {};
  for (const [key, value] of Object.entries(input)) {
    if (key in AI_SETTING_IGNORED) {
      warnings.push(`aiSettings.${key} ignored: ${AI_SETTING_IGNORED[key]}`);
      continue;
    }
    if (!AI_SETTING_KEYS.includes(key)) {
      throw new Error(`unknown aiSettings field "${key}" (supported: ${AI_SETTING_KEYS.join(', ')})`);
    }
    if (value === undefined) continue;
    if (key === 'modelId') {
      if (value === null || value === '') out.modelId = undefined;
      else if (typeof value !== 'string') throw new Error('aiSettings.modelId must be a string');
      else out.modelId = value;
    } else if (key === 'systemPrompt') {
      if (typeof value !== 'string') throw new Error('aiSettings.systemPrompt must be a string');
      out.systemPrompt = value;
    } else if (key === 'aiChatReasoning' || key === 'useAgentSandbox') {
      if (typeof value !== 'boolean') throw new Error(`aiSettings.${key} must be boolean`);
      out[key] = value;
    } else if (key === 'aiChatReasoningEffort') {
      if (value === null || value === '') out[key] = undefined;
      else if (!REASONING_EFFORTS.includes(value)) {
        throw new Error(`aiSettings.aiChatReasoningEffort must be one of ${REASONING_EFFORTS.join('|')}`);
      } else out[key] = value;
    } else if (key === 'sandboxEntrypoint') {
      if (value === null) out[key] = undefined;
      else if (typeof value !== 'string') throw new Error('aiSettings.sandboxEntrypoint must be a string');
      else out[key] = value.trim() || undefined;
    }
  }
  return out;
};

/* ------------------------------------------------------------------ */
/* dataset (agent_datasetParams)                                       */
/* ------------------------------------------------------------------ */

const DATASET_DEFAULTS = {
  searchMode: 'embedding',
  limit: 3000,
  similarity: 0.4,
  usingReRank: false,
  rerankWeight: 0.5,
  rerankCandidateNum: 100,
  datasetSearchUsingExtensionQuery: false,
  datasetSearchExtensionBg: '',
  authTmbId: false,
  datasets: []
};
const DATASET_NUMBER_KEYS = ['similarity', 'limit', 'embeddingWeight', 'rerankWeight', 'rerankCandidateNum'];
const DATASET_BOOL_KEYS = ['usingReRank', 'datasetSearchUsingExtensionQuery', 'authTmbId'];
const SEARCH_MODES = ['embedding', 'fullTextRecall', 'mixedRecall'];
const DATASET_KEYS = new Set([
  ...Object.keys(DATASET_DEFAULTS),
  'embeddingWeight',
  'rerankModelId',
  'rerankModel',
  'datasetSearchExtensionModelId',
  'datasetSearchExtensionModel',
  'collectionFilterMatch'
]);

// 只保留 spec 里显式给出的字段（存盘时再用 DATASET_DEFAULTS 补齐）。
const normalizeDataset = (input) => {
  if (input === undefined) return {};
  if (!isObj(input)) throw new Error('dataset must be an object');
  const out = {};
  for (const [key, value] of Object.entries(input)) {
    if (!DATASET_KEYS.has(key)) throw new Error(`unknown dataset field "${key}"`);
    if (value === undefined) continue;
    if (key === 'datasets') {
      if (!Array.isArray(value)) throw new Error('dataset.datasets must be an array');
      out.datasets = value.map((d, i) => {
        if (!isObj(d) || typeof d.datasetId !== 'string' || !d.datasetId) {
          throw new Error(`dataset.datasets[${i}] must be an object with a non-empty datasetId`);
        }
        return { ...d };
      });
    } else if (key === 'searchMode') {
      if (!SEARCH_MODES.includes(value)) throw new Error(`dataset.searchMode must be one of ${SEARCH_MODES.join('|')}`);
      out.searchMode = value;
    } else if (DATASET_NUMBER_KEYS.includes(key)) {
      if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`dataset.${key} must be a finite number`);
      out[key] = value;
    } else if (DATASET_BOOL_KEYS.includes(key)) {
      if (typeof value !== 'boolean') throw new Error(`dataset.${key} must be boolean`);
      out[key] = value;
    } else {
      out[key] = value;
    }
  }
  return out;
};

/* ------------------------------------------------------------------ */
/* tools (agent_selectedTools)                                         */
/* ------------------------------------------------------------------ */

const AGENT_GENERATED_DENY_RENDER_TYPES = new Set([
  'password',
  'selectLLMModel',
  'settingLLMModel',
  'hidden',
  'customVariable',
  'custom',
  'addInputParam',
  'selectApp',
  'selectSkill',
  'selectTool',
  'selectDataset',
  'selectDatasetParamsModal',
  'settingDatasetQuotePrompt',
  'datasetTagFilter',
  'off'
]);

// 与服务端 packages/global/core/app/formEdit/utils.ts canInputBeAgentGenerated 同规则。
const canInputBeAgentGenerated = (input) => {
  if (input.canAgentGenerated === false) return false;
  if (input.key === 'system_input_config' || input.key === 'system_forbid_stream') return false;
  if (!Array.isArray(input.renderTypeList)) return false;
  return !input.renderTypeList.some((t) => AGENT_GENERATED_DENY_RENDER_TYPES.has(t));
};
const selectedTypeOf = (input) => input.selectedType ?? input.renderTypeList?.[0];
const inputModeOf = (input) => (selectedTypeOf(input) === 'agentGenerated' ? 'agentGenerated' : 'manual');
// 新加工具时前端 initToolInputTypeByDefaultMode(forceDefaultMode) 的默认来源：
// 只有 defaultToAgentGenerated 或 userChatInput 默认 agentGenerated，其余可手填项默认 manual。
const previewInputMode = (input) => {
  const recommendsAgentGenerated =
    input.defaultToAgentGenerated === true ||
    (input.defaultToAgentGenerated !== false && input.key === 'userChatInput');
  if (recommendsAgentGenerated) return 'agentGenerated';
  const renderTypes = Array.isArray(input.renderTypeList) ? input.renderTypeList : [];
  return renderTypes.some((t) => t !== 'agentGenerated') ? 'manual' : 'agentGenerated';
};
const TOOL_INPUT_MODES = ['agentGenerated', 'manual'];
const TOOL_KEYS = ['id', 'name', 'avatar', 'version', 'source', 'metadataLocale', 'toolConfig', 'inputs', 'config'];
const isSystemToolId = (id) => id.startsWith('systemTool-') || id.startsWith('commercial-');

// 已水合的工具（detail 读回）→ 稀疏存盘形状，对应 serializeAgentTool。
const toolToStored = (tool) => {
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
    const agentGenerated = canInputBeAgentGenerated(input) && inputModeOf(input) === 'agentGenerated';
    if (!agentGenerated && input.value !== undefined) config[input.key] = input.value;
    if (canInputBeAgentGenerated(input)) inputs.push({ key: input.key, mode: inputModeOf(input) });
  }
  return { ...out, inputs, config };
};

const getToolPreview = async (id, source) => {
  const qs = new URLSearchParams({ appId: id, getLatestVersion: 'true', lang: 'zh-CN' });
  if (source) qs.set('source', source);
  const j = await request('GET', `/api/core/app/tool/getPreviewNode?${qs.toString()}`);
  if (j.code !== 200 || !j.data) {
    throw new Error(`tool preview failed for "${id}": ${JSON.stringify(j).slice(0, 500)}`);
  }
  return j.data;
};

// spec 里的工具条目 → 稀疏存盘形状。
//   - 字符串 "systemTool-x" 或 { id } 这种极简写法：查 getPreviewNode 补全定义；
//   - { id, name, inputs:[{key,mode}], config } 且 name/inputs/config 齐全：视为完整存盘对象，不查预览。
const resolveToolSpec = async (raw, warnings) => {
  const spec = typeof raw === 'string' ? { id: raw } : raw;
  if (!isObj(spec)) throw new Error('selectedTools entries must be a tool id string or an object');
  for (const key of Object.keys(spec)) {
    if (!TOOL_KEYS.includes(key)) throw new Error(`unknown selectedTools field "${key}"`);
  }
  if (typeof spec.id !== 'string' || !spec.id) throw new Error('selectedTools[].id must be a non-empty string');
  const rawConfig = spec.config ?? {};
  if (!isObj(rawConfig)) throw new Error(`tool ${spec.id}: config must be a plain object`);
  const rawInputs = spec.inputs;
  if (rawInputs !== undefined) {
    if (!Array.isArray(rawInputs)) throw new Error(`tool ${spec.id}: inputs must be an array of {key, mode}`);
    for (const item of rawInputs) {
      if (!isObj(item) || typeof item.key !== 'string' || !TOOL_INPUT_MODES.includes(item.mode)) {
        throw new Error(`tool ${spec.id}: inputs entries must be {key, mode:"agentGenerated"|"manual"}`);
      }
    }
  }

  // 完整存盘对象（例如 form 的输出直接回灌）：信任调用方，不查预览。
  if (spec.name !== undefined && rawInputs !== undefined && spec.config !== undefined) {
    const out = { id: spec.id };
    for (const k of ['name', 'avatar', 'version', 'source', 'metadataLocale', 'toolConfig']) {
      if (spec[k] !== undefined) out[k] = spec[k];
    }
    return { ...out, inputs: rawInputs.map((i) => ({ key: i.key, mode: i.mode })), config: { ...rawConfig } };
  }

  const pv = await getToolPreview(spec.id, spec.source);
  const id = pv.pluginId ?? spec.id;
  const pvInputs = Array.isArray(pv.inputs) ? pv.inputs : [];
  const candidates = pvInputs.filter(canInputBeAgentGenerated);
  const candMap = new Map(candidates.map((i) => [i.key, i]));

  const overrides = new Map();
  for (const item of rawInputs ?? []) {
    if (!candMap.has(item.key)) {
      throw new Error(
        `tool ${id}: input "${item.key}" is not agent-configurable (available: ${[...candMap.keys()].join(', ') || 'none'})`
      );
    }
    overrides.set(item.key, item.mode);
  }

  const inputs = candidates.map((i) => ({ key: i.key, mode: overrides.get(i.key) ?? previewInputMode(i) }));
  const modeByKey = new Map(inputs.map((i) => [i.key, i.mode]));
  const pvByKey = new Map(pvInputs.map((i) => [i.key, i]));
  const config = {};
  for (const [key, value] of Object.entries(rawConfig)) {
    if (value === undefined) continue;
    if (key === 'system_forbid_stream' || key === 'system_input_config' || (pv.flowNodeType === 'appModule' && key === 'history')) {
      warnings.push(`tool ${id}: config.${key} ignored (not storable tool config)`);
      continue;
    }
    const pvInput = pvByKey.get(key);
    if (!pvInput) {
      warnings.push(`tool ${id}: config.${key} ignored (no such tool input)`);
      continue;
    }
    const mode = modeByKey.get(key) ?? 'manual';
    if (mode === 'agentGenerated') {
      warnings.push(
        `tool ${id}: config.${key} ignored because it is agentGenerated; to pin a fixed value add inputs:[{key:"${key}",mode:"manual"}]`
      );
    } else {
      config[key] = value;
    }
  }
  for (const i of candidates) {
    if (modeByKey.get(i.key) === 'manual' && i.required === true && config[i.key] === undefined && i.defaultValue === undefined) {
      warnings.push(`tool ${id}: required manual input "${i.key}" has no value in config`);
    }
  }

  const out = { id };
  out.name = spec.name ?? pv.name;
  out.avatar = spec.avatar ?? pv.avatar;
  // 个人/团队插件不固化版本（version:'' = 跟随最新发布版），与 UI getNewToolPreviewNode 一致。
  out.version = spec.version ?? (isSystemToolId(id) ? (pv.version ?? '') : '');
  const source = spec.source ?? pv.source;
  if (source !== undefined) out.source = source;
  const metadataLocale = spec.metadataLocale ?? pv.metadataLocale;
  if (metadataLocale !== undefined) out.metadataLocale = metadataLocale;
  const toolConfig = spec.toolConfig ?? pv.toolConfig;
  if (toolConfig !== undefined) out.toolConfig = toolConfig;
  return { ...out, inputs, config };
};

/* ------------------------------------------------------------------ */
/* skills (skills input, only written when non-empty)                  */
/* ------------------------------------------------------------------ */

const normalizeSkills = (list) => {
  if (list === undefined) return [];
  if (!Array.isArray(list)) throw new Error('selectedAgentSkills must be an array');
  return list.map((s, i) => {
    if (!isObj(s) || typeof s.skillId !== 'string' || !s.skillId) {
      throw new Error(`selectedAgentSkills[${i}] must be an object with a non-empty skillId`);
    }
    return {
      skillId: s.skillId,
      ...(s.source ? { source: s.source } : {}),
      name: s.name ?? '',
      description: s.description ?? '',
      ...(s.avatar !== undefined ? { avatar: s.avatar } : {})
    };
  });
};

/* ------------------------------------------------------------------ */
/* form → storage                                                      */
/* ------------------------------------------------------------------ */

const hiddenInput = (key, valueType, value) => ({
  key,
  label: '',
  valueType,
  selectedType: 'hidden',
  renderTypeList: ['hidden'],
  ...(value !== undefined ? { value } : {})
});

const buildAgentWorkflow = async (form, warnings) => {
  const ai = form.aiSettings ?? {};

  const tools = [];
  for (const raw of form.selectedTools ?? []) tools.push(await resolveToolSpec(raw, warnings));
  const dataset = { ...DATASET_DEFAULTS, ...normalizeDataset(form.dataset) };
  const skills = normalizeSkills(form.selectedAgentSkills);
  // 回写解析结果，读回核对时拿的就是将要存盘的形状。
  form.selectedTools = tools;
  form.dataset = dataset;
  form.selectedAgentSkills = skills;

  const startNode = {
    flowNodeType: 'workflowStart',
    avatar: 'core/workflow/template/workflowStart',
    name: '流程开始',
    intro: '',
    nodeId: START_NODE_ID,
    inputs: [
      {
        key: 'userChatInput',
        label: 'workflow:user_question',
        valueType: 'string',
        required: true,
        selectedType: 'reference',
        renderTypeList: ['agentGenerated', 'reference', 'textarea'],
        toolDescription: 'workflow:user_question',
        defaultToAgentGenerated: true
      }
    ],
    outputs: [
      {
        id: 'userChatInput',
        key: 'userChatInput',
        type: 'static',
        valueType: 'string',
        label: 'common:core.module.input.label.user question'
      },
      {
        id: 'userFiles',
        key: 'userFiles',
        type: 'static',
        valueType: 'arrayString',
        label: 'app:workflow.user_file_input',
        description: 'app:workflow.user_file_input_desc'
      }
    ],
    position: { x: 558.4082376415505, y: 123.72387429194112 }
  };

  const inputs = [];
  inputs.push({
    key: 'modelId',
    label: 'AI 模型',
    valueType: 'string',
    selectedType: 'settingLLMModel',
    renderTypeList: ['settingLLMModel'],
    ...(ai.modelId ? { value: ai.modelId } : {})
  });
  inputs.push({
    key: 'systemPrompt',
    label: '提示词',
    valueType: 'string',
    selectedType: 'textarea',
    renderTypeList: ['agentGenerated', 'textarea', 'reference'],
    ...(ai.systemPrompt !== undefined ? { value: ai.systemPrompt } : {})
  });
  inputs.push({
    key: 'fileUrlList',
    label: 'app:workflow.user_file_input',
    valueType: 'arrayString',
    selectedType: 'reference',
    renderTypeList: ['agentGenerated', 'reference', 'JSONEditor'],
    value: [[START_NODE_ID, 'userFiles']],
    debugLabel: 'app:workflow.user_file_input',
    description: 'app:workflow.user_file_input_desc',
    defaultToAgentGenerated: true
  });
  inputs.push(
    hiddenInput('aiChatVision', 'boolean', true),
    hiddenInput('aiChatAudio', 'boolean', true),
    hiddenInput('aiChatVideo', 'boolean', true),
    hiddenInput('aiChatExtractFiles', 'boolean', true),
    hiddenInput('aiChatReasoning', 'boolean', ai.aiChatReasoning ?? true),
    hiddenInput('aiChatReasoningEffort', 'string', ai.aiChatReasoningEffort)
  );
  inputs.push({
    key: 'userChatInput',
    label: 'common:core.module.input.label.user question',
    valueType: 'string',
    required: true,
    selectedType: 'reference',
    renderTypeList: ['agentGenerated', 'reference', 'textarea'],
    value: [START_NODE_ID, 'userChatInput'],
    toolDescription: 'common:core.module.input.label.user question'
  });
  inputs.push(
    hiddenInput('agent_selectedTools', 'arrayObject', tools),
    hiddenInput('agent_datasetParams', 'object', dataset),
    hiddenInput('useAgentSandbox', 'boolean', ai.useAgentSandbox ?? false),
    hiddenInput('sandboxEntrypoint', 'string', ai.sandboxEntrypoint)
  );
  if (skills.length > 0) inputs.push(hiddenInput('skills', 'arrayObject', skills));

  const agentNode = {
    flowNodeType: 'agent',
    avatar: 'core/workflow/template/agent',
    name: 'Agent',
    intro: '关联所需工具及技能，可实现 AI 自主调用与规划',
    showStatus: true,
    version: '4.17.0',
    nodeId: AGENT_NODE_ID,
    inputs,
    outputs: [
      {
        id: 'answerText',
        key: 'answerText',
        type: 'static',
        valueType: 'string',
        label: 'common:core.module.output.label.Ai response content',
        description: 'common:core.module.output.description.Ai response content'
      },
      { id: 'system_error_text', key: 'system_error_text', type: 'error', valueType: 'string', label: 'workflow:error_text' }
    ],
    position: { x: 1106.3238387960757, y: -350.6030674683474 }
  };

  return {
    nodes: [startNode, agentNode],
    edges: [
      {
        source: START_NODE_ID,
        sourceHandle: `${START_NODE_ID}-source-right`,
        target: AGENT_NODE_ID,
        targetHandle: `${AGENT_NODE_ID}-target-left`
      }
    ],
    chatConfig: isObj(form.chatConfig) ? form.chatConfig : {}
  };
};

/* ------------------------------------------------------------------ */
/* storage → form                                                      */
/* ------------------------------------------------------------------ */

const defaultFileSelectConfig = {
  maxFiles: 10,
  canSelectFile: true,
  canSelectImg: false,
  canSelectVideo: false,
  canSelectAudio: false,
  canSelectCustomFileExtension: false,
  customFileExtensionList: []
};

// 对应前端 getAppChatConfig + ChatAgent/index.tsx 的本地默认（fileSelectConfig 缺省时可上传文件）。
const normalizeChatConfig = (cc) => {
  const raw = isObj(cc) ? cc : {};
  const rawWelcome = isObj(raw.welcomeConfig) ? raw.welcomeConfig : {};
  const welcomeText = rawWelcome.welcomeText ?? raw.welcomeText;
  const welcomeConfig = {};
  if (welcomeText !== undefined) welcomeConfig.welcomeText = welcomeText;
  if (rawWelcome.welcomeQuestions !== undefined) welcomeConfig.welcomeQuestions = rawWelcome.welcomeQuestions;
  const out = {
    variables: [],
    autoExecute: { open: false, defaultPrompt: '' },
    questionGuide: { open: false, customPrompt: '' },
    ttsConfig: { type: 'web' },
    whisperConfig: { open: false, autoSend: false, autoTTSResponse: false },
    chatInputGuide: { open: false, customUrl: '' },
    fileSelectConfig: defaultFileSelectConfig,
    entryPoints: [],
    ...raw,
    variables: Array.isArray(raw.variables) ? raw.variables : [],
    welcomeConfig
  };
  if (welcomeText !== undefined) out.welcomeText = welcomeText;
  else delete out.welcomeText;
  return out;
};

// detail（草稿）→ spec 形状的 Agent 表单；可直接作为 save 的输入。
const agentFormFromDetail = (detail) => {
  if (!detail || detail.type !== 'chatAgent') {
    throw new Error(`app ${detail?._id} is type "${detail?.type}", not chatAgent (Agent V2); workflow apps use fg.mjs`);
  }
  const node = (detail.nodes ?? []).find((n) => n.flowNodeType === 'agent');
  if (!node) throw new Error('detail has no agent node');
  const map = new Map((node.inputs ?? []).map((i) => [i.key, i.value]));

  const aiSettings = {};
  const modelId = map.get('modelId') ?? map.get('model');
  if (modelId !== undefined) aiSettings.modelId = modelId;
  if (map.get('systemPrompt') !== undefined) aiSettings.systemPrompt = map.get('systemPrompt');
  aiSettings.aiChatReasoning = map.get('aiChatReasoning') ?? true;
  if (map.get('aiChatReasoningEffort') !== undefined) aiSettings.aiChatReasoningEffort = map.get('aiChatReasoningEffort');
  aiSettings.useAgentSandbox = map.get('useAgentSandbox') ?? false;
  if (map.get('sandboxEntrypoint') !== undefined) aiSettings.sandboxEntrypoint = map.get('sandboxEntrypoint');
  if (map.get('temperature') !== undefined) aiSettings.temperature = map.get('temperature');
  if (map.get('history') !== undefined) aiSettings.maxHistories = map.get('history');

  const rawDataset = isObj(map.get('agent_datasetParams')) ? map.get('agent_datasetParams') : {};
  const dataset = { ...DATASET_DEFAULTS, ...rawDataset, datasets: Array.isArray(rawDataset.datasets) ? rawDataset.datasets : [] };

  const rawTools = map.get('agent_selectedTools');
  const selectedTools = Array.isArray(rawTools) ? rawTools.map(toolToStored) : [];

  const rawSkills = map.get('skills');
  const selectedAgentSkills = Array.isArray(rawSkills)
    ? rawSkills.map((s) => ({
        skillId: s.skillId,
        ...(s.source ? { source: s.source } : {}),
        name: s.name ?? '',
        description: s.description ?? '',
        ...(s.avatar !== undefined ? { avatar: s.avatar } : {})
      }))
    : [];

  const form = {
    name: detail.name,
    avatar: detail.avatar ?? '',
    intro: detail.intro ?? '',
    type: 'chatAgent',
    aiSettings,
    dataset,
    selectedTools,
    selectedAgentSkills,
    chatConfig: normalizeChatConfig(detail.chatConfig)
  };
  return form;
};

/* ------------------------------------------------------------------ */
/* spec merge                                                          */
/* ------------------------------------------------------------------ */

const CREATE_KEYS = ['name', 'type', 'avatar', 'intro', 'aiSettings', 'selectedTools', 'dataset', 'selectedAgentSkills', 'chatConfig', 'inheritPermission', 'parentId'];
const SAVE_KEYS = ['name', 'type', 'avatar', 'intro', 'aiSettings', 'selectedTools', 'dataset', 'selectedAgentSkills', 'chatConfig', 'versionName'];

// 把 spec 叠加到 form 上（create 时 form 是空表单；save 时是当前草稿的表单，局部覆盖）。
const applySpec = (form, spec, mode, warnings) => {
  const allowed = mode === 'create' ? CREATE_KEYS : SAVE_KEYS;
  for (const key of Object.keys(spec)) {
    if (!allowed.includes(key)) throw new Error(`unknown spec field "${key}" (allowed: ${allowed.join(', ')})`);
  }
  if (spec.type !== undefined && spec.type !== 'chatAgent') {
    throw new Error(`fg-agent.mjs only handles type "chatAgent" (Agent V2); got "${spec.type}" — use fg.mjs create for workflow/plugin apps`);
  }
  if (mode === 'create') {
    if (typeof spec.name !== 'string' || !spec.name.trim()) throw new Error('spec.name is required (non-empty string)');
    form.name = spec.name.trim();
  } else if (spec.name !== undefined) {
    if (typeof spec.name !== 'string' || !spec.name.trim()) throw new Error('spec.name must be a non-empty string');
    form.name = spec.name.trim();
  }
  if (spec.avatar !== undefined) {
    if (typeof spec.avatar !== 'string' || !spec.avatar) throw new Error('spec.avatar must be a non-empty string');
    form.avatar = spec.avatar;
  }
  if (spec.intro !== undefined) {
    if (typeof spec.intro !== 'string') throw new Error('spec.intro must be a string');
    form.intro = spec.intro;
  }

  if (spec.aiSettings !== undefined) {
    const norm = normalizeAiSettings(spec.aiSettings, warnings);
    form.aiSettings = { ...(form.aiSettings ?? {}) };
    for (const [k, v] of Object.entries(norm)) {
      if (v === undefined) delete form.aiSettings[k];
      else form.aiSettings[k] = v;
    }
  }

  if (spec.selectedTools !== undefined) {
    if (!Array.isArray(spec.selectedTools)) throw new Error('selectedTools must be an array');
    form.selectedTools = spec.selectedTools.map((t) => (typeof t === 'string' ? { id: t } : isObj(t) ? { ...t } : t));
  }
  if (spec.dataset !== undefined) {
    form.dataset = { ...(form.dataset ?? DATASET_DEFAULTS), ...normalizeDataset(spec.dataset) };
  }
  if (spec.selectedAgentSkills !== undefined) {
    form.selectedAgentSkills = normalizeSkills(spec.selectedAgentSkills);
  }
  if (spec.chatConfig !== undefined) {
    if (!isObj(spec.chatConfig)) throw new Error('chatConfig must be an object');
    const next = { ...(form.chatConfig ?? {}), ...spec.chatConfig };
    // 与编辑器 updateWelcomeText 一致：welcomeText 与 welcomeConfig.welcomeText 双写，
    // 否则运行时 getAppChatConfig 会优先读到旧的 welcomeConfig.welcomeText。
    const wc = isObj(next.welcomeConfig) ? { ...next.welcomeConfig } : {};
    if (spec.chatConfig.welcomeText !== undefined && spec.chatConfig.welcomeConfig?.welcomeText === undefined) {
      wc.welcomeText = spec.chatConfig.welcomeText;
    }
    if (spec.chatConfig.welcomeConfig?.welcomeText !== undefined && spec.chatConfig.welcomeText === undefined) {
      next.welcomeText = spec.chatConfig.welcomeConfig.welcomeText;
    }
    if (wc.welcomeText !== undefined) next.welcomeConfig = wc;
    form.chatConfig = next;
  }
  return form;
};

/* ------------------------------------------------------------------ */
/* readback comparison                                                 */
/* ------------------------------------------------------------------ */

const stableStringify = (v) => {
  if (v === undefined) return 'undefined';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  return `{${Object.keys(v)
    .sort()
    .filter((k) => v[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`)
    .join(',')}}`;
};
const deepEqual = (a, b) => stableStringify(a) === stableStringify(b);

// 读回后的表单（expected 为按 spec 构建出的表单）逐项核对，返回不一致描述列表。
const compareForms = (expected, actual) => {
  const mismatches = [];
  const ea = expected.aiSettings ?? {};
  const aa = actual.aiSettings ?? {};
  if (!aa.modelId) mismatches.push('aiSettings.modelId is empty after readback');
  else if (ea.modelId && aa.modelId !== ea.modelId) mismatches.push(`aiSettings.modelId: expected ${ea.modelId}, got ${aa.modelId}`);
  if ((ea.systemPrompt ?? '') !== (aa.systemPrompt ?? '')) mismatches.push('aiSettings.systemPrompt differs after readback');
  if ((ea.aiChatReasoning ?? true) !== (aa.aiChatReasoning ?? true)) mismatches.push('aiSettings.aiChatReasoning differs after readback');
  if ((ea.aiChatReasoningEffort ?? undefined) !== (aa.aiChatReasoningEffort ?? undefined)) mismatches.push('aiSettings.aiChatReasoningEffort differs after readback');
  if ((ea.useAgentSandbox ?? false) !== (aa.useAgentSandbox ?? false)) mismatches.push('aiSettings.useAgentSandbox differs after readback');
  if ((ea.sandboxEntrypoint ?? undefined) !== (aa.sandboxEntrypoint ?? undefined)) mismatches.push('aiSettings.sandboxEntrypoint differs after readback');

  const projectTools = (list) => (list ?? []).map((t) => ({ id: t.id, inputs: t.inputs ?? [], config: t.config ?? {} }));
  const et = projectTools(expected.selectedTools);
  const at = projectTools(actual.selectedTools);
  if (!deepEqual(et, at)) mismatches.push(`selectedTools differ after readback: expected ${JSON.stringify(et)}, got ${JSON.stringify(at)}`);

  for (const k of [...Object.keys(DATASET_DEFAULTS), 'embeddingWeight', 'rerankModelId', 'rerankModel', 'datasetSearchExtensionModelId', 'datasetSearchExtensionModel', 'collectionFilterMatch']) {
    if (k === 'datasets') continue; // 服务端会补全知识库名称/头像/向量模型，下面只比对 datasetId
    const ev = expected.dataset?.[k];
    if (ev === undefined) continue;
    const av = actual.dataset?.[k] ?? DATASET_DEFAULTS[k];
    if (!deepEqual(ev, av)) mismatches.push(`dataset.${k} differs after readback: expected ${JSON.stringify(ev)}, got ${JSON.stringify(av)}`);
  }
  const idsOf = (f) => (f.dataset?.datasets ?? []).map((d) => d.datasetId);
  if (!deepEqual(idsOf(expected), idsOf(actual))) mismatches.push(`dataset ids differ after readback: expected ${JSON.stringify(idsOf(expected))}, got ${JSON.stringify(idsOf(actual))}`);

  const skillIds = (f) => (f.selectedAgentSkills ?? []).map((s) => s.skillId);
  if (!deepEqual(skillIds(expected), skillIds(actual))) mismatches.push(`selectedAgentSkills differ after readback: expected ${JSON.stringify(skillIds(expected))}, got ${JSON.stringify(skillIds(actual))}`);

  const ec = normalizeChatConfig(expected.chatConfig);
  const ac = normalizeChatConfig(actual.chatConfig);
  if (!deepEqual(ec, ac)) mismatches.push(`chatConfig differs after readback: expected ${stableStringify(ec)}, got ${stableStringify(ac)}`);

  return mismatches;
};

/* ------------------------------------------------------------------ */
/* commands                                                            */
/* ------------------------------------------------------------------ */

const emptyForm = () => ({
  name: '',
  avatar: DEFAULT_AVATAR,
  intro: '',
  type: 'chatAgent',
  aiSettings: {},
  dataset: { ...DATASET_DEFAULTS, datasets: [] },
  selectedTools: [],
  selectedAgentSkills: [],
  chatConfig: {}
});

const cmdCreate = async (specPath, { json }) => {
  const spec = readJson(specPath);
  const warnings = [];
  const form = emptyForm();
  applySpec(form, spec, 'create', warnings);
  const { nodes, edges, chatConfig } = await buildAgentWorkflow(form, warnings);

  const body = {
    name: form.name,
    type: 'chatAgent',
    avatar: form.avatar,
    intro: form.intro,
    nodes,
    edges,
    chatConfig,
    inheritPermission: spec.inheritPermission ?? true,
    ...(spec.parentId ? { parentId: spec.parentId } : {})
  };
  const j = await request('POST', '/api/core/app/create', { body });
  if (j.code !== 200) throw new Error('create failed: ' + JSON.stringify(j).slice(0, 1200));
  const appId = typeof j.data === 'string' ? j.data : j.data?._id || j.data?.appId;
  if (!appId) throw new Error('create returned no appId: ' + JSON.stringify(j).slice(0, 400));

  let detail;
  try {
    detail = await fetchDetail(appId);
  } catch (e) {
    throw new Error(`app ${appId} was created, but detail readback failed: ${e.message}`);
  }
  const actual = agentFormFromDetail(detail);
  const mismatches = compareForms(form, actual);
  if (detail.name !== form.name) mismatches.push(`name is "${detail.name}", expected "${form.name}"`);
  if ((detail.avatar ?? '') !== form.avatar) mismatches.push(`avatar is "${detail.avatar}", expected "${form.avatar}"`);
  if ((detail.intro ?? '') !== form.intro) mismatches.push('intro differs after readback');
  if (json) {
    console.log(JSON.stringify(detail, null, 2));
  } else {
    console.log(
      JSON.stringify(
        {
          ok: mismatches.length === 0,
          appId,
          name: detail.name,
          type: detail.type,
          avatar: detail.avatar,
          intro: detail.intro,
          publishedVersionId: detail.publishedVersionId,
          warnings,
          mismatches
        },
        null,
        2
      )
    );
  }
  if (mismatches.length) process.exitCode = 1;
};

const cmdSave = async (appId, specPath, versionNameArg, { json, noPublish }) => {
  const spec = readJson(specPath);
  const warnings = [];
  const current = await fetchDetail(appId);
  const currentForm = agentFormFromDetail(current);
  const form = applySpec(JSON.parse(JSON.stringify(currentForm)), spec, 'save', warnings);
  const { nodes, edges, chatConfig } = await buildAgentWorkflow(form, warnings);

  const versionName = versionNameArg || spec.versionName || `v-${new Date().toISOString().slice(0, 10)}`;
  const isPublish = !noPublish;
  const j = await request('POST', `/api/core/app/version/publish?appId=${encodeURIComponent(appId)}`, {
    body: { nodes, edges, chatConfig, isPublish, versionName, returnWorkflow: true }
  });
  if (j.code !== 200) throw new Error('save failed: ' + JSON.stringify(j).slice(0, 1200));

  const meta = {};
  if (spec.name !== undefined) meta.name = spec.name.trim();
  if (spec.avatar !== undefined) meta.avatar = spec.avatar;
  if (spec.intro !== undefined) meta.intro = spec.intro;
  if (Object.keys(meta).length > 0) {
    const u = await request('POST', `/api/core/app/update?appId=${encodeURIComponent(appId)}`, { body: meta });
    if (u.code !== 200) {
      throw new Error(`version "${versionName}" was saved, but app metadata update failed: ` + JSON.stringify(u).slice(0, 600));
    }
  }

  const detail = await fetchDetail(appId);
  const mismatches = compareForms(form, agentFormFromDetail(detail));
  if (detail.name !== form.name) mismatches.push(`name is "${detail.name}", expected "${form.name}"`);
  if ((detail.avatar ?? '') !== form.avatar) mismatches.push(`avatar is "${detail.avatar}", expected "${form.avatar}"`);
  if ((detail.intro ?? '') !== form.intro) mismatches.push('intro differs after readback');
  let latest;
  const vl = await request('POST', '/api/core/app/version/list?pageSize=1', { body: { appId } });
  if (vl.code === 200) {
    latest = vl.data?.list?.[0];
    if (!latest) mismatches.push('version list is empty after save');
    else {
      if (latest.versionName !== versionName) mismatches.push(`latest versionName is "${latest.versionName}", expected "${versionName}"`);
      if (Boolean(latest.isPublish) !== isPublish) mismatches.push(`latest version isPublish is ${Boolean(latest.isPublish)}, expected ${isPublish}`);
    }
  } else {
    mismatches.push('version list readback failed: ' + JSON.stringify(vl).slice(0, 300));
  }
  if (isPublish) {
    if (latest && detail.publishedVersionId !== latest._id) {
      mismatches.push(`publishedVersionId ${detail.publishedVersionId} != latest version ${latest._id}`);
    }
  } else if (detail.publishedVersionId !== current.publishedVersionId) {
    mismatches.push('publishedVersionId changed under --no-publish');
  }

  if (json) {
    console.log(JSON.stringify(detail, null, 2));
  } else {
    console.log(
      JSON.stringify(
        {
          ok: mismatches.length === 0,
          appId,
          name: detail.name,
          isPublish,
          versionName,
          versionId: latest?._id,
          publishedVersionId: detail.publishedVersionId,
          warnings,
          mismatches
        },
        null,
        2
      )
    );
  }
  if (mismatches.length) process.exitCode = 1;
};

const cmdForm = async (appId) => {
  const detail = await fetchDetail(appId);
  console.log(JSON.stringify(agentFormFromDetail(detail), null, 2));
};

const usage = () => {
  console.log(
    [
      'usage:',
      '  fg-agent.mjs create <spec.json> [--json]',
      '  fg-agent.mjs save   <appId> <spec.json> [versionName] [--no-publish] [--json]',
      '  fg-agent.mjs form   <appId> [--json]',
      '',
      'Agent V2 (chatAgent) form spec: { name, avatar?, intro?, aiSettings?, selectedTools?, dataset?, selectedAgentSkills?, chatConfig?, inheritPermission?, parentId? }',
      'save 的 spec 是局部覆盖：只改给出的字段；--json 输出完整 detail；form 输出可直接回灌的 spec 形状表单。'
    ].join('\n')
  );
};

const main = async () => {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const flags = new Set(argv.filter((a) => a.startsWith('--')));
  const pos = argv.slice(1).filter((a) => !a.startsWith('--'));

  if (!cmd || cmd === 'help' || flags.has('--help')) return usage();
  if (cmd === 'create') {
    if (!pos[0]) throw new Error('missing spec.json');
    return cmdCreate(pos[0], { json: flags.has('--json') });
  }
  if (cmd === 'save') {
    if (!pos[0] || !pos[1]) throw new Error('usage: save <appId> <spec.json> [versionName] [--no-publish]');
    return cmdSave(pos[0], pos[1], pos[2], { json: flags.has('--json'), noPublish: flags.has('--no-publish') });
  }
  if (cmd === 'form') {
    if (!pos[0]) throw new Error('missing appId');
    return cmdForm(pos[0]);
  }
  throw new Error('unknown command: ' + cmd);
};

export { buildAgentWorkflow, agentFormFromDetail, normalizeChatConfig, resolveToolSpec, toolToStored, compareForms };

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((e) => {
    console.error(e.message || e);
    process.exitCode = 1;
  });
}
