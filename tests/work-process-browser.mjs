// Standalone local test: node tests/work-process-browser.mjs [Chromium executable].
// Loads the actual chat App.vue and fake preload, with synthetic history and tool lifecycle.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import vue from '@vitejs/plugin-vue'

const root = fileURLToPath(new URL('../', import.meta.url))
const render = resolve(root, 'render')
const appPath = join(render, 'window/App.vue').replaceAll('\\', '/')
const profile = await mkdtemp(join(tmpdir(), 'anywhere-work-process-'))
const base = 1_760_000_000_000
const fixture = [
  { id: 1, role: 'user', content: 'Fixture user starts', timestamp: '2025-10-09 15:00:00' },
  {
    id: 2, role: 'assistant', answerStage: 'process', content: 'Fixture process text',
    reasoning_content: 'Fixture visible reasoning summary', startTime: base, endTime: base + 11000,
    tool_calls: [{ id: 'tool-image', name: 'view_image', args: '{"file":"fixture.png"}', result: 'Fixture tool result', approvalStatus: 'finished' }]
  },
  {
    id: 3, role: 'user', origin: 'view_image', sourceToolCallId: 'tool-image',
    content: [
      { type: 'text', text: 'Fixture tool attachment' },
      { type: 'image_url', image_url: { url: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==' } }
    ], endTime: base + 12000
  },
  { id: 4, role: 'compaction', summary: 'Fixture compaction summary', content: 'Fixture compaction summary', endTime: base + 13000 },
  { id: 5, role: 'user', content: 'Fixture user interjects' },
  { id: 6, role: 'assistant', answerStage: 'process', content: 'Fixture resumed work', startTime: base + 15000, endTime: base + 22000 },
  { id: 7, role: 'assistant', answerStage: 'final', content: ['Fixture final reply line 0 ' + 'long content '.repeat(18), ...Array.from({ length: 7 }, (_, i) => 'Fixture final reply line ' + (i + 1))].join('<br>'), startTime: base + 22500, endTime: base + 24000, tokenUsage: {prompt_tokens: 153000, completion_tokens: 44} }
]
const fixtureModule = `
const fixture = ${JSON.stringify(fixture)};
const config = { prompts: {AI: {model: 'a|model', autoSaveChat: false, autoCloseOnBlur: false, stream: true}}, providers: {a: {enable: true, name: 'Fixture', modelList: ['model'], url: 'http://127.0.0.1:9', api_key: 'fixture'}}, providerOrder: ['a'], mcpServers: {}, webdav: {}, skillPath: '', voiceList: [], isDarkMode: false };
const state = window.fixtureState = { copied: [], images: [] };
const realFetch = window.fetch.bind(window);
window.fetch = (input, options) => {
  const {origin} = new URL(typeof input === 'string' ? input : input.url, location.href);
  return origin === location.origin ? realFetch(input, options) : Promise.resolve(new Response('{}'));
};
window.api = {
  defaultConfig: {config},
  onWindowInit(cb) {
    const sessionData = { CODE: 'AI', currentPromptConfig: config.prompts.AI, isInit: true, basic_msg: {}, compactConfig: { hideCompactedMessages: false }, chat_show: fixture, fullHistory: [] };
    setTimeout(() => Promise.resolve(cb({ code: 'AI', type: 'conversation', os: 'linux', conversation: { descriptor: {conversationId: 'synthetic', title: 'Synthetic renderer'}, sessionData } })).catch(e => { state.bootError = String(e.stack || e); }), 0);
  },
  onWindowEvent(callback) { state.windowEvent = callback; },
  async getConfig() { return {config}; },
  async initializeMcpClient() { return {openaiFormattedTools: [], successfulServerIds: [], failedServerIds: []}; },
  async updateModelCompactConfig(model, patch) { state.savedCompact = patch; return {config:patch}; },
  async getUser() { return {nickname: 'Fixture User'}; },
  async copyText(text) { state.copied.push(text); },
  async copyImage(payload) { state.images.push([...payload.buffer.slice(0, 8)]); },
  async readClipboardText() { return 'Fixture pasted text'; }
};
await import('/window/main.js');
`
let server
let browser
let cdp
let browserLog = ''
let seq = 0
const pending = new Map()
const runtimeErrors = []
try {
  const original = await readFile(join(render, 'window/index.html'), 'utf8')
  server = await createServer({
    root: render, configFile: false, cacheDir: join(profile, 'vite'),
    resolve: { alias: { '@window': join(render, 'window'), '@main': join(render, 'main') } },
    server: { host: '127.0.0.1', port: 0, hmr: false, fs: { allow: [root, resolve(root, 'node_modules')] } },
    plugins: [
      {
        name: 'isolated-work-process-fixture', enforce: 'pre',
        configureServer({ middlewares }) {
          middlewares.use('/work-process-fixture.html', (_req, res) => {
            res.setHeader('content-type', 'text/html; charset=utf-8')
            res.end(original.replace('/window/main.js', '/work-process-fixture.js'))
          })
        },
        resolveId(id) {
          if (id === '/work-process-fixture.js') return id
          if (id.endsWith('.png?asset') && id.startsWith('.')) {
            const name = id.includes('/resources/') ? 'resources/icon.png' : 'build/user.png'
            return resolve(root, name) + '?url'
          }
        },
        load(id) { if (id === '/work-process-fixture.js') return fixtureModule },
        transform(code, id) {
          if (id.replaceAll('\\', '/') !== appPath) return
          // Trigger the app's actual tool handler without opening an API connection. The
          // transformed fixture never ships; the real UI, handlers and projection aren't mocked.
          return code.replace('</script>', `
            onMounted(() => {
              window.fixtureState.attach = () => {
                const landscape = document.createElement('canvas');
                landscape.width = 480;
                landscape.height = 270;
                const ctx = landscape.getContext('2d');
                const sky = ctx.createLinearGradient(0, 0, 0, 240);
                sky.addColorStop(0, '#5765ac');
                sky.addColorStop(1, '#ffc077');
                ctx.fillStyle = sky;
                ctx.fillRect(0, 0, 480, 270);
                ctx.fillStyle = '#ffdf9d';
                ctx.beginPath();
                ctx.arc(295, 128, 42, 0, 2 * Math.PI);
                ctx.fill();
                ctx.fillStyle = '#233756';
                ctx.fill(new Path2D('M0 168L120 110L240 196L355 142L480 210V270H0Z'));
                const files = [
                  { name: '山间日落.png', type: 'image/png', url: landscape.toDataURL() },
                  { name: '访谈记录.wav', type: 'audio/wav', url: 'data:audio/wav;base64,UklGRg==' },
                  { name: '研究报告（修订版）.pdf' },
                  ...Array.from({length: 6}, (_, i) => ({ name: 'project-notes-final-' + i + '.txt' }))
                ].map(file => ({...file, size: 4096}));
                const parts = [{type:'image_url', image_url:{url:files[0].url}},
                  {type:'input_audio', input_audio:{data:'UklGRg==',format:'wav'}},
                  {type:'file',file:{filename:files[2].name}},
                  ...files.slice(3).map(file => ({type:'text',text:'file name:' + file.name + '\\nfile content:\\nprivate fixture text\\nfile end'}))];
                fileList.value = files;
                chat_show.value = [
                  {id: 21, role:'user', content:[{type:'text',text:'请整理这些资料。'}, ...parts], attachmentMeta:files.map(({name,size})=>({name,size}))},
                  {id: 22, role:'user', content:[parts[2]]},
                  {id: 23, role:'user', content:[{type:'text',text:'这是最新用户消息。'}]}
                ];
              };
              window.fixtureState.batch = () => {
                const messages = Array.from({length: 32}, (_, index) => ({
                  id: 100 + index, storageId: 'record-' + index, role: 'assistant',
                  content: 'Step ' + index, answerStage: 'process'
                }));
                messages.push({id: 132, storageId: 'final', role: 'assistant', content: 'Keep final',
                  answerStage: 'final', reasoning_content: 'Thinking only'});
                fullHistory.value = structuredClone(messages);
                chat_show.value = messages;
                window.fixtureState.counts = () => [chat_show.value.length, fullHistory.value.length];
              };
              window.fixtureState.review = () => {
                window.fixtureState.decisions = [];
                for (const name of ['first_tool', 'second_tool']) {
                  pendingToolApprovals.value.set(name, {id: name, name, args: '{"path":"fixture.txt"}',
                    resolve: value => window.fixtureState.decisions.push([name, value])});
                }
              };
              window.fixtureState.error = () => {
                chat_show.value.push({id: 24, role: 'assistant', answerStage: 'process', status: 'error',
                  content: [{type: 'text', text: '发生错误: HTTP 429 Too Many Requests'}], startTime: Date.now() - 1000, endTime: Date.now()});
              };
              window.fixtureState.ask = () => {
                const call = {id: 'fixture-choice', name: 'ask_user_choice', args: '{}'};
                const row = {id: 8, role: 'assistant', answerStage: 'process', startTime: Date.now() - 3000, tool_calls: [call]};
                loading.value = true;
                chat_show.value.push(row);
                const uiCall = chat_show.value.at(-1).tool_calls[0];
                handleBetterWorkTool({id: call.id, function: {name: call.name}}, {
                  questions: [{question: 'Fixture live question', options: [{label: 'Fixture answer'}]}]
                }, uiCall).then(result => { loading.value = false; window.fixtureState.choiceResult = result; });
              };
            });
          </script>`)
        }
      },
      vue()
    ]
  })
  await server.listen()
  const appURL = new URL('work-process-fixture.html', server.resolvedUrls.local[0]).href
  browser = spawn(process.argv[2] || process.env.CHROMIUM_PATH || 'chromium', [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--remote-debugging-port=0', '--window-size=1260,1000', '--user-data-dir=' + profile, 'about:blank'
  ], { stdio: ['ignore', 'ignore', 'pipe'] })
  browser.stderr.on('data', chunk => browserLog += chunk)
  const deadline = Date.now() + 15000
  let endpoint
  while (Date.now() < deadline) {
    try { endpoint = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]; if (endpoint) break } catch {}
    await new Promise(r => setTimeout(r, 75))
  }
  assert.ok(endpoint, 'Chromium failed to start: ' + browserLog)
  const tabs = await fetch('http://127.0.0.1:' + endpoint + '/json/list').then(r => r.json())
  cdp = new WebSocket(tabs.find(page => page.type === 'page').webSocketDebuggerUrl)
  await once(cdp, 'open')
  cdp.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data)
    if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error') runtimeErrors.push(message.params.entry.text + ' @ ' + message.params.entry.url)
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') runtimeErrors.push(message.params.args.map(e => e.description || e.value).join(' '))
    if (message.method === 'Network.responseReceived' && message.params.response.status >= 400) runtimeErrors.push(message.params.response.url + ': ' + message.params.response.status)
    if (message.method === 'Runtime.exceptionThrown') runtimeErrors.push(message.params.exceptionDetails.exception?.description)
    if (!message.id) return
    const resolveResult = pending.get(message.id)
    pending.delete(message.id)
    resolveResult?.(message)
  })
  const call = (method, params = {}) => new Promise((done, reject) => {
    const id = ++seq
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(method + ' timed out')) }, 15000)
    pending.set(id, message => {
      clearTimeout(timer)
      if (message.error) reject(Error(message.error.message))
      else done(message.result)
    })
    cdp.send(JSON.stringify({ id, method, params }))
  })
  const evaluate = async expression => {
    const result = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text)
    return result.result.value
  }
  const wait = async (expression, description, timeout = 15000) => {
    const deadline = Date.now() + timeout
    let lastError
    while (Date.now() < deadline) {
      try { const result = await evaluate(expression); if (result) return result } catch (error) { lastError = error }
      await new Promise(r => setTimeout(r, 80))
    }
    const state = await evaluate('({state: window.fixtureState, text: document.body.innerText.slice(0, 1500), url: location.href, html: document.documentElement.outerHTML.slice(-2000)})').catch(() => ({}))
    throw Error(description + ': ' + JSON.stringify({ state, runtimeErrors, last: lastError?.message }))
  }
  const clickText = (selector, text) => evaluate(`[...document.querySelectorAll(${JSON.stringify(selector)})].find(e => e.innerText.includes(${JSON.stringify(text)})).click()`)
  const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`)
  await call('Runtime.enable')
  await call('Log.enable')
  await call('Network.enable')
  await call('Page.navigate', { url: appURL })
  await wait('document.querySelectorAll(".work-process-toggle").length === 2 && document.body.innerText.includes("Fixture final reply line 0")', 'Full chat app did not load two work processes')
  assert.deepEqual(await evaluate(`[...document.querySelectorAll(".work-process-toggle")].map(e => e.getAttribute("aria-expanded"))`), ['false', 'false'])
  assert.match(await evaluate('document.querySelector(".work-process-time")?.textContent'), /13\s*秒/)
  assert.doesNotMatch(await evaluate('document.body.innerText'), /Fixture process text|Fixture compaction summary|Fixture visible reasoning summary/)
  await evaluate(`(() => {
    const stale = document.createElement('div');
    stale.className = 'el-dialog';
    stale.style.display = 'none';
    document.body.appendChild(stale);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', code: 'KeyS', ctrlKey: true, bubbles: true }));
  })()`)
  await wait('document.querySelector(".save-options-dialog .save-option-item")', 'Ctrl+S was blocked by a hidden dialog')
  await evaluate(`document.querySelector('.el-dialog[style*="display: none"]')?.remove()`)
  await wait('document.activeElement?.classList.contains("local")', 'Local save is not focused by default')
  const panelState = await evaluate(`(() => {
    const panel = document.querySelector('.save-options-dialog');
    const buttons = [...panel.querySelectorAll('.save-option-item')];
    return { labels: buttons.map(b => b.textContent.trim()), cloudDisabled: buttons[1].disabled, focused: document.activeElement?.classList.contains('local'),
      widths: buttons.map(b => b.offsetWidth), overflow: panel.scrollWidth > panel.clientWidth };
  })()`)
  assert.deepEqual(panelState.labels, ['保存到本地', '保存到云端', 'Markdown', 'HTML', '图片', '分享会话', '重命名此会话'])
  assert.equal(panelState.cloudDisabled, true)
  assert.equal(panelState.focused, true)
  assert.equal(panelState.overflow, false)
  assert.ok(panelState.widths[5] > panelState.widths[0] && panelState.widths[0] > panelState.widths[2])
  if (process.env.SAVE_PREVIEW) {
    const { writeFile } = await import('node:fs/promises')
    await evaluate(`document.querySelector('.save-option-item.cloud').disabled = false`)
    for (const dark of [false, true]) {
      await evaluate(`document.documentElement.classList.toggle('dark', ${dark})`)
      await new Promise(resolve => setTimeout(resolve, 420))
      const clip = await evaluate(`(() => { const {x,y,width,height} = document.querySelector('.save-options-dialog').getBoundingClientRect(); return {x,y,width,height,scale:1} })()`)
      const shot = await call('Page.captureScreenshot', {format: 'png', clip})
      await writeFile(`${process.env.SAVE_PREVIEW}-${dark}.png`, Buffer.from(shot.data, 'base64'))
    }
    await evaluate(`document.documentElement.classList.remove('dark')`)
  }
  assert.equal(await evaluate(`(() => {
    const panel = document.querySelector('.save-options-dialog');
    panel.style.width = '310px';
    const fits = panel.scrollWidth <= panel.clientWidth;
    panel.style.removeProperty('width');
    return fits;
  })()`), true)
  await click('.save-options-dialog .el-message-box__headerbtn')
  await wait('!document.querySelector(".save-options-dialog")', 'Save panel did not close')
  await click('.conversation-info')
  await wait('document.querySelector(".save-options-dialog .save-option-item.local")', 'Save panel missing on reopen')
  await click('.save-options-dialog .save-option-item.local')
  await wait('document.querySelector(".filename-prompt-dialog")', 'Local save dialog did not open')
  const localDialog = await evaluate(`(() => {
    const box = document.querySelector('.filename-prompt-dialog');
    const input = box.querySelector('.el-input__wrapper');
    const select = box.querySelector('.el-select__wrapper');
    const save = box.querySelector('.el-message-box__btns .el-button--primary');
    const cancel = box.querySelector('.el-message-box__btns .el-button:not(.el-button--primary)');
    return { title: box.querySelector('.el-message-box__title')?.textContent.trim(),
      inputHeight: Math.round(input.getBoundingClientRect().height),
      inputShadow: getComputedStyle(input).boxShadow, selectShadow: getComputedStyle(select).boxShadow,
      saveBg: getComputedStyle(save).backgroundColor, saveColor: getComputedStyle(save).color,
      cancelBg: getComputedStyle(cancel).backgroundColor, radius: getComputedStyle(box).borderRadius };
  })()`)
  assert.equal(localDialog.title, '保存到本地')
  assert.equal(localDialog.inputHeight, 48)
  assert.ok(!/rgba\(64, 158, 255|rgb\(10, 132, 255/.test(localDialog.inputShadow + localDialog.selectShadow + localDialog.saveBg), 'Save dialog must not use blue accents')
  if (process.env.SAVE_PREVIEW) {
    const { writeFile } = await import('node:fs/promises')
    for (const dark of [false, true]) {
      await evaluate(`document.documentElement.classList.toggle('dark', ${dark})`)
      await new Promise(resolve => setTimeout(resolve, 420))
      const clip = await evaluate(`(() => { const {x,y,width,height} = document.querySelector('.filename-prompt-dialog').getBoundingClientRect(); return {x,y,width,height,scale:1} })()`)
      const shot = await call('Page.captureScreenshot', {format: 'png', clip})
      await writeFile(`${process.env.SAVE_PREVIEW}-local-${dark}.png`, Buffer.from(shot.data, 'base64'))
    }
    await evaluate(`document.documentElement.classList.remove('dark')`)
  }
  await click('.filename-prompt-dialog .el-message-box__headerbtn')
  await wait('!document.querySelector(".filename-prompt-dialog")', 'Local save dialog did not close')
  const initialOrder = await evaluate(`[...document.querySelectorAll('.chat-virtual-row')].map(e => e.innerText)`)
  assert.match(initialOrder[0], /Fixture user starts/)
  assert.match(initialOrder[1], /工作了/)
  assert.match(initialOrder[2], /Fixture user interjects/)
  assert.equal(initialOrder.length, 4)
  assert.match(initialOrder[3], /工作了[\s\S]*Fixture final reply/)
  assert.equal(await evaluate(`document.querySelectorAll('.chat-virtual-row:last-child .turn-author').length`), 1)
  assert.equal(await evaluate(`document.querySelectorAll('.chat-virtual-row:last-child .turn-surface > .chat-message--joined').length`), 1)
  assert.equal(await evaluate(`document.querySelectorAll('.timeline-node').length`), 4, 'one navigation node per visible bubble')
  assert.ok(await evaluate(`(() => { const b = document.querySelector('.turn-surface').getBoundingClientRect(); const r = document.querySelector('.chat-virtual-row').getBoundingClientRect(); return b.width < r.width - 40 && b.width >= 400; })()`), 'Bubble should fit its content without becoming cramped')
  assert.ok(await evaluate(`document.querySelector('.chat-virtual-row:last-child .turn-surface').getBoundingClientRect().width > document.querySelector('.chat-virtual-row:nth-child(2) .turn-surface').getBoundingClientRect().width + 100`), 'Long content should expand the bubble beyond the compact width')
  assert.match(await evaluate(`getComputedStyle(document.querySelector('.turn-surface')).backdropFilter`), /blur/)
  assert.equal(await evaluate(`document.querySelectorAll('.model-header svg.model-logo').length`), 0)
  assert.ok(await evaluate(`document.querySelector('.model-header .model-logo-image')?.naturalWidth > 0`), 'Default model logo must use the app icon')
  assert.match(await evaluate(`document.querySelector('.model-header .model-logo-image').getAttribute('src')`), /icon\.png/)
  const bubbleBorders = await evaluate(`['.turn-surface', '.user-bubble .el-bubble-content', '.chat-input-area-vertical'].map(selector => {const style = getComputedStyle(document.querySelector(selector)); return [style.borderTopStyle, style.borderTopWidth]})`)
  assert.deepEqual(bubbleBorders.slice(0, 2), Array(2).fill(['solid', '1px']), 'Plain background must show message bubble borders')
  assert.deepEqual(bubbleBorders[2], ['none', '0px'])
  assert.equal(await evaluate(`getComputedStyle(document.querySelector('.turn-surface .ai-bubble .el-bubble-content')).borderTopWidth`), '0px', 'Joined replies must not have an inner border')
  await evaluate(`document.querySelector('.app-container').classList.add('has-bg')`)
  assert.ok(await evaluate(`['.turn-surface', '.ai-bubble .el-bubble-content', '.user-bubble .el-bubble-content'].every(selector => {const s = getComputedStyle(document.querySelector(selector)); return s.borderTopStyle === 'none' || s.borderTopWidth === '0px'})`), 'Wallpaper must remove message bubble borders')
  await evaluate(`document.querySelector('.app-container').classList.remove('has-bg')`)
  await wait('document.body.innerText.includes("当前上下文 153K · 输出 44")', 'Latest context usage is missing from the bubble footer')
  assert.ok(await evaluate(`(() => { const b = document.querySelector('.chat-virtual-row:last-child .turn-surface').getBoundingClientRect(); const f = document.querySelector('.chat-virtual-row:last-child .turn-footer').getBoundingClientRect(); return f.top >= b.bottom - 1; })()`), 'Footer must sit below the bubble')
  await evaluate(`document.querySelector('.timeline-node-wrapper:last-child').click()`)
  await wait(`document.querySelector('.timeline-node-wrapper:last-child .timeline-node').classList.contains('active')`, 'AI navigation node did not jump')
  assert.equal(await evaluate(`document.querySelectorAll('.turn-collapse-btn, .footer-actions, .turn-footer > button').length`), 0)
  assert.equal(await evaluate(`document.querySelectorAll('.message-actions[data-role="user"]').length`), 2)
  assert.equal(await evaluate(`document.querySelectorAll('.message-actions[data-role="assistant"]').length`), 1)
  const finalActions = '.chat-virtual-row:last-child .message-actions'
  const finalFooter = await evaluate(`(() => {
    const row = document.querySelector('.chat-virtual-row:last-child');
    const surface = row.querySelector('.turn-surface');
    const actions = row.querySelector('.message-actions');
    const usage = row.querySelector('.turn-token-usage');
    return { outside: !surface.contains(actions), sameRow: Math.abs(actions.getBoundingClientRect().bottom - usage.getBoundingClientRect().bottom) < 8 && usage.getBoundingClientRect().left > actions.getBoundingClientRect().right };
  })()`)
  assert.deepEqual(finalFooter, { outside: true, sameRow: true })
  assert.deepEqual(await evaluate(`[...document.querySelectorAll('${finalActions} button')].map(b => b.title)`),
    ['复制文本', '复制为图片', '编辑', '分叉', '重问', '删除'])
  await click(finalActions + ' [aria-label="复制文本"]')
  assert.match(await evaluate('window.fixtureState.copied.at(-1)'), /^Fixture final reply/)
  await click('.user-avatar')
  assert.equal(await evaluate(`document.querySelectorAll('.user-wrapper .markdown-wrapper.collapsed').length`), 1)
  await click('.turn-author img')
  await wait(`document.querySelector('.work-steps')`, 'Avatar on work without a reply did not open its group')
  assert.equal(await evaluate(`document.querySelectorAll('.markdown-wrapper.collapsed').length`), 1)
  await click('.turn-author img')
  await click('.chat-virtual-row:last-child .turn-author img')
  const lineRatio = await wait(`(() => {
    const e = document.querySelector('.chat-virtual-row:last-child .markdown-wrapper.collapsed .elx-xmarkdown-container');
    if (!e) return null;
    const css = getComputedStyle(e);
    return parseFloat(css.maxHeight) / parseFloat(css.lineHeight);
  })()`, 'Final reply did not collapse')
  assert.ok(Math.abs(lineRatio - 3) < 0.05, 'Collapsed final reply must display three lines')
  await click('.chat-virtual-row:last-child .turn-author img')
  assert.equal(await evaluate(`document.querySelectorAll('.markdown-wrapper.collapsed').length`), 1)
  await click('.user-avatar')
  assert.equal(await evaluate(`document.querySelectorAll('.markdown-wrapper.collapsed').length`), 0)
  await click('button[aria-label="当前会话"]')
  await wait(`document.querySelector('.compact-dialog-footer')`, 'Compact dialog not visible')
  assert.deepEqual(await evaluate(`[...document.querySelectorAll('.compact-dialog-footer button')].map(button=>button.innerText)`),
    ['解压还原', '清理压缩历史', '恢复默认', '立即压缩'])
  assert.equal(await evaluate(`getComputedStyle(document.querySelector('.compact-primary')).borderRadius`), '4px')
  await click('.compact-config-dialog .el-switch')
  await wait(`window.fixtureState.savedCompact?.autoCompactEnabled === false`, 'Compact switch was not saved automatically')
  await click('.compact-config-dialog .el-dialog__headerbtn')
  await wait(`!document.querySelector('.compact-dialog-footer')`, 'Compact dialog not closed')
  const foldedMenu = () => evaluate(`document.querySelector('.work-process-toggle').dispatchEvent(
    new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 300, clientY: 220, button: 2}))`)
  await foldedMenu()
  assert.deepEqual(await evaluate(`[...document.querySelectorAll('.work-selection-menu button')].map(b => b.textContent)`), ['展开', '全部删除'])
  await clickText('.work-selection-menu button', '展开')
  await wait('document.querySelector(".work-process")?.innerText.includes("Fixture process text")', 'Opening process did not show body')
  assert.equal(await evaluate('document.querySelectorAll(".work-process .message-actions").length'), 0)
  await wait('document.querySelector(".work-process-collapse")', 'Expanded process has no bottom collapse action')
  assert.deepEqual(await evaluate(`(() => { const e = document.querySelector('.work-process-collapse'); const s = getComputedStyle(e); return [s.borderTopStyle, s.borderTopWidth, s.borderRadius, s.backgroundColor]; })()`), ['none', '0px', '0px', 'rgba(0, 0, 0, 0)'])
  const collapseAlign = await evaluate(`(() => { const b = document.querySelector('.work-process-collapse'); const t = b.querySelector('span'); const i = b.querySelector('svg'); const br = b.getBoundingClientRect(); const tr = t.getBoundingClientRect(); const ir = i.getBoundingClientRect(); return {offset: Math.abs((tr.left + tr.right) / 2 - (br.left + br.right) / 2), gap: tr.left - ir.right}; })()`)
  assert.ok(collapseAlign.offset < 1.5, `Collapse label must be centered, got ${JSON.stringify(collapseAlign)}`)
  assert.ok(collapseAlign.gap >= 2, `Collapse arrow must sit left of the label, got ${JSON.stringify(collapseAlign)}`)
  await click('.work-process-collapse')
  await wait('!document.querySelector(".work-process .work-steps") && document.querySelector(".work-process-toggle")?.getAttribute("aria-expanded") === "false"', 'Bottom collapse did not close process')
  await click('.work-process-toggle')
  await wait('document.querySelector(".work-process")?.innerText.includes("Fixture process text")', 'Process did not reopen after bottom collapse')
  const processText = await evaluate('document.querySelector(".work-process").innerText')
  assert.match(processText, /Fixture process text/)
  assert.match(processText, /view_image/)
  assert.match(processText, /Fixture tool attachment/)
  assert.doesNotMatch(processText, /Fixture tool result|Fixture visible reasoning summary|Fixture compaction summary/)
  assert.equal(await evaluate('document.querySelector(".work-process .tool-call-details")'), null)
  await click('.work-process .message-thinking button')
  await wait('document.querySelector(".work-process .thinking-panel-content")?.innerText.includes("Fixture visible reasoning summary")', 'Thought panel did not expand')
  await click('.work-process .tool-trigger')
  await wait('document.querySelector(".work-process .tool-call-details")?.innerText.includes("Fixture tool result")', 'Opening nested tool did not render the result')
  assert.ok(await evaluate(`(() => { const sections = [...document.querySelectorAll('.work-process .tool-detail-section')]; return sections.length === 2 && sections.every(e => Math.abs(e.getBoundingClientRect().height - 140) < 1); })()`), 'Tool argument and result panels should keep a fixed height')
  await click('.work-process .compaction-inline-badge')
  await wait('document.querySelector(".work-process")?.innerText.includes("Fixture compaction summary")', 'Compression summary cannot be independently opened')
  assert.equal(await evaluate(`(() => {
    const header = document.querySelector('.compaction-heading');
    const label = header.querySelector('.compaction-inline-badge').getBoundingClientRect();
    const restore = header.querySelector('.compaction-restore-btn').getBoundingClientRect();
    const source = header.closest('.chat-message--process').getBoundingClientRect();
    return Math.abs(restore.right - header.getBoundingClientRect().right) < 2 && label.right < restore.left &&
      Math.abs((restore.top + restore.bottom - label.top - label.bottom) / 2) < 2;
  })()`), true, 'Restore must align with the far right of the compaction heading')
  const selectStep = i => evaluate(`document.querySelectorAll('.work-steps > .chat-message')[${i}].click()`)
  const selectionCount = () => evaluate(`document.querySelectorAll('.work-selected').length`)
  await selectStep(0)
  await selectStep(2)
  assert.equal(await selectionCount(), 0)
  await selectStep(1)
  assert.equal(await selectionCount(), 2)
  await selectStep(0)
  assert.equal(await selectionCount(), 3)
  await selectStep(2)
  assert.equal(await selectionCount(), 2)
  await clickText('.work-selection-menu button', '复制')
  assert.match(await evaluate('window.fixtureState.copied.at(-1)'), /Fixture process text[\s\S]*Fixture tool attachment/)
  await selectStep(1)
  await selectStep(2)
  await clickText('.work-selection-menu button', '截图')
  await wait('window.fixtureState.images.length === 1', 'Batch screenshot failed', 35000)
  await evaluate('window.fixtureState.images.length = 0')
  const messageSelector = '.work-process .chat-message--process:has(.tool-calls-container)'
  await evaluate(`document.querySelector('${messageSelector}').scrollIntoView({block: 'center'})`)
  if (process.env.WORK_PREVIEW) {
    const { writeFile } = await import('node:fs/promises')
    const shot = await call('Page.captureScreenshot', {format: 'png'})
    await writeFile(process.env.WORK_PREVIEW + '.open.png', Buffer.from(shot.data, 'base64'))
  }
  const point = await wait(`(() => {
    const g = document.querySelector('${messageSelector}');
    const r = g.getBoundingClientRect(), vp = g.closest('.chat-main').getBoundingClientRect();
    const first = Math.max(r.top, vp.top) + 12, last = Math.min(r.bottom, vp.bottom) - 12;
    if (last < first) { g.scrollIntoView({block: 'center'}); return null; }
    const y = Math.round((first + last) / 2), x = Math.round(r.left + r.width / 2);
    return g.contains(document.elementFromPoint(x, y)) ? {x, y} : null;
  })()`, 'Work request is not in the view')
  await call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point })
  await wait(`(() => {
    const group = document.querySelector('${messageSelector}');
    const style = getComputedStyle(group);
    return group.matches(':hover') && style.outlineStyle === 'dashed' && style.outlineColor !== 'rgba(0, 0, 0, 0)';
  })()`, 'Hover does not identify the source message at ' + JSON.stringify(point))
  await click(messageSelector)
  await wait(`document.querySelector('${messageSelector} .message-side-actions')`, 'Click did not focus the original process message')
  const actionLayout = await evaluate(`(() => {
    const host = document.querySelector('${messageSelector}'), actions = host.querySelector('.message-side-actions');
    const h = host.getBoundingClientRect(), a = actions.getBoundingClientRect(), style = getComputedStyle(actions);
    return {direction:style.flexDirection, inside:a.top >= h.top && a.left >= h.left && a.right <= h.right + 1 && a.bottom <= h.bottom + 1, horizontal:a.width > a.height};
  })()`)
  assert.deepEqual(actionLayout, {direction:'row', inside:true, horizontal:true})
  await evaluate(`document.querySelector('${messageSelector}').dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, clientX: 160, clientY: 180, button: 2}))`)
  await wait('document.querySelector(".message-context-menu")', 'Right-click did not open message menu')
  const actions = await evaluate('[...document.querySelectorAll(".message-context-menu button")].map(e => e.innerText)')
  assert.ok(['复制文本', '复制为图片', '编辑', '分叉', '删除'].every(item => actions.some(action => action.includes(item))), actions.join(', '))
  assert.ok(!actions.some(action => action.includes('粘贴')), 'Paste action was never part of the original message menu')
  assert.match(await evaluate(`getComputedStyle(document.querySelector('.message-context-menu')).backdropFilter`), /blur/)
  assert.ok(!actions.some(action => action.includes('重问')), 'Only the last message may be retried')
  if (process.env.WORK_PREVIEW) {
    const { writeFile } = await import('node:fs/promises')
    const shot = await call('Page.captureScreenshot', {format: 'png'})
    await writeFile(process.env.WORK_PREVIEW, Buffer.from(shot.data, 'base64'))
  }
  await clickText('.message-context-menu button', '复制文本')
  const copied = await wait('window.fixtureState.copied.at(-1)', 'Copy did not target the original process message')
  assert.match(copied, /Fixture process text/)
  assert.doesNotMatch(copied, /Fixture tool attachment|Fixture final reply/)
  await wait(`document.querySelector('${messageSelector} .message-side-actions')`, 'Missing selected actions')
  await click('.work-process-toggle')
  await evaluate('window.fixtureState.review(); void 0')
  await wait(`document.querySelector('.approval-name')?.innerText.includes('first_tool')`, 'No standalone approval')
  assert.match(await evaluate(`document.querySelector('.approval-args').innerText`), /fixture.txt/)
  await click('.approval-heading button')
  await wait(`document.querySelector('.approval-launcher')`, 'No pending approval launcher')
  assert.deepEqual(await evaluate('window.fixtureState.decisions'), [])
  await click('.approval-launcher')
  await wait(`document.querySelector('.approval-actions')`, 'Approval did not reopen')
  await clickText('.approval-actions button', '拒绝')
  await wait(`document.querySelector('.approval-name')?.innerText.includes('second_tool')`, 'Approval queue lost second tool')
  for (const dark of [false, true]) {
    await evaluate(`document.documentElement.classList.toggle('dark', ${dark}); void 0`)
    const [fill, ink] = await evaluate(`['background-color','color'].map(property => {
      const style = getComputedStyle(document.querySelector('.approve-once'));
      return property === 'background-color' ? style.backgroundColor : style.color;
    })`)
    const lum = color => color.match(/[\d.]+/g).slice(0, 3).map(Number).map(v => {v/=255;return v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4}).reduce((a,v,i)=>a+v*[0.2126,0.7152,0.0722][i],0)
    const [hi, lo] = [lum(fill), lum(ink)].sort((a,b)=>b-a)
    assert.ok((hi + 0.05) / (lo + 0.05) >= 4.5, `Approval contrast failed in ${dark ? 'dark' : 'light'} mode: ${fill} / ${ink}`)
  }
  await evaluate('document.documentElement.classList.remove("dark"); void 0')
  await clickText('.approval-actions button', '允许本次')
  assert.deepEqual(await evaluate('window.fixtureState.decisions'), [['first_tool', false], ['second_tool', true]])
  await evaluate('window.fixtureState.ask(); void 0')
  await wait('document.querySelector(".work-choice-dialog")?.innerText.includes("Fixture live question")', 'Pending question is not visible independently of collapsed work process')
  assert.equal(await evaluate('document.querySelectorAll(".work-choice-dialog").length'), 1)
  await wait('[...document.querySelectorAll(".work-process-toggle")].some(e => e.innerText.includes("等待你的选择") && e.getAttribute("aria-expanded") === "false")', 'Collapsed active work has no live status')
  await click('.work-choice-dialog header button')
  await wait('document.querySelector(".work-choice-launcher") && !document.querySelector(".work-choice-dialog")', 'Choice could not be minimized')
  await click('.work-choice-launcher')
  await wait('document.querySelector(".work-choice-dialog")', 'Minimized choice could not be restored')
  await clickText('.work-choice-dialog .choice-option', 'Fixture answer')
  await wait('document.querySelector(".work-choice-dialog .choice-option.is-selected") && !document.querySelector(".work-choice-dialog .choice-actions button").disabled', 'Selecting an option did not enable submission')
  await clickText('.work-choice-dialog button', '提交')
  await wait('window.fixtureState.choiceResult?.includes("Fixture answer") && !document.querySelector(".work-choice-dialog")', 'Choice did not resolve on original tool call')
  await click('.work-process-toggle')
  await wait(`document.querySelector('${messageSelector}')`, 'Work process did not reopen')
  await click(messageSelector)
  await click(messageSelector + ' .message-side-actions [aria-label="复制为图片"]')
  const signature = await wait('window.fixtureState.images.at(-1)', 'Copy as image did not pass a PNG to the desktop preload', 35000)
  assert.deepEqual(signature, [137, 80, 78, 71, 13, 10, 26, 10])
  await evaluate('window.fixtureState.attach(); void 0')
  await wait(`document.querySelectorAll('.user-wrapper .custom-file-card').length === 10`, 'Missing sent attachments')
  assert.equal(await evaluate(`document.querySelectorAll('.is-draft .custom-file-card').length`), 9)
  assert.equal(await evaluate(`document.querySelectorAll('.user-bubble').length`), 2, 'No empty attachment-only bubble')
  assert.equal(await evaluate(`document.querySelectorAll('.user-wrapper').length`), 3)
  assert.equal(await evaluate(`document.querySelectorAll('.message-actions[data-role="user"]').length`), 3)
  assert.equal(await evaluate(`document.querySelectorAll('.user-bubble img, .user-bubble audio').length`), 0)
  assert.equal(await evaluate(`document.querySelectorAll('.user-wrapper audio').length`), 0)
  assert.doesNotMatch(await evaluate(`document.body.innerText`), /private fixture text/)
  const checkGrids = async () => {
    const grids = await evaluate(`Array.from(document.querySelectorAll('.file-card-container'), grid => {
      const parent = grid.closest('.user-wrapper, .input-footer')
      const cards = Array.from(grid.children, card => card.getBoundingClientRect())
      return {draft:grid.classList.contains('is-draft'), width: grid.clientWidth, limit: parent.clientWidth,
        overflow: grid.scrollWidth - grid.clientWidth, wrap:getComputedStyle(grid).flexWrap,
        rows: new Set(cards.map(card => card.top)).size, count: cards.length, square: cards.every(card => Math.abs(card.height - card.width) < 1), fits: grid.scrollHeight <= grid.clientHeight + 1}
    })`)
    assert.equal(grids.length, 3)
    for (const grid of grids) {
      assert.ok(grid.width > 0 && grid.square && grid.fits, JSON.stringify(grid))
      if (grid.draft) assert.ok(grid.wrap === 'nowrap' && grid.rows === 1 && grid.width >= grid.limit * 0.89, JSON.stringify(grid))
      else assert.ok(grid.wrap === 'wrap' && grid.width <= grid.limit / 2 + 1 && grid.overflow <= 1 && (grid.count === 1 || grid.rows > 1), JSON.stringify(grid))
    }
  }
  await checkGrids()
  await click('.chat-message[data-source-index="1"] .user-avatar')
  assert.equal(await evaluate(`document.querySelectorAll('.user-wrapper .custom-file-card').length`), 9)
  await click('.chat-message[data-source-index="1"] .user-avatar')
  await wait(`document.querySelectorAll('.user-wrapper .custom-file-card').length === 10`, 'Single attachment did not return')
  const cardSelector = '.user-wrapper .custom-file-card:nth-child(4) .card-face'
  await evaluate(`document.querySelector('${cardSelector}').scrollIntoView({block:'center', behavior:'instant'})`)
  await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
  const cardPoint = await wait(`(() => {
    const card = document.querySelector('${cardSelector}')
    const rect = card.getBoundingClientRect()
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2
    return card.contains(document.elementFromPoint(x, y)) && {x, y}
  })()`, 'Attachment card is not visible')
  await call('Input.dispatchMouseEvent', {type:'mouseMoved', ...cardPoint})
  await wait(`[...document.querySelectorAll('.el-popper')].some(p => p.innerText.includes('project-notes-final-0.txt') && p.offsetWidth)`, 'No full name over card icon')
  if (process.env.WORK_PREVIEW) {
    const {writeFile} = await import('node:fs/promises')
    const shot = await call('Page.captureScreenshot', {format:'png'})
    await writeFile(process.env.WORK_PREVIEW + '.cards.png', Buffer.from(shot.data, 'base64'))
  }
  await click('.user-wrapper .audio-card')
  await wait(`document.querySelector('.el-dialog audio')?.controls`, 'Audio preview failed')
  await click('.el-dialog:has(audio) .el-dialog__headerbtn')
  await wait(`!document.querySelector('.el-dialog audio')`, 'Audio not released on close')
  await click('.is-draft .card-face')
  await wait(`document.querySelector('.el-image-viewer__wrapper img')?.naturalWidth === 480`, 'Draft thumbnail did not open')
  await click('.el-image-viewer__close')
  await wait(`!document.querySelector('.el-image-viewer__wrapper')`, 'Draft preview did not close')
  await click('.is-draft .remove-file')
  await wait(`document.querySelectorAll('.is-draft .custom-file-card').length === 8`, 'Draft removal failed')
  await call('Emulation.setDeviceMetricsOverride', {width: 460, height: 820, deviceScaleFactor: 1, mobile: false})
  await evaluate(`document.documentElement.classList.add('dark'); void 0`)
  await wait(`document.querySelector('.user-wrapper .file-card-container').clientWidth < 460`, 'Grid did not resize')
  assert.ok(await evaluate(`[...document.querySelectorAll('.file-card-container')].every(el => el.getBoundingClientRect().right <= innerWidth && el.getBoundingClientRect().left >= 0)`))
  await checkGrids()
  const draftOverflow = await evaluate(`(() => {
    const grid = document.querySelector('.file-card-container.is-draft')
    const before = grid.scrollLeft
    grid.dispatchEvent(new WheelEvent('wheel', {deltaY:100, bubbles:true, cancelable:true}))
    return [grid.scrollWidth - grid.clientWidth, grid.scrollLeft - before, getComputedStyle(grid).overflowX]
  })()`)
  assert.ok(draftOverflow[0] > 1 && draftOverflow[1] > 0 && draftOverflow[2] === 'auto', JSON.stringify(draftOverflow))
  await evaluate(`document.querySelector('.file-card-container.is-draft').scrollLeft = 0`)
  await evaluate(`document.querySelector('.chat-main').scrollTop = 0`)
  if (process.env.WORK_PREVIEW) {
    const {writeFile} = await import('node:fs/promises')
    await new Promise(resolve => setTimeout(resolve, 350))
    const shot = await call('Page.captureScreenshot', {format:'png'})
    await writeFile(process.env.WORK_PREVIEW + '.dark.png', Buffer.from(shot.data, 'base64'))
  }
  await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
  assert.equal(await evaluate(`document.querySelector('.sent-image img').naturalWidth`), 480)
  assert.equal(await evaluate(`document.querySelector('.user-wrapper .custom-file-card:nth-child(4) .file-name span:last-child').textContent`), 'l-0.txt')
  await click('.user-wrapper .sent-image .file-name')
  await wait(`document.querySelector('.el-image-viewer__wrapper')`, 'Image preview did not open')
  await wait(`document.querySelector('.el-image-viewer__wrapper img')?.naturalWidth === 480`, 'Viewer did not load original image')
  await click('.el-image-viewer__close')
  await wait(`!document.querySelector('.el-image-viewer__wrapper')`, 'Image preview did not close')
  await evaluate(`document.querySelector('.chat-main').scrollTop = document.querySelector('.chat-main').scrollHeight; void 0`)
  await new Promise(resolve => setTimeout(resolve, 100))
  await wait(`Array.from(document.querySelectorAll('.user-wrapper')).at(-1).closest('.chat-message').querySelector('.message-actions [aria-label="重问"]')`, 'Latest user message has no reask action')
  await evaluate(`(() => { window.fixtureState.error(); return true; })()`)
  await wait(`document.body.innerText.includes('HTTP 429')`, 'Terminal error did not render in the visible body')
  assert.equal(await evaluate(`Boolean(document.querySelector('.work-process')?.innerText.includes('HTTP 429'))`), false)
  await wait(`document.querySelector('.ai-wrapper + .message-actions [aria-label="复制文本"]')`, 'Standalone reply missing its actions')
  await evaluate('window.fixtureState.batch()')
  await wait(`document.querySelector('.work-process-toggle[aria-expanded="false"]') && document.body.innerText.includes('Keep final')`, 'Missing batch fixture')
  await click('.work-process-toggle')
  await wait(`document.querySelectorAll('.work-steps > .chat-message').length === 33`, 'Missing batch steps')
  await evaluate(`document.querySelector('.chat-main').scrollTop = 0`)
  const dragPoint = await wait(`(() => {
    const first = document.querySelector('.work-steps > .chat-message');
    const r = first.getBoundingClientRect();
    const x = r.left + 5, y = r.top + 10;
    return first.contains(document.elementFromPoint(x, y)) && {x, y};
  })()`, 'Drag source not visible')
  await call('Input.dispatchMouseEvent', { type: 'mousePressed', ...dragPoint, button: 'left', buttons: 1, clickCount: 1 })
  await call('Input.dispatchMouseEvent', { type: 'mouseWheel', ...dragPoint, deltaX: 0, deltaY: 230, buttons: 1 })
  await wait(`document.querySelectorAll('.work-selected').length > 1`, 'Wheel did not extend selection')
  await call('Input.dispatchMouseEvent', { type: 'mouseReleased', ...dragPoint, button: 'left', clickCount: 1 })
  const count = await selectionCount()
  await clickText('.work-selection-menu button', '删除')
  await wait(`document.querySelector('.el-message-box__btns .el-button--primary')`, 'Missing confirmation')
  await click('.el-message-box__btns .el-button--primary')
  await wait(`window.fixtureState.counts().every(n => n === ${33 - count})`, 'Batch did not remove exact range')
  await wait(`!document.querySelector('.el-message-box')`, 'Confirmation still open')
  await foldedMenu()
  await clickText('.work-selection-menu button', '全部删除')
  await wait(`document.querySelector('.el-message-box__btns .el-button--primary')`, 'Missing delete-all confirmation')
  await click('.el-message-box__btns .el-button--primary')
  await wait(`window.fixtureState.counts().every(n => n === 1) && !document.querySelector('.work-process') && document.body.innerText.includes('Keep final')`, 'Delete all must retain final answer')
  console.log('Desktop work-process browser smoke passed (actual Vue App; synthetic preload/history/tool trigger).')
} finally {
  cdp?.close()
  if (browser && browser.exitCode === null) {
    browser.kill('SIGTERM')
    await Promise.race([once(browser, 'exit').catch(() => {}), new Promise(r => setTimeout(r, 1500))])
  }
  await server?.close()
  await rm(profile, { recursive: true, force: true }).catch(() => {})
}
