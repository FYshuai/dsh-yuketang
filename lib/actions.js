import path from 'node:path'
import { DATA_DIR, readJson, writeJson } from './http.js'
import * as svc from './service.js'
import { logStep } from './log.js'
import { kindOf } from './ai.js'

/** 答案文件：~/.dsh/plugin-data/dsh-yuketang/answers-<classroomId>-<leafId>.json */
export function answerFile(classroomId, leafId) {
  const c = Number(classroomId)
  const l = Number(leafId)
  if (!Number.isFinite(c) || !Number.isFinite(l) || c <= 0 || l <= 0) {
    throw new Error(`题号不合法：classroomId=${classroomId} leafId=${leafId}`)
  }
  return path.join(DATA_DIR, `answers-${Math.trunc(c)}-${Math.trunc(l)}.json`)
}

export function loadAnswers(classroomId, leafId) {
  return readJson(answerFile(classroomId, leafId), null)
}

export function saveAnswers(classroomId, leafId, payload) {
  writeJson(answerFile(classroomId, leafId), payload)
  return answerFile(classroomId, leafId)
}

/** 题目配图：统一成雨课堂前端认识的 {fileUrl, fileName} 结构 */
export function normalizePics(v) {
  const arr = Array.isArray(v) ? v : v ? [v] : []
  return arr
    .map((x) => {
      if (!x) return null
      if (typeof x === 'string') return x ? { fileUrl: x, fileName: x.split('/').pop() || 'image' } : null
      const fileUrl = x.fileUrl || x.file_url || x.url || x.address || ''
      if (!fileUrl) return null
      return { fileUrl, fileName: x.fileName || x.file_name || x.name || fileUrl.split('/').pop() || 'image' }
    })
    .filter(Boolean)
}

/**
 * 把 {题号: 答案} 变成雨课堂 problem_batch_apply 的 answerDict。
 * 实查前端（pc-bundle.js 模块 65964 的 N0）得到的真实结构：
 *   单选/判断 -> {answer:[key]}
 *   多选/投票 -> {answer:[key...]}
 *   填空     -> {answers:{ "1": "空1", "2": "空2" }}   ← 注意是对象 map，不是数组
 *   主观     -> {answer:{content,time:"0",oSubject:{attachments:{filelist:[]}},pics:[{fileUrl,fileName}]}}
 * images 是 {题号: [{fileUrl,fileName}]}（见 lib/images.js / 面板的找图、上传）
 */
export function buildAnswerDict(ex, answers, onlyPending = true, images = {}) {
  const answerDict = {}
  const plan = []
  for (const p of ex.problems) {
    if (onlyPending && p.done) continue
    const raw = answers[String(p.n)]
    const kind = kindOf(p)
    const n = String(p.n)

    if (kind === 'fill') {
      if (raw == null) continue
      const blanks = (Array.isArray(raw) ? raw : [raw]).map((v) => String(v).trim())
      if (!blanks.length || blanks.every((v) => !v)) continue
      const map = {}
      blanks.forEach((v, i) => {
        if (v) map[i + 1] = v
      })
      if (!Object.keys(map).length) continue
      answerDict[String(p.problemId)] = { answers: map }
      plan.push(`第 ${p.n} 题(填空) -> ${blanks.join(' | ')}`)
      continue
    }

    if (kind === 'essay') {
      const content = raw == null ? '' : String(raw).trim()
      const pics = normalizePics(images[n])
      if (!content && !pics.length) continue
      const answer = { content, time: '0', oSubject: { attachments: { filelist: [] } } }
      if (pics.length) answer.pics = pics
      answerDict[String(p.problemId)] = { answer }
      plan.push(
        `第 ${p.n} 题(主观) -> ${content ? `${content.length} 字` : '(仅图片)'}${pics.length ? ` + ${pics.length} 张图` : ''}`,
      )
      continue
    }

    if (raw == null) continue
    const isJudge = /Judg|判断/.test(`${p.type} ${p.typeText}`)
    let letters = []
    if (isJudge) {
      const t = String(raw).trim().toLowerCase()
      const want = /^(true|t|对|正确|√|是)$/.test(t) ? 'true' : /^(false|f|错|错误|×|否)$/.test(t) ? 'false' : null
      if (want) {
        const byKey = (p.options || []).find((o) => String(o.key).toLowerCase() === want)
        const byVal = (p.options || []).find((o) =>
          want === 'true'
            ? /^(正确|对|√|是|true)$/i.test(String(o.value).trim())
            : /^(错误|错|×|否|false)$/i.test(String(o.value).trim()),
        )
        const opt = byKey || byVal
        if (opt) letters = [String(opt.key)]
      }
    }
    if (!letters.length) {
      letters = (Array.isArray(raw) ? raw.join('') : String(raw)).toUpperCase().match(/[A-Z]/g) || []
    }
    if (!letters.length) continue
    answerDict[String(p.problemId)] = { answer: letters }
    plan.push(`第 ${p.n} 题 -> ${letters.join('')}`)
  }
  return { answerDict, plan }
}

