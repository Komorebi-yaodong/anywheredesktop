import assert from 'node:assert/strict'
import test from 'node:test'
import { reconcileTaskDeviceStates, restoreTaskDeviceStates, serializeTasksForSharedStorage } from '../main/core/task_devices.js'

const local = { machineCode: 'abc', deviceName: 'Laptop' }
const other = { machineCode: 'xyz', deviceName: 'Office' }

for (const triggerType of ['daily', 'script']) {
  test(`${triggerType}: restoring a backup cannot reactivate tasks on this device`, () => {
    const current = {
      active: { enabled: true, name: 'Old title' },
      disabled: { enabled: false },
      sameName: { enabled: true, name: 'Archive' }
    }
    const tasks = {
      active: { triggerType, name: 'New title', enabled: false, appliedDevices: [other] },
      disabled: { triggerType, enabled: true, appliedDevices: [local, other] },
      removed: { triggerType, name: 'Archive', enabled: false, appliedDevices: [local] },
      stale: { triggerType, enabled: true, appliedDevices: [local, { machineCode: 'ABC' }, { deviceName: 'laptop' }] },
      fresh: { triggerType, enabled: true }
    }
    restoreTaskDeviceStates(tasks, current, local)
    const reloaded = serializeTasksForSharedStorage(tasks)
    reconcileTaskDeviceStates(reloaded, local)
    for (const result of [tasks, reloaded]) {
      assert.equal(result.active.enabled, true)
      assert.equal(result.active.name, 'New title')
      assert.deepEqual(result.disabled.appliedDevices, [other])
      for (const id of ['disabled', 'removed', 'stale', 'fresh']) assert.equal(result[id].enabled, false)
    }
  })
}
