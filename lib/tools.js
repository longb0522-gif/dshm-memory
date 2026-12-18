/**
 * 模型可见工具：memory_search / memory_open / memory_write / memory_status。
 *
 * 不依赖 `@deepseek-ai/dsh-tools` 的 defineTool：那张契约的核心只是
 * { name, description, parameters(JSON Schema), output:{schema,render}, execute }，
 * 自己构造可以避免插件在 profile 里解析不到宿主包而整条挂掉。
 */
import path from 'node:path';
import { cap, PLUGIN_VERSION } from './util.js';
import { tokenize } from './recall.js';
import { writeNote } from './writer.js';

function textBlock(text) {
  return [{ type: 'text', text: String(text) }];
}

function tool(options) {
  return {
    name: options.name,
    description: options.description,
    parameters: options.parameters,
    output: { schema: options.output.schema, render: options.output.render },
    async execute(args, exec) {
      return options.execute(args, exec);
    },
  };
}

const str = (description) => ({ type: 'string', description });
const num = (description) => ({ type: 'number', description });
const strArray = (description) => ({ type: 'array', items: { type: 'string' }, description });

const HIT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['path', 'title', 'type', 'score'],
  properties: {
    path: { type: 'string' },
    title: { type: 'string' },
    type: { type: 'string' },
    project: { type: 'string' },
    status: { type: 'string' },
    score: { type: 'number' },
    snippet: { type: 'string' },
    section: { type: 'string' },
    why: { type: 'array', items: { type: 'string' } },
  },
};

const SIMILAR_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['path', 'title'],
  properties: {
    path: { type: 'string' },
    title: { type: 'string' },
    type: { type: 'string' },
    project: { type: 'string' },
    similarity: { type: 'number' },
  },
};

/**
 * 按 query 选小节（`## ` 分段），而不是把整篇塞进上下文。
 * 返回保持原文顺序；命中的标题权重 ×3。
 */
