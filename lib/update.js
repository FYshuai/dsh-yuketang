/**
 * 自助更新 —— 宿主侧只做两件不需要登录态的事：
 *   1. 说出本插件自己的名字 / 版本 / 仓库地址（面板显示用）
 *   2. 没装 dshmarket 时，兜底查一次 npm 上的最新版本
 *
 * 真正的「检查更新 / 拉更新 / 轮询进度」由浏览器半端直接打 dshmarket 的公开
 * 更新 API（/dsh-market/api/v1/*）—— 那是同源请求，自带 DSH 的登录 cookie；
 * 从宿主 Node 侧去调会被 dsh web 的登录闸门 401 挡住。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))

let pkg = {}
try {
  pkg = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8'))
} catch {}

export const PACKAGE_NAME = 'dsh-yuketang'

export function installed() {
  const repo = pkg.repository
  return {
    name: PACKAGE_NAME,
    version: String(pkg.version || '0.0.0'),
    repository: (repo && (repo.url || repo)) || null,
    homepage: pkg.homepage || null,
  }
}

let npmCache = { at: 0, value: null }

/** npm 上最新版本（dshmarket 不可用时，面板只提示、不代劳）—— 30 分钟缓存 */
export async function npmLatest(force = false) {
  if (!force && npmCache.value && Date.now() - npmCache.at < 30 * 60 * 1000) return npmCache.value
  try {
    const r = await fetch(`https://registry.npmjs.org/${encodeURIComponent(PACKAGE_NAME)}/latest`, {
      signal: AbortSignal.timeout(8000),
      headers: { accept: 'application/json' },
    })
    if (!r.ok) {
      const value =
        r.status === 404
          ? { ok: false, latest: null, error: 'npm 上还没有发布这个包' }
          : { ok: false, latest: null, error: `npm registry HTTP ${r.status}` }
      npmCache = { at: Date.now(), value }
      return value
    }
    const j = await r.json()
    const value = { ok: true, latest: j && j.version ? String(j.version) : null }
    npmCache = { at: Date.now(), value }
    return value
  } catch (e) {
    return { ok: false, latest: null, error: String((e && e.message) || e) }
  }
}
