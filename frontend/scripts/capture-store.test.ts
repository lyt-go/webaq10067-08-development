// 采集会话归属与同步逻辑的验证脚本（node 运行，不依赖浏览器）。
// 场景对照需求：暂停时分片在途 → 间隙中另一张图册下载 → 间隙内分片结束 →
// 恢复后重新打开继续采集 → 同步到加载时序待确认清单。
import assert from 'node:assert/strict'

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
  segmentAt,
  startSession,
  summarizeCapture,
  syncSessionToWaterfall,
} from '@/data/capture-store'
import { listRows } from '@/data/local-store'

const T0 = Date.parse('2026-12-09T10:00:00.000')
const URL_PROFILE = 'http://127.0.0.1:5173/profile.js'
const URL_PROFILE2 = 'http://127.0.0.1:5173/profile2.js'

let passed = 0
function check(name: string, fn: () => void): void {
  fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

// ---- 基础工具 ----
check('matchKeyOf 从说明符与构建产物名推出匹配键', () => {
  assert.equal(matchKeyOf('./profile.js'), 'profile')
  assert.equal(matchKeyOf('http://127.0.0.1:5173/profile2.js'), 'profile2')
  assert.equal(matchKeyOf('http://127.0.0.1:5173/assets/profile-1a2b.js'), 'profile-1a2b')
})

// ---- 主场景：暂停-间隙-恢复 ----
const session = startSession('北岭步道图册', 'tok-test', T0)
assert.equal(session.segments.length, 1)
assert.equal(session.segments[0].label, '暂停前')

// t+1s：查看沿线剖面，分片请求发起（在途）
const r1 = recordInitiation(session, 'profile', URL_PROFILE, T0 + 1000)
assert.equal(r1.segmentLabel, '暂停前')
assert.equal(r1.counted, true)
assert.equal(r1.complete, false)

// t+2s：用户点暂停，R1 仍在途
pauseSession(session, T0 + 2000)
assert.equal(session.state, 'paused')
assert.equal(session.segments[0].endedAt, T0 + 2000)

// t+2.5s：暂停间隙里另一张图册产生的下载 —— 不应算作原会话
const gap = recordInitiation(session, 'profile2', URL_PROFILE2, T0 + 2500)
completeObservationFromEntry(session, { name: URL_PROFILE2, startWall: T0 + 2500, endWall: T0 + 2800 })
assert.equal(gap.segmentLabel, '暂停间隙')
assert.equal(gap.counted, false)
assert.equal(gap.complete, true)

// t+3s：被卡住的分片响应到达 —— 暂停前发起、暂停间隙结束、已完成观测
completeObservationFromEntry(session, { name: URL_PROFILE, startWall: T0 + 1010, endWall: T0 + 3000 })
assert.equal(r1.complete, true)
assert.equal(r1.segmentLabel, '暂停前', '在途分片仍归暂停前段')
assert.equal(r1.endedPhase, '暂停间隙结束')
assert.equal(r1.endedAt, T0 + 3000)
assert.equal(r1.durationMs, 1990)

// t+4s：恢复采集，随后重新打开继续采集（第二笔真实访问）
resumeSession(session, T0 + 4000)
assert.equal(session.segments.length, 2)
assert.equal(session.segments[1].label, '恢复后')
const r2 = recordInitiation(session, 'profile', URL_PROFILE, T0 + 5000)
completeObservationFromEntry(session, { name: URL_PROFILE, startWall: T0 + 5010, endWall: T0 + 5400 })
assert.equal(r2.segmentLabel, '恢复后')
assert.equal(r2.endedPhase, '同段内结束')
assert.notEqual(r2.key, r1.key, '暂停前后两笔访问是两条独立观测')

check('暂停-间隙-恢复场景下的归属与结束阶段判定', () => {
  assert.equal(session.observations.length, 3)
})

// ---- 同步到加载时序待确认清单 ----
const before = listRows('waterfall').length
const created = syncSessionToWaterfall(session)
check('同步只登记计入会话的已完成观测，间隙下载不算作原会话', () => {
  assert.equal(created.length, 2, 'R1 与 R2 各成一条，间隙下载不同步')
  const rows = listRows('waterfall')
  assert.equal(rows.length, before + 2)
  const w1 = rows.find((row) => row['请求编号'] === created[0])
  const w2 = rows.find((row) => row['请求编号'] === created[1])
  assert.ok(w1 && w2)
  assert.equal(w1.status, '待确认')
  assert.equal(w1.pending, true)
  assert.equal(w1['资源路径'], '/profile.js')
  assert.equal(w1['耗时毫秒'], 1990)
  assert.equal(w2['耗时毫秒'], 390)
})

check('加载时序记录能说明暂停前发起、结束时刻与可确认性', () => {
  const rows = listRows('waterfall')
  const w1 = rows.find((row) => row['请求编号'] === created[0])
  const note = String(w1?.['附注'] ?? '')
  assert.ok(note.includes('暂停前发起'), note)
  assert.ok(note.includes('暂停间隙结束'), note)
  assert.ok(note.includes('结束2026-12-09'), note)
  assert.ok(note.includes('已完成观测可参与确认'), note)
  assert.ok(note.includes(session.id), '复查结果可追到原会话')
  assert.ok(note.includes(r1.key), '复查结果可追到原观测')
  const w2 = rows.find((row) => row['请求编号'] === created[1])
  const note2 = String(w2?.['附注'] ?? '')
  assert.ok(note2.includes('恢复后发起'), note2)
  assert.notEqual(created[0], created[1], '暂停间隙与恢复后的记录不会办成同一次结果')
})

check('重复同步幂等，不产生重复记录', () => {
  const again = syncSessionToWaterfall(session)
  assert.equal(again.length, 0)
  assert.equal(listRows('waterfall').length, before + 2)
})

// ---- 两段并发：R1 跨暂停与恢复，恢复后才结束 ----
const s2 = startSession('并发场景', 'tok-test', T0 + 10000)
const slow = recordInitiation(s2, 'profile', URL_PROFILE, T0 + 11000)
pauseSession(s2, T0 + 12000)
resumeSession(s2, T0 + 13000)
const fast = recordInitiation(s2, 'profile2', URL_PROFILE2, T0 + 13100)
completeObservationFromEntry(s2, { name: URL_PROFILE2, startWall: T0 + 13100, endWall: T0 + 13300 })
// 慢分片在恢复后的段里才结束：仍归暂停前段，结束阶段照实登记
completeObservationFromEntry(s2, { name: URL_PROFILE, startWall: T0 + 11010, endWall: T0 + 13500 })
check('两段采集并发时按发起时刻归属，结束阶段照实登记', () => {
  assert.equal(slow.segmentLabel, '暂停前')
  assert.equal(slow.endedPhase, '恢复后结束')
  assert.equal(fast.segmentLabel, '恢复后')
  const created2 = syncSessionToWaterfall(s2)
  assert.equal(created2.length, 2)
})

// ---- 在途与无传输 ----
const s3 = startSession('在途场景', 'tok-test', T0 + 20000)
const pending = recordInitiation(s3, 'profile', URL_PROFILE, T0 + 21000)
const cached = recordInitiation(s3, 'profile', URL_PROFILE, T0 + 22000)
markNoTransfer(s3, cached.key, T0 + 22400)
const created3 = syncSessionToWaterfall(s3)
check('在途与无传输的观测不进入待确认清单', () => {
  assert.equal(created3.length, 0)
  assert.equal(pending.complete, false)
  assert.equal(cached.noTransfer, true)
  assert.equal(cached.counted, false)
})

// ---- 汇总统计（加载时序聚合面板）----
saveSession(session)
saveSession(s2)
saveSession(s3)
const summary = summarizeCapture(readCaptureStore())
check('汇总统计区分暂停前、恢复后与暂停间隙排除', () => {
  assert.equal(summary.captureSessions, 3)
  assert.equal(summary.prePauseTransfers, 2, '主场景R1 + 并发场景慢分片')
  assert.equal(summary.postResumeTransfers, 2, '主场景R2 + 并发场景快分片')
  assert.equal(summary.gapExcludedTransfers, 1, '另一张图册在暂停间隙的下载')
  assert.equal(summary.inFlightObservations, 1, '在途场景的在途观测')
})

// ---- 边界：会话外的条目不登记；段归属函数 ----
const s4 = startSession('边界场景', 'tok-test', T0 + 30000)
const pre = completeObservationFromEntry(s4, { name: URL_PROFILE, startWall: T0 + 29000, endWall: T0 + 29100 })
check('会话开始前完成的资源不登记', () => {
  assert.equal(pre, null)
  assert.equal(s4.observations.length, 0)
})
check('segmentAt 只认采集段，间隙返回 null', () => {
  pauseSession(s4, T0 + 31000)
  assert.equal(segmentAt(s4.segments, T0 + 30500)?.label, '暂停前')
  assert.equal(segmentAt(s4.segments, T0 + 31500), null)
  resumeSession(s4, T0 + 32000)
  assert.equal(segmentAt(s4.segments, T0 + 32500)?.label, '恢复后')
  closeSession(s4, T0 + 33000)
  assert.equal(activeSession(readCaptureStore())?.id, s3.id, 's4 结束后最近未关闭的是 s3')
})

// ---- 同一条目重复送达（observer 与兜底扫描竞争）----
const s5 = startSession('去重场景', 'tok-test', T0 + 40000)
const dup = recordInitiation(s5, 'profile', URL_PROFILE, T0 + 41000)
const entry = { name: URL_PROFILE, startWall: T0 + 41010, endWall: T0 + 41300 }
completeObservationFromEntry(s5, entry)
completeObservationFromEntry(s5, entry) // 同一条目再次送达
check('同一资源条目重复送达只记一笔观测', () => {
  assert.equal(dup.complete, true)
  assert.equal(s5.observations.length, 1)
  assert.equal(syncSessionToWaterfall(s5).length, 1)
})

console.log(`\n${passed} 项检查全部通过`)
