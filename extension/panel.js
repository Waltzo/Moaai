import {
  AI_META,
  AI_ORDER,
  buildDiscussInstruction,
  buildGroupPrompt,
  buildSummaryInstruction,
  createRoom,
  formatTranscript,
  parseMentions
} from './flow.mjs'
import {
  ensureAllTabs,
  focusTab,
  probeAllTabs,
  sendToAI
} from './automation.mjs'
import { renderMarkdown } from './markdown.mjs'

const $ = id => document.getElementById(id)

const STATE_KEY = 'moaChatState'

const STATUS_LABELS = {
  disconnected: '미연결',
  loading: '로딩',
  login_required: '로그인 필요',
  ready: '준비됨',
  connecting: '연결 중',
  sending: '전송 중',
  streaming: '답변 중',
  busy: '응답 중',
  error: '오류'
}

const MENTION_OPTIONS = [
  { handle: '@all', label: '전원 호출', desc: '활성화된 모든 AI에게 전송' },
  { handle: '@claude', label: 'Claude', desc: 'Claude만 호출' },
  { handle: '@gemini', label: 'Gemini', desc: 'Gemini만 호출' },
  { handle: '@gpt', label: 'ChatGPT', desc: 'ChatGPT만 호출' }
]

let state = {
  rooms: [createRoom('AI 단톡방 #1')],
  currentRoomId: null,
  activeAIs: { Claude: true, Gemini: true, ChatGPT: true },
  shareContext: true
}

let tabStatuses = {
  Claude: { state: 'disconnected' },
  Gemini: { state: 'disconnected' },
  ChatGPT: { state: 'disconnected' }
}

let replyToId = null
let activeController = null
let mentionIndex = 0
let filteredMentions = []
let autoStickBottom = true
let toastTimer = null

function currentRoom() {
  let room = state.rooms.find(r => r.id === state.currentRoomId)
  if (!room) {
    room = state.rooms[0] || createRoom('AI 단톡방 #1')
    if (!state.rooms.length) state.rooms.push(room)
    state.currentRoomId = room.id
  }
  return room
}

function getEnabledAIs() {
  return AI_ORDER.filter(name => state.activeAIs[name])
}

async function loadState() {
  const stored = await chrome.storage.local.get(STATE_KEY)
  if (stored[STATE_KEY]?.rooms?.length) {
    state = {
      ...state,
      ...stored[STATE_KEY],
      activeAIs: { Claude: true, Gemini: true, ChatGPT: true, ...(stored[STATE_KEY].activeAIs || {}) }
    }
  } else {
    state.currentRoomId = state.rooms[0].id
  }
  if (!state.currentRoomId) state.currentRoomId = state.rooms[0].id
}

let saveQueued = false
function persistState() {
  if (saveQueued) return
  saveQueued = true
  queueMicrotask(async () => {
    saveQueued = false
    try {
      await chrome.storage.local.set({ [STATE_KEY]: state })
    } catch {
      // Ignore storage quota / shutdown errors.
    }
  })
}

function showToast(msg, ms = 3200) {
  const el = $('toast')
  clearTimeout(toastTimer)
  if (!msg) {
    el.hidden = true
    return
  }
  el.textContent = msg
  el.hidden = false
  if (ms > 0) {
    toastTimer = setTimeout(() => { el.hidden = true }, ms)
  }
}

function formatTime(ts) {
  return new Date(ts).toLocaleTimeString('ko-KR', {
    hour: '2-digit',
    minute: '2-digit'
  })
}

function scrollToBottom(force = false) {
  const timeline = $('timeline')
  if (force || autoStickBottom) {
    timeline.scrollTop = timeline.scrollHeight
  }
}

function renderRoomSelect() {
  const select = $('roomSelect')
  select.replaceChildren(
    ...state.rooms.map(room => {
      const opt = document.createElement('option')
      opt.value = room.id
      opt.textContent = `${room.title} (${room.messages.filter(m => m.role !== 'system').length})`
      return opt
    })
  )
  select.value = currentRoom().id
}

