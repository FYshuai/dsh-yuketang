import path from 'node:path'
import fs from 'node:fs'
import { DATA_DIR, ensureDir, readJson, writeJson, sleep } from './lib/http.js'
import * as svc from './lib/service.js'
import * as api from './lib/api.js'
import { logStep } from './lib/log.js'
import { answerFile, loadAnswers, saveAnswers, fetchAndSave, submitExercise, resolveImages } from './lib/actions.js'
import { generateAnswers, aiAvailable } from './lib/ai.js'
import { registerRoutes } from './lib/panel.js'
import * as watch from './lib/watch.js'
import { setAiContext } from './lib/ai.js'
import { setNativeUpdater, clearNativeUpdater } from './lib/update.js'

export const name = 'dsh-yuketang'
export const inject = ['tools']

function textOutput() {
  return {
    schema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
      additionalProperties: false,
    },
    render(_args, value) {
      return [{ type: 'text', text: value.text }]
    },
  }
}

const str = (description) => ({ type: 'string', description })
const num = (description) => ({ type: 'number', description })
const bool = (description) => ({ type: 'boolean', description })

/** 雨课堂时间戳是毫秒；小于 1e12 的当秒处理 */
function fmtTime(v) {
  const n = Number(v)
  if (!n) return '—'
  return new Date(n < 1e12 ? n * 1000 : n).toLocaleString('zh-CN')
}

const yktLogin = () => ({
  name: 'ykt_login',
  description:
    '长江雨课堂扫码登录。action=status 查登录态；action=qr 生成微信扫码二维码图片（返回图片文件路径，界面可显示）；action=poll 轮询扫码结果（微信确认后自动换取会话并落盘 cookie）；action=logout 清除登录态。',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['status', 'qr', 'poll', 'logout'], description: '操作' },
    },
    required: ['action'],
    additionalProperties: false,
  },
  output: textOutput(),
  async execute(args) {
    if (args.action === 'status') {
      const s = await svc.status()
      logStep('login', s.loggedIn ? `已登录：${s.account?.name || ''}（${s.account?.school || ''}）` : '未登录')
      return {
        text: s.loggedIn
          ? `已登录：${s.account.name || ''}（${s.account.school || ''}，id=${s.account.id}）`
          : '未登录。调用 ykt_login action=qr 获取二维码图片，用微信扫码后在手机上确认，再调 action=poll。',
      }
    }
    if (args.action === 'qr') {
      const r = await svc.loginQr()
      logStep('login', '已生成登录二维码，等待微信扫码')
      return {
        text: `二维码已生成：${r.qrFile}\n请用微信扫一扫打开并确认。然后调用 ykt_login action=poll（可能需要多调几次，微信没确认前返回 scanned=false）。`,
      }
    }
    if (args.action === 'poll') {
      const r = await svc.loginPoll()
      if (r.done) logStep('login', `登录成功：${r.account?.name || ''}`)
      if (r.done) return { text: `登录成功：${r.account?.name || ''}（${r.account?.school || ''}，id=${r.account?.id}）` }
      if (r.scanned) return { text: `已扫码，等待微信里点确认…${r.error ? '（' + r.error + '）' : ''}` }
      if (r.errcode === 408) return { text: '还没扫到这张码（微信返回 408，等待中）。确认手机扫码后再说一声，或重新 action=qr。' }
      return { text: `等待扫码…（errcode=${r.errcode ?? '未知'}）` }
    }
    if (args.action === 'logout') {
      svc.cookies().clear()
      return { text: '已清除本地保存的登录 cookie。' }
    }
    throw new Error('未知 action')
  },
})

