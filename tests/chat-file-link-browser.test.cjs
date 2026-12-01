// Run with pnpm exec electron tests/chat-file-link-browser.test.cjs.
// This starts only a local synthetic Vue page, with a separate Electron profile
// and a mocked system opener. It does not open a real Anywhere window or file.
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const { mkdtempSync } = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { app, BrowserWindow } = require('electron')
const temp = mkdtempSync(path.join(os.tmpdir(), 'anywhere-file-link-test-'))
app.setPath('userData', path.join(temp, 'profile'))
app.disableHardwareAcceleration()

let server
let win
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

app
  .whenReady()
  .then(async () => {
    const { createServer } = await import('vite')
    const { default: vue } = await import('@vitejs/plugin-vue')
    const { openLocalFileLink } = await import('../main/core/localFileLink.js')
    const entry = '/__chat_link_fixture__'
    const file = path.join(temp, '合成 报表(样本).xlsx')
    await fs.writeFile(file, 'test placeholder; never passed to the real shell')
    const opening = []
    const fileURL = decodeURI(pathToFileURL(file).href)
    const missingURL = pathToFileURL(path.join(temp, '缺失 文件.xlsx')).href
    const referenceURL = pathToFileURL(path.join(temp, '参考.xlsx')).href
    const md = `已整理：[**打开文件**](<${fileURL}> "合成")。\n\n[缺失](<${missingURL}>) · [参考][sheet] · [网页](https://example.invalid/) · [锚点](#fixture-anchor) · [空]()\n\n[sheet]: <${referenceURL}>\n\n\`[代码](<${fileURL}>)\``
    const html = `<!doctype html><meta charset="utf-8"><div id="app"></div><div id="fixture-anchor"></div><script type="module">
    import {createApp,h} from 'vue';
    import ChatMessage from '/render/window/components/ChatMessage.vue';
    window.requests=[];
    window.api={shellOpenExternal:async url=>{
      requests.push(url);
      if (url===${JSON.stringify(missingURL)}) return {ok:false,reason:'local_file_not_found'};
      return {ok:true};
    }};
    createApp({render:()=>h(ChatMessage,{message:{role:'assistant', status:'finished',content:${JSON.stringify(md)}},index:0})}).mount('#app');
  </script>`
    server = await createServer({
      root: path.dirname(__dirname),
      cacheDir: path.join(temp, 'vite-cache'),
      configFile: false,
      plugins: [
        vue(),
        {
          name: 'synthetic-chat-link-fixture',
          configureServer(dev) {
            dev.middlewares.use(async (req, res, next) => {
              if (req.url !== entry) return next()
              const markup = await dev.transformIndexHtml(entry, html)
              res.setHeader('Content-Type', 'text/html; charset=utf-8')
              res.end(markup)
            })
          }
        }
      ],
      server: { host: '127.0.0.1', hmr: false, port: 0 },
      logLevel: 'error'
    })
    await server.listen()
    win = new BrowserWindow({ show: false })
    const unwanted = []
    const { guardConversationNavigation } = await import('../main/core/conversationNavigation.js')
    win.webContents.on('will-navigate', (event) => unwanted.push(event.url))
    guardConversationNavigation(win.webContents)
    const origin = `http://127.0.0.1:${server.httpServer.address().port}${entry}`
    await win.loadURL(origin)
    async function waitFor(inlineJS) {
      for (let i = 0; i < 120; i++) {
        const value = await win.webContents.executeJavaScript(inlineJS)
        if (value) return value
        await pause(150)
      }
      throw Error('Timed out waiting for the synthetic chat page')
    }
    const labels = await waitFor(
      `(() => { const a = [...document.querySelectorAll('.markdown-wrapper a')]; return a.length >= 6 && a.map(x=>[x.textContent,x.getAttribute('href')]); })()`
    )
    assert.match(labels[0][1], /^#anywhere-local-file=/)
    assert.match(labels[2][1], /^#anywhere-local-file=/)
    assert.equal(labels[4][1], '#fixture-anchor')
    const click = async (label, button = 'left') => {
      const point = await win.webContents.executeJavaScript(`(() => {
      const node=[...document.querySelectorAll('.markdown-wrapper a')].find(a=>a.textContent===${JSON.stringify(label)});
      const r=node.getBoundingClientRect(); return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};
    })()`)
      for (const type of ['mouseMove', 'mouseDown', 'mouseUp'])
        win.webContents.sendInputEvent({ type, ...point, button, clickCount: 1 })
      await pause(160)
    }
    await win.webContents.executeJavaScript(`document.querySelector('.markdown-wrapper a').click()`)
    assert.deepEqual(
      await win.webContents.executeJavaScript('requests'),
      [],
      'scripted click never opens files'
    )
    await click('打开文件')
    await click('缺失')
    await waitFor(`document.body.innerText.includes('找不到对应文件')`)
    await click('网页', 'middle')
    await click('空')
    const requests = await win.webContents.executeJavaScript('requests')
    assert.deepEqual(requests, [pathToFileURL(file).href, missingURL, 'https://example.invalid/'])
    assert.equal(win.webContents.getURL(), origin)
    await click('锚点')
    assert.equal(win.webContents.getURL(), `${origin}#fixture-anchor`)
    assert.deepEqual(unwanted, [], 'no file or web navigation, even for empty href')
    const reloadTarget = `${origin}?reload=1`
    await win.webContents.executeJavaScript(
      `window.open('about:blank', '_blank'); window.location.assign(${JSON.stringify(reloadTarget)})`
    )
    await pause(200)
    assert.ok(
      unwanted.includes(reloadTarget),
      'same-renderer navigation reaches the main-process guard'
    )
    assert.equal(win.webContents.getURL(), `${origin}#fixture-anchor`)
    assert.equal(BrowserWindow.getAllWindows().length, 1, 'unhandled popups are rejected')
    const mockOpen = async (value) => {
      opening.push(value)
      return ''
    }
    assert.deepEqual(await openLocalFileLink(new URL(requests[0]), mockOpen), { ok: true })
    assert.deepEqual(opening, [await fs.realpath(file)])
    assert.deepEqual(await openLocalFileLink(new URL(missingURL), mockOpen), {
      ok: false,
      reason: 'local_file_not_found'
    })
    assert.deepEqual(
      await openLocalFileLink(pathToFileURL(path.join(temp, 'missing.lnk')), mockOpen),
      { ok: false, reason: 'unsupported_local_file_type' }
    )
    assert.deepEqual(
      await openLocalFileLink(new URL('file://fixture.invalid/sample.xlsx'), mockOpen),
      { ok: false, reason: 'invalid_local_file_url' }
    )
    assert.deepEqual(
      await openLocalFileLink(new URL(requests[0]), async () => 'simulated failure'),
      { ok: false, reason: 'local_file_open_failed' }
    )
    assert.deepEqual(opening, [await fs.realpath(file)])
    console.log(
      'PASS isolated Desktop ChatMessage links, unchanged renderer, and mocked system opener'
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
  if (win && !win.isDestroyed()) win.destroy()
  await server?.close()
  app.exit(code)
}
