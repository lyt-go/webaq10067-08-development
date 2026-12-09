import { AtlasCollector } from './collector'
import {
  fmtWall,
  type CaptureSession,
  type Observation,
} from '@/data/capture-store'
import './atlas.css'

// 图册页面的采集会话面板：从剖析入口（查看沿线剖面）发起采集，
// 支持暂停/恢复同一次会话，并把采集状态同步到加载时序的待确认清单。

export type AtlasPageOptions = {
  atlasTitle: string
  panel: string // 采集面板挂载点选择器
  openButton: string // 查看沿线剖面按钮选择器
  profileContainer: string // 剖面渲染容器选择器
  profileSpecifier: string // 剖面分片的导入说明符，如 './profile.js'
  loadProfile: () => Promise<{ renderProfile: (container: HTMLElement) => void }>
}

const STATE_TEXT: Record<string, string> = {
  collecting: '采集中',
  paused: '已暂停',
  closed: '已结束',
}

export function initAtlasPage(opts: AtlasPageOptions): void {
  const collector = new AtlasCollector()
  collector.init()

  const panel = document.querySelector<HTMLElement>(opts.panel)
  const openButton = document.querySelector<HTMLButtonElement>(opts.openButton)
  const container = document.querySelector<HTMLElement>(opts.profileContainer)

  openButton?.addEventListener('click', async () => {
    // 剖析入口的查阅动作：登记一笔在途观测，再真正发起分片请求
    const obsKey = collector.noteInitiation(opts.profileSpecifier)
    try {
      const mod = await opts.loadProfile()
      if (container) mod.renderProfile(container)
    } finally {
      collector.markSettled(obsKey)
    }
  })

  const render = () => {
    if (!panel) return
    panel.replaceChildren(buildPanel(collector, opts.atlasTitle))
  }
  collector.subscribe(render)
  render()
}

function buildPanel(collector: AtlasCollector, atlasTitle: string): HTMLElement {
  const session = collector.session()
  const root = el('section', 'capture-panel')
  root.dataset.testid = 'capture-panel'

  const head = el('div', 'capture-head')
  const title = el('h2', 'capture-title')
  title.textContent = '采集会话'
  head.append(title)
  const badge = el('span', 'capture-badge')
  badge.dataset.testid = 'capture-state'
  if (!session) {
    badge.textContent = '未开始'
    badge.dataset.state = 'none'
  } else {
    badge.textContent = STATE_TEXT[session.state] ?? session.state
    badge.dataset.state = session.state
  }
  head.append(badge)
  root.append(head)

  if (!collector.writable) {
    const notice = el('p', 'capture-notice')
    notice.dataset.testid = 'capture-readonly'
    notice.textContent = '采集会话由其他页面持有，本页只读；本页（另一张图册）产生的下载不会写入该会话。'
    root.append(notice)
  }

  const meta = el('p', 'capture-meta')
  meta.dataset.testid = 'capture-meta'
  meta.textContent = session
    ? `会话 ${session.id} · ${session.title} · 开始于 ${fmtWall(session.startedAt)}`
    : '尚未开始采集会话'
  root.append(meta)

  if (collector.writable) {
    root.append(buildActions(collector, session, atlasTitle))
  }

  const message = el('p', 'capture-message')
  message.dataset.testid = 'capture-message'
  message.textContent = collector.lastMessage
  root.append(message)

  if (session) {
    root.append(buildSegments(session))
    root.append(buildObservations(session))
  }

  const footnote = el('p', 'capture-footnote')
  footnote.textContent =
    '归属规则：传输按发起时刻归属采集段；暂停间隙的下载不计入会话；暂停前发起、间隙中结束的在途分片仍归暂停前段，作为已完成观测可参与确认。'
  root.append(footnote)
  return root
}

function buildActions(
  collector: AtlasCollector,
  session: CaptureSession | null,
  atlasTitle: string,
): HTMLElement {
  const bar = el('div', 'capture-actions')
  const add = (testid: string, label: string, enabled: boolean, onClick: () => void) => {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = label
    button.dataset.testid = testid
    button.disabled = !enabled
    button.addEventListener('click', onClick)
    bar.append(button)
  }
  add('capture-start', '开始采集', !session, () => collector.start(atlasTitle))
  add('capture-pause', '暂停采集', !!session && session.state === 'collecting', () => collector.pause())
  add('capture-resume', '恢复采集', !!session && session.state === 'paused', () => collector.resume())
  add('capture-sync', '同步到加载时序', !!session, () => collector.syncNow())
  add('capture-finish', '结束采集并同步', !!session, () => collector.finish())
  return bar
}

function buildSegments(session: CaptureSession): HTMLElement {
  const wrap = el('div', 'capture-segments')
  const head = el('h3', 'capture-subtitle')
  head.textContent = '采集段'
  wrap.append(head)
  const list = document.createElement('ol')
  list.dataset.testid = 'capture-segments'
  for (const seg of session.segments) {
    const item = document.createElement('li')
    const end = seg.endedAt === null ? '采集中' : fmtWall(seg.endedAt)
    item.textContent = `${seg.id} · ${seg.label} · ${fmtWall(seg.startedAt)} → ${end}`
    list.append(item)
  }
  wrap.append(list)
  return wrap
}

function observationStatus(obs: Observation): string {
  if (obs.noTransfer) return '无传输（模块已加载）'
  if (!obs.complete) return '在途 · 暂不可确认'
  if (!obs.counted) return '已完成 · 暂停间隙不计入'
  return '已完成观测 · 可参与确认'
}

function buildObservations(session: CaptureSession): HTMLElement {
  const wrap = el('div', 'capture-observations')
  const head = el('h3', 'capture-subtitle')
  head.textContent = '采集观测'
  wrap.append(head)
  const table = document.createElement('table')
  table.dataset.testid = 'capture-observations'
  const thead = document.createElement('thead')
  const headRow = document.createElement('tr')
  for (const label of ['观测', '资源', '归属', '发起时刻', '结束时刻', '耗时ms', '观测状态', '同步记录']) {
    const th = document.createElement('th')
    th.textContent = label
    headRow.append(th)
  }
  thead.append(headRow)
  table.append(thead)
  const tbody = document.createElement('tbody')
  for (const obs of session.observations) {
    const tr = document.createElement('tr')
    tr.dataset.testid = `capture-obs-${obs.key}`
    const cells = [
      obs.key,
      obs.path,
      obs.counted ? obs.segmentLabel : `${obs.segmentLabel}（不计入）`,
      fmtWall(obs.startedAt ?? obs.initiatedAt),
      obs.endedAt === null ? '—' : fmtWall(obs.endedAt),
      obs.durationMs === null ? '—' : String(obs.durationMs),
      observationStatus(obs),
      obs.syncedRequestId ?? '—',
    ]
    for (const text of cells) {
      const td = document.createElement('td')
      td.textContent = text
      tr.append(td)
    }
    tbody.append(tr)
  }
  if (!session.observations.length) {
    const tr = document.createElement('tr')
    const td = document.createElement('td')
    td.colSpan = 8
    td.textContent = '暂无观测，点击“查看沿线剖面”发起一次真实查阅'
    tr.append(td)
    tbody.append(tr)
  }
  table.append(tbody)
  wrap.append(table)
  return wrap
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  node.className = className
  return node
}
