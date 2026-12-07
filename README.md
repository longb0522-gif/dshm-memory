# dshm-memory

DSHM 工作区跨会话记忆插件（v0.3 / M3）。**只索引 `Memory/` Markdown，按需关键词召回，写入走模型显式调用。**

对应设计记录：工作区 `Memory/10-Projects/记忆插件/Sessions/2026-12-07.md`。

## 它做什么

| 能力 | 实现 |
| --- | --- |
| 常驻提示 | 每轮注入 ≤700 字符索引摘要（默认；`config.summaryMaxChars` 可调 200–2000，设 300 即回到压缩版） |
| 召回 | `memory_search`：CJK 二元组 + 英文词，BM25 简版 + 倒排缓存（43 篇实测 P50 2.7 ms）；索引范围 = 首段 + **全部二级标题**，不含正文 |
| 读全文 | `memory_open`：默认最多 4000 字符；长笔记传 `query` 只取命中的 `##` 小节，或传 `maxChars` 提高上限 |
| 写入 | `memory_write`：校验 frontmatter、标题查重、`evidence` 必填、原子落盘、同日会话日志只追加不覆盖 |
| 状态 | `memory_status`：篇数 / 项目数 / inbox 待归类 / 索引时间 |

## 它不做什么（明确边界）

- 不建第二套记忆库：索引文件在 `$DSH_HOME/dshm-memory/<hash>/`，工作区里只有 `Memory/` 本身。
- 不索引代码、CSV、数据库，不接 PIRS-Lite 正式库。
- 不自动总结每一轮对话；没有 LLM 蒸馏，没有额外模型调用成本。
- 子代理不能写（`memory_write` 检测 `session.header.parentSession` 直接拒绝）。
- 不改 `Memory/` 以外任何文件。

## 目录

```
dshm-memory/
├── package.json
├── lib/
│   ├── index.js      # Cordis 插件入口：工具注册 + 每轮注入
│   ├── tools.js      # 4 个工具的定义与渲染
│   ├── indexdb.js    # 增量索引（docs.jsonl）
│   ├── recall.js     # 分词 / BM25 简版 / 摘要
│   ├── writer.js     # 查重 / 校验 / 原子写 / MOC 追加
│   ├── frontmatter.js
│   ├── scan.js
│   └── util.js
└── test/run.mjs      # 离线自测（不依赖 DSH 宿主）
```

## 自测

```bash
node test/run.mjs     # 16/16 passed
```

覆盖：frontmatter 往返、扫描排除 `.virtfs_metadata`、增量索引（未改文件零重解析）、改文件/删文件感知、
中英文分词、召回排序、无命中返回 0、摘要 ≤700、写入/查重/缺证据拒绝/ADR 路径、工具形状与子代理拒绝、渲染不抛错。

## 配置（profile `cordis.patch.yml` 顶层裸 patch）

```yaml
- id: dshm-memory
  config:
    summaryMaxChars: 700   # 每轮摘要上限，200–2000；300 = 压缩版
    openMaxChars: 4000     # memory_open 默认上限，500–20000
```

## 安装（GitHub 通道）

```
设置 → 插件 → 安装插件：github.com/longb0522-gif/dshm-memory
```

- 本仓库是 **bundle 型插件**（`dsh.bundle.patch` 指向 `cordis.patch.yml`），装完由 profile 的组合包层挂载。
- 仓库公开（无私有凭证），安装器可直接拉取；仓库内不含任何 token / 密钥。
- 卸载：设置 → 插件里停用（或移除 bundle），再删 profile 依赖。

## 已知限制

- 索引按 `mtimeMs + size` 判增量；同一秒内等长修改可能漏检（可 `memory_status` 后重开索引目录）。
- 检索范围 = 标题 + 二级标题(全文) + tags + 首段(≤320 字)；三级以下标题与正文深处内容不会被召回，请用 `memory_open` 读全文。
- 倒排表在**首次查询时**建（43 篇约 0.17 s，进程内只建一次）；索引重建后需要重建一次。
- `source:` 里的证据是纯文本拼接，长证据会被 YAML 单引号转义，不做结构化。
- 只认 `Memory/` 目录名；工作区若无 `Memory/`，插件对该会话完全惰性。
