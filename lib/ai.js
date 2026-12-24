import { logStep } from './log.js'
import { httpBytes } from './http.js'
import { sniffImageType } from './images.js'

/** 宿主注入的 LLM 能力（ctx.llm + ctx.agentDefaultModel + ctx.attachments） */
let holder = { llm: null, defaultModel: null, attachments: null }

export function setAiContext({ llm, defaultModel, attachments } = {}) {
  holder = { llm: llm || null, defaultModel: defaultModel || null, attachments: attachments || null }
}

/* ---------------- 图片题：识别题干里的图片 ---------------- */

const IMG_TAG = /\[\[IMG:([^\]]+)\]\]/g

/** 取一道题里所有图片 URL（题干 + 选项），附带「题干/选项 X」的位置说明 */
export function imageUrlsOf(p) {
  const out = []
  const seen = new Set()
  const push = (text, where) => {
    let m
    IMG_TAG.lastIndex = 0
    while ((m = IMG_TAG.exec(String(text || '')))) {
      const u = m[1].trim()
      if (!/^https?:\/\//i.test(u) || seen.has(u)) continue
      seen.add(u)
      out.push({ url: u, where })
    }
  }
  push(p.body, '题干')
  for (const o of p.options || []) push(o.value, `选项 ${o.key}`)
  return out
}

/** 纯图题：去掉图片占位、填空占位和空白之后，题干没有任何文字 */
export function isImageOnlyProblem(p) {
  const text = String(p.body || '')
    .replace(IMG_TAG, '')
    .replace(/\[\[BLANK\]\]/g, '')
    .replace(/\s+/g, '')
  return text.length === 0 && imageUrlsOf(p).length > 0
}

/** 下载一张题目图片 → 存进宿主附件库 → 拿 attachment ref（供 image 内容块引用） */
async function attachOneImage(url, label, opts = {}) {
  const maxBytes = Number(opts.maxBytes) || 6 * 1024 * 1024
  const r = await httpBytes(null, url, { allowAnyHttps: true, timeoutMs: opts.timeoutMs || 20000 })
  if (r.status !== 200) throw new Error(`图片下载 HTTP ${r.status}`)
  const buf = r.buffer
  if (!buf || buf.length < 200) throw new Error('图片太小，可能是占位图')
  if (buf.length > maxBytes) throw new Error(`图片太大（${buf.length} 字节）`)
  const kind = sniffImageType(buf)
  if (!kind) throw new Error(`不是可识别的图片（${r.contentType || 'unknown'}）`)
  if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(kind)) {
    throw new Error(`图片格式不支持看图（${kind}）`)
  }
  if (!holder.attachments || typeof holder.attachments.saveImages !== 'function') {
    throw new Error('附件服务不可用（插件没拿到 ctx.attachments），无法把图片交给模型')
  }
  const [ref] = await holder.attachments.saveImages([
    { data: new Uint8Array(buf), mediaType: kind, name: String(label || 'question').slice(0, 80) },
  ])
  if (!ref) throw new Error('附件服务没有返回图片引用')
  return ref
}

/**
 * 把题目里的图片收成 image 内容块。
 * 所有带图的题都附图（纯图题必需，带选项图/题干插图的题也需要看图）。
 * 返回 { blocks: [{ n, i, where, ref }], count, failed: [{n, where, error}], onlyImage: [题号...] }
 */
export async function collectQuestionImages(ex, opts = {}) {
  const maxImages = Number(opts.maxImages) || 10
  const blocks = []
  const failed = []
  const onlyImage = []
  let count = 0
  for (const p of ex.problems || []) {
    const urls = imageUrlsOf(p)
    if (!urls.length) continue
    if (isImageOnlyProblem(p)) onlyImage.push(p.n)
    for (const u of urls) {
      if (count >= maxImages) {
        failed.push({ n: p.n, where: u.where, error: `超过本次最多 ${maxImages} 张图的上限` })
        continue
      }
      try {
        const ref = await attachOneImage(u.url, `q${p.n}-${u.where}`, opts)
        blocks.push({ n: p.n, i: blocks.filter((b) => b.n === p.n).length + 1, where: u.where, ref })
        count++
      } catch (e) {
        failed.push({ n: p.n, where: u.where, error: String(e?.message || e).slice(0, 160) })
      }
    }
  }
  return { blocks, count, failed, onlyImage }
}

