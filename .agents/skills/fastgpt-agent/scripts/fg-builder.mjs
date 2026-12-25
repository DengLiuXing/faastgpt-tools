#!/usr/bin/env node
/**
 * fg-builder.mjs — zero-dep helper: turn fg.mjs `detail` output into editable
 * spec.json for `fg.mjs create` / `fg.mjs save` / `fg.mjs fork`, without hand-writing
 * complete FastGPT node objects.
 *
 * Usage:
 *   node fg-builder.mjs <detail.json> <template-full.json> --out spec.json
 *     --type plugin|advanced|chatAgent
 *     --keep pluginInput,pluginOutput   keep these existing nodes, place new ones between
 *     --new <new-node-spec.json>
 *   `--new` JSON: { nodeId?, flowNodeType, name?, inputs?, outputs?, code?, position? }
 *   Output spec.json: { name, type, nodes, edges } ready for `fg.mjs create/save/fork`.
 */
import fs from 'node:fs';
import { autoLayout } from './fg-layout.mjs';

const args = process.argv.slice(2);
const positional = args.filter((a, i) => !a.startsWith('--') && !(args[i - 1]?.startsWith('--')));
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const flag = (n) => args.includes(n);

const [detailFile, tplFile] = positional;
if (!detailFile || !tplFile) {
  console.error('usage: fg-builder.mjs <detail.json> <template-full.json> --out spec.json [--type plugin|advanced] [--keep a,b] [--new nodes.json] [--name N]');
  process.exit(1);
}
const detail = JSON.parse(fs.readFileSync(detailFile, 'utf8'));
const tplAll = JSON.parse(fs.readFileSync(tplFile, 'utf8'));
const items = tplAll.items || tplAll.data?.items || tplAll;
const templateById = (id) => {
  const it = items.find((x) => x.ref?.templateId === id);
  if (!it) throw new Error('template not found: ' + id);
  return JSON.parse(JSON.stringify(it.template));
};

const keepIds = new Set((opt('--keep', '') || '').split(',').map((s) => s.trim()).filter(Boolean));
const newSpecs = opt('--new') ? JSON.parse(fs.readFileSync(opt('--new'), 'utf8')) : [];
const newList = Array.isArray(newSpecs) ? newSpecs : [newSpecs];

const kept = (detail.nodes || []).filter((n) => keepIds.has(n.nodeId));
const oldEdges = (detail.edges || []).filter(
  (e) => keepIds.has(e.source) && keepIds.has(e.target)
);

const edge = (source, target) => ({
  source,
  sourceHandle: `${source}-source-right`,
  target,
  targetHandle: `${target}-target-left`
});

let x = 600, y = -150;
const newNodes = newList.map((s) => {
    const id = s.templateId || s.flowNodeType;
    const it = items.find((x) => x.ref?.templateId === id && (x.template?.flowNodeType === s.flowNodeType || !s.flowNodeType));
    if (!it) throw new Error('template not found: ' + id);
    const node = JSON.parse(JSON.stringify(it.template));
  node.nodeId = s.nodeId || node.nodeId || `${s.flowNodeType}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  if (s.name) node.name = s.name;
  if (s.position) node.position = s.position;
  else node.position = { x: (x += 480), y: (y += 60) };
  const inByKey = Object.fromEntries((node.inputs || []).map((i) => [i.key, i]));
  for (const [k, v] of Object.entries(s.inputs || {})) {
    if (!inByKey[k]) throw new Error(`template ${s.flowNodeType} has no input key ${k}`);
    Object.assign(inByKey[k], v);
  }
  const outByKey = {};
  for (const o of node.outputs || []) {
    if (o.key) outByKey[o.key] = o;
    if (o.id) outByKey[o.id] = o;
  }
  for (const [k, v] of Object.entries(s.outputs || {})) {
    if (!outByKey[k]) throw new Error(`template ${s.flowNodeType} has no output key ${k}`);
    Object.assign(outByKey[k], v);
  }
  return node;
});

const nodes = [...kept, ...newNodes];
// wire: kept input(s) -> new chain -> kept output(s)
let edges = [...oldEdges];
if (keepIds.size === 0) {
  for (let i = 0; i + 1 < newNodes.length; i++) edges.push(edge(newNodes[i].nodeId, newNodes[i + 1].nodeId));
} else {
  const starts = nodes.filter((n) => n.nodeId === 'pluginInput' || n.nodeId === 'workflowStart' || (keepIds.has(n.nodeId) && !(detail.edges || []).some((e) => keepIds.has(e.target) && e.target === n.nodeId)));
  const ends = nodes.filter((n) => n.nodeId === 'pluginOutput' || (keepIds.has(n.nodeId) && !(detail.edges || []).some((e) => keepIds.has(e.source) && e.source === n.nodeId)));
  const start = starts[0], end = ends[0];
  if (start && newNodes.length) edges.push(edge(start.nodeId, newNodes[0].nodeId));
  for (let i = 0; i + 1 < newNodes.length; i++) edges.push(edge(newNodes[i].nodeId, newNodes[i + 1].nodeId));
  if (end && newNodes.length) edges.push(edge(newNodes[newNodes.length - 1].nodeId, end.nodeId));
}

const spec = {
  name: opt('--name', detail.name),
  type: opt('--type', detail.type),
  nodes,
  edges,
  chatConfig: detail.chatConfig || { variables: [], entryPoints: [] }
};
// Overlap-free layered layout (ws/node heights exceed the old 480px fixed step).
const layout = flag('--no-layout') ? { overlaps: [] } : autoLayout({ nodes, edges });
if (layout.overlaps?.length) throw new Error('layout overlap: ' + layout.overlaps.join(', '));
if (args.includes('--no-layout')) {
  let lx = 600, ly = -150;
  newList.forEach((s, i) => { if (!s.position) Object.assign(newNodes[i].position, { x: (lx += 480), y: (ly += 60) }); });
}
const out = opt('--out', 'spec.json');
fs.writeFileSync(out, JSON.stringify(spec, null, 2));
console.log(JSON.stringify({ ok: true, out, columns: layout.columns, nodes: nodes.map((n) => ({ id: n.nodeId, position: n.position })), edges: edges.map((e) => `${e.source}->${e.target}`) }, null, 2));
