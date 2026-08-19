// dsh-vqa 端到端自检：截图 → VLM 问答 → 报告落盘
// 用法：node selftest/run.mjs
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const lib = await import(pathToFileURL(path.join(__dirname, '..', 'lib', 'index.js')).href)

// ── 从 settings.yaml 读 dsh-vqa 配置（不打印 apiKey） ──
const settingsPath = path.join(os.homedir(), '.dsh', 'settings.yaml')
const yamlText = await fs.readFile(settingsPath, 'utf8')
const lines = yamlText.split(/\r?\n/)
const cfg = {}
let inVqa = false
for (const line of lines) {
  if (/^\S/.test(line)) { inVqa = /^dsh-vqa:/.test(line); continue }
  if (!inVqa) continue
  const m = line.match(/^\s{2}([A-Za-z]+):\s*(.*)$/)
  if (m) cfg[m[1]] = m[2].replace(/^["']|["']$/g, '')
}
console.log('[selftest] 配置读取:', JSON.stringify({ ...cfg, apiKey: cfg.apiKey ? '***已设置***' : '(空)' }))
if (!cfg.baseURL || !cfg.model) { console.error('[selftest] FAIL: settings.yaml 缺 baseURL/model'); process.exit(1) }

// ── 1. 截图自检页 ──
const chrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const htmlPath = path.join(__dirname, 'page.html')
const shotPath = path.join(__dirname, 'shot.png')
console.log('[selftest] 1/3 截图…')
await lib.captureScreenshot(chrome, {
  target: htmlPath,
  output: shotPath,
  width: 1280,
  height: 800,
  timeoutMs: 30000,
  loadDelayMs: 1500,
})
const stat = await fs.stat(shotPath)
console.log(`[selftest] 截图 OK: ${shotPath} (${stat.size} bytes)`)

// ── 2. VLM 问答 ──
console.log('[selftest] 2/3 VLM 问答…')
const bytes = await fs.readFile(shotPath)
const dataUrl = `data:image/png;base64,${bytes.toString('base64')}`
const answer = await lib.visionChat({
  baseURL: cfg.baseURL,
  apiKey: cfg.apiKey || '',
  model: cfg.model,
  images: [dataUrl],
  question: '这张截图里有什么文字？请列出所有可见文字，并说明页面是否正常渲染。',
  maxTokens: 1024,
  timeoutMs: 60000,
})
console.log('[selftest] VLM 回答:\n' + answer)

// ── 3. 报告落盘 ──
console.log('[selftest] 3/3 报告落盘…')
const reportsDir = path.join(os.homedir(), '.dsh', 'dsh-vqa', 'reports')
await fs.mkdir(reportsDir, { recursive: true })
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
const reportPath = path.join(reportsDir, `vqa-selftest-${stamp}.md`)
await fs.writeFile(reportPath, [
  `# dsh-vqa 自检报告`,
  ``,
  `- 时间: ${new Date().toISOString()}`,
  `- 端点: ${cfg.baseURL}`,
  `- 模型: ${cfg.model}`,
  `- 截图: ${shotPath}`,
  ``,
  `## 问题`,
  `这张截图里有什么文字？请列出所有可见文字，并说明页面是否正常渲染。`,
  ``,
  `## 回答`,
  answer,
  ``,
].join('\n'), 'utf8')
console.log(`[selftest] 报告 OK: ${reportPath}`)
console.log('[selftest] PASS — 截图 + VLM + 报告全链路通过')
