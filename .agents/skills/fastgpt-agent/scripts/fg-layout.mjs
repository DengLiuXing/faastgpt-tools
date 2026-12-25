#!/usr/bin/env node
/**
 * fg-layout.mjs — zero-dep layered (tree) auto layout for FastGPT workflow graphs.
 *
 * Why: node cards are up to 666px wide and up to ~1500px tall, so hand/fixed-step
 * positions overlap. This computes left-to-right columns by edge depth and stacks
 * nodes inside a column using conservative size estimates (overlap check included).
 *
 * Library:
 *   import { autoLayout } from './fg-layout.mjs';
 *   const stats = autoLayout({ nodes, edges });
 *   // mutates each node.position = { x, y }
 *
 * CLI (detail.json from `fg.mjs detail <appId> --out ...`, or a spec.json):
 *   node fg-layout.mjs <detail.json> [--out spec.json] [--gap-x 200] [--gap-y 80]
 *                      [--origin-x 300] [--origin-y -150] [--width 666]
 *   Then: fg.mjs save <appId> spec.json <versionName>
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const LAYOUT_DEFAULTS = {
  gapX: 200,
  gapY: 80,
  originX: 300,
  originY: -150,
  columnWidth: 666 // NodeCard default maxW
};

/**
 * Conservative height estimate (px) from flowNodeType and input count.
 * Measured in the real UI (2026-12-18): httpRequest468 11–14 inputs → 1472–1515px,
 * code 4–5 inputs → 976–996px, chatNode 11 inputs → 1510px, tools 20 inputs → 872px,
 * workflowStart 1 input → 464px, pluginInput 1–4 inputs → 239–335px,
 * pluginOutput 1–2 inputs → 237–328px. Every branch below stays >= those values.
 */
const HEIGHT_MODEL = {
  httpRequest468: [400, 120],
  code: [600, 120],
  chatNode: [300, 130],
  tools: [200, 60],
  workflowStart: [360, 200],
  pluginInput: [200, 60],
  pluginOutput: [200, 70]
};
export const estimateNodeHeight = (node) => {
  const inputs = (node.inputs || []).length;
  const [base, perInput] = HEIGHT_MODEL[node.flowNodeType] || [300, 100];
  return base + perInput * inputs;
};

/**
 * Layered layout: rank = longest path from a root; column x by cumulative width;
 * stack nodes inside a column top-down. Nodes without edges are roots.
 */
export const autoLayout = ({
  nodes,
  edges = [],
  gapX = LAYOUT_DEFAULTS.gapX,
  gapY = LAYOUT_DEFAULTS.gapY,
  originX = LAYOUT_DEFAULTS.originX,
  originY = LAYOUT_DEFAULTS.originY,
  columnWidth = LAYOUT_DEFAULTS.columnWidth
}) => {
  const n = nodes.length;
  const indexById = new Map(nodes.map((node, i) => [node.nodeId, i]));
  const adj = nodes.map(() => []);
  const seen = new Set();
  for (const e of edges) {
    const s = indexById.get(e.source);
    const t = indexById.get(e.target);
    if (s === undefined || t === undefined || s === t) continue;
    const key = `${s}>${t}`;
    if (seen.has(key)) continue;
    seen.add(key);
    adj[s].push(t);
  }

  // Longest-path ranks (Kahn). Remaining cyclic nodes go into one tail column.
  const indeg = adj.map(() => 0);
  adj.forEach((outs) => outs.forEach((t) => (indeg[t] += 1)));
  const rank = new Array(n).fill(0);
  const queue = [];
  for (let i = 0; i < n; i++) if (indeg[i] === 0) queue.push(i);
  let visitedCount = 0;
  while (queue.length) {
    const u = queue.shift();
    visitedCount += 1;
    for (const v of adj[u]) {
      rank[v] = Math.max(rank[v], rank[u] + 1);
      if (--indeg[v] === 0) queue.push(v);
    }
  }
  if (visitedCount < n) {
    const tail = Math.max(...rank) + 1;
    for (let i = 0; i < n; i++) if (indeg[i] > 0) rank[i] = tail;
  }

  // Columns + barycenter ordering (children ordered by mean parent order).
  const rankCount = Math.max(...rank, 0) + 1;
  const columns = Array.from({ length: rankCount }, () => []);
  for (let i = 0; i < n; i++) columns[rank[i]].push(i);

  const order = new Array(n).fill(0); // position within its column
  columns[0].forEach((i, k) => (order[i] = k));
  const parents = nodes.map(() => []);
  adj.forEach((outs, s) => outs.forEach((t) => parents[t].push(s)));
  for (let r = 1; r < rankCount; r++) {
    const col = columns[r];
    const bc = new Map();
    for (const i of col) {
      const ps = parents[i];
      bc.set(
        i,
        ps.length ? ps.reduce((sum, p) => sum + order[p], 0) / ps.length : Number.MAX_SAFE_INTEGER
      );
    }
    col.sort((a, b) => bc.get(a) - bc.get(b) || a - b);
    col.forEach((i, k) => (order[i] = k));
  }

  // Positions: top-aligned columns; chain nodes all share originY.
  let x = originX;
  for (let r = 0; r < rankCount; r++) {
    let y = originY;
    for (const i of columns[r]) {
      const node = nodes[i];
      node.position = { x, y };
      y += estimateNodeHeight(node) + gapY;
    }
    x += columnWidth + gapX;
  }

  // Estimated-rect overlap check (should always be empty by construction).
  const rects = nodes.map((node) => ({
    id: node.nodeId,
    left: node.position.x,
    right: node.position.x + columnWidth,
    top: node.position.y,
    bottom: node.position.y + estimateNodeHeight(node)
  }));
  const overlaps = [];
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i];
      const b = rects[j];
      if (a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom) {
        overlaps.push(`${a.id}<->${b.id}`);
      }
    }
  }

  return {
    columns: rankCount,
    order: nodes.map((node) => ({ id: node.nodeId, x: node.position.x, y: node.position.y })),
    overlaps
  };
};

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const opt = (name, dflt) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : dflt;
  };
  const input = args.find((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')));
  if (!input) {
    console.error(
      'usage: fg-layout.mjs <detail.json|spec.json> [--out spec.json] [--gap-x 200] [--gap-y 80] [--origin-x 300] [--origin-y -150] [--width 666]'
    );
    process.exit(1);
  }
  const data = JSON.parse(fs.readFileSync(input, 'utf8'));
  const nodes = data.nodes || [];
  const edges = data.edges || [];
  const stats = autoLayout({
    nodes,
    edges,
    gapX: Number(opt('--gap-x', LAYOUT_DEFAULTS.gapX)),
    gapY: Number(opt('--gap-y', LAYOUT_DEFAULTS.gapY)),
    originX: Number(opt('--origin-x', LAYOUT_DEFAULTS.originX)),
    originY: Number(opt('--origin-y', LAYOUT_DEFAULTS.originY)),
    columnWidth: Number(opt('--width', LAYOUT_DEFAULTS.columnWidth))
  });
  const out = opt('--out');
  if (out) {
    const spec = {
      name: data.name,
      type: data.type,
      nodes,
      edges,
      chatConfig: data.chatConfig
    };
    fs.writeFileSync(out, JSON.stringify(spec, null, 2));
  }
  console.log(JSON.stringify({ ok: stats.overlaps.length === 0, out: out || null, ...stats }, null, 2));
  if (stats.overlaps.length) process.exitCode = 1;
}
