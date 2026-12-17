import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  AI_META,
  AI_ORDER,
  buildDiscussInstruction,
  buildGroupPrompt,
  createRoom,
  formatTranscript,
  parseMentions
} from './extension/flow.mjs'
import { renderMarkdown } from './extension/markdown.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// --- Minimal DOM mock for testing markdown.mjs and automation.mjs interact() ---
class FakeNode {
  constructor(tag, doc) {
    this.tagName = tag.toUpperCase()
    this.doc = doc
    this.children = []
    this.parentNode = null
    this.attributes = new Map()
    this.className = ''
    this._text = ''
    this.disabled = false
    this.onclick = null
  }
  append(...nodes) {
    for (const n of nodes) {
      if (typeof n === 'string') {
        const tn = new FakeTextNode(n)
        tn.parentNode = this
        this.children.push(tn)
      } else if (n instanceof FakeFragment) {
        for (const c of n.children) {
          c.parentNode = this
          this.children.push(c)
        }
      } else {
        n.parentNode = this
        this.children.push(n)
      }
    }
  }
  get textContent() {
    if (this.children.length) return this.children.map(c => c.textContent).join('')
    return this._text
  }
  set textContent(v) {
    this.children = []
    this._text = String(v)
  }
  get innerText() {
    return this.textContent
  }
  set innerText(v) {
    this.textContent = v
  }
  setAttribute(k, v) {
    if (k === 'class') this.className = v
    this.attributes.set(k, String(v))
  }
  getAttribute(k) {
    if (k === 'id') return this.id ?? this.attributes.get('id') ?? null
    if (k === 'class') return this.className
    return this.attributes.get(k) ?? null
  }
  removeAttribute(k) {
    this.attributes.delete(k)
  }
  getClientRects() {
    return [{ width: 100, height: 20 }]
  }
  focus() {}
  dispatchEvent() {}
  click() {
    this.onclick?.()
  }
  contains(other) {
    let cur = other
    while (cur) {
      if (cur === this) return true
      cur = cur.parentNode
    }
    return false
  }
  matches(selector) {
    return selector.split(',').some(sel => matchSimpleChain(this, sel.trim()))
  }
  closest(selector) {
    let cur = this
    while (cur) {
      if (cur.matches && cur.matches(selector)) return cur
      cur = cur.parentNode
    }
    return null
  }
  querySelectorAll(selector) {
    const out = []
    const walk = node => {
      for (const child of node.children || []) {
        if (child instanceof FakeNode) {
          if (child.matches(selector)) out.push(child)
          walk(child)
        }
      }
    }
    walk(this)
    return out
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null
  }
}

class FakeTextNode {
  constructor(text) {
    this.textContent = String(text)
    this.parentNode = null
  }
}

class FakeFragment {
  constructor() {
    this.children = []
  }
  append(...nodes) {
    for (const n of nodes) {
      if (n instanceof FakeFragment) this.children.push(...n.children)
      else this.children.push(n)
    }
  }
}

function matchSingleSelector(el, token) {
  let rest = token
  // Tag name at start
  const tagMatch = rest.match(/^([a-zA-Z0-9-]+)/)
  if (tagMatch) {
    if (el.tagName !== tagMatch[1].toUpperCase()) return false
    rest = rest.slice(tagMatch[0].length)
  }
  // ID
  const idMatches = [...rest.matchAll(/#([a-zA-Z0-9_-]+)/g)]
  for (const m of idMatches) {
    if ((el.id || el.getAttribute('id')) !== m[1]) return false
  }
  // Classes
  const classMatches = [...rest.matchAll(/\.([a-zA-Z0-9_-]+)/g)]
  const elClasses = new Set((el.className || '').split(/\s+/).filter(Boolean))
  for (const m of classMatches) {
    if (!elClasses.has(m[1])) return false
  }
  // Attributes [attr], [attr="val"], [attr*="val"]
  const attrMatches = [...rest.matchAll(/\[([^\]=*]+)(?:(\*?)=["']([^"']*)["'])?\]/g)]
  for (const m of attrMatches) {
    const [, attr, op, val] = m
    const actual = el.getAttribute(attr)
    if (actual === null) return false
    if (op === '*' && !actual.includes(val)) return false
    if (op === '' && actual !== val) return false
  }
  return true
}

function matchSimpleChain(el, selector) {
  const parts = selector.match(/(?:[^\s[\]]+|\[[^\]]*\])+/g) || []
  if (!parts.length) return false
  if (!matchSingleSelector(el, parts[parts.length - 1])) return false
  let cur = el.parentNode
  for (let i = parts.length - 2; i >= 0; i--) {
    while (cur && (!cur.tagName || !matchSingleSelector(cur, parts[i]))) {
      cur = cur.parentNode
    }
    if (!cur) return false
    cur = cur.parentNode
  }
  return true
}

