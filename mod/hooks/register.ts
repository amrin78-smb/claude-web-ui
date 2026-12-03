// claude-web-ui bridge: tells the Web UI server that launched this session what
// the session is doing, so it doesn't have to guess from terminal output.
//
// The server starts every session with `--plugin-dir <app>/mod` and three env
// vars: where to post, which of its sessions this is, and a per-server-run
// token. Without them (any other `claude`), every hook is a pass-through.
//
// Every post is best-effort. A server that is restarting or gone must never
// slow or break the session, so failures are swallowed and nothing here
// changes what the engine does: every hook calls next(e) unchanged.
import type { EngineInterface, Register } from 'claude-code'

async function post($: EngineInterface, type: string, data: Record<string, unknown> = {}) {
  const url = await $.env.get('CLAUDE_WEB_UI_BRIDGE')
  if (!url) return
  const session = await $.env.get('CLAUDE_WEB_UI_SESSION')
  const token = (await $.env.get('CLAUDE_WEB_UI_TOKEN')) ?? ''
  try {
    await $.http.fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-claude-web-ui-token': token },
      body: JSON.stringify({ session, type, ...data }),
    })
  } catch {
    // Server restarting or gone: nothing to tell, nothing to break.
  }
}

// Fire-and-forget: for posts made while the model streams, where waiting on
// the server would hold up the stream itself.
function send($: EngineInterface, type: string, data: Record<string, unknown>) {
  post($, type, data).catch(() => {})
}

// One line saying what a permission dialog is about to allow.
function describe(input: unknown): string {
  if (!input || typeof input !== 'object') return ''
  const o = input as Record<string, unknown>
  for (const k of ['command', 'file_path', 'path', 'url', 'pattern', 'query', 'description']) {
    if (typeof o[k] === 'string' && o[k]) return String(o[k]).slice(0, 1200)
  }
  try {
    return JSON.stringify(o).slice(0, 1200)
  } catch {
    return ''
  }
}

type Found = { mediaType: string; data: string }

// Image blocks anywhere in a tool's result. Two shapes seen in practice: the
// built-in Read gives `{ type: 'image', file: { base64, type } }`, and MCP tools
// give content blocks `{ type: 'image', source: { media_type, data } }` (or the
// raw MCP `{ type: 'image', data, mimeType }`). Bounded walk: results can be big.
function findImages(value: unknown): Found[] {
  const out: Found[] = []
  const stack: Array<{ v: unknown; depth: number }> = [{ v: value, depth: 0 }]
  let visited = 0
  while (stack.length && visited < 500 && out.length < 8) {
    const { v, depth } = stack.pop()!
    visited++
    if (!v || typeof v !== 'object' || depth > 5) continue
    if (Array.isArray(v)) {
      for (let i = v.length - 1; i >= 0; i--) stack.push({ v: v[i], depth: depth + 1 })
      continue
    }
    const o = v as Record<string, any>
    if (o.type === 'image') {
      const src = o.source ?? o.file ?? o
      const data = src.data ?? src.base64
      const mediaType = [src.media_type, src.type, src.mimeType, o.mimeType]
        .find(t => typeof t === 'string' && t.startsWith('image/'))
      if (typeof data === 'string' && mediaType) {
        out.push({ mediaType, data })
        continue
      }
    }
    for (const k of Object.keys(o)) stack.push({ v: o[k], depth: depth + 1 })
  }
  return out
}

// The slash commands this session offers (built-ins, the user's commands and
// skills, plugins', MCP prompts), for the chat view's "/" list.
async function postCommands($: EngineInterface) {
  try {
    const list = await $.command.list()
    await post($, 'commands', {
      commands: list.map(c => ({ name: c.name, description: c.description, source: c.source })),
    })
  } catch {
    // An older engine without the list: the chat just offers none.
  }
}

