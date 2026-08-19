// dsh-vqa 补充自检：compare（双图）+ history 列表
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const lib = await import(pathToFileURL(path.join(__dirname, '..', 'lib', 'index.js')).href)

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

// ── compare：同一截图 vs 自身（应回答"基本一致"） ──
const shotPath = path.join(__dirname, 'shot.png')
const bytes = await fs.readFile(shotPath)
const dataUrl = `data:image/png;base64,${bytes.toString('base64')}`
console.log('[selftest2] compare 双图问答…')
const answer = await lib.visionChat({
  baseURL: cfg.baseURL,
  apiKey: cfg.apiKey || '',
  model: cfg.model,
  images: [dataUrl, dataUrl],
  question: '对比这两张图片，列出差异。',
  maxTokens: 512,
  timeoutMs: 60000,
})
console.log('[selftest2] compare 回答:\n' + answer.slice(0, 300))

// ── history：列出报告目录 ──
const reportsDir = path.join(os.homedir(), '.dsh', 'dsh-vqa', 'reports')
const files = (await fs.readdir(reportsDir)).filter(f => f.endsWith('.md')).sort().reverse()
console.log(`[selftest2] history: ${files.length} 份报告`)
for (const f of files.slice(0, 5)) console.log('  - ' + f)
console.log('[selftest2] PASS')
