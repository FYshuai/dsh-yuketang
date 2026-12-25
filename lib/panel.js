import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { DATA_DIR, readJson, writeJson } from './http.js'
import * as svc from './service.js'
import { logStep, recentLog } from './log.js'
import { fetchAndSave, loadAnswers, saveAnswers, submitExercise, resolveImages } from './actions.js'
import { generateAnswers, aiAvailable } from './ai.js'
import * as watch from './watch.js'
import * as term from './term.js'
import * as site from './site.js'
import * as update from './update.js'

const PREFIX = '/dsh-yuketang'

/** 取「全部课程」范围：默认只取当前学期（按日期推），显式 allTerms:true 才含往期 */
function scopedCourses(allTerms) {
  const raw = readJson(path.join(DATA_DIR, 'courses.json'), []) || []
  if (!Array.isArray(raw) || !raw.length) return { list: [], term: null }
  const a = term.annotateCourses(raw)
  return { list: allTerms ? a.courses : a.courses.filter((c) => c.isCurrent), term: a }
}

/* ---------------- 状态缓存 ---------------- */
let statusCache = { at: 0, value: null }
let hostCtx = null
let clientCache = { at: 0, value: null }

let clientRefreshing = false
/** 客户端模块是否已被宿主组装进 __DSH_BOOT__ 图（面板能不能出现，靠这个）。
 *  组装图每次要扫全部客户端模块，不能放在轮询主路上：缓存过期先回旧值，后台再刷。 */
function refreshClientInfo() {
  if (clientRefreshing) return
  clientRefreshing = true
  Promise.resolve()
    .then(() => {
      const cm = hostCtx && typeof hostCtx.get === 'function' ? hostCtx.get('clientModules') : undefined
      const g = cm && typeof cm.graph === 'function' ? cm.graph() : null
      if (!g) {
        clientCache = { at: Date.now(), value: { available: false } }
        return
      }
      const entries = g.entries || []
      const row = entries.find((e) => e.id === 'dsh-yuketang')
      clientCache = {
        at: Date.now(),
        value: { available: true, inGraph: !!row, rev: (row && row.rev) || null, entries: entries.length },
      }
    })
    .catch((e) => {
      clientCache = { at: Date.now(), value: { available: false, error: String(e?.message || e) } }
    })
    .finally(() => {
      clientRefreshing = false
    })
}

function clientInfo() {
  if (clientCache.value) {
    if (Date.now() - clientCache.at >= 5000) refreshClientInfo()
    return clientCache.value
  }
  if (!clientRefreshing) refreshClientInfo()
  return { available: false, pending: true }
}

let statusRefreshing = false
/** stale-while-revalidate：状态缓存过期时先回旧值，后台再刷，面板轮询不被 whoami 的网络请求卡住 */
function refreshStatus() {
  if (statusRefreshing) return
  statusRefreshing = true
  svc
    .status()
    .then((s) => {
      statusCache = { at: Date.now(), value: s }
    })
    .catch(() => {})
    .finally(() => {
      statusRefreshing = false
    })
}

async function getStatus(force = false) {
  if (!force) {
    if (statusCache.value) {
      if (Date.now() - statusCache.at >= 30000) refreshStatus()
      return statusCache.value
    }
    if (statusRefreshing) return { loggedIn: false, account: null, pending: true }
  }
  try {
    const s = await svc.status()
    statusCache = { at: Date.now(), value: s }
    return s
  } catch (e) {
    return statusCache.value || { loggedIn: false, account: null, error: String(e?.message || e) }
  }
}

/* ---------------- 后台任务 ---------------- */
const jobs = new Map()
let jobSeq = 0
let autoRunActive = false

