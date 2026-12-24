import { http, httpJson, httpBytes, sleep, readJson, writeJson, DATA_DIR } from './http.js'
import path from 'node:path'
import * as site from './site.js'

/** 兼容旧调用方：当前站点 origin（动态，随模板切换） */
export function currentOrigin() { return site.origin() }
export const ORIGIN = 'https://changjiang.yuketang.cn'

const QR_STATE_FILE = path.join(DATA_DIR, 'login-state.json')

export function yktHeaders(origin = site.origin(), referer) {
  return {
    xtbz: 'ykt',
    origin,
    referer: referer || `${origin}/v2/web/index`,
  }
}

/** 判断登录态：返回账号信息或 null。 */
export async function whoami(jar, origin = site.origin()) {
  try {
    const r = await httpJson(jar, `${origin}/api/v3/user/basic-info`, { headers: yktHeaders(origin) })
    if (r.json?.code === 0 && r.json?.data?.id) return r.json.data
  } catch {}
  return null
}

/* ---------------- 微信扫码登录 ---------------- */

export async function startQrLogin(jar, origin = site.origin()) {
  // 先访问页面拿 csrftoken 等基础 cookie
  await http(jar, `${origin}/`, { headers: { referer: `${origin}/` } }).catch(() => {})
  await http(jar, `${origin}/v/course_meta/user_info`, { headers: { referer: `${origin}/` } }).catch(() => {})

  const auth = await httpJson(jar, `${origin}/api/v3/user/login/wechat-auth-param`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin,
      referer: `${origin}/login/wechat`,
    },
    body: '',
  })
  if (auth.json?.code !== 0 || !auth.json?.data?.appId) {
    throw new Error(`获取微信登录参数失败: ${auth.text.slice(0, 300)}`)
  }
  const { appId, state, redirectUri } = auth.json.data
  const redirect = redirectUri || `${origin}/api/v3/user/login/wechat-web-callback`

  const q = new URLSearchParams({
    appid: appId,
    scope: 'snsapi_login',
    redirect_uri: redirect,
    state,
    login_type: 'jssdk',
    self_redirect: 'true',
    styletype: '',
    sizetype: '',
    bgcolor: '',
    rst: '',
    ts: '',
    stylelite: '1',
  })
  const page = await http(jar, `https://open.weixin.qq.com/connect/qrconnect?${q}`, {
    headers: { referer: `${origin}/` },
  })
  const text = page.text || ''
  let uuid = ''
  const m1 = text.match(/QRLogin\.uuid\s*=\s*"([^"]+)"/) || text.match(/uuid\s*[:=]\s*"([A-Za-z0-9_-]{10,})"/)
  if (m1) uuid = m1[1]
  if (!uuid) {
    const m2 = text.match(/\?uuid=([A-Za-z0-9_-]+)/)
    if (m2) uuid = m2[1]
  }
  if (!uuid) throw new Error(`未能从微信登录页解析出二维码 uuid（页面长度 ${text.length}）`)

  const img = await httpBytes(jar, `https://open.weixin.qq.com/connect/qrcode/${uuid}`, {
    headers: { referer: `https://open.weixin.qq.com/` },
  })
  // 微信返回的其实是 JPEG，按魔数决定后缀，避免图片查看器误判格式
  const isPng = img.buffer[0] === 0x89 && img.buffer[1] === 0x50
  const ext = isPng ? 'png' : 'jpg'
  const qrFile = path.join(DATA_DIR, `login-qr.${ext}`)
  const fs = await import('node:fs')
  fs.mkdirSync(DATA_DIR, { recursive: true })
  fs.writeFileSync(qrFile, img.buffer)
  for (const other of ['login-qr.png', 'login-qr.jpg']) {
    if (other !== `login-qr.${ext}`) { try { fs.unlinkSync(path.join(DATA_DIR, other)) } catch {} }
  }

  const state_ = { uuid, state, redirect: redirect, origin, at: new Date().toISOString() }
  writeJson(QR_STATE_FILE, state_)
  return { qrFile, uuid, state }
}

