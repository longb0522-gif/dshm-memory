/**
 * 极简 frontmatter 解析/序列化。
 *
 * 只支持本工作区实际用到的 YAML 子集（DSH.md 附录 B）：
 *   title / type / status / created / updated / tags / project / source
 * 不引 yaml 依赖：端侧插件要零依赖，且解析失败必须降级而不是抛错。
 */

const KEY_RE = /^([A-Za-z_][\w-]*):\s*(.*)$/;
const ITEM_RE = /^\s*-\s+(.*)$/;

function unquote(value) {
  let v = String(value).trim();
  if (v.length >= 2 && ((v.startsWith("'") && v.endsWith("'")) || (v.startsWith('"') && v.endsWith('"')))) {
    v = v.slice(1, -1);
  }
  return v;
}

function parseInlineArray(value) {
  const inner = value.slice(1, -1).trim();
  if (!inner) return [];
  return splitTopLevel(inner).map((item) => unquote(item)).filter(Boolean);
}

function splitTopLevel(text) {
  const out = [];
  let buffer = '';
  let quote = '';
  for (const ch of text) {
    if (quote) {
      buffer += ch;
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      buffer += ch;
      continue;
    }
    if (ch === ',') {
      out.push(buffer);
      buffer = '';
      continue;
    }
    buffer += ch;
  }
  if (buffer.trim()) out.push(buffer);
  return out;
}

/**
 * @param {string} text 完整文件内容
 * @returns {{ data: Record<string, string|string[]>, body: string, hasFrontmatter: boolean }}
 */
export function parseFrontmatter(text) {
  const source = String(text || '');
  if (!source.startsWith('---')) return { data: {}, body: source, hasFrontmatter: false };
  const end = source.indexOf('\n---', 3);
  if (end < 0) return { data: {}, body: source, hasFrontmatter: false };
  const head = source.slice(3, end);
  const body = source.slice(end + 5).replace(/^\r?\n/, '');
  const data = {};
  let lastKey = '';
  for (const rawLine of head.split(/\r?\n/)) {
    const line = rawLine.replace(/\s+$/, '');
    if (!line.trim()) continue;
    const kv = KEY_RE.exec(line);
    if (kv) {
      const key = kv[1];
      const value = kv[2].trim();
      lastKey = key;
      if (value.startsWith('[') && value.endsWith(']')) data[key] = parseInlineArray(value);
      else data[key] = unquote(value);
      continue;
    }
    const item = ITEM_RE.exec(line);
    if (item && lastKey) {
      if (!Array.isArray(data[lastKey])) data[lastKey] = data[lastKey] ? [data[lastKey]] : [];
      data[lastKey].push(unquote(item[1]));
    }
  }
  return { data, body, hasFrontmatter: true };
}

export function firstHeading(body) {
  for (const line of String(body || '').split(/\r?\n/)) {
    const m = /^#{1,3}\s+(.+)$/.exec(line);
    if (m) return m[1].trim();
  }
  return '';
}

export function firstParagraph(body) {
  const lines = String(body || '').split(/\r?\n/);
  const out = [];
  let started = false;
  for (const line of lines) {
    const t = line.trim();
    if (!t) {
      if (started) break;
      continue;
    }
    if (t.startsWith('#') || t.startsWith('---') || t.startsWith('```')) continue;
    if (t.startsWith('|')) continue;
    started = true;
    out.push(t);
    if (out.join(' ').length > 240) break;
  }
  return out.join(' ').replace(/[*_`>#-]/g, '').trim();
}

function yamlScalar(value) {
  const s = String(value ?? '');
  if (s === '') return "''";
  if (/[:#\[\]{},&*!|>'"%@`]/.test(s) || /^\s|\s$/.test(s) || /^(true|false|null|~|-?\d+(\.\d+)?)$/i.test(s)) {
    return `'${s.replace(/'/g, "''")}'`;
  }
  return s;
}

export function serializeNote(meta, body) {
  const lines = ['---'];
  lines.push(`title: ${yamlScalar(meta.title)}`);
  lines.push(`type: ${meta.type}`);
  lines.push(`status: ${meta.status || 'active'}`);
  lines.push(`created: ${meta.created}`);
  lines.push(`updated: ${meta.updated || meta.created}`);
  const tags = Array.isArray(meta.tags) ? meta.tags.filter(Boolean) : [];
  lines.push(`tags: [${tags.join(', ')}]`);
  if (meta.project) lines.push(`project: ${yamlScalar(meta.project)}`);
  if (meta.source) lines.push(`source: ${yamlScalar(meta.source)}`);
  lines.push('---', '');
  lines.push(String(body || '').trim());
  lines.push('');
  return lines.join('\n');
}
