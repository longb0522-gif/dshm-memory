/**
 * Memory/ 目录扫描。
 *
 * 设计约束：
 * · 完全异步（fsp），分块 yield，绝不在宿主启动路径上同步读工作区；
 * · 跳过 .virtfs_metadata / node_modules / .git 与所有点目录；
 * · 设硬上限，防止误把大目录当记忆库扫穿。
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { yieldLoop } from './util.js';

export const EXCLUDE_DIRS = new Set([
  '.git',
  '.virtfs_metadata',
  'node_modules',
  '.obsidian',
  '.dshm-memory',
]);

export const MAX_DOCS = 4000;

/**
 * @param {string} root 绝对路径（必须存在）
 * @returns {Promise<Array<{ path: string, rel: string, mtimeMs: number, size: number }>>}
 */
export async function listMarkdown(root) {
  const out = [];
  const stack = [root];
  let seen = 0;
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (EXCLUDE_DIRS.has(entry.name)) continue;
        stack.push(abs);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      let stat;
      try {
        stat = await fsp.stat(abs);
      } catch {
        continue;
      }
      out.push({
        path: abs,
        rel: path.relative(root, abs).split(path.sep).join('/'),
        mtimeMs: stat.mtimeMs,
        size: stat.size,
      });
      seen += 1;
      if (seen % 40 === 0) await yieldLoop();
      if (out.length >= MAX_DOCS) return out;
    }
  }
  return out;
}
