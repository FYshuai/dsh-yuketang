/**
 * 刷网课（视频学习）模块。
 *
 * 实测（2026-12-24，长江雨课堂）：
 *  - 观看进度看 /video-log/get_video_watched_record/?cid=<courseId>&classroom_id=<cid>&user_id=<uid>，
 *    返回 { <leafId>: {completed, rate, last_point, video_length, result:[{s,e}]} }；
 *  - 心跳走 POST /video-log/heartbeat/ {"heart_data":[{...}]}，
 *    事件序列 loadstart / loadeddata / play / playing / heartbeat(每 5s 一条 cp) / pause / videoend，
 *    ts = 开始时刻(ms) + 事件偏移(ms)，cp 是秒数；
 *  - 单次请求可带整段事件（实测 200 条一批，服务端 30~60s 后把进度写满），
 *    所以「秒刷」是可行的；逐条实时心跳反而没有被记上（不要用那套）。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { CookieJar, DATA_DIR, httpJson, sleep } from './http.js'
import * as api from './api.js'
import * as term from './term.js'
import { logStep } from './log.js'
import * as site from './site.js'

/** 当前站点 origin（站点模板可切，见 lib/site.js） */
const O = () => site.origin()
const STATE_FILE = path.join(DATA_DIR, 'watch-state.json')

let jar = null
function cookies() {
  if (!jar) jar = new CookieJar(path.join(DATA_DIR, 'cookies.json'))
  return jar
}

/* ---------------- 视频清单 / 完成情况 ---------------- */

/** 整门课的视频节点（leafType=0）与观看记录合并 */
export async function videosOf(classroomId) {
  const cid = Number(classroomId)
  const ch = await api.fetchChapter(cookies(), O(), cid)
  const me = await api.whoami(cookies(), O())
  if (!me) throw new Error('未登录：先扫码登录雨课堂')
  const vids = ch.leaves.filter((l) => l.leafType === 0 && l.isLocked !== true)
  const r = await httpJson(
    cookies(),
    `${O()}/video-log/get_video_watched_record/?cid=${ch.courseId}&classroom_id=${cid}&user_id=${me.id}`,
    { headers: api.yktHeaders(O()) },
  )
  const rec = r.json && typeof r.json === 'object' ? r.json : {}
  const items = vids.map((v, i) => {
    const d = rec[v.leafId] || rec[String(v.leafId)] || null
    const done = !!d && String(d.completed) === '1' && Number(d.rate || 0) >= 1
    return {
      n: i + 1,
      leafId: v.leafId,
      name: v.name,
      done,
      rate: d ? Number(d.rate || 0) : 0,
      last: d ? Number(d.last_point || 0) : 0,
      length: d ? Number(d.video_length || 0) : 0,
    }
  })
  return {
    classroomId: cid,
    name: ch.name,
    userId: me.id,
    courseId: ch.courseId,
    universityId: ch.universityId,
    total: items.length,
    done: items.filter((i) => i.done).length,
    items,
  }
}

/* ---------------- 时长 / 心跳 ---------------- */

/** 时长上限：超过 6 小时的肯定是脏数据，按 6 小时截断，避免事件爆炸 */
const MAX_DUR = 6 * 3600
function clampDur(d) {
  const n = Number(d)
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.min(Math.floor(n), MAX_DUR)
}

/** 只从响应体读最多 max 字节，读完立即取消流 */
async function readAtMost(res, max) {
  const reader = res.body?.getReader?.()
  if (!reader) return Buffer.alloc(0)
  const parts = []
  let total = 0
  try {
    while (total < max) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      parts.push(Buffer.from(value))
      if (total >= max) break
    }
  } finally {
    try { await reader.cancel() } catch {}
  }
  return Buffer.concat(parts, Math.min(total, max)).subarray(0, max)
}

/** 从 mp4 的 mvhd 里读时长（秒）。失败返回 0 */
function parseMp4Duration(buf) {
  const idx = buf.indexOf('mvhd')
  if (idx < 0 || idx + 32 > buf.length) return 0
  const ver = buf[idx + 4]
  let ts, dur
  try {
    if (ver === 1) {
      ts = buf.readUInt32BE(idx + 4 + 20)
      dur = Number(buf.readBigUInt64BE(idx + 4 + 24))
    } else {
      ts = buf.readUInt32BE(idx + 4 + 12)
      dur = buf.readUInt32BE(idx + 4 + 16)
    }
  } catch {
    return 0
  }
  if (!ts || !isFinite(dur)) return 0
  return dur / ts
}

