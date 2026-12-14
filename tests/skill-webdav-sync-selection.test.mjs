import assert from 'node:assert/strict'
import fs from 'node:fs/promises'

for (const component of ['Skills.vue', 'Setting.vue']) {
  const source = await fs.readFile(new URL(`../render/main/components/${component}`, import.meta.url), 'utf8')
  const open = component === 'Skills.vue' ? 'openWebdavSyncDialog' : 'openSkillWebdavSyncDialog'
  const start = source.indexOf(`async function ${open}()`)
  const end = source.indexOf('\n}', start) + 2
  assert.ok(start >= 0 && end > start, `${component} sync dialog entry must exist`)
  const block = source.slice(start, end)
  assert.match(block, /(?:skillsToSync|skillWebdavSyncSelection)\.value\s*=\s*\[\]/,
    `${component} must open upload selection empty`)
  assert.doesNotMatch(block, /(?:skillsToSync|skillWebdavSyncSelection)\.value\s*=\s*.*\.map\(/,
    `${component} must not silently select every Skill`)
  for (const action of [
    'selectAllSelectable',
    'clearSelectableSelection',
    'invertSelectableSelection'
  ]) {
    assert.ok(
      source.includes(`@click="${action}('sync')"`),
      `${component} must retain ${action}`
    )
  }
}

console.log('PASS both Skill WebDAV upload entries start with no selected Skills and retain selection controls')
