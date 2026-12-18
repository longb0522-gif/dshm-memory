# dshm-memory

DSHM 工作区跨会话记忆插件（v0.3.2）。**只索引 `Memory/` Markdown，按需关键词召回，写入走模型显式调用。**

对应设计记录：工作区 `Memory/10-Projects/记忆插件/Sessions/2026-12-07.md`。

## 它做什么

| 能力 | 实现 |
| --- | --- |
| 常驻提示 | 每轮注入 ≤700 字符索引摘要（默认；`config.summaryMaxChars` 可调 200–2000，设 300 即回到压缩版） |
| 召回 | `memory_search`：CJK 二元组 + 英文词，BM25 简版 + 倒排缓存（43 篇实测 P50 2.7 ms）；索引范围 = 首段 + **全部二级标题**，不含正文；命中后读取对应笔记，返回命中的 H2 小节名与正文片段 |
| 读全文 | `memory_open`：默认最多 4000 字符；长笔记传 `query` 只取命中的 `##` 小节，或传 `maxChars` 提高上限 |
| 写入 | `memory_write`：校验 frontmatter、标题查重、`evidence` 必填、原子落盘、同日会话日志只追加不覆盖；只接受已存在且有 `_MOC.md` 的规范项目，拒绝拼写变体自动建目录；自动在 `## 会话记录` 小节追加链接并更新 frontmatter `updated` |
| 状态 | `memory_status`：篇数 / 项目数 / inbox 待归类 / 索引时间 |
| 首轮就绪 | 0.3.2 起：插件异步初始化与 `agent/created`（宿主 serial、await）监听器都会先等待索引/摘要预热，再注册 `systemPrompt.context`；首个 prompt 不再出现空摘要。预热失败明确记日志并保留空摘要降级。 |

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
├── CHANGELOG.md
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
node test/run.mjs     # 35/35 passed
```

覆盖：frontmatter 往返、扫描排除 `.virtfs_metadata`、增量索引（未改文件零重解析）、改文件/删文件感知、
中英文分词、召回排序、无命中返回 0、摘要 ≤700、写入/查重/缺证据拒绝/ADR 路径、工具形状与子代理拒绝、渲染不抛错；
0.3.1 新增：memoryRoot 共享路径解析、`memory_status` 返回共享库 root、项目不存在拒绝且不建目录、项目名规范化/变体拒绝、
MOC 链接插入 `## 会话记录` 并更新 `updated`、检索命中 H2 小节正文片段、旧状态卡 `superseded` 降权与标注；
0.3.2 新增：冷缓存/热缓存首轮摘要（C01/C02）、索引延迟（C03）、并发 agent 预热复用（C04）、索引失败明确记录（C05）、
缓存更新防旧任务覆盖（C06）、无 Memory 降级（C07）、共享库路径（C08）。

## 配置（profile `cordis.patch.yml` 顶层裸 patch）

```yaml
- id: dshm-memory
  config:
    summaryMaxChars: 700   # 每轮摘要上限，200–2000；300 = 压缩版
    openMaxChars: 4000     # memory_open 默认上限，500–20000
    memoryRoot: /storage/Users/currentUser/DSHM/Memory   # 可选；绝对路径时所有工作区共用该库
```

`memoryRoot` 说明：

- 只接受**绝对路径**；未配置、空串或相对路径 = 旧行为：每个工作区读 `<会话工作区>/Memory`。
- 配置为共享库后，索引目录与进程内缓存都以 `memoryRoot` 为键，多个工作区只建一份索引。
- `memory_status` 必须返回实际使用的 `memoryRoot`（而不是 `<workspace>/Memory` 假路径）。
- 该配置写在 `$DSH_HOME/cordis.patch.yml`，升级/重装插件不会覆盖它；但 **0.3.0 及更早的 GitHub 代码不支持 `memoryRoot`**，且 **0.3.1 及更早存在冷启动首轮空摘要竞态**，升级前请确认版本 ≥0.3.2。

## 安装（GitHub 通道）

```
设置 → 插件 → 安装插件：github.com/longb0522-gif/dshm-memory
```

- 本仓库是 **bundle 型插件**（`dsh.bundle.patch` 指向 `cordis.patch.yml`），装完由 profile 的组合包层挂载。
- 仓库公开（无私有凭证），安装器可直接拉取；仓库内不含任何 token / 密钥。
- 卸载：设置 → 插件里停用（或移除 bundle），再删 profile 依赖。
- **升级注意**：覆盖升级（GitHub 重装）只替换 `node_modules/dshm-memory`，不会修改 profile 的 `memoryRoot` 配置；运行中的 Host 可能仍持有旧模块缓存，覆盖升级后需重启 App 才会加载新代码（首次安装可热挂载，历史实测）。重装前先备份运行副本，并确认 GitHub `main` 含 `memoryRoot` 支持。
- 版本一致：`package.json`、`README.md` 标题与运行时日志的 `PLUGIN_VERSION` 均为 `0.3.2`；`memory_status` 也返回 `version`。
- 变更记录见 [CHANGELOG.md](CHANGELOG.md)。

## 已知限制

- 索引按 `mtimeMs + size` 判增量；同一秒内等长修改可能漏检（可 `memory_status` 后重开索引目录）。
- 检索范围 = 标题 + 二级标题(全文) + tags + 首段(≤320 字)；三级以下标题与正文深处内容不会被召回，请用 `memory_open` 读全文。
- 倒排表在**首次查询时**建（43 篇约 0.17 s，进程内只建一次）；索引重建后需要重建一次。
- `source:` 里的证据是纯文本拼接，长证据会被 YAML 单引号转义，不做结构化。
- 只认 `Memory/` 目录名；工作区若无 `Memory/`，插件对该会话完全惰性。
- `memory_write` 的 `project` 必须是 `10-Projects/<项目名>/_MOC.md` 已存在的规范项目；不存在或拼写变体（如多一个字母/连字符）会被拒绝并列出相近项目，**不会自动创建未确认的新项目目录**。新项目请先手工建立 `10-Projects/<项目名>/_MOC.md`。
- 检索片段会读取当前返回的命中笔记正文，按 `##` 选择命中小节并返回正文片段与 `section`；未命中任何小节时回退索引摘要。正文深处内容仍不参与召回排序。