/** 选一个能看图的模型路由：优先默认模型，不行就在所有 provider 里找声明 image 输入的 */
async function resolveVisionRoute() {
  const { llm, defaultModel } = holder
  if (!llm) throw new Error('LLM 服务不可用（插件没拿到 ctx.llm）')
  const sel = defaultModel && typeof defaultModel.currentSelection === 'function' ? defaultModel.currentSelection() : null
  if (!sel || !sel.provider || !sel.model) throw new Error('没有可用的默认模型（ctx.agentDefaultModel）')

  const supportsImage = async (provider, model) => {
    if (typeof llm.resolveModelInfo !== 'function') return false
    try {
      const info = await llm.resolveModelInfo(provider, model)
      return Array.isArray(info?.inputModalities) && info.inputModalities.includes('image')
    } catch {
      return false
    }
  }

  if (await supportsImage(sel.provider, sel.model)) return sel

  // 默认模型不看图：翻一遍所有 provider 的模型目录，挑一个声明了 image 的
  try {
    const providers = typeof llm.listProviders === 'function' ? llm.listProviders() : []
    for (const prov of providers || []) {
      const models = typeof llm.listModels === 'function' ? await llm.listModels(prov.id ?? prov.provider ?? prov) : []
      for (const m of models || []) {
        const id = m.id ?? m.model ?? m.value
        if (!id) continue
        if (await supportsImage(prov.id ?? prov.provider ?? prov, id)) {
          logStep('ai', `默认模型不看图，改用支持图片输入的模型：${prov.id ?? prov}/${id}`)
          return { provider: prov.id ?? prov.provider ?? prov, model: id, reasoningEffort: sel.reasoningEffort }
        }
      }
    }
  } catch {}
  throw new Error('当前默认模型不支持图片输入，且没找到声明了 image 输入的模型；图片题无法识别')
}

export function aiAvailable() {
  return !!(holder.llm && holder.defaultModel)
}

/** 题型分类：fill 填空 / judge 判断 / multi 多选 / essay 主观短答 / single 单选 */
export function kindOf(p) {
  const s = `${p.type || ''} ${p.typeText || ''}`
  if (/FillBlank|填空|Blank/i.test(s)) return 'fill'
  if (/Judg|判断/i.test(s)) return 'judge'
  if (/Multiple|多选/i.test(s)) return 'multi'
  if (/ShortAnswer|主观|简答|问答|论述|计算|解答|证明|程序|实验|设计/i.test(s)) return 'essay'
  return 'single'
}

/** 判断这道主观题是不是「要配图」的题 */
export function looksLikeImageTask(p) {
  const t = `${p.body || ''}\n${p.typeText || ''}`
  return /配图|附图|插图|找图|画一?幅|上传.{0,4}(?:图片|图)|贴.{0,4}图|附上.{0,6}图|图片/.test(t)
}

