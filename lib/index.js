/**
 * dshm-memory —— DSHM 工作区跨会话记忆（M1，宿主侧，无 UI）。
 *
 * 职责边界（用户 2026-12-07 确认：W1 + 按需召回 + 只索引 Memory）：
 * · 只读索引工作区 `Memory/**\/*.md`，索引落 $DSH_HOME/dshm-memory/<hash>/，不污染工作区；
 * · 每轮注入一条 ≤700 字符的索引摘要（项目/最近/待归类），由模型自己决定是否调用工具；
 * · 召回 = 关键词（CJK 二元组 + 英文词）BM25 简版，无向量、无 jieba、无网络；
 * · 写入 = 模型显式调用 memory_write，插件负责校验/查重/原子落盘；
 * · 任何异常只记日志，`apply()` 绝不抛错，不影响宿主启动。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { PLUGIN_NAME, PLUGIN_VERSION, log, pathExists } from './util.js';
import { createIndexer, indexDirFor } from './indexdb.js';
import { buildSummary, search } from './recall.js';
import { parseFrontmatter, firstHeading } from './frontmatter.js';
import { createTools } from './tools.js';

export const name = PLUGIN_NAME;
export const inject = ['tools'];

const CACHE_TTL_MS = 5000;
const MAX_NOTE_BYTES = 2 * 1024 * 1024;

function dshHome() {
  const fromEnv = String(process.env.DSHM_HOME || process.env.DSH_HOME || '').trim();
  if (fromEnv) return fromEnv;
  return path.join(os.tmpdir(), 'dshm-home');
}

/** 共享库根：仅接受绝对路径；未配置 / 相对路径 = 旧行为（每工作区一个 Memory/）。 */
export function resolveSharedMemoryRoot(config) {
  return typeof config?.memoryRoot === 'string' && path.isAbsolute(config.memoryRoot.trim())
    ? path.normalize(config.memoryRoot.trim())
    : '';
}

/** 统一根目录解析：优先 config.memoryRoot，否则 <workspaceRoot>/Memory。 */
export function resolveMemoryRoot(workspaceRoot, config) {
  return resolveSharedMemoryRoot(config) || path.join(workspaceRoot, 'Memory');
}

export function apply(ctx, config) {
  try {
    start(ctx, config && typeof config === 'object' ? config : {});
  } catch (error) {
    log(`apply 失败（不影响宿主）：${error && error.message ? error.message : error}`);
  }
}

function clamp(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return min;
  return Math.min(Math.max(n, min), max);
}