async function durationOf(info) {
  const cc = info?.content_info?.media?.ccid
  if (!cc) return 0
  try {
    const r = await httpJson(
      cookies(),
      `${O()}/api/open/audiovideo/playurl?video_id=${cc}&provider=cc&file_type=1&is_single=0&domain=${new URL(O()).hostname}`,
      { headers: api.yktHeaders(O()) },
    )
    const srcs = r.json?.data?.playurl?.sources || {}
    const url = srcs.quality20?.[0] || srcs.quality10?.[0] || Object.values(srcs)[0]?.[0]
    if (!url) return 0
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 20000)
    try {
      const head = await fetch(url, { headers: { Range: 'bytes=0-1048575' }, signal: ctrl.signal })
      // CDN 忽略 Range 时会回 200 整段文件：只读前 1MB，不把整段视频读进内存
      const len = Number(head.headers.get('content-length') || 0)
      if (head.status !== 206 && len > 2 * 1024 * 1024) {
        try { await head.body?.cancel() } catch {}
        return 0
      }
      const buf = await readAtMost(head, 1024 * 1024)
      const sec = parseMp4Duration(buf)
      return clampDur(Math.floor(sec))
    } finally {
      clearTimeout(timer)
    }
  } catch {
    return 0
  }
}

function randomSuffix() {
  return crypto.randomBytes(3).toString('hex')
}

/** 构造整段观看事件并提交（分批 200 条） */
async function pushHeartbeat(info, cid, me, dur, signal) {
  const cc = info.content_info?.media?.ccid || ''
  const uv = info.university_id || 3132
  const csrf = cookies().get('csrftoken')
  const lid = Number(info.id)
  const pg = `${lid}_${Math.floor(1048576 * (1 + Math.random())).toString(36)}`
  const base = {
    i: 5,
    p: 'web',
    n: 'ali-cdn.xuetangx.com',
    lob: 'ykt',
    u: info.user_id || me.id,
    uip: '',
    c: info.course_id,
    v: lid,
    skuid: info.sku_id,
    classroomid: String(cid),
    cc,
    d: dur,
    pg,
    t: 'video',
    cards_id: 0,
    slide: 0,
    v_url: '',
    fp: 0,
    tp: 0,
    sp: 1,
  }
  const t0 = Date.now() - dur * 1000 - 3000
  const seq = [
    ['loadstart', 0, 0],
    ['loadeddata', 0, 500],
    ['play', 0, 1000],
    ['playing', 0, 1100],
  ]
  for (let p = 5; p <= dur; p += 5) seq.push(['heartbeat', p, 1100 + p * 1000])
  seq.push(['pause', dur, 1200 + dur * 1000])
  seq.push(['videoend', dur, 1300 + dur * 1000])

  const hdrs = {
    'University-Id': String(uv),
    'Classroom-Id': String(cid),
    'X-Csrftoken': csrf,
    xtbz: 'ykt',
    referer: `${O()}/`,
    origin: O(),
    'content-type': 'application/json',
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
  }
  // 补上服务端会认的那几个 cookie（不加的话心跳回 {} 但不记账）
  const cookieHdr = [
    ...cookies()
      .header(O())
      .split('; ')
      .filter((s) => s && !/^(university_id|uv_id|classroom_id|classroomId|platform_id)=/.test(s)),
    `university_id=${uv}`,
    `uv_id=${uv}`,
    `classroom_id=${cid}`,
    `classroomId=${cid}`,
    'platform_id=3',
  ].join('; ')

  let sq = 0
  for (let off = 0; off < seq.length; off += 200) {
    if (signal?.aborted) throw new Error('已取消')
    const evs = seq.slice(off, off + 200).map(([et, cp, o]) => ({
      ...base,
      et,
      cp,
      ts: t0 + o,
      sq: ++sq,
      d: et === 'loadstart' ? 0 : dur,
    }))
    await httpJson(cookies(), `${O()}/video-log/heartbeat/`, {
      method: 'POST',
      headers: { ...hdrs, cookie: cookieHdr },
      body: JSON.stringify({ heart_data: evs }),
    })
    await sleep(300)
  }
}

/** 等进度写满（最长 timeoutMs，夹在 5s~10min 之间） */
function clampWait(ms) {
  const n = Number(ms)
  if (!Number.isFinite(n) || n <= 0) return 90000
  return Math.min(Math.max(Math.floor(n), 5000), 10 * 60 * 1000)
}

async function waitDone(cid, courseId, uid, leafId, timeoutMs = 90000) {
  const budget = clampWait(timeoutMs)
  const start = Date.now()
  let last = null
  while (Date.now() - start < budget) {
    await sleep(Math.min(4000, Math.max(0, budget - (Date.now() - start))))
    if (Date.now() - start >= budget) break
    const left = Math.max(3000, budget - (Date.now() - start))
    try {
      const r = await httpJson(
        cookies(),
        `${O()}/video-log/get_video_watched_record/?cid=${courseId}&classroom_id=${cid}&leaf_id=${leafId}&user_id=${uid}`,
        { headers: api.yktHeaders(O()), timeoutMs: Math.min(left, 20000) },
      )
      const d = r.json?.[leafId] || r.json?.[String(leafId)]
      last = d || null
      if (d && String(d.completed) === '1' && Number(d.rate || 0) >= 1) return { done: true, rec: d }
    } catch {}
  }
  return { done: false, rec: last }
}