function renderStatusBar() {
  const wrap = $('aiPills')
  wrap.replaceChildren(
    ...AI_ORDER.map(name => {
      const meta = AI_META[name]
      const info = tabStatuses[name] || { state: 'disconnected' }
      const active = !!state.activeAIs[name]

      const pill = document.createElement('div')
      pill.className = `ai-pill${active ? '' : ' inactive'}`

      const checkbox = document.createElement('input')
      checkbox.type = 'checkbox'
      checkbox.className = 'ai-toggle'
      checkbox.checked = active
      checkbox.title = `${name} 대화 참여 켜기/끄기`
      checkbox.setAttribute('aria-label', `${name} 참여`)
      checkbox.onchange = () => {
        state.activeAIs[name] = checkbox.checked
        persistState()
        renderStatusBar()
      }

      const openBtn = document.createElement('button')
      openBtn.type = 'button'
      openBtn.className = 'ai-open-btn'
      openBtn.dataset.ai = name
      openBtn.title = info.error
        ? `${info.error} (클릭해 ${name} 백그라운드 탭 열기)`
        : `클릭해 ${name} 백그라운드 웹 열기/로그인`

      const dot = document.createElement('span')
      dot.className = `status-dot ${info.state}`

      const nameEl = document.createElement('span')
      nameEl.textContent = meta.label
      nameEl.style.color = meta.color

      const stateEl = document.createElement('span')
      stateEl.className = `ai-state-text ${info.state}`
      stateEl.textContent = STATUS_LABELS[info.state] || info.state

      openBtn.append(dot, nameEl, stateEl)
      openBtn.onclick = async () => {
        await focusTab(name)
        showToast(`${name} 백그라운드 탭을 열었습니다. 로그인이나 웹 기능을 확인한 뒤 돌아오세요.`)
      }

      pill.append(checkbox, openBtn)
      return pill
    })
  )

  const allConnected = AI_ORDER.every(n => tabStatuses[n]?.state && tabStatuses[n].state !== 'disconnected')
  $('connectBtn').textContent = allConnected ? '3개 웹 연결됨' : '3개 웹 연결'
}

function renderToolbar() {
  const room = currentRoom()
  const running = !!activeController
  const hasAiAnswer = room.messages.some(m => m.role === 'assistant' && m.status === 'done')

  const shareBtn = $('shareToggle')
  shareBtn.classList.toggle('active', state.shareContext)
  shareBtn.setAttribute('aria-pressed', String(state.shareContext))
  shareBtn.textContent = state.shareContext ? '🔗 발언 공유 ON' : '🔗 발언 공유 OFF'

  $('discussBtn').disabled = running || !hasAiAnswer
  $('relayBtn').disabled = running || !hasAiAnswer
  $('summaryBtn').disabled = running || !hasAiAnswer
  $('copyAllBtn').disabled = !room.messages.some(m => m.role !== 'system')

  $('sendBtn').hidden = running
  $('stopBtn').hidden = !running
}

function renderReplyBar() {
  const bar = $('replyBar')
  if (!replyToId) {
    bar.hidden = true
    return
  }
  const msg = currentRoom().messages.find(m => m.id === replyToId)
  if (!msg) {
    replyToId = null
    bar.hidden = true
    return
  }
  $('replySender').textContent = `${msg.role === 'user' ? '나' : msg.sender}에게 답장`
  $('replyPreview').textContent = msg.text.replace(/\s+/g, ' ').slice(0, 120)
  bar.hidden = false
}

