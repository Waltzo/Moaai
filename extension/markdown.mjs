/**
 * Zero-dependency, XSS-safe Markdown to DOM renderer.
 * Never uses innerHTML; constructs all nodes with createElement / textContent.
 */

function appendInline(parent, text, doc) {
  const tokenRegex = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*\n]+\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\))/g
  let lastIndex = 0
  let match

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parent.append(doc.createTextNode(text.slice(lastIndex, match.index)))
    }
    const token = match[0]
    if (token.startsWith('`') && token.endsWith('`')) {
      const code = doc.createElement('code')
      code.className = 'inline-code'
      code.textContent = token.slice(1, -1)
      parent.append(code)
    } else if (token.startsWith('**') && token.endsWith('**')) {
      const strong = doc.createElement('strong')
      strong.textContent = token.slice(2, -2)
      parent.append(strong)
    } else if (token.startsWith('*') && token.endsWith('*')) {
      const em = doc.createElement('em')
      em.textContent = token.slice(1, -1)
      parent.append(em)
    } else if (match[2] && match[3]) {
      const a = doc.createElement('a')
      a.href = match[3]
      a.target = '_blank'
      a.rel = 'noopener noreferrer'
      a.textContent = match[2]
      parent.append(a)
    }
    lastIndex = tokenRegex.lastIndex
  }

  if (lastIndex < text.length) {
    parent.append(doc.createTextNode(text.slice(lastIndex)))
  }
}

export function renderMarkdown(text, doc = document) {
  const fragment = doc.createDocumentFragment()
  const source = String(text || '').replace(/\r\n/g, '\n')
  if (!source.trim()) return fragment

  const lines = source.split('\n')
  let i = 0

  while (i < lines.length) {
    const line = lines[i]

    // Fenced code block
    const fenceMatch = line.match(/^```([a-zA-Z0-9_-]*)\s*$/)
    if (fenceMatch) {
      const lang = fenceMatch[1] || 'code'
      const codeLines = []
      i++
      while (i < lines.length && !lines[i].startsWith('```')) {
        codeLines.push(lines[i])
        i++
      }
      if (i < lines.length) i++ // skip closing fence

      const wrapper = doc.createElement('div')
      wrapper.className = 'code-block'

      const bar = doc.createElement('div')
      bar.className = 'code-bar'
      const langEl = doc.createElement('span')
      langEl.textContent = lang
      const copyBtn = doc.createElement('button')
      copyBtn.type = 'button'
      copyBtn.className = 'code-copy'
      copyBtn.textContent = '복사'
      const rawCode = codeLines.join('\n')
      copyBtn.onclick = async () => {
        try {
          await navigator.clipboard.writeText(rawCode)
          copyBtn.textContent = '복사됨'
          setTimeout(() => { copyBtn.textContent = '복사' }, 1400)
        } catch {
          copyBtn.textContent = '실패'
        }
      }
      bar.append(langEl, copyBtn)

      const pre = doc.createElement('pre')
      const code = doc.createElement('code')
      code.textContent = rawCode
      pre.append(code)
      wrapper.append(bar, pre)
      fragment.append(wrapper)
      continue
    }

    // Blank line
    if (!line.trim()) {
      i++
      continue
    }

    // Heading
    const headingMatch = line.match(/^(#{1,4})\s+(.+)$/)
    if (headingMatch) {
      const level = Math.min(headingMatch[1].length + 2, 6)
      const h = doc.createElement(`h${level}`)
      h.className = 'md-heading'
      appendInline(h, headingMatch[2], doc)
      fragment.append(h)
      i++
      continue
    }

    // Blockquote
    if (line.startsWith('> ')) {
      const quoteLines = []
      while (i < lines.length && lines[i].startsWith('> ')) {
        quoteLines.push(lines[i].slice(2))
        i++
      }
      const bq = doc.createElement('blockquote')
      bq.className = 'md-quote'
      appendInline(bq, quoteLines.join('\n'), doc)
      fragment.append(bq)
      continue
    }

    // Unordered list
    if (/^\s*[-*•]\s+/.test(line)) {
      const ul = doc.createElement('ul')
      ul.className = 'md-list'
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
        const li = doc.createElement('li')
        appendInline(li, lines[i].replace(/^\s*[-*•]\s+/, ''), doc)
        ul.append(li)
        i++
      }
      fragment.append(ul)
      continue
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const ol = doc.createElement('ol')
      ol.className = 'md-list'
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const li = doc.createElement('li')
        appendInline(li, lines[i].replace(/^\s*\d+\.\s+/, ''), doc)
        ol.append(li)
        i++
      }
      fragment.append(ol)
      continue
    }

    // Paragraph (collect consecutive plain lines)
    const paraLines = []
    while (
      i < lines.length &&
      lines[i].trim() &&
      !lines[i].startsWith('```') &&
      !lines[i].startsWith('> ') &&
      !/^#{1,4}\s+/.test(lines[i]) &&
      !/^\s*[-*•]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i])
    ) {
      paraLines.push(lines[i])
      i++
    }
    const p = doc.createElement('p')
    p.className = 'md-p'
    paraLines.forEach((pLine, idx) => {
      if (idx > 0) p.append(doc.createElement('br'))
      appendInline(p, pLine, doc)
    })
    fragment.append(p)
  }

  return fragment
}
