/**
 * 增量索引：Memory/**\/*.md → docs.jsonl（放 $DSH_HOME/dshm-memory/<hash>/，不污染工作区）。
 *
 * 增量判据 = rel 命中 + mtimeMs/size 未变则复用旧条目；文件消失则从索引移除。
 * 单飞（single-flight）：并发调用共享同一个构建 Promise。
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { cap, ensureDir, sha1, writeAtomic, yieldLoop, log } from './util.js';
import { parseFrontmatter, firstHeading, firstParagraph } from './frontmatter.js';
import { listMarkdown } from './scan.js';

export const INDEX_VERSION = 3;
const MAX_DOC_TEXT = 2400;
const MAX_H2 = 60;

export function indexDirFor(home, workspaceRoot) {
  return path.join(home, 'dshm-memory', sha1(workspaceRoot).slice(0, 12));
}

function inferProject(rel) {
  const m = /^10-Projects\/([^/]+)\//.exec(rel);
  return m ? m[1] : '';
}

function docFrom(entry, text) {
  const { data, body } = parseFrontmatter(text);
  const title = (typeof data.title === 'string' && data.title)
    || firstHeading(body)
    || path.basename(entry.rel, '.md');
  const summary = cap(firstParagraph(body).replace(/\s+/g, ' '), 320);
  // M2 口径：索引 = 首段 + 全部二级标题（## 全文），不索引正文。
  // 理由：正文深处的关键词常出现在小节标题里，扩 H2 的召回收益远大于全文索引的存储/性能代价。
  const headings = [];
  for (const line of body.split(/\r?\n/)) {
    const m = /^##\s+(.+)$/.exec(line);
    if (!m) continue;
    headings.push(m[1].trim());
    if (headings.length >= MAX_H2) break;
  }
  const tags = Array.isArray(data.tags) ? data.tags.map(String) : (data.tags ? [String(data.tags)] : []);
  return {
    rel: entry.rel,
    abs: entry.path,
    title,
    type: typeof data.type === 'string' && data.type ? data.type : 'note',
    status: typeof data.status === 'string' && data.status ? data.status : 'active',
    project: (typeof data.project === 'string' && data.project) || inferProject(entry.rel),
    tags,
    created: typeof data.created === 'string' ? data.created : '',
    updated: typeof data.updated === 'string' ? data.updated : '',
    mtimeMs: entry.mtimeMs,
    size: entry.size,
    headings,
    summary,
    text: cap([title, headings.join(' \n '), tags.join(' '), summary].join(' \n '), MAX_DOC_TEXT),
  };
}

export async function loadIndex(indexDir) {
  const docs = new Map();
  let builtAt = null;
  try {
    const meta = JSON.parse(await fsp.readFile(path.join(indexDir, 'meta.json'), 'utf8'));
    if (meta && meta.version === INDEX_VERSION) builtAt = meta.builtAt || null;
  } catch {
    builtAt = null;
  }
  if (!builtAt) return { docs, builtAt: null };
  try {
    const raw = await fsp.readFile(path.join(indexDir, 'docs.jsonl'), 'utf8');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const doc = JSON.parse(line);
        if (doc && typeof doc.rel === 'string') docs.set(doc.rel, doc);
      } catch {
        /* 单行坏数据跳过，不让索引整体失效 */
      }
    }
  } catch {
    return { docs: new Map(), builtAt: null };
  }
  return { docs, builtAt };
}

async function saveIndex(indexDir, docs, workspaceRoot) {
  await ensureDir(indexDir);
  const lines = [];
  for (const doc of docs.values()) lines.push(JSON.stringify(doc));
  await writeAtomic(path.join(indexDir, 'docs.jsonl'), `${lines.join('\n')}\n`);
  await writeAtomic(
    path.join(indexDir, 'meta.json'),
    `${JSON.stringify({ version: INDEX_VERSION, builtAt: new Date().toISOString(), count: docs.size, workspaceRoot }, null, 2)}\n`,
  );
}

/**
 * @param {{ memoryRoot: string, indexDir: string, workspaceRoot: string, previous?: { docs: Map, builtAt: string|null } }} input
 */
export async function buildIndex(input) {
  const { memoryRoot, indexDir, workspaceRoot } = input;
  const previous = input.previous || { docs: new Map(), builtAt: null };
  const entries = await listMarkdown(memoryRoot);
  const next = new Map();
  let parsed = 0;
  let reused = 0;
  for (const entry of entries) {
    const old = previous.docs.get(entry.rel);
    if (old && old.mtimeMs === entry.mtimeMs && old.size === entry.size && typeof old.text === 'string') {
      next.set(entry.rel, old);
      reused += 1;
      continue;
    }
    let text = '';
    try {
      text = await fsp.readFile(entry.path, 'utf8');
    } catch {
      continue;
    }
    next.set(entry.rel, docFrom(entry, text));
    parsed += 1;
    if (parsed % 20 === 0) await yieldLoop();
  }
  const changed = parsed > 0 || reused !== previous.docs.size;
  if (changed || !previous.builtAt) await saveIndex(indexDir, next, workspaceRoot);
  return {
    docs: next,
    builtAt: changed || !previous.builtAt ? new Date().toISOString() : previous.builtAt,
    stats: { files: next.size, parsed, reused, removed: Math.max(0, previous.docs.size - reused) },
  };
}

/** 单飞包装：同一 indexDir 的并发构建只跑一次。 */
export function createIndexer() {
  const inflight = new Map();
  return {
    /**
     * @param {{ memoryRoot: string, indexDir: string, workspaceRoot: string }} input
     * @param {{ force?: boolean }} [options]
     */
    async refresh(input, options = {}) {
      const key = input.indexDir;
      if (!options.force && inflight.has(key)) return inflight.get(key);
      const job = (async () => {
        try {
          const previous = await loadIndex(input.indexDir);
          return await buildIndex({ ...input, previous });
        } catch (error) {
          log(`索引构建失败：${error && error.message ? error.message : error}`);
          return { docs: new Map(), builtAt: null, stats: { files: 0, parsed: 0, reused: 0, removed: 0, error: true } };
        } finally {
          inflight.delete(key);
        }
      })();
      inflight.set(key, job);
      return job;
    },
  };
}
