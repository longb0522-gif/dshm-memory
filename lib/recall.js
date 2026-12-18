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

const INDEX_CACHE = new WeakMap();

/**
 * 一次性建倒排表：term -> Map(docIndex -> 字段加权)。
 * 按 docs Map 实例缓存：索引重建（新 Map）自动失效，旧 Map 由 GC 回收。
 * 这是 M3 的性能修复——原实现每次查询都对全部文档重新分词，43 篇要 ~100ms。
 */
function searchIndex(docs) {
  const cacheKey = docs instanceof Map ? docs : null;
  if (cacheKey && INDEX_CACHE.has(cacheKey)) return INDEX_CACHE.get(cacheKey);
  const list = docs instanceof Map ? [...docs.values()] : [...docs];
  const sets = new Array(list.length);
  const postings = new Map();
  for (let i = 0; i < list.length; i += 1) {
    const set = fieldSets(list[i]);
    sets[i] = set;
    const bump = (term, weight) => {
      let entry = postings.get(term);
      if (!entry) {
        entry = new Map();
        postings.set(term, entry);
      }
      entry.set(i, (entry.get(i) || 0) + weight);
    };
    for (const term of set.title) bump(term, 3);
    for (const term of set.tags) bump(term, 2);
    for (const term of set.headings) bump(term, 1.5);
    for (const term of set.text) bump(term, 1);
  }
  const built = { list, sets, postings };
  if (cacheKey) INDEX_CACHE.set(cacheKey, built);
  return built;
}

/**
 * @param {Iterable<object>|Map<string, object>} docs
 * @param {string} query
 * @param {{ limit?: number, project?: string, type?: string }} [options]
 */
export function search(docs, query, options = {}) {
  const limit = Math.min(Math.max(Number(options.limit) || 6, 1), 20);
  const q = String(query || '').trim();
  if (!q) return { hits: [], total: 0, terms: [] };
  const terms = tokenize(q, { uni: q.length <= 2 });
  if (terms.length === 0) return { hits: [], total: 0, terms: [] };

  const { list, sets, postings } = searchIndex(docs);
  const N = list.length;
  if (N === 0) return { hits: [], total: 0, terms };

  const scores = new Map();
  const whyByDoc = new Map();
  for (const term of terms) {
    const post = postings.get(term);
    if (!post) continue;
    const idf = Math.log(1 + (N - post.size + 0.5) / (post.size + 0.5));
    for (const [i, weight] of post) {
      const doc = list[i];
      if (options.project && doc.project !== options.project) continue;
      if (options.type && doc.type !== options.type) continue;
      scores.set(i, (scores.get(i) || 0) + idf * weight);
      let why = whyByDoc.get(i);
      if (!why) {
        why = new Set();
        whyByDoc.set(i, why);
      }
      const set = sets[i];
      if (set.title.has(term)) why.add('title');
      if (set.tags.has(term)) why.add('tag');
      if (set.headings.has(term)) why.add('heading');
    }
  }

  const scored = [];
  for (const [i, baseScore] of scores) {
    const doc = list[i];
    let score = baseScore;
    const ageDays = (Date.now() - (doc.mtimeMs || 0)) / 86400000;
    if (ageDays >= 0 && ageDays < 14) score *= 1.05;
    if (doc.status === 'superseded' || doc.status === 'archived') score *= 0.4;
    scored.push({ doc, score, why: [...(whyByDoc.get(i) || [])] });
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

/** 常驻提示用的索引摘要（默认 ≤700 字符；300 字版本可用 config.summaryMaxChars 切回）。 */
export function buildSummary(docs, { max = 700 } = {}) {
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
    .filter((doc) => doc.type !== 'moc'
      && !doc.rel.startsWith('00-Inbox/')
      && doc.status !== 'superseded'
      && doc.status !== 'archived')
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
