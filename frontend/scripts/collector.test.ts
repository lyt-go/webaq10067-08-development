// 采集器集成验证：用最小浏览器垫片在 node 里跑通完整场景——
// 属主锁、暂停时在途分片、间隙中另一张图册的下载、恢复后第二笔访问、
// 收割即同步到加载时序待确认清单、非属主标签页只读。
import assert from 'node:assert/strict'

// ---- 浏览器垫片（须在调用采集器之前装好）----
function storageShim() {
  const map = new Map<string, string>()
  return {
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => void map.set(k, String(v)),
    removeItem: (k: string) => void map.delete(k),
    clear: () => map.clear(),
  }
}

const T0 = 1_000_000_000_000
let clock = T0
Date.now = () => clock

const localStorageShim = storageShim()
let sessionStorageShim = storageShim()

type FakeEntry = { name: string; startTime: number; responseEnd: number; entryType: string }
class FakePerformanceObserver {
  static instances: FakePerformanceObserver[] = []
  private cb: (list: { getEntries: () => FakeEntry[] }) => void
  constructor(cb: (list: { getEntries: () => FakeEntry[] }) => void) {
    this.cb = cb
    FakePerformanceObserver.instances.push(this)
  }
  observe(): void {}
  disconnect(): void {}
  deliver(entries: FakeEntry[]): void {
    this.cb({ getEntries: () => entries })
  }
}

const windowShim = {
  localStorage: localStorageShim,
  sessionStorage: sessionStorageShim,
  setInterval: () => 1,
  clearInterval: () => undefined,
  setTimeout: (fn: () => void) => {
    fn()
    return 1
  },
  addEventListener: () => undefined,
  location: { href: 'http://127.0.0.1:5173/desk.html' },
}

Object.assign(globalThis, {
  window: windowShim,
  performance: { timeOrigin: T0, getEntriesByType: () => [] },
  PerformanceObserver: FakePerformanceObserver,
})

const { AtlasCollector } = await import('@/capture/collector')
const { readCaptureStore, activeSession } = await import('@/data/capture-store')
const { listRows } = await import('@/data/local-store')

let passed = 0
function check(name: string, fn: () => void): void {
  fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

const observer = () => FakePerformanceObserver.instances[FakePerformanceObserver.instances.length - 1]
const entry = (name: string, startWall: number, endWall: number): FakeEntry => ({
  name,
  startTime: startWall - T0,
  responseEnd: endWall - T0,
  entryType: 'resource',
})

// ---- 属主标签页：完整暂停-恢复流程 ----
clock = T0 + 100
const atlas = new AtlasCollector()
atlas.init()
check('首个图册页面取得会话属主身份', () => {
  assert.equal(atlas.role, 'owner')
  assert.equal(atlas.writable, true)
})

clock = T0 + 200
atlas.start('北岭步道图册')
clock = T0 + 1000
const key1 = atlas.noteInitiation('./profile.js')
check('开始采集后从剖析入口登记在途观测', () => {
  assert.ok(key1)
  const session = activeSession(readCaptureStore())!
  assert.equal(session.state, 'collecting')
  assert.equal(session.observations.length, 1)
  assert.equal(session.observations[0].segmentLabel, '暂停前')
  assert.equal(session.observations[0].complete, false)
})

clock = T0 + 2000
atlas.pause()
check('点暂停时分片请求仍在途', () => {
  const session = activeSession(readCaptureStore())!
  assert.equal(session.state, 'paused')
  assert.equal(session.observations[0].complete, false)
})

// 暂停间隙：另一张图册（同标签页）产生的下载
observer().deliver([entry('http://127.0.0.1:5173/profile2.js', T0 + 2500, T0 + 2600)])
// 被卡住的分片响应在暂停间隙到达
observer().deliver([entry('http://127.0.0.1:5173/profile.js', T0 + 1010, T0 + 3000)])

check('在途分片归暂停前段并即刻同步，间隙下载不计入原会话', () => {
  const session = activeSession(readCaptureStore())!
  const r1 = session.observations.find((o) => o.key === key1)!
  assert.equal(r1.complete, true)
  assert.equal(r1.segmentLabel, '暂停前')
  assert.equal(r1.endedPhase, '暂停间隙结束')
  const gap = session.observations.find((o) => o.url.endsWith('profile2.js'))!
  assert.equal(gap.segmentLabel, '暂停间隙')
  assert.equal(gap.counted, false)
  assert.equal(gap.syncedRequestId, null, '间隙下载不进入加载时序')
  const rows = listRows('waterfall')
  const synced = rows.filter((row) => String(row['附注']).includes(session.id))
  assert.equal(synced.length, 1, '收割即同步：暂停间隙里已完成的分片已进入待确认清单')
  assert.equal(synced[0].status, '待确认')
  assert.ok(String(synced[0]['附注']).includes('暂停前发起'))
  assert.ok(String(synced[0]['附注']).includes('暂停间隙结束'))
})

// 重新打开继续采集：恢复后发起第二笔真实访问
clock = T0 + 4000
atlas.resume()
clock = T0 + 5000
const key2 = atlas.noteInitiation('./profile.js')
observer().deliver([entry('http://127.0.0.1:5173/profile.js', T0 + 5010, T0 + 5300)])

check('恢复后的第二笔访问归恢复后段，与暂停前的记录各自成行', () => {
  const session = activeSession(readCaptureStore())!
  const r2 = session.observations.find((o) => o.key === key2)!
  assert.equal(r2.segmentLabel, '恢复后')
  assert.equal(r2.endedPhase, '同段内结束')
  const rows = listRows('waterfall').filter((row) => String(row['附注']).includes(session.id))
  assert.equal(rows.length, 2)
  const note1 = String(rows[0]['附注'])
  const note2 = String(rows[1]['附注'])
  assert.ok(note1.includes('暂停前发起') && note2.includes('恢复后发起'))
  assert.notEqual(rows[0]['请求编号'], rows[1]['请求编号'], '暂停间隙前后的记录不会办成同一次结果')
})

clock = T0 + 6000
atlas.finish()
check('结束采集后会话关闭且无新增同步', () => {
  assert.equal(activeSession(readCaptureStore()), null)
  const closed = readCaptureStore().sessions[0]
  assert.equal(closed.state, 'closed')
})

// ---- 另一标签页（另一张图册）：只读，不写入原会话 ----
localStorageShim.clear() // 清出干净环境：重新开一次会话验证属主锁
check('另一标签页在会话被持有时只读', () => {
  clock = T0 + 7000
  const first = new AtlasCollector()
  first.init()
  first.start('北岭步道图册')
  assert.equal(first.role, 'owner')
  // 第二个标签页：自己的 sessionStorage，但 localStorage 里的锁被第一页持有
  windowShim.sessionStorage = storageShim()
  const second = new AtlasCollector()
  second.init()
  assert.equal(second.role, 'observer')
  assert.equal(second.writable, false)
  assert.ok(second.lastMessage.includes('其他页面持有'))
  assert.equal(second.noteInitiation('./profile2.js'), null, '另一张图册的下载不登记进原会话')
  const session = activeSession(readCaptureStore())!
  assert.equal(session.observations.length, 0)
})

console.log(`\n${passed} 项检查全部通过`)
