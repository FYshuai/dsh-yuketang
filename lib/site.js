/**
 * 站点模板：雨课堂有多个部署（公共版 / 长江 / 黄河 / 珠江 / 专业版 …），
 * 各站接口同构，只是域名（origin）和扫码登录用的 appId 不同 —— 所以整份代码只换 origin。
 *
 * 实测（2026-12-24）：上面 5 个 origin 的 POST /api/v3/user/login/wechat-auth-param
 * 都返回 code=0，且各自 appId 不同 → 账号体系互相独立，扫码必须扫对应站的码。
 */
import path from 'node:path'
import { DATA_DIR, readJson, writeJson } from './http.js'

export const TEMPLATES = [
  {
    id: 'changjiang',
    name: '长江雨课堂',
    origin: 'https://changjiang.yuketang.cn',
    tag: '默认',
    note: '高校分中心 / 专业版服务器，插件默认站点',
  },
  {
    id: 'yuketang',
    name: '雨课堂',
    origin: 'https://www.yuketang.cn',
    tag: '公开版',
    note: '学堂在线公共服务器（公开课、校外班级）',
  },
  {
    id: 'pro',
    name: '雨课堂专业版',
    origin: 'https://pro.yuketang.cn',
    tag: '',
    note: 'pro.yuketang.cn（登录接口可用；其余功能未逐一实测）',
  },
  {
    id: 'huanghe',
    name: '黄河雨课堂',
    origin: 'https://huanghe.yuketang.cn',
    tag: '',
    note: 'huanghe.yuketang.cn（分站；其余功能未逐一实测）',
  },
  {
    id: 'zhujiang',
    name: '珠江雨课堂',
    origin: 'https://zhujiang.yuketang.cn',
    tag: '',
    note: 'zhujiang.yuketang.cn（分站；其余功能未逐一实测）',
  },
]

const FILE = path.join(DATA_DIR, 'site.json')
const DEFAULT_ID = 'changjiang'
const listeners = new Set()
let cache = { at: 0, value: null }

/** 只接受 https + *.yuketang.cn 的地址，免得被当成任意代理 */
export function normalizeOrigin(v) {
  const s = String(v || '').trim()
  if (!s) return ''
  let u
  try {
    u = new URL(s)
  } catch {
    return ''
  }
  if (u.protocol !== 'https:') return ''
  const host = u.hostname.toLowerCase()
  if (!(host === 'yuketang.cn' || host.endsWith('.yuketang.cn'))) return ''
  return `${u.protocol}//${u.host}`
}

export function list() {
  return TEMPLATES.map((t) => ({ ...t }))
}

function read() {
  if (cache.value && Date.now() - cache.at < 1000) return cache.value
  const raw = readJson(FILE, null)
  let value
  const id = raw && typeof raw.id === 'string' ? raw.id : DEFAULT_ID
  const tpl = TEMPLATES.find((t) => t.id === id)
  if (tpl) {
    value = { id: tpl.id, name: tpl.name, origin: tpl.origin, tag: tpl.tag, note: tpl.note, custom: false }
  } else {
    const o = normalizeOrigin(raw && raw.origin)
    value = o
      ? { id: 'custom', name: '自定义站点', origin: o, tag: '自定义', note: o, custom: true }
      : { ...(TEMPLATES.find((t) => t.id === DEFAULT_ID) || TEMPLATES[0]), custom: false }
  }
  cache = { at: Date.now(), value }
  return value
}

/** 当前站点（id / name / origin / note） */
export function current() {
  return { ...read() }
}

/** 当前站点的 origin —— 所有网络请求都从这里取，不再用写死的常量 */
export function origin() {
  return read().origin
}

/** 切换站点：可以给模板 id，也可以直接给一个 https://*.yuketang.cn 地址 */
export function set(idOrOrigin) {
  const key = String(idOrOrigin || '').trim()
  const tpl = TEMPLATES.find((t) => t.id === key || t.origin === key)
  let next
  if (tpl) next = { id: tpl.id, origin: tpl.origin }
  else {
    const o = normalizeOrigin(key)
    if (!o) throw new Error('不是有效的雨课堂站点地址（只允许 https://*.yuketang.cn）')
    next = { id: 'custom', origin: o }
  }
  writeJson(FILE, { ...next, at: Date.now() })
  cache = { at: 0, value: null }
  for (const fn of listeners) {
    try {
      fn(next)
    } catch {}
  }
  return current()
}

export function onChange(fn) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}