function createFakeDoc() {
  const doc = {
    body: null,
    createElement(tag) { return new FakeNode(tag, doc) },
    createTextNode(text) { return new FakeTextNode(text) },
    createDocumentFragment() { return new FakeFragment() },
    querySelectorAll(sel) { return doc.body.querySelectorAll(sel) },
    querySelector(sel) { return doc.body.querySelector(sel) }
  }
  doc.body = new FakeNode('body', doc)
  return doc
}

// =========================================================================
// 1. Manifest & syntax sanity checks
// =========================================================================
test('manifest.json has MV3 structure and 3 AI host permissions', () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'extension/manifest.json'), 'utf8')
  )
  assert.equal(manifest.manifest_version, 3)
  assert.equal(manifest.side_panel.default_path, 'panel.html')
  assert.ok(manifest.permissions.includes('tabs'))
  assert.ok(manifest.permissions.includes('scripting'))
  assert.ok(manifest.permissions.includes('storage'))
  assert.deepEqual(manifest.host_permissions, [
    'https://chatgpt.com/*',
    'https://claude.ai/*',
    'https://gemini.google.com/*'
  ])
})

// =========================================================================
// 2. Mention parsing tests
// =========================================================================
test('parseMentions handles English, Korean, @all, and default active set', () => {
  assert.deepEqual(parseMentions('안녕 다들', AI_ORDER).targets, ['Claude', 'Gemini', 'ChatGPT'])
  assert.deepEqual(parseMentions('@claude 이거 봐줘', AI_ORDER).targets, ['Claude'])
  assert.deepEqual(parseMentions('@클로드 @지피티 비교해줘', AI_ORDER).targets, ['Claude', 'ChatGPT'])
  assert.deepEqual(parseMentions('@gemini 확인', ['Claude']).targets, ['Gemini'])
  assert.deepEqual(parseMentions('@all 의견 줘', ['Claude', 'Gemini']).targets, ['Claude', 'Gemini'])
  assert.deepEqual(parseMentions('그냥 질문', ['Gemini', 'ChatGPT']).targets, ['Gemini', 'ChatGPT'])
})