/** 轮询登录：返回 {done, scanned, error} */
export async function pollQrLogin(jar, origin = site.origin()) {
  const st = readJson(QR_STATE_FILE)
  if (!st?.uuid) throw new Error('没有进行中的扫码登录，请先调用 ykt_login action=qr')
  /* 二维码是某个站点发起的：换站之后旧二维码不能拿去另一个站回调 */
  if (st.origin && st.origin !== origin) {
    throw new Error(`这个二维码是 ${st.origin} 的，当前站点是 ${origin}，请重新获取登录二维码`)
  }
  const r = await http(
    jar,
    `https://lp.open.weixin.qq.com/connect/l/qrconnect?uuid=${encodeURIComponent(st.uuid)}&_=${Date.now()}`,
    { headers: { referer: `https://open.weixin.qq.com/` } },
  )
  const text = r.text || ''
  const errcode = Number((text.match(/wx_errcode\s*=\s*(\d+)/) || [])[1] || 0)
  if (errcode === 408 || text.includes('408')) {
    return { done: false, scanned: false, errcode: 408 }
  }
  if (errcode === 404) return { done: false, scanned: true, errcode: 404 }
  if (errcode === 405) {
    const code = (text.match(/wx_code\s*=\s*['"]([^'"]+)['"]/) || [])[1]
    if (!code) return { done: false, scanned: true, errcode: 405, error: '微信已确认但未返回 code' }
    // 换取雨课堂会话
    const url = `${origin}/api/v3/user/login/wechat-web-callback?path=${encodeURIComponent(
      '/authorize/wx-qrlogin?success=1',
    )}&code=${encodeURIComponent(code)}&state=${encodeURIComponent(st.state || '')}`
    // 回调返回 302 并在这一次响应里 Set-Cookie 种会话；必须 manual 才能拿到那组 Set-Cookie，
    // 跟随跳转会让 fetch 丢掉中间响应的头（jar 只吸到最终响应）。
    let cbStatus = 0
    let cbLocation = ''
    try {
      const cb = await http(jar, url, { redirect: 'manual', headers: { referer: `${origin}/` } })
      cbStatus = cb.status
      cbLocation = cb.headers.get('location') || ''
    } catch (e) {
      cbStatus = -1
    }
    const me = await whoami(jar, origin)
    if (me) {
      try {
        fs.unlinkSync(QR_STATE_FILE)
      } catch {}
      writeJson(path.join(DATA_DIR, 'account.json'), { ...me, at: new Date().toISOString() })
      return { done: true, scanned: true, account: me, callbackStatus: cbStatus }
    }
    return {
      done: false,
      scanned: true,
      errcode: 405,
      error: `兑换会话未成功（callback HTTP ${cbStatus}）`,
    }
  }
  return { done: false, scanned: false, errcode, raw: text.slice(0, 200) }
}

/* ---------------- 课程 / 目录 ---------------- */

export async function listCourses(jar, origin = site.origin()) {
  const r = await httpJson(jar, `${origin}/v2/api/web/courses/list?identity=2`, { headers: yktHeaders(origin) })
  if (r.json?.errcode !== 0 || !Array.isArray(r.json?.data?.list)) {
    throw new Error(`读取课程列表失败: ${r.text.slice(0, 200)}`)
  }
  return r.json.data.list.map((item) => ({
    classroomId: Number(item.classroom_id),
    name: item.course?.name || item.name || `课程 ${item.classroom_id}`,
    className: item.name,
    courseId: item.course?.id,
    universityId: item.course?.university_id,
    university: item.course?.university_name,
    term: item.term,
    teacher: item.teacher?.name,
    role: item.role,
  }))
}

export async function getCourseBasic(jar, origin, classroomId) {
  const r = await httpJson(
    jar,
    `${origin}/c27/online_courseware/course/classroom/${classroomId}/get_basic_info/?classroom_id=${classroomId}`,
    { headers: yktHeaders(origin) },
  )
  return r.json?.data || null
}

// 实测（长江雨课堂 2026-12）：0 视频 / 3 图文 / 4 讨论 / 5 考试 / 6 作业 / 8 课堂
// 旧代码把 5/4 当作业、3 当作业，导致 pendingOf 永远扫不到真正的作业节点。
export const LEAF_TYPE = { 0: '视频', 1: '图文', 2: '讨论', 3: '图文', 4: '讨论', 5: '考试', 6: '作业', 8: '课堂' }
export const HOMEWORK_LEAF_TYPES = [5, 6]