/** AI 生成答案 + 需要配图的题自动找图上传。落盘 answers / images / imagesKeywords */
async function runAutoAnswer(cid, lid, ex, opts = {}) {
  const prev = ex || loadAnswers(cid, lid)
  if (!prev || !prev.problems) throw new Error('还没有拉题，先拉题')
  logStep('ai', `AI 生成答案《${prev.title || ''}》…`, { classroomId: cid, leafId: lid })
  const r = await generateAnswers(prev, opts)
  const payload = { ...prev, answers: r.answers, answersAt: new Date().toISOString() }
  if (r.images && Object.keys(r.images).length) payload.imagesKeywords = r.images
  if (r.onlyImage && r.onlyImage.length) payload.imageOnlyProblems = r.onlyImage
  if (r.imagesUsed) payload.questionImagesAt = new Date().toISOString()
  let imageCount = 0
  let imageFailed = {}
  if (opts.withImages !== false && r.images && Object.keys(r.images).length) {
    logStep('ai', `正在为 ${Object.keys(r.images).length} 道题找配图…`, { classroomId: cid, leafId: lid })
    try {
      const res = await resolveImages(prev, r.images, { limit: opts.imageLimit || 8 })
      imageFailed = res.failed || {}
      if (Object.keys(res.images).length) {
        payload.images = { ...(prev.images || {}), ...res.images }
        payload.imagesAt = new Date().toISOString()
        imageCount = Object.keys(res.images).length
      }
    } catch (e) {
      imageFailed = { all: String(e?.message || e) }
    }
  }
  saveAnswers(cid, lid, payload)
  logStep('ai', `AI 生成答案《${prev.title || ''}》：${Object.keys(r.answers).length} 题${imageCount ? `，配图 ${imageCount} 张` : ''}${r.imagesUsed ? `，看图识题 ${r.imagesUsed} 张` : ''}`, {
    classroomId: cid,
    leafId: lid,
  })
  return {
    title: prev.title,
    answers: Object.keys(r.answers).length,
    images: imageCount,
    imageFailed,
    viewImages: r.imagesUsed || 0,
    onlyImage: r.onlyImage || [],
  }
}

function startJob(kind, label, fn) {
  const id = `j${++jobSeq}`
  const job = { id, kind, label, status: 'running', startedAt: Date.now(), finishedAt: null, error: null, result: null }
  jobs.set(id, job)
  if (jobs.size > 30) {
    const oldest = jobs.keys().next().value
    jobs.delete(oldest)
  }
  Promise.resolve()
    .then(fn)
    .then((result) => {
      job.status = 'done'
      job.result = result
      job.finishedAt = Date.now()
    })
    .catch((e) => {
      job.status = 'error'
      job.error = String(e?.message || e)
      job.finishedAt = Date.now()
      logStep('error', `${label} 失败：${job.error}`)
    })
  return job
}

/* ---------------- 读盘：面板展示用的缓存 ---------------- */
/** 目录指纹：文件名+大小+mtime。没变就不重新解析 JSON（面板每 2.5s 轮询一次 state） */
const sigCache = new Map()
function dirSignature(prefixRe) {
  const key = String(prefixRe)
  const hit = sigCache.get(key)
  if (hit && Date.now() - hit.at < 1000) return hit.value
  let value = ''
  try {
    const parts = []
    for (const f of fs.readdirSync(DATA_DIR)) {
      if (!prefixRe.test(f)) continue
      const st = fs.statSync(path.join(DATA_DIR, f))
      parts.push(`${f}:${st.size}:${st.mtimeMs}`)
    }
    parts.sort()
    value = parts.join('|')
  } catch {}
  sigCache.set(key, { at: Date.now(), value })
  return value
}

let pendingCache = { sig: null, value: {} }
function readPending() {
  const sig = dirSignature(/^pending-\d+\.json$/)
  if (pendingCache.sig === sig) return pendingCache.value
  const out = {}
  try {
    for (const f of fs.readdirSync(DATA_DIR)) {
      const m = /^pending-(\d+)\.json$/.exec(f)
      if (!m) continue
      const v = readJson(path.join(DATA_DIR, f), null)
      if (v) out[m[1]] = v
    }
  } catch {}
  pendingCache = { sig, value: out }
  return out
}

let exercisesCache = { sig: null, value: {} }
function readExercises() {
  const sig = dirSignature(/^answers-\d+-\d+\.json$/)
  if (exercisesCache.sig === sig) return exercisesCache.value
  const out = {}
  try {
    for (const f of fs.readdirSync(DATA_DIR)) {
      const m = /^answers-(\d+)-(\d+)\.json$/.exec(f)
      if (!m) continue
      const v = readJson(path.join(DATA_DIR, f), null)
      if (v) out[`${m[1]}-${m[2]}`] = v
    }
  } catch {}
  exercisesCache = { sig, value: out }
  return out
}

let videosCache = { sig: null, value: {} }
function readVideos() {
  const sig = dirSignature(/^videos-\d+\.json$/)
  if (videosCache.sig === sig) return videosCache.value
  const out = {}
  try {
    for (const f of fs.readdirSync(DATA_DIR)) {
      const m = /^videos-(\d+)\.json$/.exec(f)
      if (!m) continue
      const v = readJson(path.join(DATA_DIR, f), null)
      if (v) out[m[1]] = v
    }
  } catch {}
  videosCache = { sig, value: out }
  return out
}

