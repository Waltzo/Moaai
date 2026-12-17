const { chromium } = require('playwright')
const assert = require('node:assert/strict')

;(async () => {
  const extPath = __dirname + '/extension'
  const ctx = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    headless: true,
    args: [
      '--disable-extensions-except=' + extPath,
      '--load-extension=' + extPath,
      '--disable-background-networking'
    ]
  })

  try {
    const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker', { timeout: 6000 })
    assert.equal((await sw.evaluate(() => chrome.sidePanel.getPanelBehavior())).openPanelOnActionClick, true)

    const pages = {
      'chatgpt.com': [
        '<div id="prompt-textarea" contenteditable="true"></div>',
        'data-testid="send-button"',
        '<div data-message-author-role="assistant"></div>'
      ],
      'claude.ai': [
        '<div class="ProseMirror" contenteditable="true"></div>',
        'aria-label="Send message"',
        '<div class="font-claude-response"></div>'
      ],
      'gemini.google.com': [
        '<rich-textarea><div contenteditable="true"></div></rich-textarea>',
        'class="send-button"',
        '<model-response><message-content></message-content></model-response>'
      ]
    }

    const sends = []
    await ctx.exposeFunction('recordSend', (host, prompt) => sends.push([host, prompt]))

    await ctx.route(/^https?:/, route => {
      const host = new URL(route.request().url()).hostname
      if (!pages[host]) return route.abort()
      const [input, button, output] = pages[host]
      return route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><meta charset="utf-8"><style>[contenteditable]{min-height:40px}</style>${input}<button ${button}>go</button>
        <script>
          let turn = 0;
          document.querySelector('button').onclick = () => {
            turn++;
            const el = document.querySelector('[contenteditable]');
            const text = el.innerText;
            recordSend(location.hostname, text);
            el.innerText = '';
            document.body.insertAdjacentHTML('beforeend', '${output}');
            const all = document.querySelectorAll('[data-message-author-role], .font-claude-response, message-content');
            const out = all[all.length - 1];
            out.innerText = 'streaming ' + location.hostname + ' #' + turn;
            out.setAttribute('aria-busy', 'true');
            setTimeout(() => {
              out.innerText = 'done ' + location.hostname + ' #' + turn;
              out.removeAttribute('aria-busy');
            }, 600);
          };
        </script>`
      })
    })

    const p = await ctx.newPage()
    const errors = []
    p.on('pageerror', e => errors.push(e))
    await p.goto(sw.url().replace('worker.js', 'panel.html'))
    await p.setViewportSize({ width: 420, height: 800 })

    // Connect 3 background tabs
    await p.click('#connectBtn')
    await p.waitForFunction(() =>
      Array.from(document.querySelectorAll('.status-dot.ready')).length === 3,
      null,
      { timeout: 15000 }
    )

    // Turn 1: Parallel broadcast to all 3 AIs
    await p.fill('#composer', '오늘 저녁 메뉴 추천해 줘')
    await p.click('#sendBtn')
    await p.waitForFunction(() =>
      document.querySelectorAll('.msg-row.assistant').length === 3 &&
      document.querySelectorAll('.typing-indicator').length === 0,
      null,
      { timeout: 30000 }
    )
    assert.equal(sends.length, 3)

    // Turn 2: Mention @claude only -> must receive Gemini & ChatGPT's Turn 1 replies via delta context relay
    await p.fill('#composer', '@claude 다른 애들 의견 어때?')
    await p.click('#sendBtn')
    await p.waitForFunction(() =>
      document.querySelectorAll('.msg-row.assistant').length === 4 &&
      document.querySelectorAll('.typing-indicator').length === 0,
      null,
      { timeout: 30000 }
    )
    assert.equal(sends.length, 4)
    assert.equal(sends[3][0], 'claude.ai')
    assert.ok(sends[3][1].includes('done gemini.google.com #1'))
    assert.ok(sends[3][1].includes('done chatgpt.com #1'))
    assert.deepEqual(errors, [])
    console.log('E2E group chat parallel + @mention delta relay OK')
  } finally {
    await ctx.close()
  }
})().catch(e => {
  console.error(e)
  process.exitCode = 1
})
