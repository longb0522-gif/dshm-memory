# Changelog

## 0.3.2 — 2026-12-19

### Fixed
- **冷启动首轮摘要注入竞态**：`apply()` 改为异步初始化；`agent/created`（宿主 serial 事件，监听器会被 await，AgentLoop 在监听器结束前不处理排队输入）先等待索引/摘要预热完成再注册 `systemPrompt.context`；插件加载时对既有 agent 同样等预热。
- 预热/索引失败明确写日志并返回 `ok:false`，不再用空摘要伪装成功。
- `force` 索引刷新用 generation 保护，旧异步结果不会覆盖新缓存；并发 agent 共享同一 `memoryRoot` 的预热任务。
- `CHANGELOG.md` 纳入包文件列表；`memory_status` 返回 `version`。

### Added
- 测试 C01–C08：冷缓存/热缓存、索引延迟、并发 agent、索引失败、缓存更新防覆盖、无 Memory 降级、共享库路径。
- 原有测试全部保留（27 → 35 项）。

## 0.3.1 — 2026-12-19

### Fixed
- 统一工作区/安装副本/GitHub 源码：`memoryRoot` 共享库支持、`memory_status` 返回真实共享库 root。
- `memory_write` 项目名校验（只接受已有 `_MOC.md` 的规范项目），拒绝拼写变体自动建目录。
- `updateMoc` 在 `## 会话记录` 小节插入链接并更新 frontmatter `updated`。
- `memory_search` 返回命中 H2 小节与正文片段；旧状态卡 `superseded` 降权并标注；摘要「最近」排除 superseded。

## 0.3.0 — 2026-12-07

- 倒排缓存（搜索 P50 105→2.7 ms）；`memory_open` 分段返回；摘要默认回滚 700 字并可配置。

## 0.2.0 — 2026-12-07

- 摘要压到 300 字；索引改为首段 + 全部二级标题（不索引正文）。

## 0.1.0 — 2026-12-07

- 初始版本：Memory/ 只读索引 + 关键词召回 + 显式写入 + memory_* 工具。
