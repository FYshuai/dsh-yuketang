import { UA } from './http.js'
import * as site from './site.js'

/**
 * 配图用：Bing 图片搜索 → 下载 → 上传到雨课堂 ueditor。
 * 题库里"配图/找图"类主观题，AI 只给搜索关键词，这里负责把关键词变成一张能提交的图片。
 */

function decodeEntities(s) {
  return String(s || '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
}

function sniffImage(buf) {
  if (!buf || buf.length < 12) return ''
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png'
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif'
  if (buf[0] === 0x42 && buf[1] === 0x4d) return 'image/bmp'
  if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  return ''
}

export function sniffImageType(buf) {
  return sniffImage(buf)
}

/** Bing 图片搜索，返回 [{ url, title }] */
export async function searchImages(query, opts = {}) {
  const q = String(query || '').trim()
  if (!q) throw new Error('搜索关键词为空')
  const limit = Math.min(Math.max(Number(opts.limit) || 8, 1), 20)
  const url = `https://cn.bing.com/images/search?q=${encodeURIComponent(q)}&form=HDRSC2&first=1`
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs || 15000)
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        'user-agent': UA,
        accept: 'text/html,application/xhtml+xml',
        'accept-language': 'en-US,en;q=0.9,zh-CN;q=0.8',
      },
    })
    if (!res.ok) throw new Error(`图片搜索 HTTP ${res.status}`)
    const text = await res.text()
    const out = []
    const seen = new Set()
    const re = /murl&quot;:&quot;(.*?)&quot;/g
    let m
    while ((m = re.exec(text)) && out.length < limit) {
      const u = decodeEntities(m[1])
      if (!/^https?:\/\//i.test(u) || seen.has(u)) continue
      seen.add(u)
      out.push({ url: u, title: q })
    }
    return out
  } finally {
    clearTimeout(timer)
  }
}

/** 下载图片并校验（必须是真图片、不能太小） */
export async function downloadImage(url, opts = {}) {
  const maxBytes = Number(opts.maxBytes) || 8 * 1024 * 1024
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs || 20000)
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'user-agent': UA, referer: 'https://cn.bing.com/' },
    })
    if (!res.ok) throw new Error(`图片下载 HTTP ${res.status}`)
    const headerType = (res.headers.get('content-type') || '').toLowerCase()
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length > maxBytes) throw new Error(`图片太大（${buf.length} 字节）`)
    if (buf.length < 2000) throw new Error('图片太小，可能是占位图')
    const kind = sniffImage(buf)
    if (!kind) throw new Error(`不是可识别的图片（${headerType || 'unknown'}）`)
    return { buffer: buf, contentType: kind }
  } finally {
    clearTimeout(timer)
  }
}

function extOf(contentType) {
  if (contentType === 'image/png') return 'png'
  if (contentType === 'image/gif') return 'gif'
  if (contentType === 'image/webp') return 'webp'
  if (contentType === 'image/bmp') return 'bmp'
  return 'jpg'
}

function fileNameOf(url, contentType) {
  try {
    const p = new URL(url).pathname
    const base = decodeURIComponent(p.split('/').pop() || '')
    if (base && /\.[a-z0-9]{2,5}$/i.test(base)) return base
  } catch {}
  return `image-${Date.now()}.${extOf(contentType)}`
}

/** 上传到雨课堂 ueditor，返回 { fileUrl, fileName } */
export async function uploadImage(jar, buffer, contentType, fileName, origin = site.origin()) {
  const fd = new FormData()
  fd.append('upfile', new Blob([buffer], { type: contentType }), fileName)
  const { http } = await import('./http.js')
  const r = await http(jar, `${origin}/oplat/ueditor/ue?action=uploadimage&encode=utf-8`, {
    method: 'POST',
    headers: { xtbz: 'ykt', origin, referer: `${origin}/v2/web/index` },
    body: fd,
  })
  let j = null
  try {
    j = JSON.parse(r.text)
  } catch {}
  if (r.status !== 200 || !j || j.state !== 'SUCCESS' || !j.url) {
    throw new Error(`上传失败（HTTP ${r.status}）：${String(r.text).slice(0, 200)}`)
  }
  return { fileUrl: j.url, fileName: j.original || fileName }
}

/**
 * 关键词 → 一张已上传到雨课堂的图。
 * 按搜索结果顺序试，跳过下不动的/不是图片的，成功即返回。
 */
export async function resolveImage(jar, query, opts = {}) {
  const list = await searchImages(query, { limit: opts.limit || 8 })
  if (!list.length) throw new Error(`没搜到图片：${query}`)
  const errors = []
  for (const item of list) {
    try {
      const img = await downloadImage(item.url, opts)
      const name = fileNameOf(item.url, img.contentType)
      const up = await uploadImage(jar, img.buffer, img.contentType, name)
      return { ...up, sourceUrl: item.url, query }
    } catch (e) {
      errors.push(`${item.url.slice(0, 80)} → ${String(e?.message || e).slice(0, 120)}`)
    }
  }
  throw new Error(`没有可用的图片（${query}）：${errors.slice(0, 3).join('；')}`)
}

export { extOf, fileNameOf }

