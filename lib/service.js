import path from 'node:path'
import { CookieJar, readJson, writeJson, DATA_DIR, ensureDir, sleep, httpJson } from './http.js'
import * as api from './api.js'
import * as term from './term.js'
import { hasPrivateUse } from './font.js'
import * as site from './site.js'

/** 当前站点 origin（随站点模板切换，见 lib/site.js） */
const O = () => site.origin()

ensureDir()
export let dryRunDefault = true
export function setDryRunDefault(v) { dryRunDefault = v !== false }
let jar = null
/** 每个站点一套 cookie 文件：changjiang 沿用老的 cookies.json，其它站用 cookies-<host>.json。
 *  否则切站后拿着 A 站的 session 去请求 B 站，永远「明明是别人没登录」。 */
const jars = new Map()
export function cookies() {
  const origin = O()
  let j = jars.get(origin)
  if (j) return j
  const host = (() => {
    try {
      return new URL(origin).hostname
    } catch {
      return 'default'
    }
  })()
  const file = host === 'changjiang.yuketang.cn'
    ? path.join(DATA_DIR, 'cookies.json')
    : path.join(DATA_DIR, `cookies-${host}.json`)
  j = new CookieJar(file)
  jars.set(origin, j)
  jar = j
  return j
}

/** 清掉当前站点的 cookie（退出登录用） */
export function logout() {
  cookies().clear()
  memCache.clear()
}

export async function status() {
  const me = await api.whoami(cookies(), O())
  let qr = null
  try {
    const fs = await import('node:fs')
    const f = path.join(DATA_DIR, 'login-qr.png')
    if (fs.existsSync(f)) qr = f
  } catch {}
  return { loggedIn: !!me, account: me, qrImage: qr }
}

export async function loginQr() {
  const r = await api.startQrLogin(cookies(), O())
  return r
}

export async function loginPoll() {
  return api.pollQrLogin(cookies(), O())
}

export async function courses() {
  const list = await api.listCourses(cookies(), O())
  writeJson(path.join(DATA_DIR, 'courses.json'), list)
  return list
}

/** 课程列表 + 学期标注（isCurrent 按当前日期推出来的学期判定） */
export async function coursesAnnotated() {
  const list = await courses()
  const a = term.annotateCourses(list)
  writeJson(path.join(DATA_DIR, 'terms.json'), { at: Date.now(), code: a.code, label: a.label, computed: a.computed, fallback: a.fallback, total: a.total, counted: a.counted })
  return a
}

/* ---------- 轻量内存缓存：同一次操作里少打几次网络 ---------- */
const memCache = new Map()
/** 换站点 / 重新登录后把内存缓存清空，免得拿着上一站的目录与作业清单 */
export function resetCaches() {
  memCache.clear()
}
function cached(key, ttlMs, fn) {
  const hit = memCache.get(key)
  if (hit && Date.now() - hit.at < ttlMs) return Promise.resolve(hit.value)
  return Promise.resolve(fn()).then((value) => {
    memCache.set(key, { at: Date.now(), value })
    return value
  })
}

export async function chapterOf(classroomId) {
  return cached(`chapter:${classroomId}`, 3 * 60 * 1000, async () => {
    const r = await api.fetchChapter(cookies(), O(), classroomId)
    writeJson(path.join(DATA_DIR, `chapter-${classroomId}.json`), r)
    return r
  })
}

/** 作业清单（learn logs），得到 leaf_id -> assignment_id 映射 */
export async function assignmentMap(classroomId) {
  return cached(`amap:${classroomId}`, 3 * 60 * 1000, async () => {
    const map = new Map()
    for (let p = 0; p < 20; p++) {
      const r = await httpJson(
        cookies(),
        `${O()}/v2/api/web/logs/learn/${classroomId}?actype=-1&page=${p}&offset=20&sort=-1`,
        { headers: api.yktHeaders(O(), `${O()}/v2/web/studentLog/${classroomId}`) },
      )
      const acts = r.json?.data?.activities || []
      if (!acts.length) break
      for (const a of acts) {
        const c = a.content || {}
        if (c.leaf_type_id && c.leaf_id) {
          map.set(String(c.leaf_id), { leafId: c.leaf_id, aid: c.leaf_type_id, title: String(a.title || '').trim() })
        }
      }
      if (!r.json?.data?.has_more) break
      await sleep(100)
    }
    return map
  })
}

