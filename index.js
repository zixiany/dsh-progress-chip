/**
 * Host half of the progress-chip plugin.
 *
 * Three jobs:
 *
 * 1. Count steps. Every step whose tool results landed counts once; any
 *    assistant text meant for the user resets the count. When the count reaches
 *    the threshold the reminder is queued — never appended from inside a
 *    `session/event` callback, which would re-enter the append being published
 *    — and the next admitted step receives it as one extra user message, the
 *    same seam the built-in `skill` tool uses.
 * 2. Serve the read/unread marks. Marks live in a small sidecar file next to
 *    the Session's own persisted log, so they survive a reload and a restart,
 *    and a fork starts unread because it gets its own log file.
 * 3. Serve the tunables. The shipped row's config seeds the defaults and a
 *    settings page edits them at runtime.
 *
 * Root-only by construction: the skill, the tool and the step listener are
 * registered on each root agent's own scoped context, so a subagent never sees
 * any of them, and the counting path ignores Sessions that have a parent.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const inject = ['tools', 'skills', 'agents', 'sessions', 'sessionPersistence', 'connection']

/** Wire tool name; the Client half keys its tool view on this exact string. */
const TOOL_NAME = 'progress_report'

/** Skill catalog name the reminder points at. */
const SKILL_NAME = 'progress-report'

/** Message source kind recorded for the injected reminder. */
const NUDGE_KIND = 'progress-chip'

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))
const SETTINGS_PATH = join(PLUGIN_DIR, 'settings.json')
const FALLBACK_STATE_DIR = join(PLUGIN_DIR, 'state')

const READS_ROUTE = '/api/progress-chip/reads'
const SETTINGS_ROUTE = '/api/progress-chip/settings'

/** Largest accepted request body; both payloads are tiny. */
const MAX_BODY_BYTES = 64 * 1024

/** Cap on remembered marks per Session. */
const MAX_READ_IDS = 2000

const SESSION_ID_RE = /^[A-Za-z0-9._-]{1,200}$/
const CALL_ID_RE = /^[A-Za-z0-9._:-]{1,200}$/

const DEFAULTS = Object.freeze({
  enabled: true,
  firstAt: 16,
  gap: 16,
  capNudges: false,
  maxNudges: 2,
  rootOnly: true,
})

/** Skill body: the only place the "when" and "how" rules are spelled out. */
const SKILL_CONTENT = `# 进度报告（progress-report）

用途：连续做了很多步工具活、用户看不到进展时，用一次极短的汇报让用户知道你在哪。

## 什么时候用

- 系统提示「进度节拍」时；
- 或你自己判断已经很久没有对用户说话了。

没有实质新进展时不要用：宁可不报，也不要写一段空话。

## 怎么做

1. 写三句，每句不超过 40 字，只说结论，不贴日志、不写文件、不重复之前说过的内容：
   - done：已经完成、用户会有感知的结果
   - doing：现在正在做的事
   - next：接下来要做的事
2. 立刻调用 \`progress_report(done, doing, next)\`。
3. 调用后不要再用正文复述这三句——用户会看到那张卡片。

## 不要

- 不要为了凑数而报告；
- 不要报告「还在做同一件事」这类没有信息量的内容。
`

/** Clamp one numeric config value into an inclusive integer range. */
function clampInt(value, fallback, min, max) {
  const numeric = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(numeric)) return fallback
  return Math.min(max, Math.max(min, Math.round(numeric)))
}

/** Normalize one settings source over the current values. */
function applySettings(target, source) {
  const input = source !== null && typeof source === 'object' ? source : {}
  if (typeof input.enabled === 'boolean') target.enabled = input.enabled
  if (typeof input.capNudges === 'boolean') target.capNudges = input.capNudges
  target.firstAt = clampInt(input.firstAt, target.firstAt, 1, 100)
  target.gap = clampInt(input.gap, target.gap, 1, 100)
  target.maxNudges = clampInt(input.maxNudges, target.maxNudges, 0, 50)
  return target
}

/** A Session with no parent, no subagent origin and no delegation depth. */
function isRootSession(session) {
  const header = session !== null && typeof session === 'object' ? session.header : undefined
  if (header === null || typeof header !== 'object') return false
  if (header.parentSession !== undefined && header.parentSession !== null) return false
  if (header.origin === 'subagent') return false
  if (typeof header.delegationDepth === 'number' && header.delegationDepth > 0) return false
  return true
}

/** Whether one assistant message carries text the user actually reads. */
function hasBodyText(message) {
  const content = message !== null && typeof message === 'object' ? message.content : undefined
  if (!Array.isArray(content)) return false
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') return true
  }
  return false
}

/**
 * Identify the Session and the SessionEvent in whatever argument order the
 * dispatcher uses: a Session owns `header`, an event owns `type` and `seq`.
 */
