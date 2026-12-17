import { AI_META, AI_ORDER, origins } from './flow.mjs'

export { origins }

const STORAGE_KEY = 'moaTabs'
const GROUP_TITLE = '모아 AI'

// Per-AI queue to prevent concurrent sends from colliding in the same background tab.
const aiLocks = new Map()

function withAiLock(name, fn) {
  const prev = aiLocks.get(name) || Promise.resolve()
  const next = prev.catch(() => {}).then(fn)
  aiLocks.set(name, next)
  return next
}

/**
 * Injected into each AI web tab (isolated world) for probing, multi-turn input,
 * submission, and live streaming response capture.
 * Must remain completely self-contained (no outer closures) for chrome.scripting.executeScript.
 */
export function interact(name, origin, phase, payload) {
  const CONFIG = {
    ChatGPT: {
      editor: '#prompt-textarea, div[contenteditable="true"][id="prompt-textarea"], textarea[data-id="root"]',
      submit: 'button[data-testid="send-button"], button[aria-label="Send prompt"], button[aria-label="프롬프트 보내기"]',
      output: '[data-message-author-role="assistant"]',
      stop: 'button[data-testid="stop-button"], button[aria-label="Stop streaming"], button[aria-label="스트리밍 중지"]',
      done: 'button[data-testid="copy-turn-action-button"], button[aria-label*="Copy"], button[aria-label*="복사"]',
      textRoot: '.markdown, .prose'
    },
    Claude: {
      editor: '[contenteditable="true"].ProseMirror, [data-testid="chat-input"][contenteditable="true"], fieldset [contenteditable="true"]',
      submit: 'button[data-testid="send-button"], button[aria-label="Send message"], button[aria-label="Send Message"], button[aria-label="메시지 보내기"]',
      output: '.font-claude-response, [data-is-streaming] .standard-markdown, [data-testid="chat-message-content"]',
      stop: 'button[data-testid="stop-button"], button[aria-label="Stop response"], button[aria-label="응답 중지"], [data-is-streaming="true"]',
      done: 'button[data-testid="action-bar-copy"], button[aria-label*="Copy"], button[aria-label*="복사"]',
      textRoot: '.font-claude-response, .standard-markdown'
    },
    Gemini: {
      editor: 'rich-textarea [contenteditable="true"], .ql-editor[contenteditable="true"], [aria-label*="프롬프트"][contenteditable="true"], [aria-label*="prompt"][contenteditable="true"]',
      submit: 'button.send-button, button[aria-label="Send message"], button[aria-label="메시지 보내기"], button[aria-label="보내기"]',
      output: 'model-response message-content, model-response .markdown',
      stop: 'button.stop-button, button[aria-label="Stop response"], button[aria-label="응답 중지"], model-response .loading-indicator',
      done: 'model-response copy-button, button[aria-label*="Copy"], button[aria-label*="복사"]',
      textRoot: 'message-content, .markdown'
    }
  }

  const cfg = CONFIG[name]
  if (!cfg) return { error: `지원하지 않는 AI입니다: ${name}` }

  if (location.origin !== origin) {
    return { status: 'login_required', error: `${name} 로그인이 필요합니다. 상단 ${name} 칩을 눌러 로그인하세요.` }
  }
  if (/\/(login|auth|signin|sign-in)/i.test(location.pathname)) {
    return { status: 'login_required', error: `${name} 로그인 화면입니다. 상단 ${name} 칩을 눌러 로그인하세요.` }
  }

  const isVisible = el => {
    if (!el) return false
    const rects = typeof el.getClientRects === 'function' ? el.getClientRects() : [{ width: 1 }]
    if (!rects.length) return false
    const style = typeof getComputedStyle === 'function' ? getComputedStyle(el) : { visibility: 'visible', display: 'block' }
    return style.visibility !== 'hidden' && style.display !== 'none'
  }

  const findVisible = selector => Array.from(document.querySelectorAll(selector)).find(isVisible)

  const findOutputs = () => {
    const all = Array.from(document.querySelectorAll(cfg.output)).filter(isVisible)
    // Deduplicate nested matches so each assistant turn counts exactly once.
    return all.filter(el => !all.some(other => other !== el && other.contains(el)))
  }

  const extractText = el => {
    if (!el) return ''
    const root = (cfg.textRoot && el.matches && el.matches(cfg.textRoot))
      ? el
      : (el.closest?.('.font-claude-response, message-content') || el)
    return (root.innerText ?? root.textContent ?? '').trim()
  }

  const normalize = s => String(s || '').replace(/\s+/g, ' ').trim()

  const readInput = input => {
    if (!input) return ''
    return normalize('value' in input && input instanceof HTMLTextAreaElement ? input.value : (input.innerText ?? input.textContent ?? ''))
  }

  const isStreamingNow = latestOutput => {
    if (findVisible(cfg.stop)) return true
    if (latestOutput?.closest?.('[aria-busy="true"], [data-is-streaming="true"]')) return true
    if (latestOutput?.querySelector?.('.result-streaming, [aria-busy="true"]')) return true
    return false
  }

  const input = findVisible(cfg.editor)
  const outputs = findOutputs()
  const lastOutput = outputs.length ? outputs[outputs.length - 1] : null

  if (phase === 'probe') {
    if (!input) return { status: 'login_required', outputs: outputs.length }
    if (isStreamingNow(lastOutput)) return { status: 'busy', outputs: outputs.length }
    return { status: 'ready', outputs: outputs.length }
  }

  if (phase === 'fill') {
    if (!input) return { waiting: true }
    if (isStreamingNow(lastOutput)) return { waiting: true, busy: true }

    const prompt = payload.prompt
    const baselineCount = outputs.length
    const baselineLastText = extractText(lastOutput)

    input.focus()
    if (input instanceof HTMLTextAreaElement) {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      if (setter) setter.call(input, prompt)
      else input.value = prompt
      input.dispatchEvent(new Event('input', { bubbles: true }))
    } else {
      // Clear any leftover draft in contenteditable before inserting.
      try {
        const sel = window.getSelection?.()
        if (sel && document.createRange) {
          const range = document.createRange()
          range.selectNodeContents(input)
          sel.removeAllRanges()
          sel.addRange(range)
        }
        if (typeof document.execCommand === 'function') {
          document.execCommand('delete', false)
          document.execCommand('insertText', false, prompt)
        }
      } catch {
        // Fallback below if execCommand throws in restricted environments.
      }

      if (readInput(input) !== normalize(prompt)) {
        input.textContent = prompt
        input.dispatchEvent(new Event('input', { bubbles: true }))
      }
    }

    globalThis.__moaRun = {
      token: payload.token,
      baselineCount,
      baselineLastText,
      streamingSeen: false
    }

    return {
      filled: true,
      baselineCount,
      baselineLastText
    }
  }

  if (phase === 'send') {
    if (globalThis.__moaRun?.token !== payload.token) {
      return { error: '탭이 새로고침되었습니다. 전송 여부를 확인하세요.' }
    }
    const button = findVisible(cfg.submit)
    if (!input || !button || button.disabled || button.getAttribute('aria-disabled') === 'true') {
      return { waiting: true }
    }
    const currentVal = readInput(input)
    if (!currentVal) {
      // Already sent (e.g. site auto-submitted)
      return { sent: true }
    }
    if (currentVal !== normalize(payload.prompt)) {
      return { error: '입력창 내용이 변경되어 전송하지 않았습니다.' }
    }
    button.click()
    return { sent: true }
  }

  if (phase === 'read') {
    const baselineCount = payload.baselineCount ?? globalThis.__moaRun?.baselineCount ?? 0
    const baselineLastText = payload.baselineLastText ?? globalThis.__moaRun?.baselineLastText ?? ''

    let targetOutput = null
    if (outputs.length > baselineCount) {
      targetOutput = outputs[outputs.length - 1]
    } else if (outputs.length > 0 && outputs.length === baselineCount) {
      const candidateText = extractText(outputs[outputs.length - 1])
      if (candidateText && candidateText !== baselineLastText) {
        targetOutput = outputs[outputs.length - 1]
      }
    }

    const streaming = isStreamingNow(targetOutput || lastOutput)
    if (streaming && globalThis.__moaRun) {
      globalThis.__moaRun.streamingSeen = true
    }

    if (!targetOutput) {
      return { streaming, text: '', hasDoneMarker: false }
    }

    const text = extractText(targetOutput)
    const streamingDoneAttr = !!targetOutput.closest?.('[data-is-streaming="false"]')
    const doneButtons = Array.from(document.querySelectorAll(cfg.done)).filter(isVisible)
    const hasDoneMarker = streamingDoneAttr || doneButtons.length > baselineCount || (doneButtons.length > 0 && !!globalThis.__moaRun?.streamingSeen)

    return {
      streaming,
      text,
      hasDoneMarker,
      streamingSeen: !!globalThis.__moaRun?.streamingSeen
    }
  }

  return { error: `알 수 없는 단계: ${phase}` }
}

