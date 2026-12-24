/**
 * 雨课堂加密字体解码。
 *
 * 实测（2026-12）：加密字体是「Source Han Sans SC VF」（Noto Sans SC 同源），
 * 字体里把正常汉字码点映射到另一个字的字形（没有私用区码点）。
 * 例：题干源码是「级酒章难白言口」，实际字形是「下列哪些不」。
 *
 * 做法：把加密字体每个码点的字形栅格化成位图，和本机同源字体（NotoSansSC-VF.ttf）的
 *       GB2312 汉字位图逐字比 IoU，取最像的那个字作为真实字符。
 * 纯 JS（lib/ttf.js 自带 TrueType 解析与扫描线填充），不依赖浏览器或第三方库。
 *
 * 缓存：~/.dsh/plugin-data/dsh-yuketang/
 *   glyph-map-<font>.json  参照字体位图库（首次约数秒，之后读盘）
 *   font-maps.json         每个加密字体（按 md5）已解出的码点映射
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { TrueTypeFont, rasterize, iou } from './ttf.js'
import { DATA_DIR, httpBytes, readJson, writeJson } from './http.js'

const FONT_MAP_CACHE = path.join(DATA_DIR, 'font-maps.json')
const SIZE = 24
const MIN_SCORE = 0.55
// 参照字体必须和加密字体同源（都是思源黑体），否则 IoU 会掉到 0.4 左右认不出字。
const SYSTEM_FONTS = [
  'C:/Windows/Fonts/NotoSansSC-VF.ttf',
  'C:/Windows/Fonts/SourceHanSansCN-Normal.ttf',
  'C:/Windows/Fonts/simhei.ttf',
  '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc',
  '/System/Library/Fonts/PingFang.ttc',
]

function fingerprint(buf) {
  return crypto.createHash('md5').update(buf).digest('hex')
}

function gb2312Chars() {
  const out = []
  for (let hi = 0xb0; hi <= 0xf7; hi++) {
    for (let lo = 0xa1; lo <= 0xfe; lo++) {
      let ch
      try {
        ch = new TextDecoder('gbk').decode(Uint8Array.from([hi, lo]))
      } catch {
        continue
      }
      if (!ch || ch.length !== 1) continue
      out.push(ch)
    }
  }
  return out
}

/** 系统字体的参照位图库：[{code, bmp}]，按字体文件缓存 */
const refCache = new Map()
function buildReference() {
  const fontPath = SYSTEM_FONTS.find((p) => fs.existsSync(p))
  if (!fontPath) throw new Error('系统里找不到可用于比对的字体（NotoSansSC-VF.ttf / simhei.ttf / wqy-zenhei）')
  if (refCache.has(fontPath)) return refCache.get(fontPath)

  const buf = fs.readFileSync(fontPath)
  const fp = fingerprint(buf)
  const cacheFile = path.join(DATA_DIR, `glyph-map-${path.basename(fontPath).replace(/[^\w.]/g, '_')}.json`)
  const disk = readJson(cacheFile, null)
  if (disk && disk.size === SIZE && disk.fingerprint === fp && disk.map) {
    const arr = Object.entries(disk.map).map(([code, hex]) => ({
      code: Number(code),
      bmp: new Uint8Array(Buffer.from(hex, 'hex')),
    }))
    if (arr.length) {
      refCache.set(fontPath, arr)
      return arr
    }
  }

  const font = new TrueTypeFont(buf)
  const arr = []
  for (const ch of gb2312Chars()) {
    const gid = font.cmap.get(ch.codePointAt(0))
    if (!gid) continue
    const outline = font.glyphOutline(gid)
    if (!outline) continue
    const bmp = rasterize(outline, SIZE)
    if (bmp) arr.push({ code: ch.codePointAt(0), bmp })
  }
  if (!arr.length) throw new Error(`参照字体 ${fontPath} 没有解析出任何字形`)
  try {
    writeJson(cacheFile, {
      fingerprint: fp,
      size: SIZE,
      fontPath,
      map: Object.fromEntries(arr.map((r) => [r.code, Buffer.from(r.bmp).toString('hex')])),
    })
  } catch {}
  refCache.set(fontPath, arr)
  return arr
}

/**
 * 从加密字体 URL 下载并建立映射：Map<码点, 真实字符>。
 * 只有「真实字符 != 原码点对应字符」的项才收进映射，避免无谓改动正常文字。
 */
export async function buildGlyphMap(fontUrl) {
  const jar = (await import('./service.js')).cookies()
  const { buffer } = await httpBytes(jar, fontUrl, {
    allowAnyHttps: true,
    headers: { referer: `${(await import('./site.js')).origin()}/` },
  })
  const fp = fingerprint(buffer)

  const known = readJson(FONT_MAP_CACHE, {})
  if (known[fp] && typeof known[fp] === 'object') {
    return new Map(Object.entries(known[fp]).map(([cp, ch]) => [Number(cp), ch]))
  }

  const font = new TrueTypeFont(buffer)
  const ref = buildReference()
  const map = new Map()
  for (const [cp, gid] of font.cmap) {
    const isCjk = cp >= 0x4e00 && cp <= 0x9fff
    const isPua = cp >= 0xe000 && cp <= 0xf8ff
    if (!isCjk && !isPua) continue
    const outline = font.glyphOutline(gid)
    if (!outline || !outline.contours.length) continue
    const bmp = rasterize(outline, SIZE)
    if (!bmp) continue
    let best = 0
    let bestCode = 0
    for (const r of ref) {
      const s = iou(bmp, r.bmp)
      if (s > best) {
        best = s
        bestCode = r.code
      }
    }
    if (best >= MIN_SCORE && bestCode && bestCode !== cp) map.set(cp, String.fromCodePoint(bestCode))
  }

  known[fp] = Object.fromEntries([...map].map(([cp, ch]) => [cp, ch]))
  try {
    writeJson(FONT_MAP_CACHE, known)
  } catch {}
  return map
}

/** 用映射替换文本里的加密码点 */
export function decodeText(text, map) {
  if (!text || !map || !map.size) return text
  let out = ''
  for (const ch of String(text)) {
    const cp = ch.codePointAt(0)
    out += map.get(cp) ?? ch
  }
  return out
}

/** 替换整卷题目题干与选项里的加密码点 */
export function decodeProblems(problems, map) {
  return problems.map((p) => ({
    ...p,
    body: decodeText(p.body, map),
    options: p.options.map((o) => ({ ...o, value: decodeText(o.value, map) })),
  }))
}

export function hasPrivateUse(text) {
  return /[\ue000-\uf8ff]/.test(String(text || ''))
}

