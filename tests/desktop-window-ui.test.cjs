// pnpm exec electron tests/desktop-window-ui.test.cjs
// Uses isolated windows, a temporary Electron profile, and local synthetic content.
const assert = require('node:assert/strict')
const { mkdtempSync, readFileSync } = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { app, BrowserWindow } = require('electron')
const { parse, compileStyle } = require('vue/compiler-sfc')

const root = path.resolve(__dirname, '..')
const temp = mkdtempSync(path.join(os.tmpdir(), 'anywhere-window-ui-'))
app.setPath('userData', path.join(temp, 'profile'))
app.disableHardwareAcceleration()
const read = (file) => readFileSync(path.join(root, file), 'utf8')
let vite

async function verifySwitches() {
  const mainPageCss = read('render/main/index.html').match(/<style>([\s\S]*?)<\/style>/)[1]
  const style = parse(read('render/main/components/Setting.vue')).descriptor.styles[0]
  const settingsCss = compileStyle({
    source: style.content,
    filename: 'Setting.vue',
    id: 'data-v-switch-probe',
    scoped: style.scoped
  })
  assert.deepEqual(settingsCss.errors, [])
  const taskStyle = parse(read('render/main/components/Tasks.vue')).descriptor.styles[0]
  const tasksCss = compileStyle({
    source: taskStyle.content,
    filename: 'Tasks.vue',
    id: 'data-v-task-probe',
    scoped: true
  })
  assert.deepEqual(tasksCss.errors, [])
  const chatCss = read('render/window/assets/dark.css')
  const entry = '/__switch_fixture__'
  const html = `<!doctype html><html class="dark"><head><style>${mainPageCss}</style></head>
    <body><div id="app"></div><div id="portal"></div><script type="module">
    import { createApp, h, Teleport } from 'vue';
    import ElementPlus, { ElSwitch, ElButton } from 'element-plus';
    import { View, Hide } from '@element-plus/icons-vue';
    import 'element-plus/dist/index.css';
    import '/render/shared/dark-switch.css';
    const css = document.createElement('style');
    css.textContent = ${JSON.stringify(`${settingsCss.code}\n${tasksCss.code}\n${chatCss}`)};
    document.head.append(css);
    const stable = document.createElement('style');
    stable.textContent = '.el-switch__core, .el-switch__action { transition: none !important; }';
    document.head.append(stable);
    const toggle = (id, props = {}) => h(ElSwitch, { id, modelValue: true, ...props });
    createApp({render: () => h('div', [
      h('div', { class: 'settings-page-container', 'data-v-switch-probe': '' }, [
        toggle('settings', { 'data-v-switch-probe': '' }),
        toggle('settings-off', { modelValue: false, 'data-v-switch-probe': '' })
      ]),
      toggle('normal', { size: 'small' }),
      h(ElButton, { id: 'eye-on', class: 'task-window-toggle', 'data-v-task-probe': '', text: true, circle: true, type: 'primary', icon: View, 'aria-pressed': true }),
      h(ElButton, { id: 'eye-off', class: 'task-window-toggle', 'data-v-task-probe': '', text: true, circle: true, icon: Hide, 'aria-pressed': false }),
      h(Teleport, { to: '#portal' }, [
        toggle('dialog', {activeText: '回合结束后检测', inactiveText: '关闭', inlinePrompt: true}),
        toggle('dialog-disabled', { disabled: true }),
        toggle('dialog-off', { modelValue: false })
      ])
    ])}).use(ElementPlus).mount('#app');
    </script></body></html>`
  const { createServer } = await import('vite')
  vite = await createServer({
    root,
    configFile: false,
    cacheDir: path.join(temp, 'vite'),
    server: { host: '127.0.0.1', port: 0, hmr: false },
    logLevel: 'error',
    plugins: [
      {
        name: 'synthetic-switch-fixture',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url !== entry) return next()
            res.setHeader('Content-Type', 'text/html; charset=utf-8')
            res.end(await server.transformIndexHtml(entry, html))
          })
        }
      }
    ]
  })
  await vite.listen()
  const win = new BrowserWindow({ show: false })
  win.webContents.on('console-message', ({ level, message }) => {
    if (level === 'error') console.error(message)
  })
  try {
    await win.loadURL(`http://127.0.0.1:${vite.httpServer.address().port}${entry}`)
    let ready = false
    for (let i = 0; i < 100 && !ready; i++) {
      ready = await win.webContents.executeJavaScript(
        `Boolean(document.querySelector('#dialog-off'))`
      )
      if (!ready) await new Promise((resolve) => setTimeout(resolve, 100))
    }
    if (!ready)
      console.error(
        await win.webContents.executeJavaScript('document.body.innerHTML.slice(0, 500)')
      )
    assert.ok(ready, 'synthetic Element Plus switches did not mount')
    const styleFor = async (id) =>
      win.webContents.executeJavaScript(`(() => {
      const sw=document.getElementById(${JSON.stringify(id)}).closest('.el-switch');
      const core=getComputedStyle(sw.querySelector('.el-switch__core'));
      const thumb=getComputedStyle(sw.querySelector('.el-switch__action'));
      const text=sw.querySelector('.el-switch__inner .is-text');
      return { fill:core.backgroundColor, gradient:core.backgroundImage, border:core.borderTopColor,
        thumb:thumb.backgroundColor, thumbLeft:sw.querySelector('.el-switch__action').offsetLeft, opacity:getComputedStyle(sw).opacity,
        text:text ? getComputedStyle(text).color : null };
    })()`)
    for (const id of ['settings', 'normal', 'dialog', 'dialog-disabled']) {
      const sw = await styleFor(id)
      assert.equal(sw.fill, 'rgb(250, 250, 250)', id)
      assert.equal(sw.border, sw.fill, id)
      assert.equal(sw.gradient, 'none', id)
      assert.equal(sw.thumb, 'rgb(9, 9, 11)', id)
    }
    for (const id of ['settings-off', 'dialog-off']) {
      const sw = await styleFor(id)
      assert.equal(sw.fill, 'rgb(9, 9, 11)', id)
      assert.equal(sw.thumb, 'rgb(161, 161, 170)', id)
    }
    assert.ok(
      await win.webContents.executeJavaScript(
        `document.querySelector('#dialog').closest('.el-switch').textContent.includes('回合结束后检测')`
      )
    )
    assert.equal((await styleFor('dialog-disabled')).opacity, '0.6')
    assert.notEqual(
      (await styleFor('settings')).thumbLeft,
      (await styleFor('settings-off')).thumbLeft
    )
    assert.deepEqual(
      await win.webContents.executeJavaScript(
        `['eye-on','eye-off'].map(id=>getComputedStyle(document.querySelector('#'+id+' svg')).color)`
      ),
      ['rgb(250, 250, 250)', 'rgb(212, 212, 216)']
    )
    await win.webContents.executeJavaScript(
      `void document.documentElement.classList.remove('dark')`
    )
    assert.equal(
      await win.webContents.executeJavaScript(
        `document.documentElement.classList.contains('dark')`
      ),
      false
    )
    assert.equal((await styleFor('settings')).fill, 'rgb(24, 24, 27)')
    assert.equal((await styleFor('settings')).thumb, 'rgb(255, 255, 255)')
  } finally {
    win.destroy()
  }
}

