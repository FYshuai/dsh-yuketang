/**
 * 极简 TrueType 解析 + 位图栅格化（纯 JS，无依赖）。
 * 只用于把「加密字体里的字形」和「黑体里的字形」比对，还原被替换成私用区码点的字符。
 * 支持：cmap format 4 / 12、glyf 简单字形（含二次贝塞尔）、locaglyph 偏移。
 * 不支持：复合字形（遇到时返回 null，跳过）。
 */

function u8(b, o) { return b[o] }
function u16(b, o) { return (b[o] << 8) | b[o + 1] }
function i16(b, o) { const v = u16(b, o); return v & 0x8000 ? v - 0x10000 : v }
function u32(b, o) { return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0 }

export class TrueTypeFont {
  constructor(buffer) {
    this.buf = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer)
    this.tables = {}
    this._parseDirectory()
    this._parseHead()
    this._parseCmap()
  }

  _parseDirectory() {
    const t = this.buf
    const tag = (o) => String.fromCharCode(t[o], t[o + 1], t[o + 2], t[o + 3])
    const sfnt = u32(t, 0)
    // 0x00010000 或 'true' / 'typ1'
    if (sfnt !== 0x00010000 && sfnt !== 0x74727565) {
      // 可能是 TTC（'ttcf'），取第一个字体
      if (sfnt === 0x74746366) {
        const off = u32(t, 12)
        return this._parseDirectoryAt(off)
      }
      throw new Error('不是受支持的 TrueType 文件')
    }
    const num = u16(t, 4)
    for (let i = 0; i < num; i++) {
      const o = 12 + i * 16
      const name = tag(o)
      this.tables[name] = { offset: u32(t, o + 8), length: u32(t, o + 12) }
    }
  }

  _parseDirectoryAt(off) {
    const t = this.buf
    const tag = (o) => String.fromCharCode(t[o], t[o + 1], t[o + 2], t[o + 3])
    const num = u16(t, off + 4)
    for (let i = 0; i < num; i++) {
      const o = off + 12 + i * 16
      this.tables[tag(o)] = { offset: u32(t, o + 8), length: u32(t, o + 12) }
    }
  }

  _parseHead() {
    const h = this.tables.head
    if (!h) throw new Error('缺少 head 表')
    this.unitsPerEm = u16(this.buf, h.offset + 18)
    this.indexToLocFormat = i16(this.buf, h.offset + 50)
    const l = this.tables.loca
    this.loca = l
  }

  _parseCmap() {
    const c = this.tables.cmap
    this.cmap = new Map()
    if (!c) return
    const t = this.buf
    const n = u16(t, c.offset + 2)
    let best = null
    for (let i = 0; i < n; i++) {
      const p = c.offset + 4 + i * 8
      const platform = u16(t, p)
      const encoding = u16(t, p + 2)
      const off = c.offset + u32(t, p + 4)
      const format = u16(t, off)
      if (format === 12 && (platform === 3 || platform === 0)) best = { off, format, score: 3 }
      else if (format === 4 && (platform === 3 || platform === 0) && (!best || best.format !== 12)) {
        if (!best) best = { off, format, score: 2 }
      }
    }
    if (!best) return
    const off = best.off
    if (best.format === 12) {
      const groups = u32(t, off + 12)
      for (let g = 0; g < groups; g++) {
        const p = off + 16 + g * 12
        const start = u32(t, p)
        const end = u32(t, p + 4)
        const gid = u32(t, p + 8)
        if (end - start > 0x10000) continue
        for (let cp = start; cp <= end; cp++) this.cmap.set(cp, gid + (cp - start))
      }
    } else if (best.format === 4) {
      const segX2 = u16(t, off + 6)
      const seg = segX2 / 2
      const endP = off + 14
      const startP = endP + segX2 + 2
      const deltaP = startP + segX2
      const rangeP = deltaP + segX2
      for (let s = 0; s < seg; s++) {
        const end = u16(t, endP + s * 2)
        const start = u16(t, startP + s * 2)
        const delta = i16(t, deltaP + s * 2)
        const roff = u16(t, rangeP + s * 2)
        if (start > end || start === 0xffff) continue
        for (let cp = start; cp <= end; cp++) {
          let gid
          if (roff === 0) gid = (cp + delta) & 0xffff
          else {
            const p = rangeP + s * 2 + roff + (cp - start) * 2
            const g = u16(t, p)
            gid = g === 0 ? 0 : (g + delta) & 0xffff
          }
          this.cmap.set(cp, gid)
        }
      }
    }
  }

  glyphOffset(gid) {
    const l = this.tables.loca
    if (!l) return null
    if (this.indexToLocFormat === 0) {
      return u16(this.buf, l.offset + gid * 2) * 2
    }
    return u32(this.buf, l.offset + gid * 4)
  }

  /** 返回轮廓点 [{x,y,on}] 与包围盒；复合字形返回 null */
  glyphOutline(gid) {
    const g = this.tables.glyf
    const off = this.glyphOffset(gid)
    if (off == null || !g) return null
    const base = g.offset + off
    const t = this.buf
    const nContours = i16(t, base)
    if (nContours === 0) return { contours: [], bbox: null }
    if (nContours < 0) return null // 复合字形
    const xMin = i16(t, base + 2), yMin = i16(t, base + 4)
    const xMax = i16(t, base + 6), yMax = i16(t, base + 8)
    const endPts = []
    let p = base + 10
    for (let i = 0; i < nContours; i++) { endPts.push(u16(t, p)); p += 2 }
    const nPts = endPts[endPts.length - 1] + 1
    const instrLen = u16(t, p); p += 2 + instrLen
    const flags = []
    for (let i = 0; i < nPts;) {
      const f = t[p++]
      flags.push(f)
      if (f & 8) { const rep = t[p++]; for (let r = 0; r < rep; r++) flags.push(f) }
      i = flags.length
    }
    // 截断到 nPts
    flags.length = nPts
    const xs = []
    let x = 0
    for (let i = 0; i < nPts; i++) {
      const f = flags[i]
      if (f & 2) { const dx = t[p++]; x += (f & 16) ? dx : -dx }
      else if (!(f & 16)) { x += i16(t, p); p += 2 }
      xs.push(x)
    }
    const ys = []
    let y = 0
    for (let i = 0; i < nPts; i++) {
      const f = flags[i]
      if (f & 4) { const dy = t[p++]; y += (f & 32) ? dy : -dy }
      else if (!(f & 32)) { y += i16(t, p); p += 2 }
      ys.push(y)
    }
    const pts = xs.map((px, i) => ({ x: px, y: ys[i], on: (flags[i] & 1) === 1 }))
    // 切分成轮廓
    const contours = []
    let start = 0
    for (const end of endPts) {
      contours.push(pts.slice(start, end + 1))
      start = end + 1
    }
    return { contours, bbox: { xMin, yMin, xMax, yMax } }
  }
}