export function buildPrompt(ex, opts = {}) {
  const lines = []
  lines.push('你是一位严谨的答题助手。请认真作答下面这份作业。')
  lines.push('先逐题在心里推理，再把简要推理写进 reasoning；只输出一个 JSON 对象，不要输出任何解释、前后缀或 markdown 代码块。')
  lines.push('JSON 结构：')
  lines.push('{"reasoning":{"题号":"一两句推理"},"answers":{"题号":"答案"},"images":{"题号":"图片搜索关键词"}}')
  lines.push('answers 的规则：')
  lines.push('- 单选题：只写选项字母，如 "A"')
  lines.push('- 多选题：选项字母连写，如 "AC"')
  lines.push('- 判断题：只写 true 或 false')
  lines.push('- 填空题：字符串数组，按空顺序，如 ["答案1","答案2"]')
  lines.push('- 主观题（简答/论述/计算/编程）：写成完整、可直接提交的中文作答，逻辑清楚、要点齐全、篇幅按题目要求')
  lines.push('images 的规则：')
  lines.push('- 只有题目明确要求「配图 / 附图 / 上传图片 / 找一张图 / 画一幅」时才给，值是一个最适合用来搜图的短关键词（中英文皆可，如 "康定斯基 构成第八号"）')
  lines.push('- 不需要配图的题目不要出现在 images 里；不要编造图片 URL')
  if (opts.photoNote) {
    lines.push('关于题目图片：')
    lines.push('- 这份作业有些题目（或选项）的题干是图片，随消息附上了这些图片，请直接看图读题，不要因为题干是空的就跳过这道题')
    lines.push(`- ${opts.photoNote}`)
  }
  lines.push('')
  lines.push(`作业：${ex.title || ''}`)
  for (const p of ex.problems || []) {
    const kind = kindOf(p)
    lines.push(`第 ${p.n} 题（${p.typeText || p.type || ''}${p.score != null ? `，${p.score} 分` : ''}）：`)
    const body = String(p.body || '')
    if (opts.imageQ?.has(p.n) && isImageOnlyProblem(p)) lines.push('（题干是图片，见随消息附上的「第 ' + p.n + ' 题 图片」）')
    else if (body) lines.push(body)
    if (p.options && p.options.length) {
      for (const o of p.options) lines.push(`${o.key}. ${o.value}`)
    }
    if (kind === 'fill') {
      const n = (p.body || '').match(/\[\[BLANK\]\]/g)?.length || 0
      if (n) lines.push(`这道题有 ${n} 个空，请按顺序给出 ${n} 个答案。`)
    }
    if (kind === 'essay') lines.push('（主观题：写成完整答案）')
    lines.push('')
  }
  return lines.join('\n')
}

function stripFence(text) {
  let s = String(text || '').trim()
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '')
  return s
}

/** 从模型输出里抠出 JSON 并归一化成 {answers, images} */
export function parseAnswerJson(text, ex) {
  let s = stripFence(text)
  const start = s.indexOf('{')
  const end = s.lastIndexOf('}')
  if (start >= 0 && end > start) s = s.slice(start, end + 1)
  let obj
  try {
    obj = JSON.parse(s)
  } catch {
    throw new Error('AI 返回的不是合法 JSON')
  }
  const answersIn =
    obj && typeof obj === 'object' && obj.answers && typeof obj.answers === 'object' && !Array.isArray(obj.answers)
      ? obj.answers
      : obj
  const imagesIn =
    obj && typeof obj === 'object' && obj.images && typeof obj.images === 'object' && !Array.isArray(obj.images)
      ? obj.images
      : {}
  const out = {}
  const images = {}
  for (const p of ex.problems || []) {
    const kind = kindOf(p)
    const v = answersIn[String(p.n)]
    if (v != null) {
      if (kind === 'fill') {
        out[String(p.n)] = Array.isArray(v) ? v.map((x) => String(x)) : [String(v)]
      } else if (kind === 'judge') {
        const t = String(v).trim().toLowerCase()
        out[String(p.n)] = /^(true|t|对|正确|√|是|1)$/.test(t) ? 'true' : 'false'
      } else if (kind === 'essay') {
        out[String(p.n)] = String(v).trim()
      } else {
        out[String(p.n)] = Array.isArray(v) ? v.join('') : String(v).trim().toUpperCase()
      }
    }
    const q = imagesIn[String(p.n)]
    if (q != null && String(q).trim()) images[String(p.n)] = String(q).trim()
  }
  return { answers: out, images }
}