function createMessageElement(msg, room) {
  if (msg.role === 'system') {
    const pill = document.createElement('div')
    pill.className = 'msg-system'
    pill.textContent = msg.text
    return pill
  }

  const row = document.createElement('div')
  row.className = `msg-row ${msg.role}${msg.status === 'error' ? ' error' : ''}`
  row.dataset.msgId = msg.id

  if (msg.role === 'assistant') {
    const meta = AI_META[msg.sender] || { short: '?', color: '#175843' }
    const avatar = document.createElement('button')
    avatar.type = 'button'
    avatar.className = 'avatar'
    avatar.style.background = meta.color
    avatar.textContent = meta.short
    avatar.title = `${msg.sender} 백그라운드 웹 열기`
    avatar.onclick = () => focusTab(msg.sender)
    row.append(avatar)
  }

  const bubble = document.createElement('div')
  bubble.className = 'bubble'

  // Header
  if (msg.role === 'assistant' || (msg.targets && msg.targets.length)) {
    const head = document.createElement('div')
    head.className = 'bubble-head'
    if (msg.role === 'assistant') {
      const meta = AI_META[msg.sender] || { color: '#175843' }
      const sender = document.createElement('span')
      sender.className = 'sender-name'
      sender.style.color = meta.color
      sender.textContent = msg.sender
      head.append(sender)
    }
    if (msg.targets?.length) {
      const tags = document.createElement('div')
      tags.className = 'target-tags'
      msg.targets.forEach(t => {
        const tag = document.createElement('span')
        tag.className = 'target-tag'
        tag.textContent = `@${t}`
        tags.append(tag)
      })
      head.append(tags)
    }
    bubble.append(head)
  }

  // Quoted message preview
  if (msg.replyToId) {
    const ref = room.messages.find(m => m.id === msg.replyToId)
    if (ref) {
      const quote = document.createElement('div')
      quote.className = 'quote-box'
      const who = document.createElement('strong')
      who.textContent = ref.role === 'user' ? '나' : ref.sender
      const snippet = document.createElement('span')
      snippet.textContent = ref.text
      quote.append(who, snippet)
      bubble.append(quote)
    }
  }

  // Body
  const body = document.createElement('div')
  body.className = 'bubble-body'
  if (msg.text) {
    body.append(renderMarkdown(msg.text))
  }
  bubble.append(body)

  // Streaming indicator
  if (msg.status === 'streaming') {
    const typing = document.createElement('div')
    typing.className = 'typing-indicator'
    const label = document.createElement('span')
    label.textContent = msg.statusText || `${msg.sender} 답변 작성 중`
    const dots = document.createElement('span')
    dots.className = 'typing-dots'
    dots.append(document.createElement('i'), document.createElement('i'), document.createElement('i'))
    typing.append(label, dots)
    bubble.append(typing)
  }

  // Footer
  const foot = document.createElement('div')
  foot.className = 'bubble-foot'

  const time = document.createElement('span')
  time.textContent = formatTime(msg.timestamp)

  const actions = document.createElement('div')
  actions.className = 'bubble-actions'

  if (msg.status !== 'streaming') {
    if (msg.text && msg.status !== 'error') {
      const replyBtn = document.createElement('button')
      replyBtn.type = 'button'
      replyBtn.className = 'msg-action-btn'
      replyBtn.textContent = '↩ 답장'
      replyBtn.onclick = () => {
        replyToId = msg.id
        renderReplyBar()
        $('composer').focus()
      }

      const copyBtn = document.createElement('button')
      copyBtn.type = 'button'
      copyBtn.className = 'msg-action-btn'
      copyBtn.textContent = '복사'
      copyBtn.onclick = async () => {
        try {
          await navigator.clipboard.writeText(msg.text)
          showToast('메시지를 복사했습니다.')
        } catch {
          showToast('복사에 실패했습니다.')
        }
      }
      actions.append(replyBtn, copyBtn)
    }

    if (msg.role === 'assistant') {
      const webBtn = document.createElement('button')
      webBtn.type = 'button'
      webBtn.className = 'msg-action-btn'
      webBtn.textContent = '웹 ↗'
      webBtn.onclick = () => focusTab(msg.sender)
      actions.append(webBtn)
    }

    if (msg.status === 'error' && msg.retryPayload) {
      const retryBtn = document.createElement('button')
      retryBtn.type = 'button'
      retryBtn.className = 'msg-action-btn retry'
      retryBtn.textContent = '↻ 재시도'
      retryBtn.onclick = () => retryAssistantMessage(msg.id)
      actions.append(retryBtn)
    }
  }

  foot.append(time, actions)
  bubble.append(foot)
  row.append(bubble)
  return row
}

