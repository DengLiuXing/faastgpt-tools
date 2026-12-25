#!/usr/bin/env node
/**
 * kb.mjs — FastGPT 知识库 CLI（零新依赖，Node >= 18 内置 fetch）。
 * 与 fg.mjs 同目录：认证、会话自动续期、baseUrl 全部复用 fg.mjs。
 * 知识库处理（批量导入 + 检索实测）是建应用流程的一环，见 SKILL.md。
 *
 * 用法:
 *   kb.mjs list   [--key text] [--json]
 *   kb.mjs create <name> [--intro text] [--vector-model id]
 *   kb.mjs status <datasetId> [--json]
 *   kb.mjs import <datasetId> <index.json> --docs <dir> [--force] [--expect-chunks N]
 *                 [--no-wait] [--timeout min] [--concurrency n]
 *                 [--training-type chunk|qa] [--qa-prompt text] [--json]
 *   kb.mjs search <datasetId> <text> [--mode embedding|fullTextRecall|mixedRecall] [--n 5] [--json]
 *   kb.mjs delete <datasetId> --yes
 *
 * 数据: index.json = [{ file, name, effective_date?, url?, publisher?, order? }, ...]
 *       docs 目录 = index 里 file 指向的 md（已切好标题层级）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { request, baseOf, loadSession, refresh, login } from './fg.mjs';

const CHUNK_SETTINGS = {
  trainingType: 'chunk',
  chunkTriggerType: 'forceChunk',
  chunkTriggerMinSize: 1000,
  dataEnhanceCollectionName: false,
  imageIndex: false,
  autoIndexes: false,
  indexPrefixTitle: true,
  chunkSettingMode: 'custom',
  chunkSplitMode: 'paragraph',
  paragraphChunkAIMode: 'forbid',
  paragraphChunkDeep: 3,
  paragraphChunkMinSize: 100,
  chunkSize: 420,
  chunkSplitter: '',
  indexSize: 512,
  customPdfParse: true
};

/** 按训练类型组装建集合参数（与 UI ImportForm 提交语义一致；qa 下 chunkSize 是喂给 LLM 的原文段大小，服务端还会再剥离 chunkTrigger/imageIndex 等无关字段）。 */
function buildSettings(o) {
  const s = { ...CHUNK_SETTINGS };
  if (o.trainingType === 'qa') {
    s.trainingType = 'qa';
    s.chunkSize = 8000; // = getLLMDefaultChunkSize() 的上限 defaultMaxChunkSize（UI 切 qa 时的自动值）
    // qaPrompt 不传时服务端回退 Prompt_AgentQA.description（与 UI 默认一致）
    if (o.qaPrompt) s.qaPrompt = o.qaPrompt;
  }
  if (o.chunkSize != null) s.chunkSize = o.chunkSize;
  return s;
}

const PAGE_SIZE = 100; // 服务端上限 100（超过静默截断）
const MAX_PAGES = 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const usage = `用法:
  kb.mjs list   [--key text] [--json]
  kb.mjs create <name> [--intro text] [--vector-model id]
  kb.mjs status <datasetId> [--json]
  kb.mjs import <datasetId> <index.json> --docs <dir> [--force] [--expect-chunks N] [--no-wait] [--timeout min] [--concurrency n]
                [--training-type chunk|qa] [--qa-prompt text] [--chunk-size n] [--json]
  kb.mjs search <datasetId> <text> [--mode embedding|fullTextRecall|mixedRecall] [--n 5] [--json]
  kb.mjs delete <datasetId> --yes`;

async function api(method, urlPath, body) {
  // 401 时 fg.mjs 的 request() 会自动 refresh；refresh 失败且 session 无效时它调用 login() 需要 FG_USER(默认 root)/FG_PASS
  if (!loadSession()?.accessToken) {
    const s = await refresh(loadSession()).catch(() => null);
    if (!s) await login(baseOf(loadSession())).catch(() => null);
  }
  const j = await request(method, urlPath, { body });
  if (j?.code !== 200) {
    throw new Error(`${method} ${urlPath} 失败: ${JSON.stringify(j)?.slice(0, 600) ?? String(j)}`);
  }
  return j.data;
}

