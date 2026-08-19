/**
 * @dsh-external/dsh-vqa — 用多模态模型（MiMo v2.5 / 任意 OpenAI 兼容端点）检查项目效果。
 *
 * 能力层：
 *   1. vqa_check      — 对图片/截图（本地路径、http(s) URL、data URL）做视觉问答检查，
 *                       调用配置的多模态端点回答，报告 Markdown 落盘（默认 ~/.dsh/dsh-vqa/reports/）。
 *   2. vqa_screenshot — 无头 Chrome 截图（URL 或本地 HTML/文件路径 → PNG），供 vqa_check 检查网页/项目界面效果。
 *   3. vqa_history    — 列出历史检查报告（限制条数/按时间倒序）。
 *   4. vqa_compare    — 两张图片对比检查（同一次 VLM 调用，多图输入）。
 *
 * 配置（Settings → dsh-vqa）：baseURL / apiKey / model / maxTokens / timeoutMs /
 * maxImageBytes / chromePath / reportsDir / screenshotsDir。apiKey 为 secret 角色，
 * 仅存本机 dsh 设置（settings 服务），绝不写入项目文件夹。
 *
 * 规范：资源注册挂 ctx.effect（热重载/卸载自动清理）；VLM 请求可被 exec.signal 取消。
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'

export const name = '@dsh-external/dsh-vqa'
export const inject = ['tools', 'settings', 'systemPrompt']

// ── 配置 ────────────────────────────────────────────────────
export const DEFAULT_BASE_URL = 'https://api.mimo.mi.com/v1'
export const DEFAULT_MODEL = 'XiaomiMiMo/MiMo-V2.5'

export const Config = z.object({
  baseURL: z.string().default(DEFAULT_BASE_URL)
    .description('OpenAI 兼容多模态端点 base URL（…/chat/completions 自动拼接）。MiMo 官方：https://api.mimo.mi.com/v1；DeepInfra：https://api.deepinfra.com/v1/openai；本地 Ollama：http://localhost:11434/v1'),
  apiKey: z.string().role('secret').default('')
    .description('API key；仅存本机 dsh 设置。留空时回退环境变量 DSH_VQA_API_KEY / MIMO_API_KEY / DEEPINFRA_API_KEY；本地无鉴权端点可留空'),
  model: z.string().default(DEFAULT_MODEL)
    .description('多模态模型 id。MiMo v2.5：XiaomiMiMo/MiMo-V2.5（DeepInfra）；也可用 qwen3-vl 等任意 OpenAI 兼容视觉模型'),
  maxTokens: z.number().step(1).min(1).max(32_768).default(2048),
  timeoutMs: z.number().step(1).min(1_000).max(300_000).default(60_000),
  maxImageBytes: z.number().step(1).min(1).default(10 * 1024 * 1024),
  chromePath: z.string().default('')
    .description('Chrome/Chromium 可执行文件路径；留空自动探测常见安装位置'),
  reportsDir: z.string().default('')
    .description('检查报告落盘目录；留空 = ~/.dsh/dsh-vqa/reports'),
  screenshotsDir: z.string().default('')
    .description('截图输出目录；留空 = ~/.dsh/dsh-vqa/screenshots'),
})

export interface VqaConfig {
  baseURL: string
  apiKey: string
  model: string
  maxTokens: number
  timeoutMs: number
  maxImageBytes: number
  chromePath: string
  reportsDir: string
  screenshotsDir: string
}

// ── 内部状态：热配置 ───────────────────────────────────────
const NS = 'dsh-vqa'
let liveConfig: () => Partial<VqaConfig> = () => ({})

function baseDir(): string {
  return path.join(os.homedir(), '.dsh', 'dsh-vqa')
}

const TEXT_OUTPUT = {
  schema: { type: 'string' as const },
  render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: String(value) }],
}

// 密钥解析：每次调用实时计算（设置保存后无需重启即生效）。
function resolveApiKey(cfg: Partial<VqaConfig>): string {
  const key = (cfg.apiKey ?? '').trim()
  if (key !== '') return key
  const baseURL = cfg.baseURL ?? DEFAULT_BASE_URL
  const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(baseURL)
  const envKey = process.env.DSH_VQA_API_KEY ?? process.env.MIMO_API_KEY ?? process.env.DEEPINFRA_API_KEY ?? ''
  if (envKey !== '') return envKey
  if (isLocal) return ''
  throw new Error('vqa: 未配置 API key。请在 DSH 设置 → dsh-vqa 填写 apiKey（或导出 DSH_VQA_API_KEY / MIMO_API_KEY）。')
}

// ── 图片 → data URL ─────────────────────────────────────────
const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp',
  gif: 'image/gif', bmp: 'image/bmp', tif: 'image/tiff', tiff: 'image/tiff',
  heic: 'image/heic',
}

async function toImageUrl(source: string, maxImageBytes: number): Promise<string> {
  const s = String(source).trim()
  if (s === '') throw new Error('图片 source 为空')
  if (/^https?:\/\//i.test(s) || /^data:/.test(s)) return s
  // 本地文件 → base64 data URL
  let bytes: Buffer
  try {
    bytes = await fs.readFile(s)
  } catch {
    throw new Error(`无法读取图片文件：${s}`)
  }
  if (bytes.length > maxImageBytes) {
    throw new Error(`图片 ${bytes.length} 字节超过 ${maxImageBytes} 字节上限（可在设置中调大 maxImageBytes）`)
  }
  const ext = path.extname(s).slice(1).toLowerCase()
  const mime = MIME_BY_EXT[ext] ?? 'image/png'
  return `data:${mime};base64,${bytes.toString('base64')}`
}

// ── VLM 调用（多图，OpenAI 兼容）───────────────────────────
export interface VisionRequest {
  baseURL: string
  apiKey: string
  model: string
  images: string[] // 已转为 data/http/data URL 的图片
  question: string
  maxTokens: number
  timeoutMs: number
  signal?: AbortSignal
}

export async function visionChat(req: VisionRequest): Promise<string> {
  const { baseURL, apiKey, model, images, question, maxTokens, timeoutMs, signal } = req
  const content: Array<Record<string, unknown>> = []
  for (const url of images) {
    content.push({ type: 'image_url', image_url: { url } })
  }
  content.push({ type: 'text', text: question })
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error(`vqa: 请求超时（${timeoutMs}ms）`)), timeoutMs)
  const onOuterAbort = () => controller.abort(signal?.reason)
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason)
    else signal.addEventListener('abort', onOuterAbort, { once: true })
  }
  try {
    const res = await fetch(`${baseURL.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(apiKey !== '' ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content }],
        max_tokens: maxTokens,
        temperature: 0.2,
      }),
      signal: controller.signal,
    })
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      throw new Error(`vqa: HTTP ${res.status}${body ? ` — ${body.slice(0, 400)}` : ''}`)
    }
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>
    }
    const text = data?.choices?.[0]?.message?.content ?? ''
    if (String(text).trim() === '') throw new Error('vqa: 端点返回空内容')
    return stripThink(String(text))
  } finally {
    clearTimeout(timer)
    if (signal) signal.removeEventListener('abort', onOuterAbort)
  }
}

/** 去掉 思考/引用 前缀（常见于推理型多模态模型），保留正文。 */
export function stripThink(text: string): string {
  let t = String(text ?? '')
  const think = /^[\s\u3000]*<(?:thinking|reasoning|thought)[^>]*>[\s\S]*?<\/(?:thinking|reasoning|thought)>/i
  t = t.replace(think, '').trim()
  if (t.startsWith('```')) {
    const m = t.match(/^```[^\n]*\n([\s\S]*?)(?:```)?$/)
    if (m && m[1]) t = m[1].trim()
  }
  return t
}

