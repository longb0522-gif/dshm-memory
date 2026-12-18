/**
 * dshm-memory —— DSHM 工作区跨会话记忆（宿主侧，无 UI）。
 *
 * 职责边界（用户 2026-12-07 确认：W1 + 按需召回 + 只索引 Memory）：
 * · 只读索引工作区 `Memory/**\/*.md`，索引落 `$DSH_HOME/dshm-memory/<hash>/`，不污染工作区；
 * · 每轮注入一条 ≤700 字符的索引摘要（项目/最近/待归类），由模型自己决定是否调用工具；
 * · 召回 = 关键词（CJK 二元组 + 英文词）BM25 简版，无向量、无 jieba、无网络；
 * · 写入 = 模型显式调用 memory_write，插件负责校验/查重/原子落盘；
 * · 0.3.2 起，摘要预热在首个 prompt 之前完成：`agent/created` 是宿主 serial 事件，
 *   监听器返回的 Promise 会被等待（AgentLoop 会等到监听器结束再处理排队输入），
 *   因此 attach 先 await 索引/摘要就绪，再注册 `systemPrompt.context`。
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

function clamp(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return min;
  return Math.min(Math.max(n, min), max);
}

/**
 * 可复用的记忆运行时（导出供离线测试注入 indexer/home/logger）。
 *
 * 并发/缓存约定：
 * - ensureIndex 成功返回前同步计算并挂上 entry.summary；首轮 prompt 不需要再等回调；
 * - warm() 按 memoryRoot 复用同一预热 Promise，多个 agent 并发创建不会重复全量构建；
 * - force refresh 用 generation 丢弃过期结果，旧异步任务不能覆盖新缓存；
 * - 失败（无 Memory 目录 / 索引构建失败）明确记录日志并返回 ok:false，不伪报成功。
 */
export function createMemoryService(ctx, config = {}, options = {}) {
  const indexer = options.indexer || createIndexer();
  const home = options.home || dshHome();
  const logger = typeof options.logger === 'function' ? options.logger : log;
  const summaryMax = clamp(config.summaryMaxChars ?? 700, 200, 2000);
  const openMax = clamp(config.openMaxChars ?? 4000, 500, 20000);
  const sharedMemoryRoot = resolveSharedMemoryRoot(config);
  const memoryRootOf = (workspaceRoot) => resolveMemoryRoot(workspaceRoot, config);
  const cache = new Map();
  const warmJobs = new Map();
  const generations = new Map();
  const attached = new WeakSet();
  const attaching = new WeakMap();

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

  const withSummary = (entry) => {
    if (typeof entry.summary === 'string') return entry;
    try {
      entry.summary = buildSummary(entry.docs, { max: summaryMax });
      if (entry.summaryError) delete entry.summaryError;
    } catch (error) {
      entry.summary = '';
      entry.summaryError = error && error.message ? error.message : String(error);
      logger(`摘要构建失败：${entry.summaryError}`);
    }
    return entry;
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
      const entry = withSummary(cached);
      return {
        ok: true,
        memoryRoot,
        indexDir: entry.indexDir,
        docs: entry.docs,
        builtAt: entry.builtAt,
        summary: entry.summary,
      };
    }
    const indexDir = indexDirFor(home, memoryRoot);
    const generation = (generations.get(memoryRoot) || 0) + 1;
    generations.set(memoryRoot, generation);
    let built;
    try {
      built = await indexer.refresh({ memoryRoot, indexDir, workspaceRoot });
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      logger(`索引构建异常（${memoryRoot}）：${message}`);
      return { ok: false, memoryRoot, note: `索引构建失败：${message}` };
    }
    if (!built || built.stats?.error || !built.builtAt) {
      const message = built?.stats?.error ? 'indexer 返回 error=true' : 'indexer 未返回 builtAt';
      logger(`索引构建失败（${memoryRoot}）：${message}`);
      return { ok: false, memoryRoot, note: `索引构建失败：${message}` };
    }
    if (generations.get(memoryRoot) !== generation && cache.has(memoryRoot)) {
      const latest = withSummary(cache.get(memoryRoot));
      return {
        ok: true,
        memoryRoot,
        indexDir: latest.indexDir,
        docs: latest.docs,
        builtAt: latest.builtAt,
        summary: latest.summary,
      };
    }
    const entry = { docs: built.docs, builtAt: built.builtAt, indexDir, at: now };
    withSummary(entry);
    cache.set(memoryRoot, entry);
    return {
      ok: true,
      memoryRoot,
      indexDir,
      docs: entry.docs,
      builtAt: entry.builtAt,
      summary: entry.summary,
    };
  };

  const warm = (workspaceRoot) => {
    const key = memoryRootOf(workspaceRoot);
    const pending = warmJobs.get(key);
    if (pending) return pending;
    const job = (async () => {
      const indexed = await ensureIndex(workspaceRoot);
      if (!indexed.ok) {
        logger(`摘要预热失败（${key}）：${indexed.note || '未知错误'}`);
      }
      return indexed;
    })()
      .catch((error) => {
        const message = error && error.message ? error.message : String(error);
        logger(`摘要预热异常（${key}）：${message}`);
        return { ok: false, memoryRoot: key, note: `摘要预热异常：${message}` };
      })
      .finally(() => {
        if (warmJobs.get(key) === job) warmJobs.delete(key);
      });
    warmJobs.set(key, job);
    return job;
  };

  /**
   * 等待预热并在 agent.ctx.systemPrompt 注册摘要上下文。
   * 该函数可被 agent/created（serial，await）或插件启动时的既有 agent 列表调用。
   */
  const attach = (agent) => {
    if (!agent || attached.has(agent)) return Promise.resolve(false);
    const pending = attaching.get(agent);
    if (pending) return pending;
    const job = (async () => {
      const cwd = sessionCwd(agent);
      if (!cwd) return false;
      const memoryRoot = memoryRootOf(cwd);
      if (!(await pathExists(memoryRoot))) return false;
      try {
        await warm(cwd);
      } catch {
        /* warm 已记录错误，继续注册回调以保留后续工具恢复能力 */
      }
      let systemPrompt;
      try {
        systemPrompt = agent.ctx?.systemPrompt;
      } catch {
        systemPrompt = null;
      }
      if (!systemPrompt || typeof systemPrompt.context !== 'function') {
        logger(`摘要注入跳过：agent 缺少 systemPrompt.context（${agent?.id || cwd}）`);
        return false;
      }
      try {
        systemPrompt.context({
          name: 'memory:workspace',
          order: 520,
          interpolate: false,
          text: () => {
            const entry = cache.get(memoryRoot);
            if (!entry) return '';
            return withSummary(entry).summary || '';
          },
        });
        attached.add(agent);
        return true;
      } catch (error) {
        logger(`注入注册失败：${error && error.message ? error.message : error}`);
        return false;
      }
    })();
    attaching.set(agent, job);
    job.finally(() => {
      if (attaching.get(agent) === job) attaching.delete(agent);
    }).catch(() => {});
    return job;
  };

  return {
    ensureIndex,
    warm,
    attach,
    sessionCwd,
    memoryRootOf,
    openMaxChars: () => openMax,
    summaryMax,
    sharedMemoryRoot,
    home,
    cache,
  };
}