function start(ctx, config) {
  const indexer = createIndexer();
  const cache = new Map();
  const home = dshHome();
  // 摘要上限：默认 700；想要 300 字版就写 config.summaryMaxChars: 300。
  const summaryMax = clamp(config.summaryMaxChars ?? 700, 200, 2000);
  const openMax = clamp(config.openMaxChars ?? 4000, 500, 20000);
  /*
   * 【共享库，2026-12-07 用户授权】`config.memoryRoot` 指到绝对路径时，**所有工作区共用
   * 这一个 Memory/**，不再各自读 `<workspaceRoot>/Memory`。动机：UML 授权根挂在 `…/DSHM`，
   * 两个子工作区只有 `DSHM/DSHM` 有记忆库，股市会话调记忆工具会得到「本工作区没有
   * Memory/」，知识被人为切断。
   *
   * 未配置（空串/相对路径/非字符串）= 完全旧行为：每个工作区找自己的 Memory/。
   */
  const sharedMemoryRoot = resolveSharedMemoryRoot(config);
  const memoryRootOf = (workspaceRoot) => resolveMemoryRoot(workspaceRoot, config);

  const sessionCwd = (agent) => {
    try {
      const service = ctx.get?.('workingDirectory');
      const fromService = service?.get?.(agent?.session);
      if (fromService) return fromService;
    } catch {
      /* 服务缺失或形状变化：退回 header */
    }
    const header = agent?.session?.header?.cwd;
    return typeof header === 'string' && header ? header : null;
  };

  const workspaceOf = async (exec) => {
    const agent = exec?.agent;
    if (!agent) return null;
    const cwd = sessionCwd(agent);
    if (!cwd) return null;
    return { root: cwd, memoryRoot: memoryRootOf(cwd) };
  };

  const ensureIndex = async (workspaceRoot, options = {}) => {
    const memoryRoot = memoryRootOf(workspaceRoot);
    if (!(await pathExists(memoryRoot))) {
      return { ok: false, memoryRoot, note: `没有 Memory/ 记忆库：${memoryRoot}` };
    }
    /* 缓存与索引目录都以 memoryRoot 为键：共享库里两个工作区是同一份语料，只建一次索引。 */
    const cached = cache.get(memoryRoot);
    const now = Date.now();
    if (!options.force && cached && now - cached.at < CACHE_TTL_MS) {
      return { ok: true, memoryRoot, indexDir: cached.indexDir, docs: cached.docs, builtAt: cached.builtAt };
    }
    const indexDir = indexDirFor(home, memoryRoot);
    const built = await indexer.refresh({ memoryRoot, indexDir, workspaceRoot });
    const entry = { docs: built.docs, builtAt: built.builtAt, indexDir, at: now };
    cache.set(memoryRoot, entry);
    return { ok: true, memoryRoot, indexDir, docs: entry.docs, builtAt: entry.builtAt };
  };

  const readNote = async (workspaceRoot, rel) => {
    const base = memoryRootOf(workspaceRoot);
    const abs = path.resolve(base, rel);
    const root = path.resolve(base) + path.sep;
    if (!abs.startsWith(root)) return null;
    try {
      const stat = await fsp.stat(abs);
      if (!stat.isFile() || stat.size > MAX_NOTE_BYTES) return null;
      return await fsp.readFile(abs, 'utf8');
    } catch {
      return null;
    }
  };

  const titleOf = (rel, text) => {
    const { data, body } = parseFrontmatter(text);
    return (typeof data.title === 'string' && data.title) || firstHeading(body) || path.basename(rel, '.md');
  };

  const runtime = {
    ensureIndex,
    workspaceOf,
    readNote,
    titleOf,
    search: (docsMap, query, options) => search(docsMap, query, options),
    openMaxChars: () => openMax,
  };

  // ── 工具注册（全局层；写入在 execute 里按子代理判定拒绝）──
  try {
    const tools = ctx.tools;
    if (!tools || typeof tools.register !== 'function') {
      log('tools 服务不可用，跳过工具注册');
    } else {
      for (const definition of createTools(runtime)) {
        try {
          tools.register(definition);
        } catch (error) {
          log(`工具 ${definition.name} 注册失败：${error && error.message ? error.message : error}`);
        }
      }
      log(`工具已注册：memory_search / memory_open / memory_write / memory_status（v${PLUGIN_VERSION}）`);
    }
  } catch (error) {
    log(`工具注册整体失败：${error && error.message ? error.message : error}`);
  }

  // ── 每轮注入索引摘要 ──
  const attached = new WeakSet();
  const attach = (agent) => {
    if (!agent || attached.has(agent)) return;
    const cwd = sessionCwd(agent);
    if (!cwd) return;
    let hasMemory = false;
    try {
      hasMemory = fs.existsSync(memoryRootOf(cwd));
    } catch {
      hasMemory = false;
    }
    if (!hasMemory) return;
    attached.add(agent);
    void ensureIndex(cwd).catch(() => {});
    try {
      const systemPrompt = agent.ctx?.systemPrompt;
      if (!systemPrompt || typeof systemPrompt.context !== 'function') return;
      systemPrompt.context({
        name: 'memory:workspace',
        order: 520,
        interpolate: false,
        text: () => {
          const key = memoryRootOf(cwd);
          const entry = cache.get(key);
          if (entry && entry.summary) return entry.summary;
          void ensureIndex(cwd)
            .then((indexed) => {
              if (indexed.ok) {
                const current = cache.get(key) || indexed;
                current.summary = buildSummary(indexed.docs, { max: summaryMax });
                cache.set(key, current);
              }
            })
            .catch(() => {});
          return '';
        },
      });
    } catch (error) {
      log(`注入注册失败：${error && error.message ? error.message : error}`);
    }
  };

  try {
    const agents = ctx.get?.('agents');
    if (agents && typeof agents.list === 'function') {
      for (const agent of agents.list()) attach(agent);
    }
  } catch {
    /* 列不出活会话就等 agent/created */
  }

  ctx.on('agent/created', (payload) => {
    try {
      attach(payload?.agent);
    } catch (error) {
      log(`agent/created 处理失败：${error && error.message ? error.message : error}`);
    }
  });

  log(`已就绪（索引目录 ${home}/dshm-memory，摘要上限 ${summaryMax} 字，open 上限 ${openMax} 字`
    + `${sharedMemoryRoot ? `，共享库 ${sharedMemoryRoot}` : ''}）`);
}
