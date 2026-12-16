import http from 'node:http'
import { URL } from 'node:url'
import { BrowserWindow, shell } from 'electron'
import { runWithSignal } from './settingsRequest.js'

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000

export function loopbackRedirectUri(port) {
  return `http://127.0.0.1:${port}/callback`
}

export function determineRedirectUri(port = 0) {
  return loopbackRedirectUri(port)
}

export function parseCallbackQuery(searchParams) {
  return {
    code: searchParams.get('code') || undefined,
    state: searchParams.get('state') || undefined,
    iss: searchParams.get('iss') || undefined,
    error: searchParams.get('error') || undefined,
    error_description: searchParams.get('error_description') || undefined
  }
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function respondAndClose(_req, res, params, expectedState, callbackResolve) {
  if (params.error) {
    res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(`<h1>登录失败</h1><p>${escapeHtml(params.error)}${params.error_description ? `: ${escapeHtml(params.error_description)}` : ''}</p>`)
    callbackResolve.reject(new Error(`OAuth error: ${params.error}${params.error_description ? ` - ${params.error_description}` : ''}`))
    return
  }

  if (!params.code) {
    res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end('<h1>缺少授权码</h1>')
    callbackResolve.reject(new Error('OAuth callback missing code'))
    return
  }

  if (expectedState && params.state !== expectedState) {
    res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end('<h1>state 不匹配（拒绝）</h1>')
    callbackResolve.reject(new Error('OAuth state mismatch'))
    return
  }

  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
  res.end('<h1>登录成功，可关闭此页面返回 Anywhere Desktop。</h1>')
  callbackResolve.resolve(params)
}

export function startLoopbackCallback({ expectedState, port = 0, timeoutMs = DEFAULT_TIMEOUT_MS, signal }) {
  return new Promise((resolve, reject) => {
    let timer = null
    let callbackResolve = null
    const fetchCallbackParams = new Promise((innerResolve, innerReject) => {
      callbackResolve = {
        resolve: innerResolve,
        reject: innerReject
      }
    })

    // Discovery may still be in progress when the listener times out or is cancelled.
    fetchCallbackParams.catch(() => {})
    const server = http.createServer((req, res) => {
      try {
        const reqUrl = new URL(req.url, `http://127.0.0.1:${server.address().port}`)
        if (reqUrl.pathname !== '/callback' || req.method !== 'GET') {
          res.writeHead(404).end()
          return
        }
        const params = parseCallbackQuery(reqUrl.searchParams)
        respondAndClose(req, res, params, expectedState, callbackResolve)
      } catch (error) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(`<h1>Bad callback</h1><pre>${escapeHtml(String(error?.message || error))}</pre>`)
      }
    })

    let cleaned = false
    function cleanup() {
      if (cleaned) return
      cleaned = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
      server.close()
    }
    function fail(error) {
      cleanup()
      callbackResolve.reject(error)
      reject(error)
    }
    function cancel() {
      fail(signal.reason)
      server.closeAllConnections()
    }
    server.on('error', fail)
    if (signal?.aborted) return cancel()
    signal?.addEventListener('abort', cancel, { once: true })
    server.listen({ port, host: '127.0.0.1', signal }, () => {
      if (signal?.aborted) {
        server.close()
        return
      }
      const boundPort = server.address().port
      timer = setTimeout(() => fail(new Error('OAuth callback timed out')), timeoutMs)
      resolve({
        redirectUri: loopbackRedirectUri(boundPort),
        server,
        cleanup,
        fetchCallbackParams
      })
    })
  })
}

export function normalizeExternalAuthorizationUrl(url) {
  let parsed
  try {
    parsed = new URL(String(url))
  } catch {
    throw new Error('Invalid OAuth authorization URL')
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsafe OAuth authorization URL protocol: ${parsed.protocol}`)
  }

  return parsed.toString()
}

export async function openAuthorizationInExternal(url) {
  const normalizedUrl = normalizeExternalAuthorizationUrl(url)
  return shell.openExternal(normalizedUrl)
}

export function startBrowserWindowFallback({ authorizeUrl, redirectUri, expectedState, timeoutMs = DEFAULT_TIMEOUT_MS, signal }) {
  return new Promise((resolve, reject) => {
    const redirectBase = String(redirectUri).split('?')[0]
    let timer
    let win = null
    let settled = false

    const finish = (handler, payload) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
      if (win && !win.isDestroyed()) {
        try {
          win.destroy()
        } catch {
          // ignore close errors
        }
      }
      handler(payload)
    }

    const cancel = () => finish(reject, signal.reason)
    if (signal?.aborted) return cancel()
    signal?.addEventListener('abort', cancel, { once: true })
    timer = setTimeout(() => finish(reject, new Error('BrowserWindow OAuth callback timed out')), timeoutMs)
    try {
      const safeAuthorizeUrl = normalizeExternalAuthorizationUrl(authorizeUrl)
      win = new BrowserWindow({
        width: 900,
        height: 700,
        show: true,
        autoHideMenuBar: true,
        webPreferences: {
          sandbox: true
        }
      })

      const onNavigate = (event, url = event.url) => {
        if (!url) return
        let parsed
        try {
          parsed = new URL(url)
        } catch {
          return
        }
        const candidate = `${parsed.protocol}//${parsed.host}${parsed.pathname}`
        if (candidate !== redirectBase) return
        event.preventDefault?.()

        const params = parseCallbackQuery(parsed.searchParams)
        if (params.error) {
          finish(reject, new Error(`OAuth error: ${params.error}`))
        } else if (!params.code) {
          finish(reject, new Error('OAuth callback missing code'))
        } else if (expectedState && params.state !== expectedState) {
          finish(reject, new Error('OAuth state mismatch'))
        } else {
          finish(resolve, params)
        }
      }

      win.webContents.on('will-redirect', onNavigate)
      win.webContents.on('will-navigate', onNavigate)
      win.webContents.on('did-navigate', onNavigate)
      win.webContents.on('did-navigate-in-page', onNavigate)
      win.on('closed', () => {
        if (!settled) finish(reject, new Error('OAuth browser window closed before callback'))
      })
      win.loadURL(safeAuthorizeUrl).catch(error => finish(reject, error))
    } catch (error) {
      finish(reject, error)
    }
  })
}

export async function runAuthFlowWithFallback({ authorizeUrl, expectedState, preferredPort = 0, timeoutMs, loopback, signal }) {
  const listener = loopback || await startLoopbackCallback({ expectedState, port: preferredPort, timeoutMs, signal })
  try {
    try {
      if (signal) await runWithSignal(signal, () => openAuthorizationInExternal(authorizeUrl))
      else await openAuthorizationInExternal(authorizeUrl)
    } catch {
      // Fallback only when the OS could not launch a browser. A rejected or
      // cancelled authorization is terminal, not an invitation to log in again.
      signal?.throwIfAborted()
      return await startBrowserWindowFallback({
        authorizeUrl, redirectUri: listener.redirectUri, expectedState, timeoutMs, signal
      })
    }
    return await listener.fetchCallbackParams
  } finally {
    listener.cleanup()
  }
}
