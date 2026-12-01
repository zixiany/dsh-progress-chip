/**
 * Client half of the progress-chip plugin.
 *
 * Two surfaces:
 *
 * 1. The tool view for `progress_report`: one full-width card with a brand rail
 *    (deliberately larger than a tool row), the current line readable while
 *    collapsed, the three sections inside the card once opened, and one small
 *    red dot while nobody has opened that particular report yet.
 * 2. The settings page: the step thresholds, edited here and served by this
 *    package's own Host half.
 *
 * Read marks come from the Host, which keeps them beside the Session's own
 * persisted log, so a reload does not resurrect the dots and a fork starts
 * unread. The report body is read from the dispatched call, so a reload, a fork
 * or a replay renders the same card from the recorded log.
 */

window.__ModuleLoader__.load({
  id: 'dsh-progress-chip',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'progressChip'
    const TOOL_NAME = 'progress_report'
    const READS_ROUTE = 'api/progress-chip/reads'
    const SETTINGS_ROUTE = 'api/progress-chip/settings'

    const DICT_ZH = {
      'chip.label': '进度',
      'chip.pending': '进度…',
      'chip.expand': '展开进度报告',
      'chip.collapse': '收起进度报告',
      'chip.unread': '未读过',
      'row.done': '已经完成',
      'row.doing': '正在做',
      'row.next': '接下来',
      'panel.missing': '报告内容暂时读不到，可能来自更早版本的记录。',
      'section.label': '进度卡',
      'page.title': '进度卡',
      'page.desc': '长时间连续用工具、用户看不到进展时，插件会提醒模型汇报一次，并把三句话变成对话里的一张卡片。这里改提醒的频率和上限。',
      'field.firstAt': '第一次提醒',
      'field.gap': '之后每次间隔',
      'field.maxNudges': '每轮最多',
      'field.cap': '限制每轮次数',
      'unit.steps': '步',
      'unit.times': '次',
      'field.enabled': '启用',
      'status.loading': '读取中…',
      'status.saved': '已生效',
      'status.saving': '保存中…',
      'status.error': '保存失败',
      'hint.count': '「一步」指一批工具调用完成；模型只要在正文里说了话，计数就清零。纯思考不会触发。',
      'hint.cap': '关掉「限制每轮次数」就不设上限：数到步数就提醒一次，多长的任务都照此循环。',
      'hint.scope': '只对前台对话生效；子智能体既看不到这个技能，也调不到这张卡片。',
      'hint.read': '小红点表示你还没点开过那张卡；点开即算已读，状态跟着对话记录存放。',
    }

    const DICT_EN = {
      'chip.label': 'Progress',
      'chip.pending': 'Progress…',
      'chip.expand': 'Open the progress report',
      'chip.collapse': 'Close the progress report',
      'chip.unread': 'Not read yet',
      'row.done': 'Done',
      'row.doing': 'Doing',
      'row.next': 'Next',
      'panel.missing': 'The report could not be read from this record.',
      'section.label': 'Progress chip',
      'page.title': 'Progress chip',
      'page.desc': 'When a conversation works several tool steps without telling the user anything, the plugin reminds the model to report once and turns its three sentences into a card in Chat. Tune how often that happens here.',
      'field.firstAt': 'First reminder',
      'field.gap': 'Then every',
      'field.maxNudges': 'Per turn, at most',
      'field.cap': 'Cap reminders per turn',
      'unit.steps': 'steps',
      'unit.times': 'times',
      'field.enabled': 'Enabled',
      'status.loading': 'Reading…',
      'status.saved': 'Applied',
      'status.saving': 'Saving…',
      'status.error': 'Save failed',
      'hint.count': 'A step is one finished tool batch. Any assistant text resets the count; thinking alone never triggers a reminder.',
      'hint.cap': 'With the cap off there is no limit: every time the count is reached, one reminder is sent, however long the task runs.',
      'hint.scope': 'Root conversations only: a subagent cannot see the skill or this card.',
      'hint.read': 'The red dot means you have not opened that card yet. Opening it marks it read, and the mark lives beside the conversation log.',
    }

    /** Resolve one key through a translator, then the built-in copy. */
    function makeTranslator(bound) {
      return function translate(key) {
        if (typeof bound === 'function') {
          try {
            const value = bound(key)
            if (typeof value === 'string' && value !== '' && value !== key) return value
          } catch (_translatorFailed) {
            // Fall through to the built-in copy.
          }
        }
        const fallback = DICT_ZH[key]
        return fallback === undefined ? key : fallback
      }
    }

    // ---------------------------------------------------------------------
    // Transport: one JSON round trip through the authenticated channel.
    // ---------------------------------------------------------------------
    async function requestJson(route, init) {
      const url = new URL(route, document.baseURI)
      const options = Object.assign({ headers: {}, cache: 'no-store' }, init)
      if (typeof options.body === 'string') {
        options.headers = Object.assign({}, options.headers, { 'content-type': 'application/json' })
      }
      const carrier = globalThis.__DSH_TRANSPORT__ !== undefined && globalThis.__DSH_TRANSPORT__ !== null
        ? globalThis.__DSH_TRANSPORT__.fetch
        : undefined
      const response = typeof carrier === 'function' ? await carrier(url.href, options) : await fetch(url.href, options)
      if (!response.ok) return { ok: false, error: { code: `http/${String(response.status)}` } }
      return response.json()
    }

    // ---------------------------------------------------------------------
    // Read marks: one store per Session, shared by every card in it.
    // ---------------------------------------------------------------------
    const readStores = new Map()

    function storeFor(sessionId) {
      let store = readStores.get(sessionId)
      if (store === undefined) {
        store = { loaded: false, loading: false, read: new Set(), listeners: new Set(), snapshot: { loaded: false, read: new Set() } }
        readStores.set(sessionId, store)
      }
      return store
    }

    function publish(store) {
      store.snapshot = { loaded: store.loaded, read: store.read }
      for (const listener of Array.from(store.listeners)) listener()
    }

    function ensureReads(sessionId) {
      const store = storeFor(sessionId)
      if (store.loaded || store.loading) return
      store.loading = true
      void (async () => {
        try {
          const response = await requestJson(`${READS_ROUTE}?session=${encodeURIComponent(sessionId)}`, { method: 'GET' })
          if (response !== null && response.ok === true && Array.isArray(response.read)) {
            store.read = new Set(response.read.filter(id => typeof id === 'string' && id !== ''))
          }
        } catch (_unreachable) {
          // Keep an empty set: the dots stay, nothing breaks.
        }
        store.loaded = true
        store.loading = false
        publish(store)
      })()
    }

    function subscribeReads(sessionId, listener) {
      const store = storeFor(sessionId)
      store.listeners.add(listener)
      ensureReads(sessionId)
      return () => { store.listeners.delete(listener) }
    }

    function snapshotOf(sessionId) {
      return storeFor(sessionId).snapshot
    }

    function markRead(sessionId, callId) {
      const store = storeFor(sessionId)
      if (store.snapshot.read.has(callId)) return
      store.read = new Set(store.read)
      store.read.add(callId)
      publish(store)
      void (async () => {
        try {
          await requestJson(READS_ROUTE, {
            method: 'POST',
            body: JSON.stringify({ session: sessionId, call: callId }),
          })
        } catch (_unreachable) {
          // The optimistic mark stays for this page; the next load retries.
        }
      })()
    }

    // ---------------------------------------------------------------------
    // Report body
    // ---------------------------------------------------------------------
    function normalizeReport(value) {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
      const done = value.done
      const doing = value.doing
      const next = value.next
      if (typeof done !== 'string' || typeof doing !== 'string' || typeof next !== 'string') return null
      const report = { done: done.trim(), doing: doing.trim(), next: next.trim() }
      if (report.done === '' && report.doing === '' && report.next === '') return null
      return report
    }

    function tryParseObject(text) {
      const raw = typeof text === 'string' ? text.trim() : ''
      if (raw.length < 8 || raw.charCodeAt(0) !== 0x7b) return null
      try {
        return JSON.parse(raw)
      } catch (_notJson) {
        return null
      }
    }

    /**
     * Find the report inside the tool call node. The node shape has changed
     * between Harness versions, so this walks the dispatched material (bounded
     * depth, cycle-safe) instead of hard-coding one path.
     */
    function extractReport(block) {
      if (block === null || typeof block !== 'object') return null
      const seen = new Set()
      const queue = [{ value: block, depth: 0 }]
      while (queue.length > 0) {
        const item = queue.shift()
        const value = item.value
        if (value === null || typeof value !== 'object' || seen.has(value)) continue
        seen.add(value)
        const direct = normalizeReport(value)
        if (direct !== null) return direct
        if (item.depth >= 6) continue
        let keys
        try {
          keys = Object.keys(value)
        } catch (_unreadable) {
          continue
        }
        for (const key of keys) {
          let child
          try {
            child = value[key]
          } catch (_unreadable) {
            continue
          }
          if (typeof child === 'string') {
            const parsed = tryParseObject(child)
            if (parsed !== null) {
              const nested = normalizeReport(parsed)
              if (nested !== null) return nested
            }
            continue
          }
          if (child !== null && typeof child === 'object') {
            queue.push({ value: child, depth: item.depth + 1 })
          }
        }
      }
      return null
    }

    const CHIP_CSS = `
.dpc-card{display:flex;flex-direction:column;width:100%;max-width:640px;
  border:1px solid var(--dsw-alias-border-l2);border-left:3px solid var(--dsw-alias-brand-primary);
  border-radius:10px;background:var(--dsw-alias-bg-layer-1);overflow:hidden}
.dpc-head{display:flex;align-items:center;gap:9px;width:100%;min-height:38px;padding:7px 12px;
  border:0;background:transparent;font:inherit;text-align:left;cursor:pointer;transition:background .12s ease}
.dpc-head:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2)}
.dpc-head:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}
.dpc-head:disabled{cursor:default;opacity:.7}
.dpc-badge{display:inline-flex;align-items:center;gap:6px;flex:0 0 auto;
  font-size:12px;font-weight:600;color:var(--dsw-alias-brand-primary)}
.dpc-dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-brand-primary)}
.dpc-unread{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-error-primary);flex:0 0 auto}
.dpc-preview{flex:1 1 auto;min-width:0;font-size:12.5px;line-height:1.4;
  color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dpc-preview[data-empty="true"]{color:var(--dsw-alias-label-secondary)}
.dpc-caret{flex:0 0 auto;font-size:10px;line-height:1;opacity:.72;
  color:var(--dsw-alias-label-secondary);transition:transform .12s ease}
.dpc-caret[data-open="true"]{transform:rotate(180deg)}
.dpc-body{display:flex;flex-direction:column;gap:9px;padding:10px 12px 11px;
  border-top:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base)}
.dpc-row{display:flex;flex-direction:column;gap:2px}
.dpc-key{font-size:11px;letter-spacing:.03em;color:var(--dsw-alias-label-secondary)}
.dpc-val{font-size:12.5px;line-height:1.55;color:var(--dsw-alias-label-primary);
  white-space:pre-wrap;overflow-wrap:anywhere}
.dpc-note{font-size:11.5px;line-height:1.5;color:var(--dsw-alias-label-secondary)}
`

    const PAGE_CSS = `
.dpc-page{display:flex;flex-direction:column;gap:12px;padding:4px 2px 18px;color:var(--dsw-alias-label-primary)}
.dpc-page-head{display:flex;align-items:center;gap:10px}
.dpc-page-title{font-size:14px;font-weight:600}
.dpc-switch{margin-left:auto;display:inline-flex;align-items:center;gap:6px;height:26px;padding:0 10px;
  border-radius:999px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);
  color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;cursor:pointer}
.dpc-switch[aria-checked="true"]{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary)}
.dpc-page-desc{margin:0;max-width:62ch;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.65}
.dpc-fields{display:flex;flex-direction:column;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;overflow:hidden}
.dpc-fields[data-off="true"]{opacity:.5}
.dpc-field{display:grid;grid-template-columns:1fr 64px 40px;align-items:center;gap:10px;
  padding:8px 10px;background:var(--dsw-alias-bg-layer-1);border-top:1px solid var(--dsw-alias-border-l1)}
.dpc-field:first-child{border-top:0}
.dpc-field-name{font-size:12px;color:var(--dsw-alias-label-secondary)}
.dpc-field input{width:100%;height:26px;padding:0 7px;border-radius:7px;border:1px solid var(--dsw-alias-border-l1);
  background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);
  font:12px/1 var(--ds-font-family-code);outline:none;text-align:right}
.dpc-field input:focus{border-color:var(--dsw-alias-brand-primary)}
.dpc-field-unit{font-size:11px;color:var(--dsw-alias-label-secondary)}
.dpc-field-toggle{grid-template-columns:auto 1fr;gap:8px;cursor:pointer}
.dpc-field-toggle input{width:14px;height:14px;padding:0;accent-color:var(--dsw-alias-brand-primary)}
.dpc-page-foot{display:flex;align-items:center;gap:10px;color:var(--dsw-alias-label-secondary);font-size:11px}
.dpc-page-notes{display:flex;flex-direction:column;gap:4px;color:var(--dsw-alias-label-secondary);
  font-size:11px;line-height:1.6}
.dpc-page-error{color:var(--dsw-alias-state-error-primary)}
`

    /** Clamp an input value into the range the Host accepts. */
    function clampInt(value, fallback, min, max) {
      const numeric = typeof value === 'number' ? value : Number(value)
      if (!Number.isFinite(numeric)) return fallback
      return Math.min(max, Math.max(min, Math.round(numeric)))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        let locale
        try {
          locale = ctx.get('locale')
        } catch (_noLocaleService) {
          locale = undefined
        }
        if (locale !== undefined && locale !== null && typeof locale.register === 'function') {
          ctx.effect(() => locale.register(NS, 'zh', DICT_ZH), 'progress-chip: zh copy')
          ctx.effect(() => locale.register(NS, 'en', DICT_EN), 'progress-chip: en copy')
        }
        let bound
        try {
          if (locale !== undefined && locale !== null && typeof locale.bind === 'function') bound = locale.bind(NS)
        } catch (_noBind) {
          bound = undefined
        }
        const t = makeTranslator(bound)

        // -----------------------------------------------------------------
        // Chat surface
        // -----------------------------------------------------------------
        function ProgressChip(props) {
          const phase = props === null || props === undefined ? undefined : props.phase
          const block = props === null || props === undefined ? undefined : props.block
          const sessionId = props === null || props === undefined ? undefined : props.sessionId
          const callId = props === null || props === undefined ? undefined : props.callId
          const report = React.useMemo(() => extractReport(block), [block])
          const [open, setOpen] = React.useState(false)
          const ready = phase === 'result' || phase === 'start'

          const hasSession = typeof sessionId === 'string' && sessionId !== ''
          const subscribe = React.useCallback(
            (listener) => (hasSession ? subscribeReads(sessionId, listener) : () => {}),
            [hasSession, sessionId],
          )
          const getSnapshot = React.useCallback(
            () => (hasSession ? snapshotOf(sessionId) : { loaded: false, read: new Set() }),
            [hasSession, sessionId],
          )
          const marks = React.useSyncExternalStore(subscribe, getSnapshot)
          const unread = marks.loaded && typeof callId === 'string' && callId !== '' && !marks.read.has(callId)

          const label = ready ? t('chip.label') : t('chip.pending')
          const preview = report === null ? '' : report.doing !== '' ? report.doing : report.next

          const rows = []
          if (report === null) {
            rows.push(h('div', { key: 'missing', className: 'dpc-note' }, t('panel.missing')))
          } else {
            rows.push(h('div', { key: 'done', className: 'dpc-row' }, [
              h('span', { key: 'k', className: 'dpc-key' }, t('row.done')),
              h('span', { key: 'v', className: 'dpc-val' }, report.done === '' ? '—' : report.done),
            ]))
            rows.push(h('div', { key: 'doing', className: 'dpc-row' }, [
              h('span', { key: 'k', className: 'dpc-key' }, t('row.doing')),
              h('span', { key: 'v', className: 'dpc-val' }, report.doing === '' ? '—' : report.doing),
            ]))
            rows.push(h('div', { key: 'next', className: 'dpc-row' }, [
              h('span', { key: 'k', className: 'dpc-key' }, t('row.next')),
              h('span', { key: 'v', className: 'dpc-val' }, report.next === '' ? '—' : report.next),
            ]))
          }

          const activate = () => {
            setOpen(current => !current)
            if (unread) markRead(sessionId, callId)
          }

          return h('div', { className: 'dpc-card' }, [
            h('style', { key: 'css' }, CHIP_CSS),
            h('button', {
              key: 'head',
              type: 'button',
              className: 'dpc-head',
              'aria-expanded': open ? 'true' : 'false',
              'aria-label': `${label}${unread ? `（${t('chip.unread')}）` : ''}：${t(open ? 'chip.collapse' : 'chip.expand')}`,
              disabled: !ready,
              onClick: activate,
            }, [
              h('span', { key: 'badge', className: 'dpc-badge' }, [
                h('span', { key: 'dot', className: 'dpc-dot', 'aria-hidden': 'true' }),
                h('span', { key: 'label' }, label),
              ]),
              unread ? h('span', {
                key: 'unread',
                className: 'dpc-unread',
                'aria-label': t('chip.unread'),
                'data-unread': 'true',
              }) : null,
              h('span', {
                key: 'preview',
                className: 'dpc-preview',
                'data-empty': preview === '' ? 'true' : 'false',
              }, preview),
              h('span', {
                key: 'caret',
                className: 'dpc-caret',
                'data-open': open ? 'true' : 'false',
                'aria-hidden': 'true',
              }, '▾'),
            ]),
            open ? h('div', { key: 'body', className: 'dpc-body' }, rows) : null,
          ])
        }

        // -----------------------------------------------------------------
        // Settings surface
        // -----------------------------------------------------------------
        function NumberField(props) {
          const { label, unit, value, min, max, onCommit, disabled } = props
          const [draft, setDraft] = React.useState(String(value))
          React.useEffect(() => { setDraft(String(value)) }, [value])
          return h('label', { className: 'dpc-field' }, [
            h('span', { key: 'name', className: 'dpc-field-name' }, label),
            h('input', {
              key: 'input',
              type: 'number',
              min,
              max,
              step: 1,
              value: draft,
              disabled: disabled === true,
              'aria-label': label,
              onChange: (event) => {
                setDraft(event.target.value)
                const numeric = Number(event.target.value)
                if (Number.isFinite(numeric)) onCommit(clampInt(numeric, value, min, max))
              },
            }),
            h('span', { key: 'unit', className: 'dpc-field-unit' }, unit),
          ])
        }

        function SettingsPage(props) {
          const pageT = makeTranslator(props !== null && props !== undefined && typeof props.t === 'function' ? props.t : bound)
          const [value, setValue] = React.useState(null)
          const [status, setStatus] = React.useState('loading')
          const timer = React.useRef(null)

          React.useEffect(() => {
            let alive = true
            void (async () => {
              try {
                const response = await requestJson(SETTINGS_ROUTE, { method: 'GET' })
                if (!alive) return
                if (response !== null && response.ok === true && response.value !== null && typeof response.value === 'object') {
                  setValue(response.value)
                  setStatus('saved')
                } else {
                  setStatus('error')
                }
              } catch (_unreachable) {
                if (alive) setStatus('error')
              }
            })()
            return () => {
              alive = false
              if (timer.current !== null) window.clearTimeout(timer.current)
            }
          }, [])

          const save = (next) => {
            setValue(next)
            setStatus('saving')
            if (timer.current !== null) window.clearTimeout(timer.current)
            timer.current = window.setTimeout(() => {
              timer.current = null
              void (async () => {
                try {
                  const response = await requestJson(SETTINGS_ROUTE, {
                    method: 'POST',
                    body: JSON.stringify({
                      enabled: next.enabled,
                      firstAt: next.firstAt,
                      gap: next.gap,
                      capNudges: next.capNudges === true,
                      maxNudges: next.maxNudges,
                    }),
                  })
                  setStatus(response !== null && response.ok === true ? 'saved' : 'error')
                } catch (_unreachable) {
                  setStatus('error')
                }
              })()
            }, 250)
          }

          const current = value ?? { enabled: true, firstAt: 16, gap: 16, capNudges: false, maxNudges: 2 }
          const ready = value !== null
          const statusText = status === 'loading'
            ? pageT('status.loading')
            : status === 'saving'
              ? pageT('status.saving')
              : status === 'error'
                ? pageT('status.error')
                : pageT('status.saved')

          return h('div', { className: 'dpc-page' }, [
            h('style', { key: 'css' }, PAGE_CSS),
            h('div', { key: 'head', className: 'dpc-page-head' }, [
              h('div', { key: 'title', className: 'dpc-page-title' }, pageT('page.title')),
              h('button', {
                key: 'switch',
                type: 'button',
                className: 'dpc-switch',
                role: 'switch',
                'aria-checked': current.enabled === true,
                onClick: () => save(Object.assign({}, current, { enabled: current.enabled !== true })),
              }, [
                h('span', { key: 'dot', className: 'dpc-dot' }),
                h('span', { key: 'label' }, pageT('field.enabled')),
              ]),
            ]),
            h('p', { key: 'desc', className: 'dpc-page-desc' }, pageT('page.desc')),
            h('div', {
              key: 'fields',
              className: 'dpc-fields',
              'data-off': current.enabled === true ? 'false' : 'true',
            }, [
              h('label', { key: 'cap', className: 'dpc-field dpc-field-toggle' }, [
                h('input', {
                  key: 'box',
                  type: 'checkbox',
                  checked: current.capNudges === true,
                  'aria-label': pageT('field.cap'),
                  onChange: (event) => {
                    if (ready) save(Object.assign({}, current, { capNudges: event.target.checked === true }))
                  },
                }),
                h('span', { key: 'name', className: 'dpc-field-name' }, pageT('field.cap')),
              ]),
              h(NumberField, {
                key: 'firstAt',
                label: pageT('field.firstAt'),
                unit: pageT('unit.steps'),
                value: current.firstAt,
                min: 1,
                max: 100,
                onCommit: (next) => { if (ready) save(Object.assign({}, current, { firstAt: next })) },
              }),
              h(NumberField, {
                key: 'gap',
                label: pageT('field.gap'),
                unit: pageT('unit.steps'),
                value: current.gap,
                min: 1,
                max: 100,
                onCommit: (next) => { if (ready) save(Object.assign({}, current, { gap: next })) },
              }),
              h(NumberField, {
                key: 'maxNudges',
                label: pageT('field.maxNudges'),
                unit: pageT('unit.times'),
                value: current.maxNudges,
                min: 0,
                max: 50,
                disabled: current.capNudges !== true,
                onCommit: (next) => { if (ready) save(Object.assign({}, current, { maxNudges: next })) },
              }),
            ]),
            h('div', { key: 'foot', className: 'dpc-page-foot' }, [
              h('span', { key: 'status', className: status === 'error' ? 'dpc-page-error' : '' }, statusText),
            ]),
            h('div', { key: 'notes', className: 'dpc-page-notes' }, [
              h('span', { key: 'count' }, pageT('hint.count')),
              h('span', { key: 'cap' }, pageT('hint.cap')),
              h('span', { key: 'scope' }, pageT('hint.scope')),
              h('span', { key: 'read' }, pageT('hint.read')),
            ]),
          ])
        }

        ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
          name: 'tool.call.toolview',
          key: TOOL_NAME,
        }, ProgressChip))

        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'progress-chip',
          order: 64,
          label: () => t('section.label'),
          locale: NS,
        }, SettingsPage))
      },
    }
  },
})