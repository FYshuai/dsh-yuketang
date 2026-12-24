/**
 * 学期识别：长江雨课堂课程列表里每门课带一个 `term` 编码
 *   202601 → 2026 秋（秋季学期）
 *   202502 → 2026 春（2025-2026 学年第二学期，编码写的是学年起始年）
 *
 * 判定规则（结合当前日期）：
 *   - 8 月 ~ 12 月：当年秋季学期          Y*100 + 1
 *   - 1 月        ：上一年的秋季学期        (Y-1)*100 + 1（期末还在秋学期里）
 *   - 2 月 ~ 7 月 ：当年春季学期          (Y-1)*100 + 2
 */

export function termCodeFromDate(date = new Date()) {
  const y = date.getFullYear()
  const m = date.getMonth() + 1
  if (m >= 8) return y * 100 + 1
  if (m === 1) return (y - 1) * 100 + 1
  return (y - 1) * 100 + 2
}

/** 从课程名/班级名里兜底识别学期，例如「2026秋-基础工业工程…」「2026春-线性代数…」 */
export function termCodeFromName(name) {
  const m = /(\d{4})\s*年?\s*[-–—]?\s*(春|秋)/.exec(String(name || ''))
  if (!m) return null
  const y = Number(m[1])
  return m[2] === '秋' ? y * 100 + 1 : (y - 1) * 100 + 2
}

export function termOfCourse(c) {
  const t = Number(c && c.term)
  if (Number.isFinite(t) && t > 0) return t
  return termCodeFromName(c && (c.className || c.name))
}

export function termLabel(term) {
  const t = Number(term)
  if (!Number.isFinite(t) || t <= 0) return '未知学期'
  const year = Math.floor(t / 100)
  const half = t % 100
  if (half === 1) return `${year}秋`
  if (half === 2) return `${year + 1}春`
  return `${year}（${half}）`
}

/**
 * 给课程列表打上「当前学期」标记。
 * 若按日期算出来的学期一门课都没有（开学前课表还没出），退而取编码最近的学期并标 fallback，
 * 这样界面不会空掉，也能看出是按日期推的、不是硬写死。
 */
export function annotateCourses(list, date = new Date()) {
  const arr = Array.isArray(list) ? list : []
  const computed = termCodeFromDate(date)
  const avail = [...new Set(arr.map(termOfCourse).filter((t) => Number.isFinite(t) && t > 0))]
  let code = computed
  let fallback = false
  if (avail.length && !avail.includes(computed)) {
    let best = avail[0]
    for (const t of avail) {
      const d = Math.abs(t - computed) - Math.abs(best - computed)
      if (d < 0 || (d === 0 && t > best)) best = t
    }
    code = best
    fallback = true
  }
  const courses = arr.map((c) => {
    const t = termOfCourse(c)
    const known = Number.isFinite(t) && t > 0
    return {
      ...c,
      term: known ? t : (c.term ?? null),
      termLabel: known ? termLabel(t) : '未知学期',
      isCurrent: known ? t === code : true, // 学期未知的课保留，不误藏
    }
  })
  return {
    code,
    computed,
    label: termLabel(code),
    fallback,
    counted: courses.filter((c) => c.isCurrent).length,
    total: courses.length,
    courses,
  }
}

/** 只留当前学期的课（默认；未知学期的保留） */
export function currentOnly(list, date = new Date()) {
  const a = annotateCourses(list, date)
  return { ...a, courses: a.courses.filter((c) => c.isCurrent) }
}