const yktCourses = () => ({
  name: 'ykt_courses',
  description:
    '列出长江雨课堂账号下的课程（班级课堂），带 classroomId / 课程名 / 学校 / 教师 / 学期，并标出按当前日期算出来的「本学期」。默认只返回本学期课程；要看全部课程传 allTerms=true。',
  parameters: {
    type: 'object',
    properties: {
      allTerms: { type: 'boolean', description: 'true=返回全部学期（含往期）；默认只返回本学期' },
    },
    additionalProperties: false,
  },
  output: textOutput(),
  async execute(args = {}) {
    const a = await svc.coursesAnnotated()
    const list = args.allTerms === true ? a.courses : a.courses.filter((c) => c.isCurrent)
    logStep('courses', `刷新课程：${a.total} 门，${a.label} 本学期 ${a.counted} 门`)
    const lines = list.map(
      (c, i) =>
        `${i + 1}. ${c.name}${c.className ? `（${c.className}）` : ''}  classroomId=${c.classroomId}  教师=${c.teacher || '?'}  ${c.university || ''}  [${c.termLabel}]`,
    )
    const head = `当前学期：${a.label}（按日期推算，编码 ${a.code}${a.fallback ? '，列表里没有该学期，取最近学期' : ''}）；本学期 ${a.counted}/${a.total} 门`
    return { text: `${head}\n${args.allTerms === true ? '（含往期）\n' : ''}${lines.join('\n') || '（没有课程）'}` }
  },
})

const yktPending = () => ({
  name: 'ykt_pending',
  description:
    '检查某一门课（classroomId）下所有未完成的作业/考试题：返回每份作业的 总题数 / 已作答数 / 待做数 / 截止时间。常用它来“检查未完成作业”。',
  parameters: {
    type: 'object',
    properties: {
      classroomId: { ...num('课程 classroomId（来自 ykt_courses）') },
    },
    required: ['classroomId'],
    additionalProperties: false,
  },
  output: textOutput(),
  async execute(args) {
    const r = await svc.pendingOf(Number(args.classroomId))
    writeJson(path.join(DATA_DIR, `pending-${Number(args.classroomId)}.json`), { ...r, at: Date.now() })
    logStep('pending', `课程「${r.name}」：${r.items.length} 份作业，${r.items.filter((i) => i.pending > 0).length} 份待做`, {
      classroomId: Number(args.classroomId),
    })
    if (!r.items.length) return { text: `「${r.name}」下没有找到作业/考试节点。` }
    const lines = r.items.map((it) => {
      const deadline = it.deadline ? ` 截止=${fmtTime(it.deadline)}` : ''

      const state = it.pending > 0 ? `待做 ${it.pending} 题` : it.total ? '已完成' : '（未取到题目）'
      return `- ${it.title}｜leafId=${it.leafId} aid=${it.aid}｜${it.done}/${it.total}｜${state}${deadline}${it.error ? `｜ERROR ${it.error}` : ''}`
    })
    return { text: `课程「${r.name}」（${args.classroomId}）：\n` + lines.join('\n') }
  },
})

const yktFetchExercise = () => ({
  name: 'ykt_fetch_exercise',
  description:
    '拉取某一份作业的题目：题干、选项、题型、分值、以及我的作答状态。会自动处理雨课堂的加密字体（把乱码还原成汉字）。返回内容可交给模型直接作答。',
  parameters: {
    type: 'object',
    properties: {
      classroomId: { ...num('课程 classroomId') },
      leafId: { ...num('作业节点 leafId（来自 ykt_pending）') },
      aid: { ...num('可选：assignment_id，缺省自动查') },
      save: { ...bool('是否把题目与答案文件路径写盘（默认 true）') },
    },
    required: ['classroomId', 'leafId'],
    additionalProperties: false,
  },
  output: textOutput(),
  async execute(args) {
    const ex = await svc.fetchExercise(Number(args.classroomId), Number(args.leafId), args.aid ? Number(args.aid) : undefined)
    const payload = { ...ex, fetchedAt: new Date().toISOString() }
    if (args.save !== false) saveAnswers(ex.classroomId, ex.leafId, payload)
    logStep('fetch', `拉题《${ex.title}》：${ex.problems.length} 题${ex.fontError ? '（字体还原失败）' : ''}`, {
      classroomId: Number(args.classroomId),
      leafId: Number(args.leafId),
    })
    const lines = []
    lines.push(`《${ex.title}》 共 ${ex.problems.length} 题  classroomId=${ex.classroomId} leafId=${ex.leafId} aid=${ex.aid} skuId=${ex.skuId}`)
    if (ex.deadline) lines.push(`截止：${fmtTime(ex.deadline)}`)
    if (ex.fontError) lines.push(`⚠ 加密字体还原失败：${ex.fontError}（题干里可能仍有乱码）`)
    if (ex.unsupported.length) lines.push(`⚠ 这些题没有选项、可能是填空/简答/主观题，接口可能无法自动提交：第 ${ex.unsupported.join(', ')} 题`)
    lines.push('')
    for (const p of ex.problems) {
      lines.push(`### 第 ${p.n} 题（${p.typeText || '题型' + p.type}，${p.score ?? '?'} 分）${p.done ? ' [已作答]' : ' [未作答]'}`)
      lines.push(p.body)
      if (p.options.length) lines.push(p.options.map((o) => `${o.key}. ${o.value}`).join('\n'))
      lines.push('')
    }
    return { text: lines.join('\n') }
  },
})

