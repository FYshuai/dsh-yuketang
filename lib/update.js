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

/* ---------------- 不依赖 dshmarket 的一键更新 ----------------
 * DSH 宿主自带 pluginManager 服务（插件管理器的实现）。它提供
 *   listVersions(name)  -> { status:'listed', versions:[{version,...}], registry, ... }
 *   updateBundle(name, version, { registry }) -> 用同一套 pnpm/HMR 流程把包换掉
 * 有了它，本插件自己的「更新」按钮在市场没装/没加载时也能用。
 */
let nativePm = null

export function setNativeUpdater(pm) {
  nativePm = pm || null
}

/** 只清掉自己那一个引用，避免旧 scope 的卸载把新 scope 设好的服务清空 */
export function clearNativeUpdater(pm) {
  if (pm === undefined || nativePm === pm) nativePm = null
}

export function nativeAvailable() {
  return !!(nativePm && typeof nativePm.updateBundle === 'function')
}

/** 问 DSH 自己：npm 上有哪些比已装版本新的可用版本。失败时回落到 npm latest。 */
export async function nativeLatest(force = false) {
  if (nativePm && typeof nativePm.listVersions === 'function') {
    try {
      const lv = await nativePm.listVersions(PACKAGE_NAME)
      if (lv && lv.status === 'listed') {
        const first = Array.isArray(lv.versions) && lv.versions.length ? lv.versions[0] : null
        return {
          ok: true,
          latest: first && first.version ? String(first.version) : null,
          registry: lv.registry || null,
          source: 'plugin-manager',
        }
      }
    } catch {}
  }
  return npmLatest(force)
}

/**
 * 用 DSH 自己的 plugins 管理器更新到指定版本（或不传则取它列出的最新版）。
 * 返回值就是 pluginManager.updateBundle() 的结果：{ from, to, step, result, restore? }。
 */
export async function nativeUpdate(version) {
  if (!nativeAvailable()) throw new Error('当前 DSH 没有提供 pluginManager.updateBundle，无法一键更新')
  let target = String(version || '').trim()
  let registry = null
  if (typeof nativePm.listVersions === 'function') {
    let lv = null
    try {
      lv = await nativePm.listVersions(PACKAGE_NAME)
    } catch {}
    if (lv && lv.status === 'listed') {
      if (lv.versions && lv.versions[0] && lv.versions[0].version) target = String(lv.versions[0].version)
      if (lv.registry) registry = lv.registry
    }
  }
  if (!/^\d+\.\d+\.\d+(?:[-+].*)?$/.test(target)) throw new Error('没有可用的目标版本')
  const opts = registry ? { registry } : undefined
  const r = await nativePm.updateBundle(PACKAGE_NAME, target, opts)
  return r
}
