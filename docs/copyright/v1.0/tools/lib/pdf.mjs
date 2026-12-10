/** 共用：把 HTML 渲染成 A4 PDF（Chromium，页眉含软件名/版本，右上角页码） */
import { chromium } from 'playwright'
import { writeFileSync } from 'node:fs'

export const SOFTWARE_NAME = '工业设备运行数据采集与分析系统'
export const SOFTWARE_VERSION = 'V1.0'

export async function renderPdf({ html, out, landscape = false, margin = { top: '16mm', bottom: '14mm', left: '12mm', right: '12mm' } }) {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    await page.setContent(html, { waitUntil: 'load' })
    const header = `<div style="width:100%;padding:0 12mm 2mm;font-family:'PingFang SC','Hiragino Sans GB','Microsoft YaHei',sans-serif;font-size:8px;color:#333;display:flex;align-items:center;justify-content:space-between;border-bottom:0.4px solid #bbb;">
        <span>${SOFTWARE_NAME} ${SOFTWARE_VERSION}</span>
        <span>第 <span class="pageNumber"></span> 页 / 共 <span class="totalPages"></span> 页</span>
      </div>`
    const buffer = await page.pdf({
      format: 'A4',
      landscape,
      printBackground: true,
      displayHeaderFooter: true,
      headerTemplate: header,
      footerTemplate: '<div></div>',
      margin,
    })
    writeFileSync(out, buffer)
    return buffer
  } finally {
    await browser.close()
  }
}