/** 刷一个视频（加锁：同一时间只允许一个刷课动作） */
export async function watchOne(classroomId, leafId, opts = {}) {
  if (active) throw new Error('已经有一次刷课在跑')
  if (!acquireLock()) throw new Error('另一个进程正在刷课，等它结束')
  active = true
  try {
    return await watchOneInner(classroomId, leafId, opts)
  } finally {
    active = false
    releaseLock()
  }
}

async function watchOneInner(classroomId, leafId, opts = {}) {
  const cid = Number(classroomId)
  const lid = Number(leafId)
  const me = await api.whoami(cookies(), O())
  if (!me) throw new Error('未登录：先扫码登录雨课堂')
  const info = await api.leafInfo(cookies(), O(), cid, lid)
  if (!info) throw new Error(`拿不到视频节点 ${cid}/${lid}`)
  const courseId = info.course_id

  // 已看完就不动
  try {
    const r = await httpJson(
      cookies(),
      `${O()}/video-log/get_video_watched_record/?cid=${courseId}&classroom_id=${cid}&leaf_id=${lid}&user_id=${me.id}`,
      { headers: api.yktHeaders(O()) },
    )
    const d = r.json?.[lid] || r.json?.[String(lid)]
    if (d && String(d.completed) === '1' && Number(d.rate || 0) >= 1) {
      return { leafId: lid, name: info.name, skipped: true, done: true, rec: d }
    }
  } catch {}

  let dur = await durationOf(info)
  if (!dur) {
    // 兜底：观看记录里的 video_length
    try {
      const r = await httpJson(
        cookies(),
        `${O()}/video-log/get_video_watched_record/?cid=${courseId}&classroom_id=${cid}&leaf_id=${lid}&user_id=${me.id}`,
        { headers: api.yktHeaders(O()) },
      )
      const d = r.json?.[lid] || r.json?.[String(lid)]
      if (d && Number(d.video_length) > 0) dur = Math.floor(Number(d.video_length))
    } catch {}
  }
  if (!dur) throw new Error(`读不到视频 ${lid} 的时长`)
  dur = clampDur(dur)

  await pushHeartbeat(info, cid, me, dur, opts.signal)
  const w = await waitDone(cid, courseId, me.id, lid, opts.timeoutMs ?? 90000)
  return {
    leafId: lid,
    name: info.name,
    duration: dur,
    skipped: false,
    done: w.done,
    rec: w.rec,
  }
}

/* ---------------- 一键刷完 ---------------- */

let active = false
const LOCK_FILE = path.join(DATA_DIR, 'watch.lock')

/** 跨进程锁：两个 DSH/CLI 实例同时刷课会重复发心跳、互相覆盖 state 和 cookie */
function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
function acquireLock() {
  for (let i = 0; i < 2; i++) {
    try {
      const fd = fs.openSync(LOCK_FILE, 'wx')
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }))
      fs.closeSync(fd)
      return true
    } catch (e) {
      if (e.code !== 'EEXIST') return false
      let info = null
      try {
        info = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'))
      } catch {}
      // 锁过期（>30 分钟）或持有进程已不在 → 当残留清掉重试一次
      const stale = !info || !info.pid || !alive(info.pid) || Date.now() - Number(info.at || 0) > 30 * 60 * 1000
      if (!stale) return false
      try {
        fs.unlinkSync(LOCK_FILE)
      } catch {}
    }
  }
  return false
}
function releaseLock() {
  try {
    const info = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'))
    if (info.pid === process.pid) fs.unlinkSync(LOCK_FILE)
  } catch {}
}

export function isActive() {
  return active
}
export function loadState() {
  const s =
    readJsonSafe(STATE_FILE) || { at: 0, running: false, total: 0, done: 0, failed: 0, current: '', items: [], errors: [] }
  // 进程崩过 / 插件重载过：文件里 running 还是 true，但内存里 active 已经 false
  if (s && s.running && !active) {
    s.running = false
    s.current = ''
    s.error = s.error || '上次刷课中途被打断'
  }
  return s
}
function readJsonSafe(f) {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'))
  } catch {
    return null
  }
}
function slimState(s) {
  if (s.items && s.items.length > 500) s.items = s.items.slice(-500)
  if (s.errors && s.errors.length > 100) s.errors = s.errors.slice(-100)
  return s
}
function saveState(s) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true })
    fs.writeFileSync(STATE_FILE, JSON.stringify(slimState(s), null, 2))
  } catch {}
}

