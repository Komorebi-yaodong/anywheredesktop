// Synthetic settings and an isolated renderer with real message bubbles and a striped wallpaper.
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
  const inputFile = path.join(root, 'render/window/components/ChatInput.vue')
  const input = parse(await fs.readFile(inputFile, 'utf8'), { filename: inputFile })
  assert.deepEqual(input.errors, [])
  const inputStyle = input.descriptor.styles.find((style) =>
    style.content.includes('.input-footer {')
  )
  assert.ok(inputStyle)
  const { code: inputCss, errors: inputStyleErrors } = await compileStyleAsync({
    source: inputStyle.content,
    filename: inputFile,
    id: 'data-v-test-input',
    scoped: inputStyle.scoped,
    preprocessLang: inputStyle.lang
  })
  assert.deepEqual(inputStyleErrors, [])
  const { createServer } = await import('vite')
  const { default: vue } = await import('@vitejs/plugin-vue')
  const windowTemplate = compileTemplate({
    source: descriptor.template.content,
    filename,
    id: 'data-v-polish'
  })
  assert.deepEqual(windowTemplate.errors, [])
  assert.match(
    descriptor.template.content,
    /<\/el-main>\s*<div class="chat-edge-feather" aria-hidden="true">/
  )
  const entry = '/__settings_chat_polish__'
  const html = `<!doctype html><meta charset="utf-8"><style>${inputCss}
${css}</style><style>html,body{margin:0}</style><div id="fixture"></div><script type="module">
    import { createApp, h, ref } from 'vue';
    import { ElMain } from 'element-plus';
    import ChatMessage from '/render/window/components/ChatMessage.vue';
    import 'element-plus/dist/index.css';
    import 'element-plus/theme-chalk/dark/css-vars.css';
    window.clicks=0;
    window.dark=ref(false);
    window.fixtureMarkdown=ref('');
    const item=(role)=>({role,status:'end',content: (role==='assistant' && window.fixtureMarkdown.value) || 'Synthetic bubble with enough width for sampling. '.repeat(3)});
    const scope={'data-v-polish':''};
    createApp({render(){return [
      h('div',{...scope,class:'window-bg-layer',style:{opacity:1,backgroundImage:'repeating-linear-gradient(90deg, #007ae5 0 7px, #ff542d 7px 14px)'}}),
      h('div',{...scope,class:'app-container has-bg'},[
        h('div',{...scope,class:'main-area-wrapper'},[
          h('div',{...scope,class:'chat-scroll-stage'},[
            h(ElMain,{...scope,class:'chat-main'},()=>[
              h('div',{style:{height:'520px'}}),
              h(ChatMessage,{message:item('user'),index:0,isDarkMode:window.dark.value}),
              h(ChatMessage,{message:item('assistant'),index:1,isDarkMode:window.dark.value,onCopyText:()=>window.clicks++})
            ]),
            h('div',{...scope,class:'chat-edge-feather','aria-hidden':'true'})
          ]),
          h('footer',{class:'input-footer','data-v-test-input':''},[h('div',{class:'chat-input-area-vertical','data-v-test-input':''},[h('input',{id:'composer',placeholder:'Synthetic composer'})])])
        ])
      ])
    ]}}).mount('#fixture');
  </script>`
  server = await createServer({
    root,
    cacheDir: path.join(tmp, 'vite'),
    configFile: false,
    logLevel: 'error',
    server: { host: '127.0.0.1', hmr: false, port: 0 },
    plugins: [
      vue(),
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
  const frame = () =>
    runJs('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
  for (const dark of [false, true]) {
    const styles =
      await runJs(`(() => { document.documentElement.classList.toggle('dark',${dark});window.dark.value=${dark};
      const area=document.querySelector('.chat-main'), btn=document.querySelector('.ai-bubble .footer-actions button');
      area.scrollTop=area.scrollHeight;
      const s=getComputedStyle(btn), a=getComputedStyle(area), stage=getComputedStyle(area.parentElement), f=getComputedStyle(document.querySelector('.chat-edge-feather'));
      const footer=document.querySelector('.input-footer'), composer=footer.querySelector('.chat-input-area-vertical');
      const br=btn.getBoundingClientRect();
      const bubbles=[...document.querySelectorAll('.chat-message .el-bubble-content')];
      return {shadow:s.boxShadow,backdrop:s.backdropFilter,bg:s.backgroundColor,mask:a.maskImage,stageMask:stage.maskImage,feather:[f.maskImage,f.backdropFilter,f.pointerEvents],padding:parseFloat(a.paddingBottom),distance:area.getBoundingClientRect().bottom-br.bottom,hit:document.elementFromPoint(br.x+br.width/2,br.y+br.height/2)?.closest('button')===btn,bubbles:bubbles.map(el=>[getComputedStyle(el).backdropFilter,getComputedStyle(el).boxShadow]),composer:getComputedStyle(composer).boxShadow,footerPaddingTop:getComputedStyle(footer).paddingTop,composerGap:composer.getBoundingClientRect().top-area.getBoundingClientRect().bottom};
    })()`)
    assert.equal(styles.shadow, 'none')
    assert.equal(styles.backdrop, 'none')
    assert.equal(styles.bg, 'rgba(0, 0, 0, 0)')
    assert.equal(styles.mask, 'none')
    assert.equal(styles.stageMask, 'none')
    assert.match(styles.feather[0], /linear-gradient/)
    assert.match(styles.feather[1], /blur/)
    assert.equal(styles.feather[2], 'none')
    assert.equal(styles.padding, 16)
    assert.equal(styles.footerPaddingTop, '0px')
    assert.ok(
      Math.abs(styles.composerGap) < 1,
      'the composer must sit against the feathered scroll edge'
    )
    assert.ok(styles.distance >= 15)
    assert.equal(styles.hit, true)
    assert.equal(styles.bubbles.length, 2)
    for (const [blur, shadow] of styles.bubbles) {
      assert.match(blur, /blur/)
      assert.match(shadow, /inset/)
      assert.equal((shadow.match(/rgba?\(/g) || []).length, 1)
    }
    assert.match(styles.composer, /inset/)
    assert.equal((styles.composer.match(/rgba?\(/g) || []).length, 1)

    // A computed backdrop-filter alone can still sample nothing. Compare actual
    // pixels in a text-free strip of the bubble with filtering on and off.
    await frame()
    const region = await runJs(
      `(() => { const b=document.querySelector('.ai-bubble .el-bubble-content').getBoundingClientRect(); return {x:Math.ceil(b.left)+32,y:Math.ceil(b.bottom)-8,width:100,height:3}; })()`
    )
    const blurred = (await win.webContents.capturePage(region)).toBitmap()
    const unblurCss = await win.webContents.insertCSS(
      '.ai-bubble .el-bubble-content { backdrop-filter:none !important; -webkit-backdrop-filter:none !important; }'
    )
    await frame()
    const plain = (await win.webContents.capturePage(region)).toBitmap()
    await win.webContents.removeInsertedCSS(unblurCss)
    assert.ok(blurred.length > 0 && blurred.length === plain.length)
    let delta = 0
    for (let i = 0; i < plain.length; i += 4)
      for (let c = 0; c < 3; c++) delta += Math.abs(blurred[i + c] - plain[i + c])
    assert.ok(delta / (plain.length * 0.75) > 5, 'bubble must actually blur wallpaper pixels')
  }
  await runJs(
    `document.querySelector('.ai-bubble .footer-actions button').click();document.getElementById('composer').focus()`
  )
  assert.ok(await runJs(`window.clicks===1 && document.activeElement.id==='composer'`))
  const sampleCode = '```html\n<!doctype html>\n<p class="fixture">Sample</p>\n```'
  await runJs(`window.fixtureMarkdown.value=${JSON.stringify(sampleCode)}`)
  const findCodeStyles = () =>
    runJs(`(() => {
    const wrapper=document.querySelector('.ai-bubble .markdown-wrapper');
    const body=wrapper?.querySelector('.pre-md.shiki');
    const header=wrapper?.querySelector('.markdown-elxLanguage-header-div');
    if(!body || !header) return null;
    return {body:getComputedStyle(body).backgroundColor,header:getComputedStyle(header).backgroundColor,
      tokens: [...new Set([...body.querySelectorAll('span[style]')].map(el=>getComputedStyle(el).color))].length,
      controlCount:header.querySelectorAll('button').length,source:body.textContent};
  })()`)
  let code
  for (let i = 0; i < 100 && !(code = await findCodeStyles()); i++)
    await new Promise((resolve) => setTimeout(resolve, 75))
  assert.ok(code, 'the actual XMarkdown toolbar and highlighted code must render')
  assert.equal(code.body, 'rgba(0, 0, 0, 0)')
  assert.equal(code.header, 'rgba(0, 0, 0, 0)')
  assert.ok(code.tokens > 1, 'syntax color tokens must remain distinct')
  assert.ok(code.controlCount > 0, 'toolbar controls must remain available')
  assert.match(code.source, /<!doctype html>/i)
  await runJs(`window.dark.value=false; document.documentElement.classList.remove('dark')`)
  await frame()
  const light = await findCodeStyles()
  assert.notEqual(light.body, 'rgba(0, 0, 0, 0)', 'light mode is unchanged')
  console.log(
    'PASS settings template/locales and real Electron styles: real frosted bubbles, shadow-free controls, feather edge, input focus and transparent dark code'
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