// Last model/effort reported, so a step that changes neither posts nothing.
let lastModel = ''

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const r = await next(e)
    await post($, 'start')
    await postCommands($)
    return r
  })

  // Which transcript file this conversation is written to, so the Web UI's
  // chat view can read it. Fires again on /clear, resume and compaction.
  on('classic.SessionStart', async ($, e, next) => {
    if (e.agent_id === undefined && typeof e.transcript_path === 'string') {
      await post($, 'transcript', { path: e.transcript_path, source: e.source })
      if (typeof e.model === 'string' && e.model) await post($, 'model', { model: e.model })
    }
    return next(e)
  })

  // Claude's reply as it streams, for the chat view: the text so far, posted
  // at most every 200 ms and never awaited, so the stream never waits on us.
  // Main loop only; a subagent's text is not part of the conversation shown.
  on('turn.step', async function* ($, e, next) {
    const stream = next(e)
    if (e.agentId !== undefined) return yield* stream
    // Which model and effort this step runs at, for the chat's header.
    const key = `${e.model}|${e.effort ?? ''}`
    if (key !== lastModel) {
      lastModel = key
      send($, 'model', { model: e.model, effort: e.effort === undefined ? undefined : String(e.effort) })
    }
    let text = ''
    let last = 0
    let dirty = false
    for await (const chunk of stream) {
      if (chunk.kind === 'text') {
        text += chunk.text
        dirty = true
        const now = await $.clock.now()
        if (now - last > 200) {
          last = now
          dirty = false
          send($, 'partial', { text, seq: now })
        }
      }
      yield chunk
    }
    // seq orders posts that may land out of order: the server drops any
    // partial older than the "done" it already has.
    const end = await $.clock.now()
    if (dirty && text) send($, 'partial', { text, seq: end })
    send($, 'partial', { done: true, seq: end + 1 })
    return await stream.result
  })

  // A permission dialog is about to be shown. The answer arrives as the tool's
  // result (or refusal) in the transcript, which is what clears it.
  on('classic.PermissionRequest', async ($, e, next) => {
    // The question and plan dialogs come through here too; their own hooks
    // below report them, with the questions and the plan.
    if (e.agent_id === undefined && e.tool_name !== 'AskUserQuestion' && e.tool_name !== 'ExitPlanMode') {
      await post($, 'ask', { kind: 'permission', text: `Allow ${e.tool_name}?`, tool: e.tool_name, detail: describe(e.tool_input) })
    }
    return next(e)
  })

  // Main loop only: a subagent's turns run inside the main turn, and their
  // completion is not the session going idle.
  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) await post($, 'turn.start')
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if (e.agentId === undefined) {
      await post($, 'turn.complete', { reason: e.reason, answer: String(e.answer ?? '').slice(0, 400) })
    }
    return r
  })

  on('session.measure', async ($, e, next) => {
    await post($, 'measure', {
      context: { tokens: e.context.tokens, window: e.context.window, percent: e.context.percent },
      cost: e.cost?.usd,
      // The plan's 5-hour and weekly windows, from the API's own response
      // headers: the sidebar's usage bars, with no extra request.
      rateLimits: e.rateLimits,
    })
    return next(e)
  })

  // Claude is waiting on the person: a question, or a plan to approve. The
  // call resolves once they answer, so the pair brackets the wait exactly.
  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e, next) => {
    const first = Array.isArray(e.questions) ? e.questions[0] : undefined
    await post($, 'ask', { kind: 'question', text: String(first?.question ?? '').slice(0, 300), questions: e.questions })
    try {
      return await next(e)
    } finally {
      await post($, 'answered')
    }
  }).catch(($, e, next) => (next.called ? undefined : next(e)))

  on('tool.call', { tool: 'ExitPlanMode' }, async ($, e, next) => {
    const plan = (e as Record<string, unknown>).plan
    await post($, 'ask', { kind: 'plan', text: 'Plan ready for review', plan: typeof plan === 'string' ? plan : undefined })
    try {
      return await next(e)
    } finally {
      await post($, 'answered')
    }
  }).catch(($, e, next) => (next.called ? undefined : next(e)))

  // Pictures a tool handed Claude (a Playwright screenshot, a Read of a PNG):
  // the browser terminal can't draw them, so pass them to the Web UI to show.
  // Main loop and subagents alike: a subagent testing a game is still the
  // session's work. Posted after the tool answered, so nothing waits on it.
  on('tool.call', async ($, e, next) => {
    const r = await next(e)
    if ('result' in r && r.result !== undefined) {
      for (const img of findImages(r.result).slice(0, 4)) {
        await post($, 'image', { tool: e.tool, mediaType: img.mediaType, data: img.data })
      }
    }
    return r
  }).catch(($, e, next) => (next.called ? undefined : next(e)))

  on('session.end', async ($, e, next) => {
    await post($, 'end', { conversation: e.sessionId })
    return next(e)
  })
}
