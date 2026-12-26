# dsh-token-trim

[![npm 版本](https://img.shields.io/npm/v/dsh-token-trim?style=flat-square)](https://www.npmjs.com/package/dsh-token-trim)
[![npm 月下载](https://img.shields.io/npm/dm/dsh-token-trim?style=flat-square)](https://www.npmjs.com/package/dsh-token-trim)
[![license](https://img.shields.io/github/license/LISHUANGXI1412/dsh-token-trim?style=flat-square)](LICENSE)
[![GitHub stars](https://img.shields.io/github/stars/LISHUANGXI1412/dsh-token-trim?style=flat-square)](https://github.com/LISHUANGXI1412/dsh-token-trim/stargazers)
[![GitHub issues](https://img.shields.io/github/issues/LISHUANGXI1412/dsh-token-trim?style=flat-square)](https://github.com/LISHUANGXI1412/dsh-token-trim/issues)

> 在用？⭐ [点 Star 追更](https://github.com/LISHUANGXI1412/dsh-token-trim)，遇到问题或想要新规则直接[提 Issue](https://github.com/LISHUANGXI1412/dsh-token-trim/issues)。

在工具结果**进入模型上下文之前**就把它们修剪掉——结构化摘要、头尾截断、重复差分，以及可搜索回读的 artifact 外溢。自带上下文索引，以及对话内的**实测节省**视图。

> 不是代理，也不是需要你信任的中间件：每一次改写都可以复现，原始内容始终在磁盘上，模型可以用 `guard_query` 读回原文。

## 安装

```bash
dsh plugin add dsh-token-trim
```

重启 DSH，你会得到：

- `token-trim`（宿主）：在 `tools/post-execute` 上改写工具结果；
- `token-trim-guidelines`（宿主）：一小段系统提示「Token 效率约定」，用行为约束减少输出、往返与重读；
- `token-trim-index`（宿主）：一小段系统提示，列出最近的 artifact 和碰过的路径；
- **节省**视图标签（与「对话 / 轨迹 / 统计」并列），以及 `guard_query` 工具。

## 它做什么

| 规则 | 适用对象 | 行为 |
| --- | --- | --- |
| **结构化摘要** | 来自 `cordis_inspect_*`、`plugin_manager`、`grep`、`skill`、`list_agents`、CUA 窗口转储的 JSON 形结果 | 保留结构（键、计数、id），把冗长的正文换成指针 |
| **重点行保底** | 所有头尾截断 | 中间区挑"可能用得上"的行：规则信号（报错、失败用例、栈帧、非零退出码、`file:line`），0.10.0 起再加一个纯 JS 的行级排序器（GBDT + 小 MLP 集成），专门预测"后续还会被引用的行"；日志密集时自动把预算让给重点行 |
| **省略区索引** | 所有头尾截断 | 被丢掉的区间切成段（规则模式 ≤4 段，学习模式 ≤2 段紧凑格式），逐段给行号、命中数、代表行，并保证**覆盖全部省略区** |
| **头尾截断** | 来自 `pwsh`、`job_output` 等的长文本 | 规则模式：稀疏结果保留前 42% / 后 28% 的上下文；学习模式把头尾锚点压到 7.5% / 5%（密集 5% / 4%），大部分预算给重点行 |
| **重复差分** | `deltaTools` 里的任何工具 | 同一工具+参数再次运行且差异 < 全文 60% 时，只发差异 |
| **未变化指针** | 同上 | 发送 `[未变 · 与 #N 相同 · 共 M 行 · 首行 … · artifact <id>]`（自足，不依赖前文是否还在上下文里） |
| **重跑闭环** | 同工具 + 同目标文件，15 分钟内再次调用 | 在新结果里交接一句"上次那条被截断，另有 N 行未进入上下文"——窄化重跑（`Select-String` / `-First` / `offset-limit`）最容易踩这个坑 |

其余一律不动：`edit`、`write`、`todo`、子代理消息、图片、多块结果、推理内容，以及任何低于 `minChars`（默认 1200）的结果。

### 为什么是"重点行 + 索引"（0.3.0）

实测过一件事：给结果补一句"全文在 artifact xxx，用 guard_query 取回"**并不会**提高取回率（有提示 11.2% vs 无提示 11.1%）。真正决定模型行为的是两件事：

- 结果**看起来像不像被裁过**（只丢头尾 2.6K 时它当成完整的）；
- 重跑一次**是不是比取回更便宜**（`grep` 取回 0%、返工 55%）。

所以 0.3.0 不再加提示，而是做三件事：

1. **少丢**：中间区先按信息价值挑行。真实 artifact 上，关键信号（错误/失败用例/栈帧/退出码）的丢失率从 **68.6% 降到 38.6%**，至少丢一个信号的结果从 **211/311 降到 28/311**；可见文本长度基本不变（mean 0.91×，p95 1.17×）。
2. **丢得可见**：省略区索引覆盖全部被丢弃的行，末尾再补一行"本结果不完整"横幅（模型的注意力在尾部）。
3. **兜住重跑**：同目标 15 分钟内再次调用时主动交接上次截断了什么。

取回本身也变便宜了：`guard_query(id)` 不给条件先返回结构索引，`section=N` 直接取某一段，`around=<行号>` 放大某处；只有"关键词检索"计入取回次数上限。每次取回都会往 manifest 写一行 `mode:"fetch"`，所以取回率是可度量的。

### 压缩摘要提示词替换（0.4.0）

压缩是省钱的主力，但它的摘要指令是写死在 `compaction-basic` 里的（8 段固定结构，不区分"必须逐字保留"和"可以概括"）。0.4.0 提供了替换这条指令的开关，**不改核心、不 fork 后端**：

- 实现方式是 `llm/stream` waterfall：`compaction-basic` 把摘要指令作为**最后一条 user 消息**追加，整条请求带 `purpose: "compaction"`，而 `adapterStream(options, …)` 用的就是同一个 `options` 引用。所以在拦截器里就地换掉那条消息的文本，就等于换掉了摘要提示词。
- 换上的指令先分档再写：`MUST-KEEP`（用户指令/决定/精确路径/命令/错误串/数值，逐字保留）→ `CONDENSE`（推理压成一行）→ `DROP`（重复输出、被取代的尝试）。原有 8 段 Markdown 结构保持不变，下游消费方不受影响。
- 开关是**热的**：`compaction_prompt` 工具（`mode=layered|default`，不带参数读当前值），写到 `~/.dsh/token-trim/compaction-prompt.json`，下一次压缩就生效，不用重启。
- 默认 `default`（原样放行）。任何结构不符（不是压缩请求、找不到指令消息、对象被冻结）都失败开放。
- 每次真正改写都会往 `~/.dsh/token-trim/init.log` 写一行 `compaction instruction rewritten (layered) …`，所以"压缩了几次 / 改写了几次"能直接对上号，不用靠摘要风格猜。

### 单条体积硬上限（0.4.1）

`cap` 原来是软上限：重点行 + 索引 + 横幅叠加后实测 p99 到 **1.22×**。0.4.1 给变换加了二分收缩，最终可见长度上限为 `cap × maxOverflow`（默认 **1.1**）：

- 真实 1040 条 artifact 回放：可见/cap **p99 1.18 → 1.10，超 1.1× 的条数 75 → 0**；
- 代价是密集日志能留的重点行变少：信号丢失（同模板去重口径）**38.7% → 46.2%**。仍显著好于纯头尾的 68.1%。
- 索引和取回指引不参与收缩——宁可少留上下文，也不能把"能不能取回去"这条路挤掉。

```yaml
    maxOverflow: 1.1   # 硬上限倍率；调小更省但保留更少
```

```yaml
    compactionPrompt: layered   # default | layered；运行期可用 compaction_prompt 工具热切换
```

### 上下文窗口调节（0.5.0）

原先压缩阈值（`thresholdRatio` / `retainRatio`）的设置块属于 `dsh-context-kit`；本插件现在自带同样的一块，**不依赖 context-kit**：

- 入口两处：对话上方的 **Savings 视图**里一张卡片，以及 **Settings → 上下文窗口**（`settings.section`，order 46）。
- 读的是 profile 的 `cordis.patch.yml` 里 `compaction-basic` 的配置；一个 profile 里可能有多个 preset 块（cordis / standard），写入时**按 compaction-basic 行分块**替换，块外的同名键一个字都不动。
- 写盘是原子的（临时文件 + rename），覆盖前留一份 `.bak`；**重启 DSH 后生效**。
- 两条滑杆实时换算触发点与保留量：`触发 = min(窗口 × 阈值, 窗口 − 最大输出 − headroom)`，`保留 = 窗口 × 保留比`。
- 如果 `dsh-context-kit` 同时在跑，卡片会标记 `context-kit 也在运行` 并禁用保存，避免两处打架。

```yaml
    # 可选：显式指定 profile（默认按 DSH_PROFILE_DIR / 启动参数 / 模块路径自动识别）
    profileDir: C:\Users\<you>\.dsh\profiles\clean
```

### 按会话压缩阈值（0.6.0）

全局阈值对每个会话都一样，但有些会话（长任务、贴大文件的那种）需要更早压一次。这块给每个会话单独设触发点：

- 存储：`~/.dsh/token-trim/sessions.json`，按 sessionId 存 `ratio`（0.05–0.95）。
- 生效方式：本插件挂 `agent/pre-step`，一旦该会话的 `tokenMeter.measure()` 超过 `全局触发点 × (会话 ratio / 全局 ratio)`，就用 `compaction.compactRegion` 当场压一次再放行，带 per-session 冷却（默认 60s）。范围选取复用 `compaction-basic` 的口径（工具调用对不劈开）。
- 入口：Settings / Savings 里的**按会话压缩**卡片（滑杆 + 应用 / 还原，`●` 标当前会话，行首显示会话标题，悬停看完整 id），或工具 `token_trim_sessions`（空参列出、`{sessionId, ratio}` 设置、`{sessionId, clear:true}` 还原）。
- 标题来自宿主在 `~/.dsh/storages/session_projcache/sessions/` 里的会话缓存（只读），所以卡片里看到的是"插件开发与发布收尾验证"这种名字，不是一串 uuid。
- 列表范围：列出**所有未归档会话**，按**工作区分组**（读宿主侧栏的数据源 `~/.dsh/storages/workspace.json`：`tables.workspaces`、`global.workspaceIds`、`global.archivedSessionIds`）。已归档会话一律隐藏（卡片头部显示「已隐藏 N 个已归档会话」）；既不在任何工作区也不在线的旧缓存孤儿不展示；刚打开、还没写进工作区表的在线会话按 workingDirectory 归组，归不进去的进「未分组」。`workspace.json` 读不到时退回旧行为（在线会话 + 已存覆盖，单组平铺）。
- **只能提前，不能推迟**：设得比全局 ratio 更大不会让压缩更晚发生，因为 `compaction-basic` 自己的 pre-step 会先触发。
- 运行时取值走 `agentPresets.serviceFor(agent, 'compaction')`——`compaction` 是挂在 agent preset 隔离组里的服务，profile 级插件 `inject` 不到它。

### 成本仪表（0.7.0）

同一张卡片每一行还带一串小字：`¥24.81 · 98% · 235K/步`，分别是**累计折算费用**、**缓存命中率**、**平均每步上下文**。

- 数据来自宿主自己的账本（`session_projcache` 里的 `tokenUsage.totals` / `sessionStats` / `contextBreakdown`），不是估算；
- 折算用 `deepseek-flash` 官方价目（缓存命中 0.02 / 未命中 1 / 输出 4 CNY 每百万 token），并按北京时间自动判断高峰/空闲（空闲价为高峰价一半）；
- 价格表在 `lib/pricing.cjs`，换模型或调价时只改这一个文件；
- 读不到账本时字段为 `null`，不会编一个好看的数字出来。

### 压缩阈值扫描（0.7.0）

`scripts/sweep.mjs` 用历史会话日志重放，估算不同触发点的总成本（不跑真实会话、不改配置）：

```bash
node scripts/sweep.mjs <会话 id 前缀…>
SWEEP_RATIOS=0.3,0.2,0.16 SWEEP_RETAIN=0.08 node scripts/sweep.mjs 588c5fb9
```

在本机会话（2,200 步）上的实测曲线（retain=0.08）：

| ratio | 压缩次数 | 折算 ¥ |
|---|---:|---:|
| 0.30（当前） | 8 | 14.04 |
| 0.26 | 10 | 13.02 |
| 0.22 | 14 | 12.13 |
| 0.20 | 17 | 11.79 |
| 0.18 | 21 | 11.34 |
| 0.16 | 28 | 11.00 |
| 0.14 | 41 | 10.81 |

规律：0.3 → 0.2 大约省 16%，再往下收益迅速变平，而压缩次数翻倍。
**低于约 0.16 会崩溃**：触发点逼近保留尾部，压完立刻又超阈值，一个回合里反复压缩（0.14 实测 701 次，成本反涨）。
所以面板加了一个红色 `会反复压` 标记：`触发点 − 保留量 < 32K` 时提示。

### Token 效率约定（0.8.0）

前面的机制都在"省输入"，但真实账本（`session_projcache`）里近 7 天成本的大头其实是：**输出 37.9%**（4 CNY/M，是缓存命中的 200 倍）、**缓存命中输入 35.9%**（每轮重发整段上下文）、**未命中输入 26.2%**。所以 0.8.0 往 system prompt 里加了一段静态的「Token 效率约定」，用行为约束省 token：

- 约束六件事：结论先行、不复述代码/不贴整文件/不写长总结；独立工具调用并行发出、少试探；读文件优先 `grep/glob/offset/limit` 或 `guard_query`、写文件优先局部编辑；只跑最小相关验证、不重复跑；不主动写额外文档；长任务提醒分阶段或开新会话。
- 实现是独立的宿主行 `token-trim-guidelines`（`guidelines-host.js`）：调用 `ctx.systemPrompt.section()` 注册 `token-trim:guidelines`，order `10400`（在 persona suffix `10200` 之后、上下文索引 `10500` 之前）。
- 文本静态（`interpolate: false`，`text()` 返回常量），不随步数/时间变化，**不会触发 in-history 的 system 更新**，因此不会重发或打断前缀缓存。
- 失败开放：全局 section 注册被拒（如重名）时自动退到 per-agent 注册（同 `token-trim-index` 的退化路径）；`enabled: false` 或 `injectMode: none` 不注册任何东西。
- 不改预设、不碰人设；`text` 可整段替换成你自己的约定。
- 设置页可直接编辑：**设置 → 上下文窗口** 底部的「Token 效率约定」卡片，支持保存与恢复默认。自定义文本存在 `~/.dsh/token-trim/guidelines.json`，优先级：设置页自定义 > 配置里的 `text` > 内置默认。`guidelines-host` 只在文件签名（mtime+size）变化时才重读，平时仍是静态文本；保存后下一步生效，无需重启（当前会话会追加一次系统提示更新）。

```yaml
- id: token-trim-guidelines
  name: dsh-token-trim/guidelines-host
  config:
    enabled: true
    injectMode: section   # section | none（只关注入，用来观察成本）
    sectionName: token-trim:guidelines
    sectionOrder: 10400
    # text: |             # 可选：整段替换内置的「Token 效率约定」
```

### 学习式重点行排序（0.10.0）

规则重点行只知道哪些行"看起来重要"，不知道你后面还会用到哪一行普通内容。0.10.0 加了一个纯 JS 的轻量行级排序器来预测这件事——不用 LLM、不联网、没有常驻服务，模型就是随包发布的 ~133 KB JSON（在 `lib/` 里）：

- **打分方式。** 中间区每个候选行（16–500 字符）算 71 维特征：规则分与报错/路径正则、行形状与标点、模板出现频率、缩进、稀有词统计、块起始、在结果里的位置、调用工具等。GBDT（150 棵树）和一个小 MLP（71 → 64 → 32 → 1，8 个随机种子概率平均，int8 量化权重）各出一个概率，按 50/50 融合。按"概率 / 占用字符"贪心选到预算用完；相隔 ≤2 行的选中行合并成段，间隙行免费带入。
- **训练标签来自真实后续行为。** 510 条被截断的真实工具结果（103 个会话）里，哪些行在后续步骤又被引用或复制过（3,659 个正例行）。只用脱敏后的行级特征和标签，不随包发布原始会话日志。模型文件缺失或校验失败时失败开放，自动回退规则挑选。
- **预算分配。** 学习模式压缩头尾锚点，把预算交给重点行：稀疏 头 7.5% / 尾 5% / 重点行 61.1%，密集 头 5% / 尾 4% / 重点行 66.8%。省略区索引压缩为 ≤2 段的紧凑格式，代表行最多 40 字符，取回指引压成一行。硬上限照旧生效：`cap × maxOverflow`（1.1）由预算二分收缩保证；实在收不进去就退回纯头尾截断。
- **实测（2026-12-21）。** 用发布代码回放 2,190 条真实截断结果：平均可见 **2,693 字符**，原始平均 **10,389 字符**（**−74.1%**），可见/上限最大 **1.100**，超 1.1× 的结果 0 条。在 510 条有标注结果上，"后续被引用的行"保留率：规则模式 **37.3%**（平均 2,500 字符），学习模式用随包模型 **79.1%**（平均 2,749 字符）。79.1% 偏乐观，因为随包模型就是在这批结果上训练的；同一 GBDT + 8 种子 MLP 融合的 5 折 OOF 估计是 **71.6%**（平均 2,687 字符）。召回率更高并不会直接省 token——平均输出由 cap 决定；它只是把同样的预算花在更可能被用到的行上，而不是噪音上。
- **可回滚。** 设 `learnedSalience: false` 回到规则重点行。配置里显式写 `headRatio` / `tailRatio` / `critRatio` / `salienceMaxLines` / `coverageMaxSeg` 时同样会覆盖学习模式默认值。

### 压缩调用缓存对齐：镜像 reasoningEffort（0.11.0）

官方的摘要调用本来就打算吃会话的 KV 前缀缓存：`compaction-basic` 发给模型的输入 = 系统头 + 被压区间（是主请求的严格前缀，已逐条核对 `shadowedSeqs[i] === surface[i+1]`），指令只追加在最后。但它调 `ctx.llm.stream` 时**漏传了 `reasoningEffort`**，`dsh-llm-deepseek` 的序列化器把它回落到 `connection.defaults.reasoningEffort ?? 'high'` 并写进请求体的 `output_config.effort`。于是：

- 会话主请求的 effort 恰好是 `high`（DSH 默认）时，摘要请求与主请求形状一致 → 服务端直接复用前缀缓存，**命中 99.7–99.9%**，只有 250–800 token 的指令本身是新输入；
- 会话以别的强度运行时（例如子代理大量用 `low`），主请求发 `'low'`、摘要请求发 `'high'`：前缀 token 一字不差，但缓存不跨请求形状复用 → 只撞到同形状摘要之间共享的 ~3K 静态 system 头，剩下 **~300K 全价重算**。账单里压缩调用约 97% 的输入未命中，主要就是这一类会话。

全量日志扫描（43 个会话、178 次 `compaction/summary`）证实了这一点：主会话 `effort=high` 43 次里 41 次全命中（token 命中率 92.2%）；`effort=low` 17 次全部不命中（4.8%）。子代理同理：`high` 的 97.8%，`low` 的四个会话全是 1% 左右（3072）。同一会话 low→high 切换前后也复现（0.9–11% → 99.7%）。最直接的反证是一次被中止的同形摘要调用之后，9 小时后的摘要拿到了 295552/295798 的命中（只 miss 246 token）——前缀本身没有问题，卡的是请求形状。

0.11.0 在 `llm/stream` 钩子里补上这个字段：

- 记录每个 `sessionId` 最近一次**普通请求**（没有 `purpose` 的对话请求；`session-title` / `auto-review` 等辅助调用不记）的 `{provider, model, reasoningEffort}`（有界 Map，256 条，LRU 淘汰）；
- 遇到 `purpose: 'compaction'`、`reasoningEffort` 缺省、且 provider/model 与会话一致的调用，把 `options.reasoningEffort` 补成会话主请求的值；只改这一个字段，消息、工具、指令一律不动，所以前缀缓存该命中还是命中；
- 显式传了 `reasoningEffort`、会话没记录、路由不一致、请求对象被冻结时都不动（失败开放）；
- 每次真正对齐在 `init.log` 写一行 `compaction effort aligned session=… effort=…`；`compactionEffortAlign: false` 可关闭。

按缓存读约 1 折计，对齐后摘要输入 ~300K token 但 99%+ 按缓存读计费 ≈ **30K 全价当量/次**，且摘要器看的是完整原文，不改写被压内容也能把压缩输入成本压到原来的十分之一。缓存确实不在时（手动压缩隔很久、prune 改了前缀、切模型）会回到 300K 全价——扫描里 43 个 high 主会话只有 2 次属于这种情况。

```yaml
    compactionEffortAlign: true   # 把会话的 reasoningEffort 镜像到摘要调用（吃前缀缓存）
```

### 上下文索引按会话隔离（0.11.0）

`[context index]` 段不再由进程级单例生成。每个会话有自己的文本、压缩计数与触碰路径列表；section 挂在该 agent 自己的 `systemPrompt` 上（与 `dsh-memory-local` 同写法），`session/created`、`compaction/*`、`tools/post-execute` 只更新所属会话。新建或压缩别的会话不会再改写正在运行的会话的系统提示（旧实现会把整份系统快照重发给所有活跃会话）；一个会话的索引只在自己会话开始、以及自己压缩之后变化。审计行增加 `session` 字段，`ctx.contextIndex.textFor(sessionId)` / `rebuild(reason, sessionId?)` 按会话操作。

## 在作者机器上的实测

数据截至 2026-12-20，取自 `~/.dsh/token-trim/manifest.jsonl` 的真实会话记录（不是跑分脚本）：

| 指标 | 全量 | 最近 30 天 | 最近 7 天 |
| --- | ---: | ---: | ---: |
| 改写条数（不含 `guard_query` 取回） | 3,567 | 3,240 | 1,357 |
| 被改写的字符 | 36,744,171 → 8,447,928 | 32,796,102 → 7,434,823 | 6,964,643 → 2,763,316 |
| 字符削减 | **−77.0%** | **−77.3%** | **−60.3%** |
| 少重复发送的字符（tokens 粗估） | 28.3M（≈8.7M） | 25.4M（≈7.8M） | 4.2M（≈1.3M） |
| `guard_query` 取回 | 228 次 | 228 次 | 92 次 |

受影响最多的工具（全量，按省下字符排序；改写次数 / 原字符 → 可见字符 / 削减）：

| 工具 | 改写 | 字符 | 削减 |
| --- | ---: | --- | ---: |
| `mcp__local-proxy__proxy_run` | 134 | 12,378,357 → 548,303 | **−95.6%** |
| `pwsh` | 2,994 | 15,960,461 → 6,489,779 | **−59.3%** |
| `cordis_inspect_query` | 86 | 2,710,796 → 113,664 | **−95.8%** |
| `grep` | 131 | 1,796,396 → 623,689 | **−65.3%** |
| `plugin_manager` | 44 | 687,440 → 30,691 | **−95.5%** |
| `cordis_inspect` | 11 | 702,979 → 57,432 | **−91.8%** |
| `team_task_list` | 31 | 735,745 → 184,097 | **−75.0%** |
| `job_output` | 22 | 631,454 → 84,878 | **−86.6%** |

`guard_query` 取回分布：`pattern` 83、`range` 84、`section` 48、`index` 11、`around` 2。tokens 按插件口径 0.306 token/字符粗估，实际取决于内容。

这几个数字要读清楚：

- **−77.0%** 只是本插件**实际改写过的结果**上的字符削减。它不是账单：小结果、系统提示、工具定义和推理都在钩子之外。
- 少数改写后可见字符反而变长：全量 844 条（近 30 天 838 条，其中 `pwsh` 807 条，主要是重跑闭环的交接行与摘要横幅）。它们已计入上面的净削减。
- **−41.4%** 是 2026-11-17 的账单级模型：更早的压缩（−31%）与本规则层（账单的 −15%，通过回放 1,518 条真实工具结果测得）叠加，再减去返工（16 次重跑，−0.13%），净 −41.3%。它是历史回放估算，不是发票，也不是 0.8.0 之后的实测。
- 节省视图展示同样的拆分：毛值、疑似返工扣减、净值——所以你能看到插件什么时候开始帮倒忙。
- **实测回放（在标签页里）。** 读真实会话日志，每次改写按未命中价计一次、之后每请求计一次，直到下次压缩；阈值侧按当前策略（`0.4 / 0.12`）与出厂默认（`0.8 / 0.16`）各回放一遍实测的每步增量。2026-12-20 重跑结果：**−30.0% 压缩 + −4.7% 修剪 ≈ −34.7% 毛节省**；按面板口径扣疑似返工（约 3.5 个百分点）后 **≈ −31% 净节省**。−41.3% 是更早的语料级模型，保留作对照。会话 id 出现之前的改写会计数但不计价，标签页里会注明。
- **修剪层对总账单的折算（2026-12-20）。** 近 30 天能对齐到真实步骤的 2,181 次改写，约等于 5.0M 未命中 token + 467M 等效缓存重发 token；按 `deepseek-flash` 实际价目折算约 **¥16**，约占同期总账单（约 ¥370–380）的 **4%–5%**，在能对齐的会话里约 **−4.9%**。回放用的是相对权重（命中:未命中:输出 = 1:10:15），这里的人民币折算用实际价目（1:50:200），两者都只看量级。修剪只作用于输入侧，真实账本大头是输出（近 7 天 37.9%）与缓存命中重发（35.9%），0.8.0 的行为约定尚不计入。

### 返工是怎么算的（2026-11-17 修订）

早期版本只按 `tool + target` 配对，把"同一文件两次 edit"或"带 offset/limit 的 read"也算成返工。对照 7 天会话日志（8,528 次工具调用）实测，旧规则标出 3,431 对，其中只有 **48** 对参数完全相同。估算器现在记录参数指纹，并把信号拆成两类：

| 信号 | 规则 | 对数字的影响 |
| --- | --- | --- |
| **确认重跑** | 同会话 + 工具 + target + 参数完全一致，30 分钟内 | 扣减 |
| **疑似补读** | 同 target、参数不同、上一条结果被截断/摘要，5 分钟内 | 只显示，**不扣减** |
| legacy 行（无指纹） | 旧规则，标记为 `legacy` | 扣减并标注 |

扣减仍是 `次数 × 平均每步成本`——一个诚实的近似，不是对额外那一步的测量。样本量在标签页里可见，你可以自己判断。

### 默认值是怎么调的（2026-11-17）

`tools/optimize-report.mjs` 把 **7 天的 8,551 条真实工具结果**（观察到的 9.11M 字符）用实际规则引擎按不同配置重放，并按"多少次后续请求还会带着它"给每次改写计价：

| 配置 | 改写结果数 | 省下字符 | 账单影响 | 相对上一版 |
| --- | --- | --- | --- | --- |
| 旧默认（`minChars 2000`、`pwsh 4000`、仅白名单） | 265 | 1.13M | 90M | — |
| `minChars 1200` | 290 | 1.16M | 93M | +3% |
| + `pwsh 2500`、`inspect 8000` | 453 | 1.58M | 119M | +32% |
| + MCP 工具也被截（`proxy_run 4000`） | 480 | 1.98M | 136M | +51% |
| **0.2.0 起默认**：+ `job_output 4000`、`grep 6000`、`capsDefault 6000` | 490 | 2.03M | 139M | **+55%** |
| （已否决）`read` 截断 6000 | 598 | 2.23M | 164M | +83% |

最大的漏点是 **MCP 工具**：它们从不在白名单里，导致 0.6M 字符的 proxy/命令输出原样进入上下文。`capsDefault` 现在会截任何未列出的工具。`read` 截断是剩下的最大单一杠杆（+83%），但**仍未采纳**：历史上它触发的重读成本远大于省下的，而字符数回放看不到这种返工。

## 安全模型

1. **失败开放。** 任何异常、任何意外结构、任何非文本结果 → 原结果原样通过。一个 bug 不可能卡住工具。
2. **只处理单个文本块。** 图片、结构化值、多块结果永不被改写。
3. **原始内容总是先落盘**，写到 `~/.dsh/token-trim/artifacts/<sha16>.txt`，替换文本携带该 id；结构索引写在同级的 `maps/<sha16>.map.json`（`artifacts/` 只留 `.txt`）。
4. **`guard_query`** 在原文内部读取，两种模式：
   - `pattern` —— 子串或 `/正则/`，带上下文行；
   - `fromLine` / `toLine` —— 精确行区间（1 起、含两端、≤400 行），所以续读一个被截断的结果只需一次精准取回，而不是整文件重读。

   一个 artifact 最多取回**两次**；之后返回按 12K 字符封顶的全文——因为第三次取回比它省下的上下文更贵。
5. **审计轨迹。** 每次转换向 `~/.dsh/token-trim/manifest.jsonl` 追加一行（工具、模式、进出字符数、artifact id、会话 id）。
6. **状态按 agent 隔离。** 重复差分与未变化检测以 `session + tool + args` 为键，子代理永远不会收到它没见过的"未变化"。

## 我们试过并放弃的方案（保留下来，免得你重蹈覆辙）

- **截断 `read` 结果。** 两个真实会话里，被截断的 `read` 都触发了后续的 `offset/limit` 读取：省了 2.3K token，却多花约 50K 在额外步骤上。`read` 现在默认关闭（`caps.read: 0`）。
- **用 LLM 摘要日志。** 对要求的 93.8% 只做到 77.2% 金标召回。摘要会丢掉你可能需要的那一行。日志只截断，从不摘要。
- **跨 agent 发送"未变化"** —— 一个真实 bug，已用上面的 agent 键修复。
- **基于模型的修剪（本地 4B）。** 预估值 3–6 个点的账单，却要一个常驻 4B 服务；已搁置。
- **排序器的 pairwise / listwise 目标与邻域软标签。** 两者都提高了 5 折 OOF（邻域标签 MLP + pairwise GBDT 融合同为 72.6% vs 71.6%），但导出后用发布版变换端到端回放只有 78.7%（随包集成 79.1%），因此保留更简单的集成。

## 配置

在 DSH profile 的补丁里改 `token-trim` 行：

```yaml
- id: token-trim
  name: dsh-token-trim
  config:
    enabled: true
    dryRun: false       # 只记录会发生什么，不改写任何内容
    minChars: 1200
    capsDefault: 6000   # 未在下面列出的任何工具
    maxFetches: 2
    salience: true          # 重点行保底 + 省略区索引；false = 退回纯头尾截断
    learnedSalience: true   # 行级排序器（纯 JS GBDT + 小 MLP 集成）挑可能被后续引用的行；false 回退规则
    # 以下比例是规则模式默认值；学习模式用自己的默认（稀疏 头 7.5% / 尾 5% / 重点行 61.1%，密集 5% / 4% / 66.8%），
    # 显式写出的键在两种模式下都会覆盖默认值
    headRatio: 0.42         # 稀疏结果的头/尾预算（日志密集时会自动缩小）
    tailRatio: 0.28
    critRatio: 0.22         # 重点行预算
    coverageMaxSeg: 4       # 省略区索引最多几段
    rerunClosure: true      # 同目标重跑时交接"上次被截断"
    rerunClosureWindowMs: 900000
    sessionThresholds: true # 按会话压缩阈值（本会话设了 ratio 就提前压）
    sessionCooldownMs: 60000
    caps:
      pwsh: 2500
      cordis_inspect_query: 8000
      job_output: 4000
      grep: 6000
      'mcp__local-proxy__proxy_run': 4000
      read: 0           # 0 表示禁用某个截断（内容类工具保持不动）
```

`dryRun: true` 是最诚实的试用方式：节省视图会填满，上下文不变。

另有一行 `token-trim-guidelines`（0.8.0）控制系统提示里的行为约定：

```yaml
- id: token-trim-guidelines
  name: dsh-token-trim/guidelines-host
  config:
    enabled: true
    injectMode: section   # section | none（只关注入）
    sectionName: token-trim:guidelines
    sectionOrder: 10400   # persona suffix(10200) 之后、上下文索引(10500) 之前
    # text: |             # 可选：整段替换内置的「Token 效率约定」
```

## 节省视图

**节省**标签（与「对话 / 轨迹 / 统计」并列）按窗口和按会话展示：

- 净账单估算，并写清返工扣减；
- 装了 `dsh-context-kit` 时，从它的会话缓存读取实测用量（命中 ×1 / 未命中 ×10 / 输出 ×15）；
- 本插件自己的字符削减，按工具和按会话；
- 最近几次转换及其 artifact id。

## 配套包

`dsh-token-trim` 负责运行时节省：工具修剪、上下文索引、视图。
**`dsh-context-kit`** 单独负责压缩阈值调优（设置 → Context）。两个都装才能获得完整效果；单独装也都能用。

## 许可证

MIT