/** 跑一次流式调用；images=[{n,i,where,ref}] 时附在同一个 user 消息里 */
async function callModel({ prompt, system, maxTokens, temperature, images }) {
  const { llm } = holder
  if (!llm) throw new Error('LLM 服务不可用（插件没拿到 ctx.llm）')
  const sel = images && images.length ? await resolveVisionRoute() : requireRoute(holder)
  if (!sel || !sel.provider || !sel.model) throw new Error('没有可用的默认模型（ctx.agentDefaultModel）')

  const content = [{ type: 'text', text: prompt }]
  for (const img of images || []) {
    content.push({ type: 'text', text: `【第 ${img.n} 题 图片 ${img.i}（${img.where}）】` })
    content.push({ type: 'image', attachment: img.ref })
  }

  const stream = llm.stream({
    provider: sel.provider,
    model: sel.model,
    reasoningEffort: sel.reasoningEffort,
    system,
    messages: [{ role: 'user', content }],
    temperature,
    maxTokens,
  })

  let text = ''
  for await (const chunk of stream) {
    if (chunk.type === 'text-delta') text += chunk.text
    else if (chunk.type === 'finish' && chunk.reason && chunk.reason.kind === 'error') {
      throw new Error('模型调用失败：' + (chunk.reason.failure?.message || '未知'))
    }
  }
  return text
}

function requireRoute(h) {
  const sel = h.defaultModel && typeof h.defaultModel.currentSelection === 'function' ? h.defaultModel.currentSelection() : null
  if (!sel || !sel.provider || !sel.model) throw new Error('没有可用的默认模型（ctx.agentDefaultModel）')
  return sel
}

/**
 * 用 DSH 的默认模型给一份作业生成答案。
 * 返回 { answers, images, text }；answers 写进答案文件的 answers，images 是 AI 给的找图关键词。
 * opts.images：可选，已经收集好的图片块（{n,i,where,ref}）。有纯图题时自动收集。
 */
export async function generateAnswers(ex, opts = {}) {
  let imgs = opts.imageBlocks || []
  let imageFailed = []
  let onlyImage = []
  let imagesUsed = 0

  if (!imgs.length && opts.withQuestionImages !== false) {
    const collected = await collectQuestionImages(ex, opts)
    imgs = collected.blocks
    imageFailed = collected.failed
    onlyImage = collected.onlyImage
    imagesUsed = collected.count
    if (imagesFailedNote(imageFailed, onlyImage)) logStep('ai', imagesFailedNote(imageFailed, onlyImage), {})
  }

  const note = imgs.length
    ? `本次随消息附了 ${imgs.length} 张题目图片，每张图前面有一行「【第 N 题 图片 i（位置）】」标注它属于哪道题/哪个选项。`
    : ''
  const prompt = buildPrompt(ex, { photoNote: note, imageQ: new Set(imgs.map((b) => b.n)) })
  const system = '你是严谨的答题助手，只输出 JSON。先在 reasoning 里推理，再给答案，不确定时也要给出最合理的答案。'
  const maxTokens = opts.maxTokens || 8192
  let text = await callModel({ prompt, system, maxTokens, temperature: opts.temperature ?? 0, images: imgs })

  let parsed
  try {
    parsed = parseAnswerJson(text, ex)
  } catch {
    // 一次重试：让模型只输出 JSON
    text = await callModel({
      prompt: `${prompt}\n\n注意：你刚才的输出不是合法 JSON。现在只输出一个 JSON 对象，不要任何其它文字。`,
      system,
      maxTokens,
      temperature: 0,
      images: imgs,
    })
    parsed = parseAnswerJson(text, ex)
  }
  const answers = parsed.answers || {}
  const images = parsed.images || {}

  // 主观题如果题目明显要配图但 AI 没给关键词，用题干里的关键词兜底
  for (const p of ex.problems || []) {
    if (kindOf(p) !== 'essay') continue
    if (images[String(p.n)]) continue
    if (looksLikeImageTask(p)) {
      const q = (p.body || '').replace(/\[\[IMG:[^\]]+\]\]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60)
      if (q) images[String(p.n)] = q
    }
  }

  if (!Object.keys(answers).length) throw new Error('AI 没有给出可解析的答案')
  return { answers, images, text, imagesUsed, imageFailed, onlyImage }
}

function imagesFailedNote(failed, onlyImage) {
  const parts = []
  if (onlyImage && onlyImage.length) parts.push(`纯图题 第 ${onlyImage.join(', ')} 题`)
  if (failed && failed.length) {
    parts.push('有图片没拿到：' + failed.slice(0, 3).map((f) => `第 ${f.n} 题 ${f.where}（${f.error}）`).join('；'))
  }
  if (!parts.length) return ''
  return '题目图片：' + parts.join('；')
}