const yktSaveAnswers = () => ({
  name: 'ykt_save_answers',
  description:
    '把生成好的答案写进本地答案文件（不会提交）。answers 可以是 {题号: "A"} 或 {题号: ["A","C"]}，题号是 ykt_fetch_exercise 输出的 "1..N"。写完后用 ykt_submit 提交。',
  parameters: {
    type: 'object',
    properties: {
      classroomId: { ...num('课程 classroomId') },
      leafId: { ...num('作业 leafId') },
      answers: {
        type: 'object',
        additionalProperties: true,
        description: '题号 -> 选项字母（字符串或字符串数组）',
      },
      note: { ...str('可选备注') },
    },
    required: ['classroomId', 'leafId', 'answers'],
    additionalProperties: false,
  },
  output: textOutput(),
  async execute(args) {
    const prev = loadAnswers(Number(args.classroomId), Number(args.leafId)) || {}
    const path_ = saveAnswers(Number(args.classroomId), Number(args.leafId), {
      ...prev,
      classroomId: Number(args.classroomId),
      leafId: Number(args.leafId),
      answers: args.answers,
      note: args.note || prev.note || '',
      savedAt: new Date().toISOString(),
    })
    logStep('answer', `保存答案 ${args.classroomId}/${args.leafId}：${Object.keys(args.answers || {}).length} 题`, {
      classroomId: Number(args.classroomId),
      leafId: Number(args.leafId),
    })
    return { text: `答案已保存到 ${path_}` }
  },
})

const yktSubmit = () => ({
  name: 'ykt_submit',
  description:
    '提交作业答案。题目有选项时走整卷批量提交（problem_batch_apply），一个请求提交整份。dryRun=true（默认从插件配置继承）时只校验并展示将提交的内容，不真的发请求。',
  parameters: {
    type: 'object',
    properties: {
      classroomId: { ...num('课程 classroomId') },
      leafId: { ...num('作业 leafId') },
      answers: { type: 'object', additionalProperties: true, description: '可选：直接传答案；不传则用 ykt_save_answers 存的答案' },
      dryRun: { ...bool('可选：本次是否演练（覆盖插件默认值）') },
      onlyPending: { ...bool('只提交还没作答的题（默认 true）') },
    },
    required: ['classroomId', 'leafId'],
    additionalProperties: false,
  },
  output: textOutput(),
  async execute(args) {
    const r = await submitExercise({
      classroomId: args.classroomId,
      leafId: args.leafId,
      answers: args.answers,
      dryRun: args.dryRun,
      onlyPending: args.onlyPending !== false,
    })
    return { text: r.text }
  },
})