/** 插件入口：允许异步初始化（Cordis 的 effect 会 await 返回的 thenable）。 */
export async function apply(ctx, config) {
  try {
    await start(ctx, config && typeof config === 'object' ? config : {});
  } catch (error) {
    log(`apply 失败（不影响宿主）：${error && error.message ? error.message : error}`);
  }
}

async function start(ctx, config) {
  const service = createMemoryService(ctx, config);
  const { ensureIndex, attach, sessionCwd, memoryRootOf, openMaxChars } = service;

  const workspaceOf = async (exec) => {
    const agent = exec?.agent;
    if (!agent) return null;
    const cwd = sessionCwd(agent);
    if (!cwd) return null;
    return { root: cwd, memoryRoot: memoryRootOf(cwd) };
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
    openMaxChars,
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
  // agent/created 是宿主 serial 事件：监听器返回 Promise 时宿主会 await，
  // AgentLoop 在全部监听器结束前不会处理排队输入 ⇒ 首个 prompt 前摘要已就绪。
  ctx.on('agent/created', async (payload) => {
    try {
      await attach(payload?.agent);
    } catch (error) {
      log(`agent/created 处理失败：${error && error.message ? error.message : error}`);
    }
  });

  // 插件加载/重载时已存在的 agent（如重启后恢复的会话）也先等待预热再注册上下文。
  try {
    const agents = ctx.get?.('agents');
    if (agents && typeof agents.list === 'function') {
      for (const agent of agents.list()) {
        try {
          await attach(agent);
        } catch (error) {
          log(`既有会话摘要预热失败：${error && error.message ? error.message : error}`);
        }
      }
    }
  } catch {
    /* 列不出活会话就等 agent/created */
  }

  log(`已就绪（v${PLUGIN_VERSION}，索引目录 ${service.home}/dshm-memory，摘要上限 ${service.summaryMax} 字，`
    + `open 上限 ${openMaxChars()} 字${service.sharedMemoryRoot ? `，共享库 ${service.sharedMemoryRoot}` : ''}）`);
}
