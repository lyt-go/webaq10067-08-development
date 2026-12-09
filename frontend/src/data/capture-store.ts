import { listRows, saveRows } from './local-store'
import type { EntryRow } from './types'

// 采集会话：图册页面从剖析入口发起的一次可暂停/恢复的传输采集。
// 会话持久化在 localStorage 独立键下，刷新或重开页面后仍能接着同一次会话。
// 归属规则：传输按"发起时刻"落在哪个采集段就归哪段；落在暂停间隙或会话外的
// 下载不计入会话。暂停前发起、暂停间隙才结束的在途分片仍归"暂停前"段，
// 结束时刻照实登记，作为已完成观测同步到加载时序的待确认清单。

const CAPTURE_KEY = 'perf-profile-desk:capture'

export type CaptureState = 'collecting' | 'paused' | 'closed'

export type CaptureSegment = {
  id: string // SEG-1、SEG-2…
  label: string // 暂停前 / 恢复后
  startedAt: number // 墙钟毫秒
  endedAt: number | null
}

export type Observation = {
  key: string // OBS-001…
  matchKey: string // 由导入说明符推出，如 profile、profile2
  url: string
  path: string
  initiatedAt: number // 发起时刻（墙钟毫秒）
  startedAt: number | null // 资源条目 fetchStart（墙钟毫秒）
  endedAt: number | null // 资源条目 responseEnd（墙钟毫秒）
  durationMs: number | null
  segmentId: string | null // 归属采集段；暂停间隙为 null
  segmentLabel: string // 暂停前 / 恢复后 / 暂停间隙
  endedPhase: string // 同段内结束 / 暂停间隙结束 / 恢复后结束 / 在途 / 无传输
  complete: boolean // 是否已拿到完整资源条目（已完成的观测）
  counted: boolean // 暂停间隙下载、无传输命中模块缓存时为 false
  noTransfer: boolean // 模块已加载，未产生实际传输
  syncedRequestId: string | null // 同步到加载时序后的 WATE 编号
}

export type CaptureSession = {
  id: string // SESS-…
  title: string
  state: CaptureState
  ownerToken: string
  startedAt: number
  updatedAt: number
  closedAt: number | null
  segments: CaptureSegment[]
  observations: Observation[]
  syncedAt: number | null
}

export type CaptureStore = { sessions: CaptureSession[] }

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

let memoryStore: CaptureStore | null = null

export function readCaptureStore(): CaptureStore {
  if (typeof window === 'undefined' || !window.localStorage) {
    if (!memoryStore) memoryStore = { sessions: [] }
    return memoryStore
  }
  const raw = window.localStorage.getItem(CAPTURE_KEY)
  if (!raw) return { sessions: [] }
  try {
    const parsed = JSON.parse(raw) as CaptureStore
    if (!parsed || !Array.isArray(parsed.sessions)) return { sessions: [] }
    return parsed
  } catch {
    return { sessions: [] }
  }
}

export function writeCaptureStore(store: CaptureStore): void {
  if (typeof window === 'undefined' || !window.localStorage) {
    memoryStore = clone(store)
    return
  }
  window.localStorage.setItem(CAPTURE_KEY, JSON.stringify(store))
}

export function saveSession(session: CaptureSession): void {
  const store = readCaptureStore()
  const index = store.sessions.findIndex((item) => item.id === session.id)
  if (index >= 0) store.sessions[index] = clone(session)
  else store.sessions.push(clone(session))
  writeCaptureStore(store)
}

export function activeSession(store: CaptureStore): CaptureSession | null {
  const alive = store.sessions.filter((item) => item.state !== 'closed')
  return alive.length ? alive[alive.length - 1] : null
}