function qrInfo() {
  for (const name of ['login-qr.png', 'login-qr.jpg']) {
    try {
      const s = fs.statSync(path.join(DATA_DIR, name))
      return { at: s.mtimeMs, name }
    } catch {}
  }
  return null
}

/* ---------------- HTTP 小工具 ---------------- */
function send(res, obj, code = 200) {
  const body = JSON.stringify(obj)
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
}

function readBody(req) {
  const LIMIT = 20 * 1024 * 1024 // 上传图片走 dataUrl，20MB 够用
  return new Promise((resolve) => {
    let done = false
    const finish = (v) => {
      if (done) return
      done = true
      resolve(v)
    }
    const declared = Number(req.headers?.['content-length'] || 0)
    if (Number.isFinite(declared) && declared > LIMIT) {
      finish({ __tooLarge: true })
      try { req.resume() } catch {}
      return
    }
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > LIMIT) {
        chunks.length = 0
        req.destroy(new Error('body too large'))
        finish({ __tooLarge: true })
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      try {
        finish(text ? JSON.parse(text) : {})
      } catch {
        finish({})
      }
    })
    req.on('error', () => finish({}))
    req.on('close', () => finish({}))
  })
}

function deny(res) {
  res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
  res.end('forbidden')
}

function guard(req, res) {
  const h = req.headers || {}
  const site = String(h['sec-fetch-site'] || '').toLowerCase()
  const origin = String(h.origin || '').trim()
  const host = String(h.host || '').toLowerCase()
  const method = String(req.method || 'GET').toUpperCase()

  // Origin 必须与本次请求的 Host 完全一致（桌面端允许 dsh-app: 协议）
  let sameOrigin = false
  let dshApp = false
  if (origin) {
    try {
      sameOrigin = new URL(origin).host.toLowerCase() === host
    } catch {}
    dshApp = /^dsh-app:/i.test(origin)
  }
  if (site === 'cross-site' && !dshApp) {
    deny(res)
    return true
  }
  // 带了 Origin 就必须同源；不带 Origin 的是非浏览器调用（curl / PowerShell / 本机脚本），
  // 浏览器发起的跨站写请求一定带 Origin，所以这条路挡得住 CSRF。
  if (origin && !sameOrigin && !dshApp) {
    deny(res)
    return true
  }
  if (method !== 'GET' && method !== 'HEAD' && site && site !== 'same-origin' && site !== 'none') {
    deny(res)
    return true
  }
  return false
}

/* ---------------- 路由 ---------------- */
/** 面板状态指纹：任何一块数据变了它就变；没变时客户端不用重新收整包。对外只发短哈希 */
function stateStamp(st) {
  const log = recentLog(1)[0]
  const jobStamp = [...jobs.values()].map((j) => `${j.id}:${j.status}:${j.finishedAt || 0}`).join(',')
  const raw = [
    log ? log.seq : 0,
    jobStamp,
    dirSignature(/^pending-\d+\.json$/),
    dirSignature(/^answers-\d+-\d+\.json$/),
    dirSignature(/^courses\.json$/),
    st.loggedIn ? 1 : 0,
    site.origin(),
    svc.dryRunDefault ? 1 : 0,
    dirSignature(/^watch-state\.json$/),
    dirSignature(/^videos-\d+\.json$/),
    term.termCodeFromDate(),
  ].join('#')
  return crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16)
}

async function handleState(req, res) {
  const st = await getStatus(false)
  const rawCourses = readJson(path.join(DATA_DIR, 'courses.json'), []) || []
  const annotated = term.annotateCourses(rawCourses)
  const courses = annotated.courses
  const rev = stateStamp(st)
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  const since = url.searchParams.get('since') || ''
  if (since && since === rev) {
    return send(res, { ok: true, unchanged: true, rev, now: Date.now() })
  }
  send(res, {
    ok: true,
    rev,
    now: Date.now(),
    loggedIn: !!st.loggedIn,
    account: st.account || null,
    dryRun: svc.dryRunDefault,
    ai: aiAvailable(),
    courses,
    term: {
      code: annotated.code,
      label: annotated.label,
      computed: annotated.computed,
      computedLabel: term.termLabel(annotated.computed),
      fallback: annotated.fallback,
      counted: annotated.counted,
      total: annotated.total,
    },
    pending: readPending(),
    exercises: readExercises(),
    videos: readVideos(),
    watch: watch.loadState(),
    log: recentLog(80),
    jobs: [...jobs.values()].slice(-10),
    client: clientInfo(),
    qr: qrInfo(),
    site: site.current(),
    templates: site.list(),
  })
}