/**
 * 一键刷完：classroomId 给了只刷这门，不给就刷 courses.json 里所有课程。
 * 只处理未看完的视频；逐条串行，边刷边写 watch-state.json（面板读它）。
 */
export async function watchAll(opts = {}) {
  if (active) throw new Error('已经有一次刷课在跑')
  if (!acquireLock()) throw new Error('另一个进程正在刷课，等它结束')
  active = true
  const state = {
    at: Date.now(),
    running: true,
    scope: opts.classroomId ? [Number(opts.classroomId)] : 'all',
    courses: [],
    total: 0,
    done: 0,
    skipped: 0,
    failed: 0,
    current: '',
    items: [],
    errors: [],
  }
  saveState(state)
  try {
    let list = []
    if (opts.classroomId) {
      const cid = Number(opts.classroomId)
      list = [{ classroomId: cid, name: '' }]
    } else {
      list = readJsonSafe(path.join(DATA_DIR, 'courses.json')) || []
      if (!Array.isArray(list)) list = []
      if (!list.length) throw new Error('还没有课程列表：先刷新课程')
      // 默认只刷「当前学期」（按日期推出来的学期编码），allTerms 才含往期
      if (!opts.allTerms) {
        const a = term.annotateCourses(list)
        list = a.courses.filter((c) => c.isCurrent)
        state.term = { code: a.code, label: a.label, fallback: a.fallback, total: a.total, counted: list.length }
        logStep('watch', `当前学期 ${a.label}：${list.length}/${a.total} 门课纳入本次刷课`)
      }
    }

    // 1) 汇总未看完的视频
    const todo = []
    for (const c of list) {
      try {
        const v = await videosOf(c.classroomId)
        state.courses.push({ classroomId: v.classroomId, name: v.name, total: v.total, done: v.done })
        const inc = v.items.filter((i) => !i.done)
        for (const it of inc) {
          todo.push({ classroomId: v.classroomId, courseId: v.courseId, userId: v.userId, ...it })
        }
        logStep('watch', `课程「${v.name}」：视频 ${v.done}/${v.total} 已看完，待刷 ${inc.length}`, {
          classroomId: v.classroomId,
        })
      } catch (e) {
        state.errors.push({ classroomId: c.classroomId, error: String(e?.message || e).slice(0, 200) })
        logStep('error', `课程「${c.name || c.classroomId}」视频清单失败：${String(e?.message || e).slice(0, 160)}`, {
          classroomId: c.classroomId,
        })
      }
      await sleep(150)
    }
    state.total = todo.length
    if (opts.max && Number(opts.max) > 0) todo.length = Math.min(todo.length, Number(opts.max))
    state.planned = todo.length
    saveState(state)
    logStep('watch', `待刷视频 ${state.total} 个，本次处理 ${todo.length} 个，开始一键刷课…`)

    // 2) 逐个刷
    for (const it of todo) {
      if (opts.signal?.aborted) break
      state.current = `${it.name}（${it.classroomId}/${it.leafId}）`
      saveState(state)
      try {
        const r = await watchOneInner(it.classroomId, it.leafId, { timeoutMs: opts.timeoutMs })
        if (r.skipped) state.skipped++
        else if (r.done) state.done++
        else {
          state.failed++
          state.errors.push({ leafId: it.leafId, error: '心跳已发但进度没写满' })
        }
        state.items.push({ classroomId: it.classroomId, leafId: it.leafId, name: it.name, done: !!r.done, skipped: !!r.skipped })
        logStep('watch', `视频「${it.name}」${r.done ? (r.skipped ? '本来就看完' : '已刷完') : '没刷上'}`, {
          classroomId: it.classroomId,
          leafId: it.leafId,
        })
      } catch (e) {
        state.failed++
        state.items.push({ classroomId: it.classroomId, leafId: it.leafId, name: it.name, done: false, error: String(e?.message || e).slice(0, 160) })
        state.errors.push({ leafId: it.leafId, error: String(e?.message || e).slice(0, 200) })
        logStep('error', `视频「${it.name}」刷课失败：${String(e?.message || e).slice(0, 160)}`, {
          classroomId: it.classroomId,
          leafId: it.leafId,
        })
      }
      saveState(state)
      await sleep(300)
    }
    state.running = false
    state.current = ''
    state.finishedAt = Date.now()
    saveState(state)
    logStep('watch', `刷课结束：成功 ${state.done}，跳过 ${state.skipped}，失败 ${state.failed}`)
    return state
  } catch (e) {
    state.running = false
    state.error = String(e?.message || e)
    state.finishedAt = Date.now()
    saveState(state)
    throw e
  } finally {
    active = false
    releaseLock()
  }
}