/** 拉题并落盘（题目 + 已有答案） */
export async function fetchAndSave(classroomId, leafId, aid) {
  const ex = await svc.fetchExercise(Number(classroomId), Number(leafId), aid ? Number(aid) : undefined)
  const prev = loadAnswers(Number(classroomId), Number(leafId)) || {}
  const payload = {
    ...ex,
    fetchedAt: new Date().toISOString(),
    // 重新拉题时保留之前已填/已生成的答案，避免覆盖
    answers: prev.answers || undefined,
    answersAt: prev.answersAt || undefined,
    images: prev.images || undefined,
    imagesAt: prev.imagesAt || undefined,
    imagesKeywords: prev.imagesKeywords || undefined,
  }
  saveAnswers(Number(classroomId), Number(leafId), payload)
  logStep('fetch', `拉题《${ex.title}》：${ex.problems.length} 题${ex.fontError ? '（字体还原失败）' : ''}`, {
    classroomId: Number(classroomId),
    leafId: Number(leafId),
  })
  return payload
}

/**
 * 把 AI 给的找图关键词变成真正能提交的图片：
 * 每道题搜图 → 下载 → 上传到雨课堂，得到 { fileUrl, fileName }。
 * keywords = { 题号: "关键词" }；返回 { images: { 题号: [{fileUrl,fileName}] }, failed: { 题号: "原因" } }
 */
export async function resolveImages(ex, keywords, opts = {}) {
  const images = {}
  const failed = {}
  const jar = svc.cookies()
  const { resolveImage } = await import('./images.js')
  for (const p of ex.problems || []) {
    const n = String(p.n)
    const kw = keywords && keywords[n]
    if (!kw || !String(kw).trim()) continue
    try {
      const up = await resolveImage(jar, String(kw).trim(), opts)
      images[n] = [{ fileUrl: up.fileUrl, fileName: up.fileName || 'image.jpg' }]
      logStep('image', `找图第 ${p.n} 题「${String(kw).slice(0, 30)}」→ 已上传`, {
        classroomId: ex.classroomId,
        leafId: ex.leafId,
      })
    } catch (e) {
      failed[n] = String(e?.message || e).slice(0, 200)
      logStep('error', `找图第 ${p.n} 题失败：${failed[n]}`, { classroomId: ex.classroomId, leafId: ex.leafId })
    }
  }
  return { images, failed }
}

/** 提交（dryRun 时只演练）。返回 { text, ... }，供工具和面板共用 */
export async function submitExercise({ classroomId, leafId, answers, images, dryRun, onlyPending = true }) {
  const cid = Number(classroomId)
  const lid = Number(leafId)
  const stored = loadAnswers(cid, lid)
  const ans = answers || stored?.answers
  const imgs = images || stored?.images || {}
  if ((!ans || !Object.keys(ans).length) && !Object.keys(imgs).length) {
    throw new Error('没有答案：先用 ykt_save_answers 或直接传 answers')
  }

  const ex = await svc.fetchExercise(cid, lid)
  const dry = dryRun ?? svc.dryRunDefault ?? true
  const { answerDict, plan } = buildAnswerDict(ex, ans || {}, onlyPending, imgs)
  if (!plan.length) return { text: '没有可提交的答案（或所有题都已作答）。', dryRun: dry, plan: [] }

  const head = `《${ex.title}》leafId=${lid} 准备提交 ${plan.length} 题：\n${plan.join('\n')}`
  if (dry) {
    logStep('submit', `演练提交《${ex.title}》：${plan.length} 题（未真发）`, { classroomId: cid, leafId: lid })
    return { text: `${head}\n\n[dryRun] 未真正提交。确认无误后用 dryRun=false 再调用一次。`, dryRun: true, plan }
  }

  logStep('submit', `真提交《${ex.title}》：${plan.length} 题`, { classroomId: cid, leafId: lid })
  const r = await svc.submitBatch({ classroomId: cid, leafId: lid, exerciseId: ex.aid, answerDict })
  if (!r.json) {
    logStep('error', `提交返回异常（HTTP ${r.status}）`)
    return { text: `${head}\n\n提交返回异常（HTTP ${r.status}）：${r.text.slice(0, 300)}`, dryRun: false, plan }
  }
  const data = r.json.data || {}
  const summary = []
  let ok = 0
  let bad = 0
  const wrong = []
  for (const [pid, val] of Object.entries(data)) {
    if (Array.isArray(val) && typeof val[1] === 'number') {
      const [res, code] = val
      const n = ex.problems.find((p) => String(p.problemId) === pid)?.n ?? '?'
      if (code === 0 && res && typeof res === 'object') {
        ok++
        const right = res.is_right ?? res.is_correct
        if (right === false) wrong.push(`第 ${n} 题（正确:${Array.isArray(res.answer) ? res.answer.join('') : '?'}）`)
      } else {
        bad++
        summary.push(`第 ${n} 题失败 code=${code} ${String(res).slice(0, 100)}`)
      }
    }
  }
  let verify = null
  try {
    verify = await svc.verifyDone(cid, lid)
  } catch {}
  logStep('submit', `提交结果：成功 ${ok} 失败 ${bad}${wrong.length ? `，答错 ${wrong.length}` : ''}`, {
    classroomId: cid,
    leafId: lid,
  })
  return {
    text: `${head}\n\n提交结果：success=${r.json.success} 成功 ${ok} 失败 ${bad}\n${summary.join('\n')}\n${
      wrong.length ? `答错：${wrong.join('；')}` : ''
    }\n提交后复核：${verify ? `已作答 ${verify.done}/${verify.total}，待做 ${verify.pending.join(',') || '无'}` : '（复核失败）'}`,
    dryRun: false,
    plan,
    ok,
    bad,
    wrong,
    verify,
  }
}