export function fmtWall(ms: number): string {
  const d = new Date(ms)
  const p = (n: number, len = 2) => String(n).padStart(len, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`
}

function newSessionId(now: number): string {
  const d = new Date(now)
  const p = (n: number) => String(n).padStart(2, '0')
  const rand = Math.random().toString(36).slice(2, 5)
  return `SESS-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${rand}`
}

export function startSession(title: string, ownerToken: string, now: number): CaptureSession {
  return {
    id: newSessionId(now),
    title,
    state: 'collecting',
    ownerToken,
    startedAt: now,
    updatedAt: now,
    closedAt: null,
    segments: [{ id: 'SEG-1', label: '暂停前', startedAt: now, endedAt: null }],
    observations: [],
    syncedAt: null,
  }
}

export function pauseSession(session: CaptureSession, now: number): boolean {
  if (session.state !== 'collecting') return false
  const open = session.segments[session.segments.length - 1]
  if (open && open.endedAt === null) open.endedAt = now
  session.state = 'paused'
  session.updatedAt = now
  return true
}

export function resumeSession(session: CaptureSession, now: number): boolean {
  if (session.state !== 'paused') return false
  session.segments.push({
    id: `SEG-${session.segments.length + 1}`,
    label: '恢复后',
    startedAt: now,
    endedAt: null,
  })
  session.state = 'collecting'
  session.updatedAt = now
  return true
}

export function closeSession(session: CaptureSession, now: number): boolean {
  if (session.state === 'closed') return false
  const open = session.segments[session.segments.length - 1]
  if (open && open.endedAt === null) open.endedAt = now
  session.state = 'closed'
  session.closedAt = now
  session.updatedAt = now
  return true
}

/** 发起时刻落在哪个采集段；落在暂停间隙返回 null。 */
export function segmentAt(segments: CaptureSegment[], at: number): CaptureSegment | null {
  for (const seg of segments) {
    if (at >= seg.startedAt && (seg.endedAt === null || at < seg.endedAt)) return seg
  }
  return null
}

function applyAttribution(session: CaptureSession, obs: Observation, at: number): void {
  const seg = segmentAt(session.segments, at)
  if (seg) {
    obs.segmentId = seg.id
    obs.segmentLabel = seg.label
    obs.counted = true
  } else {
    obs.segmentId = null
    obs.segmentLabel = '暂停间隙'
    obs.counted = false
  }
}

function resolveEndedPhase(session: CaptureSession, obs: Observation, endedAt: number): string {
  const own = session.segments.find((seg) => seg.id === obs.segmentId)
  if (own && endedAt >= own.startedAt && (own.endedAt === null || endedAt < own.endedAt)) {
    return '同段内结束'
  }
  const endSeg = segmentAt(session.segments, endedAt)
  if (endSeg) return `${endSeg.label}结束`
  return '暂停间隙结束'
}

/** 由导入说明符或资源 URL 推出匹配键：'./profile.js' → 'profile'，'/assets/profile-1a2b.js' → 'profile-1a2b'。 */
export function matchKeyOf(specifier: string): string {
  const clean = specifier.split('?')[0].split('#')[0]
  const last = clean.substring(clean.lastIndexOf('/') + 1)
  return last.replace(/\.[cm]?js$/, '')
}

/** 候选匹配键能否认领某个条目基名：profile 可认 profile-1a2b，但不能认 profile2。 */
function baseMatches(candidate: string, entryBase: string): boolean {
  if (entryBase === candidate) return true
  if (!entryBase.startsWith(candidate)) return false
  const next = entryBase.charAt(candidate.length)
  return next === '-' || next === '.'
}

function nextObsKey(session: CaptureSession): string {
  return `OBS-${String(session.observations.length + 1).padStart(3, '0')}`
}

function urlPath(url: string): string {
  try {
    return new URL(url).pathname
  } catch {
    return url
  }
}

/** 剖析入口触发真实查阅动作时登记一笔在途观测；归属段在条目到达时按实际 fetchStart 复核。 */
export function recordInitiation(
  session: CaptureSession,
  matchKey: string,
  url: string,
  now: number,
): Observation {
  const obs: Observation = {
    key: nextObsKey(session),
    matchKey,
    url,
    path: urlPath(url),
    initiatedAt: now,
    startedAt: null,
    endedAt: null,
    durationMs: null,
    segmentId: null,
    segmentLabel: '暂停间隙',
    endedPhase: '在途',
    complete: false,
    counted: false,
    noTransfer: false,
    syncedRequestId: null,
  }
  applyAttribution(session, obs, now)
  session.observations.push(obs)
  session.updatedAt = now
  return obs
}

/**
 * 资源条目到达时补全观测：优先认领同匹配键的在途发起，否则自立一笔。
 * 归属一律按条目的实际 fetchStart 复核，结束时刻落在哪一段也照实登记。
 */
export function completeObservationFromEntry(
  session: CaptureSession,
  entry: { name: string; startWall: number; endWall: number },
): Observation | null {
  if (entry.startWall < session.startedAt) return null // 会话开始前的页面自身加载不登记
  // 同一条目只认一次：observer 回调与兜底扫描可能先后送达同一笔
  const already = session.observations.some(
    (obs) => obs.complete && obs.url === entry.name && obs.startedAt === entry.startWall,
  )
  if (already) return null
  const entryBase = matchKeyOf(entry.name)
  const candidates = session.observations
    .filter(
      (obs) =>
        !obs.complete &&
        !obs.noTransfer &&
        (obs.url === entry.name || baseMatches(obs.matchKey, entryBase)) &&
        entry.startWall >= obs.initiatedAt - 250,
    )
    .sort((a, b) => a.initiatedAt - b.initiatedAt)
  let obs = candidates[0]
  if (!obs) {
    obs = {
      key: nextObsKey(session),
      matchKey: entryBase,
      url: entry.name,
      path: urlPath(entry.name),
      initiatedAt: entry.startWall,
      startedAt: null,
      endedAt: null,
      durationMs: null,
      segmentId: null,
      segmentLabel: '暂停间隙',
      endedPhase: '在途',
      complete: false,
      counted: false,
      noTransfer: false,
      syncedRequestId: null,
    }
    session.observations.push(obs)
  }
  obs.startedAt = entry.startWall
  obs.endedAt = entry.endWall
  obs.durationMs = Math.max(0, Math.round(entry.endWall - entry.startWall))
  obs.complete = true
  applyAttribution(session, obs, entry.startWall)
  obs.endedPhase = resolveEndedPhase(session, obs, entry.endWall)
  session.updatedAt = entry.endWall
  return obs
}

/** 导入已兑现但性能条目迟迟未到：说明命中模块缓存，没有产生实际传输。 */
export function markNoTransfer(session: CaptureSession, obsKey: string, now: number): boolean {
  const obs = session.observations.find((item) => item.key === obsKey)
  if (!obs || obs.complete) return false
  obs.noTransfer = true
  obs.counted = false
  obs.endedPhase = '无传输'
  session.updatedAt = now
  return true
}

/** 加载时序附注：写清哪次会话哪笔观测、哪段发起、何时结束、能否作为已完成观测参与确认。 */
export function buildWaterfallNote(session: CaptureSession, obs: Observation): string {
  const start = fmtWall(obs.startedAt ?? obs.initiatedAt)
  const end = obs.endedAt === null ? '在途未结束' : fmtWall(obs.endedAt)
  return `会话${session.id}·${obs.key}·${obs.segmentLabel}发起·${obs.endedPhase}·发起${start}·结束${end}·已完成观测可参与确认`
}

function nextWaterfallNumber(rows: EntryRow[]): number {
  let max = 0
  for (const row of rows) {
    for (const field of ['请求编号', '登记编号']) {
      const match = /^WATE-(\d+)$/.exec(String(row[field] ?? ''))
      if (match) max = Math.max(max, Number(match[1]))
    }
  }
  return max
}

/**
 * 把会话里已完成且计入的观测同步为加载时序的待确认记录。
 * 按观测编号幂等：暂停间隙与恢复后的记录各自成行，绝不合并成同一次结果。
 */
export function syncSessionToWaterfall(session: CaptureSession): string[] {
  const rows = listRows('waterfall')
  let nextNum = nextWaterfallNumber(rows)
  let nextId = Math.max(0, ...rows.map((row) => Number(row.id) || 0))
  const created: string[] = []
  for (const obs of session.observations) {
    if (!obs.counted || !obs.complete || obs.syncedRequestId) continue
    nextNum += 1
    nextId += 1
    const requestId = `WATE-${String(nextNum).padStart(4, '0')}`
    const row: EntryRow = {
      id: nextId,
      请求编号: requestId,
      资源路径: obs.path,
      耗时毫秒: Math.max(0, Math.round(obs.durationMs ?? 0)),
      登记编号: requestId,
      负责人: '采集会话',
      生效版本: '',
      附注: buildWaterfallNote(session, obs),
      status: '待确认',
      pending: true,
      abnormal: false,
    }
    rows.push(row)
    obs.syncedRequestId = requestId
    created.push(requestId)
  }
  if (created.length) {
    saveRows('waterfall', rows)
    session.syncedAt = Date.now()
    session.updatedAt = Date.now()
  }
  return created
}

/** 加载时序聚合面板用的会话统计。 */
export function summarizeCapture(store: CaptureStore): {
  captureSessions: number
  activeSessions: number
  prePauseTransfers: number
  postResumeTransfers: number
  gapExcludedTransfers: number
  inFlightObservations: number
} {
  let prePauseTransfers = 0
  let postResumeTransfers = 0
  let gapExcludedTransfers = 0
  let inFlightObservations = 0
  for (const session of store.sessions) {
    for (const obs of session.observations) {
      if (obs.noTransfer) continue
      if (obs.counted && !obs.complete) {
        inFlightObservations += 1
        continue
      }
      if (!obs.complete) continue
      if (obs.counted && obs.segmentLabel === '暂停前') prePauseTransfers += 1
      else if (obs.counted && obs.segmentLabel === '恢复后') postResumeTransfers += 1
      else if (!obs.counted && obs.segmentLabel === '暂停间隙') gapExcludedTransfers += 1
    }
  }
  return {
    captureSessions: store.sessions.length,
    activeSessions: store.sessions.filter((item) => item.state !== 'closed').length,
    prePauseTransfers,
    postResumeTransfers,
    gapExcludedTransfers,
    inFlightObservations,
  }
}