/** 返回这门课的章节叶子（全部类型）与课程参数。 */
export async function fetchChapter(jar, origin, classroomId) {
  const basic = await getCourseBasic(jar, origin, classroomId)
  const sign = basic?.course_sign
  const universityId = basic?.university_id ?? ''
  if (!sign) throw new Error(`课程 ${classroomId} 没有返回 course_sign，可能无权访问或登录已失效`)
  const q = new URLSearchParams({
    cid: String(classroomId),
    sign,
    term: 'latest',
    uv_id: String(universityId),
    classroom_id: String(classroomId),
  })
  const r = await httpJson(jar, `${origin}/mooc-api/v1/lms/learn/course/chapter?${q}`, {
    headers: yktHeaders(origin),
  })
  const data = r.json?.data
  if (!Array.isArray(data?.course_chapter)) throw new Error(`读取章节目录失败: ${r.text.slice(0, 200)}`)
  const leaves = []
  for (const chapter of data.course_chapter) {
    for (const section of chapter.section_leaf_list || []) {
      // 实测：叶子直接挂在 section_leaf_list 里（带 leaf_type/id）；旧结构才是 section.leaf_list
      const items = Array.isArray(section.leaf_list) ? section.leaf_list : section.leaf_type !== undefined ? [section] : []
      for (const leaf of items) {
        if (leaf.id === undefined) continue
        leaves.push({
          name: leaf.name,
          leafId: leaf.id,
          chapterId: leaf.chapter_id,
          sectionId: leaf.section_id,
          leafType: leaf.leaf_type,
          typeName: LEAF_TYPE[leaf.leaf_type] ?? `type-${leaf.leaf_type}`,
          isShow: leaf.is_show,
          isLocked: leaf.is_locked,
          scoreDeadline: leaf.score_deadline ?? null,
        })
      }
    }
  }
  return { leaves, sign, universityId, courseId: data.course_id || basic?.course_id, name: basic?.course_name }
}

export async function leafInfo(jar, origin, classroomId, leafId) {
  const r = await httpJson(
    jar,
    `${origin}/mooc-api/v1/lms/learn/leaf_info/${classroomId}/${leafId}/?classroom_id=${classroomId}`,
    { headers: yktHeaders(origin) },
  )
  return r.json?.data || null
}

/* ---------------- 作业 ---------------- */

export async function exerciseList(jar, origin, classroomId, aid, skuId, leafId) {
  const url = `${origin}/mooc-api/v1/lms/exercise/get_exercise_list/${aid}/${skuId}/?classroom_id=${classroomId}`
  const r = await httpJson(jar, url, {
    headers: yktHeaders(origin, `${origin}/ai-workspace/lms-graph/${classroomId}/exercise/${leafId || ''}`),
  })
  if (!r.json?.data) throw new Error(`拉取作业失败: ${r.text.slice(0, 200)}`)
  return r.json.data
}

export async function batchApply(jar, origin, { classroomId, leafId, exerciseId, answerDict, term = 'latest', uvId = '2910' }) {
  const csrf = jar.get('csrftoken')
  const url = `${origin}/mooc-api/v1/lms/exercise/problem_batch_apply/?classroom_id=${classroomId}&uv_id=${uvId}&term=${term}`
  const r = await httpJson(jar, url, {
    method: 'POST',
    headers: {
      ...yktHeaders(origin, `${origin}/ai-workspace/lms-graph/${classroomId}/exercise/${leafId}`),
      'content-type': 'application/json',
      'x-csrftoken': csrf,
    },
    body: JSON.stringify({
      classroom_id: Number(classroomId),
      exercise_id: Number(exerciseId),
      leaf_id: Number(leafId),
      answer_dict: answerDict,
    }),
  })
  return r
}

/* ---------------- 文本处理 ---------------- */

export function stripHtml(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<img[^>]*?src=["']([^"']+)["'][^>]*?>/gi, '\n[[IMG:$1]]\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function simplifyProblem(p, index) {
  const c = p.content || {}
  return {
    n: index + 1,
    problemId: p.problem_id,
    type: c.Type ?? p.problem_type ?? p.ProblemType,
    // 雨课堂真实题型编号：1 单选 / 2 多选 / 4 填空 / 5 主观 / 6 判断
    problemType: Number(c.ProblemType ?? p.ProblemType ?? 0),
    typeText: c.TypeText || '',
    // 主观题允许的作答形式（text/pic/file/audio/video），有 pic 才需要配图
    allowResults: Array.isArray(c.AllowResults) ? c.AllowResults.map((x) => String(x).toLowerCase()) : [],
    score: c.Score ?? p.score ?? null,
    body: stripHtml(c.Body ?? c.body ?? ''),
    options: (c.Options || []).map((o) => ({ key: o.key, value: stripHtml(o.value) })),
    // 填空题的空数（雨课堂用 <span class="blank-item"> 标空，stripHtml 之后数不到了）
    blankCount: (String(c.Body ?? c.body ?? '').match(/class=["'][^"']*blank-item/gi) || []).length,
    done: Number(p.user?.my_count) > 0,
    myScore: p.user?.my_score ?? null,
  }
}

export { sleep }

