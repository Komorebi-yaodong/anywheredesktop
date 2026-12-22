import assert from 'node:assert/strict'
import test from 'node:test'
import {readFile} from 'node:fs/promises'
import vm from 'node:vm'

const source = (await readFile(new URL('../main/core/mcp_builtin.js', import.meta.url), 'utf8')).replace(/\r\n/g, '\n')
const helperStart = source.indexOf('function notifyBackgroundShellWaiters')
const helperEnd = source.indexOf('function isChildWindow', helperStart)
const readStart = source.indexOf('    read_background_shell_output: async')
const readEnd = source.indexOf('    kill_background_shell: async', readStart)
assert.ok(helperStart > 0 && helperEnd > helperStart && readStart > 0 && readEnd > readStart)
const helpers = source.slice(helperStart, helperEnd)
const readBlock = source.slice(readStart, readEnd)
const schema = source.slice(source.indexOf('name: "read_background_shell_output"'), source.indexOf('name: "kill_background_shell"'))

function harness() {
  const shells = new Map()
  const context = vm.createContext({
    backgroundShells: shells,
    MAX_BG_LOG_SIZE: 1024 * 1024,
    MAX_BACKGROUND_WAIT_SECONDS: 600,
    MAX_READ: 32000,
    MAX_READ_HARD: 48000,
    setTimeout,
    clearTimeout,
    isChildWindow: () => false,
    callParentShell: async () => 'parent',
    stripTerminalControlSequences: value => value
  })
  const api = vm.runInContext(`${helpers}\n({${readBlock}}).read_background_shell_output`, context)
  const proc = {logs: '', active: true}
  shells.set('shell_test', proc)
  return {shells, proc, read: api}
}

test('background shell read exposes wait_seconds with a 10 second default', () => {
  assert.match(schema, /wait_seconds: \{ type: "integer"/)
  assert.match(schema, /default: 10/)
})

test('background shell read returns existing output immediately without waiting', async () => {
  const h = harness()
  h.proc.logs = 'ready output\n'
  const started = Date.now()
  const result = await h.read({shell_id: 'shell_test', wait_seconds: 30})
  assert.match(result, /ready output/)
  assert.ok(Date.now() - started < 500)
})

test('background shell read waits and returns early when output arrives', async () => {
  const h = harness()
  const pending = h.read({shell_id: 'shell_test', wait_seconds: 30})
  setTimeout(() => {
    h.proc.logs += 'arrived\n'
    for (const wake of [...(h.proc.waiters || [])]) wake()
  }, 25)
  const started = Date.now()
  const result = await pending
  assert.match(result, /arrived/)
  assert.ok(Date.now() - started < 1000)
})

test('background shell read returns empty after the wait timeout with no output', async () => {
  const h = harness()
  const started = Date.now()
  const result = await h.read({shell_id: 'shell_test', wait_seconds: 0.05})
  assert.equal(result, '')
  assert.ok(Date.now() - started >= 30)
})

test('background shell read wakes on process exit and returns empty when there is no output', async () => {
  const h = harness()
  const started = Date.now()
  const pending = h.read({shell_id: 'shell_test', wait_seconds: 30})
  setTimeout(() => {
    h.proc.active = false
    for (const wake of [...(h.proc.waiters || [])]) wake()
  }, 25)
  assert.equal(await pending, '')
  assert.ok(Date.now() - started < 1000)
})

test('background shell wait is interrupted by the active turn abort signal', async () => {
  const h = harness()
  const controller = new AbortController()
  const pending = h.read({shell_id: 'shell_test', wait_seconds: 30}, null, controller.signal)
  setTimeout(() => controller.abort(), 20)
  await assert.rejects(pending, error => error?.name === 'AbortError')
  assert.equal(h.proc.waiters.size, 0)
})