/** 取完 dataset 的全部集合（collection/listV2 pageSize 上限 100，必须翻页）。 */
async function listCollections(datasetId) {
  const list = [];
  let total = 0;
  for (let pageNum = 1; pageNum <= MAX_PAGES; pageNum++) {
    const d = await api('POST', '/api/core/dataset/collection/listV2', {
      datasetId,
      parentId: null,
      pageNum,
      pageSize: PAGE_SIZE,
      simple: false
    });
    const batch = d?.list || [];
    total = d?.total ?? total;
    list.push(...batch);
    if (!batch.length || batch.length < PAGE_SIZE || list.length >= total) break;
  }
  if (list.length < total) {
    throw new Error(`collection/listV2 分页未取完: 已取 ${list.length}，total ${total}`);
  }
  return { list, total };
}

function summarize(list, total) {
  let chunks = 0;
  let pending = 0;
  let errors = 0;
  let empty = 0;
  for (const c of list) {
    const n = c.dataAmount || 0;
    chunks += n;
    if (!n) empty++;
    if (c.hasError) errors++;
    if (c.trainingAmount || c.activeTrainingAmount) pending++;
  }
  return { collections: total, chunks, pending, errors, empty };
}

async function listDatasets(searchKey) {
  const list = [];
  let total = 0;
  for (let pageNum = 1; pageNum <= MAX_PAGES; pageNum++) {
    const d = await api('POST', '/api/core/dataset/listV2', {
      parentId: null,
      pageNum,
      pageSize: PAGE_SIZE,
      ...(searchKey ? { searchKey } : {})
    });
    const batch = d?.list || [];
    total = d?.total ?? total;
    list.push(...batch);
    if (!batch.length || batch.length < PAGE_SIZE || list.length >= total) break;
  }
  return list;
}

async function getStatus(datasetId) {
  const d = await api('GET', `/api/core/dataset/detail?id=${encodeURIComponent(datasetId)}`);
  const { list, total } = await listCollections(datasetId);
  return {
    datasetId,
    name: d.name,
    intro: d.intro,
    vectorModel: d.vectorModel?.modelId || d.vectorModel?.model || d.vectorModelId,
    ...summarize(list, total)
  };
}

async function importOne(datasetId, docsDir, item, settings) {
  const buf = fs.readFileSync(path.join(docsDir, item.file));
  const presign = await api('POST', '/api/core/dataset/file/presignDatasetFilePostUrl', {
    filename: item.file,
    datasetId,
    size: buf.length
  });
  // 文件超过分片阈值时服务端返回 multipart 预签名；本 CLI 只处理单 PUT（当前最大文档 ~43KB，远小于分片阈值）
  if (presign.uploadMode && presign.uploadMode !== 'single') {
    throw new Error(`文件 ${item.file} 需要 ${presign.uploadMode} 上传，kb.mjs 只支持 single`);
  }
  const url = /^https?:\/\//.test(presign.url) ? presign.url : baseOf(loadSession()) + presign.url;
  // PUT 的响应也可能包一层 {code:200}（S3 兼容网关），两处都校验
  const put = await fetch(url, { method: 'PUT', headers: presign.headers, body: buf });
  const pj = await put.json().catch(() => null);
  if (put.status !== 200 || pj?.code !== 200) {
    throw new Error(`PUT 失败: HTTP ${put.status} ${JSON.stringify(pj)?.slice(0, 200)}`);
  }
  // fileId 路径（presign → PUT → create/fileId）而不是 localFile：
  // localFile 的 multipart filename 按 latin1 解码，中文名会乱码；fileId 的名字取自 S3 元数据，中文正常且接受 customPdfParse。
  return api('POST', '/api/core/dataset/collection/create/fileId', {
    datasetId,
    fileId: presign.key,
    metadata: {
      name: item.name,
      effective_date: item.effective_date,
      url: item.url,
      publisher: item.publisher,
      order: item.order
    },
    ...settings
  });
}

async function waitTraining(datasetId, indexLength, expectChunks, timeoutMin) {
  const deadline = Date.now() + timeoutMin * 60000;
  for (;;) {
    const s = summarize(...Object.values(await listCollections(datasetId).then((d) => [d.list, d.total])));
    const stamp = new Date().toTimeString().slice(0, 8);
    console.log(
      `[kb ${stamp}] 集合 ${s.collections}/${indexLength} 分块 ${s.chunks}${expectChunks != null ? '/' + expectChunks : ''} 训练中 ${s.pending} 异常 ${s.errors} 空 ${s.empty}`
    );
    if (s.errors > 0 && s.pending === 0) {
      throw new Error(`训练出现异常: ${JSON.stringify(s)}`);
    }
    if (s.collections === indexLength && s.chunks > 0 && s.pending === 0 && s.errors === 0) {
      await sleep(8000);
      const d2 = await listCollections(datasetId);
      const again = summarize(d2.list, d2.total);
      const stable =
        again.collections === s.collections && again.chunks === s.chunks && again.pending === 0 && again.errors === 0;
      if (stable) {
        if (expectChunks != null && again.chunks !== expectChunks) {
          throw new Error(`分块数与期望不符: 实际 ${again.chunks}，期望 ${expectChunks}`);
        }
        return again;
      }
    }
    if (Date.now() > deadline) {
      throw new Error(`等待训练超时（${timeoutMin} 分钟）: ${JSON.stringify(s)}`);
    }
    await sleep(10000);
  }
}

