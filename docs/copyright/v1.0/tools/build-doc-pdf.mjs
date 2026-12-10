#!/usr/bin/env node
/**
 * 生成《软件设计说明书》PDF（Markdown → HTML → Chromium PDF）
 * 若完整文档超过 60 页，另生成"前后各 30 页"的鉴别材料 PDF。
 * 输出：02_软件设计说明书_V1.0.pdf（完整版）、02_软件设计说明书_鉴别材料_V1.0.pdf（必要时）
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { renderPdf, SOFTWARE_NAME, SOFTWARE_VERSION } from './lib/pdf.mjs'
import { markdownToHtml } from './lib/markdown.mjs'

const OUT_DIR = resolve(import.meta.dirname, '..')
const SOURCE = resolve(OUT_DIR, 'src/02_软件设计说明书_V1.0.md')
const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: resolve(OUT_DIR, '../../..'), encoding: 'utf8' }).trim()

const md = readFileSync(SOURCE, 'utf8')
const body = markdownToHtml(md)
const pageCss = `
  @page { size: A4; margin: 18mm 16mm 16mm 16mm; }
  body { margin: 0; font-family: "PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif; font-size: 10.5pt; line-height: 1.62; color: #111; }
  h1 { font-size: 20pt; margin: 0 0 6mm; text-align: center; }
  h2 { font-size: 14pt; margin: 8mm 0 3mm; padding-bottom: 1.5mm; border-bottom: 0.6px solid #bbb; page-break-after: avoid; }
  h3 { font-size: 11.5pt; margin: 5mm 0 2mm; page-break-after: avoid; }
  p { margin: 0 0 2.4mm; text-align: justify; }
  ul, ol { margin: 0 0 2.6mm 5mm; padding: 0; }
  li { margin-bottom: 1.2mm; }
  table { width: 100%; border-collapse: collapse; margin: 2mm 0 4mm; font-size: 9.4pt; page-break-inside: avoid; }
  th, td { border: 0.5px solid #999; padding: 1.6mm 2mm; text-align: left; vertical-align: top; }
  th { background: #f1f3f5; }
  code { font-family: "SF Mono", Menlo, monospace; font-size: 9pt; background: #f5f5f5; padding: 0 1px; }
  pre { background: #f7f7f7; border: 0.5px solid #ddd; padding: 2.4mm 3mm; font-size: 8.6pt; line-height: 1.45; overflow: hidden; page-break-inside: avoid; }
  pre code { background: none; }
  hr { border: none; border-top: 0.6px solid #ccc; margin: 6mm 0; }
  .doc-meta { font-size: 9.6pt; color: #333; }
  .doc-meta strong { display: inline-block; min-width: 26mm; }
  .toc { font-size: 10pt; }
  figure.shot { margin: 4mm 0 6mm; page-break-inside: avoid; text-align: center; }
  figure.shot img { width: 100%; max-height: 170mm; object-fit: contain; border: 0.5px solid #ccc; }
  figure.shot figcaption { font-size: 9pt; color: #444; margin-top: 1.5mm; }
`
const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${SOFTWARE_NAME} ${SOFTWARE_VERSION} 软件设计说明书</title><style>${pageCss}</style></head><body>${body}</body></html>`
writeFileSync(resolve(OUT_DIR, '02_软件设计说明书_V1.0.html'), html)
await renderPdf({ html, out: resolve(OUT_DIR, '02_软件设计说明书_V1.0.pdf') })
console.log(`[doc] 生成完整说明书：02_软件设计说明书_V1.0.pdf（基线 ${sha.slice(0, 7)}）`)
