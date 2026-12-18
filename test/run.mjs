/**
 * dshm-memory 离线自测（不依赖 DSH 宿主）。
 * 运行：node test/run.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { parseFrontmatter, serializeNote } from '../lib/frontmatter.js';
import { listMarkdown } from '../lib/scan.js';
import { buildIndex, loadIndex, indexDirFor } from '../lib/indexdb.js';
import { search, buildSummary, tokenize } from '../lib/recall.js';
import { writeNote, similarity, slugify, resolveProject, normalizeProjectName } from '../lib/writer.js';
import { createTools } from '../lib/tools.js';
import { resolveMemoryRoot } from '../lib/index.js';
import { localDate } from '../lib/util.js';

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`ok   ${name}`);
  } catch (error) {
    results.push({ name, ok: false, error });
    console.log(`FAIL ${name}\n     ${error && error.stack ? error.stack.split('\n').slice(0, 4).join('\n     ') : error}`);
  }
}

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'dshm-memory-test-'));
const memoryRoot = path.join(tmpRoot, 'Memory');

async function seed() {
  await fsp.mkdir(path.join(memoryRoot, '10-Projects', '股市分析', 'Sessions'), { recursive: true });
  await fsp.mkdir(path.join(memoryRoot, '10-Projects', '记忆插件'), { recursive: true });
  await fsp.mkdir(path.join(memoryRoot, '10-Projects', 'MOC测试'), { recursive: true });
  await fsp.mkdir(path.join(memoryRoot, '30-Resources', 'Decisions'), { recursive: true });
  await fsp.mkdir(path.join(memoryRoot, '00-Inbox'), { recursive: true });
  await fsp.mkdir(path.join(memoryRoot, '.virtfs_metadata'), { recursive: true });
  await fsp.writeFile(path.join(memoryRoot, '_index.md'), '---\ntitle: 总入口\ntype: moc\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-01\ntags: []\n---\n\n# 总入口\n\n记忆库地图。\n', 'utf8');
  await fsp.writeFile(path.join(memoryRoot, '10-Projects', '股市分析', '_MOC.md'), `---
title: 股市分析 MOC
type: moc
status: active
created: 2026-12-01
updated: 2026-12-01
tags: [moc]
project: 股市分析
---

# 股市分析 — 项目地图

## 会话记录

- [2026-12-03 初版](Sessions/2026-12-03.md) — 2026-12-03

## 状态

- 测试夹具
`, 'utf8');
  await fsp.writeFile(path.join(memoryRoot, '10-Projects', '记忆插件', '_MOC.md'), `---
title: 记忆插件 MOC
type: moc
status: active
created: 2026-12-01
updated: 2026-12-01
tags: [moc]
project: 记忆插件
---

# 记忆插件 — 项目地图

## 会话记录

- 初始占位

## 状态

- 测试夹具
`, 'utf8');
  await fsp.writeFile(path.join(memoryRoot, '10-Projects', 'MOC测试', '_MOC.md'), `---
title: MOC 测试
type: moc
status: active
created: 2026-12-01
updated: 2026-12-01
tags: [moc]
project: MOC测试
---

# MOC 测试

## 会话记录

- 占位记录

## 决策

- 无

## 状态

- 状态占位
`, 'utf8');
  await fsp.writeFile(path.join(memoryRoot, '10-Projects', '股市分析', 'Sessions', '2026-12-03.md'), '---\ntitle: PIRS 基金净值接入\ntype: session\nstatus: active\ncreated: 2026-12-03\nupdated: 2026-12-03\ntags: [project/股市分析, stack/python]\nproject: 股市分析\n---\n\n# PIRS 基金净值接入\n\n结论：基金净值接入必须先只读预检，再用 python sqlite3 分批写入；赎回窗口按 7 天判断。\n', 'utf8');
  await fsp.writeFile(path.join(memoryRoot, '30-Resources', 'Decisions', 'ADR-20261201-etf.md'), '---\ntitle: ETF 日K 接入口径\ntype: decision\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-01\ntags: [type/decision]\n---\n\n# ETF 日K 接入口径\n\n结论：腾讯 fqkline 为主源，raw 2000 条上限，qfq/hfq 只有 640 条。\n', 'utf8');
  await fsp.writeFile(path.join(memoryRoot, '30-Resources', 'etf-fee.md'), '---\ntitle: ETF 费率速查\ntype: resource\nstatus: active\ncreated: 2026-12-05\nupdated: 2026-12-05\ntags: [resource]\n---\n\n# ETF 费率速查\n\n正文只讲费率表本身，不重复小节标题里的词。\n\n## 赎回费 7 天窗口\n\n表格略。\n', 'utf8');
  await fsp.writeFile(path.join(memoryRoot, '00-Inbox', '笔记.md'), '---\ntitle: 随手记\ntype: note\nstatus: active\ncreated: 2026-12-05\nupdated: 2026-12-05\ntags: []\n---\n\n待归类的一条。\n', 'utf8');
  // 伪元数据目录：必须被扫描排除
  await fsp.writeFile(path.join(memoryRoot, '.virtfs_metadata', 'ghost.md'), '---\ntitle: 鬼魂\ntype: note\n---\n\n不该被索引。\n', 'utf8');
}
await seed();
// 长笔记：用于 memory_open 的分段截取
const longParts = Array.from({ length: 10 }, (_, k) => `## 小节${k} 主题${k}\n\n${'正文内容。'.repeat(40)}${k === 7 ? '这里提到赎回窗口。' : ''}`);
await fsp.writeFile(
  path.join(memoryRoot, '30-Resources', 'long-note.md'),
  `---\ntitle: 长笔记分段测试\ntype: insight\nstatus: active\ncreated: 2026-12-06\nupdated: 2026-12-06\ntags: [insight]\n---\n\n# 长笔记分段测试\n\n首段结论。\n\n${longParts.join('\n\n')}\n`,
  'utf8',
);
await fsp.writeFile(
  path.join(memoryRoot, '30-Resources', 'snippet-test.md'),
  `---\ntitle: 检索片段测试\ntype: insight\nstatus: active\ncreated: 2026-12-06\nupdated: 2026-12-06\ntags: [insight]\n---\n\n# 检索片段测试\n\n首段摘要不含关键词。\n\n## 赎回规则说明\n\n这里详细说明赎回窗口为 7 天，超过后免赎回费。\n\n## 其他说明\n\n无关内容。\n`,
  'utf8',
);
const statusNote = (status, title, body) => `---\ntitle: ${title}\ntype: insight\nstatus: ${status}\ncreated: 2026-12-06\nupdated: 2026-12-06\ntags: [insight]\n---\n\n# ${title}\n\n## 状态卡测试词\n\n${body}\n`;
await fsp.writeFile(path.join(memoryRoot, '30-Resources', 'status-old.md'), statusNote('superseded', '旧状态卡 v1.2', '旧版本内容。'), 'utf8');
await fsp.writeFile(path.join(memoryRoot, '30-Resources', 'status-current.md'), statusNote('active', '当前状态卡 v2.2', '当前版本内容。'), 'utf8');

await test('memoryRoot 共享路径解析', () => {
  const shared = '/storage/example/shared/Memory';
  assert.equal(resolveMemoryRoot('/ws/a', { memoryRoot: shared }), path.normalize(shared));
  assert.equal(resolveMemoryRoot('/ws/a', {}), path.join('/ws/a', 'Memory'));
  assert.equal(resolveMemoryRoot('/ws/a', { memoryRoot: 'relative/Memory' }), path.join('/ws/a', 'Memory'));
});

const indexDir = indexDirFor(path.join(tmpRoot, 'home'), tmpRoot);
let built = null;

await test('frontmatter 解析与序列化往返', () => {
  const text = serializeNote({
    title: '带: 冒号的标题',
    type: 'decision',
    status: 'active',
    created: '2026-12-07',
    updated: '2026-12-07',
    tags: ['a', 'b'],
    project: '记忆插件',
    source: '会话 2026-12-07 ; /tmp/x.md',
  }, '正文第一行。\n\n第二段。');
  const parsed = parseFrontmatter(text);
  assert.equal(parsed.data.title, '带: 冒号的标题');
  assert.deepEqual(parsed.data.tags, ['a', 'b']);
  assert.equal(parsed.data.project, '记忆插件');
  assert.ok(parsed.body.includes('正文第一行。'));
});

await test('扫描排除 .virtfs_metadata', async () => {
  const files = await listMarkdown(memoryRoot);
  assert.ok(files.length >= 4);
  assert.ok(!files.some((f) => f.rel.includes('.virtfs_metadata')), '不应索引 .virtfs_metadata');
});

await test('索引构建 + 增量复用', async () => {
  const first = await buildIndex({ memoryRoot, indexDir, workspaceRoot: tmpRoot });
  assert.ok(first.docs.size >= 4);
  assert.equal(first.stats.parsed, first.docs.size);
  const second = await buildIndex({ memoryRoot, indexDir, workspaceRoot: tmpRoot, previous: await loadIndex(indexDir) });
  assert.equal(second.stats.parsed, 0, '第二次不应重新解析');
  assert.equal(second.stats.reused, second.docs.size);
  built = second;
});

await test('索引能感知修改与删除', async () => {
  const file = path.join(memoryRoot, '10-Projects', '股市分析', 'Sessions', '2026-12-03.md');
  await fsp.appendFile(file, '\n补充：卖出同理，份额只来自确认单。\n', 'utf8');
  await fsp.utimes(file, new Date(), new Date());
  await fsp.rm(path.join(memoryRoot, '00-Inbox', '笔记.md'));
  const next = await buildIndex({ memoryRoot, indexDir, workspaceRoot: tmpRoot, previous: await loadIndex(indexDir) });
  assert.equal(next.stats.parsed, 1, '只有被改的文件重解析');
  assert.ok(!next.docs.has('00-Inbox/笔记.md'));
  assert.ok(next.docs.get('10-Projects/股市分析/Sessions/2026-12-03.md').summary.includes('赎回'));
  built = next;
});

await test('tokenize 中英混排 + 二元组', () => {
  const terms = tokenize('赎回 window 7天');
  assert.ok(terms.includes('赎回'));
  assert.ok(terms.includes('window'));
  assert.ok(terms.includes('天'), '单字 CJK 也要进词表');
});

await test('召回排序：中文关键词', () => {
  const result = search(built.docs.values(), '基金赎回 7 天', { limit: 5 });
  assert.ok(result.total > 0);
  assert.equal(result.hits[0].path, '10-Projects/股市分析/Sessions/2026-12-03.md');
});

await test('召回排序：英文关键词', () => {
  const result = search(built.docs.values(), 'fqkline qfq', { limit: 5 });
  assert.ok(result.hits.some((hit) => hit.path.includes('ADR-20261201-etf')));
});

await test('召回：无命中要老实返回 0', () => {
  const result = search(built.docs.values(), '完全不存在的量子纠缠词');
  assert.equal(result.total, 0);
});

await test('M2：二级标题进索引、正文不进', () => {
  const doc = built.docs.get('30-Resources/etf-fee.md');
  assert.ok(doc, '新文档应被索引');
  assert.ok(doc.text.includes('赎回费 7 天窗口'), 'H2 全文要进索引');
  assert.ok(!doc.summary.includes('赎回费'), '首段之外的正文不应进首段');
  assert.equal(doc.headings[0], '赎回费 7 天窗口');
});

await test('M2：只出现在 H2 里的词也能召回', () => {
  const result = search(built.docs.values(), '赎回费窗口', { limit: 5 });
  assert.ok(result.hits.some((hit) => hit.path === '30-Resources/etf-fee.md'), 'H2 命中应进结果');
});

await test('摘要默认 ≤700，可配置压到 300', () => {
  const summary = buildSummary(built.docs);
  assert.ok(summary.length > 0 && summary.length <= 700, `默认摘要长度 ${summary.length}`);
  assert.ok(summary.includes('项目：'));
  assert.ok(summary.includes('memory_search'));
  assert.ok(!summary.includes('旧状态卡'), 'superseded 不应进入最近摘要');
  const short = buildSummary(built.docs, { max: 300 });
  assert.ok(short.length <= 300, `300 字配置长度 ${short.length}`);
  assert.ok(short.includes('memory_search'), '页脚工具提示不能被裁掉');
});

await test('写入：新建会话日志 + frontmatter 合规', async () => {
  const result = await writeNote({
    memoryRoot,
    docs: built.docs.values(),
    input: {
      type: 'session',
      title: '记忆插件 M1 设计',
      body: '结论：只读索引 Memory/，按需召回。',
      project: '记忆插件',
      evidence: ['会话 2026-12-07'],
      tags: ['project/记忆插件'],
    },
  });
  assert.equal(result.ok, true, result.error);
  const text = await fsp.readFile(result.path, 'utf8');
  const parsed = parseFrontmatter(text);
  assert.equal(parsed.data.type, 'session');
  assert.equal(parsed.data.project, '记忆插件');
  assert.equal(parsed.data.source, '会话 2026-12-07');
  assert.match(result.rel, /^10-Projects\/记忆插件\/Sessions\/\d{4}-\d{2}-\d{2}\.md$/);
});

await test('写入：项目不存在时拒绝且不建目录', async () => {
  const result = await writeNote({
    memoryRoot,
    docs: built.docs.values(),
    input: {
      type: 'session',
      title: '不应该写入的项目',
      body: 'x',
      project: '不存在的项目',
      evidence: ['测试'],
    },
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /项目不存在|规范项目/);
  assert.equal(fs.existsSync(path.join(memoryRoot, '10-Projects', '不存在的项目')), false);
});

await test('项目名称规范化与变体拒绝', async () => {
  assert.equal(normalizeProjectName(' 记忆插件 '), '记忆插件');
  assert.equal(normalizeProjectName('DSH—工作手册'), 'DSH-工作手册');
  const normalized = await resolveProject(memoryRoot, ' 记忆插件 ');
  assert.equal(normalized.ok, true);
  assert.equal(normalized.name, '记忆插件');
  const variant = await resolveProject(memoryRoot, '股市-分析');
  assert.equal(variant.ok, false);
  assert.ok(variant.suggestions.includes('股市分析'), '应提示相近的规范项目');
});

await test('writer 正确更新 MOC 与 updated', async () => {
  const mocPath = path.join(memoryRoot, '10-Projects', 'MOC测试', '_MOC.md');
  const before = await fsp.readFile(mocPath, 'utf8');
  assert.match(before, /updated: 2026-12-01/);
  const result = await writeNote({
    memoryRoot,
    docs: built.docs.values(),
    input: {
      type: 'session',
      title: 'MOC 链接测试',
      body: '正文结论。',
      project: 'MOC测试',
      evidence: ['测试 MOC'],
    },
  });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.moc, 'updated');
  const after = await fsp.readFile(mocPath, 'utf8');
  const link = `Sessions/${path.basename(result.rel)}`;
  assert.ok(after.includes(link), 'MOC 应有新会话链接');
  const sectionIdx = after.indexOf('## 会话记录');
  const linkIdx = after.indexOf(link);
  const decisionIdx = after.indexOf('## 决策');
  assert.ok(sectionIdx >= 0 && sectionIdx < linkIdx && linkIdx < decisionIdx, '链接应位于会话记录小节内');
  assert.ok(after.includes(`updated: ${localDate()}`), 'frontmatter updated 应更新为今天');
  assert.ok(!after.includes('updated: 2026-12-01'));
});

await test('写入：同名拒绝（先搜后写）', async () => {
  const again = await writeNote({
    memoryRoot,
    docs: built.docs.values(),
    input: {
      type: 'session',
      title: '记忆插件 M1 设计',
      body: '重复内容。',
      project: '记忆插件',
      evidence: ['会话 2026-12-07'],
    },
  });
  assert.equal(again.ok, false);
  assert.match(again.error, /已存在|同名/);
});

await test('写入：缺 evidence 必须拒绝', async () => {
  const bad = await writeNote({
    memoryRoot,
    docs: built.docs.values(),
    input: { type: 'insight', title: '没有证据的洞察', body: 'x', evidence: [] },
  });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /evidence/);
});

await test('写入：决策走 ADR 路径', async () => {
  const result = await writeNote({
    memoryRoot,
    docs: built.docs.values(),
    input: {
      type: 'decision',
      title: '记忆插件只索引 Memory',
      body: '结论：不索引代码与数据。',
      evidence: ['会话 2026-12-07'],
    },
  });
  assert.equal(result.ok, true, result.error);
  assert.match(result.rel, /^30-Resources\/Decisions\/ADR-\d{8}-记忆插件只索引-Memory\.md$/);
});

await test('相似度：近似标题能识别', () => {
  assert.ok(similarity('记忆插件 M1 设计', '记忆插件M1设计（终版）') > 0.6);
  assert.equal(slugify('a/b:c*d'), 'a-b-c-d');
});

await test('工具定义形状与执行', async () => {
  const runtime = {
    ensureIndex: async () => ({ ok: true, docs: built.docs, memoryRoot, builtAt: 'test' }),
    workspaceOf: async () => ({ root: tmpRoot, memoryRoot }),
    readNote: async (_root, rel) => fsp.readFile(path.join(memoryRoot, rel), 'utf8'),
    titleOf: (rel, text) => parseFrontmatter(text).data.title || rel,
    search: (docs, query, options) => search(docs.values(), query, options),
  };
  const tools = createTools(runtime);
  assert.deepEqual(tools.map((t) => t.name), ['memory_search', 'memory_open', 'memory_write', 'memory_status']);
  for (const item of tools) {
    assert.equal(typeof item.execute, 'function');
    assert.equal(item.parameters.type, 'object');
    assert.equal(item.output.schema.type, 'object');
    assert.equal(typeof item.output.render, 'function');
  }
  const searchTool = tools.find((t) => t.name === 'memory_search');
  const hit = await searchTool.execute({ query: '赎回' }, { agent: {} });
  assert.ok(hit.hits.length > 0);
  const target = hit.hits.find((item) => item.path.includes('2026-12-03'));
  assert.ok(target, '基金赎回那条应在结果里');

  const openTool = tools.find((t) => t.name === 'memory_open');
  const opened = await openTool.execute({ path: target.path }, { agent: {} });
  assert.ok(opened.content.includes('基金净值'));

  const writeTool = tools.find((t) => t.name === 'memory_write');
  await assert.rejects(
    () => writeTool.execute({ type: 'insight', title: 'x', body: 'y', evidence: ['e'] }, { agent: { session: { header: { parentSession: 'p' } } } }),
    /子代理不允许写记忆库/,
  );
});

await test('memory_status 返回共享库根目录', async () => {
  const shared = '/storage/example/shared/Memory';
  const runtime = {
    ensureIndex: async () => ({ ok: true, docs: new Map(), memoryRoot: shared, builtAt: 'test' }),
    workspaceOf: async () => ({ root: '/ws', memoryRoot: shared }),
    readNote: async () => '',
    titleOf: () => '',
    search: () => ({ hits: [], total: 0, terms: [] }),
  };
  const tool = createTools(runtime).find((t) => t.name === 'memory_status');
  const value = await tool.execute({}, { agent: {} });
  assert.equal(value.ok, true);
  assert.equal(value.root, shared);
});

await test('检索片段：命中 H2 小节且片段来自正文', async () => {
  const runtime = {
    ensureIndex: async () => ({ ok: true, docs: built.docs, memoryRoot, builtAt: 'test' }),
    workspaceOf: async () => ({ root: tmpRoot, memoryRoot }),
    readNote: async (_root, rel) => fsp.readFile(path.join(memoryRoot, rel), 'utf8'),
    titleOf: (rel, text) => parseFrontmatter(text).data.title || rel,
    search: (docs, query, options) => search(docs.values(), query, options),
  };
  const searchTool = createTools(runtime).find((t) => t.name === 'memory_search');
  const result = await searchTool.execute({ query: '赎回规则' }, { agent: {} });
  const hit = result.hits.find((item) => item.path === '30-Resources/snippet-test.md');
  assert.ok(hit, 'snippet-test 应命中');
  assert.equal(hit.section, '赎回规则说明');
  assert.ok(hit.snippet.includes('赎回窗口为 7 天'), '片段应来自命中 H2 小节正文');
  assert.ok(!hit.snippet.includes('首段摘要不含关键词'), '不应回退到不相关的首段');
  const blocks = searchTool.output.render({ query: '赎回规则' }, { hits: [hit], total: 1 });
  assert.ok(blocks[0].text.includes('小节：赎回规则说明'));
});

await test('旧状态卡 superseded 检索处理', async () => {
  const result = search(built.docs.values(), '状态卡测试词', { limit: 10 });
  const oldHit = result.hits.find((hit) => hit.path === '30-Resources/status-old.md');
  const currentHit = result.hits.find((hit) => hit.path === '30-Resources/status-current.md');
  assert.ok(oldHit && currentHit, '新旧状态卡都应命中');
  assert.equal(oldHit.status, 'superseded');
  assert.equal(currentHit.status, 'active');
  assert.ok(oldHit.score < currentHit.score, 'superseded 应降权');
  const runtime = {
    ensureIndex: async () => ({ ok: true, docs: built.docs, memoryRoot, builtAt: 'test' }),
    workspaceOf: async () => ({ root: tmpRoot, memoryRoot }),
    readNote: async () => '',
    titleOf: () => '',
    search: () => ({ hits: [], total: 0, terms: [] }),
  };
  const searchTool = createTools(runtime).find((t) => t.name === 'memory_search');
  const blocks = searchTool.output.render({ query: '状态卡测试词' }, { hits: [oldHit], total: 1 });
  assert.ok(blocks[0].text.includes('状态：superseded'), '渲染应标明旧状态');
});

await test('memory_open：长笔记默认截断、按 query 只取相关小节', async () => {
  const runtime = {
    ensureIndex: async () => ({ ok: true, docs: built.docs }),
    workspaceOf: async () => ({ root: tmpRoot, memoryRoot }),
    readNote: async (_root, rel) => fsp.readFile(path.join(memoryRoot, rel), 'utf8'),
    titleOf: (rel, text) => parseFrontmatter(text).data.title || rel,
    search: (docs, query, options) => search(docs, query, options),
    openMaxChars: () => 800,
  };
  const open = createTools(runtime).find((t) => t.name === 'memory_open');
  const plain = await open.execute({ path: '30-Resources/long-note.md' }, { agent: {} });
  assert.equal(plain.truncated, true, '长笔记应截断');
  assert.ok(plain.content.length <= 800, `截断后 ${plain.content.length} 字符`);

  const picked = await open.execute({ path: '30-Resources/long-note.md', query: '赎回窗口' }, { agent: {} });
  assert.ok(picked.sections >= 1, '应命中至少一个小节');
  assert.ok(picked.content.includes('赎回窗口'), '命中内容要在返回里');
  assert.ok(picked.content.length <= 800);
  assert.ok(String(picked.note || '').includes('已按 query 截取'));
});

await test('倒排索引：20 次查询在预算内', () => {
  const qs = ['基金赎回', '赎回窗口', '主题3-2', '净值 判断', 'P2'];
  const t0 = performance.now();
  for (let i = 0; i < 20; i += 1) search(built.docs, qs[i % qs.length], { limit: 6 });
  const ms = performance.now() - t0;
  assert.ok(ms < 200, `20 次查询耗时 ${ms.toFixed(1)}ms（阈值 200ms）`);
});

await test('渲染不抛错', () => {
  const tools = createTools({
    ensureIndex: async () => ({ ok: true, docs: new Map(), memoryRoot, builtAt: '' }),
    workspaceOf: async () => ({ root: tmpRoot, memoryRoot }),
    readNote: async () => '',
    titleOf: () => '',
    search: () => ({ hits: [], total: 0, terms: [] }),
  });
  for (const item of tools) {
    const sample = item.name === 'memory_search'
      ? { hits: [{ path: 'a.md', title: 't', type: 'session', score: 1, why: [] }], total: 1 }
      : item.name === 'memory_open'
        ? { path: 'a.md', content: 'x', truncated: false }
        : item.name === 'memory_write'
          ? { ok: false, error: 'e', similar: [{ path: 'a.md', title: 't', similarity: 0.9 }] }
          : { ok: true, docs: 0, projects: 0, inbox: 0 };
    const blocks = item.output.render({ query: 'q' }, sample);
    assert.ok(Array.isArray(blocks) && typeof blocks[0].text === 'string');
  }
});

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
if (failed.length > 0) process.exitCode = 1;