function pickSections(text, query, maxChars) {
  const lines = String(text).split(/\r?\n/);
  const sections = [];
  let current = { heading: '', lines: [], start: 0 };
  for (let i = 0; i < lines.length; i += 1) {
    if (/^##\s+/.test(lines[i])) {
      sections.push(current);
      current = { heading: lines[i].replace(/^##\s+/, ''), lines: [lines[i]], start: i };
    } else {
      current.lines.push(lines[i]);
    }
  }
  sections.push(current);
  const terms = tokenize(query, { uni: String(query).length <= 2 });
  const scored = sections.map((section, index) => {
    const body = section.lines.join('\n');
    let score = 0;
    for (const term of terms) {
      if (!term) continue;
      if (section.heading.includes(term)) score += 3;
      else if (body.includes(term)) score += 1;
    }
    return { index, section, score, body };
  });
  const ranked = scored.filter((item) => item.score > 0).sort((a, b) => b.score - a.score);
  const chosen = new Set();
  let used = 0;
  for (const item of ranked) {
    if (used + item.body.length > maxChars && chosen.size > 0) continue;
    chosen.add(item.index);
    used += item.body.length;
    if (used >= maxChars) break;
  }
  const picked = scored.filter((item) => chosen.has(item.index));
  return {
    content: picked.map((item) => item.body.trim()).join('\n\n'),
    count: picked.length,
  };
}

/**
 * 为检索命中生成「真正相关的片段」：按 `## ` 分节，优先取命中 query 的小节。
 * 返回 { section, snippet }；未命中任何小节时返回空片段（由调用方回退索引摘要）。
 */
function pickMatch(text, query, maxChars = 220) {
  const body = String(text || '').replace(/^---[\s\S]*?\n---\n?/, '');
  const lines = body.split(/\r?\n/);
  const sections = [];
  let current = { heading: '', lines: [] };
  for (const line of lines) {
    if (/^##\s+/.test(line)) {
      sections.push(current);
      current = { heading: line.replace(/^##\s+/, '').trim(), lines: [line] };
    } else {
      current.lines.push(line);
    }
  }
  sections.push(current);
  const terms = tokenize(query, { uni: String(query).length <= 2 });
  let best = null;
  for (const section of sections) {
    const heading = section.heading;
    const bodyText = section.lines.slice(heading ? 1 : 0).join('\n');
    const haystack = `${heading}\n${bodyText}`.toLowerCase();
    let score = 0;
    for (const term of terms) {
      if (!term) continue;
      if (heading.toLowerCase().includes(term)) score += 3;
      else if (haystack.includes(term)) score += 1;
    }
    if (score > 0 && (!best || score > best.score)) best = { score, heading, bodyText };
  }
  if (!best) return { section: '', snippet: '' };
  let snippet = best.bodyText.replace(/\s+/g, ' ').trim();
  if (!snippet) snippet = best.heading.replace(/\s+/g, ' ').trim();
  if (snippet.length > maxChars) {
    const lower = snippet.toLowerCase();
    const term = terms.find((item) => item && lower.includes(item.toLowerCase()));
    if (term) {
      const idx = Math.max(0, lower.indexOf(term.toLowerCase()) - Math.min(80, Math.floor(maxChars / 3)));
      snippet = (idx > 0 ? '…' : '') + snippet.slice(idx);
    }
    snippet = cap(snippet, maxChars);
  }
  return { section: best.heading, snippet };
}

/**
 * @param {{ ctx: any, ensureIndex: (root: string, opts?: { force?: boolean }) => Promise<any>,
 *           workspaceOf: (exec: any) => Promise<any>, openMaxChars?: () => number }} runtime
 */
export function createTools(runtime) {
  const tools = [];

  tools.push(tool({
    name: 'memory_search',
    description: '在工作区 Memory/ 记忆库里按关键词检索（只读）。返回命中的笔记路径、标题、类型、片段。'
      + '需要历史结论、过去决策、别人踩过的坑时先调用它；没有命中就如实说"记忆库里没有"，不要编。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: str('检索词，中文/英文均可，多个词空格分隔'),
        project: str('只在该项目（10-Projects/<项目名>）内检索'),
        type: str('只检索某类型：session / decision / insight / resource / area / moc'),
        limit: num('返回条数 1-20，默认 6'),
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['hits', 'total'],
        properties: {
          hits: { type: 'array', items: HIT_SCHEMA },
          total: { type: 'number' },
          note: { type: 'string' },
        },
      },
      render: (args, value) => {
        if (value.note && value.hits.length === 0) return textBlock(value.note);
        if (value.hits.length === 0) return textBlock(`没有找到与「${args.query}」相关的记忆（共检索 0 条命中）。`);
        const lines = [`命中 ${value.total} 条，显示前 ${value.hits.length} 条：`];
        for (const hit of value.hits) {
          lines.push(`\n- **${hit.title}**（${hit.type}${hit.project ? ` / ${hit.project}` : ''}，score ${hit.score}）`);
          lines.push(`  \`Memory/${hit.path}\``);
          if (hit.status && hit.status !== 'active') lines.push(`  状态：${hit.status}`);
          if (hit.section) lines.push(`  小节：${hit.section}`);
          if (hit.snippet) lines.push(`  ${cap(hit.snippet, 200)}`);
        }
        lines.push('\n要读全文：memory_open(path)。');
        return textBlock(lines.join('\n'));
      },
    },
    async execute(args, exec) {
      const ws = await runtime.workspaceOf(exec);
      if (!ws) return { hits: [], total: 0, note: '当前会话没有工作区目录，无法定位 Memory/。' };
      const idx = await runtime.ensureIndex(ws.root);
      if (!idx.ok) return { hits: [], total: 0, note: idx.note };
      const result = runtime.search(idx.docs, String(args.query || ''), {
        project: args.project ? String(args.project) : '',
        type: args.type ? String(args.type) : '',
        limit: args.limit,
      });
      if (result.total === 0) {
        return { hits: [], total: 0, note: `记忆库里没有匹配「${args.query}」的记录（已索引 ${idx.docs.size} 篇）。` };
      }
      let hits = result.hits;
      if (typeof runtime.readNote === 'function') {
        hits = await Promise.all(hits.map(async (hit) => {
          try {
            const text = await runtime.readNote(ws.root, hit.path);
            if (text) {
              const matched = pickMatch(text, String(args.query || ''));
              if (matched.snippet) {
                return {
                  ...hit,
                  ...(matched.section ? { section: matched.section } : {}),
                  snippet: matched.snippet,
                };
              }
            }
          } catch {
            /* 单篇读取失败：保留索引摘要，不影响其它命中 */
          }
          return hit;
        }));
      }
      return { hits, total: result.total };
    },
  }));

  tools.push(tool({
    name: 'memory_open',
    description: '读取 Memory/ 里一篇笔记（只读）。默认最多返回 4000 字符；笔记更长时传 query 只取相关小节，'
      + '或传 maxChars 提高上限。别为了"看一下"把整篇长笔记拉进上下文。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['path'],
      properties: {
        path: str('相对 Memory/ 的路径，如 10-Projects/股市分析/Sessions/2026-12-03.md'),
        query: str('只取与这些词相关的小节（按 ## 分段）'),
        maxChars: num('返回上限 500-20000，默认 4000'),
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['path', 'content', 'truncated'],
        properties: {
          path: { type: 'string' },
          title: { type: 'string' },
          content: { type: 'string' },
          truncated: { type: 'boolean' },
          chars: { type: 'number' },
          sections: { type: 'number' },
          note: { type: 'string' },
        },
      },
      render: (args, value) => textBlock(
        `# ${value.title || value.path}\n\`Memory/${value.path}\`\n\n${value.content}`
        + (value.note ? `\n\n> ${value.note}` : ''),
      ),
    },
    async execute(args, exec) {
      const ws = await runtime.workspaceOf(exec);
      if (!ws) throw new Error('当前会话没有工作区目录');
      const rel = String(args.path || '').replace(/^Memory\//, '').trim();
      if (!rel || rel.includes('..') || path.isAbsolute(rel)) throw new Error('path 必须是 Memory/ 内的相对路径');
      const text = await runtime.readNote(ws.root, rel);
      if (text === null) throw new Error(`没有这篇笔记：Memory/${rel}`);
      const configured = typeof runtime.openMaxChars === 'function' ? runtime.openMaxChars() : 4000;
      const maxChars = Math.min(Math.max(Number(args.maxChars) || configured, 500), 20000);

      let content = text;
      let sections = 0;
      let note = '';
      if (text.length > maxChars) {
        const query = String(args.query || '').trim();
        if (query) {
          const picked = pickSections(text, query, maxChars);
          if (picked.count > 0) {
            content = picked.content;
            sections = picked.count;
            note = `全文 ${text.length} 字符，已按 query 截取 ${picked.count} 个小节。`;
          } else {
            content = text.slice(0, maxChars);
            note = `全文 ${text.length} 字符，query 未命中任何小节，返回开头 ${maxChars} 字符。`;
          }
        } else {
          content = text.slice(0, maxChars);
          note = `全文 ${text.length} 字符，已截断；传 query 可只取相关小节。`;
        }
      }
      const truncated = content.length < text.length;
      return {
        path: rel,
        title: runtime.titleOf(rel, text),
        content,
        truncated,
        chars: text.length,
        sections,
        ...(note ? { note } : {}),
      };
    },
  }));

  tools.push(tool({
    name: 'memory_write',
    description: '把一条结论写进工作区 Memory/ 记忆库（会校验 frontmatter、查重、原子落盘）。'
      + '只在用户明确说"记住/以后都这样"，或本轮产生了可复用的决策、洞察、坑时才调用。'
      + '会话日志（type=session）当天只能有一篇，二次写入请传 mode=append；evidence 必填。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['type', 'title', 'body', 'evidence'],
      properties: {
        type: str('session（项目会话日志）/ decision（ADR）/ insight / resource / area'),
        title: str('一句话标题，写进关键词'),
        body: str('笔记正文：先一句话结论，再证据与细节'),
        project: str('type=session 时必填，对应 10-Projects/<项目名>'),
        evidence: strArray('证据：会话日期、文件路径、命令或 URL，至少一条'),
        tags: strArray('少量稳定标签，如 project/记忆插件、type/decision'),
        status: str('active（默认）/ done / superseded / archived'),
        mode: str('create（默认）/ append（追加到今天的会话日志）/ force（覆盖同名笔记，先备份）'),
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok'],
        properties: {
          ok: { type: 'boolean' },
          error: { type: 'string' },
          path: { type: 'string' },
          rel: { type: 'string' },
          action: { type: 'string' },
          moc: { type: 'string' },
          existing: { type: 'string' },
          similar: { type: 'array', items: SIMILAR_SCHEMA },
          note: { type: 'string' },
        },
      },
      render: (args, value) => {
        if (!value.ok) {
          const lines = [`未写入：${value.error}`];
          if (value.similar?.length) {
            lines.push('相近笔记：');
            for (const item of value.similar) lines.push(`- ${item.path}（${item.title}，相似度 ${item.similarity ?? '-'}）`);
          }
          if (value.existing) lines.push(`现有文件：Memory/${value.existing}`);
          return textBlock(lines.join('\n'));
        }
        return textBlock(`已写入（${value.action}）：\`Memory/${value.rel}\`${value.moc === 'updated' ? '\n已同步项目 _MOC 链接。' : ''}`);
      },
    },
    async execute(args, exec) {
      const agent = exec?.agent;
      const parent = agent?.session?.header?.parentSession;
      if (parent) throw new Error('子代理不允许写记忆库，请把结论交回主会话由主代理写入。');
      const ws = await runtime.workspaceOf(exec);
      if (!ws) throw new Error('当前会话没有工作区目录，无法定位 Memory/');
      const idx = await runtime.ensureIndex(ws.root);
      if (!idx.ok) throw new Error(idx.note);
      const result = await writeNote({
        memoryRoot: idx.memoryRoot,
        docs: idx.docs.values(),
        input: args,
      });
      if (result.ok) await runtime.ensureIndex(ws.root, { force: true });
      return result;
    },
  }));

  tools.push(tool({
    name: 'memory_status',
    description: '查看工作区记忆库的索引状态（篇数、项目、最近更新、待归类条数）。只读。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok'],
        properties: {
          ok: { type: 'boolean' },
          version: { type: 'string' },
          root: { type: 'string' },
          docs: { type: 'number' },
          projects: { type: 'number' },
          inbox: { type: 'number' },
          builtAt: { type: 'string' },
          note: { type: 'string' },
        },
      },
      render: (args, value) => {
        if (!value.ok) return textBlock(value.note || '记忆库不可用');
        return textBlock([
          ...(value.version ? [`版本：${value.version}`] : []),
          `记忆库：${value.root}`,
          `篇数：${value.docs}（项目 ${value.projects}）`,
          `待归类：00-Inbox ${value.inbox} 条`,
          `索引时间：${value.builtAt || '未知'}`,
        ].join('\n'));
      },
    },
    async execute(args, exec) {
      const ws = await runtime.workspaceOf(exec);
      if (!ws) return { ok: false, note: '当前会话没有工作区目录。' };
      const idx = await runtime.ensureIndex(ws.root);
      if (!idx.ok) return { ok: false, note: idx.note };
      const docs = [...idx.docs.values()];
      const projects = new Set(docs.map((doc) => doc.project).filter(Boolean));
      const inbox = docs.filter((doc) => doc.rel.startsWith('00-Inbox/') && !/_Inbox\.md$/.test(doc.rel)).length;
      return {
        ok: true,
        version: PLUGIN_VERSION,
        /* 共享库时真实库可能不在 <ws>/Memory ⇒ 必须报实际索引到的 memoryRoot，
           否则 status 会显示一个不存在的路径，看起来像"共享没生效"。 */
        root: idx.memoryRoot || `${ws.root}/Memory`,
        docs: docs.length,
        projects: projects.size,
        inbox,
        builtAt: idx.builtAt || '',
      };
    },
  }));

  return tools;
}