function pickSessionEvent(args) {
  let session
  let event
  for (const arg of args) {
    if (arg === null || typeof arg !== 'object') continue
    if (event === undefined && typeof arg.type === 'string' && arg.seq !== undefined && arg.data !== undefined) {
      event = arg
      continue
    }
    if (session === undefined && arg.header !== undefined && typeof arg.id === 'string') session = arg
  }
  return { session, event }
}

/** Resolve one optional service through `get()` first, then the property. */
function resolveService(context, name) {
  try {
    const fetched = typeof context.get === 'function' ? context.get(name) : undefined
    if (fetched !== undefined && fetched !== null) return fetched
  } catch (error) {
    // Fall through to the property form.
  }
  try {
    const direct = context[name]
    if (direct !== undefined && direct !== null) return direct
  } catch (error) {
    return undefined
  }
  return undefined
}

/** One identified, deep-frozen user message, as the loop expects on a step. */
function makeUserMessage(text) {
  let id
  try {
    const crypto = globalThis.crypto
    id = crypto !== undefined && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : undefined
  } catch (error) {
    id = undefined
  }
  if (typeof id !== 'string' || id === '') {
    id = `progress-chip-${String(Date.now())}-${String(Math.random()).slice(2)}`
  }
  const content = [Object.freeze({ type: 'text', text })]
  return Object.freeze({
    id,
    role: 'user',
    content: Object.freeze(content),
    source: Object.freeze({ kind: NUDGE_KIND }),
  })
}

/** The reminder text for one threshold. */
function nudgeText(threshold) {
  return `[进度节拍] 你已经连续 ${String(threshold)} 步没有向用户说明进展。`
    + '若这段工作里有用户还不知道的实质进展，按 progress-report 技能发一张进度卡；'
    + '若没有实质新进展，忽略本条继续工作，不必回复这条提醒。'
}

/** One JSON response. */
function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

