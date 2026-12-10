/** 极简 Markdown → HTML（支持标题/段落/列表/表格/代码块/行内代码/粗体/分隔线），避免引入额外依赖 */
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const inline = (s) =>
  esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')

export function markdownToHtml(md) {
  const lines = md.replace(/\r\n/g, '\n').split('\n')
  const out = []
  let i = 0
  let inList = null
  const closeList = () => {
    if (inList) {
      out.push(`</${inList}>`)
      inList = null
    }
  }
  while (i < lines.length) {
    const line = lines[i]
    if (/^```/.test(line)) {
      closeList()
      const lang = line.replace(/^```/, '').trim()
      const code = []
      i += 1
      while (i < lines.length && !/^```/.test(lines[i])) {
        code.push(lines[i])
        i += 1
      }
      i += 1
      out.push(`<pre${lang ? ` data-lang="${esc(lang)}"` : ''}><code>${esc(code.join('\n'))}</code></pre>`)
      continue
    }
    if (/^\s*$/.test(line)) {
      closeList()
      i += 1
      continue
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    if (heading) {
      closeList()
      const level = heading[1].length
      out.push(`<h${level}>${inline(heading[2])}</h${level}>`)
      i += 1
      continue
    }
    if (/^(-{3,}|\*{3,})$/.test(line.trim())) {
      closeList()
      out.push('<hr/>')
      i += 1
      continue
    }
    // 允许在 Markdown 中直接内嵌受控 HTML（仅用于真实截图 figure）
    if (/^<figure class="shot">/.test(line.trim()) || /^<figure/.test(line.trim())) {
      closeList()
      const block = [line.trim()]
      i += 1
      while (i < lines.length && !/^<\/figure>/.test(lines[i].trim())) {
        block.push(lines[i].trim())
        i += 1
      }
      if (i < lines.length) {
        block.push(lines[i].trim())
        i += 1
      }
      out.push(block.join(''))
      continue
    }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      closeList()
      const rows = []
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) {
        rows.push(lines[i].trim())
        i += 1
      }
      const cells = (row) => row.replace(/^\||\|$/g, '').split('|').map((c) => c.trim())
      const header = cells(rows[0])
      const bodyRows = rows.slice(1).filter((r) => !/^\s*\|[\s:-]+\|\s*$/.test(r) && !/^\|[\s:|-]+\|$/.test(r.replace(/\s/g, '')))
      out.push('<table><thead><tr>' + header.map((c) => `<th>${inline(c)}</th>`).join('') + '</tr></thead><tbody>')
      for (const row of bodyRows) {
        out.push('<tr>' + cells(row).map((c) => `<td>${inline(c)}</td>`).join('') + '</tr>')
      }
      out.push('</tbody></table>')
      continue
    }
    const ul = /^\s*[-*]\s+(.*)$/.exec(line)
    const ol = /^\s*\d+[.)]\s+(.*)$/.exec(line)
    if (ul || ol) {
      const type = ul ? 'ul' : 'ol'
      if (inList !== type) {
        closeList()
        out.push(`<${type}>`)
        inList = type
      }
      out.push(`<li>${inline((ul ?? ol)[1])}</li>`)
      i += 1
      continue
    }
    closeList()
    const paragraph = [line.trim()]
    i += 1
    while (i < lines.length && !/^\s*$/.test(lines[i]) && !/^(#{1,6})\s/.test(lines[i]) && !/^```/.test(lines[i]) && !/^\s*[-*]\s+/.test(lines[i]) && !/^\s*\d+[.)]\s+/.test(lines[i]) && !/^\s*\|/.test(lines[i])) {
      paragraph.push(lines[i].trim())
      i += 1
    }
    out.push(`<p>${inline(paragraph.join(' '))}</p>`)
  }
  closeList()
  return out.join('\n')
}
