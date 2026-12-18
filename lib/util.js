/**
 * dshm-memory 公共工具层。
 *
 * 纪律（与 DSH.md §1.3 / §2 对齐）：
 * · 只写 Memory/ 与 $DSH_HOME/dshm-memory/，不碰工作区其它文件；
 * · 落盘一律 `.partial` → rename（原子），不 chmod（端侧 chmod 会 EPERM，见 dshm-fs-write-nonchmod）；
 * · 任何异常只记日志，不向上抛，绝不影响宿主启动。
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export const PLUGIN_NAME = 'dshm-memory';
export const PLUGIN_VERSION = '0.3.2';

export function log(...args) {
  try {
    console.log(`[${PLUGIN_NAME}]`, ...args);
  } catch {
    /* 日志通道异常不影响功能 */
  }
}

export function sha1(text) {
  return crypto.createHash('sha1').update(String(text)).digest('hex');
}

export function cap(text, max) {
  const s = text === undefined || text === null ? '' : String(text);
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(0, max - 1))}…`;
}

export function localDate(date = new Date()) {
  const t = new Date(date.getTime() + 8 * 3600 * 1000);
  return t.toISOString().slice(0, 10);
}

export function localDateTime(date = new Date()) {
  const t = new Date(date.getTime() + 8 * 3600 * 1000);
  return {
    date: t.toISOString().slice(0, 10),
    stamp: `${t.toISOString().slice(0, 10)}T${t.toISOString().slice(11, 19)}`,
    hhmm: t.toISOString().slice(11, 16),
  };
}

export function nowISO() {
  return new Date().toISOString();
}

export async function pathExists(target) {
  try {
    await fsp.access(target);
    return true;
  } catch {
    return false;
  }
}

export async function ensureDir(dir) {
  await fsp.mkdir(dir, { recursive: true });
}

/**
 * 原子写：同目录隐藏 .partial → 写完 rename。
 * 不用 chmod / link：端侧 chmod EPERM、跨目录硬链被拒（真机实测）。
 */
export async function writeAtomic(file, text) {
  const dir = path.dirname(file);
  await ensureDir(dir);
  const tmp = path.join(
    dir,
    `.${path.basename(file)}.${process.pid}.${Date.now().toString(36)}.partial`,
  );
  let handle;
  try {
    handle = await fsp.open(tmp, 'w');
    await handle.writeFile(text, 'utf8');
    await handle.sync().catch(() => {});
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
  try {
    await fsp.rename(tmp, file);
  } catch (error) {
    await fsp.unlink(tmp).catch(() => {});
    throw error;
  }
}

/** 让出事件循环：索引/扫描分块时调用，避免 UI 卡顿。 */
export function yieldLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