/** AI 生成答案 + 自动找配图（需要配图的主观题）*/
const yktAutoAnswer = () => ({
  name: 'ykt_auto_answer',
  description:
    '用默认模型给一份作业生成全部答案（写进答案文件，不提交）。题目要求配图时，AI 会给出搜索关键词并自动找图、上传到雨课堂，把图片挂到答案的 images 里。',
  parameters: {
    type: 'object',
    properties: {
      classroomId: { ...num('课程 classroomId') },
      leafId: { ...num('作业 leafId') },
      withImages: { ...bool('是否自动找配图（默认 true）') },
    },
    required: ['classroomId', 'leafId'],
    additionalProperties: false,
  },
  output: textOutput(),
  async execute(args) {
    if (!aiAvailable()) throw new Error('AI 不可用：插件没拿到 DSH 的默认模型')
    const cid = Number(args.classroomId)
    const lid = Number(args.leafId)
    const prev = loadAnswers(cid, lid)
    if (!prev || !prev.problems) throw new Error('还没有拉题，先用 ykt_fetch_exercise')
    const r = await generateAnswers(prev)
    const payload = { ...prev, answers: r.answers, answersAt: new Date().toISOString() }
    if (r.images && Object.keys(r.images).length) payload.imagesKeywords = r.images
    let imgNote = ''
    if (args.withImages !== false && r.images && Object.keys(r.images).length) {
      try {
        const res = await resolveImages(prev, r.images)
        if (Object.keys(res.images).length) {
          payload.images = { ...(prev.images || {}), ...res.images }
          payload.imagesAt = new Date().toISOString()
        }
        imgNote = `\n配图：成功 ${Object.keys(res.images).length} 题${Object.keys(res.failed).length ? `，失败 ${Object.keys(res.failed).length} 题（${Object.entries(res.failed).map(([k, v]) => `第 ${k} 题 ${v}`).join('；')}）` : ''}`
      } catch (e) {
        imgNote = `\n配图失败：${String(e?.message || e)}`
      }
    }
    saveAnswers(cid, lid, payload)
    logStep('ai', `AI 生成答案《${prev.title || ''}》：${Object.keys(r.answers).length} 题`, { classroomId: cid, leafId: lid })
    const lines = Object.entries(r.answers).map(([k, v]) => `第 ${k} 题：${Array.isArray(v) ? v.join(' | ') : String(v).slice(0, 120)}`)
    return { text: `《${prev.title}》生成答案 ${Object.keys(r.answers).length} 题：\n${lines.join('\n')}${imgNote}` }
  },
})

const yktWatch = () => ({
  name: 'ykt_watch',
  description:
    '雨课堂网课视频一键刷完。action=videos 列出某门课的视频完成情况；action=watchAll 一键把所有未看完的视频刷完（不传 classroomId 就是当前学期全部课程，会串行跑较久；allTerms=true 才含往期）；action=watchOne 只刷一个视频（classroomId+leafId）。',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['videos', 'watchAll', 'watchOne'], description: '操作' },
      classroomId: { ...num('课程 classroomId；watchAll 不传则当前学期全部课程') },
      leafId: { ...num('watchOne 必填：视频节点 leafId') },
      allTerms: { type: 'boolean', description: 'watchAll 时 true=连往期学期一起刷；默认只刷当前学期' },
    },
    required: ['action'],
    additionalProperties: false,
  },
  output: textOutput(),
  async execute(args) {
    if (args.action === 'videos') {
      const cid = Number(args.classroomId)
      if (!cid) throw new Error('videos 需要 classroomId')
      const v = await watch.videosOf(cid)
      writeJson(path.join(DATA_DIR, `videos-${cid}.json`), { ...v, at: Date.now() })
      logStep('watch', `课程「${v.name}」视频进度 ${v.done}/${v.total}`, { classroomId: cid })
      const lines = v.items.map((i) => `${i.done ? '✓' : '·'} ${i.n}. ${i.name}｜leafId=${i.leafId}｜${Math.round(i.rate * 100)}%`)
      return { text: `课程「${v.name}」视频 ${v.done}/${v.total}\n${lines.join('\n')}` }
    }
    if (args.action === 'watchAll') {
      const r = await watch.watchAll({ classroomId: args.classroomId ? Number(args.classroomId) : undefined, allTerms: args.allTerms === true })
      return { text: `刷课结束：共 ${r.total} 个未看完，成功 ${r.done}，跳过 ${r.skipped}，失败 ${r.failed}${r.errors?.length ? `\n失败：${JSON.stringify(r.errors.slice(0, 5))}` : ''}` }
    }
    if (args.action === 'watchOne') {
      const r = await watch.watchOne(Number(args.classroomId), Number(args.leafId))
      return { text: `视频「${r.name}」${r.done ? (r.skipped ? '本来就看完' : '已刷完') : '没刷上'}` }
    }
    throw new Error('未知 action')
  },
})

