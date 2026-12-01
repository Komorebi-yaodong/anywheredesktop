import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { trayConversationEntries } from '../main/core/conversationVisibility.js'
import { createMacWindowActivation } from '../main/core/macWindowActivation.js'

function fixture() {
  let time = 1000
  let quitting = false
  let shown = 0
  const scheduled = new Map()
  let nextId = 0
  const activation = createMacWindowActivation({
    showMainWindow: () => shown++,
    isQuitting: () => quitting,
    now: () => time,
    schedule: (run, delay) => {
      const id = nextId++
      scheduled.set(id, { run, at: time + delay })
      return id
    },
    cancel: (id) => scheduled.delete(id)
  })
  return {
    activation,
    get shown() {
      return shown
    },
    quit() {
      quitting = true
    },
    advance(ms) {
      const until = time + ms
      for (const [id, { run, at }] of scheduled) {
        if (at > until) continue
        time = at
        scheduled.delete(id)
        run()
      }
      time = until
    }
  }
}

for (const hasVisibleWindows of [true, false]) {
  const f = fixture()
  f.activation.onReopen({}, hasVisibleWindows)
  f.activation.onReopen({}, hasVisibleWindows)
  f.advance(299)
  assert.equal(f.shown, 0)
  f.advance(1)
  assert.equal(f.shown, 1, 'app icon opens settings even with visible or minimized windows')
}

for (const reopenFirst of [true, false]) {
  const f = fixture()
  const a = f.activation
  const operations = reopenFirst
    ? [a.onReopen, a.onConversationRestored]
    : [a.onConversationRestored, a.onReopen]
  operations[0]()
  f.advance(150)
  operations[1]()
  f.advance(301)
  assert.equal(f.shown, 0, 'native restore wins regardless of event order')
  a.onReopen()
  f.advance(300)
  assert.equal(f.shown, 1, 'a subsequent independent app reopen is not lost')
}

{
  const f = fixture()
  f.activation.onConversationSelected()
  f.advance(300)
  f.activation.onReopen()
  f.quit()
  f.advance(300)
  f.activation.onReopen()
  f.advance(300)
  assert.equal(f.shown, 0)
}

for (const reopenFirst of [true, false]) {
  const f = fixture()
  if (reopenFirst) f.activation.onReopen()
  f.activation.onConversationSelected()
  f.advance(35)
  f.activation.onConversationRestored()
  if (!reopenFirst) f.activation.onReopen()
  f.advance(25)
  assert.equal(f.shown, 0)
  f.activation.onReopen()
  f.advance(300)
  assert.equal(f.shown, 1, 'a menu restore must not suppress two reopen events')
}
{
  const f = fixture()
  f.activation.onConversationRestored()
  f.activation.onSettingsSelected()
  assert.equal(f.shown, 1, 'explicit settings is not subject to the suppression window')
}

const index = await readFile(new URL('../main/index.js', import.meta.url), 'utf8')
const manager = await readFile(new URL('../main/windowManager.js', import.meta.url), 'utf8')
const start = manager.indexOf('export function showConversationWindow(')
const end = manager.indexOf('export function minimizeWindow(', start)
assert.ok(start >= 0 && end > start)
const showCode = manager.slice(start, end).replace('export function', 'function')
const windows = [
  { id: 'one', visible: true, conversationTitle: 'One' },
  { id: 'two', visible: false, minimized: true, conversationTitle: 'Two' },
  { id: 'three', visible: false, remoteHidden: true, conversationTitle: 'Three' }
]
assert.deepEqual(
  trayConversationEntries(windows, new Set(['three']), { includeOpen: true }).map(
    ({ windowRef }) => windowRef
  ),
  ['one', 'two', 'three']
)
assert.deepEqual(
  trayConversationEntries(windows, new Set()).map(({ windowRef }) => windowRef),
  ['three']
)
const calls = []
const show = vm.runInNewContext(`${showCode}\nshowConversationWindow`, {
  appQuitting: false,
  resolveActionWindow: (id) => {
    const item = windows.find((value) => value.id === id)
    return item
      ? {
          ok: true,
          windowRef: id,
          win: { id, isVisible: () => item.visible, isMinimized: () => item.minimized }
        }
      : { ok: false }
  },
  isConversationHidden: (item) => item?.remoteHidden === true,
  multiTypeIndex: new Map([['window', new Set(windows.map((item) => item.id))]]),
  windowMetadataStore: new Map(windows.map((item) => [item.id, item])),
  activateWindow: (win) => (calls.push(['activate', win.id]), true),
  revealRemoteConversationWindow: (id) => (calls.push(['reveal', id]), { ok: true })
})
for (const item of windows) assert.equal(show(item.id), true)
assert.equal(show('missing'), false)
assert.deepEqual(calls, [
  ['activate', 'one'],
  ['activate', 'two'],
  ['reveal', 'three']
])
assert.match(index, /app\.on\('activate', macWindowActivation\.onReopen\)/)
assert.match(
  index,
  /window\.on\('restore', \(\) => \{[\s\S]{0,240}macWindowActivation\.onConversationRestored\(\)/
)
assert.match(index, /click: \(\) => showTrayConversation\(windowRef\)/)
assert.match(
  index,
  /macWindowActivation\.onConversationSelected\(\)\s+showConversationWindow\(windowRef\)/
)
assert.match(index, /label: '显示主界面',[\s\S]{0,155}macWindowActivation\.onSettingsSelected\(\)/)
console.log('macOS reopen, native restore precedence, and target-only tray activation passed')
