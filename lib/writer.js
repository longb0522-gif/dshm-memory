/**
 * 写入器：模型判定 → 插件执行纪律。
 *
 * 纪律（DSH.md §2.3–§2.5）：
 * · frontmatter 必填字段由插件补齐/校验；
 * · 先搜后写：标题归一化 + 三元组相似度查重，命中就拒绝并返回相近路径；
 * · 会话日志同一日期只允许一篇，二次写入走"追加小节"，不覆盖；
 * · evidence 必填，落进 `source:`，保证可追溯；
 * · 原子写、不 chmod。
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { cap, localDate, localDateTime, pathExists, writeAtomic } from './util.js';
import { parseFrontmatter, serializeNote } from './frontmatter.js';

const TYPE_TARGETS = new Map([
  ['session', 'project-sessions'],
  ['decision', 'decisions'],
  ['insight', 'resources'],
  ['resource', 'resources'],
  ['area', 'areas'],
]);

const ALLOWED_TYPES = ['session', 'decision', 'insight', 'resource', 'area'];
const ALLOWED_STATUS = ['active', 'done', 'superseded', 'archived'];

export function slugify(title) {
  const base = String(title || '')
    .trim()
    .replace(/[\\/:*?"<>|#%{}^~`\[\]]/g, ' ')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return cap(base, 48) || 'untitled';
}

export function normalizeTitle(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?/g, '')
    .replace(/[\s\-_~`'"“”‘’（）()【】\[\]{}:：,，.。!！?？、/\\|*#>]/g, '')
    .trim();
}

function trigrams(text) {
  const s = String(text || '');
  const out = new Set();
  for (let i = 0; i + 3 <= s.length; i += 1) out.add(s.slice(i, i + 3));
  if (s.length > 0 && s.length < 3) out.add(s);
  return out;
}

export function similarity(a, b) {
  const A = trigrams(normalizeTitle(a));
  const B = trigrams(normalizeTitle(b));
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const item of A) if (B.has(item)) inter += 1;
  return inter / (A.size + B.size - inter);
}

/** 在现有索引里找疑似重复（同类型优先）。 */
export function findSimilar(docs, { title, type }) {
  const out = [];
  for (const doc of docs) {
    if (doc.rel.startsWith('00-Inbox/')) continue;
    const sameType = doc.type === type;
    const score = similarity(title, doc.title);
    if (score >= 0.82 || (sameType && normalizeTitle(doc.title) === normalizeTitle(title))) {
      out.push({ path: doc.rel, title: doc.title, type: doc.type, project: doc.project, similarity: Math.round(score * 100) / 100 });
    }
  }
  out.sort((a, b) => b.similarity - a.similarity);
  return out.slice(0, 3);
}

function targetFor({ type, project, title }) {
  const now = new Date();
  const { date } = localDateTime(now);
  const ymd = date.replace(/-/g, '');
  const slug = slugify(title);
  switch (TYPE_TARGETS.get(type)) {
    case 'project-sessions': {
      if (!project) return { error: 'type=session 需要 project（10-Projects/<项目名>）' };
      return { rel: `10-Projects/${project}/Sessions/${date}.md`, kind: 'session-append' };
    }
    case 'decisions':
      return { rel: `30-Resources/Decisions/ADR-${ymd}-${slug}.md`, kind: 'doc' };
    case 'resources':
      return { rel: `30-Resources/${slug}.md`, kind: 'doc' };
    case 'areas':
      return { rel: `20-Areas/${slug}.md`, kind: 'doc' };
    default:
      return { error: `type 只支持 ${ALLOWED_TYPES.join(' / ')}` };
  }
}

function validate({ type, title, body, evidence }) {
  if (!ALLOWED_TYPES.includes(type)) return `type 只支持 ${ALLOWED_TYPES.join(' / ')}`;
  if (!String(title || '').trim()) return 'title 不能为空';
  if (!String(body || '').trim()) return 'body 不能为空';
  const ev = Array.isArray(evidence) ? evidence.filter(Boolean) : [];
  if (ev.length === 0) return 'evidence 不能为空：至少写一条证据（会话日期/文件路径/命令）';
  if (String(body).length > 20000) return 'body 超过 20000 字符，请拆成多篇';
  return null;
}