const yktFindImage = () => ({
  name: 'ykt_find_image',
  description:
    '给某一题找配图：用关键词搜图 → 下载 → 上传到雨课堂，把图片挂到该题的 images 里（之后用 ykt_submit 提交时随主观题答案一起提交）。',
  parameters: {
    type: 'object',
    properties: {
      classroomId: { ...num('课程 classroomId') },
      leafId: { ...num('作业 leafId') },
      n: { ...num('题号（ykt_fetch_exercise 输出的 1..N）') },
      query: { ...str('图片搜索关键词（不传则用 AI 生成时存下的关键词）') },
    },
    required: ['classroomId', 'leafId', 'n'],
    additionalProperties: false,
  },
  output: textOutput(),
  async execute(args) {
    const cid = Number(args.classroomId)
    const lid = Number(args.leafId)
    const prev = loadAnswers(cid, lid)
    if (!prev || !prev.problems) throw new Error('还没有拉题')
    const n = String(Number(args.n))
    const q = args.query || prev.imagesKeywords?.[n]
    if (!q) throw new Error('没有关键词：请传 query')
    const res = await resolveImages(prev, { [n]: q })
    if (!res.images[n]) throw new Error(`找图失败：${JSON.stringify(res.failed)}`)
    saveAnswers(cid, lid, {
      ...prev,
      images: { ...(prev.images || {}), ...res.images },
      imagesAt: new Date().toISOString(),
    })
    return { text: `第 ${n} 题配图已上传：${res.images[n][0].fileUrl}` }
  },
})

const yktVerify = () => ({
  name: 'ykt_verify',
  description: '重新读取一份作业的作答情况，返回 已作答/总题数 与未作答题号。提交后复核用。',
  parameters: {
    type: 'object',
    properties: {
      classroomId: { ...num('课程 classroomId') },
      leafId: { ...num('作业 leafId') },
    },
    required: ['classroomId', 'leafId'],
    additionalProperties: false,
  },
  output: textOutput(),
  async execute(args) {
    const v = await svc.verifyDone(Number(args.classroomId), Number(args.leafId))
    logStep('verify', `复核 ${args.classroomId}/${args.leafId}：已作答 ${v.done}/${v.total}`, {
      classroomId: Number(args.classroomId),
      leafId: Number(args.leafId),
    })
    return { text: `已作答 ${v.done}/${v.total}；未作答题号：${v.pending.join(', ') || '无'}` }
  },
})

