#!/usr/bin/env node
/**
 * 生成《源程序鉴别材料》：按登记通行做法取同一代码基线的**前后各连续 30 页**。
 *
 * - 程序排列：src/（前端）→ server/src/（服务端，排除 verify 验证脚本）→ deploy/ → scripts/
 *   组内按路径排序；每个文件前插入一行文件标题（"// ===== 文件 n/N: 路径 ====="），
 *   该标题行是**材料组织标记**，不是源码内容（生成报告中有说明）。
 * - 每页固定 LINES_PER_PAGE 行（≥50 行/页，满足登记要求），不足整页时补真实代码行。
 * - 页眉：软件全称 + 版本；右上角页码。
 * 输出：docs/copyright/v1.0/01_源程序鉴别材料_V1.0.pdf + 同名 .html
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { renderPdf, SOFTWARE_NAME, SOFTWARE_VERSION } from './lib/pdf.mjs'

const ROOT = resolve(import.meta.dirname, '../../../..')
const OUT_DIR = resolve(ROOT, 'docs/copyright/v1.0')
const LINES_PER_PAGE = 55
const PAGES_EACH_SIDE = 30
const EXT = new Set(['.ts', '.tsx', '.mjs', '.sh', '.js'])
const GROUPS = [
  { label: '前端界面与数据模型（src/）', dirs: ['src'] },
  { label: '服务端采集与分析（server/src/，不含验证脚本）', dirs: ['server/src'], exclude: ['server/src/verify/'] },
  { label: '部署与初始化（deploy/）', dirs: ['deploy'] },
  { label: '运行与运维脚本（scripts/）', dirs: ['scripts'] },
]

const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim()
const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim()

const files = []
for (const group of GROUPS) {
  const listed = execFileSync('git', ['ls-files', ...group.dirs], { cwd: ROOT, encoding: 'utf8' })
    .split('\n')
    .filter(Boolean)
    .filter((p) => EXT.has(p.slice(p.lastIndexOf('.'))))
    .filter((p) => !(group.exclude ?? []).some((prefix) => p.startsWith(prefix)))
    .sort()
  for (const path of listed) files.push({ group: group.label, path })
}

// 组装连续源码行
const lines = []
const fileIndex = []
files.forEach((file, index) => {
  const text = execFileSync('git', ['show', `${sha}:${file.path}`], { cwd: ROOT, encoding: 'utf8' })
  const fileLines = text.replace(/\r\n/g, '\n').split('\n')
  if (fileLines[fileLines.length - 1] === '') fileLines.pop()
  fileIndex.push({ order: index + 1, path: file.path, lines: fileLines.length, startLine: lines.length + 2, group: file.group })
  lines.push(`// ===== 文件 ${index + 1}/${files.length}：${file.path}（${file.group}）=====`)
  lines.push(...fileLines)
})

const totalPages = Math.ceil(lines.length / LINES_PER_PAGE)
const sideLines = PAGES_EACH_SIDE * LINES_PER_PAGE
const whole = lines.length <= sideLines * 2
const front = whole ? lines : lines.slice(0, sideLines)
const back = whole ? [] : lines.slice(-sideLines)

const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const pageHtml = (chunk, firstPageNo, title) => {
  const body = chunk
    .map((line, i) => `<div class="ln"><span class="no">${firstPageNo * 0 + i + 1}</span>${escapeHtml(line) || '&nbsp;'}</div>`)
    .join('')
  return `<section class="page">
    <div class="page-title">${title}</div>
    <pre class="code">${body}</pre>
  </section>`
}
const buildPages = (chunkList) => {
  const pages = []
  for (let i = 0; i < chunkList.length; i += LINES_PER_PAGE) {
    const isFirst = pages.length === 0
    pages.push(pageHtml(chunkList.slice(i, i + LINES_PER_PAGE), pages.length, isFirst ? `${SOFTWARE_NAME} ${SOFTWARE_VERSION} · 源程序` : ''))
  }
  return pages.join('\n')
}

const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
  @page { size: A4; margin: 16mm 12mm 14mm 12mm; }
  body { margin: 0; font-family: "SF Mono", Menlo, Consolas, "PingFang SC", "Microsoft YaHei", monospace; }
  .page { page-break-after: always; }
  .page:last-child { page-break-after: auto; }
  .page-title { font-size: 8pt; color: #555; margin: 0 0 2mm; font-family: "PingFang SC", sans-serif; }
  pre.code { margin: 0; font-size: 7.4pt; line-height: 1.26; }
  .ln { display: flex; gap: 2.4mm; white-space: pre-wrap; word-break: break-all; }
  .ln .no { flex: 0 0 9mm; color: #999; text-align: right; font-size: 6.6pt; }
</style></head><body>
${buildPages(front)}
${back.length > 0 ? buildPages(back) : ''}
</body></html>`

mkdirSync(OUT_DIR, { recursive: true })
writeFileSync(resolve(OUT_DIR, '01_源程序鉴别材料_V1.0.html'), html)
await renderPdf({ html, out: resolve(OUT_DIR, '01_源程序鉴别材料_V1.0.pdf') })
writeFileSync(
  resolve(OUT_DIR, 'tools/source-selection.json'),
  JSON.stringify(
    {
      baseline: { branch, sha },
      software: { name: SOFTWARE_NAME, version: SOFTWARE_VERSION },
      linesPerPage: LINES_PER_PAGE,
      pagesEachSide: PAGES_EACH_SIDE,
      totalSourceLines: lines.length,
      totalSourcePages: totalPages,
      submitted: whole ? `全部 ${totalPages} 页（不足 60 页）` : `前 ${PAGES_EACH_SIDE} 页 + 后 ${PAGES_EACH_SIDE} 页，共 ${PAGES_EACH_SIDE * 2} 页`,
      fileCount: files.length,
      fileIndex,
    },
    null,
    2,
  ),
)
console.log(`[source] baseline ${branch}@${sha}`)
console.log(`[source] 文件 ${files.length} 个 / 源码 ${lines.length} 行 / 全量约 ${totalPages} 页 → 提交 ${whole ? totalPages : PAGES_EACH_SIDE * 2} 页（每页 ${LINES_PER_PAGE} 行）`)
