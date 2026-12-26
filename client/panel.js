// dsh-token-trim 的会话视图（Web 客户端插件）。
// 位置：对话上方的 View 标签行（conversation.view），与「对话 / 轨迹 / 统计」并列。
// 数据：tokenTrim/status + /report + /bill + /replay（均无参数，筛选在客户端）。
window.__ModuleLoader__.load({
  id: 'dsh-token-trim',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const EN = {
      label: 'Savings',
      title: 'Savings',
      subtitle: 'Measured from real session logs: compaction tuning + tool-result trimming, minus rework.',
      liveTitle: 'Bill saved (measured, net)',
      eq: 'net =',
      compaction: 'compaction tuning',
      rules: 'tool trimming',
      rework: 'suspected rework',
      continuation: 'likely follow-up reads',
      notDeducted: '(not deducted)',
      sample: 'samples',
      aligned: 'aligned',
      legacy: 'legacy rows (no session id)',
      stale: 'new rewrites pending · auto-refresh within 60s',
      policy: 'policy',
      modelTitle: 'fixed model (historical)',
      modelNote: 'Config-level replay from 2026-11-15: compaction −31% × rules −15% ≈ −41%. Kept for comparison; trust the measured number above.',
      charsTitle: 'Trimming detail',
      charsScope: 'this window',
      events: 'results rewritten',
      chars: 'characters',
      savedChars: 'saved',
      tokens: 'est. tokens',
      denom: 'The percentage is measured only over the results this plugin actually rewrote.',
      usageTitle: 'Bill usage (measured)',
      usageNote: 'From the dsh-context-kit session cache: hit ×1, miss ×10, output ×15.',
      usageHit: 'cache hit',
      usageMiss: 'miss',
      usageOut: 'output',
      usageCost: 'cost',
      sessionsTitle: 'By session',
      recentTitle: 'Recent rewrites',
      refresh: 'Refresh',
      busy: 'Loading…',
      auto: 'Live',
      paused: 'Paused',
      updated: 'updated',
      replayBtn: 'Run replay',
      replayBusy: 'Replaying…',
      runAll: 'All sessions',
      runThis: 'This session',
      empty: 'Nothing rewritten yet. token-guard only records results it actually changed.',
      none: 'No manifest yet — the plugin is idle, or dryRun never wrote anything.',
      dry: 'dryRun is ON: nothing is being rewritten.',
      error: 'Error',
      tool: 'tool',
      count: 'n',
      last: 'last',
      focus: 'Focus',
      clear: 'clear',
    }

    const ZH = {
      label: '节省',
      title: '账单节省',
      subtitle: '来自真实会话日志：压缩阈值调优 + 工具结果治理，再扣掉返工。',
      liveTitle: '账单净节省（实测）',
      eq: '即',
      compaction: '压缩阈值调优',
      rules: '工具治理',
      rework: '疑似返工',
      continuation: '疑似补读',
      notDeducted: '（未扣减）',
      sample: '样本',
      aligned: '已对齐',
      legacy: '条无会话 id（不计价）',
      stale: '有新改写待计入 · 60 秒内自动更新',
      policy: '策略',
      modelTitle: '固定模型（历史口径）',
      modelNote: '2026-11-15 的语料级回放：压缩 −31% × 规则 −15% ≈ −41%。保留作对照，以上面的实测为准。',
      charsTitle: '工具治理明细',
      charsScope: '本窗口',
      events: '条结果被改写',
      chars: '字符',
      savedChars: '省下',
      tokens: '约合 token',
      denom: '百分比的分母只是本插件实际改写过的工具结果。',
      usageTitle: '账单用量（实测）',
      usageNote: '来自 dsh-context-kit 的会话日志缓存：命中 ×1、未命中 ×10、输出 ×15。',
      usageHit: '缓存命中',
      usageMiss: '未命中',
      usageOut: '输出',
      usageCost: '成本',
      sessionsTitle: '按会话',
      recentTitle: '最近改写',
      refresh: '刷新',
      busy: '读取中…',
      auto: '实时',
      paused: '已暂停',
      updated: '更新于',
      replayBtn: '实测回放',
      replayBusy: '回放中…',
      runAll: '全部会话',
      runThis: '本会话',
      empty: '还没有被改写的工具结果。token-trim 只记录真正改过的结果。',
      none: '还没有 manifest —— 插件空闲，或 dryRun 从未写过盘。',
      dry: 'dryRun 已开启：内容没有被改写。',
      error: '出错',
      tool: '工具',
      count: '次数',
      last: '最近',
      focus: '聚焦',
      clear: '取消',
    }

    // 上下文窗口（compaction 阈值）：原先由 dsh-context-kit 提供，现在并入本插件。
    // 用 Object.assign 追加，避免改动已有 i18n 条目。
    Object.assign(EN, {
      winTitle: 'Context window',
      winHint: 'Compaction thresholds live in the profile patch. Saving rewrites them; restart DSH to apply.',
      winThreshold: 'Compact at',
      winRetain: 'Keep verbatim',
      winSave: 'Save',
      winSaved: 'Saved. Restart DSH to apply.',
      sessTitle: 'Per-session compaction',
      sessHint: 'Give one session its own trigger point. When it crosses that point, the gate compacts once early; other sessions keep the global threshold. Takes effect on the next step — no restart.',
      sessGlobal: 'global',
      sessSession: 'session',
      sessLive: 'live',
      sessApply: 'Apply',
      sessClear: 'Reset',
      sessNone: 'No unarchived sessions yet. Open a session and it appears here.',
      sessArchived: '{n} archived sessions hidden',
      sessUngrouped: 'Ungrouped',
      sessCount: 'sessions',
      sessNow: 'now',
      sessLast: 'last',
      sessStale: 'above global — no effect',
      sessUntitled: '(untitled)',
      sessPerStep: '/step',
      sessThrash: 'thrash risk',
      sessThrashHint: 'Trigger is too close to the retained tail: it will compact again right after compacting. Raise the ratio or lower the retain ratio.',
      winTrigger: 'triggers at',
      winKeep: 'keeps',
      winOfWindow: 'of window',
      winLoading: 'Loading…',
      winUnavailable: 'Not available',
      winShadowed: 'context-kit also active',
    })
    Object.assign(EN, {
      guidTitle: 'Token efficiency guidelines',
      guidHint: 'A static section injected into the system prompt (token-trim:guidelines). Saving writes to disk and applies from the next step — no restart. Each edit appends a system-prompt update to the live session.',
      guidDefault: 'built-in default',
      guidCustom: 'custom',
      guidSave: 'Save',
      guidSaved: 'Saved. Applies from the next step.',
      guidReset: 'Restore default',
      guidResetDone: 'Restored to the built-in default.',
      guidChars: 'chars',
      guidLoading: 'Loading…',
      guidTooLong: 'Too long',
      footStar: 'Star on GitHub',
      footIssues: 'Issues / feedback',
      footNote: 'If token-trim saves your context, a Star helps more people find it — bugs and ideas are welcome in Issues.',
    })
    Object.assign(ZH, {
      winTitle: '上下文窗口',
      winHint: '阈值写在 profile 补丁里；保存即改文件，重启 DSH 后生效。',
      winThreshold: '压缩触发',
      winRetain: '逐字保留',
      winSave: '保存',
      winSaved: '已保存，重启 DSH 后生效。',
      sessTitle: '按会话压缩',
      sessHint: '给某个会话单独的触发点：越过它就先压一次，其它会话仍用全局阈值。下一步生效，不用重启。',
      sessGlobal: '全局',
      sessSession: '会话',
      sessLive: '在线',
      sessApply: '应用',
      sessClear: '还原',
      sessNone: '还没有未归档的会话。打开一个会话后，它会出现在这里。',
      sessArchived: '已隐藏 {n} 个已归档会话',
      sessUngrouped: '未分组',
      sessCount: '个会话',
      sessNow: '当前',
      sessLast: '最近',
      sessStale: '高于全局，不生效',
      sessUntitled: '（未命名）',
      sessPerStep: '/步',
      sessThrash: '会反复压',
      sessThrashHint: '触发点离保留量太近：压完立刻又超阈值，一个回合里会反复压缩。把阈值调高、或把逐字保留调低。',
      winTrigger: '触发于',
      winKeep: '保留',
      winOfWindow: '占窗口',
      winLoading: '读取中…',
      winUnavailable: '不可用',
      winShadowed: 'context-kit 也在运行',
    })
    Object.assign(ZH, {
      guidTitle: 'Token 效率约定',
      guidHint: '作为静态小节注入系统提示（token-trim:guidelines）。保存即写盘，下一步生效，无需重启；改写后当前会话会追加一次系统提示更新。',
      guidDefault: '内置默认',
      guidCustom: '自定义',
      guidSave: '保存',
      guidSaved: '已保存，下一步生效。',
      guidReset: '恢复默认',
      guidResetDone: '已恢复内置默认。',
      guidChars: '字',
      guidLoading: '读取中…',
      guidTooLong: '超出上限',
      footStar: 'GitHub 点 Star',
      footIssues: '问题反馈',
      footNote: '如果 token-trim 帮你省了上下文，点个 Star 能让更多人看到它；bug 与建议请直接提 Issue。',
    })

    const CSS = [
      '.tg_view { display: flex; flex-direction: column; gap: 12px; padding: 18px 22px 40px; max-width: 920px; box-sizing: border-box; }',
      '.tg_head h2 { margin: 0 0 4px; font-size: 16px; }',
      '.tg_head p { margin: 0; opacity: .7; font-size: 12px; }',
      '.tg_row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }',
      '.tg_card { border: 1px solid rgba(127,127,127,.25); border-radius: 10px; padding: 12px; display: flex; flex-direction: column; gap: 8px; }',
      '.tg_card.muted { opacity: .72; }',
      '.tg_cardhead { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }',
      '.tg_cardhead strong { font-size: 13px; }',
      '.tg_hero { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }',
      '.tg_hero .tg_big { font-size: 30px; }',
      '.tg_seg { display: inline-flex; border: 1px solid rgba(127,127,127,.35); border-radius: 8px; overflow: hidden; }',
      '.tg_seg button { border: 0; background: transparent; color: inherit; padding: 4px 10px; font-size: 12px; cursor: pointer; }',
      '.tg_seg button.on { background: rgba(37,99,235,.18); font-weight: 600; }',
      '.tg_btn { border: 1px solid rgba(127,127,127,.35); background: transparent; color: inherit; border-radius: 8px; padding: 4px 10px; cursor: pointer; font-size: 12px; }',
      '.tg_btn:disabled { opacity: .5; cursor: default; }',
      '.tg_slider { flex: 1; min-width: 180px; accent-color: rgba(37,99,235,.9); }',
      '.tg_area { width: 100%; min-height: 212px; resize: vertical; box-sizing: border-box; border: 1px solid rgba(127,127,127,.32); border-radius: 8px; padding: 9px 11px; font-family: inherit; font-size: 12.5px; line-height: 1.7; color: inherit; background: rgba(127,127,127,.06); outline: none; }',
      '.tg_area:focus { border-color: rgba(37,99,235,.6); }',
      '.tg_lab { min-width: 88px; font-size: 12px; opacity: .85; }',
      '.tg_group { display: flex; flex-direction: column; gap: 8px; }',
      '.tg_group + .tg_group { padding-top: 10px; border-top: 1px solid rgba(127,127,127,.16); }',
      '.tg_grouphead { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }',
      '.tg_grouphead strong { font-size: 12.5px; }',
      '.tg_grouppath { font-size: 11px; opacity: .45; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 340px; }',
    '.tg_sessname { max-width: 260px; min-width: 88px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }',
      '.tg_big { font-size: 24px; font-weight: 600; font-variant-numeric: tabular-nums; }',
      '.tg_meta { font-size: 11px; opacity: .65; }',
      '.tg_note { font-size: 11px; opacity: .55; line-height: 1.5; }',
      '.tg_foot { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; padding: 2px; }',
      '.tg_link { font-size: 12px; color: inherit; opacity: .85; text-decoration: underline; text-underline-offset: 2px; cursor: pointer; }',
      '.tg_link:hover { opacity: 1; }',
      '.tg_warn { font-size: 12px; color: #d97706; }',
      '.tg_err { font-size: 12px; color: #dc2626; }',
      '.tg_table { width: 100%; border-collapse: collapse; font-size: 12px; }',
      '.tg_table th, .tg_table td { text-align: left; padding: 3px 6px; border-bottom: 1px solid rgba(127,127,127,.16); font-variant-numeric: tabular-nums; }',
      '.tg_table th { font-weight: 600; opacity: .7; }',
      '.tg_table td.num, .tg_table th.num { text-align: right; }',
      '.tg_table tr.clickable { cursor: pointer; }',
      '.tg_table tr.clickable:hover td { background: rgba(127,127,127,.08); }',
      '.tg_table tr.on td { background: rgba(37,99,235,.12); }',
      '.tg_ev { display: flex; gap: 8px; align-items: baseline; font-size: 12px; padding: 2px 0; border-bottom: 1px solid rgba(127,127,127,.1); }',
      '.tg_ev .t { min-width: 72px; opacity: .6; font-variant-numeric: tabular-nums; }',
      '.tg_ev .tg_target { opacity: .8; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1 1 120px; }',
      '.tg_chip { font-size: 10px; padding: 1px 6px; border-radius: 999px; background: rgba(127,127,127,.18); }',
      '.tg_chip.warn { background: rgba(217,119,6,.18); }',
    ].join('\n')

    const fmtBig = (value) => {
      if (!Number.isFinite(value)) return '—'
      if (Math.abs(value) >= 1e9) return (value / 1e9).toFixed(2) + 'B'
      if (Math.abs(value) >= 1e6) return (value / 1e6).toFixed(1) + 'M'
      if (Math.abs(value) >= 1e3) return Math.round(value / 1e3) + 'K'
      return String(Math.round(value))
    }
    const pct = (value) => (Number.isFinite(value) ? value.toFixed(1) + '%' : '—')
    const timeOf = (ts) => {
      if (!ts) return '—'
      const d = new Date(ts)
      const pad = (n) => String(n).padStart(2, '0')
      return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes())
    }
    const shortId = (id) => {
      const s = String(id || '')
      return s.length > 10 ? s.slice(0, 8) : s
    }
    const meta = (value) => h('div', { className: 'tg_meta' }, value)
    const TOK_PER_CHAR = 0.306

    const cache = { at: 0, data: null, loading: null }
    function loadReport(api, force) {
      if (!force && cache.data && Date.now() - cache.at < 15000) return Promise.resolve(cache.data)
      if (cache.loading) return cache.loading
      cache.loading = api.report()
        .then(function (data) { cache.at = Date.now(); cache.data = data; cache.loading = null; return data })
        .catch(function (cause) { cache.loading = null; throw cause })
      return cache.loading
    }

    function makeT(ctx) {
      try {
        ctx.locale.register('token-trim', { en: EN, zh: ZH })
      } catch {}
      let bound
      try {
        bound = ctx.locale.bind('token-trim')
      } catch {}
      return function t(key, fallback) {
        try {
          if (typeof bound === 'function') {
            const value = bound(key)
            if (typeof value === 'string' && value) return value
          } else if (bound && typeof bound[key] === 'string') {
            return bound[key]
          }
        } catch {}
        let id = 'en'
        try {
          // LocaleSnapshot has `active` (not `id`); the old `.id` read was always
          // undefined, which pinned every panel to English.
          const snap = typeof ctx.locale.getLocale === 'function' ? ctx.locale.getLocale() : ctx.locale.getSnapshot()
          id = String((snap && (snap.active || snap.id || snap.locale)) || id)
        } catch {}
        const dict = id === 'zh' ? ZH : EN
        return dict[key] || fallback || key
      }
    }

    function fmtK(value) {
      const n = Number(value) || 0
      return n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'K' : String(n)
    }

    function fmtCny(value) {
      const n = Number(value) || 0
      if (n <= 0) return '¥0'
      if (n < 0.01) return '<¥0.01'
      return '¥' + (n < 1 ? n.toFixed(3) : n.toFixed(2))
    }

    /** 一行成本摘要：¥累计 · 缓存命中率 · 平均每步上下文。t 必须由调用方传入（模块作用域拿不到组件 props）。 */
    function costText(cost, t) {
      if (!cost || !cost.tokens) return null
      try {
        const parts = [fmtCny(cost.cny)]
        if (cost.cacheHitRate !== null && cost.cacheHitRate !== undefined) parts.push(Math.round(cost.cacheHitRate * 100) + '%')
        if (cost.avgContext) parts.push(fmtK(cost.avgContext) + (typeof t === 'function' ? t('sessPerStep') : '/step'))
        return parts.join(' · ')
      } catch {
        // 成本字段是加分项，算不出来就不显示，绝不能让整页白屏
        return null
      }
    }

    function makeApi(ctx) {
      function call(method, args) {
        return ctx.connection.rpc.call('/api', 'tokenTrim/' + method, { args: args || {} }, undefined).then(function (response) {
          if (response && response.ok) return response.value
          const message = response && response.error ? response.error.message : 'token trim remote call failed'
          const error = new Error(message)
          error.code = response && response.error ? response.error.code : 'REMOTE_FAILED'
          throw error
        })
      }
      return {
        report: () => call('report', {}),
        status: () => call('status', {}),
        bill: () => call('bill', {}),
        replay: () => call('replay', {}),
        windowStatus: () => call('windowStatus', {}),
        windowSave: (input) => call('windowSave', input || {}),
        sessions: () => call('sessions', {}),
        sessionSet: (input) => call('sessionSet', input || {}),
        sessionClear: (input) => call('sessionClear', input || {}),
        guidelinesStatus: () => call('guidelinesStatus', {}),
        guidelinesSave: (text) => call('guidelinesSave', { text: text }),
        guidelinesReset: () => call('guidelinesReset', {}),
      }
    }

    function viewModel(data, focus, days) {
      const cutoff = days > 0 ? Date.now() - days * 86400000 : 0
      const sessions = (data.sessions || []).filter(function (s) { return !cutoff || s.last >= cutoff })
      const selected = focus ? sessions.find(function (s) { return s.id === focus }) || null : null
      const pool = selected ? [selected] : sessions
      const totals = { events: 0, orig: 0, vis: 0, saved: 0 }
      const toolMap = new Map()
      for (const s of pool) {
        totals.events += s.events
        totals.orig += s.orig
        totals.vis += s.vis
        totals.saved += s.saved
        for (const tool of s.tools || []) {
          const cur = toolMap.get(tool.name) || { name: tool.name, events: 0, saved: 0 }
          cur.events += tool.events
          cur.saved += tool.saved
          toolMap.set(tool.name, cur)
        }
      }
      totals.cutPct = totals.orig ? Number(((1 - totals.vis / totals.orig) * 100).toFixed(1)) : 0
      totals.tokens = Math.round(totals.saved * TOK_PER_CHAR)
      const events = (data.events || []).filter(function (e) {
        if (cutoff && e.ts < cutoff) return false
        return selected ? e.session === selected.id : true
      })
      return {
        sessions,
        selected,
        totals,
        tools: [...toolMap.values()].sort(function (a, b) { return b.saved - a.saved }),
        events,
      }
    }

    function Seg(props) {
      const options = [
        { value: 0, label: props.t('allTime') },
        { value: 7, label: props.t('days7') },
        { value: 30, label: props.t('days30') },
      ]
      return h('div', { className: 'tg_seg' }, options.map((opt) =>
        h('button', {
          key: opt.value,
          type: 'button',
          className: props.value === opt.value ? 'on' : '',
          onClick: function () { props.onChange(opt.value) },
        }, opt.label),
      ))
    }

    // 上下文窗口卡片：自读自写，Savings 视图与 Settings 两处共用。
    function WindowCard(props) {
      const t = props.t
      const api = props.api
      const [win, setWin] = React.useState(null)
      const [winT, setWinT] = React.useState(0.5)
      const [winR, setWinR] = React.useState(0.16)
      const [winBusy, setWinBusy] = React.useState(false)
      const [winMsg, setWinMsg] = React.useState('')

      React.useEffect(function () {
        api.windowStatus()
          .then(function (value) {
            setWin(value || {})
            if (Number.isFinite(value && value.thresholdRatio)) setWinT(value.thresholdRatio)
            if (Number.isFinite(value && value.retainRatio)) setWinR(value.retainRatio)
          })
          .catch(function () { setWin({ unavailable: true }) })
      }, [api])

      if (!win || win.unavailable) return null

      const cw = Number(win.contextWindow) || 1048576
      const trig = Math.max(0, Math.min(Math.floor(cw * winT), cw - 256000 - 65536))
      const save = function () {
        setWinBusy(true)
        setWinMsg('')
        return api.windowSave({ thresholdRatio: Number(winT), retainRatio: Number(winR) })
          .then(function (value) { setWin(value || {}); setWinMsg(t('winSaved')) })
          .catch(function (cause) { setWinMsg(String(cause && cause.message ? cause.message : cause)) })
          .then(function () { setWinBusy(false) })
      }

      return h('div', { className: 'tg_card' },
        h('div', { className: 'tg_cardhead' },
          h('strong', null, t('winTitle')),
          win.profileDir ? h('span', { className: 'tg_meta' }, win.profileDir) : null,
          win.consistent === false ? h('span', { className: 'tg_chip warn' }, 'mixed') : null,
          win.shadowed ? h('span', { className: 'tg_chip warn' }, t('winShadowed')) : null),
        h('div', { className: 'tg_row' },
          h('span', { className: 'tg_lab' }, t('winThreshold')),
          h('input', {
            className: 'tg_slider', type: 'range', min: 0.2, max: 0.85, step: 0.01, value: winT,
            onChange: function (event) { setWinT(Number(event.target.value)) },
          }),
          h('span', { className: 'tg_meta' }, Math.round(winT * 100) + '% · ' + t('winTrigger') + ' ' + fmtK(trig))),
        h('div', { className: 'tg_row' },
          h('span', { className: 'tg_lab' }, t('winRetain')),
          h('input', {
            className: 'tg_slider', type: 'range', min: 0.02, max: Math.max(0.03, winT - 0.02), step: 0.01, value: winR,
            onChange: function (event) { setWinR(Number(event.target.value)) },
          }),
          h('span', { className: 'tg_meta' }, Math.round(winR * 100) + '% · ' + t('winKeep') + ' ' + fmtK(Math.floor(cw * winR)))),
        h('div', { className: 'tg_row' },
          h('button', { className: 'tg_btn', type: 'button', disabled: winBusy || Boolean(win.shadowed), onClick: save },
            winBusy ? t('busy') : t('winSave')),
          h('span', { className: 'tg_meta' }, winMsg || t('winHint'))))
    }

    // 按会话压缩阈值：所有未归档会话按工作区分组列出，可单独调、可还原成全局。
    function SessionCard(props) {
      const t = props.t
      const api = props.api
      const me = props.sessionId || ''
      const [data, setData] = React.useState(null)
      const [draft, setDraft] = React.useState({})
      const [busy, setBusy] = React.useState('')
      const [msg, setMsg] = React.useState('')

      const load = function () {
        api.sessions()
          .then(function (value) { setData(value || { sessions: [] }) })
          .catch(function (cause) { setData({ available: false, error: String((cause && cause.message) || cause) }) })
      }
      React.useEffect(function () { load() }, [api])

      if (!data || data.available === false) return null
      const sessions = data.sessions || []
      const groups = data.groups && data.groups.length
        ? data.groups
        : (sessions.length ? [{ id: '', title: null, path: '', sessions: sessions }] : [])
      const shownGroups = groups.filter(function (group) { return (group.sessions || []).length > 0 })
      const archivedHidden = Number(data.archivedHidden) || 0
      const edit = function (row) {
        setBusy(row.sessionId)
        setMsg('')
        api.sessionSet({ sessionId: row.sessionId, ratio: Number(draft[row.sessionId] ?? row.ratio) })
          .then(load)
          .catch(function (cause) { setMsg(String((cause && cause.message) || cause)) })
          .then(function () { setBusy('') })
      }
      const reset = function (row) {
        setBusy(row.sessionId)
        setMsg('')
        api.sessionClear({ sessionId: row.sessionId })
          .then(load)
          .catch(function (cause) { setMsg(String((cause && cause.message) || cause)) })
          .then(function () { setBusy('') })
      }
      const renderRow = function (row) {
        // 单行渲染出错只降级这一行：整卡片白屏比少一行严重得多（0.7.0 踩过一次）。
        const wrap = function (fn) {
          try {
            return fn()
          } catch (cause) {
            return h('div', { key: row.sessionId, className: 'tg_row tg_err' },
              h('span', { className: 'tg_sessname' }, String(row.sessionId).slice(-8)),
              h('span', { className: 'tg_err' }, String((cause && cause.message) || cause)))
          }
        }
        return wrap(function () {
          const globalRatio = Number(row.globalRatio) > 0 ? Number(row.globalRatio) : 0.4
          // 只能提前：超过全局阈值就没有意义（compaction-basic 自己的 pre-step 会先压），
          // 所以滑杆上限就是全局值，别留一个拖了也不生效的区间。
          const maxRatio = Math.min(0.85, Math.max(0.25, globalRatio))
          const raw = Number(draft[row.sessionId] ?? row.ratio)
          const ratio = Math.min(raw, maxRatio)
          const stale = raw > globalRatio + 1e-9
          const isMe = me && row.sessionId === me
          const shortId = String(row.sessionId).replace(/^session-/, '').slice(-8)
          // 有些会话还没有标题（空会话、标题生成未跑）：别退化成只显示短 id，看着像 bug。
          const hasTitle = !!(row.shortTitle || row.firstPrompt)
          const name = hasTitle ? (row.shortTitle || row.firstPrompt) : t('sessUntitled')
          return h('div', { key: row.sessionId, className: 'tg_row', style: isMe ? { fontWeight: 600 } : null },
            h('span', { className: 'tg_sessname', title: row.title || row.firstPrompt || row.sessionId }, (isMe ? '● ' : '') + name),
            h('span', { className: 'tg_meta' }, shortId),
            costText(row.cost, t) ? h('span', { className: 'tg_meta', title: (row.cost.steps || 0) + ' steps' }, costText(row.cost, t)) : null,
            row.live ? h('span', { className: 'tg_chip' }, t('sessLive')) : null,
            h('span', { className: 'tg_chip' }, row.source === 'session' ? t('sessSession') : t('sessGlobal')),
            stale ? h('span', { className: 'tg_chip' }, t('sessStale')) : null,
            row.thrashRisk ? h('span', { className: 'tg_chip', title: t('sessThrashHint') }, t('sessThrash')) : null,
            h('input', {
              className: 'tg_slider', type: 'range', min: 0.2, max: maxRatio, step: 0.01, value: ratio,
              onChange: function (event) {
                const next = Object.assign({}, draft)
                next[row.sessionId] = Number(event.target.value)
                setDraft(next)
              },
            }),
            h('span', { className: 'tg_meta' }, Math.round(ratio * 100) + '% · ' + fmtK(row.triggerTokens) + (stale ? ' > ' + Math.round(globalRatio * 100) + '%' : '')),
            h('span', { className: 'tg_meta' }, row.lastAction === 'compacted' ? t('sessLast') + ' ✓ ' + (row.lastReason || '') : (row.lastReason || '')),
            h('button', { className: 'tg_btn', type: 'button', disabled: busy === row.sessionId, onClick: function () { edit(row) } }, t('sessApply')),
            h('button', { className: 'tg_btn', type: 'button', disabled: busy === row.sessionId, onClick: function () { reset(row) } }, t('sessClear')))
        })
      }

      return h('div', { className: 'tg_card' },
        h('div', { className: 'tg_cardhead' },
          h('strong', null, t('sessTitle')),
          data.file ? h('span', { className: 'tg_meta' }, data.file) : null,
          archivedHidden ? h('span', { className: 'tg_chip' }, String(t('sessArchived')).replace('{n}', String(archivedHidden))) : null,
          sessions.length ? h('span', { className: 'tg_meta' }, String(sessions.length) + ' ' + t('sessCount')) : null),
        h('p', { className: 'tg_meta' }, t('sessHint')),
        sessions.length === 0 ? h('div', { className: 'tg_meta' }, t('sessNone')) : null,
        shownGroups.map(function (group, index) {
          const titled = Boolean(group.title) || (group.ungrouped && Boolean(data.grouped)) || Boolean(data.grouped) || shownGroups.length > 1
          return h('div', { key: group.id || ('group-' + index), className: 'tg_group' },
            titled
              ? h('div', { className: 'tg_grouphead' },
                  h('strong', null, group.title || t('sessUngrouped')),
                  group.path ? h('span', { className: 'tg_grouppath', title: group.path }, group.path) : null,
                  h('span', { className: 'tg_meta' }, String(group.sessions.length) + ' ' + t('sessCount')))
              : null,
            group.sessions.map(renderRow))
        }),
        msg ? h('div', { className: 'tg_meta' }, msg) : null,
        data.error ? h('div', { className: 'tg_err' }, String(data.error)) : null)
    }

    // Token 效率约定：编辑注入 system prompt 的静态小节文本（存 ~/.dsh/token-trim/guidelines.json）。
    function GuidelinesCard(props) {
      const t = props.t
      const api = props.api
      const [info, setInfo] = React.useState(null)
      const [draft, setDraft] = React.useState('')
      const [dirty, setDirty] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [msg, setMsg] = React.useState('')
      const [err, setErr] = React.useState('')

      const adopt = function (value) {
        if (!value || value.unavailable) { setInfo({ unavailable: true }); return }
        setInfo(value)
        setDraft(typeof value.text === 'string' ? value.text : '')
        setDirty(false)
      }
      React.useEffect(function () {
        api.guidelinesStatus()
          .then(adopt)
          .catch(function (cause) {
            setInfo({ unavailable: true })
            setErr(String((cause && cause.message) || cause))
          })
      }, [api])

      if (!info) return h('div', { className: 'tg_meta' }, t('guidLoading'))
      if (info.unavailable) return null

      const limit = Number(info.maxChars) || 8000
      const count = draft.trim().length
      const over = count > limit
      const defaultText = String(info.defaultText || '').trim()
      const sameAsCurrent = draft.trim() === String(info.text || '').trim()
      const resetNeeded = Boolean(info.custom) || draft.trim() !== defaultText

      const run = function (promise, done) {
        setBusy(true)
        setMsg('')
        setErr('')
        return promise
          .then(function (value) { adopt(value); setMsg(t(done)) })
          .catch(function (cause) { setErr(String((cause && cause.message) || cause)) })
          .then(function () { setBusy(false) })
      }
      const save = function () { return run(api.guidelinesSave(draft), 'guidSaved') }
      const reset = function () { return run(api.guidelinesReset(), 'guidResetDone') }

      return h('div', { className: 'tg_card' },
        h('div', { className: 'tg_cardhead' },
          h('strong', null, t('guidTitle')),
          h('span', { className: 'tg_chip' }, info.custom ? t('guidCustom') : t('guidDefault')),
          h('span', { className: 'tg_meta' }, count + ' / ' + limit + ' ' + t('guidChars'))),
        h('p', { className: 'tg_meta' }, t('guidHint')),
        h('textarea', {
          className: 'tg_area',
          value: draft,
          spellCheck: false,
          onChange: function (event) {
            setDraft(event.target.value)
            setDirty(true)
            setMsg('')
            setErr('')
          },
        }),
        h('div', { className: 'tg_row' },
          h('button', { className: 'tg_btn', type: 'button', disabled: busy || over || !dirty || sameAsCurrent, onClick: save },
            busy ? t('busy') : t('guidSave')),
          h('button', { className: 'tg_btn', type: 'button', disabled: busy || !resetNeeded, onClick: reset }, t('guidReset')),
          over ? h('span', { className: 'tg_warn' }, t('guidTooLong') + ' · ' + count + ' / ' + limit) : null,
          !over && msg ? h('span', { className: 'tg_meta' }, msg) : null,
          err ? h('span', { className: 'tg_err' }, err) : null))
    }

    const REPO_URL = 'https://github.com/LISHUANGXI1412/dsh-token-trim'

    // 视图底部的 GitHub 入口：安装与使用都在 DSH 内，这里是把用户带回仓库的唯一触点。
    function Footer(props) {
      const t = props.t
      return h('div', { className: 'tg_foot' },
        h('a', { className: 'tg_link', href: REPO_URL, target: '_blank', rel: 'noopener noreferrer' }, '★ ' + t('footStar')),
        h('a', { className: 'tg_link', href: REPO_URL + '/issues', target: '_blank', rel: 'noopener noreferrer' }, t('footIssues')),
        h('span', { className: 'tg_note' }, t('footNote')))
    }

    // Settings 里的独立小节（原先属于 dsh-context-kit 的 settings.section）。
    function WindowPanel(props) {
      return h('div', { className: 'tg_view' },
        h('div', { className: 'tg_head' },
          h('h2', null, props.t('winTitle')),
          h('p', null, props.t('winHint'))),
        WindowCard({ t: props.t, api: props.api }),
        SessionCard({ t: props.t, api: props.api, sessionId: props.sessionId || '' }),
        GuidelinesCard({ t: props.t, api: props.api }),
        h(Footer, { t: props.t }))
    }

    function Panel(props) {
      const t = props.t
      const api = props.api
      const sessionId = props.sessionId || ''
      const [data, setData] = React.useState(null)
      const [bill, setBill] = React.useState(null)
      const [replay, setReplay] = React.useState(null)
      const [days, setDays] = React.useState(0)
      const [focus, setFocus] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [replayBusy, setReplayBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const [status, setStatus] = React.useState(null)
      const [auto, setAuto] = React.useState(true)
      const [updatedAt, setUpdatedAt] = React.useState(0)

      // 回放元信息 + 失败退避：失败后 5s→10s→…→300s 再试，避免每 5 秒重跑一次
      // （每次回放要在 worker 里解压最多 32MB × N 的会话日志）。
      const replayMeta = React.useRef({ at: 0, records: -1, retryAt: 0, retryDelay: 5000 })

      const load = React.useCallback(function (force, silent) {
        if (!silent) setBusy(true)
        return Promise.all([
          loadReport(api, force),
          api.status().catch(function () { return null }),
          api.bill().catch(function () { return null }),
        ])
          .then(function (results) {
            setData(results[0])
            if (results[1]) setStatus(results[1])
            if (results[2]) setBill(results[2])
            setUpdatedAt(Date.now())
            setError('')
          })
          .catch(function (cause) { setError(String(cause && cause.message ? cause.message : cause)) })
          .then(function () { if (!silent) setBusy(false) })
      }, [api])

      const runReplay = React.useCallback(function (silent) {
        if (!silent) setReplayBusy(true)
        return api.replay()
          .then(function (value) {
            setReplay(value)
            setError('')
            replayMeta.current.retryAt = 0
            replayMeta.current.retryDelay = 5000
          })
          .catch(function (cause) {
            setError(String(cause && cause.message ? cause.message : cause))
            const meta = replayMeta.current
            meta.retryAt = Date.now() + meta.retryDelay
            meta.retryDelay = Math.min(meta.retryDelay * 2, 300000)
          })
          .then(function () { setReplayBusy(false) })
      }, [api])

      React.useEffect(function () { load(false, false) }, [load])

      // 实时：视图可见时每 5 秒静默重读；切回页面立即补一次。
      React.useEffect(function () {
        if (!auto) return undefined
        const tick = function () {
          if (typeof document !== 'undefined' && document.hidden) return
          load(true, true).catch(function () {})
        }
        const timer = setInterval(tick, 5000)
        const onVisible = function () {
          if (typeof document !== 'undefined' && !document.hidden) load(true, true).catch(function () {})
        }
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)
        return function () {
          clearInterval(timer)
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
        }
      }, [auto, load])

      // 回放很贵（解压日志在 worker 里也要 2–5 秒）：首次进入自动跑一次，之后最多 60 秒一次，
      // 且同一条改写批次不重复跑。忙碌时跳过，避免排队。失败走退避，不每 5 秒重跑。
      React.useEffect(function () {
        if (!data || !auto || replayBusy) return
        const records = data.records || 0
        const now = Date.now()
        const first = replay === null
        const changed = records !== replayMeta.current.records
        const elapsed = now - replayMeta.current.at
        if (first) {
          if (now < (replayMeta.current.retryAt || 0)) return
        } else if (!(changed && elapsed > 60000)) {
          return
        }
        replayMeta.current.at = now
        replayMeta.current.records = records
        runReplay(true)
      }, [data, auto, replay, replayBusy, runReplay])

      const model = data ? viewModel(data, focus, days) : null
      const rows = []

      if (error) rows.push(h('div', { className: 'tg_err' }, t('error') + ': ' + error))
      if (status && status.dryRun) rows.push(h('div', { className: 'tg_warn' }, t('dry')))
      if (data && !data.available) rows.push(meta(t('none')))

      // 上下文窗口（阈值）卡片：与 Settings 里那块同一组件、同一数据源。
      rows.push(h(WindowCard, { key: 'window', t: t, api: api }))
      rows.push(h(SessionCard, { key: 'sessions', t: t, api: api, sessionId: sessionId }))

      if (model) {
        const rt = replay && replay.totals ? replay.totals : null
        const netModel = bill && Number.isFinite(bill.netPct) ? bill.netPct : 41.3
        const reworkPct = bill && bill.rework && Number.isFinite(bill.rework.pctOfBaseline) ? bill.rework.pctOfBaseline : 0
        const netMeasured = rt ? rt.totalPct - reworkPct : 0

        // 1) 实测净节省（压缩阈值 + 工具治理 − 疑似返工），放首位
        rows.push(h('div', { className: 'tg_card' },
          h('div', { className: 'tg_hero' },
            h('span', { className: 'tg_big' }, rt ? '−' + pct(netMeasured) : '—'),
            h('span', { className: 'tg_meta' }, t('liveTitle'))),
          h('div', { className: 'tg_row' },
            meta(rt ? t('compaction') + ' +' + pct(rt.compactionPct) : t('compaction') + ' …'),
            meta(rt ? t('rules') + ' +' + pct(rt.rulePct) : t('rules') + ' …'),
            meta(t('rework') + ' −' + reworkPct.toFixed(2) + '%'),
            bill && bill.rework && bill.rework.continuation
              ? meta(t('continuation') + ' ' + bill.rework.continuation + ' ' + t('notDeducted'))
              : null),
          h('div', { className: 'tg_row' },
            meta(rt ? t('eq') + ' +' + pct(rt.totalPct) + ' − ' + reworkPct.toFixed(2) + '%' : ''),
            rt ? meta(t('sample') + ' ' + rt.sessions + ' · ' + t('aligned') + ' ' + rt.aligned + '/' + rt.events) : null,
            rt && rt.legacy ? meta(rt.legacy + ' ' + t('legacy')) : null,
            rt && replay.policy ? meta(t('policy') + ' ' + replay.policy.thresholdRatio + ' / ' + replay.policy.retainRatio) : null,
            rt && data && data.records !== replayMeta.current.records && !replayBusy ? meta(t('stale')) : null),
          h('div', { className: 'tg_note' },
            rt
              ? '反事实回放：压缩按当前策略 vs 出厂 0.8/0.16；工具治理按每条改写结果的实际存活步数计费。'
              : '点「实测回放」按真实会话日志计算。'),
          replayBusy ? h('div', { className: 'tg_note' }, t('replayBusy')) : null))

        // 2) 固定模型（次要，明确标注）
        rows.push(h('div', { className: 'tg_card muted' },
          h('div', { className: 'tg_cardhead' },
            h('strong', null, t('modelTitle')),
            meta('−' + netModel.toFixed(1) + '%')),
          h('div', { className: 'tg_note' }, t('modelNote'))))

        // 3) 工具治理明细（字符口径）
        rows.push(h('div', { className: 'tg_card' },
          h('div', { className: 'tg_cardhead' },
            h('strong', null, t('charsTitle')),
            meta(t('charsScope') + ' · ' + model.totals.events + ' ' + t('events'))),
          h('div', { className: 'tg_row' },
            h('span', { className: 'tg_big' }, '−' + pct(model.totals.cutPct)),
            meta(fmtBig(model.totals.orig) + ' → ' + fmtBig(model.totals.vis) + ' ' + t('chars')),
            meta(t('savedChars') + ' ' + fmtBig(model.totals.saved) + ' ≈ ' + fmtBig(model.totals.tokens) + ' tok')),
          h('table', { className: 'tg_table' },
            h('thead', null, h('tr', null,
              h('th', null, t('tool')),
              h('th', { className: 'num' }, t('count')),
              h('th', { className: 'num' }, t('savedChars')))),
            h('tbody', null, model.tools.slice(0, 6).map((tool) =>
              h('tr', { key: tool.name },
                h('td', null, tool.name),
                h('td', { className: 'num' }, tool.events),
                h('td', { className: 'num' }, fmtBig(tool.saved)))))),
          h('div', { className: 'tg_note' }, t('denom'))))

        // 4) 账单用量
        if (bill && bill.available && bill.totals) {
          const bt = bill.totals
          rows.push(h('div', { className: 'tg_card' },
            h('div', { className: 'tg_cardhead' },
              h('strong', null, t('usageTitle')),
              meta(bt.sessions + ' ' + t('sample') + ' · ' + fmtBig(bt.steps) + ' steps')),
            h('div', { className: 'tg_row' },
              meta(t('usageHit') + ' ' + fmtBig(bt.hit)),
              meta(t('usageMiss') + ' ' + fmtBig(bt.miss)),
              meta(t('usageOut') + ' ' + fmtBig(bt.out)),
              meta(t('usageCost') + ' ' + fmtBig(bt.cost))),
            h('div', { className: 'tg_note' }, t('usageNote')),
            bill.updatedAt ? meta(t('updated') + ' ' + timeOf(bill.updatedAt)) : null))
        }

        // 5) 按会话
        rows.push(h('div', { className: 'tg_card' },
          h('div', { className: 'tg_cardhead' },
            h('strong', null, t('sessionsTitle')),
            focus ? h('button', { className: 'tg_btn', type: 'button', onClick: function () { setFocus('') } }, t('clear')) : null,
            !focus && sessionId ? h('button', { className: 'tg_btn', type: 'button', onClick: function () { setFocus(sessionId) } }, t('runThis')) : null),
          h('table', { className: 'tg_table' },
            h('thead', null, h('tr', null,
              h('th', null, ''),
              h('th', { className: 'num' }, t('count')),
              h('th', { className: 'num' }, t('savedChars')),
              h('th', null, t('last')))),
            h('tbody', null, model.sessions.slice(0, 10).map((row) =>
              h('tr', {
                key: row.id,
                className: 'clickable' + (model.selected && model.selected.id === row.id ? ' on' : ''),
                onClick: function () { setFocus(model.selected && model.selected.id === row.id ? '' : row.id) },
              },
                h('td', null, row.id === 'legacy' ? 'legacy' : shortId(row.id)),
                h('td', { className: 'num' }, row.events),
                h('td', { className: 'num' }, fmtBig(row.saved)),
                h('td', { className: 'tg_meta' }, timeOf(row.last))))))))

        // 6) 最近改写
        rows.push(h('div', { className: 'tg_card' },
          h('div', { className: 'tg_cardhead' }, h('strong', null, t('recentTitle'))),
          ...model.events.slice(0, 10).map(function (row, index) {
            return h('div', { className: 'tg_ev', key: index },
              h('span', { className: 't' }, timeOf(row.ts).slice(5)),
              h('span', { className: 'tg_chip' }, row.tool + ' · ' + row.mode),
              h('span', { className: 'tg_meta' }, fmtBig(row.orig) + '→' + fmtBig(row.vis)),
              h('span', { className: 'tg_target' }, row.target || ''),
              row.dryRun ? h('span', { className: 'tg_chip warn' }, 'dry') : null)
          })))

        if (status) {
          const where = []
          if (status.artifactDir) where.push(meta(status.artifactDir))
          if (status.manifest) where.push(meta(status.manifest))
          if (where.length) rows.push(h('div', { className: 'tg_card muted' }, ...where))
        }
      }

      return h('div', { className: 'tg_view' },
        h('div', { className: 'tg_head' },
          h('h2', null, t('title')),
          h('p', null, t('subtitle'))),
        h('div', { className: 'tg_row' },
          h(Seg, { t: t, value: days, onChange: setDays }),
          h('button', { className: 'tg_btn', type: 'button', disabled: busy, onClick: function () { return load(true, false) } },
            busy ? t('busy') : t('refresh')),
          h('button', { className: 'tg_btn', type: 'button', disabled: replayBusy, onClick: function () { return runReplay(false) } },
            replayBusy ? t('replayBusy') : t('replayBtn')),
          h('button', { className: 'tg_btn', type: 'button', onClick: function () { setAuto(function (value) { return !value }) } },
            auto ? t('auto') : t('paused')),
          updatedAt ? h('span', { className: 'tg_meta' }, t('updated') + ' ' + new Date(updatedAt).toLocaleTimeString()) : null),
        ...rows,
        h(Footer, { t: t }))
    }

    return {
      inject: ['slots', 'connection', 'locale'],
      // 测试钩子：渲染辅助函数本身最容易在白屏类 bug 里背锅，单独暴露给 test/client.mjs。
      __test__: { costText, fmtCny, fmtK },
      apply(ctx) {
        const style = document.createElement('style')
        style.dataset.plugin = 'dsh-token-trim'
        style.textContent = CSS
        document.head.appendChild(style)
        ctx.effect(function () {
          return function () { style.remove() }
        })

        const t = makeT(ctx)
        const api = makeApi(ctx)

        ctx.slots.inject('conversation.view', function () {
          return ctx.slots.register({
            name: 'conversation.view',
            id: 'token-trim',
            order: 50,
            label: function () { return t('label', 'Savings') },
            inject: function () { return { api: api, t: t } },
          }, Panel)
        })

        // 上下文窗口：Settings → 一个独立小节（context-kit 停用后仍可用）
        ctx.slots.inject('settings.section', function () {
          return ctx.slots.register({
            name: 'settings.section',
            id: 'token-trim-window',
            order: 46,
            label: function () { return t('winTitle', 'Context window') },
            inject: function () { return { api: api, t: t } },
          }, WindowPanel)
        })
      },
    }
  },
})