async function loadTabMap() {
  const res = await chrome.storage.local.get(STORAGE_KEY)
  return { ...(res[STORAGE_KEY] || {}) }
}

async function saveTabMap(map) {
  await chrome.storage.local.set({ [STORAGE_KEY]: map })
}

async function getValidTab(tabId) {
  if (typeof tabId !== 'number') return null
  try {
    return await chrome.tabs.get(tabId)
  } catch {
    return null
  }
}

async function groupManagedTabs(tabMap) {
  if (!chrome.tabs.group) return
  const validIds = []
  let windowId = null
  for (const name of AI_ORDER) {
    const tab = await getValidTab(tabMap[name])
    if (!tab) continue
    if (windowId === null) windowId = tab.windowId
    if (tab.windowId === windowId) validIds.push(tab.id)
  }
  if (!validIds.length) return
  try {
    const groupId = await chrome.tabs.group({ tabIds: validIds })
    if (chrome.tabGroups?.update) {
      await chrome.tabGroups.update(groupId, {
        title: GROUP_TITLE,
        color: 'green',
        collapsed: true
      })
    }
  } catch {
    // Tab grouping may fail if user is dragging a tab or window doesn't support groups.
  }
}

async function waitForTabComplete(tabId, signal, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    signal?.throwIfAborted()
    const tab = await getValidTab(tabId)
    if (!tab) throw new Error('백그라운드 탭이 닫혔습니다.')
    if (tab.status === 'complete') return tab
    await sleep(250, signal)
  }
  throw new Error('웹페이지 로딩 시간이 초과되었습니다.')
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason || new DOMException('Aborted', 'AbortError'))
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    function onAbort() {
      clearTimeout(timer)
      reject(signal.reason || new DOMException('Aborted', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Ensure a persistent background tab exists for the given AI.
 * Opens with active: false and autoDiscardable: false so Chrome keeps it alive in background.
 */
export async function ensureTab(name, { reset = false, active = false } = {}) {
  const meta = AI_META[name]
  if (!meta) throw new Error(`알 수 없는 AI: ${name}`)

  const map = await loadTabMap()
  let tab = await getValidTab(map[name])

  if (!tab) {
    tab = await chrome.tabs.create({ url: meta.url, active })
    map[name] = tab.id
    await saveTabMap(map)
  } else {
    const onOrigin = tab.url?.startsWith(meta.origin)
    if (reset || !onOrigin) {
      tab = await chrome.tabs.update(tab.id, { url: meta.url, active: active || undefined })
    } else if (active) {
      tab = await chrome.tabs.update(tab.id, { active: true })
    }
  }

  try {
    await chrome.tabs.update(tab.id, { autoDiscardable: false })
  } catch {
    // Some Chrome environments or mocks may not expose autoDiscardable.
  }

  if (!active) {
    await groupManagedTabs(map)
  }

  return tab
}

export async function ensureAllTabs({ reset = false } = {}) {
  const results = {}
  for (const name of AI_ORDER) {
    results[name] = await ensureTab(name, { reset, active: false })
  }
  return results
}

export async function focusTab(name) {
  const tab = await ensureTab(name, { active: true })
  try {
    if (chrome.windows?.update && typeof tab.windowId === 'number') {
      await chrome.windows.update(tab.windowId, { focused: true })
    }
  } catch {
    // Ignore window focus errors.
  }
  return tab
}

export async function probeTab(name) {
  const meta = AI_META[name]
  const map = await loadTabMap()
  const tab = await getValidTab(map[name])
  if (!tab) return { state: 'disconnected', tabId: null }
  if (tab.status && tab.status !== 'complete') return { state: 'loading', tabId: tab.id }

  try {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: interact,
      args: [name, meta.origin, 'probe', {}]
    })
    return {
      state: result?.status || 'login_required',
      tabId: tab.id,
      error: result?.error
    }
  } catch (err) {
    return {
      state: 'login_required',
      tabId: tab.id,
      error: err?.message
    }
  }
}

export async function probeAllTabs() {
  const entries = await Promise.all(
    AI_ORDER.map(async name => [name, await probeTab(name)])
  )
  return Object.fromEntries(entries)
}

/**
 * Send a prompt to an AI's persistent background tab and stream back its response.
 */
export function sendToAI(name, prompt, { signal, onStatus, onStream, pollMs = 350, stableDoneMs = 2200, stableFallbackMs = 4200 } = {}) {
  return withAiLock(name, async () => {
    const meta = AI_META[name]
    if (!meta) throw new Error(`알 수 없는 AI: ${name}`)

    signal?.throwIfAborted()
    onStatus?.('connecting', `${name} 백그라운드 탭 확인 중...`)
    const tab = await ensureTab(name, { active: false })
    await waitForTabComplete(tab.id, signal)

    const token = crypto.randomUUID()
    let phase = 'fill'
    let baselineCount = 0
    let baselineLastText = ''
    let previousText = ''
    let stableSince = Date.now()
    let sawStreaming = false
    let deadline = Date.now() + 30000

    while (Date.now() < deadline) {
      signal?.throwIfAborted()
      const currentTab = await getValidTab(tab.id)
      if (!currentTab) throw new Error(`${name} 백그라운드 탭이 닫혔습니다.`)

      if (currentTab.status === 'complete') {
        const payload = phase === 'read'
          ? { token, baselineCount, baselineLastText }
          : { token, prompt }

        const [{ result }] = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: interact,
          args: [name, meta.origin, phase, payload]
        })

        signal?.throwIfAborted()

        if (result?.error) {
          throw new Error(result.error)
        }

        if (phase === 'fill' && result?.filled) {
          baselineCount = result.baselineCount ?? 0
          baselineLastText = result.baselineLastText ?? ''
          phase = 'send'
          onStatus?.('sending', `${name}에 메시지 전송 중...`)
        } else if (phase === 'send' && result?.sent) {
          phase = 'read'
          deadline = Date.now() + 180000
          stableSince = Date.now()
          onStatus?.('streaming', `${name} 답변 생성 중...`)
        } else if (phase === 'read') {
          if (result?.streaming || result?.streamingSeen) sawStreaming = true

          const currentText = result?.text || ''
          if (currentText && currentText !== previousText) {
            previousText = currentText
            stableSince = Date.now()
            onStream?.(currentText)
          }

          if (result?.streaming) {
            stableSince = Date.now()
          } else if (previousText) {
            const requiredStable = (sawStreaming || result?.hasDoneMarker)
              ? stableDoneMs
              : stableFallbackMs
            if (Date.now() - stableSince >= requiredStable) {
              onStatus?.('ready', '')
              return previousText
            }
          }
        }
      }

      await sleep(pollMs, signal)
    }

    if (previousText) {
      // Return partial text rather than losing everything if site never dropped streaming flag.
      return previousText
    }
    throw new Error(
      phase === 'read'
        ? `${name} 답변 대기 시간이 초과되었습니다. 상단 ${name} 칩을 눌러 백그라운드 탭을 확인하세요.`
        : `${name} 입력창을 찾지 못했습니다. 상단 ${name} 칩을 눌러 로그인 상태를 확인하세요.`
    )
  })
}