async function cmdImport(datasetId, indexPath, docsDir, o) {
  const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  if (!Array.isArray(index) || !index.length) throw new Error('index.json 为空或不是数组');
  const seen = new Set();
  for (const item of index) {
    if (!item?.file) throw new Error('index 条目缺少 file 字段');
    if (seen.has(item.file)) throw new Error('index 中 file 重复: ' + item.file);
    seen.add(item.file);
    if (!fs.existsSync(path.join(docsDir, item.file))) throw new Error('缺文档: ' + item.file);
  }
  const expectChunks = o.expectChunks ?? null;
  const concurrency = Math.max(1, Number(o.concurrency ?? 4));
  const settings = buildSettings(o);
  console.log(`[kb] 训练模式=${settings.trainingType} chunkSize=${settings.chunkSize}${settings.qaPrompt ? ' qaPrompt=自定义' : ''}`);

  const before = await listCollections(datasetId);
  console.log(`[kb] 目标 ${datasetId} 现有集合 ${before.total}，index ${index.length} 篇，docs=${docsDir}`);
  if (before.total > 0) {
    if (!o.force) {
      throw new Error(`目标知识库非空（${before.total} 条集合）；确认清空重导请加 --force，或换一个新库`);
    }
    const ids = before.list.map((c) => c._id);
    for (let i = 0; i < ids.length; i += 15) {
      await api('POST', '/api/core/dataset/collection/delete', { collectionIds: ids.slice(i, i + 15) });
      console.log(`[kb] 删除 ${Math.min(i + 15, ids.length)}/${ids.length}`);
    }
    for (let i = 0; i < 60; i++) {
      if ((await listCollections(datasetId)).total === 0) break;
      if (i === 59) throw new Error('删除后仍有集合残留');
      await sleep(1000);
    }
    console.log('[kb] 旧集合已清空');
  }

  let next = 0;
  let done = 0;
  const failed = [];
  const worker = async () => {
    while (next < index.length) {
      const item = index[next++];
      try {
        await importOne(datasetId, docsDir, item, settings);
      } catch {
        try {
          await importOne(datasetId, docsDir, item, settings);
        } catch (e2) {
          failed.push(`${item.file}: ${e2.message}`);
        }
      }
      done++;
      if (done % 10 === 0 || done === index.length) {
        console.log(`[kb] 导入 ${done}/${index.length}${failed.length ? '（失败 ' + failed.length + '）' : ''}`);
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  if (failed.length) throw new Error('导入失败:\n' + failed.join('\n'));

  if (o.noWait) {
    console.log('[kb] 已提交导入（--no-wait，不等待分块训练）');
    return summarize(...(await listCollections(datasetId).then((d) => [d.list, d.total])));
  }
  return waitTraining(datasetId, index.length, expectChunks, Number(o.timeoutMin ?? 15));
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const rest = argv.slice(1);
  const VALUE = new Set(['--docs', '--key', '--intro', '--vector-model', '--expect-chunks', '--timeout', '--concurrency', '--mode', '--n', '--training-type', '--qa-prompt', '--chunk-size']);
  const flags = {};
  const raw = {};
  const pos = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith('--')) {
      if (VALUE.has(a)) {
        if (i + 1 >= rest.length) throw new Error(`${a} 缺少参数值`);
        raw[a] = rest[++i];
      } else flags[a] = true;
    } else pos.push(a);
  }
  const json = !!flags['--json'];
  const print = (obj, text) => console.log(json ? JSON.stringify(obj, null, 2) : text);

  if (!cmd || cmd === 'help' || flags['--help']) {
    console.log(usage);
    return;
  }

  if (cmd === 'list') {
    const list = await listDatasets(raw['--key']);
    print(
      list.map((d) => ({ id: d._id, name: d.name, intro: d.intro, vectorModel: d.vectorModel?.modelId || d.vectorModel?.model || d.vectorModel })),
      list.map((d) => `${d._id}\t${d.name}\t${d.intro || ''}`).join('\n') || '(无知识库)'
    );
    return;
  }

  if (cmd === 'create') {
    const name = pos[0];
    if (!name) throw new Error('用法: kb.mjs create <name> [--intro text] [--vector-model id]');
    const id = await api('POST', '/api/core/dataset/create', {
      type: 'dataset',
      name,
      intro: raw['--intro'] || '',
      ...(raw['--vector-model'] ? { vectorModelId: raw['--vector-model'] } : {})
    });
    const datasetId = typeof id === 'string' ? id : id?._id || id?.id;
    if (!datasetId) throw new Error('create 未返回 datasetId: ' + JSON.stringify(id)?.slice(0, 300));
    console.log(datasetId);
    return;
  }

  if (cmd === 'status') {
    const id = pos[0];
    if (!id) throw new Error('用法: kb.mjs status <datasetId>');
    const s = await getStatus(id);
    print(
      s,
      `${s.name} (${s.datasetId}) 向量模型=${s.vectorModel} 集合=${s.collections} 分块=${s.chunks} 训练中=${s.pending} 异常=${s.errors} 空集合=${s.empty}`
    );
    return;
  }

  if (cmd === 'import') {
    const [id, indexPath] = pos;
    if (!id || !indexPath || !raw['--docs']) {
      throw new Error('用法: kb.mjs import <datasetId> <index.json> --docs <dir> [--force] [--expect-chunks N] [--no-wait] [--timeout min] [--concurrency n] [--json]');
    }
    const expectChunks = raw['--expect-chunks'] !== undefined ? Number(raw['--expect-chunks']) : null;
    if (expectChunks != null && (!Number.isInteger(expectChunks) || expectChunks < 0)) throw new Error('--expect-chunks 需为非负整数');
    const trainingType = raw['--training-type'] || 'chunk';
    if (!['chunk', 'qa'].includes(trainingType)) throw new Error('--training-type 只能是 chunk|qa');
    const chunkSize = raw['--chunk-size'] !== undefined ? Number(raw['--chunk-size']) : null;
    if (chunkSize != null && (!Number.isInteger(chunkSize) || chunkSize < 100)) throw new Error('--chunk-size 需为不小于 100 的整数');
    const result = await cmdImport(id, indexPath, raw['--docs'], {
      force: !!flags['--force'],
      noWait: !!flags['--no-wait'],
      expectChunks,
      timeoutMin: raw['--timeout'],
      concurrency: raw['--concurrency'],
      trainingType,
      qaPrompt: raw['--qa-prompt'],
      chunkSize
    });
    print(result, `完成: 集合=${result.collections} 分块=${result.chunks} 空集合=${result.empty}`);
    return;
  }

  if (cmd === 'search') {
    const [id, text] = pos;
    if (!id || !text) throw new Error('用法: kb.mjs search <datasetId> <text> [--mode ...] [--n 5]');
    const mode = raw['--mode'];
    if (mode && !['embedding', 'fullTextRecall', 'mixedRecall'].includes(mode)) throw new Error('--mode 只能是 embedding|fullTextRecall|mixedRecall');
    const data = await api('POST', '/api/core/dataset/searchTest', { datasetId: id, text, ...(mode ? { searchMode: mode } : {}) });
    const top = (data.list || []).slice(0, Number(raw['--n'] || 5));
    print(
      { duration: data.duration, searchMode: data.searchMode, usingReRank: data.usingReRank, similarity: data.similarity, list: top },
      top.map((x) => `- [${x.sourceName}] ${(x.q || '').replace(/\s+/g, ' ').slice(0, 160)}`).join('\n') || '(无命中)'
    );
    return;
  }

  if (cmd === 'delete') {
    const id = pos[0];
    if (!id) throw new Error('用法: kb.mjs delete <datasetId> --yes');
    if (!flags['--yes']) throw new Error('删除不可逆，请加 --yes 确认');
    await api('DELETE', `/api/core/dataset/delete?id=${encodeURIComponent(id)}`);
    for (let i = 0; i < 30; i++) {
      let found = false;
      try {
        found = (await listDatasets()).some((d) => d._id === id);
      } catch {}
      if (!found) {
        console.log(JSON.stringify({ ok: true, deleted: id }));
        return;
      }
      await sleep(1000);
    }
    throw new Error('删除后知识库仍在列表中: ' + id);
  }

  throw new Error('未知子命令: ' + cmd + '\n' + usage);
}

export { listCollections, summarize };

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((e) => {
    console.error(e.message || e);
    process.exitCode = 1;
  });
}