export function apply(ctx, config = {}) {
  svc.setDryRunDefault(config.dryRun !== false)
  const log = (...a) => { try { ctx.logger?.info?.('[dsh-yuketang]', ...a) } catch {} }
  log('apply', { dryRun: svc.dryRunDefault })

  // 拿宿主的 LLM 能力（可选服务）：用于「拉题后 AI 生成答案」
  // DSH 0.3 的 Cordis 4 里 ctx.get(name) 默认 strict：只返回「已激活」的服务。
  // 启动时序变化时 apply 期间这些服务可能还没就绪，一次性 get 会拿到 undefined。
  // 所以先同步取一次（旧版本兼容），再用 ctx.inject 等每个服务就绪/重载时更新。
  const ai = { llm: null, defaultModel: null, attachments: null }
  const applyAi = () => {
    try {
      setAiContext(ai)
      log('ai', { llm: !!ai.llm, defaultModel: !!ai.defaultModel, attachments: !!ai.attachments })
    } catch (e) {
      log(`ai context failed: ${e.message}`)
    }
  }
  // 读一个可选服务：先走 ctx.get（安全），再试直接属性；Cordis 4 未声明 inject 时读属性会抛错，吞掉
  const readService = (scope, dep) => {
    try {
      if (typeof scope.get === 'function') {
        const v = scope.get(dep)
        if (v) return v
      }
    } catch {}
    try {
      return scope[dep] || null
    } catch {
      return null
    }
  }
  const aiDeps = [['llm', 'llm'], ['agentDefaultModel', 'defaultModel'], ['attachments', 'attachments']]
  for (const [dep, key] of aiDeps) {
    const v = readService(ctx, dep)
    if (v) ai[key] = v
  }
  applyAi()
  if (typeof ctx.inject === 'function') {
    for (const [dep, key] of aiDeps) {
      try {
        ctx.inject([dep], (scope) => {
          const val = readService(scope, dep)
          ai[key] = val
          applyAi()
          if (typeof scope.effect === 'function') {
            scope.effect(() => () => {
              if (ai[key] === val) {
                ai[key] = null
                applyAi()
              }
            })
          }
        })
      } catch (e) {
        log(`inject ${dep} failed: ${e.message}`)
      }
    }
  }
  const register = () => {
    const defs = [yktLogin(), yktCourses(), yktPending(), yktFetchExercise(), yktSaveAnswers(), yktSubmit(), yktVerify(), yktAutoAnswer(), yktFindImage(), yktWatch()]
    for (const d of defs) {
      try {
        ctx.effect(() => ctx.tools.register(d), `dsh-yuketang.tool(${d.name})`)
      } catch (e) {
        log(`register ${d.name} failed: ${e.message}`)
      }
    }
  }
  if (typeof ctx.effect === 'function' && ctx.tools) register()

  // 面板用的 HTTP 路由（webServer 是可选服务）
  // DSH 0.3（Cordis 4）：ctx.get('webServer') 只返回「当前已激活」的服务；启动顺序变化时
  // 本插件 apply 期间 webServer 可能尚未就绪，一次性读取会拿到 undefined，导致面板全部 404
  //（设置页红字「连不上宿主路由 /dsh-yuketang/state」）。
  // 改用 ctx.inject 等 webServer 就绪后再注册；服务卸载/重载时 Cordis 会自动回收并重新注册。
  try {
    const mountRoutes = (scope, web) => {
      if (web && typeof web.register === 'function') registerRoutes(scope, web)
      else log('webServer 不可用，面板路由未注册')
    }
    if (typeof ctx.inject === 'function') {
      ctx.inject(['webServer'], (scope) => {
        try {
          const web = scope.webServer || (typeof scope.get === 'function' ? scope.get('webServer') : undefined)
          mountRoutes(scope, web)
        } catch (e) {
          log(`routes failed: ${e.message}`)
        }
      })
      log('等待 webServer 后注册面板路由')
    } else {
      const web = (typeof ctx.get === 'function' ? ctx.get('webServer') : undefined) || ctx.webServer
      if (web) mountRoutes(ctx, web)
      else log('webServer 不可用，面板路由未注册')
    }
  } catch (e) {
    log(`routes failed: ${e.message}`)
  }

  // DSH 自带的插件管理器（可选服务）：给面板的「更新」按钮提供不依赖 dshmarket 的通道
  try {
    const attachPm = (scope) => {
      const pm = readService(scope, 'pluginManager')
      if (!pm) return
      setNativeUpdater(pm)
      log('pluginManager ready（原生一键更新可用）')
      if (typeof scope.effect === 'function') {
        try {
          scope.effect(() => () => {
            clearNativeUpdater(pm)
            log('pluginManager 已卸载')
          })
        } catch {}
      }
    }
    if (typeof ctx.inject === 'function') {
      ctx.inject(['pluginManager'], (scope) => {
        try {
          attachPm(scope)
        } catch (e) {
          log(`inject pluginManager failed: ${e.message}`)
        }
      })
    } else {
      const pm = readService(ctx, 'pluginManager')
      if (pm) setNativeUpdater(pm)
    }
  } catch (e) {
    log(`pluginManager inject failed: ${e.message}`)
  }
}