export function apply(ctx, config) {
  const settings = applySettings({ ...DEFAULTS }, config)

  /** sessionId -> disposers owned by that agent's scoped context. */
  const installed = new Map()
  /** sessionId -> { count, nudges, threshold, stepKey }. */
  const trials = new Map()
  /** sessionId -> { threshold } waiting for the next admitted step. */
  const pending = new Map()
  /** sessionId -> Set of read call ids. */
  const reads = new Map()
  /** sessionIds whose marks were already read from disk. */
  const readLoaded = new Set()
  /** sessionId -> tail of that Session's mark writes. */
  const writeQueues = new Map()

  /** The live Session behind one agent id, if the store has it. */
  function sessionOf(id) {
    try {
      const sessions = resolveService(ctx, 'sessions')
      return sessions !== undefined && typeof sessions.get === 'function' ? sessions.get(id) : undefined
    } catch (error) {
      return undefined
    }
  }

  /**
   * Where this Session's marks live: beside its own log when the backend
   * reports a location, otherwise in this package's own state directory.
   */
  async function sidecarOf(sessionId) {
    try {
      const persistence = resolveService(ctx, 'sessionPersistence')
      if (persistence !== undefined && typeof persistence.stat === 'function') {
        const snapshot = await persistence.stat(sessionId)
        const location = snapshot !== null && snapshot !== undefined ? snapshot.location : undefined
        const raw = location !== null && location !== undefined && typeof location.path === 'string' ? location.path : ''
        if (raw !== '') {
          return /\.(jsonl|ndjson|json|log)$/i.test(raw) ? `${raw}.progress-chip.json` : join(raw, 'progress-chip.reads.json')
        }
      }
    } catch (error) {
      // Fall through to the package-owned state directory.
    }
    return join(FALLBACK_STATE_DIR, `${sessionId.replace(/[^A-Za-z0-9._-]/g, '-')}.json`)
  }

  /** Load one Session's marks once. */
  async function ensureReads(sessionId) {
    const cached = reads.get(sessionId)
    if (cached !== undefined && readLoaded.has(sessionId)) return cached
    const set = cached ?? new Set()
    if (!readLoaded.has(sessionId)) {
      readLoaded.add(sessionId)
      try {
        const text = await readFile(await sidecarOf(sessionId), 'utf8')
        const parsed = JSON.parse(text)
        if (parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.read)) {
          for (const id of parsed.read) {
            if (typeof id === 'string' && id !== '') set.add(id)
          }
        }
      } catch (error) {
        // No marks yet.
      }
    }
    reads.set(sessionId, set)
    return set
  }

  /** Add one mark and rewrite that Session's file, in order. */
  async function markRead(sessionId, callId) {
    const set = await ensureReads(sessionId)
    set.add(callId)
    const file = await sidecarOf(sessionId)
    const list = [...set].slice(-MAX_READ_IDS)
    const previous = writeQueues.get(sessionId) ?? Promise.resolve()
    const next = previous
      .then(async () => {
        await mkdir(dirname(file), { recursive: true })
        await writeFile(file, `${JSON.stringify({ version: 1, read: list }, null, 2)}\n`, 'utf8')
      })
      .catch(() => {})
    writeQueues.set(sessionId, next)
    await next
    return set
  }

  // Load the editable settings once; the patch row stays the fallback.
  void (async () => {
    try {
      const text = await readFile(SETTINGS_PATH, 'utf8')
      applySettings(settings, JSON.parse(text))
    } catch (error) {
      // Missing or corrupt: the row's config stays in effect.
    }
  })()

  function skillDefinition() {
    return {
      name: SKILL_NAME,
      description: '把三句进度报告变成对话里可点开的小卡片，用于连续工作很久时向用户汇报进展。',
      whenToUse: '连续多步使用工具、用户很久没看到你的进展时；或收到「进度节拍」提醒时。',
      source: 'custom',
      invocation: { modelInvocable: true, userInvocable: true },
      content: SKILL_CONTENT,
    }
  }

  function toolDefinition() {
    return {
      name: TOOL_NAME,
      description: '把一段三句进度报告变成对话里一个可点开的小卡片，用户点开即可看到内容。',
      parameters: {
        type: 'object',
        properties: {
          done: { type: 'string', description: '已经完成、用户会有感知的结果，一句话，40 字以内。' },
          doing: { type: 'string', description: '现在正在做什么，一句话，40 字以内。' },
          next: { type: 'string', description: '接下来要做什么，一句话，40 字以内。' },
        },
        required: ['done', 'doing', 'next'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: { shown: { type: 'boolean' } },
          required: ['shown'],
          additionalProperties: false,
        },
        render: () => [{ type: 'text', text: '进度卡已显示给用户。' }],
      },
      async execute() {
        return { shown: true }
      },
    }
  }

  /** Register the skill, the tool and the step reminder on one root agent. */
  function ensureAgent(agent) {
    if (agent === null || typeof agent !== 'object' || typeof agent.id !== 'string') return
    if (installed.has(agent.id)) return
    if (settings.rootOnly && !isRootSession(sessionOf(agent.id))) return
    const scoped = agent.ctx
    if (scoped === null || typeof scoped !== 'object') return
    const disposers = []

    const skillsService = resolveService(scoped, 'skills')
    if (skillsService !== undefined && typeof skillsService.register === 'function') {
      try {
        disposers.push(skillsService.register(skillDefinition()))
      } catch (error) {
        // A duplicate name in this layer must not cost the rest.
      }
    }

    const toolsService = resolveService(scoped, 'tools')
    if (toolsService !== undefined && typeof toolsService.register === 'function') {
      try {
        disposers.push(toolsService.register(toolDefinition()))
      } catch (error) {
        // Leave the skill available even when the tool name is taken.
      }
    }

    // The reminder joins the next admitted step, exactly where the built-in
    // `skill` tool injects loaded skill bodies.
    try {
      const off = scoped.on('agent/pre-step', async (payload, next) => {
        const decision = await next()
        if (decision === null || typeof decision !== 'object' || decision.kind !== 'enter') return decision
        const queued = pending.get(agent.id)
        if (queued === undefined) return decision
        pending.delete(agent.id)
        const messages = Array.isArray(decision.messages) ? decision.messages : []
        return { ...decision, messages: [...messages, makeUserMessage(nudgeText(queued.threshold))] }
      })
      if (typeof off === 'function') disposers.push(off)
    } catch (error) {
      // Without this listener the chip still works; only the reminder is lost.
    }

    if (disposers.length > 0) installed.set(agent.id, disposers)
  }

  function trialOf(id) {
    let trial = trials.get(id)
    if (trial === undefined) {
      trial = { count: 0, nudges: 0, threshold: settings.firstAt, stepKey: null }
      trials.set(id, trial)
    }
    return trial
  }

  // Routes: marks for the Client half, and the settings page.
  ctx.effect(() => ctx.connection.fetch.register({
    path: READS_ROUTE,
    methods: ['GET', 'HEAD', 'POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      if (request.method === 'GET' || request.method === 'HEAD') {
        let sessionId = ''
        try {
          sessionId = new URL(request.url).searchParams.get('session') ?? ''
        } catch (error) {
          sessionId = ''
        }
        if (!SESSION_ID_RE.test(sessionId)) {
          return json(400, { ok: false, error: { code: 'progress-chip/session', message: 'session must be a Session id' } })
        }
        const set = await ensureReads(sessionId)
        return json(200, { ok: true, read: [...set] })
      }
      if (request.method !== 'POST') {
        return json(405, { ok: false, error: { code: 'progress-chip/method', message: 'reads accept GET and POST' } })
      }
      const declared = Number(request.headers.get('content-length') ?? '0')
      if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
        return json(413, { ok: false, error: { code: 'progress-chip/too-large', message: 'body exceeds the size limit' } })
      }
      let body
      try {
        body = await request.json()
      } catch (error) {
        return json(400, { ok: false, error: { code: 'progress-chip/invalid-json', message: 'the body is not JSON' } })
      }
      const sessionId = body !== null && typeof body === 'object' && typeof body.session === 'string' ? body.session : ''
      const callId = body !== null && typeof body === 'object' && typeof body.call === 'string' ? body.call : ''
      if (!SESSION_ID_RE.test(sessionId) || !CALL_ID_RE.test(callId)) {
        return json(400, { ok: false, error: { code: 'progress-chip/invalid', message: 'session and call are required' } })
      }
      const set = await markRead(sessionId, callId)
      return json(200, { ok: true, read: [...set] })
    },
  }), 'progress-chip: reads route')

  ctx.effect(() => ctx.connection.fetch.register({
    path: SETTINGS_ROUTE,
    methods: ['GET', 'HEAD', 'POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      if (request.method === 'GET' || request.method === 'HEAD') {
        return json(200, { ok: true, value: { ...settings } })
      }
      if (request.method !== 'POST') {
        return json(405, { ok: false, error: { code: 'progress-chip/method', message: 'settings accept GET and POST' } })
      }
      let body
      try {
        body = await request.json()
      } catch (error) {
        return json(400, { ok: false, error: { code: 'progress-chip/invalid-json', message: 'the body is not JSON' } })
      }
      applySettings(settings, body)
      try {
        await mkdir(dirname(SETTINGS_PATH), { recursive: true })
        await writeFile(SETTINGS_PATH, `${JSON.stringify({ ...settings }, null, 2)}\n`, 'utf8')
      } catch (error) {
        return json(500, {
          ok: false,
          error: { code: 'progress-chip/unwritable', message: String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error) },
        })
      }
      return json(200, { ok: true, value: { ...settings } })
    },
  }), 'progress-chip: settings route')

  // Live agents that already exist: an install in the middle of a Session must
  // reach that Session too, otherwise the feature would need a new conversation.
  try {
    for (const agent of ctx.agents.list()) ensureAgent(agent)
  } catch (error) {
    // The registry may refuse a read while it is still settling; creation
    // events below cover every agent that appears afterwards.
  }

  ctx.on('agent/created', (payload) => {
    if (payload !== null && typeof payload === 'object') ensureAgent(payload.agent)
  })

  ctx.on('agent/disposed', (payload) => {
    const id = payload !== null && typeof payload === 'object' && payload.agent !== null && payload.agent !== undefined
      ? payload.agent.id
      : undefined
    if (typeof id !== 'string') return
    installed.delete(id)
    trials.delete(id)
    pending.delete(id)
  })

  ctx.on('session/event', (...args) => {
    const picked = pickSessionEvent(args)
    const session = picked.session
    const event = picked.event
    if (session === undefined || event === undefined) return
    if (settings.rootOnly && !isRootSession(session)) return
    const data = event.data !== null && typeof event.data === 'object' ? event.data : {}
    if (event.type === 'turn/start') {
      const trial = trialOf(session.id)
      trial.count = 0
      trial.nudges = 0
      trial.threshold = settings.firstAt
      trial.stepKey = null
      return
    }
    if (event.type === 'turn/end') {
      trials.delete(session.id)
      pending.delete(session.id)
      return
    }
    if (event.type === 'assistant/message') {
      if (hasBodyText(data.message)) {
        const trial = trialOf(session.id)
        trial.count = 0
        trial.stepKey = null
      }
      return
    }
    if (event.type !== 'tool/result') return
    // A batch of parallel calls reports several results for one step; only the
    // first of them advances the counter.
    const stepKey = `${String(data.turn)}:${String(data.step)}`
    const trial = trialOf(session.id)
    if (trial.stepKey === stepKey) return
    trial.stepKey = stepKey
    trial.count += 1
    if (trial.count < trial.threshold) return
    if (settings.capNudges && trial.nudges >= settings.maxNudges) return
    // Queue only: the append itself belongs to the next step's preparation.
    pending.set(session.id, { threshold: trial.threshold })
    trial.nudges += 1
    trial.count = 0
    trial.threshold = settings.gap
  })

  // Plugin unload removes what was registered on agent scopes; the agents'
  // own disposal does the same when the plugin stays mounted.
  ctx.effect(() => () => {
    for (const disposers of installed.values()) {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch (error) {
          // Already disposed with its agent.
        }
      }
    }
    installed.clear()
    trials.clear()
    pending.clear()
    reads.clear()
    readLoaded.clear()
    writeQueues.clear()
  }, 'progress-chip: scoped registrations')
}