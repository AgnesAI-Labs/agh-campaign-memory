# 战役记忆（agh-campaign-memory）

九模式的跨会话战役记忆——把打过的仗变成可召回的打法资产。治理核心：token 可控前提下的记忆完整。

源包是上游宿主插件（模型侧记忆工具 + 装配期召回注入 + loopback Web 标签页 + 会话预设识别）。
AGH 宿主只暴露 `tools` / `skills` / `hooks` / `projections` 等插件面，没有 `webServer` 路由面与
`systemPrompt` 装配注入面，因此本插件的映射是：

| 源包能力 | AGH 落点 |
| --- | --- |
| `campaign_memory_write` / `search` / `get` / `list` / `remove` | 同名工具，语义不变 |
| 装配期标记化召回块 | `campaign_memory_recall` 工具（纯函数 `buildMemoryBlock`，会话开场调用一次） |
| Web 标签页（浏览/检索/全文/删除） | `SKILL.md` 的治理纪律 + `list` / `get` / `remove` 工具 |
| 九模式作用域 | `mode` 实参 → 会话预设识别 → 默认 `redteam` |

## 工具

| 工具 | 读/写 | 说明 |
| --- | --- | --- |
| `campaign_memory_write` | 写 | 沉淀 tactic / fingerprint / tooling / lesson / detect；同题刷新带回执；超 4000 字符显式截断 |
| `campaign_memory_search` | 只读 | FTS5 trigram 多词 OR 检索，bm25×热度混排，命中窗摘录，不记账 |
| `campaign_memory_get` | 记账 | 读全文即计入热度（`account=false` 纯浏览） |
| `campaign_memory_list` | 只读 | 本模式有效记忆清单，`includeExpired` 可看过期视图 |
| `campaign_memory_remove` | 删除 | 清理过时/错误记忆 |
| `campaign_memory_recall` | 只读 | 取回 `<agh-campaign-memory>` 标记召回块（700 字符预算） |
| `campaign_memory_stats` | 只读/清理 | 总数、分类计数、过期数；`purge=true` 只清过期 detect |

## 存储与时效

- 库：`<AGH_HOME>/campaign-memory/memory.db`（SQLite，`node:sqlite`），可用 `AGH_CAMPAIGN_MEMORY_DB` 覆盖。
  表 `memories` + 归档表 `memories_archive`，FTS5 trigram 外容表 + 触发器同步；FTS5 不可用时检索回落 LIKE。
- 时效：`detect` 默认 30 天（开库即清理）、`fingerprint` 默认 180 天（到期退出自动召回，检索仍可命中带过期标记）、
  其余永久；`expires_days` 可覆盖。
- 冷淘汰：同模式同工作区超 400 条时，按热度×30 天半衰淘汰最旧行，先归档 `memories_archive` 再删。
- 工作区隔离：`workspace_key = basename@cwd 路径哈希 8 位`——同名目录不串场，移动/改名目录＝干净开局，
  旧记忆仍可跨工作区检索找回。

## 使用

会话开场调用一次 `campaign_memory_recall`，把返回的标记块当作历史战役沉淀（适用性自判）；
开战或换目标类型先 `campaign_memory_search`；收口复盘用 `campaign_memory_list` / `campaign_memory_stats`。
完整纪律见 `SKILL.md`（插件同时以技能形式注册）。

## 许可

MIT（沿用源包）。