async function updateMoc(memoryRoot, project, rel, label) {
  if (!project) return 'skipped';
  const mocPath = path.join(memoryRoot, '10-Projects', project, '_MOC.md');
  if (!(await pathExists(mocPath))) return 'skipped';
  const text = await fsp.readFile(mocPath, 'utf8');
  const link = `Sessions/${path.basename(rel)}`;
  if (text.includes(link)) return 'exists';
  const line = `- [${label}](${link}) — ${localDate()}`;
  const next = `${text.replace(/\s*$/, '')}\n${line}\n`;
  await writeAtomic(mocPath, next);
  return 'updated';
}

/**
 * @param {{ memoryRoot: string, docs: Iterable<object>, input: object }} params
 */
export async function writeNote({ memoryRoot, docs, input }) {
  const type = String(input.type || '').trim();
  const title = String(input.title || '').trim();
  const bodyRaw = String(input.body || '').replace(/^---[\s\S]*?\n---\n?/, '').trim();
  const project = input.project ? String(input.project).trim() : '';
  const evidence = Array.isArray(input.evidence) ? input.evidence.map(String) : [];
  const tags = Array.isArray(input.tags) ? input.tags.map(String).filter(Boolean).slice(0, 8) : [];
  const status = ALLOWED_STATUS.includes(input.status) ? input.status : 'active';
  const mode = input.mode === 'append' || input.mode === 'force' ? input.mode : 'create';

  const problem = validate({ type, title, body: bodyRaw, evidence });
  if (problem) return { ok: false, error: problem };

  const similar = findSimilar(docs, { title, type });
  if (similar.length > 0 && normalizeTitle(similar[0].title) === normalizeTitle(title) && mode !== 'force') {
    return {
      ok: false,
      error: '记忆库里已有同名笔记，未写入。请改标题，或用 mode=append 追加到今天的会话日志。',
      similar,
    };
  }

  const target = targetFor({ type, project, title });
  if (target.error) return { ok: false, error: target.error, similar };
  const abs = path.join(memoryRoot, target.rel);
  const { date, hhmm } = localDateTime();
  const exists = await pathExists(abs);

  if (target.kind === 'session-append') {
    if (exists) {
      if (mode === 'create' && !input.forceAppend) {
        return {
          ok: false,
          error: `${target.rel} 已存在。会话日志同日只允许一篇：用 mode=append 追加小节，或改 project/日期。`,
          similar,
          existing: target.rel,
        };
      }
      const old = await fsp.readFile(abs, 'utf8');
      const section = `\n## ${hhmm} ${title}\n\n${bodyRaw}\n`;
      await writeAtomic(abs, `${old.replace(/\s*$/, '')}\n${section}`);
      const moc = await updateMoc(memoryRoot, project, target.rel, `${hhmm} ${title}`);
      return { ok: true, action: 'appended', path: abs, rel: target.rel, moc, similar };
    }
  } else if (exists && mode !== 'force') {
    return {
      ok: false,
      error: `${target.rel} 已存在。确认要覆盖请传 mode=force（会先备份为 .bak）。`,
      similar,
      existing: target.rel,
    };
  }

  if (exists && mode === 'force' && target.kind !== 'session-append') {
    await writeAtomic(`${abs}.bak-${Date.now().toString(36)}`, await fsp.readFile(abs, 'utf8'));
  }

  const meta = {
    title,
    type,
    status,
    created: date,
    updated: date,
    tags,
    project,
    source: evidence.join(' ; '),
  };
  const content = serializeNote(meta, bodyRaw);
  await writeAtomic(abs, content);
  const moc = target.kind === 'session-append'
    ? await updateMoc(memoryRoot, project, target.rel, `${hhmm} ${title}`)
    : 'skipped';
  return { ok: true, action: exists ? 'overwritten' : 'created', path: abs, rel: target.rel, moc, similar };
}