// =========================================================================
// 3. Smart Delta Context Relay tests
// =========================================================================
test('buildGroupPrompt delivers exact unseen deltas across parallel and private turns', () => {
  const room = createRoom('테스트 방')

  // Turn 1: User asks all 3 in parallel
  const u1Idx = room.messages.length
  room.messages.push({ id: 'u1', role: 'user', sender: '나', text: '점심 메뉴 추천해 줘', status: 'done', timestamp: 1 })

  const p1Claude = buildGroupPrompt({ aiName: 'Claude', room, userMessage: '점심 메뉴 추천해 줘', userMessageIndex: u1Idx, shareContext: true })
  assert.match(p1Claude, /단체 채팅방 안내/)
  assert.match(p1Claude, /점심 메뉴 추천해 줘/)

  // All 3 reply to U1
  room.messages.push(
    { id: 'a1', role: 'assistant', sender: 'Claude', text: '김치찌개 추천합니다.', status: 'done', timestamp: 2 },
    { id: 'a2', role: 'assistant', sender: 'Gemini', text: '초밥 어떨까요?', status: 'done', timestamp: 3 },
    { id: 'a3', role: 'assistant', sender: 'ChatGPT', text: '쌀국수가 좋겠습니다.', status: 'done', timestamp: 4 }
  )
  // After parallel turn 1 finishes, each AI sets introduced=true and lastSynced = u1Idx + 1
  for (const ai of AI_ORDER) {
    room.introduced[ai] = true
    room.lastSynced[ai] = u1Idx + 1
  }

  // Turn 2: User asks everyone again
  const u2Idx = room.messages.length
  room.messages.push({ id: 'u2', role: 'user', sender: '나', text: '서로 추천한 메뉴 평가해 줘', status: 'done', timestamp: 5 })

  const p2Claude = buildGroupPrompt({ aiName: 'Claude', room, userMessage: '서로 추천한 메뉴 평가해 줘', userMessageIndex: u2Idx, shareContext: true })
  assert.doesNotMatch(p2Claude, /단체 채팅방 안내/, 'intro should not repeat')
  assert.doesNotMatch(p2Claude, /김치찌개/, 'Claude should not be fed its own previous reply')
  assert.match(p2Claude, /\[Gemini\]\n초밥 어떨까요\?/)
  assert.match(p2Claude, /\[ChatGPT\]\n쌀국수가 좋겠습니다\./)

  // Turn 2: Only Claude replies (private @claude exchange)
  room.messages.push({ id: 'a4', role: 'assistant', sender: 'Claude', text: '초밥과 쌀국수 모두 가볍고 좋네요.', status: 'done', timestamp: 6 })
  room.lastSynced.Claude = u2Idx + 1

  // Turn 3: User mentions @gemini — Gemini should see ChatGPT's Turn 1 + User's Turn 2 + Claude's Turn 2!
  const u3Idx = room.messages.length
  room.messages.push({ id: 'u3', role: 'user', sender: '나', text: '@gemini 너는 어떻게 생각해?', status: 'done', timestamp: 7 })

  const p3Gemini = buildGroupPrompt({
    aiName: 'Gemini',
    room,
    userMessage: '@gemini 너는 어떻게 생각해?',
    userMessageIndex: u3Idx,
    shareContext: true,
    replyToMessage: room.messages[5]
  })
  assert.match(p3Gemini, /김치찌개 추천합니다/)
  assert.match(p3Gemini, /쌀국수가 좋겠습니다/)
  assert.match(p3Gemini, /\[사용자\]\n서로 추천한 메뉴 평가해 줘/)
  assert.match(p3Gemini, /초밥과 쌀국수 모두 가볍고 좋네요/)
  assert.match(p3Gemini, /\[인용한 메시지 · Claude\]/)
  assert.doesNotMatch(p3Gemini, /\[Gemini\]\n초밥 어떨까요\?/)

  // Context sharing OFF sends raw message only
  const rawOnly = buildGroupPrompt({ aiName: 'ChatGPT', room, userMessage: '독립 질문', userMessageIndex: u3Idx, shareContext: false })
  assert.equal(rawOnly, '독립 질문')

  // Transcript export excludes system notices
  room.messages.push({ id: 'sys1', role: 'system', sender: 'System', text: '시스템 알림', timestamp: 8 })
  const transcript = formatTranscript(room)
  assert.match(transcript, /점심 메뉴 추천해 줘/)
  assert.doesNotMatch(transcript, /시스템 알림/)
  assert.match(buildDiscussInstruction('Claude', 'relay'), /Claude/)
})

// =========================================================================
// 4. Safe Markdown renderer tests (XSS prevention)
// =========================================================================
test('renderMarkdown safely renders blocks and neutralizes HTML/script injection', () => {
  const doc = createFakeDoc()
  const input = [
    '### 제목',
    '안녕 **굵게** *기울임* `inline` [링크](https://example.com) [악성](javascript:alert(1))',
    '<img src=x onerror=alert(1)><script>alert(2)</script>',
    '- 항목 1',
    '- 항목 2',
    '```js',
    'const x = 1 < 2',
    '```'
  ].join('\n')

  const frag = renderMarkdown(input, doc)
  const container = doc.createElement('div')
  container.append(frag)

  assert.equal(container.querySelectorAll('img').length, 0)
  assert.equal(container.querySelectorAll('script').length, 0)
  assert.equal(container.querySelectorAll('strong').length, 1)
  assert.equal(container.querySelectorAll('em').length, 1)
  assert.equal(container.querySelectorAll('a').length, 1, 'only https link should become anchor')
  assert.equal(container.querySelectorAll('li').length, 2)
  assert.equal(container.querySelectorAll('pre').length, 1)
  assert.match(container.textContent, /<img src=x onerror=alert\(1\)>/)
  assert.match(container.textContent, /const x = 1 < 2/)
})