// ── Chrome 无头截图 ─────────────────────────────────────────
const CHROME_CANDIDATES = [
  process.env.CHROME_PATH ?? '',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter((p) => p !== '') // await fs.access 检查

async function resolveChrome(cfg: Partial<VqaConfig>): Promise<string> {
  const overrides = [(cfg.chromePath ?? '').trim(), ...CHROME_CANDIDATES]
  for (const c of overrides) {
    if (c === '') continue
    try {
      await fs.access(c)
      return c
    } catch {
      /* 尝试下一个 */
    }
  }
  throw new Error('vqa: 未找到 Chrome/Chromium。请在设置中填写 chromePath（例如 C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe）')
}

export interface ScreenshotOptions {
  width: number
  height: number
  timeoutMs: number
  target: string // URL 或本地文件路径
  output: string
  loadDelayMs: number
}

export async function captureScreenshot(chrome: string, opts: ScreenshotOptions): Promise<void> {
  const { target, output, width, height, timeoutMs, loadDelayMs } = opts
  await fs.mkdir(path.dirname(output), { recursive: true })
  // 页面地址：http(s)/data 直通；否则视为本地文件 → file:// URL
  let url = target
  if (!/^(https?:\/\/|data:|file:\/\/)/i.test(target)) {
    const abs = path.resolve(target)
    const drive = abs.replace(/\\/g, '/').replace(/^([A-Za-z]):/, '$1:')
    url = 'file:///' + drive.replace(/^\/+/, '')
  }
  // 独立 user-data-dir：避免与运行中的 Chrome 会话冲突（--headless=new 仍可能抢占现有进程）
  const userDataDir = path.join(os.tmpdir(), `dsh-vqa-chrome-${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
  await fs.mkdir(userDataDir, { recursive: true })
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--hide-scrollbars',
    `--user-data-dir=${userDataDir}`,
    `--window-size=${width},${height}`,
    `--screenshot=${output}`,
  ]
  if (loadDelayMs > 0) args.push(`--virtual-time-budget=${loadDelayMs}`)
  args.push(url)

  const result = await new Promise<{ code: number | null; error?: string }>((resolve, reject) => {
    const child = spawn(chrome, args, { stdio: 'ignore', windowsHide: true })
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* 忽略 */ }
      reject(new Error(`vqa: Chrome 截图超时（${timeoutMs}ms）`))
    }, timeoutMs)
    child.on('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(timer)
      reject(new Error(`vqa: 无法启动 Chrome（${chrome}）：${e.message}`))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code })
    })
  })
  // 清理临时 profile
  await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {})
  if (result.error) throw new Error(result.error)
  try {
    const stat = await fs.stat(output)
    if (stat.size === 0) throw new Error('截图文件为空')
  } catch {
    throw new Error(`vqa: Chrome 未生成截图（exit ${result.code ?? '?'}，输出 ${output} 缺失或为空）。地址：${url}`)
  }
}

// ── 报告落盘 ───────────────────────────────────────────────
function reportsDir(cfg: Partial<VqaConfig>): string {
  return (cfg.reportsDir ?? '').trim() !== '' ? (cfg.reportsDir as string).trim() : path.join(baseDir(), 'reports')
}

function screenshotsDir(cfg: Partial<VqaConfig>): string {
  return (cfg.screenshotsDir ?? '').trim() !== '' ? (cfg.screenshotsDir as string).trim() : path.join(baseDir(), 'screenshots')
}

function stamp(): string {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

async function writeReport(cfg: Partial<VqaConfig>, data: {
  kind: string
  question: string
  answer: string
  images: string[]
  extra?: Record<string, unknown>
}): Promise<string> {
  const dir = reportsDir(cfg)
  await fs.mkdir(dir, { recursive: true })
  const safeKind = data.kind.replace(/[^a-z0-9_-]/gi, '-')
  const file = path.join(dir, `vqa-${safeKind}-${stamp()}.md`)
  const model = cfg.model ?? DEFAULT_MODEL
  const baseURL = cfg.baseURL ?? DEFAULT_BASE_URL
  const lines = [
    `# VQA 检查报告（${data.kind}）`,
    '',
    `- 时间：${new Date().toLocaleString('zh-CN')}`,
    `- 模型：${model}（${baseURL}）`,
    `- 问题：${data.question}`,
    `- 图片：${data.images.length} 张`,
  ]
  for (const img of data.images) lines.push(`  - ${img}`)
  if (data.extra) {
    for (const [k, v] of Object.entries(data.extra)) {
      lines.push(`- ${k}：${String(v)}`)
    }
  }
  lines.push('', '---', '', '## 检查结论', '', data.answer, '')
  await fs.writeFile(file, lines.join('\n'), 'utf8')
  return file
}

async function listReports(cfg: Partial<VqaConfig>, limit: number): Promise<Array<{ file: string; name: string; size: number; mtime: string }>> {
  const dir = reportsDir(cfg)
  let entries: string[]
  try {
    entries = await fs.readdir(dir)
  } catch {
    return []
  }
  const reports: Array<{ file: string; name: string; size: number; mtime: string }> = []
  for (const e of entries) {
    if (!e.endsWith('.md')) continue
    const full = path.join(dir, e)
    try {
      const st = await fs.stat(full)
      reports.push({ file: full, name: e, size: st.size, mtime: new Date(st.mtimeMs).toLocaleString('zh-CN') })
    } catch {
      /* 跳过损坏项 */
    }
  }
  reports.sort((a, b) => (a.name < b.name ? 1 : -1))
  return reports.slice(0, Math.max(1, Math.min(limit, 100)))
}

// ── 系统提示 ───────────────────────────────────────────────
const PROMPT_TEXT = `## VQA 项目效果检查（vqa_*）
项目验收/效果检查场景（网页截图、UI 布局、图表、渲染结果、设计稿 vs 实现）优先调用 vqa 工具：
- vqa_check：对图片或截图提问（节点路径、URL、data URL），返回多模态模型的分析结论，报告自动落盘。
- vqa_screenshot：用无头 Chrome 把 URL 或本地 HTML 截成 PNG（配合 vqa_check 检查网页/项目界面）。
- vqa_compare：两张图片对比差异（如 设计稿 vs 实现、修改前后）。
- vqa_history：列出历史检查报告路径。
偏好：一次检查只发一个聚焦问题；需要多角度时分别调用并合并结论。`

// ── 插件装配 ───────────────────────────────────────────────
export function apply(ctx: any, config: Partial<VqaConfig>): void {
  liveConfig = () => config || {}
  // settings 服务已在 inject 声明；存储的 dsh-vqa 配置节非法时降级为组合配置继续运行
  try {
    const scope = ctx.settings.register(NS, Config, { base: config || {} })
    liveConfig = () => scope.get() || {}
    scope.watch(() => {
      const cfg = liveConfig() || {}
      console.log('[dsh-vqa] settings updated: ' + JSON.stringify({ baseURL: cfg.baseURL, model: cfg.model, apiKey: cfg.apiKey ? '***' : '' }))
    })
  } catch (error: any) {
    console.warn('[dsh-vqa] settings section unavailable; falling back to composition config: ' + ((error && error.message) || error))
  }
  const current = (): Partial<VqaConfig> => {
    const cfg = liveConfig() || {}
    return {
      baseURL: cfg.baseURL ?? DEFAULT_BASE_URL,
      apiKey: cfg.apiKey ?? '',
      model: cfg.model ?? DEFAULT_MODEL,
      maxTokens: cfg.maxTokens ?? 2048,
      timeoutMs: cfg.timeoutMs ?? 60_000,
      maxImageBytes: cfg.maxImageBytes ?? 10 * 1024 * 1024,
      chromePath: cfg.chromePath ?? '',
      reportsDir: cfg.reportsDir ?? '',
      screenshotsDir: cfg.screenshotsDir ?? '',
    }
  }

  // vqa_check：图片/截图视觉问答
  ctx.effect(
    () => ctx.tools.register(defineTool({
      name: 'vqa_check',
      description: '用多模态模型（MiMo v2.5 / 任意 OpenAI 兼容端点）对图片做视觉问答检查（UI 效果、图表、渲染结果、对比设计稿等）。返回模型分析结论；报告 Markdown 自动落盘 ~/.dsh/dsh-vqa/reports/。图片支持本地路径、http(s) URL、data URL。',
      parameters: {
        images: { type: 'array', required: true, description: '图片 source 列表（本地路径 / http(s) URL / data URL），1 张或多张' },
        question: { type: 'string', required: true, description: '要对图片问的具体问题（聚焦、可验收），如「布局是否对齐？列出所有可见文字」' },
        save: { type: 'boolean', description: '是否落盘报告（默认 true）' },
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => true,
      async execute(args: { images: string[]; question: string; save?: boolean }, exec: any) {
        const cfg = current()
        const images = Array.isArray(args.images) ? args.images.map((s) => String(s)) : []
        if (images.length === 0) throw new Error('vqa_check: images 至少 1 张')
        const question = String(args.question ?? '').trim()
        if (question === '') throw new Error('vqa_check: question 必填（聚焦、可验收的问题）')
        const maxBytes = cfg.maxImageBytes ?? 10 * 1024 * 1024
        const urls: string[] = []
        for (const src of images) {
          urls.push(await toImageUrl(src, maxBytes))
        }
        const answer = await visionChat({
          baseURL: cfg.baseURL ?? DEFAULT_BASE_URL,
          apiKey: resolveApiKey(cfg),
          model: cfg.model ?? DEFAULT_MODEL,
          images: urls,
          question,
          maxTokens: cfg.maxTokens ?? 2048,
          timeoutMs: cfg.timeoutMs ?? 60_000,
          signal: exec?.signal,
        })
        const save = args.save !== false
        if (!save) return answer
        const file = await writeReport(cfg, { kind: 'check', question, answer, images })
        return `【vqa_check 完成】\n\n${answer}\n\n📄 报告已落盘：${file}`
      },
    })),
    '@dsh-external/dsh-vqa: vqa_check',
  )

  // vqa_screenshot：无头 Chrome 截图
  ctx.effect(
    () => ctx.tools.register(defineTool({
      name: 'vqa_screenshot',
      description: '用无头 Chrome 把 URL 或本地 HTML/文件路径截成 PNG 截图（供 vqa_check 检查网页/项目界面效果）。返回截图路径。',
      parameters: {
        target: { type: 'string', required: true, description: '要截图的地址：http(s) URL、本地 HTML/文件绝对路径' },
        output: { type: 'string', description: '截图输出路径（必须是 .png；缺省自动生成到 ~/.dsh/dsh-vqa/screenshots/）' },
        width: { type: 'number', description: '视口宽度（缺省 1280）' },
        height: { type: 'number', description: '视口高度（缺省 800）' },
        loadDelayMs: { type: 'number', description: '页面加载后等待毫秒（缺省 1500，SPA/异步渲染酌情加大）' },
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => true,
      async execute(args: { target: string; output?: string; width?: number; height?: number; loadDelayMs?: number }, exec: any) {
        const cfg = current()
        const target = String(args.target ?? '').trim()
        if (target === '') throw new Error('vqa_screenshot: target 必填')
        const out = String(args.output ?? '').trim() !== ''
          ? (args.output as string).trim()
          : path.join(screenshotsDir(cfg), `shot-${stamp()}.png`)
        if (!/\.png$/i.test(out)) {
          throw new Error(`vqa_screenshot: output 必须是 .png 路径（当前 ${out}）`)
        }
        const chrome = await resolveChrome(cfg)
        await captureScreenshot(chrome, {
          target,
          output: out,
          width: Math.min(Math.max(args.width ?? 1280, 320), 4096),
          height: Math.min(Math.max(args.height ?? 800, 240), 4096),
          loadDelayMs: Math.min(Math.max(args.loadDelayMs ?? 1500, 0), 60000),
          timeoutMs: (cfg.timeoutMs ?? 60_000) + 30_000,
        })
        return `【vqa_screenshot 完成】\n截图已保存：${out}\n（可用 vqa_check 检查：vqa_check images=["${out.replace(/\\/g, '/')}"]）`
      },
    })),
    '@dsh-external/dsh-vqa: vqa_screenshot',
  )

  // vqa_history：列出报告
  ctx.effect(
    () => ctx.tools.register(defineTool({
      name: 'vqa_history',
      description: '列出 dsh-vqa 历史检查报告（Markdown，~/.dsh/dsh-vqa/reports/）',
      parameters: {
        limit: { type: 'number', description: '最多列出条数（缺省 10，上限 100）' },
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => true,
      async execute(args: { limit?: number }) {
        const cfg = current()
        const items = await listReports(cfg, args.limit ?? 10)
        if (items.length === 0) return '（暂无 vqa 检查报告）'
        const lines = items.map((r) => `- ${r.name}（${r.size} B，${r.mtime}）\n  ${r.file}`)
        return `共 ${items.length} 份报告（最近在前）：\n${lines.join('\n')}`
      },
    })),
    '@dsh-external/dsh-vqa: vqa_history',
  )

  // vqa_compare：双图对比
  ctx.effect(
    () => ctx.tools.register(defineTool({
      name: 'vqa_compare',
      description: '用多模态模型对两张图片做对比检查（同一请求内多图输入），如 设计稿 vs 实现、修改前后、左右视图。报告自动落盘。',
      parameters: {
        image_a: { type: 'string', required: true, description: '图片 A：本地路径 / http(s) URL / data URL' },
        image_b: { type: 'string', required: true, description: '图片 B（与 A 对比的对象）' },
        question: { type: 'string', description: '对比问题（缺省：找出两张图片的差异与各自特点）' },
        save: { type: 'boolean', description: '是否落盘报告（默认 true）' },
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => true,
      async execute(args: { image_a: string; image_b: string; question?: string; save?: boolean }, exec: any) {
        const cfg = current()
        const a = String(args.image_a ?? '').trim()
        const b = String(args.image_b ?? '').trim()
        if (a === '' || b === '') throw new Error('vqa_compare: image_a / image_b 均必填')
        const question = String(args.question ?? '').trim() !== ''
          ? (args.question as string).trim()
          : '请对比这两张图片：列出主要差异（布局、内容、颜色、视觉元素），并分别描述各自特点。'
        const maxBytes = cfg.maxImageBytes ?? 10 * 1024 * 1024
        const urls = [await toImageUrl(a, maxBytes), await toImageUrl(b, maxBytes)]
        const answer = await visionChat({
          baseURL: cfg.baseURL ?? DEFAULT_BASE_URL,
          apiKey: resolveApiKey(cfg),
          model: cfg.model ?? DEFAULT_MODEL,
          images: urls,
          question,
          maxTokens: cfg.maxTokens ?? 2048,
          timeoutMs: cfg.timeoutMs ?? 60_000,
          signal: exec?.signal,
        })
        const save = args.save !== false
        if (!save) return answer
        const file = await writeReport(cfg, { kind: 'compare', question, answer, images: [a, b] })
        return `【vqa_compare 完成】\n\n${answer}\n\n📄 报告已落盘：${file}`
      },
    })),
    '@dsh-external/dsh-vqa: vqa_compare',
  )

  // 系统提示：告知模型 vqa 工具适用场景
  ctx.effect(
    () => ctx.systemPrompt.section({
      name: 'tool:dsh-vqa',
      order: 117,
      text: PROMPT_TEXT,
    }),
    '@dsh-external/dsh-vqa: system prompt',
  )
}