async function handleAction(req, res) {
  const body = await readBody(req)
  if (body && body.__tooLarge) return send(res, { ok: false, error: '请求体太大（上限 20MB）' }, 413)
  const action = String(body.action || '')

  if (action === 'status') {
    const s = await getStatus(true)
    logStep('login', s.loggedIn ? `已登录：${s.account?.name || ''}（${s.account?.school || ''}）` : '未登录')
    return send(res, { ok: true, status: s })
  }

  if (action === 'loginQr') {
    const r = await svc.loginQr()
    logStep('login', '已生成登录二维码，等待微信扫码')
    return send(res, { ok: true, qr: r })
  }

  if (action === 'loginPoll') {
    const r = await svc.loginPoll()
    if (r.done) {
      logStep('login', `登录成功：${r.account?.name || ''}`)
      /* 刚登录成功：把缓存清了，下一次 state 立刻是已登录，不用等 30 秒 TTL */
      statusCache = { at: 0, value: null }
      svc.resetCaches()
    }
    return send(res, { ok: true, poll: r })
  }

  if (action === 'logout') {
    svc.logout()
    logStep('login', '已清除本机保存的登录 cookie')
    return send(res, { ok: true })
  }

  if (action === 'siteSet') {
    const next = site.set(body.site || body.origin || body.id)
    logStep('login', `切换站点模板：${next.name}（${next.origin}）`)
    /* 上一站的二维码当场作废：留着只会让人扫完发现「还是没登录」 */
    for (const f of ['login-state.json', 'login-qr.png', 'login-qr.jpg']) {
      try { fs.unlinkSync(path.join(DATA_DIR, f)) } catch {}
    }
    /* 切站后旧缓存作废：清掉章节/登录态缓存，重新查一次登录态，其它状态由客户端下一次轮询带回来 */
    statusCache = { at: 0, value: null }
    svc.resetCaches()
    try {
      const s = await getStatus(true)
      return send(res, { ok: true, site: next, loggedIn: !!s.loggedIn, account: s.account || null })
    } catch (e) {
      return send(res, { ok: true, site: next, loggedIn: false, account: null, warning: String(e?.message || e) })
    }
  }

  if (action === 'courses') {
    const a = await svc.coursesAnnotated()
    logStep('courses', `刷新课程：${a.total} 门，${a.label} 本学期 ${a.counted} 门`)
    return send(res, {
      ok: true,
      courses: a.courses,
      term: {
        code: a.code, label: a.label, computed: a.computed, computedLabel: term.termLabel(a.computed),
        fallback: a.fallback, counted: a.counted, total: a.total,
      },
    })
  }

  if (action === 'pending') {
    const cid = Number(body.classroomId)
    if (!cid) return send(res, { ok: false, error: '缺少 classroomId' }, 400)
    const job = startJob('pending', `检查课程 ${cid}`, async () => {
      const r = await svc.pendingOf(cid)
      writeJson(path.join(DATA_DIR, `pending-${cid}.json`), { ...r, at: Date.now() })
      const todo = r.items.filter((i) => i.pending > 0).length
      logStep('pending', `课程「${r.name}」：${r.items.length} 份作业，${todo} 份待做`, { classroomId: cid })
      return { name: r.name, items: r.items.length, todo }
    })
    return send(res, { ok: true, job })
  }

  if (action === 'pendingAll') {
    const scoped = scopedCourses(body.allTerms === true)
    const list = scoped.list
    if (!list.length) return send(res, { ok: false, error: '还没有课程列表，先刷新课程' }, 400)
    const termNote = scoped.term ? `（${scoped.term.label}${body.allTerms === true ? '，含往期' : '，当前学期'}）` : ''
    const job = startJob('pendingAll', `查询课程作业 ${list.length} 门${termNote}`, async () => {
      let todoCourses = 0
      let todoItems = 0
      let failed = 0
      for (const c of list) {
        try {
          const r = await svc.pendingOf(c.classroomId)
          writeJson(path.join(DATA_DIR, `pending-${c.classroomId}.json`), { ...r, at: Date.now() })
          const todo = r.items.filter((i) => i.pending > 0).length
          if (todo) {
            todoCourses++
            todoItems += todo
          }
          logStep('pending', `课程「${r.name}」：${r.items.length} 份作业，${todo} 份待做`, { classroomId: c.classroomId })
        } catch (e) {
          failed++
          logStep('error', `课程「${c.name || c.classroomId}」查询失败：${String(e?.message || e).slice(0, 200)}`, { classroomId: c.classroomId })
        }
      }
      return { courses: list.length, todoCourses, todoItems, failed }
    })
    return send(res, { ok: true, job })
  }

  if (action === 'fetch') {
    const cid = Number(body.classroomId)
    const lid = Number(body.leafId)
    if (!cid || !lid) return send(res, { ok: false, error: '缺少 classroomId / leafId' }, 400)
    const job = startJob('fetch', `拉题 ${cid}/${lid}`, async () => {
      const ex = await fetchAndSave(cid, lid)
      // 拉题先落盘、立刻可见；AI 生成答案另起一个后台任务，不拖慢拉题
      if (body.autoAnswer !== false) {
        startJob('autoAnswer', `AI 生成答案 ${cid}/${lid}`, () => runAutoAnswer(cid, lid, loadAnswers(cid, lid) || ex))
      }
      return { title: ex.title, problems: ex.problems.length }
    })
    return send(res, { ok: true, job })
  }

  if (action === 'autoAnswer') {
    const cid = Number(body.classroomId)
    const lid = Number(body.leafId)
    if (!cid || !lid) return send(res, { ok: false, error: '缺少 classroomId / leafId' }, 400)
    const job = startJob('autoAnswer', `AI 生成答案 ${cid}/${lid}`, () =>
      runAutoAnswer(cid, lid, null, {
        withImages: body.withImages !== false,
        retry: body.retry !== false,
      }),
    )
    return send(res, { ok: true, job })
  }

  if (action === 'saveAnswers') {
    const cid = Number(body.classroomId)
    const lid = Number(body.leafId)
    if (!cid || !lid) return send(res, { ok: false, error: '缺少 classroomId / leafId' }, 400)
    const prev = loadAnswers(cid, lid) || {}
    const payload = {
      ...prev,
      classroomId: cid,
      leafId: lid,
      answers: body.answers || {},
      note: body.note || prev.note || '',
      savedAt: new Date().toISOString(),
    }
    if (body.images !== undefined) {
      payload.images = body.images || {}
      payload.imagesAt = new Date().toISOString()
    }
    saveAnswers(cid, lid, payload)
    logStep('answer', `保存答案 ${cid}/${lid}：${Object.keys(body.answers || {}).length} 题`, { classroomId: cid, leafId: lid })
    return send(res, { ok: true })
  }

  if (action === 'searchImages') {
    const cid = Number(body.classroomId)
    const lid = Number(body.leafId)
    const n = String(body.n ?? '')
    const query = String(body.query || '').trim()
    if (!cid || !lid) return send(res, { ok: false, error: '缺少 classroomId / leafId' }, 400)
    if (!n) return send(res, { ok: false, error: '缺少题号 n' }, 400)
    if (!query) return send(res, { ok: false, error: '缺少搜索关键词' }, 400)
    const job = startJob('image', `找图 ${cid}/${lid} #${n}`, async () => {
      const prev = loadAnswers(cid, lid) || {}
      const ex = prev.problems ? prev : await fetchAndSave(cid, lid)
      const { resolveImage } = await import('./images.js')
      const up = await resolveImage(svc.cookies(), query, { limit: body.limit || 8 })
      const card = { fileUrl: up.fileUrl, fileName: up.fileName || 'image.jpg' }
      saveAnswers(cid, lid, {
        ...ex,
        images: { ...(ex.images || {}), [n]: [...((ex.images || {})[n] || []), card] },
        imagesAt: new Date().toISOString(),
      })
      logStep('image', `找图 ${cid}/${lid} 第 ${n} 题「${query.slice(0, 30)}」：${card.fileName}`, { classroomId: cid, leafId: lid })
      return { n, query, image: card }
    })
    return send(res, { ok: true, job })
  }

  if (action === 'autoImages') {
    const cid = Number(body.classroomId)
    const lid = Number(body.leafId)
    if (!cid || !lid) return send(res, { ok: false, error: '缺少 classroomId / leafId' }, 400)
    const job = startJob('image', `AI 找配图 ${cid}/${lid}`, async () => {
      const prev = loadAnswers(cid, lid)
      if (!prev || !prev.problems) throw new Error('还没有拉题，先拉题')
      const kw = body.keywords && typeof body.keywords === 'object' ? body.keywords : prev.imagesKeywords || {}
      if (!Object.keys(kw).length) throw new Error('还没有图片关键词：先生成答案（AI 会给「要配图」的题配关键词）')
      const r = await resolveImages(prev, kw, { limit: body.limit || 8 })
      saveAnswers(cid, lid, {
        ...prev,
        images: { ...(prev.images || {}), ...r.images },
        imagesAt: new Date().toISOString(),
      })
      return { title: prev.title, images: Object.keys(r.images).length, failed: r.failed }
    })
    return send(res, { ok: true, job })
  }

  if (action === 'uploadImage') {
    const cid = Number(body.classroomId)
    const lid = Number(body.leafId)
    const n = String(body.n ?? '')
    if (!cid || !lid || !n) return send(res, { ok: false, error: '缺少 classroomId / leafId / 题号' }, 400)
    const dataUrl = String(body.dataUrl || '')
    const m = /^data:(image\/[\w.+-]+);base64,(.*)$/i.exec(dataUrl)
    if (!m) return send(res, { ok: false, error: '图片格式不对（需要 data:image/...;base64,...）' }, 400)
    const buf = Buffer.from(m[2], 'base64')
    if (buf.length > 10 * 1024 * 1024) return send(res, { ok: false, error: '图片太大（>10MB）' }, 400)
    const job = startJob('image', `上传图片 ${cid}/${lid} #${n}`, async () => {
      const { uploadImage, sniffImageType } = await import('./images.js')
      const kind = sniffImageType(buf)
      if (!kind) throw new Error('不是可识别的图片')
      const ext = kind.split('/')[1] === 'jpeg' ? 'jpg' : kind.split('/')[1]
      const up = await uploadImage(svc.cookies(), buf, kind, `upload-${Date.now()}.${ext}`)
      const prev = loadAnswers(cid, lid) || {}
      const card = { fileUrl: up.fileUrl, fileName: up.fileName || `upload.${ext}` }
      saveAnswers(cid, lid, {
        ...prev,
        images: { ...(prev.images || {}), [n]: [...((prev.images || {})[n] || []), card] },
        imagesAt: new Date().toISOString(),
      })
      logStep('image', `上传图片 ${cid}/${lid} 第 ${n} 题：${card.fileName}`, { classroomId: cid, leafId: lid })
      return { n, image: card }
    })
    return send(res, { ok: true, job })
  }

  if (action === 'autoRun') {
    if (autoRunActive) return send(res, { ok: false, error: '已经有一个「一键自动完成」在跑，等它结束或看任务列表' }, 409)
    const scoped = scopedCourses(body.allTerms === true)
    const list = scoped.list
    if (!list.length) return send(res, { ok: false, error: '还没有课程列表，先刷新课程' }, 400)
    const dry = body.dryRun !== false
    const limit = Math.max(1, Math.min(200, Number(body.limit) || 50))
    autoRunActive = true // 同步占位，避免同一 tick 两个请求都进来
    const job = startJob('autoRun', `一键自动完成（${list.length} 门课，${dry ? '演练' : '真提交'}）`, async () => {
      try {
        // 1) 逐门课查未完成，只刷新那一门课的 pending 文件
        const todo = []
        let failed = 0
        for (const c of list) {
          try {
            const r = await svc.pendingOf(c.classroomId)
            writeJson(path.join(DATA_DIR, `pending-${c.classroomId}.json`), { ...r, at: Date.now(), refreshedBy: 'autoRun' })
            const n = r.items.filter((i) => i.pending > 0).length
            logStep('pending', `课程「${r.name}」：${r.items.length} 份作业，${n} 份待做`, { classroomId: c.classroomId })
            for (const it of r.items) {
              if (it.pending > 0) todo.push({ ...it, courseName: c.name, classroomId: c.classroomId })
            }
          } catch (e) {
            failed++
            logStep('error', `课程「${c.name || c.classroomId}」查询失败：${String(e?.message || e).slice(0, 200)}`, { classroomId: c.classroomId })
          }
        }
        // 2) 最近截止优先
        const ts = (v) => { const n = Number(v); if (!n) return Infinity; return n < 1e12 ? n * 1000 : n }
        todo.sort((a, b) => ts(a.deadline) - ts(b.deadline))
        const picked = todo.slice(0, limit)
        logStep('auto', `待做 ${todo.length} 项，本次处理 ${picked.length} 项（最近截止优先）`)
        // 3) 逐份：拉题 → AI 作答 → 提交（按 dryRun）
        const done = []
        let skipped = 0
        for (const it of picked) {
          const cid = Number(it.classroomId)
          const lid = Number(it.leafId)
          const tag = `${cid}/${lid}`
          try {
            await fetchAndSave(cid, lid)
            await runAutoAnswer(cid, lid, loadAnswers(cid, lid))
            const r = await submitExercise({
              classroomId: cid,
              leafId: lid,
              dryRun: dry,
              onlyPending: true,
            })
            done.push({ classroomId: cid, leafId: lid, title: it.title, dryRun: r.dryRun, ok: r.ok !== false })
            logStep('auto', `${dry ? '演练' : '真提交'} ${tag}《${it.title}》：${String(r.text || '').slice(0, 160)}`, { classroomId: cid, leafId: lid })
            if (r.dryRun === false) {
              try {
                const p = await svc.pendingOf(cid)
                writeJson(path.join(DATA_DIR, `pending-${cid}.json`), { ...p, at: Date.now(), refreshedBy: 'autoRun' })
              } catch (e) {
                logStep('error', `复核课程 ${cid} 失败：${String(e?.message || e).slice(0, 160)}`)
              }
            }
          } catch (e) {
            skipped++
            logStep('error', `自动完成 ${tag} 失败：${String(e?.message || e).slice(0, 200)}`, { classroomId: cid, leafId: lid })
          }
        }
        return { courses: list.length, todo: todo.length, processed: done.length, skipped, failed, dryRun: dry }
      } finally {
        autoRunActive = false
      }
    })
    return send(res, { ok: true, job })
  }

  if (action === 'videos') {
    const cid = Number(body.classroomId)
    if (!cid) return send(res, { ok: false, error: '缺少 classroomId' }, 400)
    const job = startJob('videos', `检查视频进度 ${cid}`, async () => {
      const v = await watch.videosOf(cid)
      writeJson(path.join(DATA_DIR, `videos-${cid}.json`), { ...v, at: Date.now() })
      logStep('watch', `课程「${v.name}」视频进度 ${v.done}/${v.total}`, { classroomId: cid })
      return { name: v.name, total: v.total, done: v.done }
    })
    return send(res, { ok: true, job })
  }

  if (action === 'watchAll') {
    if (watch.isActive()) return send(res, { ok: false, error: '已经有一次刷课在跑' }, 409)
    const cid = body.classroomId ? Number(body.classroomId) : null
    const scoped = cid ? null : scopedCourses(body.allTerms === true)
    const termNote = scoped?.term ? `·${scoped.term.label}${body.allTerms === true ? '含往期' : '当前学期'}` : ''
    const job = startJob('watchAll', `一键刷课${cid ? `（课程 ${cid}）` : `（全部课程${termNote}）`}`, async () => {
      const r = await watch.watchAll({
        classroomId: cid || undefined,
        max: Number(body.max) || 0,
        timeoutMs: Number(body.timeoutMs) || undefined,
        allTerms: body.allTerms === true,
      })
      // 刷完刷新这些课程的视频清单
      for (const c of (r.scope === 'all' ? (scoped?.list || []) : [{ classroomId: cid }])) {
        try {
          const v = await watch.videosOf(c.classroomId)
          writeJson(path.join(DATA_DIR, `videos-${c.classroomId}.json`), { ...v, at: Date.now() })
        } catch {}
      }
      return { total: r.total, done: r.done, skipped: r.skipped, failed: r.failed }
    })
    return send(res, { ok: true, job })
  }

  if (action === 'watchOne') {
    const cid = Number(body.classroomId)
    const lid = Number(body.leafId)
    if (!cid || !lid) return send(res, { ok: false, error: '缺少 classroomId / leafId' }, 400)
    if (watch.isActive()) return send(res, { ok: false, error: '已经有一次刷课在跑' }, 409)
    const job = startJob('watchOne', `刷视频 ${cid}/${lid}`, async () => {
      const r = await watch.watchOne(cid, lid, { timeoutMs: Number(body.timeoutMs) || undefined })
      try {
        const v = await watch.videosOf(cid)
        writeJson(path.join(DATA_DIR, `videos-${cid}.json`), { ...v, at: Date.now() })
      } catch {}
      return { leafId: lid, done: r.done, skipped: r.skipped }
    })
    return send(res, { ok: true, job })
  }

  if (action === 'submit') {
    const cid = Number(body.classroomId)
    const lid = Number(body.leafId)
    if (!cid || !lid) return send(res, { ok: false, error: '缺少 classroomId / leafId' }, 400)
    const job = startJob('submit', `提交 ${cid}/${lid}`, async () => {
      const r = await submitExercise({
        classroomId: cid,
        leafId: lid,
        answers: body.answers,
        images: body.images,
        dryRun: body.dryRun,
        onlyPending: body.onlyPending !== false,
      })
      // 真提交成功后只刷新这一门课的待做清单（不扫全部课程，省时间）
      if (r.dryRun === false) {
        try {
          const p = await svc.pendingOf(cid)
          writeJson(path.join(DATA_DIR, `pending-${cid}.json`), { ...p, at: Date.now(), refreshedBy: 'submit' })
          logStep('pending', `提交后复核课程「${p.name}」：${p.items.filter((i) => i.pending > 0).length}/${p.items.length} 份待做`, {
            classroomId: cid,
            leafId: lid,
          })
        } catch (e) {
          logStep('error', `提交后复核课程 ${cid} 失败：${String(e?.message || e).slice(0, 160)}`, { classroomId: cid })
        }
      }
      return { text: r.text, dryRun: r.dryRun, ok: r.ok, bad: r.bad }
    })
    return send(res, { ok: true, job })
  }

  return send(res, { ok: false, error: `未知 action: ${action}` }, 400)
}

