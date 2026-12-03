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
  const globalWindowStyle = descriptor.styles.find((style) => !style.scoped)
  assert.ok(globalWindowStyle)
  const glassConflict = globalWindowStyle.content.slice(
    globalWindowStyle.content.indexOf('.el-dialog {'),
    globalWindowStyle.content.indexOf('.el-message-box {')
  )
  assert.match(glassConflict, /background-color: var\(--el-bg-color\) !important/)
  const glassCss = await fs.readFile(path.join(root, 'render/window/assets/chat-glass.css'), 'utf8')
  assert.match(
    input.descriptor.template.content,
    /class="compact-config-dialog chat-glass"[^>]*append-to-body/
  )
  const mcpSkillDialogs = [
    ...descriptor.template.content.matchAll(/class="mcp-dialog no-header-dialog chat-glass"/g)
  ]
  assert.equal(mcpSkillDialogs.length, 2)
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
    /<\/el-main>\s*<div class="chat-edge-feather chat-edge-feather--top" aria-hidden="true">/
  )
  const entry = '/__settings_chat_polish__'
  const html = `<!doctype html><meta charset="utf-8"><style>${glassCss}
${glassConflict}
${inputCss}
${css}</style><style>html,body{margin:0}.el-checkbox__inner,.el-button,.el-switch__core,.el-switch__action,.model-pill,.win-btn,.func-btn,.linux-btn,.el-collapse-item__header{transition:none !important}</style><div id="fixture"></div><script type="module">
    import { createApp, h, ref } from 'vue';
    import ElementPlus, { ElMain, ElDialog, ElCheckbox, ElSwitch, ElButton } from 'element-plus';
    import ChatMessage from '/render/window/components/ChatMessage.vue';
    import ChatHeader from '/render/window/components/ChatHeader.vue';
    import TitleBar from '/render/window/components/TitleBar.vue';
    import ChatInput from '/render/window/components/ChatInput.vue';
    import 'element-plus/dist/index.css';
    import 'element-plus/theme-chalk/dark/css-vars.css';
    import '/render/window/assets/dark.css';
    import '/render/shared/dark-switch.css';
    import '/render/window/assets/chat-theme.css';
    window.clicks=0;
    window.dark=ref(false);
    window.fixtureMarkdown=ref('');
    window.liveInput=ref(false);
    window.loadingFixture=ref(false);
    window.toolFixture=ref(false);
    window.wallpaper=ref('repeating-linear-gradient(90deg, #007ae5 0 7px, #ff542d 7px 14px)');
    window.modal=ref(false);
    window.api={getConfig:async()=>({config:{voiceList:['Fixture Voice']}})};
    const draft=ref('');
    window.draft=draft;
    const item=(role)=>({role,status:'end',aiName:'Synthetic model',timestamp:'2026-12-03T12:00:00',tokenUsage:{prompt_tokens:150,completion_tokens:40},content: (role==='assistant' && window.fixtureMarkdown.value) || 'Synthetic bubble with enough width for sampling. '.repeat(3)});
    const scope={'data-v-polish':''};
    createApp({render(){return [
      h('div',{...scope,class:'window-bg-layer',style:{opacity:window.wallpaper.value==='none'?0:1,backgroundImage:window.wallpaper.value}}),
      h('div',{...scope,class:['app-container', {'has-bg':window.wallpaper.value!=='none'}]},[
        h(TitleBar,{os:'win',promptName:'Synthetic Agent',conversationName:'Synthetic conversation',isDarkMode:window.dark.value}),
        h(ChatHeader,{model:'fixture',modelMap:{},systemPrompt:'Synthetic prompt',hasTaskTool:true}),
        h('div',{...scope,class:'main-area-wrapper'},[
          h('div',{...scope,class:'chat-scroll-stage'},[
            h(ElMain,{...scope,class:'chat-main custom-scrollbar'},()=>[
              h('div',{style:{height:'520px'}}),
              h(ChatMessage,{message:item('user'),index:0,isDarkMode:window.dark.value}),
              h(ChatMessage,{message:item('assistant'),index:1,isDarkMode:window.dark.value,onCopyText:()=>window.clicks++}),
              window.toolFixture.value ? h(ChatMessage,{message:{role:'assistant',status:'end',content:'Synthetic tool call',tool_calls:[{id:'fixture-tool',name:'synthetic tool',approvalStatus:'finished',args:JSON.stringify({rows:Array.from({length:32},(_,i)=>'Fixture row '+i)}),result:'Fixture result'}]},index:2,isDarkMode:window.dark.value}) : null,
              window.loadingFixture.value ? h(ChatMessage,{message:{role:'assistant',status:'thinking',content:''},index:2,isDarkMode:window.dark.value,isLastMessage:true,isLoading:true}) : null
            ]),
            h('div',{...scope,class:'chat-edge-feather chat-edge-feather--top','aria-hidden':'true'}),
            h('div',{...scope,class:'chat-edge-feather chat-edge-feather--bottom','aria-hidden':'true'})
          ]),
          window.liveInput.value ? h(ChatInput,{prompt:draft.value,'onUpdate:prompt':v=>draft.value=v,fileList:[{name:'fixture.txt',size:12}],voiceList:['Fixture Voice'],allMcpServers:[{id:'fixture',name:'Fixture MCP'}],allSkills:[{name:'fixture-skill',description:'Synthetic'}]}) : h('footer',{class:'input-footer','data-v-test-input':''},[h('div',{class:'chat-input-area-vertical','data-v-test-input':''},[h('input',{id:'composer',placeholder:'Synthetic composer'})])])
        ])
      ]),
      h(ElDialog,{class:'chat-glass mcp-dialog',modalClass:'chat-glass-overlay',modelValue:window.modal.value,appendToBody:true,'onUpdate:modelValue':v=>window.modal.value=v},()=>[h('div',{class:'mcp-server-list custom-scrollbar',style:{height:'40px',overflowY:'auto'}},[h('div',{class:'mcp-server-item-wrapper',style:{height:'90px'}},'Synthetic entry')]),h(ElCheckbox,{modelValue:true},()=> 'Synthetic checkbox'),h(ElSwitch,{modelValue:true}),h(ElSwitch,{modelValue:false}),h(ElButton,{type:'primary'},()=> 'Apply'),h(ElButton,{type:'danger'},()=> 'Cancel')])
    ]}}).use(ElementPlus).mount('#fixture');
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
  win = new BrowserWindow({
    show: false,
    width: 720,
    height: 500,
    webPreferences: { backgroundThrottling: false }
  })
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
  let verifiedBackdropPixels = false
  for (const dark of [false, true]) {
    await runJs(
      `document.documentElement.classList.toggle('dark',${dark});window.dark.value=${dark}`
    )
    await frame()
    const styles = await runJs(`(() => {
      const area=document.querySelector('.chat-main'), btn=document.querySelector('.ai-bubble .footer-actions button');
      area.scrollTop=area.scrollHeight;
      const s=getComputedStyle(btn), a=getComputedStyle(area), stage=getComputedStyle(area.parentElement), f=getComputedStyle(document.querySelector('.chat-edge-feather--bottom')),t=getComputedStyle(document.querySelector('.chat-edge-feather--top'));
      const footer=document.querySelector('.input-footer'), composer=footer.querySelector('.chat-input-area-vertical');
      const br=btn.getBoundingClientRect();
      const bubbles=[...document.querySelectorAll('.chat-message .el-bubble-content')];
      return {shadow:s.boxShadow,backdrop:s.backdropFilter,bg:s.backgroundColor,mask:a.maskImage,stageMask:stage.maskImage,feather:[f.maskImage,f.backdropFilter,f.pointerEvents],topFeather:[t.maskImage,t.backdropFilter,t.pointerEvents],headerGap:area.getBoundingClientRect().top-document.querySelector('.model-header .model-pill').getBoundingClientRect().bottom,padding:parseFloat(a.paddingBottom),distance:area.getBoundingClientRect().bottom-br.bottom,hit:document.elementFromPoint(br.x+br.width/2,br.y+br.height/2)?.closest('button')===btn,bubbles:bubbles.map(el=>[getComputedStyle(el).backdropFilter,getComputedStyle(el).boxShadow]),composer:getComputedStyle(composer).boxShadow,footerPaddingTop:getComputedStyle(footer).paddingTop,composerGap:composer.getBoundingClientRect().top-area.getBoundingClientRect().bottom};
    })()`)
    assert.equal(styles.shadow, 'none')
    assert.equal(styles.backdrop, 'none')
    assert.equal(styles.bg, 'rgba(0, 0, 0, 0)')
    assert.equal(styles.mask, 'none')
    assert.equal(styles.stageMask, 'none')
    assert.match(styles.feather[0], /linear-gradient/)
    assert.match(styles.feather[1], /blur/)
    assert.equal(styles.feather[2], 'none')
    assert.match(styles.topFeather[0], /linear-gradient/)
    assert.match(styles.topFeather[1], /blur/)
    assert.equal(styles.topFeather[2], 'none')
    assert.ok(Math.abs(styles.headerGap) < 1)
    assert.equal(styles.padding, 16)
    assert.equal(styles.footerPaddingTop, '0px')
    assert.ok(
      Math.abs(styles.composerGap) < 1,
      'the composer must sit against the feathered scroll edge'
    )
    assert.ok(styles.distance >= 15)
    assert.equal(styles.hit, true)
    assert.equal(styles.bubbles.length, 2)
    const footerGaps = await runJs(`['.user-bubble', '.ai-bubble'].map(selector => {
      const bubble = document.querySelector(selector)
      const content = bubble.querySelector('.el-bubble-content').getBoundingClientRect()
      const button = bubble.querySelector('.footer-actions button').getBoundingClientRect()
      return Math.round(button.top - content.bottom)
    })`)
    assert.deepEqual(
      footerGaps,
      [4, 4],
      'only the bubble footer should contribute vertical spacing'
    )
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
    await new Promise((resolve) => setTimeout(resolve, 300))
    const region = await runJs(
      `(() => { const b=document.querySelector('.ai-bubble .el-bubble-content').getBoundingClientRect(); return {x:Math.ceil(b.left)+32,y:Math.ceil(b.bottom)-6,width:100,height:3}; })()`
    )
    const blurred = (await win.webContents.capturePage(region)).toBitmap()
    const unblurCss = await win.webContents.insertCSS(
      '.ai-bubble .el-bubble-content { backdrop-filter:none !important; -webkit-backdrop-filter:none !important; }'
    )
    await frame()
    await new Promise((resolve) => setTimeout(resolve, 80))
    const plain = (await win.webContents.capturePage(region)).toBitmap()
    await win.webContents.removeInsertedCSS(unblurCss)
    assert.ok(blurred.length > 0 && blurred.length === plain.length)
    let delta = 0
    for (let i = 0; i < plain.length; i += 4)
      for (let c = 0; c < 3; c++) delta += Math.abs(blurred[i + c] - plain[i + c])
    verifiedBackdropPixels ||= delta / (plain.length * 0.75) > 5
  }
  assert.ok(verifiedBackdropPixels, 'bubble must sample and blur wallpaper pixels')
  await runJs(
    `document.querySelector('.ai-bubble .footer-actions button').click();document.getElementById('composer').focus()`
  )
  assert.ok(await runJs(`window.clicks===1 && document.activeElement.id==='composer'`))
  const sampleCode =
    '> A readable synthetic quote.\n\n```html\n<!doctype html>\n<p class="fixture">Sample</p>\n```'
  await runJs(`window.fixtureMarkdown.value=${JSON.stringify(sampleCode)}`)
  const findCodeStyles = () =>
    runJs(`(() => {
    const wrapper=document.querySelector('.ai-bubble .markdown-wrapper');
    const body=wrapper?.querySelector('.pre-md.shiki');
    const header=wrapper?.querySelector('.markdown-elxLanguage-header-div');
    if(!body || !header) return null;
    const codeNodes=[...body.querySelectorAll('code, code span, .line-numbers, .line-numbers span')];
    const outer=wrapper.querySelector('pre:has(.pre-md.shiki):not(pre pre)');
    const frame=getComputedStyle(outer), panel=getComputedStyle(body);
    return {outer:frame.backgroundColor, body:panel.backgroundColor, header:getComputedStyle(header).backgroundColor,
      border:[frame.borderTopStyle,frame.borderTopWidth,frame.borderTopColor],
      radii:['TopLeft','TopRight','BottomLeft','BottomRight'].map(p=>frame['border'+p+'Radius']),
      innerBorder:panel.borderTopWidth,
      codeNodes:codeNodes.length, paintedCode:codeNodes.map(el=>getComputedStyle(el).backgroundColor).filter(color=>color!=='rgba(0, 0, 0, 0)'),
      tokens: [...new Set([...body.querySelectorAll('span[style]')].map(el=>getComputedStyle(el).color))].length,
      controlCount:header.querySelectorAll('button').length,source:body.textContent};
  })()`)
  let code
  for (let i = 0; i < 100 && !(code = await findCodeStyles()); i++)
    await new Promise((resolve) => setTimeout(resolve, 75))
  assert.ok(code, 'the actual XMarkdown toolbar and highlighted code must render')
  const assertCodeFrame = (view, dark) => {
    assert.equal(view.outer, 'rgba(0, 0, 0, 0)')
    assert.equal(view.body, 'rgba(0, 0, 0, 0)')
    assert.equal(view.header, 'rgba(0, 0, 0, 0)')
    assert.deepEqual(view.border, [
      'solid',
      '1px',
      dark ? 'rgba(255, 255, 255, 0.22)' : 'rgba(0, 0, 0, 0.24)'
    ])
    assert.deepEqual(view.radii, ['12px', '12px', '12px', '12px'])
    assert.equal(view.innerBorder, '0px')
    assert.ok(view.codeNodes > 3, 'sample must contain actual highlighted code descendants')
    assert.deepEqual(
      [...new Set(view.paintedCode)],
      [],
      'highlighted lines must not paint opaque strips'
    )
    assert.ok(view.tokens > 1, 'syntax color tokens must remain distinct')
    assert.ok(view.controlCount > 0, 'toolbar controls must remain available')
    assert.match(view.source, /<!doctype html>/i)
  }
  const frameSelector = '.ai-bubble pre:has(.pre-md.shiki):not(pre pre)'
  const assertPaintedCorners = async (dark) => {
    const box = await runJs(`(() => {
      const outer=document.querySelector(${JSON.stringify(frameSelector)});
      outer.scrollIntoView({block:'center'});
      const {left,top,right,bottom}=outer.getBoundingClientRect();
      return {left,top,right,bottom};
    })()`)
    await frame()
    const inset = await win.webContents.capturePage()
    const hidden = await win.webContents.insertCSS(
      `${frameSelector} {border-color:transparent !important}`
    )
    await frame()
    const baseline = await win.webContents.capturePage()
    await win.webContents.removeInsertedCSS(hidden)
    const { width, height } = inset.getSize()
    const viewport = await runJs('({width:innerWidth,height:innerHeight})')
    const painted = inset.toBitmap(),
      unpainted = baseline.toBitmap()
    for (const [x, y, dx, dy] of [
      [box.left, box.top, 1, 1],
      [box.right, box.top, -1, 1],
      [box.left, box.bottom, 1, -1],
      [box.right, box.bottom, -1, -1]
    ]) {
      for (const angle of [25, 45, 65]) {
        const rad = (angle * Math.PI) / 180
        const px = Math.round(((x + dx * (12 - 11.5 * Math.cos(rad))) * width) / viewport.width)
        const py = Math.round(((y + dy * (12 - 11.5 * Math.sin(rad))) * height) / viewport.height)
        assert.ok(px > 1 && px < width - 2 && py > 1 && py < height - 2)
        let peak = 0
        for (let oy = -1; oy <= 1; oy++)
          for (let ox = -1; ox <= 1; ox++) {
            const i = ((py + oy) * width + px + ox) * 4
            const delta =
              painted[i] -
              unpainted[i] +
              (painted[i + 1] - unpainted[i + 1]) +
              (painted[i + 2] - unpainted[i + 2])
            peak = Math.max(peak, dark ? delta : -delta)
          }
        assert.ok(peak >= 18, `arc at ${x},${y} angle ${angle} was not painted (${peak})`)
      }
    }
  }
  for (const dark of [true, false]) {
    await runJs(
      `window.dark.value=${dark}; document.documentElement.classList.toggle('dark',${dark})`
    )
    await frame()
    assertCodeFrame(await findCodeStyles(), dark)
    const surfaces = await runJs(
      `['.user-bubble .el-bubble-content','.ai-bubble .el-bubble-content','.chat-input-area-vertical','.model-header .expandable-pill','.model-header .prompt-pill','.model-header .task-pill'].map(selector=>getComputedStyle(document.querySelector(selector)).borderTopColor)`
    )
    assert.deepEqual(
      surfaces,
      dark
        ? ['0.1', '0.08', '0.08', '0.12', '0.12', '0.12'].map(
            (alpha) => 'rgba(255, 255, 255, ' + alpha + ')'
          )
        : ['0.27', '0.2', '0.27', '0.2', '0.2', '0.2'].map(
            (alpha) => 'rgba(0, 0, 0, ' + alpha + ')'
          )
    )
    await assertPaintedCorners(dark)
  }
  const quote = await runJs(
    `(() => {const el=document.querySelector('.ai-bubble blockquote');const s=getComputedStyle(el);return [getComputedStyle(el.querySelector('p')).color,s.backgroundColor,s.borderLeftColor]})()`
  )
  assert.deepEqual(quote, ['rgb(48, 48, 48)', 'rgba(0, 0, 0, 0.035)', 'rgba(0, 0, 0, 0.34)'])
  await runJs('window.liveInput.value=true')
  const wait = async (selector) => {
    for (let i = 0; i < 80; i++) {
      if (await runJs(`!!document.querySelector(${JSON.stringify(selector)})`)) return
      await new Promise((resolve) => setTimeout(resolve, 75))
    }
    throw Error(`Missing ${selector}`)
  }
  const assertGlass = async (selector) => {
    await wait(selector)
    const actual = await runJs(
      `(() => {const el=document.querySelector(${JSON.stringify(selector)}),s=getComputedStyle(el);return [s.backgroundColor,s.backdropFilter,el.className,document.documentElement.className,s.getPropertyValue('--chat-glass-surface')]})()`
    )
    assert.match(actual[0], /rgba\(.*0\.(62|68)\)/, `${selector}: ${JSON.stringify(actual)}`)
    assert.match(actual[1], /blur\(16px\)/)
  }
  const styleOf = async (selector, property, pseudo = null) => {
    await wait(selector)
    return runJs(
      `getComputedStyle(document.querySelector(${JSON.stringify(selector)}), ${JSON.stringify(pseudo)}).getPropertyValue(${JSON.stringify(property)})`
    )
  }
  const channels = (color) => color.match(/\d+(?:\.\d+)?/g)?.map(Number) ?? []
  const assertMono = (color) => {
    const [r, g, b] = channels(color)
    assert.ok(r !== undefined && r === g && g === b, `expected grayscale, got ${color}`)
  }
  const luminance = (color) => {
    const [component] = channels(color)
    return component <= 10.31475 ? component / 3294.6 : ((component / 255 + 0.055) / 1.055) ** 2.4
  }
  const contrast = (a, b) => {
    const values = [luminance(a), luminance(b)].sort((x, y) => x - y)
    return (values[1] + 0.05) / (values[0] + 0.05)
  }
  const sampleTable = [
    '| Parameter | Meaning |',
    '|---|---|',
    '| `--ar 16:9` | Synthetic text |',
    '| `--v 6.1` | A second row |'
  ].join('\n')
  await runJs(
    `window.fixtureMarkdown.value=${JSON.stringify(sampleTable)};window.loadingFixture.value=true`
  )
  const trigger = async (label) =>
    runJs(
      `(() => {const btn=[...document.querySelectorAll('.input-actions-bar button')].find(b=>b.getAttribute('aria-label')?.includes(${JSON.stringify(label)}) || b.getAttribute('data-fixture-tool')===${JSON.stringify(label)});if(!btn)throw Error(${JSON.stringify('Missing ' + label)});btn.click()})()`
    )
  await runJs('window.toolFixture.value=true')
  await wait('.tool-collapse .el-collapse-item__header')
  const toolStyles = () =>
    runJs(`(() => {
    const header=document.querySelector('.tool-collapse .el-collapse-item__header');
    const wrap=document.querySelector('.tool-collapse .el-collapse-item__wrap');
    const head=getComputedStyle(header), panel=getComputedStyle(wrap);
    return {top:head.borderTopColor,bottom:head.borderBottomColor,side:head.borderLeftColor,wrap:panel.borderLeftColor,wrapBottom:panel.borderBottomColor,active:header.classList.contains('is-active'),blur:head.backdropFilter,headerFill:head.backgroundColor,panelFill:panel.backgroundColor};
  })()`)
  for (const dark of [false, true]) {
    await runJs(
      `window.dark.value=${dark};document.documentElement.classList.toggle('dark',${dark})`
    )
    await frame()
    const collapsed = await toolStyles()
    assert.deepEqual(
      await runJs(`(() => {
        const style=getComputedStyle(document.querySelector('.tool-calls-container'));
        return [style.marginTop,style.marginBottom,style.rowGap];
      })()`),
      ['4px', '4px', '12px']
    )
    assert.equal(collapsed.active, false)
    assert.equal(collapsed.top, dark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.27)')
    assert.equal(collapsed.side, collapsed.top)
    assert.equal(collapsed.bottom, collapsed.top)
    await runJs(`document.querySelector('.tool-collapse .el-collapse-item__header').click()`)
    await wait('.tool-collapse .el-collapse-item__header.is-active')
    const expanded = await toolStyles()
    assert.equal(expanded.top, collapsed.top)
    assert.match(expanded.blur, /blur\(16px\)/)
    assert.equal(expanded.headerFill, collapsed.headerFill, 'opening the card must not add a fill')
    assert.equal(expanded.panelFill, 'rgba(0, 0, 0, 0)')
    const thumb = await runJs(`(() => {
      const pre=document.querySelector('.tool-detail-section pre');
      const thumb=getComputedStyle(pre,'::-webkit-scrollbar-thumb');
      return [thumb.borderLeftColor,thumb.backgroundColor,getComputedStyle(pre,'::-webkit-scrollbar-track').backgroundColor,pre.scrollHeight>pre.clientHeight];
    })()`)
    assert.equal(thumb[0], 'rgba(0, 0, 0, 0)')
    assert.equal(thumb[1], dark ? 'rgba(235, 235, 235, 0.38)' : 'rgba(38, 38, 38, 0.35)')
    assert.equal(thumb[2], 'rgba(0, 0, 0, 0)')
    assert.equal(thumb[3], true)
    assert.equal(expanded.bottom, 'rgba(0, 0, 0, 0)')
    assert.equal(expanded.wrap, collapsed.top)
    assert.equal(expanded.wrapBottom, collapsed.top)
    await runJs(`document.querySelector('.tool-collapse .el-collapse-item__header').click()`)
    await wait('.tool-collapse .el-collapse-item__header:not(.is-active)')
    const closedAgain = await toolStyles()
    assert.equal(closedAgain.bottom, collapsed.top)
  }
  await runJs('window.toolFixture.value=false')
  await wait('.chat-textarea-vertical textarea')
  const wallpapers = [
    'none',
    'linear-gradient(#fff,#fff)',
    'linear-gradient(#000,#000)',
    'repeating-linear-gradient(90deg,#fff 0 8px,#000 8px 16px)'
  ]
  const bareChrome = [
    '.title-bar',
    '.title-bar .left-container',
    '.title-bar .right-container',
    '.model-header',
    '.model-header .expandable-pill',
    '.model-header .prompt-pill',
    '.model-header .task-pill',
    '.ai-meta-header .meta-info-column',
    '.user-meta-header .meta-info-column',
    '.ai-bubble .message-footer',
    '.user-bubble .message-footer'
  ]
  for (const dark of [false, true]) {
    await runJs(
      `window.dark.value=${dark};document.documentElement.classList.toggle('dark',${dark})`
    )
    for (const wallpaper of wallpapers) {
      await runJs(`window.wallpaper.value=${JSON.stringify(wallpaper)}`)
      await frame()
      const bareStyles = await runJs(
        `${JSON.stringify(bareChrome)}.map(selector=>{const style=getComputedStyle(document.querySelector(selector));return [style.backgroundColor,style.backgroundImage,style.backdropFilter]})`
      )
      assert.deepEqual(
        bareStyles,
        bareChrome.map(() => ['rgba(0, 0, 0, 0)', 'none', 'none'])
      )
      const surfaces =
        await runJs(`['.user-bubble .el-bubble-content', '.ai-bubble .el-bubble-content', '.chat-input-area-vertical'].map(selector => {
        const style = getComputedStyle(document.querySelector(selector));
        return [style.backgroundColor, style.backgroundImage, style.backdropFilter];
      })`)
      const gradient = (a, b) => `linear-gradient(rgba(${a}) 0%, rgba(${b}) 100%)`
      assert.deepEqual(
        surfaces,
        dark
          ? [
              [
                'rgba(0, 0, 0, 0)',
                gradient('52, 56, 64, 0.6', '31, 34, 40, 0.48'),
                'blur(8px) saturate(1.18)'
              ],
              [
                'rgba(0, 0, 0, 0)',
                gradient('29, 31, 36, 0.5', '17, 18, 22, 0.36'),
                'blur(8px) saturate(1.18)'
              ],
              ['rgba(19, 20, 24, 0.26)', 'none', 'blur(10px) saturate(1.2)']
            ]
          : [
              [
                'rgba(0, 0, 0, 0)',
                gradient('255, 255, 255, 0.58', '248, 246, 241, 0.42'),
                'blur(8px) saturate(1.18)'
              ],
              [
                'rgba(0, 0, 0, 0)',
                gradient('255, 255, 255, 0.34', '255, 255, 255, 0.18'),
                'blur(8px) saturate(1.18)'
              ],
              ['rgba(255, 255, 255, 0.12)', 'none', 'blur(10px) saturate(1.2)']
            ]
      )
    }
  }
  await runJs(`window.wallpaper.value=${JSON.stringify(wallpapers[3])}`)
  await wait('.custom-file-card')
  assert.deepEqual(
    await runJs(
      `['.file-card-container','.custom-file-card'].flatMap(sel=>{const s=getComputedStyle(document.querySelector(sel));return [s.paddingTop,s.paddingBottom]})`
    ),
    ['0px', '0px', '0px', '0px']
  )
  // The icon buttons use Element Plus tooltips; their order and labels are
  // exercised on the real composer rather than a separate mock component.
  await runJs(
    `{const buttons=document.querySelectorAll('.input-actions-bar .action-buttons-left button');[...buttons].forEach((b,i)=>b.dataset.fixtureTool=['清除','附件','思维','语音','MCP','SKILL','压缩'][i]);}`
  )
  for (const dark of [false, true]) {
    await runJs(
      `document.documentElement.classList.toggle('dark',${dark}); window.dark.value=${dark}`
    )
    await trigger('思维')
    await assertGlass('.reasoning-depth-selector')
    assertMono(await styleOf('.reasoning-depth-node.active', 'color'))
    assert.match(
      await styleOf('.reasoning-depth-node.active .reasoning-depth-dot', 'box-shadow'),
      dark ? /rgb\(245, 245, 245\)/ : /rgb\(38, 38, 38\)/
    )
    await runJs(`document.querySelector('.reasoning-depth-node').click()`)
    await trigger('语音')
    await assertGlass('.option-selector-wrapper')
    assertMono(await styleOf('.option-selector-wrapper .el-button--primary', 'background-color'))
    await runJs(`document.querySelector('.option-selector-content button').click()`)
    await runJs(`window.draft.value='@'`)
    await assertGlass('.mcp-quick-select')
    assert.ok(
      await runJs(
        `!!document.querySelector('.mcp-quick-item') && !document.querySelector('.mcp-quick-select').closest('.chat-input-area-vertical')`
      )
    )
    await runJs(`window.draft.value='/'`)
    await wait('.skill-quick-item')
    await assertGlass('.mcp-quick-select')
    await runJs(`window.draft.value=''`)
    await trigger('压缩')
    await assertGlass('.compact-config-dialog.el-dialog')
    const compactScroll = '.compact-config-dialog .compact-dialog-scroll'
    assert.equal(await styleOf(compactScroll, 'scrollbar-width'), 'auto')
    assert.equal(await styleOf(compactScroll, 'width', '::-webkit-scrollbar'), '8px')
    assert.equal(
      await styleOf(compactScroll, 'background-color', '::-webkit-scrollbar-track'),
      'rgba(0, 0, 0, 0)'
    )
    const thumb = await styleOf(compactScroll, 'background-color', '::-webkit-scrollbar-thumb')
    assertMono(thumb)
    assert.equal(
      await styleOf(compactScroll, 'border-radius', '::-webkit-scrollbar-thumb'),
      '999px'
    )
    assert.ok(
      await runJs(
        `(()=>{const el=document.querySelector('.compact-dialog-scroll'); el.scrollTop=80;return el.scrollTop>0})()`
      )
    )
    const track = await styleOf(
      '.compact-config-dialog .el-switch.is-checked .el-switch__core',
      'background-color'
    )
    const handle = await styleOf(
      '.compact-config-dialog .el-switch.is-checked .el-switch__action',
      'background-color'
    )
    assertMono(track)
    assertMono(handle)
    assert.ok(contrast(track, handle) >= 4.5)
    const series = []
    for (const kind of ['system', 'conversation', 'tool'])
      series.push(await styleOf('.compact-prompt-legend .is-' + kind, 'background-color'))
    series.forEach(assertMono)
    assert.equal(new Set(series).size, 3)
    const threshold = channels(await styleOf('.compact-prompt-threshold-dot', 'background-color'))
    assert.ok(threshold[0] > threshold[1] + 30, 'threshold retains its warning color')
    assert.equal(
      await runJs(
        `document.querySelector('.compact-config-dialog.el-dialog').closest('.app-container') === null`
      ),
      true
    )
    await runJs(
      `document.querySelector('.compact-config-dialog .el-dialog__headerbtn').click();window.modal.value=true;`
    )
    await assertGlass('.mcp-dialog.el-dialog')
    assert.equal(
      await styleOf(
        '.mcp-dialog .custom-scrollbar',
        'background-color',
        '::-webkit-scrollbar-thumb'
      ),
      thumb
    )
    assert.equal(
      await styleOf('.chat-main', 'background-color', '::-webkit-scrollbar-thumb'),
      thumb
    )
    const button = '.mcp-dialog .el-button--primary'
    const fill = await styleOf(button, 'background-color'),
      ink = await styleOf(button, 'color')
    assertMono(fill)
    assertMono(ink)
    assert.ok(contrast(fill, ink) >= 4.5)
    const check = '.mcp-dialog .el-checkbox.is-checked .el-checkbox__inner'
    const checkFill = await styleOf(check, 'background-color'),
      checkInk = await styleOf(check, 'border-top-color', '::after')
    assertMono(checkFill)
    assertMono(checkInk)
    assert.ok(contrast(checkFill, checkInk) >= 4.5, `checkbox contrast: ${checkFill}, ${checkInk}`)
    const danger = channels(await styleOf('.mcp-dialog .el-button--danger', 'background-color'))
    assert.ok(danger[0] > danger[1] + 30, 'danger buttons remain distinct')
    const accent = dark ? 'rgb(245, 245, 245)' : 'rgb(38, 38, 38)'
    assert.equal(fill, accent)
    assert.equal(
      await styleOf('.ai-bubble .el-bubble-content-loading .dot', 'background-color'),
      accent
    )
    assertMono(await styleOf('.markdown-wrapper table .inline-code-tag', 'color'))
    const tableHead = await styleOf('.markdown-wrapper table th', 'background-color')
    assert.match(tableHead, /^rgba\(/, 'table header must let the bubble show through')
    assertMono(tableHead)
    const odd = await styleOf('.markdown-wrapper table tbody tr:first-child', 'background-color')
    const even = await styleOf('.markdown-wrapper table tbody tr:nth-child(2)', 'background-color')
    assert.notEqual(odd, even)
    assert.match(even, /^rgba\(/, 'striped rows must not be opaque')
    assert.equal(
      await runJs(
        `document.querySelector('.mcp-dialog a')===null && document.querySelector('.mcp-dialog').closest('.app-container')===null`
      ),
      true
    )
    await runJs('window.modal.value=false')
  }
  console.log(
    'PASS settings template/locales and real Electron styles: real frosted bubbles, shadow-free controls, feather edge, input focus, frosted panels, monochrome controls, matching scrollbars and transparent code'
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
