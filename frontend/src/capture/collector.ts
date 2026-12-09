import {
  activeSession,
  closeSession,
  completeObservationFromEntry,
  markNoTransfer,
  matchKeyOf,
  pauseSession,
  readCaptureStore,
  recordInitiation,
  resumeSession,
  saveSession,
  startSession,
  syncSessionToWaterfall,
  type CaptureSession,
} from '@/data/capture-store'

// 图册页面的采集器：持有会话属主锁、用 PerformanceObserver 收割资源条目，
// 并把剖析入口的查阅动作登记成在途观测。只有会话属主页面才写会话；
// 暂停期间在别的标签页打开另一张图册，其下载不会混入原会话。

const LOCK_KEY = 'perf-profile-desk:capture-lock'
const OWNER_KEY = 'perf-profile-desk:capture-owner'
const LOCK_TTL_MS = 5000
const HEARTBEAT_MS = 2000
const SETTLE_GRACE_MS = 400

export type CollectorRole = 'owner' | 'observer'

type Lock = { token: string; at: number }

function readLock(): Lock | null {
  try {
    const raw = window.localStorage.getItem(LOCK_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Lock
    return typeof parsed?.token === 'string' && typeof parsed?.at === 'number' ? parsed : null
  } catch {
    return null
  }
}

export class AtlasCollector {
  role: CollectorRole = 'observer'
  lastMessage = ''
  private token = ''
  private observer: PerformanceObserver | null = null
  private heartbeat = 0
  private listeners = new Set<() => void>()

  init(): void {
    if (typeof window === 'undefined') return
    const stored = window.sessionStorage.getItem(OWNER_KEY)
    const lock = readLock()
    const now = Date.now()
    if (lock && now - lock.at < LOCK_TTL_MS && lock.token !== stored) {
      // 另一标签页正持有会话：本页只读，本页产生的下载不写入原会话
      this.role = 'observer'
      this.lastMessage = '采集会话由其他页面持有，本页只读，本页产生的下载不会计入该会话'
      return
    }
    this.role = 'owner'
    this.token = stored ?? (crypto.randomUUID ? crypto.randomUUID() : `tok-${Date.now()}`)
    window.sessionStorage.setItem(OWNER_KEY, this.token)
    this.writeLock()
    this.heartbeat = window.setInterval(() => this.writeLock(), HEARTBEAT_MS)
    window.addEventListener('beforeunload', () => this.releaseLock())
    const session = this.session()
    if (session && session.state !== 'closed') this.attach()
  }

  subscribe(listener: () => void): void {
    this.listeners.add(listener)
  }

  session(): CaptureSession | null {
    return activeSession(readCaptureStore())
  }

  get writable(): boolean {
    return this.role === 'owner'
  }

  start(title: string): void {
    if (!this.guard()) return
    if (this.session()) {
      this.lastMessage = '已有一次未结束的采集会话，先结束再开始'
      this.emit()
      return
    }
    const session = startSession(title, this.token, Date.now())
    saveSession(session)
    this.attach()
    this.lastMessage = `采集会话 ${session.id} 已开始，段SEG-1（暂停前）采集中`
    this.emit()
  }

  pause(): void {
    if (!this.guard()) return
    const session = this.session()
    if (!session || !pauseSession(session, Date.now())) {
      this.lastMessage = '当前不在采集中，无法暂停'
      this.emit()
      return
    }
    saveSession(session)
    this.lastMessage = `已暂停采集，段${session.segments[session.segments.length - 1].id}（暂停前）封闭；在途分片结束后仍归暂停前段，暂停间隙新产生的下载不计入会话`
    this.emit()
  }

  resume(): void {
    if (!this.guard()) return
    const session = this.session()
    if (!session || !resumeSession(session, Date.now())) {
      this.lastMessage = '当前不在暂停状态，无法恢复'
      this.emit()
      return
    }
    saveSession(session)
    this.attach()
    this.lastMessage = `已恢复采集，段${session.segments[session.segments.length - 1].id}（恢复后）开始`
    this.emit()
  }

  finish(): void {
    if (!this.guard()) return
    const session = this.session()
    if (!session) {
      this.lastMessage = '没有进行中的采集会话'
      this.emit()
      return
    }
    closeSession(session, Date.now())
    const created = syncSessionToWaterfall(session)
    saveSession(session)
    this.detach()
    this.lastMessage = created.length
      ? `采集会话已结束，同步${created.length}条到加载时序待确认清单：${created.join('、')}`
      : '采集会话已结束，没有新的可同步观测'
    this.emit()
  }

  /** 把已完成且计入会话的观测同步成加载时序的待确认记录（幂等）。 */
  syncNow(): void {
    if (!this.guard()) return
    const session = this.session()
    if (!session) {
      this.lastMessage = '没有进行中的采集会话'
      this.emit()
      return
    }
    const created = syncSessionToWaterfall(session)
    saveSession(session)
    this.lastMessage = created.length
      ? `已同步${created.length}条到加载时序待确认清单：${created.join('、')}`
      : '没有新的可同步观测'
    this.emit()
  }

  /** 剖析入口的查阅动作：登记一笔在途观测，返回观测编号。 */
  noteInitiation(specifier: string): string | null {
    const session = this.session()
    if (this.role !== 'owner' || !session || session.state === 'closed') return null
    const url = new URL(specifier, window.location.href).href
    const obs = recordInitiation(session, matchKeyOf(specifier), url, Date.now())
    saveSession(session)
    this.emit()
    return obs.key
  }

  /** 导入兑现后稍等性能条目；仍无匹配条目则判定为模块缓存命中、无实际传输。 */
  markSettled(obsKey: string | null): void {
    if (!obsKey || this.role !== 'owner') return
    window.setTimeout(() => {
      const session = this.session()
      if (!session) return
      const obs = session.observations.find((item) => item.key === obsKey)
      if (!obs || obs.complete) return
      if (!this.scanBufferedEntries(session, obsKey)) {
        if (markNoTransfer(session, obsKey, Date.now())) {
          saveSession(session)
          this.emit()
        }
      }
    }, SETTLE_GRACE_MS)
  }

  private guard(): boolean {
    if (this.role !== 'owner') {
      this.lastMessage = '采集会话由其他页面持有，本页只读'
      return false
    }
    return true
  }

  private attach(): void {
    if (this.observer || typeof PerformanceObserver === 'undefined') return
    this.observer = new PerformanceObserver((list) => {
      const session = this.session()
      if (!session || session.state === 'closed') return
      let changed = false
      for (const entry of list.getEntries()) {
        if (entry.entryType !== 'resource') continue
        const timing = entry as PerformanceResourceTiming
        const obs = completeObservationFromEntry(session, {
          name: timing.name,
          startWall: performance.timeOrigin + timing.startTime,
          endWall: performance.timeOrigin + timing.responseEnd,
        })
        if (obs) changed = true
      }
      if (changed) {
        // 收割即同步：暂停前发起、暂停间隙结束的在途分片一落地就进入待确认清单
        syncSessionToWaterfall(session)
        saveSession(session)
        this.emit()
      }
    })
    this.observer.observe({ type: 'resource', buffered: true })
  }

  private detach(): void {
    this.observer?.disconnect()
    this.observer = null
  }

  /** 兜底扫描：observer 回调尚未送达时，直接从资源缓冲里认领匹配条目。 */
  private scanBufferedEntries(session: CaptureSession, obsKey: string): boolean {
    const obs = session.observations.find((item) => item.key === obsKey)
    if (!obs || obs.complete || typeof performance === 'undefined') return false
    const entries = performance.getEntriesByType('resource') as PerformanceResourceTiming[]
    const hit = entries.find((entry) => {
      const startWall = performance.timeOrigin + entry.startTime
      if (startWall < obs.initiatedAt - 250) return false
      if (entry.name === obs.url) return true
      const base = matchKeyOf(entry.name)
      return base === obs.matchKey || base.startsWith(`${obs.matchKey}-`)
    })
    if (!hit) return false
    const completed = completeObservationFromEntry(session, {
      name: hit.name,
      startWall: performance.timeOrigin + hit.startTime,
      endWall: performance.timeOrigin + hit.responseEnd,
    })
    if (!completed) return false
    syncSessionToWaterfall(session)
    saveSession(session)
    this.emit()
    return true
  }

  private writeLock(): void {
    try {
      window.localStorage.setItem(LOCK_KEY, JSON.stringify({ token: this.token, at: Date.now() }))
    } catch {
      /* 忽略写入失败 */
    }
  }

  private releaseLock(): void {
    const lock = readLock()
    if (lock && lock.token === this.token) {
      try {
        window.localStorage.removeItem(LOCK_KEY)
      } catch {
        /* 忽略 */
      }
    }
    if (this.heartbeat) window.clearInterval(this.heartbeat)
  }

  private emit(): void {
    for (const listener of this.listeners) listener()
  }
}