/** 本插件身份 + npm 兜底版本。真正的检查/更新由浏览器端直连 dshmarket 公开 API。 */
async function handleUpdate(req, res) {
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  const force = url.searchParams.get('npm') === '1'
  const npm = update.nativeAvailable() ? await update.nativeLatest(force) : await update.npmLatest(force)
  return send(res, { ok: true, self: update.installed(), npm, native: update.nativeAvailable() })
}

let nativeUpdateInFlight = null

/** 不依赖 dshmarket 的「一键更新」：走 DSH 自带的 pluginManager.updateBundle（同一套 pnpm/HMR 流程） */
async function handleNativeUpdate(req, res) {
  if (String(req.method || '').toUpperCase() !== 'POST') return send(res, { ok: false, error: 'POST only' }, 405)
  const body = await readBody(req)
  if (nativeUpdateInFlight) return send(res, { ok: false, busy: true, error: '更新正在进行中，请稍候' }, 409)
  try {
    const target = String((body && body.version) || '')
    nativeUpdateInFlight = update.nativeUpdate(target)
    const r = await nativeUpdateInFlight
    return send(res, { ok: true, result: r })
  } catch (e) {
    return send(res, { ok: false, error: String((e && e.message) || e).slice(0, 500) }, 500)
  } finally {
    nativeUpdateInFlight = null
  }
}