/** 把 ttf 时间手性：把轮廓展平成多边形（二次贝塞尔近似） */
function flattenContour(contour) {
  const out = []
  const n = contour.length
  if (!n) return out
  // 找到第一个“在线”点作为起点
  let startIdx = contour.findIndex((p) => p.on)
  if (startIdx < 0) startIdx = 0
  const seq = []
  for (let i = 0; i < n; i++) seq.push(contour[(startIdx + i) % n])
  let cur = seq[0]
  out.push([cur.x, cur.y])
  let ctrl = null
  for (let i = 1; i <= n; i++) {
    const p = seq[i % n]
    if (p.on) {
      if (ctrl) {
        // 二次贝塞尔 cur -> ctrl -> p
        const steps = 8
        for (let s = 1; s <= steps; s++) {
          const tt = s / steps
          const x = (1 - tt) * (1 - tt) * cur.x + 2 * (1 - tt) * tt * ctrl.x + tt * tt * p.x
          const y = (1 - tt) * (1 - tt) * cur.y + 2 * (1 - tt) * tt * ctrl.y + tt * tt * p.y
          out.push([x, y])
        }
        ctrl = null
      } else out.push([p.x, p.y])
      cur = p
    } else {
      if (ctrl) {
        // 隐含中点
        const mid = { x: (ctrl.x + p.x) / 2, y: (ctrl.y + p.y) / 2 }
        const steps = 8
        for (let s = 1; s <= steps; s++) {
          const tt = s / steps
          const x = (1 - tt) * (1 - tt) * cur.x + 2 * (1 - tt) * tt * ctrl.x + tt * tt * mid.x
          const y = (1 - tt) * (1 - tt) * cur.y + 2 * (1 - tt) * tt * ctrl.y + tt * tt * mid.y
          out.push([x, y])
        }
        cur = mid
        ctrl = p
      } else ctrl = p
    }
  }
  return out
}

/** 扫描线填充 + 裁包围盒 + 缩放到 size×size 的位图（Uint8Array，0/1） */
export function rasterize(outline, size = 24) {
  if (!outline || !outline.contours.length) return null
  const polys = outline.contours.map(flattenContour).filter((p) => p.length >= 3)
  if (!polys.length) return null
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (const poly of polys) for (const [x, y] of poly) {
    if (x < minX) minX = x; if (x > maxX) maxX = x
    if (y < minY) minY = y; if (y > maxY) maxY = y
  }
  const w = maxX - minX, h = maxY - minY
  if (!(w > 0) || !(h > 0)) return null

  // 先画到较高的分辨率再下采样，能减少锯齿
  const S = size * 2
  const grid = new Uint8Array(S * S)
  const sx = S / w, sy = S / h
  const X = (x) => (x - minX) * sx
  const Y = (y) => (maxY - y) * sy // y 翻转：字体 y 向上

  for (let row = 0; row < S; row++) {
    const yc = row + 0.5
    const xs = []
    for (const poly of polys) {
      for (let i = 0; i < poly.length; i++) {
        const a = poly[i], b = poly[(i + 1) % poly.length]
        const ay = Y(a[1]), by = Y(b[1])
        if (ay === by) continue
        if ((ay <= yc && by > yc) || (by <= yc && ay > yc)) {
          const t = (yc - ay) / (by - ay)
          xs.push(X(a[0]) + t * (X(b[0]) - X(a[0])))
        }
      }
    }
    xs.sort((a, b) => a - b)
    for (let i = 0; i + 1 < xs.length; i += 2) {
      const x0 = Math.max(0, Math.ceil(xs[i] - 0.5))
      const x1 = Math.min(S - 1, Math.floor(xs[i + 1] - 0.5))
      for (let x = x0; x <= x1; x++) grid[row * S + x] = 1
    }
  }
  // 下采样到 size
  const out = new Uint8Array(size * size)
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      let sum = 0
      for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) sum += grid[(r * 2 + dy) * S + c * 2 + dx]
      out[r * size + c] = sum >= 2 ? 1 : 0
    }
  }
  return out
}

export function iou(a, b) {
  if (!a || !b) return 0
  let inter = 0, uni = 0
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i]
    if (x & y) inter++
    if (x | y) uni++
  }
  return uni ? inter / uni : 0
}