/**
 * 某门课所有题目的完成情况（不解题，只判断）。
 * 返回 [{leafId, aid, title, deadline, total, done}]
 */
export async function pendingOf(classroomId, opts = {}) {
  const { limit = 100 } = opts
  const ch = await chapterOf(classroomId)
  const amap = await assignmentMap(classroomId)
  const targets = ch.leaves.filter(
    (l) => api.HOMEWORK_LEAF_TYPES.includes(l.leafType) && l.isLocked !== true,
  )
  const out = []
  let n = 0
  for (const leaf of targets) {
    if (n++ >= limit) break
    const info = await api.leafInfo(cookies(), O(), classroomId, leaf.leafId)
    if (!info) continue
    const skuId = info.sku_id || info.skuId
    const aid = amap.get(String(leaf.leafId))?.aid || info.content_info?.leaf_type_id || info.leaf_type_id
    const entry = {
      classroomId,
      leafId: leaf.leafId,
      aid,
      skuId,
      title: leaf.name,
      typeName: leaf.typeName,
      deadline: info.score_deadline ?? info.content_info?.score_deadline ?? null,
      total: 0,
      done: 0,
      pending: 0,
    }
    if (skuId && aid) {
      try {
        const ex = await api.exerciseList(cookies(), O(), classroomId, aid, skuId, leaf.leafId)
        const probs = ex.problems || []
        entry.total = probs.length
        entry.done = probs.filter((p) => Number(p.user?.my_count) > 0).length
        entry.pending = entry.total - entry.done
        entry.problemIds = probs.map((p) => p.problem_id)
      } catch (e) {
        entry.error = String(e.message || e).slice(0, 200)
      }
    }
    out.push(entry)
    await sleep(opts.delayMs ?? 150)
  }
  return { classroomId, name: ch.name, items: out }
}

export async function fetchExercise(classroomId, leafId, aidHint) {
  const ch = await chapterOf(classroomId)
  const leaf = ch.leaves.find((l) => String(l.leafId) === String(leafId))
  if (!leaf) throw new Error(`leaf ${leafId} 不在课程 ${classroomId} 的目录里`)
  const [amap, info] = await Promise.all([
    assignmentMap(classroomId),
    api.leafInfo(cookies(), O(), classroomId, leafId),
  ])
  const skuId = info?.sku_id
  const aid = aidHint || amap.get(String(leafId))?.aid || info?.content_info?.leaf_type_id
  if (!skuId || !aid) {
    throw new Error(`缺少 skuId(${skuId}) 或 assignmentId(${aid})`)
  }
  const data = await api.exerciseList(cookies(), O(), classroomId, aid, skuId, leafId)
  let problems = (data.problems || []).map((p, i) => api.simplifyProblem(p, i))

  // 加密字体：2026-12 这版是把正常汉字码点换成别的字形（不是私用区），所以只要返回了 font 就解
  let fontDecoded = false
  let fontError = null
  const fontUrl = typeof data.font === 'string' ? data.font : data.font?.url
  if (fontUrl) {
    try {
      const { buildGlyphMap, decodeProblems } = await import('./font.js')
      const map = await buildGlyphMap(fontUrl)
      problems = decodeProblems(problems, map)
      fontDecoded = map.size > 0
    } catch (e) {
      fontError = String(e.message || e).slice(0, 300)
    }
  }

  return {
    fontDecoded,
    fontError,
    classroomId,
    leafId: Number(leafId),
    aid,
    skuId,
    title: leaf.name,
    typeName: leaf.typeName,
    deadline: info?.score_deadline ?? null,
    problems,
    unsupported: problems.filter(
      (p) => p.options.length === 0 && (p.typeText || '').match(/填空|简答|问答|主观|计算|解答|论述|程序|实验/),
    ).map((p) => p.n),
  }
}

export async function submitBatch({ classroomId, leafId, exerciseId, answerDict }) {
  const r = await api.batchApply(cookies(), O(), { classroomId, leafId, exerciseId, answerDict })
  return r
}

/** 重新读取一次作业，确认哪些题已作答（提交后校验用） */
export async function verifyDone(classroomId, leafId) {
  const ex = await fetchExercise(classroomId, leafId)
  return {
    total: ex.problems.length,
    done: ex.problems.filter((p) => p.done).length,
    pending: ex.problems.filter((p) => !p.done).map((p) => p.n),
  }
}