function renderMessages() {
  const room = currentRoom()
  $('welcome').hidden = room.messages.length > 0
  const list = $('messageList')
  list.replaceChildren(...room.messages.map(m => createMessageElement(m, room)))
  scrollToBottom()
}

function renderSingleMessage(msg) {
  const room = currentRoom()
  const existing = $('messageList').querySelector(`[data-msg-id="${msg.id}"]`)
  const nextEl = createMessageElement(msg, room)
  if (existing) existing.replaceWith(nextEl)
  else $('messageList').append(nextEl)
  scrollToBottom()
}

function renderAll() {
  renderRoomSelect()
  renderStatusBar()
  renderMessages()
  renderToolbar()
  renderReplyBar()
}

function addSystemNotice(text) {
  const room = currentRoom()
  room.messages.push({
    id: `sys-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    role: 'system',
    sender: 'System',
    text,
    timestamp: Date.now(),
    status: 'done'
  })
  renderMessages()
  persistState()
}

async function refreshTabStatuses() {
  tabStatuses = await probeAllTabs()
  renderStatusBar()
  return tabStatuses
}

async function connectBackgroundTabs({ reset = false } = {}) {
  showToast('3개 AI 웹을 백그라운드 탭 그룹으로 연결 중...')
  for (const name of AI_ORDER) {
    tabStatuses[name] = { state: 'loading' }
  }
  renderStatusBar()
  await ensureAllTabs({ reset })
  await refreshTabStatuses()

  const needLogin = AI_ORDER.filter(n => tabStatuses[n]?.state === 'login_required')
  if (needLogin.length) {
    showToast(`${needLogin.join(', ')} 로그인 확인이 필요합니다. 상단 칩을 눌러 로그인해 주세요.`, 5500)
  } else {
    showToast('Claude, Gemini, ChatGPT 백그라운드 웹이 모두 준비되었습니다.')
  }
}

async function executeAiTurn({ room, aiName, prompt, syncToIndex, replyTo = null, existingMsg = null, signal }) {
  let msg = existingMsg
  if (!msg) {
    msg = {
      id: `ai-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      role: 'assistant',
      sender: aiName,
      text: '',
      timestamp: Date.now(),
      status: 'streaming',
      statusText: `${aiName} 백그라운드 탭 연결 중`,
      replyToId: replyTo,
      retryPayload: { prompt, syncToIndex }
    }
    room.messages.push(msg)
    $('welcome').hidden = true
    renderSingleMessage(msg)
  } else {
    msg.status = 'streaming'
    msg.text = ''
    msg.statusText = `${aiName} 다시 시도 중`
    renderSingleMessage(msg)
  }

  tabStatuses[aiName] = { state: 'connecting' }
  renderStatusBar()

  try {
    const finalText = await sendToAI(aiName, prompt, {
      signal,
      onStatus: (st, text) => {
        tabStatuses[aiName] = { state: st }
        msg.statusText = text
        renderStatusBar()
        renderSingleMessage(msg)
      },
      onStream: partial => {
        msg.text = partial
        msg.statusText = `${aiName} 답변 작성 중`
        renderSingleMessage(msg)
      }
    })

    msg.text = finalText
    msg.status = 'done'
    delete msg.statusText
    delete msg.retryPayload
    if (state.shareContext) room.introduced[aiName] = true
    room.lastSynced[aiName] = Math.max(room.lastSynced[aiName] || 0, syncToIndex)
    room.updatedAt = Date.now()
    tabStatuses[aiName] = { state: 'ready' }
    renderSingleMessage(msg)
    renderStatusBar()
    persistState()
    return true
  } catch (err) {
    const aborted = signal?.aborted
    msg.status = 'error'
    msg.text = aborted
      ? (msg.text ? `${msg.text}\n\n[중지됨]` : '응답 대기를 중지했습니다.')
      : (err?.message || `${aiName} 응답을 가져오지 못했습니다.`)
    delete msg.statusText
    tabStatuses[aiName] = {
      state: /로그인|입력창/.test(msg.text) ? 'login_required' : 'error',
      error: msg.text
    }
    renderSingleMessage(msg)
    renderStatusBar()
    persistState()
    return false
  }
}

