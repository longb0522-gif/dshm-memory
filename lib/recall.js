/**
 * 关键词召回（BM25 简化版，零依赖）。
 *
 * 为什么不用向量 / jieba：
 * · 端侧没有 embedding 服务，sqlite-vec 无鸿蒙构件（prime-memory 实测降级过）；
 * · jieba 原生模块加载不稳定（历史记录：加载失败回退 CJK 二元组）。
 * 所以直接把 CJK 二元组当唯一分词口径，行为可预测、可回归测试。
 */

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff]+/g;
const LATIN_RE = /[a-z0-9][a-z0-9_+.-]{1,}/g;

export function tokenize(text, { uni = false } = {}) {
  const source = String(text || '').toLowerCase();
  const out = new Set();
  for (const m of source.matchAll(LATIN_RE)) out.add(m[0]);
  for (const m of source.matchAll(CJK_RE)) {
    const run = m[0];
    for (let i = 0; i < run.length; i += 1) {
      if (uni || run.length === 1) out.add(run[i]);
      if (i + 1 < run.length) out.add(run.slice(i, i + 2));
    }
  }
  return [...out];
}

function fieldSets(doc) {
  return {
    title: new Set(tokenize(doc.title, { uni: true })),
    tags: new Set(tokenize((doc.tags || []).join(' '), { uni: true })),
    headings: new Set(tokenize((doc.headings || []).join(' '), { uni: true })),
    text: new Set(tokenize(doc.text || '', { uni: true })),
  };
}

/**
 * @param {Iterable<object>} docs
 * @param {string} query
 * @param {{ limit?: number, project?: string, type?: string }} [options]
 */
export function search(docs, query, options = {}) {
  const limit = Math.min(Math.max(Number(options.limit) || 6, 1), 20);
  const q = String(query || '').trim();
  if (!q) return { hits: [], total: 0, terms: [] };
  const terms = tokenize(q, { uni: q.length <= 2 });
  if (terms.length === 0) return { hits: [], total: 0, terms: [] };

  let pool = docs instanceof Map ? [...docs.values()] : [...docs];
  if (options.project) pool = pool.filter((d) => d.project === options.project);
  if (options.type) pool = pool.filter((d) => d.type === options.type);
  const total = pool.length;
  if (total === 0) return { hits: [], total: 0, terms };

  const fields = pool.map(fieldSets);
  const df = new Map();
  for (const set of fields) {
    for (const term of terms) {
      if (set.title.has(term) || set.tags.has(term) || set.headings.has(term) || set.text.has(term)) {
        df.set(term, (df.get(term) || 0) + 1);
      }
    }
  }

  const scored = [];
  for (let i = 0; i < pool.length; i += 1) {
    const doc = pool[i];
    const set = fields[i];
    let score = 0;
    const why = new Set();
    for (const term of terms) {
      const freq = df.get(term) || 0;
      const idf = Math.log(1 + (total - freq + 0.5) / (freq + 0.5));
      let tf = 0;
      if (set.title.has(term)) { tf += 3; why.add('title'); }
      if (set.tags.has(term)) { tf += 2; why.add('tag'); }
      if (set.headings.has(term)) { tf += 1.5; why.add('heading'); }
      if (set.text.has(term)) tf += 1;
      if (tf > 0) score += idf * tf;
    }
    if (score <= 0) continue;
    const ageDays = (Date.now() - (doc.mtimeMs || 0)) / 86400000;
    if (ageDays >= 0 && ageDays < 14) score *= 1.05;
    if (doc.status === 'superseded' || doc.status === 'archived') score *= 0.4;
    scored.push({ doc, score, why: [...why] });
  }
  scored.sort((a, b) => b.score - a.score);
  return {
    hits: scored.slice(0, limit).map((hit) => ({
      path: hit.doc.rel,
      title: hit.doc.title,
      type: hit.doc.type,
      project: hit.doc.project,
      status: hit.doc.status,
      score: Math.round(hit.score * 100) / 100,
      snippet: hit.doc.summary || '',
      why: hit.why,
    })),
    total: scored.length,
    terms,
  };
}

/** 常驻提示用的索引摘要（≤ 300 字符）。 */
export function buildSummary(docs, { max = 300 } = {}) {
  const list = docs instanceof Map ? [...docs.values()] : [...docs];
  if (list.length === 0) return '';
  const projects = new Map();
  for (const doc of list) {
    if (!doc.project) continue;
    const hit = projects.get(doc.project) || { count: 0, latest: null };
    hit.count += 1;
    if (!hit.latest || (doc.mtimeMs || 0) > (hit.latest.mtimeMs || 0)) hit.latest = doc;
    projects.set(doc.project, hit);
  }
  const recent = list
    .filter((doc) => doc.type !== 'moc' && !doc.rel.startsWith('00-Inbox/'))
    .sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0))
    .slice(0, 3);
  const inbox = list.filter((doc) => doc.rel.startsWith('00-Inbox/') && !/_Inbox\.md$/.test(doc.rel)).length;

  const header = '【工作区记忆库｜dshm-memory】';
  const footer = `共 ${list.length} 篇。要细节→memory_search；读全文→memory_open；要记→memory_write。`;
  let projectLabels = [...projects.entries()]
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 4)
    .map(([name, info]) => `${name}(${info.count})`);
  let recentLabels = recent
    .slice(0, 2)
    .map((doc) => `${doc.project ? `${doc.project}/` : ''}${doc.title}`);
  let inboxCount = inbox;

  const assemble = () => {
    const lines = [header];
    if (projectLabels.length > 0) lines.push(`项目：${projectLabels.join('、')}`);
    if (recentLabels.length > 0) lines.push(`最近：${recentLabels.join('；')}`);
    if (inboxCount > 0) lines.push(`待归类：00-Inbox ${inboxCount} 条`);
    lines.push(footer);
    return lines.join('\n');
  };

  // 先砍"最近"，再砍项目，最后砍 inbox——页脚（工具提示）永远保留。
  let text = assemble();
  while (text.length > max && (recentLabels.length > 0 || projectLabels.length > 1 || inboxCount > 0)) {
    if (recentLabels.length > 0) recentLabels = [];
    else if (projectLabels.length > 1) projectLabels = projectLabels.slice(0, projectLabels.length - 1);
    else if (inboxCount > 0) inboxCount = 0;
    text = assemble();
  }
  return text.length > max ? text.slice(0, max) : text;
}
