# dsh-token-trim

[![npm version](https://img.shields.io/npm/v/dsh-token-trim?style=flat-square)](https://www.npmjs.com/package/dsh-token-trim)
[![npm downloads](https://img.shields.io/npm/dm/dsh-token-trim?style=flat-square)](https://www.npmjs.com/package/dsh-token-trim)
[![license](https://img.shields.io/github/license/LISHUANGXI1412/dsh-token-trim?style=flat-square)](LICENSE)
[![GitHub stars](https://img.shields.io/github/stars/LISHUANGXI1412/dsh-token-trim?style=flat-square)](https://github.com/LISHUANGXI1412/dsh-token-trim/stargazers)
[![GitHub issues](https://img.shields.io/github/issues/LISHUANGXI1412/dsh-token-trim?style=flat-square)](https://github.com/LISHUANGXI1412/dsh-token-trim/issues)

> **Using it?** ⭐ [Star the repo](https://github.com/LISHUANGXI1412/dsh-token-trim) to follow releases — and [open an issue](https://github.com/LISHUANGXI1412/dsh-token-trim/issues) for bugs or ideas.

Trim tool results **before they enter the model context** — structural summaries, head/tail caps, repeat
deltas, and an artifact spill you can search back. Ships with a context index and a **measured savings view**
inside the conversation.

> Not a proxy, not a middleware you have to trust: every rewrite is reproducible, the original is always on
> disk, and the model can read it back with `guard_query`.

## Install

```bash
dsh plugin add dsh-token-trim
```

Restart DSH. You get:

- `token-trim` (host): rewrites tool results on `tools/post-execute`;
- `token-trim-guidelines` (host): a short system-prompt section — the Token efficiency guidelines — steering behaviour to cut output, round-trips and re-reads;
- `token-trim-index` (host): a small system-prompt section listing recent artifacts and touched paths;
- **Savings** view tab next to Chat / Trajectory / Stats, plus the `guard_query` tool.

## What it does

| rule | applies to | behaviour |
| --- | --- | --- |
| **structural summary** | JSON-shaped results from `cordis_inspect_*`, `plugin_manager`, `grep`, `skill`, `list_agents`, CUA window dumps | keeps the shape (keys, counts, ids), replaces verbose bodies with pointers |
| **salience keep** | every capped result | picks the middle-region lines that are likely to matter: rule signals (errors, failing tests, stack frames, non-zero exit codes, `file:line`) plus, since 0.10.0, a tiny pure-JS line ranker (GBDT + MLP ensemble) trained to predict lines that get referenced again; log-heavy output automatically shifts budget to kept lines |
| **omitted-region index** | every capped result | the dropped ranges become sections (≤4 in rule mode, ≤2 compact in learned mode), each with line numbers, signal count and a representative line — and every dropped line is covered by some section |
| **head/tail cap** | long text from `pwsh`, `job_output`, … | rule mode: 42% head + 28% tail of the budget for sparse output; learned mode trims the anchors (7.5% / 5% sparse, 5% / 4% dense) so most of the budget goes to kept lines |
| **repeat delta** | any tool in `deltaTools` | if the same tool+args runs again and the diff is < 60% of the full text, send only the diff |
| **unchanged pointer** | same as above | sends `[unchanged · same as #N · M lines · first line … · artifact <id>]` — self-sufficient, no longer depends on `#N` still being in context |
| **rerun closure** | same tool + same target file within 15 min | the new result carries one line: "the previous result was truncated, another N lines never entered context" |

Everything else is left alone: `edit`, `write`, `todo`, sub-agent messages, images, multi-block results,
reasoning, and any result under `minChars` (default 1200).

### Why keep-lines + index instead of more pointers (0.3.0)

Measured: appending "full text is artifact xxx, fetch it with guard_query" **does not** raise the retrieval rate
(11.2% with the hint vs 11.1% without). What drives behaviour is whether the result *looks* truncated, and whether
re-running is cheaper than fetching (`grep`: 0% retrieval, 55% rework). So 0.3.0 drops fewer signals, makes the loss
visible (index + a trailing banner), and hands off across reruns. On 311 real artifacts, lost critical signals went
from **68.6% to 38.6%**, and results losing at least one signal from **211/311 to 28/311**, at roughly the same
visible size (mean 0.91×, p95 1.17×). Retrieval got cheaper too: `guard_query(id)` alone returns the structure index,
`section=N` reads one dropped section, `around=<line>` zooms; only keyword search counts against `maxFetches`, and
every fetch is logged to the manifest as `mode:"fetch"`.

### Compaction prompt replacement (0.4.0)

Compaction is where the real savings are, but its summarization instruction is hard-coded in `compaction-basic` (a fixed 8-section template with no notion of "must keep verbatim" vs "may paraphrase"). 0.4.0 can replace that instruction without touching core and without forking the backend:

- Mechanism: the `llm/stream` waterfall. `compaction-basic` appends the instruction as the **final user message** of a request tagged `purpose: "compaction"`, and `adapterStream(options, …)` receives that same `options` reference — so rewriting the message text in the interceptor rewrites the summarization prompt.
- The replacement instruction tiers the material first: `MUST-KEEP` (user instructions, decisions, exact paths/commands/error strings/numbers — verbatim) → `CONDENSE` (reasoning, one bullet) → `DROP` (repeated output, superseded attempts). The 8-section Markdown structure is preserved.
- The switch is hot: the `compaction_prompt` tool (`mode=layered|default`; no argument reads the current value) writes `~/.dsh/token-trim/compaction-prompt.json`; the next compaction uses it, no restart.
- Default is `default` (pass-through). Any structure mismatch (not a compaction request, directive message not found, frozen options) fails open.
- Every real rewrite appends `compaction instruction rewritten (layered) …` to `~/.dsh/token-trim/init.log`, so compaction count and rewrite count can be matched directly.

### Hard size ceiling (0.4.1)

`cap` used to be soft: critical lines + index + banner pushed the p99 to **1.22×**. The transform now bisects its budget so the visible text never exceeds `cap × maxOverflow` (default **1.1**):

- Replay over 1040 real artifacts: visible/cap p99 **1.18 → 1.10**, entries above 1.1× **75 → 0**;
- Cost: fewer critical lines survive in dense logs — signal loss (template-deduped) **38.7% → 46.2%**, still far below the 68.1% of plain head/tail.
- The index and retrieval hint are exempt from the shrink: better to keep less context than to cut the only path back to the full text.

```yaml
    maxOverflow: 1.1   # hard ceiling multiplier; smaller = leaner but keeps less
```

### Context-window tuning (0.5.0)

The compaction knobs (`thresholdRatio` / `retainRatio`) used to belong to `dsh-context-kit`; this plugin now ships its own section and does **not** depend on context-kit:

- Two entry points: a card in the **Savings view**, and **Settings → Context window** (`settings.section`, order 46).
- It reads the `compaction-basic` config in the profile's `cordis.patch.yml`; a profile may hold several preset blocks (cordis / standard), so writes are scoped to the `compaction-basic` block — same-named keys elsewhere are left byte-for-byte untouched.
- Writes are atomic (temp file + rename) with a `.bak` copy; **restart DSH to apply**.
- Two sliders live-compute the trigger and retention: `trigger = min(window × ratio, window − maxOutput − headroom)`, `retain = window × retainRatio`.
- If `dsh-context-kit` is also running, the card is marked `context-kit also active` and saving is disabled to avoid fighting over the same keys.

### Per-session compaction threshold (0.6.0)

One global threshold treats every session the same, but a long task with big pasted files wants to compact earlier. This adds a per-session trigger:

- Storage: `~/.dsh/token-trim/sessions.json`, one `ratio` (0.05–0.95) per session id.
- How it fires: the plugin hooks `agent/pre-step`; when that session's `tokenMeter.measure()` exceeds `global trigger × (session ratio / global ratio)`, it compacts once via `compaction.compactRegion` before the step continues, with a per-session cooldown (60s). Range selection reuses `compaction-basic`'s rules so tool-call pairs are never split.
- Entry points: the **Per-session compaction** card in Settings / Savings (slider + apply / reset, `●` marks the current session, each row shows the session title with the id on hover), or the `token_trim_sessions` tool (no args = list, `{sessionId, ratio}` = set, `{sessionId, clear:true}` = reset).
- Titles come from the host's session cache under `~/.dsh/storages/session_projcache/sessions/` (read-only), so rows read like a real conversation title instead of a uuid.
- Scope of the list: **all unarchived sessions, grouped by workspace**, read from the sidebar's own source `~/.dsh/storages/workspace.json` (`tables.workspaces`, `global.workspaceIds`, `global.archivedSessionIds`). Archived sessions are always hidden (the card header shows "N archived sessions hidden"); stale cache orphans that are neither in a workspace nor live are omitted; a live session not yet written into the workspace table is placed by its working directory, otherwise under "Ungrouped". If `workspace.json` is missing, it falls back to the old behaviour (live + overridden sessions, one flat group).
- **Earlier only, never later**: a ratio above the global one does not postpone compaction — `compaction-basic`'s own pre-step fires first.
- At runtime the service is resolved through `agentPresets.serviceFor(agent, 'compaction')`: `compaction` lives inside the agent-preset isolated group, so a profile-level plugin cannot `inject` it.

### Cost meter (0.7.0)

Each row in the same card also carries a string of small text: `¥24.81 · 98% · 235K/step` — **cumulative cost estimate**, **cache-hit rate**, and **average context per step**.

- Data comes from the host's own ledger (`tokenUsage.totals` / `sessionStats` / `contextBreakdown` in `session_projcache`), not an estimate;
- Converted with the official `deepseek-flash` price list (cache hit 0.02 / miss 1 / output 4 CNY per million tokens), and Beijing-time peak/off-peak is applied automatically (off-peak costs half of peak);
- The price table lives in `lib/pricing.cjs`; to switch models or adjust prices, edit that single file;
- When the ledger cannot be read the fields are `null` — it never invents a flattering number.

### Compaction threshold sweep (0.7.0)

`scripts/sweep.mjs` replays historical session logs to estimate total cost at different trigger points (no live session, no config changes):

```bash
node scripts/sweep.mjs <session id prefix…>
SWEEP_RATIOS=0.3,0.2,0.16 SWEEP_RETAIN=0.08 node scripts/sweep.mjs 588c5fb9
```

Measured curve on a local session (2,200 steps, retain=0.08):

| ratio | compactions | cost (CNY) |
|---|---:|---:|
| 0.30 (current) | 8 | 14.04 |
| 0.26 | 10 | 13.02 |
| 0.22 | 14 | 12.13 |
| 0.20 | 17 | 11.79 |
| 0.18 | 21 | 11.34 |
| 0.16 | 28 | 11.00 |
| 0.14 | 41 | 10.81 |

The pattern: 0.3 → 0.2 saves about 16%; below that the benefit flattens quickly while compactions double.
**Below ~0.16 it collapses**: the trigger approaches the retained tail, so the very next step is over the threshold again and compacts repeatedly within a single turn (0.14 measured 701 compactions, cost goes up).
The panel therefore adds a red `thrash risk` marker when `trigger − retain < 32K`.

### Token efficiency guidelines (0.8.0)

Every mechanism above trims **input**, but the real ledger (`session_projcache`) shows the last 7 days split roughly as **output 37.9%** (4 CNY/M — 200× a cache hit), **cache-hit input 35.9%** (the whole context re-sent every step), and **uncached input 26.2%**. 0.8.0 adds a static **Token efficiency guidelines** section to the system prompt so behaviour itself saves tokens:

- Six rules: lead with the conclusion and never restate code, paste whole files or write long summaries; batch independent tool calls in parallel and skip trial-and-error loops; prefer `grep/glob/offset/limit` or `guard_query` over whole-file reads, and local edits over whole-file writes; run only the minimal relevant validation and never repeat it; write no extra docs unless asked; remind the user to split long tasks or start a new session.
- Implemented as a separate host row `token-trim-guidelines` (`guidelines-host.js`): registers `token-trim:guidelines` via `ctx.systemPrompt.section()` at order `10400` (after persona suffix `10200`, before the context index `10500`).
- The text is static (`interpolate: false`; `text()` returns a constant), so it never changes with step or time and **never triggers an in-history system update** or breaks the prefix cache.
- Fails open: if the global section is rejected (e.g. duplicate name) it falls back to per-agent registration like `token-trim-index`; `enabled: false` or `injectMode: none` registers nothing.
- Leaves presets and personas untouched; `text` replaces the built-in rules wholesale.
- Editable in the settings UI: the **Token efficiency guidelines** card at the bottom of **Settings → Context window** lets you edit, save and restore the default. Custom text lives in `~/.dsh/token-trim/guidelines.json`; precedence: settings custom > `text` in config > built-in default. `guidelines-host` re-reads the file only when its signature (mtime+size) changes, so the text stays static between edits; saving applies from the next step without a restart (the live session gets one system-prompt update).

```yaml
- id: token-trim-guidelines
  name: dsh-token-trim/guidelines-host
  config:
    enabled: true
    injectMode: section   # section | none (observe cost only, inject nothing)
    sectionName: token-trim:guidelines
    sectionOrder: 10400
    # text: |             # optional: replace the built-in guidelines wholesale
```

### Learned keep-line ranking (0.10.0)

Rule salience knows what *looks* important; it cannot know which ordinary-looking line you will need again. 0.10.0 adds a small pure-JS line ranker that predicts exactly that — no LLM, no network, no sidecar service; the models are ~133 KB of JSON shipped inside `lib/`:

- **What it scores.** Every eligible middle-region line (16–500 chars) gets 71 features: rule score and error/path regexes, line shape and punctuation, template frequency, indentation, unique-token stats, block-start, position in the result, and the calling tool. A GBDT (150 trees) and a small MLP (71 → 64 → 32 → 1, 8 random seeds averaged, int8-quantized weights) each output a probability; they are blended 50/50. Lines are picked greedily by probability per added character until the kept-line budget is full; picks within 2 lines of each other merge into one run so the gap lines come along free.
- **Trained on real follow-ups.** Labels come from 510 truncated tool results in 103 real sessions: which lines were referenced or copied again in later steps (3,659 positive lines). Only derived per-line features and labels are used; raw session logs are not shipped. Invalid or missing model files fail open to the rule picker.
- **Budget.** In learned mode the anchors shrink and most of the budget goes to kept lines: sparse 7.5% head / 5% tail / 61.1% kept lines, dense 5% / 4% / 66.8%. The omitted-region index is compacted to ≤2 segments with 40-character representative lines and a one-line fetch hint. The hard ceiling still applies: `cap × maxOverflow` (1.1) is enforced by bisecting the budget, and if no shrink fits the result falls back to plain head/tail truncation.
- **Measured (2026-12-21).** Replay over 2,190 real capped results with the shipped code: average visible text **2,693 chars** vs **10,389** original (**−74.1%**), max visible/cap **1.100**, 0 results over 1.1×. On the 510 labeled results, kept rate of later-referenced lines: **37.3%** in rule mode (avg 2,500 chars) vs **79.1%** in learned mode with the shipped model (avg 2,749 chars). The 79.1% is optimistic because the shipped model was trained on those results; the 5-fold out-of-fold estimate for the same GBDT + 8-seed MLP blend is **71.6%** at avg 2,687 chars. Higher recall does not cut direct tokens — average output is set by the cap; it spends the same budget on lines that are more likely to be needed instead of on noise.
- **Rollback.** Set `learnedSalience: false` to return to rule-based keep lines. Explicit `headRatio` / `tailRatio` / `critRatio` / `salienceMaxLines` / `coverageMaxSeg` in config override the learned defaults too.

### Compaction cache alignment: mirror the conversation's reasoningEffort (0.11.0)

The upstream summarization call is meant to reuse the conversation's KV prefix cache: `compaction-basic` sends the system head plus the compacted span (a strict prefix of the main request — verified node by node: `shadowedSeqs[i] === surface[i+1]`) and appends the directive at the very end. But when it calls `ctx.llm.stream` it **omits `reasoningEffort`**, so the `dsh-llm-deepseek` serializer falls back to `connection.defaults.reasoningEffort ?? 'high'` and writes that into the wire body's `output_config.effort`. Consequences:

- When the conversation itself runs at `high` (the DSH default), the summary request has the same shape as the main request → the server reuses its prefix cache: **99.7–99.9% hit**, with only the 250–800 token directive as new input.
- When the conversation runs at any other effort (sub-agents commonly use `low`), the main request sends `'low'` while the summary sends `'high'`: the prefix tokens are identical, but the KV cache does not match across request shapes → only the ~3K static system head shared among same-shape summaries hits, and the remaining **~300K tokens are recomputed at full price** (this is where the ~97% cache miss on compaction calls in the bill comes from).

A full scan of session logs (43 sessions, 178 `compaction/summary` events) confirms it: main sessions at `effort=high` — 41 of 43 summaries fully cached (92.2% of tokens hit); at `effort=low` — 0 of 17 (4.8%). Sub-agents behave the same: 97.8% when `high`, ~1% (3072 tokens) for the four `low` sessions. The same switch shows up within a single session (0.9–11% at `low` → 99.7% at `high`). The clincher: after a same-shape summary call that was aborted mid-stream, a summary 9 hours later still hit 295552/295798 tokens (only 246 new) — the prefix is fine; the request shape was the blocker.

0.11.0 fills in that field in the `llm/stream` hook:

- Remembers, per `sessionId`, the `{provider, model, reasoningEffort}` of the most recent **ordinary** request (no `purpose`; auxiliary calls such as `session-title` / `auto-review` are ignored) — a bounded 256-entry LRU map;
- On a `purpose: 'compaction'` call whose `reasoningEffort` is absent and whose provider/model match the conversation, sets `options.reasoningEffort` to the conversation's value. Only that field is touched — messages, tools and the directive stay byte-identical, so the prefix cache still hits;
- Leaves the request alone when `reasoningEffort` was passed explicitly, when the session was never seen, when the route differs, or when options are frozen (fail-open);
- Every real alignment appends `compaction effort aligned session=… effort=…` to `init.log`; set `compactionEffortAlign: false` to disable.

With cache reads priced at ~1/10 of full input, the input stays at ~300K tokens but 99%+ of it bills at the cache-read rate ≈ **30K full-price-equivalent per call**, and the summarizer sees the untouched original. When the cache is truly cold (manual compaction long after the last request, prefix rewritten by the pruner, model switched) the call falls back to 300K at full price — in the scan that was 2 of 43 high-effort main sessions.

```yaml
    compactionEffortAlign: true   # mirror the conversation's reasoningEffort onto the summarization call (prefix-cache reuse)
```

### Per-session context index (0.11.0)

The `[context index]` section is no longer built from one process-wide singleton. Each session keeps its own text, compaction counter and touched-path list; the section is attached to that agent's own `systemPrompt` (the same pattern `dsh-memory-local` uses), and `session/created`, `compaction/*` and `tools/post-execute` only update the session they belong to. Creating or compacting another session therefore no longer rewrites a running session's system prompt (which used to re-send the whole system snapshot to every active session). A session's index changes only at its own start and after its own compaction. Audit rows carry a `session` field, and `ctx.contextIndex.textFor(sessionId)` / `rebuild(reason, sessionId?)` address a single session.

## Measured on the author's machine

As of 2026-12-20, from real sessions recorded in `~/.dsh/token-trim/manifest.jsonl` (not a benchmark script):

| metric | all time | last 30 days | last 7 days |
| --- | ---: | ---: | ---: |
| rewrites (excluding `guard_query` fetches) | 3,567 | 3,240 | 1,357 |
| characters rewritten | 36,744,171 → 8,447,928 | 32,796,102 → 7,434,823 | 6,964,643 → 2,763,316 |
| character cut | **−77.0%** | **−77.3%** | **−60.3%** |
| characters not re-sent (rough tokens) | 28.3M (≈8.7M) | 25.4M (≈7.8M) | 4.2M (≈1.3M) |
| `guard_query` fetches | 228 | 228 | 92 |

Top affected tools (all time, by characters saved; rewrites / original → visible / cut):

| tool | rewrites | characters | cut |
| --- | ---: | --- | ---: |
| `mcp__local-proxy__proxy_run` | 134 | 12,378,357 → 548,303 | **−95.6%** |
| `pwsh` | 2,994 | 15,960,461 → 6,489,779 | **−59.3%** |
| `cordis_inspect_query` | 86 | 2,710,796 → 113,664 | **−95.8%** |
| `grep` | 131 | 1,796,396 → 623,689 | **−65.3%** |
| `plugin_manager` | 44 | 687,440 → 30,691 | **−95.5%** |
| `cordis_inspect` | 11 | 702,979 → 57,432 | **−91.8%** |
| `team_task_list` | 31 | 735,745 → 184,097 | **−75.0%** |
| `job_output` | 22 | 631,454 → 84,878 | **−86.6%** |

Fetch kinds: `pattern` 83, `range` 84, `section` 48, `index` 11, `around` 2. Tokens use the plugin's own 0.306 tokens/char convention as a rough estimate; the real ratio depends on content.

Read these numbers carefully:

- **−77.0%** is the character cut **only over the results this plugin actually rewrote**. It is not the bill:
  small results, the system prompt, tool definitions and reasoning are outside the hook.
- A few rewrites get slightly longer (visible > original): 844 rows all time (838 in the last 30 days, 807 of them `pwsh` — mostly the rerun-closure handoff line and summary banners). They are already included in the net cut above.
- **−41.4%** is the 2026-11-17 bill-level model: earlier compaction (−31%) composed with this rule layer (−15% of the bill,
  measured by replaying 1,518 real tool results), minus rework (16 reruns, −0.13%), net −41.3%. It is a historical replay estimate, not an invoice, and not a post-0.8.0 measurement.
- The Savings tab shows the same split: gross, suspected-rework deduction, net — so you can see when the
  plugin starts to hurt instead of help.
- **Measured replay (in the tab).** Reads the real session logs and charges each rewrite once at the miss
  price and once per later request until the next compaction; the threshold side replays the measured
  per-step deltas under the current policy (`0.4 / 0.12`) and the shipped default (`0.8 / 0.16`). Rerun on
  2026-12-20: **−30.0% compaction + −4.7% trimming ≈ −34.7% gross**; after the panel's suspected-rework
  deduction (~3.5 percentage points) **≈ −31% net**. The −41.3% figure is the older corpus-level model kept
  as a comparison. Rewrites from before session ids existed are counted but not priced, and the tab says so.
- **Trimming layer in bill terms (2026-12-20).** The 2,181 rewrites in the last 30 days that align to real
  steps equal roughly 5.0M uncached miss tokens + 467M effective cache-read tokens; at `deepseek-flash`
  list prices that is about **¥16**, or **4%–5%** of the total bill for the period (≈ ¥370–380), and about
  **−4.9%** within the sessions that align. The replay uses relative weights (hit:miss:output = 1:10:15)
  while the CNY conversion uses real prices (1:50:200), so read both as orders of magnitude. Trimming only
  touches input; the real ledger is dominated by output (37.9% of the last 7 days) and cache-hit resends
  (35.9%), and the 0.8.0 behaviour guidelines are not counted yet.

### How rework is counted (revised 2026-11-17)

An earlier version paired rewrites by `tool + target` only, which counted two edits to the same file or a
`read` with `offset/limit` as rework. Measured against 7 days of session logs (8,528 tool calls), that rule
flagged 3,431 pairs of which only **48** had identical arguments. The estimator now records an argument
fingerprint and splits the signal:

| signal | rule | effect on the number |
| --- | --- | --- |
| **confirmed rerun** | same session + tool + target + identical arguments, within 30 min | deducted |
| **likely follow-up** | same target, different arguments, previous result was truncated/summarized, within 5 min | shown, **not** deducted |
| legacy rows (no fingerprint) | old rule, flagged as `legacy` | deducted, marked |

Deduction is still `count × average step cost` — an honest approximation, not a measurement of the extra step.
The sample sizes are visible in the tab, so you can judge them yourself.

### How the defaults were tuned (2026-11-17)

`tools/optimize-report.mjs` replays **8,551 real tool results from 7 days** (9.11M characters observed)
through the actual rule engine under different configs, and prices each rewrite by how many later requests
would still carry it:

| config | results rewritten | chars saved | bill impact | vs previous |
| --- | --- | --- | --- | --- |
| previous defaults (`minChars 2000`, `pwsh 4000`, whitelist only) | 265 | 1.13M | 90M | — |
| `minChars 1200` | 290 | 1.16M | 93M | +3% |
| + `pwsh 2500`, `inspect 8000` | 453 | 1.58M | 119M | +32% |
| + MCP tools get capped (`proxy_run 4000`) | 480 | 1.98M | 136M | +51% |
| **shipped in 0.2.0**: + `job_output 4000`, `grep 6000`, `capsDefault 6000` | 490 | 2.03M | 139M | **+55%** |
| (rejected) `read` cap 6000 | 598 | 2.23M | 164M | +83% |

The biggest miss was **MCP tools**: they were never in the whitelist, so 0.6M characters of proxy/command
output went in untouched. `capsDefault` now caps any tool that is not listed. The `read` cap is the largest
single remaining lever (+83%) and is still rejected: it previously caused re-reads that cost far more than
it saved, and that failure mode is not visible in a character-count replay.

## Safety model

1. **Fail open.** Any exception, any unexpected shape, any non-text result → the original result passes
   through untouched. A bug cannot block a tool.
2. **Single text block only.** Images, structured values and multi-block results are never rewritten.
3. **Originals are always written first**, to `~/.dsh/token-trim/artifacts/<sha16>.txt`, and the replacement
   carries that id.
4. **`guard_query`** reads inside the original, in two modes:
   - `pattern` — substring or `/regex/`, with context lines;
   - `fromLine` / `toLine` — an exact line range (1-based, inclusive, ≤400 lines), so continuing a
     truncated result costs one precise fetch instead of a full re-read.

   An artifact can be fetched **twice**; after that the tool returns the full text capped at 12K chars —
   because a third fetch costs more context than it saves.
5. **Audit trail.** Every transformation appends one line to `~/.dsh/token-trim/manifest.jsonl`
   (tool, mode, chars in/out, artifact id, session id).
6. **State is per agent.** Repeat-delta and unchanged detection are keyed by `session + tool + args`, so a
   sub-agent never receives "unchanged" for a result it never saw.

## What we tried and rejected (kept, so you don't repeat it)

- **Truncating `read` results.** Two real sessions, both truncated `read`s triggered a follow-up
  `offset/limit` read: saved 2.3K tokens, cost ~50K in extra steps. `read` is now off by default
  (`caps.read: 0`).
- **LLM summarization of logs.** Gold-recall 77.2% against the required 93.8%. Summaries lose the one line
  you need. Logs are capped, never summarized.
- **Sending "unchanged" across agents** — a real bug, fixed by the agent key above.
- **Model-based trimming (a local 4B).** Projected 3–6 points of bill for a resident 4B service; shelved.
- **Pairwise / listwise objectives and softer neighbour labels for the ranker.** Both raised the 5-fold OOF number (a neighbour-label MLP blended with a pairwise GBDT reached 72.6% vs 71.6% at the same budget), but exported and replayed end-to-end with the shipped transform they scored 78.7% against 79.1% for the shipped ensemble, so the simpler one stayed.

## Configuration

Patch row `token-trim` in the DSH profile:

```yaml
- id: token-trim
  name: dsh-token-trim
  config:
    enabled: true
    dryRun: false       # record what would happen, rewrite nothing
    minChars: 1200
    capsDefault: 6000   # any tool not listed below
    maxFetches: 2
    salience: true          # keep-lines + omitted-region index; false = plain head/tail
    learnedSalience: true   # rank middle lines with tiny pure-JS models (GBDT + MLP ensemble); false = rule-based only
    # ratios below are the rule-mode defaults. Learned mode uses its own (head 7.5% / tail 5% / kept lines 61.1%,
    # dense 5% / 4% / 66.8%); any of these keys set explicitly here overrides the defaults in both modes
    headRatio: 0.42
    tailRatio: 0.28
    critRatio: 0.22         # budget for kept signal lines
    coverageMaxSeg: 4       # max sections in the omitted-region index
    rerunClosure: true      # hand off "previous result was truncated" on same-target reruns
    rerunClosureWindowMs: 900000
    sessionThresholds: true # per-session compaction trigger
    sessionCooldownMs: 60000
    caps:
      pwsh: 2500
      cordis_inspect_query: 8000
      job_output: 4000
      grep: 6000
      'mcp__local-proxy__proxy_run': 4000
      read: 0           # 0 disables a cap (content tools stay untouched)
```

`dryRun: true` is the honest way to try it: the Savings tab fills up, the context does not change.

A separate row `token-trim-guidelines` (0.8.0) controls the behavioural guidelines in the system prompt:

```yaml
- id: token-trim-guidelines
  name: dsh-token-trim/guidelines-host
  config:
    enabled: true
    injectMode: section   # section | none (inject nothing)
    sectionName: token-trim:guidelines
    sectionOrder: 10400   # after persona suffix (10200), before the context index (10500)
    # text: |             # optional: replace the built-in Token efficiency guidelines
```

## Savings view

The **Savings** tab (next to Chat / Trajectory / Stats) shows, per window and per session:

- net bill estimate with the rework deduction spelled out;
- measured usage read from `dsh-context-kit`'s session cache when that plugin is installed
  (hit ×1 / miss ×10 / output ×15);
- this plugin's own char cut, per tool and per session;
- the last transformations with artifact ids.

## Companion package

`dsh-token-trim` owns the runtime savings: tool trimming, the context index, the view.
**`dsh-context-kit`** separately owns compaction-threshold tuning (Settings → Context). Install both for the
full effect; either works alone.

## License

MIT