async function verifyDevTools() {
  const { EventEmitter } = require('node:events')
  const { installDevToolsShortcut } = await import('../main/core/devToolsShortcut.js')
  const makeContents = (platform) => {
    const contents = new EventEmitter()
    let opened = false
    contents.isDevToolsOpened = () => opened
    contents.isDestroyed = () => false
    contents.openDevTools = (options) => {
      assert.deepEqual(options, { mode: 'undocked' })
      opened = true
    }
    contents.closeDevTools = () => {
      opened = false
    }
    installDevToolsShortcut(contents, platform)
    return contents
  }
  const main = makeContents('win32')
  const chat = makeContents('win32')
  const mac = makeContents('darwin')
  const input = { type: 'keyDown', code: 'KeyI', control: true, shift: true }
  const send = (contents, overrides = {}) => {
    let consumed = false
    contents.emit(
      'before-input-event',
      {
        preventDefault: () => {
          consumed = true
        }
      },
      { ...input, ...overrides }
    )
    return consumed
  }
  assert.equal(send(chat, { isAutoRepeat: true }), true)
  assert.equal(send(chat, { alt: true }), false)
  assert.equal(send(chat, { type: 'keyUp' }), false)
  assert.equal(send(chat, { isComposing: true }), false)
  assert.equal(chat.isDevToolsOpened(), false)
  assert.equal(send(chat), true)
  assert.equal(chat.isDevToolsOpened(), true)
  assert.equal(main.isDevToolsOpened(), false)
  assert.equal(send(chat), true)
  assert.equal(chat.isDevToolsOpened(), false)
  const macChord = { control: false, shift: false, alt: true, meta: true }
  assert.equal(send(chat, macChord), false)
  assert.equal(send(mac, macChord), true)
  assert.equal(mac.isDevToolsOpened(), true)
  assert.match(read('main/windowManager.js'), /installDevToolsShortcut\(win\.webContents\)/)
}

app
  .whenReady()
  .then(async () => {
    await verifySwitches()
    await verifyDevTools()
    console.log(
      'PASS Desktop dark switches, task visibility eyes, and per-window DevTools shortcut handler'
    )
  })
  .then(
    () => finish(0),
    (error) => {
      console.error(error)
      return finish(1)
    }
  )

async function finish(code) {
  await vite?.close()
  app.exit(code)
}
