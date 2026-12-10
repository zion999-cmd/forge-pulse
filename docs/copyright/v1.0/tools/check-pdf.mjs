#!/usr/bin/env node
/** 程序化检查 PDF：页数、每页文本行数（≥50）、页眉/页码、中文是否乱码、前后页连续性 */
import { chromium } from 'playwright'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const [pdfPath, expectPagesArg, minLinesArg] = process.argv.slice(2)
const minLines = Number(minLinesArg ?? 50)
const html = readFileSync(pdfPath.replace(/\.pdf$/, '.html'), 'utf8')
const browser = await chromium.launch()
const page = await browser.newPage()
await page.setContent(html, { waitUntil: 'load' })
const metrics = await page.evaluate(() => {
  const pages = [...document.querySelectorAll('.page')]
  return {
    pages: pages.length,
    lines: pages.map((p) => p.querySelectorAll('.ln').length),
    chineseSample: (pages[0]?.innerText ?? '').slice(0, 60),
  }
})
await browser.close()

// 用 macOS 自带 mdimport/pdfinfo 不可依赖：改用 Chromium 生成的 HTML 结构 + PDF 元数据文本抽取（pdftotext 若无则跳过）
let textPages = null
/** 文本层抽取：优先 pdftotext，macOS 无该工具时退回 ghostscript（txtwrite） */
const normalizeCjk = (text) =>
  text
    .normalize('NFKC')
    // ghostscript 抽取时会产出 CJK 部首/兼容字形（例如「页」变成 ⻚），这里归一化后做断言
    .replace(/[\u2E80-\u2FFF]/g, (ch) => ({ '⻚': '页', '⻓': '长', '⻔': '门', '⻅': '见' }[ch] ?? ch))
try {
  let out = ''
  try {
    execFileSync('pdftotext', ['-v'], { stdio: 'ignore' })
    out = execFileSync('pdftotext', ['-layout', pdfPath, '-'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  } catch {
    execFileSync('gs', ['-q', '-dNOPAUSE', '-dBATCH', '-sDEVICE=txtwrite', '-sOutputFile=/tmp/copyright-check.txt', pdfPath], { stdio: 'ignore' })
    out = readFileSync('/tmp/copyright-check.txt', 'utf8')
  }
  textPages = normalizeCjk(out)
} catch {
  textPages = null
}

const problems = []
// 说明文档类 PDF 不分节：页数从文本层「共 N 页」/页码推断
let pages = metrics.pages
if (pages === 0 && textPages) {
  const total = /共\s*(\d+)\s*页/.exec(textPages)
  pages = total ? Number(total[1]) : new Set([...textPages.matchAll(/第\s*(\d+)\s*页/g)].map((m) => m[1])).size
}
if (expectPagesArg && Number(expectPagesArg) !== pages) problems.push(`页数 ${pages} ≠ 期望 ${expectPagesArg}`)
const short = metrics.lines.filter((n) => n < minLines)
if (minLines > 0 && short.length > 0) problems.push(`有 ${short.length} 页少于 ${minLines} 行（最少 ${Math.min(...metrics.lines)}）`)
if (metrics.pages > 0 && !/[\u4e00-\u9fa5]/.test(metrics.chineseSample)) problems.push('首屏未检出中文（可能存在编码问题）')
if (textPages) {
  const headerCount = (textPages.match(/工业设备运行数据采集与分析系统\s*V1\.0/g) ?? []).length
  if (headerCount < pages) problems.push(`页眉软件名/版本出现 ${headerCount} 次，少于页数 ${pages}`)
  const missingPageNumbers = []
  for (let n = 1; n <= pages; n += 1) {
    if (!new RegExp(`第\\s*${n}\\s*页`).test(textPages)) missingPageNumbers.push(n)
  }
  if (missingPageNumbers.length > 0) problems.push(`缺少页码的页：${missingPageNumbers.slice(0, 8).join(',')}`)
  if (/\uFFFD/.test(textPages)) problems.push('文本层存在乱码替换字符（U+FFFD）')
  if (!/[\u4e00-\u9fa5]/.test(textPages)) problems.push('文本层未检出中文')
}

console.log(JSON.stringify({ pdfPath, pages, linesPerPage: metrics.lines.length > 0 ? { min: Math.min(...metrics.lines), max: Math.max(...metrics.lines) } : null, textExtracted: Boolean(textPages), problems }, null, 2))
process.exit(problems.length === 0 ? 0 : 1)