// =========================================================================
// 5. Background tab pool + Multi-turn parallel streaming automation tests
// =========================================================================
test('background tab pool creates inactive non-discardable grouped tabs and streams multi-turn replies', async () => {
  const storage = {}
  const tabs = new Map()
  const tabDocs = new Map()
  const groupedCalls = []
  let nextTabId = 100

  function makeAiSiteDom(name) {
    const doc = createFakeDoc()
    let inputEl
    let sendBtn
    if (name === 'ChatGPT') {
      inputEl = doc.createElement('div')
      inputEl.id = 'prompt-textarea'
      inputEl.setAttribute('contenteditable', 'true')
      sendBtn = doc.createElement('button')
      sendBtn.setAttribute('data-testid', 'send-button')
    } else if (name === 'Claude') {
      inputEl = doc.createElement('div')
      inputEl.className = 'ProseMirror'
      inputEl.setAttribute('contenteditable', 'true')
      sendBtn = doc.createElement('button')
      sendBtn.setAttribute('aria-label', 'Send message')
    } else {
      const rich = doc.createElement('rich-textarea')
      inputEl = doc.createElement('div')
      inputEl.setAttribute('contenteditable', 'true')
      rich.append(inputEl)
      doc.body.append(rich)
      sendBtn = doc.createElement('button')
      sendBtn.className = 'send-button'
    }
    if (name !== 'Gemini') doc.body.append(inputEl)
    doc.body.append(sendBtn)

    let turn = 0
    sendBtn.onclick = () => {
      turn++
      const promptText = inputEl.textContent
      inputEl.textContent = ''
      let outEl
      if (name === 'ChatGPT') {
        outEl = doc.createElement('div')
        outEl.setAttribute('data-message-author-role', 'assistant')
        outEl.setAttribute('aria-busy', 'true')
        doc.body.append(outEl)
      } else if (name === 'Claude') {
        const wrap = doc.createElement('div')
        wrap.setAttribute('data-is-streaming', 'true')
        outEl = doc.createElement('div')
        outEl.className = 'font-claude-response'
        wrap.append(outEl)
        doc.body.append(wrap)
      } else {
        const mr = doc.createElement('model-response')
        outEl = doc.createElement('message-content')
        const md = doc.createElement('div')
        md.className = 'markdown'
        outEl.append(md)
        mr.append(outEl)
        mr.setAttribute('aria-busy', 'true')
        doc.body.append(mr)
        outEl = md
      }

      outEl.textContent = `${name} T${turn} 부분응답...`
      setTimeout(() => {
        outEl.textContent = `${name} T${turn} 완료: ${promptText.slice(0, 18)}`
        if (name === 'ChatGPT') outEl.removeAttribute('aria-busy')
        if (name === 'Claude') outEl.parentNode.setAttribute('data-is-streaming', 'false')
        if (name === 'Gemini') outEl.closest('model-response').removeAttribute('aria-busy')
      }, 60)
    }

    return { doc, origin: AI_META[name].origin }
  }

  // Mock chrome.* APIs globally before dynamically importing automation.mjs
  globalThis.chrome = {
    storage: {
      local: {
        async get(key) { return { [key]: storage[key] } },
        async set(obj) { Object.assign(storage, obj) }
      }
    },
    tabs: {
      async create({ url, active }) {
        const id = nextTabId++
        const tab = { id, url, active: !!active, status: 'complete', windowId: 1, autoDiscardable: true }
        tabs.set(id, tab)
        const matchedName = AI_ORDER.find(n => url.startsWith(AI_META[n].origin))
        if (matchedName) tabDocs.set(id, makeAiSiteDom(matchedName))
        return tab
      },
      async get(id) {
        if (!tabs.has(id)) throw new Error('No tab')
        return tabs.get(id)
      },
      async update(id, props) {
        const tab = tabs.get(id)
        if (!tab) throw new Error('No tab')
        Object.assign(tab, props)
        if (props.url) {
          const matchedName = AI_ORDER.find(n => props.url.startsWith(AI_META[n].origin))
          if (matchedName) tabDocs.set(id, makeAiSiteDom(matchedName))
        }
        return tab
      },
      async group({ tabIds }) {
        groupedCalls.push([...tabIds])
        return 77
      }
    },
    tabGroups: {
      async update(groupId, props) {
        groupedCalls.push({ groupId, ...props })
      }
    },
    windows: {
      async update() {}
    },
    scripting: {
      async executeScript({ target, func, args }) {
        const env = tabDocs.get(target.tabId)
        const prevDoc = globalThis.document
        const prevLoc = globalThis.location
        const prevWin = globalThis.window
        const prevTA = globalThis.HTMLTextAreaElement
        const prevRun = globalThis.__moaRun
        globalThis.document = env.doc
        globalThis.location = { origin: env.origin, pathname: '/chat' }
        globalThis.window = {}
        globalThis.HTMLTextAreaElement = class {}
        globalThis.__moaRun = env.moaRun
        try {
          const result = func(...args)
          env.moaRun = globalThis.__moaRun
          return [{ result }]
        } finally {
          globalThis.document = prevDoc
          globalThis.location = prevLoc
          globalThis.window = prevWin
          globalThis.HTMLTextAreaElement = prevTA
          globalThis.__moaRun = prevRun
        }
      }
    }
  }

  const { ensureAllTabs, focusTab, probeAllTabs, sendToAI } = await import('./extension/automation.mjs')

  // 1. Connect all 3 background tabs
  const created = await ensureAllTabs()
  assert.equal(Object.keys(created).length, 3)
  for (const name of AI_ORDER) {
    assert.equal(created[name].active, false, `${name} tab must open in background`)
    assert.equal(created[name].autoDiscardable, false, `${name} tab must disable autoDiscardable`)
  }
  assert.ok(groupedCalls.some(c => c.title === '모아 AI' && c.collapsed === true))

  // 2. Probe all tabs -> ready
  const statuses = await probeAllTabs()
  for (const name of AI_ORDER) {
    assert.equal(statuses[name].state, 'ready')
  }

  // 3. Turn 1: Parallel send to all 3 AIs with live streaming callbacks
  const streamed = { Claude: [], Gemini: [], ChatGPT: [] }
  const turn1 = await Promise.all(
    AI_ORDER.map(name => sendToAI(name, '첫 번째 단체 질문입니다', {
      pollMs: 25,
      stableDoneMs: 80,
      stableFallbackMs: 120,
      onStream: txt => streamed[name].push(txt)
    }))
  )
  assert.match(turn1[0], /^Claude T1 완료: 첫 번째 단체 질문/)
  assert.match(turn1[1], /^Gemini T1 완료: 첫 번째 단체 질문/)
  assert.match(turn1[2], /^ChatGPT T1 완료: 첫 번째 단체 질문/)
  assert.ok(streamed.Claude.length >= 1)

  // 4. Turn 2 on SAME persistent background tabs (no new tabs created!)
  const tabCountBefore = tabs.size
  const turn2 = await Promise.all(
    AI_ORDER.map(name => sendToAI(name, '두 번째 후속 질문입니다', {
      pollMs: 25,
      stableDoneMs: 80,
      stableFallbackMs: 120
    }))
  )
  assert.equal(tabs.size, tabCountBefore, 'must reuse existing background tabs without opening new ones')
  assert.match(turn2[0], /^Claude T2 완료: 두 번째 후속 질문/)
  assert.match(turn2[1], /^Gemini T2 완료: 두 번째 후속 질문/)
  assert.match(turn2[2], /^ChatGPT T2 완료: 두 번째 후속 질문/)

  // 5. focusTab activates the chosen tab
  const focused = await focusTab('Claude')
  assert.equal(focused.active, true)

  // 6. AbortController cancels immediately during wait
  const ctrl = new AbortController()
  const blockedTab = created.ChatGPT
  tabDocs.set(blockedTab.id, { doc: createFakeDoc(), origin: AI_META.ChatGPT.origin })
  const probeBlocked = await probeAllTabs()
  assert.equal(probeBlocked.ChatGPT.state, 'login_required')

  setTimeout(() => ctrl.abort(), 40)
  await assert.rejects(
    sendToAI('ChatGPT', '중지될 질문', { signal: ctrl.signal, pollMs: 30 }),
    /Abort/i
  )
})