function handleQr(req, res) {
  for (const name of ['login-qr.png', 'login-qr.jpg']) {
    const f = path.join(DATA_DIR, name)
    if (fs.existsSync(f)) {
      const buf = fs.readFileSync(f)
      res.writeHead(200, {
        'content-type': name.endsWith('.png') ? 'image/png' : 'image/jpeg',
        'cache-control': 'no-store',
      })
      res.end(buf)
      return
    }
  }
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
  res.end('no qr')
}

/** 在宿主 webServer 上挂路由（可选服务，没有就跳过） */
export function registerRoutes(ctx, web) {
  const server = web || ctx.webServer
  if (!server || typeof server.register !== 'function') return
  hostCtx = ctx
  const routes = [
    [`${PREFIX}/state`, handleState],
    [`${PREFIX}/action`, handleAction],
    [`${PREFIX}/qr`, handleQr],
    [`${PREFIX}/update`, handleUpdate],
    [`${PREFIX}/native-update`, handleNativeUpdate],
  ]
  for (const [p, h] of routes) {
    try {
      ctx.effect(() =>
        server.register({
          kind: 'exact',
          path: p,
          handler: async (req, res) => {
            try {
              if (guard(req, res)) return
              await h(req, res)
            } catch (e) {
              try {
                send(res, { ok: false, error: String(e?.message || e) }, 500)
              } catch {}
            }
          },
        }),
      )
    } catch (e) {
      try {
        ctx.logger?.warn?.(`[dsh-yuketang] route ${p} failed: ${e.message}`)
      } catch {}
    }
  }
}
