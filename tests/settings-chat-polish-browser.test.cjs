// Synthetic setting labels, message scroll area and Element Plus controls only.
// pnpm exec electron tests/settings-chat-polish-browser.test.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const { mkdtempSync } = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { app, BrowserWindow } = require('electron')
const { parse, compileStyleAsync, compileTemplate } = require('@vue/compiler-sfc')
const root = path.resolve(__dirname, '..')
const tmp = mkdtempSync(path.join(os.tmpdir(), 'anywhere-settings-chat-polish-'))
app.setPath('userData', path.join(tmp, 'profile'))
app.disableHardwareAcceleration()
let server, win

async function run() {
  const settingsFile = path.join(root, 'render/main/components/Setting.vue')
  const settings = parse(await fs.readFile(settingsFile, 'utf8'), { filename: settingsFile })
  assert.deepEqual(settings.errors, [])
  const source = settings.descriptor.template.content
  assert.doesNotMatch(source, /setting-option-description/)
  assert.match(source, /localSkillPathPlaceholder|localChatPathPlaceholder/)
  assert.match(source, /promptShortcuts\.empty/)
  const template = compileTemplate({ source, filename: settingsFile, id: 'main-settings-test' })
  assert.deepEqual(template.errors, [])
  for (const lang of ['zh', 'en']) {
    const locale = JSON.parse(
      await fs.readFile(path.join(root, `render/main/locales/${lang}.json`), 'utf8')
    )
    assert.ok(locale.setting.networkProxy.enabled.label)
    assert.ok(locale.setting.networkProxy.server.placeholder)
    assert.ok(locale.setting.dataManagement.importDialogTitle)
    assert.ok(locale.setting.dataManagement.exportDialogTitle)
    assert.ok(locale.setting.alerts.exportFailed)
    assert.equal(Object.hasOwn(locale.setting.darkMode, 'description'), false)
    assert.equal(Object.hasOwn(locale.setting.networkProxy.server, 'description'), false)
  }

  const filename = path.join(root, 'render/window/App.vue')
  const { descriptor, errors } = parse(await fs.readFile(filename, 'utf8'), { filename })
  assert.deepEqual(errors, [])
  const block = descriptor.styles.find(
    (item) => item.scoped && item.content.includes('--chat-edge-fade')
  )
  assert.ok(block)
  const { code: css, errors: styleErrors } = await compileStyleAsync({
    source: block.content,
    filename,
    id: 'data-v-polish',
    scoped: true,
    preprocessLang: block.lang
  })
  assert.deepEqual(styleErrors, [])
  const { createServer } = await import('vite')
  const entry = '/__settings_chat_polish__'
  const html = `<!doctype html><meta charset="utf-8"><style>${css}</style><style>html,body{margin:0}</style><div id="fixture"></div><script type="module">
    import { createApp, h } from 'vue';
    import { ElButton } from 'element-plus';
    import 'element-plus/dist/index.css';
    import 'element-plus/theme-chalk/dark/css-vars.css';
    window.clicks=0;
    createApp({render(){return h('div',{class:'app-container','data-v-polish':''},[
      h('div',{class:'main-area-wrapper','data-v-polish':''},[
        h('main',{class:'chat-main','data-v-polish':'',style:{height:'160px',flex:'none'}},[
          h('div',{style:{height:'220px'}},'Synthetic message'),
          h('div',{class:'footer-actions'},[h(ElButton,{circle:true,onClick:()=>window.clicks++},()=> 'Copy')])
        ]),
        h('footer',{class:'input-footer'},[h('input',{id:'composer',placeholder:'Synthetic composer'})])
      ])
    ])}}).mount('#fixture');
  </script>`
  server = await createServer({
    root,
    cacheDir: path.join(tmp, 'vite'),
    configFile: false,
    logLevel: 'error',
    server: { host: '127.0.0.1', hmr: false, port: 0 },
    plugins: [
      {
        name: 'synthetic-style-fixture',
        configureServer(dev) {
          dev.middlewares.use(async (req, res, next) => {
            if (req.url !== entry) return next()
            res.setHeader('Content-Type', 'text/html; charset=utf-8')
            res.end(await dev.transformIndexHtml(entry, html))
          })
        }
      }
    ]
  })
  await server.listen()
  win = new BrowserWindow({ show: false, width: 720, height: 500 })
  await win.loadURL(`http://127.0.0.1:${server.httpServer.address().port}${entry}`)
  const runJs = (source) => win.webContents.executeJavaScript(source)
  for (
    let i = 0;
    i < 120 && !(await runJs('!!document.querySelector(".footer-actions button")'));
    i++
  )
    await new Promise((resolve) => setTimeout(resolve, 100))
  for (const dark of [false, true]) {
    const styles = await runJs(`(() => { document.documentElement.classList.toggle('dark',${dark});
      const area=document.querySelector('.chat-main'), btn=document.querySelector('.footer-actions button');
      area.scrollTop=area.scrollHeight;
      const s=getComputedStyle(btn), a=getComputedStyle(area);
      const br=btn.getBoundingClientRect();
      return {shadow:s.boxShadow,backdrop:s.backdropFilter,bg:s.backgroundColor,mask:a.maskImage,padding:parseFloat(a.paddingBottom),distance:area.getBoundingClientRect().bottom-br.bottom,hit:document.elementFromPoint(br.x+br.width/2,br.y+br.height/2).closest('button')===btn};
    })()`)
    assert.equal(styles.shadow, 'none')
    assert.equal(styles.backdrop, 'none')
    assert.equal(styles.bg, 'rgba(0, 0, 0, 0)')
    assert.match(styles.mask, /linear-gradient/)
    assert.equal(styles.padding, 16)
    assert.ok(styles.distance >= 15)
    assert.equal(styles.hit, true)
  }
  await runJs(
    `document.querySelector('.footer-actions button').click();document.getElementById('composer').focus()`
  )
  assert.ok(await runJs(`window.clicks===1 && document.activeElement.id==='composer'`))
  console.log(
    'PASS settings template/locales and real Electron styles: flat actions, feather edge, readable last row and input focus'
  )
}
app
  .whenReady()
  .then(run)
  .then(
    () => finish(0),
    (error) => {
      console.error(error)
      return finish(1)
    }
  )
async function finish(code) {
  if (win && !win.isDestroyed()) win.destroy()
  await server?.close()
  app.exit(code)
}
