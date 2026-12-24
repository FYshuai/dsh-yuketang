import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

export const DATA_DIR = path.join(os.homedir(), '.dsh', 'plugin-data', 'dsh-yuketang')
export const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

export function ensureDir(dir = DATA_DIR) {
  fs.mkdirSync(dir, { recursive: true })
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

export function writeJson(file, value) {
  ensureDir(path.dirname(file))
  fs.writeFileSync(file, JSON.stringify(value, null, 2), { mode: 0o600 })
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

/** 只允许访问雨课堂与微信登录域，避免被当作任意代理。 */
const ALLOWED_HOSTS = [
  'changjiang.yuketang.cn',
  'www.yuketang.cn',
  'yuketang.cn',
  'open.weixin.qq.com',
  'lp.open.weixin.qq.com',
]

export function assertAllowed(url) {
  const host = new URL(url).hostname
  const ok = ALLOWED_HOSTS.some((h) => host === h || host.endsWith('.' + h))
  if (!ok) throw new Error(`不允许访问的主机: ${host}`)
}

function cookieKey(c) {
  return `${c.name}@${c.domain || ''}`
}

function domainMatch(host, domain) {
  if (!domain) return true
  const d = String(domain).replace(/^\./, '')
  return host === d || host.endsWith('.' + d)
}

export class CookieJar {
  constructor(file) {
    this.file = file
    this.cookies = new Map()
    this.load()
  }

  load() {
    this.cookies = new Map()
    const arr = readJson(this.file, [])
    if (Array.isArray(arr)) for (const c of arr) if (c?.name) this.cookies.set(cookieKey(c), c)
  }

  /** 每次发请求前从磁盘重新读，避免多个进程/工具实例各自内存里的旧 cookie 覆盖新会话 */
  reload() {
    this.load()
  }

  save() {
    writeJson(this.file, [...this.cookies.values()])
  }

  get(name) {
    for (const c of this.cookies.values()) if (c.name === name) return c.value
    return ''
  }

  header(url) {
    this.reload()
    const host = new URL(url).hostname
    const parts = []
    for (const c of this.cookies.values()) {
      if (domainMatch(host, c.domain)) parts.push(`${c.name}=${c.value}`)
    }
    return parts.join('; ')
  }

  absorb(headers, url) {
    this.reload()
    let list = []
    try {
      list = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : []
    } catch {
      list = []
    }
    if (!list.length) {
      const single = headers.get('set-cookie')
      if (single) list = [single]
    }
    const host = new URL(url).hostname
    for (const raw of list) {
      const parts = String(raw).split(';')
      const pair = (parts.shift() || '').trim()
      const eq = pair.indexOf('=')
      if (eq < 0) continue
      const name = pair.slice(0, eq).trim()
      const value = pair.slice(eq + 1).trim()
      let domain = host
      let maxAge = null
      for (const p of parts) {
        const t = p.trim()
        if (/^domain=/i.test(t)) domain = t.split('=')[1].trim()
        else if (/^max-age=/i.test(t)) maxAge = Number(t.split('=')[1])
      }
      if (maxAge !== null && maxAge <= 0) {
        for (const [k, c] of this.cookies) {
          if (c.name === name && (c.domain === domain || domainMatch(host, c.domain))) this.cookies.delete(k)
        }
        continue
      }
      // 清理同名旧值
      for (const [k, c] of this.cookies) {
        if (c.name === name && c.domain === domain) this.cookies.delete(k)
      }
      this.cookies.set(cookieKey({ name, domain }), { name, value, domain })
    }
    this.save()
  }

  clear() {
    this.cookies.clear()
    this.save()
  }
}

/** 逐跳校验重定向，跳转后的主机不在白名单就拒绝（避免被当成任意代理/把 cookie 带到别处） */
function nextHop(url, res) {
  const loc = res.headers.get('location')
  if (!loc) return null
  const next = new URL(loc, url).toString()
  assertAllowed(next)
  return next
}

export async function http(jar, url, opts = {}) {
  assertAllowed(url)
  const { method = 'GET', headers = {}, body, redirect = 'follow', timeoutMs = 20000 } = opts
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    let cur = url
    let curMethod = method
    let curBody = body
    let res
    for (let hop = 0; ; hop++) {
      const h = {
        'user-agent': UA,
        accept: 'application/json, text/plain, */*',
        'accept-language': 'zh-CN,zh;q=0.9',
        ...headers,
      }
      // 调用方显式给的 cookie 只在第一跳有效（心跳接口要额外带 university_id / classroom_id 等）
      if (hop > 0) delete h.cookie
      const cookie = jar?.header ? jar.header(cur) : ''
      if (cookie && !h.cookie) h.cookie = cookie
      res = await fetch(cur, { method: curMethod, headers: h, body: curBody, redirect: 'manual', signal: ctrl.signal })
      if (jar?.absorb) jar.absorb(res.headers, cur)
      const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null
      if (!location) break
      if (redirect === 'manual') return { status: res.status, headers: res.headers, text: await res.text() }
      if (redirect === 'error' || hop >= 5) throw new Error(`重定向过多或被禁止: ${cur}`)
      const next = nextHop(cur, res)
      if (!next) break
      // 303 / 302 的 POST 按浏览器语义改成 GET，且不带 body
      if (res.status === 303 || (res.status === 302 && curMethod === 'POST')) {
        curMethod = 'GET'
        curBody = undefined
      }
      cur = next
    }
    const text = await res.text()
    return { status: res.status, headers: res.headers, text }
  } finally {
    clearTimeout(timer)
  }
}

export async function httpJson(jar, url, opts = {}) {
  const r = await http(jar, url, opts)
  let json = null
  try {
    json = JSON.parse(r.text)
  } catch {}
  return { status: r.status, json, text: r.text }
}

export async function httpBytes(jar, url, opts = {}) {
  // 字体等静态资源可能挂在 CDN 上，这里只要求 https
  const { headers = {}, timeoutMs = 20000, allowAnyHttps = false } = opts
  if (allowAnyHttps) {
    if (new URL(url).protocol !== 'https:') throw new Error('只允许 https')
  } else assertAllowed(url)
  const h = { 'user-agent': UA, ...headers }
  const cookie = jar ? jar.header(url) : ''
  if (cookie) h.cookie = cookie
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(url, { headers: h, signal: ctrl.signal })
    if (jar) jar.absorb(res.headers, url)
    const buf = Buffer.from(await res.arrayBuffer())
    return { status: res.status, contentType: res.headers.get('content-type') || '', buffer: buf }
  } finally {
    clearTimeout(timer)
  }
}
