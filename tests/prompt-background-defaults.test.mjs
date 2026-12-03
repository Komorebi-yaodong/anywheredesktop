import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolvePromptBackground } from '../shared/promptBackground.js'

const defaults = { backgroundOpacity: 1, backgroundBlur: 0 }
assert.deepEqual(resolvePromptBackground(), defaults)
assert.deepEqual(resolvePromptBackground({ backgroundImage: 'synthetic-image' }), defaults)
assert.deepEqual(
  resolvePromptBackground({ backgroundOpacity: null, backgroundBlur: null }),
  defaults
)
const existing = { backgroundOpacity: 0.6, backgroundBlur: 8 }
assert.deepEqual(resolvePromptBackground(existing), existing)
assert.deepEqual(resolvePromptBackground({ backgroundOpacity: 0, backgroundBlur: 0 }), {
  backgroundOpacity: 0,
  backgroundBlur: 0
})
assert.deepEqual(resolvePromptBackground({ backgroundOpacity: 0.7 }), {
  backgroundOpacity: 0.7,
  backgroundBlur: 0
})
assert.deepEqual(resolvePromptBackground(), defaults, 'prior edits cannot change the defaults')

const editor = await readFile(
  new URL('../render/main/components/Prompts.vue', import.meta.url),
  'utf8'
)
const chat = await readFile(new URL('../render/window/App.vue', import.meta.url), 'utf8')
assert.equal([...editor.matchAll(/\.\.\.resolvePromptBackground\(\)/g)].length, 2)
assert.match(editor, /\.\.\.resolvePromptBackground\(p\.backgroundImage \? p : undefined\)/)
assert.match(
  editor,
  /backgroundOpacity: editingPrompt\.backgroundOpacity,\s*backgroundBlur: editingPrompt\.backgroundBlur/
)
assert.match(chat, /resolvePromptBackground\(currentConfig\.value\?\.prompts\?\.\[CODE\.value\]\)/)
assert.match(chat, /\? windowBackgroundStyle\.backgroundOpacity : 0/)
assert.match(chat, /blur\(\$\{windowBackgroundStyle\.backgroundBlur\}px\)/)
console.log('PASS agent background defaults and editor/chat wiring; existing values are retained')