async function handleSend() {
  if (activeController) return
  const input = $('composer')
  const rawText = input.value.trim()
  if (!rawText) return

  const enabled = getEnabledAIs()
  const parsed = parseMentions(rawText, enabled)
  if (!parsed.targets.length) {
    showToast('최소 1개 이상의 AI 참여 체크를 켜거나 @claude, @gemini, @gpt로 멘션하세요.')
    return
  }

  const room = currentRoom()
  const quotedMsg = replyToId ? room.messages.find(m => m.id === replyToId) : null

  // Auto-title first message
  if (!room.messages.some(m => m.role === 'user')) {
    room.title = rawText.replace(/\s+/g, ' ').slice(0, 22)
  }

  const userMsg = {
    id: `usr-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    role: 'user',
    sender: '나',
    text: rawText,
    timestamp: Date.now(),
    status: 'done',
    targets: parsed.targets,
    replyToId: quotedMsg?.id || null
  }

  const userIdx = room.messages.length
  room.messages.push(userMsg)
  room.updatedAt = Date.now()

  input.value = ''
  resizeComposer()
  replyToId = null
  hideMentionMenu()
  autoStickBottom = true

  // Build prompts BEFORE adding assistant placeholders so each AI sees the exact unseen delta up to userIdx.
  const jobs = parsed.targets.map(aiName => ({
    aiName,
    prompt: buildGroupPrompt({
      aiName,
      room,
      userMessage: rawText,
      userMessageIndex: userIdx,
      shareContext: state.shareContext,
      replyToMessage: quotedMsg
    }),
    syncToIndex: userIdx + 1
  }))

  activeController = new AbortController()
  renderAll()
  persistState()

  try {
    await Promise.allSettled(
      jobs.map(job => executeAiTurn({
        room,
        aiName: job.aiName,
        prompt: job.prompt,
        syncToIndex: job.syncToIndex,
        signal: activeController.signal
      }))
    )
  } finally {
    activeController = null
    renderToolbar()
    renderRoomSelect()
    persistState()
  }
}

async function retryAssistantMessage(msgId) {
  if (activeController) return
  const room = currentRoom()
  const msg = room.messages.find(m => m.id === msgId)
  if (!msg || !msg.retryPayload) return

  activeController = new AbortController()
  renderToolbar()
  try {
    await executeAiTurn({
      room,
      aiName: msg.sender,
      prompt: msg.retryPayload.prompt,
      syncToIndex: msg.retryPayload.syncToIndex,
      existingMsg: msg,
      signal: activeController.signal
    })
  } finally {
    activeController = null
    renderToolbar()
    persistState()
  }
}

async function runGroupDiscussion(mode = 'parallel') {
  if (activeController) return
  const targets = getEnabledAIs()
  if (!targets.length) {
    showToast('토론에 참여할 AI를 1개 이상 선택해 주세요.')
    return
  }

  const room = currentRoom()
  addSystemNotice(
    mode === 'relay'
      ? `🔄 릴레이 토론 시작 (${targets.join(' → ')})`
      : `💬 서로 반응하기 시작 (${targets.join(' · ')})`
  )

  activeController = new AbortController()
  renderToolbar()

  try {
    if (mode === 'parallel') {
      const baseLen = room.messages.length
      const jobs = targets.map(aiName => ({
        aiName,
        prompt: buildGroupPrompt({
          aiName,
          room,
          userMessage: '',
          userMessageIndex: baseLen,
          shareContext: true,
          customInstruction: buildDiscussInstruction(aiName, 'parallel')
        }),
        syncToIndex: baseLen
      }))
      await Promise.allSettled(
        jobs.map(job => executeAiTurn({
          room,
          aiName: job.aiName,
          prompt: job.prompt,
          syncToIndex: job.syncToIndex,
          signal: activeController.signal
        }))
      )
    } else {
      // Sequential relay: each AI reads all previous replies including the one just written!
      for (const aiName of targets) {
        if (activeController.signal.aborted) break
        const baseLen = room.messages.length
        const prompt = buildGroupPrompt({
          aiName,
          room,
          userMessage: '',
          userMessageIndex: baseLen,
          shareContext: true,
          customInstruction: buildDiscussInstruction(aiName, 'relay')
        })
        await executeAiTurn({
          room,
          aiName,
          prompt,
          syncToIndex: baseLen + 1,
          signal: activeController.signal
        })
      }
    }
  } finally {
    activeController = null
    renderToolbar()
    renderRoomSelect()
    persistState()
  }
}

async function runSummary() {
  if (activeController) return
  const targets = getEnabledAIs()
  const aiName = targets[0] || 'Claude'
  const room = currentRoom()
  addSystemNotice(`📋 ${aiName}에게 지금까지 단톡방 대화 정리를 요청했습니다.`)

  activeController = new AbortController()
  renderToolbar()
  try {
    const baseLen = room.messages.length
    const prompt = buildGroupPrompt({
      aiName,
      room,
      userMessage: '',
      userMessageIndex: baseLen,
      shareContext: true,
      customInstruction: buildSummaryInstruction()
    })
    await executeAiTurn({
      room,
      aiName,
      prompt,
      syncToIndex: baseLen + 1,
      signal: activeController.signal
    })
  } finally {
    activeController = null
    renderToolbar()
    renderRoomSelect()
    persistState()
  }
}

// Mention autocomplete helpers
function getMentionQuery(input) {
  const pos = input.selectionStart ?? input.value.length
  const before = input.value.slice(0, pos)
  const match = before.match(/(^|[\s(])@([a-zA-Z가-힣0-9_-]*)$/)
  if (!match) return null
  return {
    start: pos - match[2].length - 1,
    end: pos,
    query: match[2].toLowerCase()
  }
}

function renderMentionMenu() {
  const menu = $('mentionMenu')
  const info = getMentionQuery($('composer'))
  if (!info) {
    hideMentionMenu()
    return
  }
  filteredMentions = MENTION_OPTIONS.filter(opt =>
    opt.handle.slice(1).includes(info.query) || opt.label.toLowerCase().includes(info.query)
  )
  if (!filteredMentions.length) {
    hideMentionMenu()
    return
  }
  mentionIndex = Math.min(mentionIndex, filteredMentions.length - 1)
  menu.replaceChildren(
    ...filteredMentions.map((opt, idx) => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = `mention-item${idx === mentionIndex ? ' selected' : ''}`
      const left = document.createElement('strong')
      left.textContent = `${opt.handle} (${opt.label})`
      const right = document.createElement('small')
      right.textContent = opt.desc
      btn.append(left, right)
      btn.onmousedown = e => {
        e.preventDefault()
        applyMention(opt.handle)
      }
      return btn
    })
  )
  menu.hidden = false
}

function hideMentionMenu() {
  $('mentionMenu').hidden = true
  filteredMentions = []
  mentionIndex = 0
}

function applyMention(handle) {
  const input = $('composer')
  const info = getMentionQuery(input)
  if (!info) return
  const nextVal = `${input.value.slice(0, info.start)}${handle} ${input.value.slice(info.end)}`
  input.value = nextVal
  const caret = info.start + handle.length + 1
  input.setSelectionRange(caret, caret)
  hideMentionMenu()
  resizeComposer()
  input.focus()
}

function resizeComposer() {
  const input = $('composer')
  input.style.height = 'auto'
  input.style.height = `${Math.min(input.scrollHeight, 130)}px`
}

// Event wiring
$('connectBtn').onclick = () => connectBackgroundTabs({ reset: false })
$('refreshBtn').onclick = async () => {
  await refreshTabStatuses()
  showToast('3개 백그라운드 웹 상태를 새로 확인했습니다.')
}

$('openTabBtn').onclick = () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('panel.html') })
}

$('newRoomBtn').onclick = async () => {
  if (activeController) {
    showToast('진행 중인 응답을 먼저 중지해 주세요.')
    return
  }
  const resetTabs = confirm('새 단톡방을 만듭니다. 백그라운드의 Claude, Gemini, ChatGPT 탭도 새 대화로 초기화할까요?\n(취소를 누르면 현재 탭 세션을 유지한 채 새 방만 만듭니다.)')
  const num = state.rooms.length + 1
  const room = createRoom(`AI 단톡방 #${num}`)
  state.rooms.unshift(room)
  state.currentRoomId = room.id
  replyToId = null
  persistState()
  renderAll()
  if (resetTabs) {
    await connectBackgroundTabs({ reset: true })
  }
}

$('roomSelect').onchange = e => {
  if (activeController) {
    e.target.value = state.currentRoomId
    showToast('응답 중에는 채팅방을 전환할 수 없습니다.')
    return
  }
  state.currentRoomId = e.target.value
  replyToId = null
  persistState()
  renderAll()
}

$('shareToggle').onclick = () => {
  state.shareContext = !state.shareContext
  persistState()
  renderToolbar()
  showToast(
    state.shareContext
      ? '서로 발언 공유 ON: 각 AI가 다른 AI의 최근 답변을 참고해 대화합니다.'
      : '서로 발언 공유 OFF: 각 AI에게 내 메시지만 독립적으로 보냅니다.'
  )
}

$('discussBtn').onclick = () => runGroupDiscussion('parallel')
$('relayBtn').onclick = () => runGroupDiscussion('relay')
$('summaryBtn').onclick = () => runSummary()

$('copyAllBtn').onclick = async () => {
  try {
    await navigator.clipboard.writeText(formatTranscript(currentRoom()))
    showToast('전체 단톡방 기록을 클립보드에 복사했습니다.')
  } catch {
    showToast('클립보드 복사에 실패했습니다.')
  }
}

$('cancelReplyBtn').onclick = () => {
  replyToId = null
  renderReplyBar()
}

$('sendBtn').onclick = handleSend
$('stopBtn').onclick = () => {
  activeController?.abort()
  showToast('응답 대기를 중지했습니다.')
}

$('samplePrompts').onclick = e => {
  const btn = e.target.closest('.sample-btn')
  if (!btn) return
  $('composer').value = btn.dataset.prompt
  resizeComposer()
  $('composer').focus()
}

$('composer').addEventListener('input', () => {
  resizeComposer()
  renderMentionMenu()
})

$('composer').addEventListener('keydown', e => {
  const menuOpen = !$('mentionMenu').hidden && filteredMentions.length > 0
  if (menuOpen) {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      mentionIndex = (mentionIndex + 1) % filteredMentions.length
      renderMentionMenu()
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      mentionIndex = (mentionIndex - 1 + filteredMentions.length) % filteredMentions.length
      renderMentionMenu()
      return
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault()
      applyMention(filteredMentions[mentionIndex].handle)
      return
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      hideMentionMenu()
      return
    }
  }

  // Respect Korean IME composition before submitting with Enter.
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault()
    handleSend()
  }
})

$('timeline').addEventListener('scroll', () => {
  const el = $('timeline')
  const dist = el.scrollHeight - el.scrollTop - el.clientHeight
  autoStickBottom = dist < 48
  $('scrollBottomBtn').hidden = autoStickBottom
})

$('scrollBottomBtn').onclick = () => {
  autoStickBottom = true
  scrollToBottom(true)
  $('scrollBottomBtn').hidden = true
}

// Hide "전체 탭" button if already opened in a wide full browser tab.
if (window.innerWidth >= 720) {
  $('openTabBtn').hidden = true
}

// Initialize
await loadState()
renderAll()
refreshTabStatuses()
