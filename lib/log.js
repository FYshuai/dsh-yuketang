import path from 'node:path'
import { DATA_DIR, readJson, writeJson } from './http.js'

/** 操作过程日志：环形缓冲 + 落盘，面板轮询读取 */
const LOG_FILE = path.join(DATA_DIR, 'panel-log.json')
const MAX = 300

let steps = []
let seq = 0
try {
  const saved = readJson(LOG_FILE, [])
  if (Array.isArray(saved)) {
    steps = saved.slice(-MAX)
    seq = steps.length ? Number(steps[steps.length - 1].seq) || 0 : 0
  }
} catch {}

export function logStep(kind, text, extra) {
  const entry = { seq: ++seq, at: Date.now(), kind, text }
  if (extra && typeof extra === 'object') Object.assign(entry, extra)
  steps.push(entry)
  if (steps.length > MAX) steps = steps.slice(-MAX)
  try {
    writeJson(LOG_FILE, steps)
  } catch {}
  return entry
}

export function recentLog(n = 80) {
  return steps.slice(-n)
}

export function allLog() {
  return steps.slice()
}
