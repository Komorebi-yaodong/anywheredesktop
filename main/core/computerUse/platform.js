import fs from 'node:fs'
import path from 'node:path'

const PLATFORM_KEYS = {
  win32: { x64: 'win-x64' },
  darwin: { arm64: 'darwin-arm64' },
  linux: { x64: 'linux-x64', arm64: 'linux-arm64' }
}

export function getPlatformKey(platform = process.platform, arch = process.arch) {
  return PLATFORM_KEYS[platform]?.[arch] || ''
}

export function getAgentExecutableName(platform = process.platform) {
  return platform === 'win32' ? 'anywhere-computer-agent.exe' : 'anywhere-computer-agent'
}

export function isWaylandSession(platform = process.platform, env = process.env) {
  return platform === 'linux' && String(env?.XDG_SESSION_TYPE || '').toLowerCase() === 'wayland'
}

export function getPlatformCapabilities(platform = process.platform, env = process.env) {
  const wayland = isWaylandSession(platform, env)
  const mac = platform === 'darwin'
  const windows = platform === 'win32'
  const linux = platform === 'linux'
  return {
    platform,
    supported: windows || mac || (linux && !wayland),
    wayland,
    elementRefs: mac,
    elementActions: mac,
    openWith: windows || mac,
    observe: true,
    click: true,
    move: true,
    drag: true,
    scroll: true,
    type: true,
    key: true,
    wait: true,
    batch: true,
    zoom: true,
    warnings: [
      ...(wayland ? ['Linux Wayland 会话暂不支持，需要 X11/Xorg 会话。'] : []),
      ...(windows ? ['Windows 安全桌面、UAC 窗口和管理员窗口可能无法被普通权限进程操作。'] : []),
      ...(mac ? ['macOS 需要授予屏幕录制、辅助功能和输入监控权限。'] : []),
      ...(linux ? ['Linux 正式实现依赖 X11，使用 XTEST、XGetImage 和 AT-SPI。'] : [])
    ]
  }
}

export function resolveAgentBinary({
  platform = process.platform,
  arch = process.arch,
  resourcesPath = process.resourcesPath,
  cwd = process.cwd(),
  env = process.env,
  isPackaged = false
} = {}) {
  const platformKey = getPlatformKey(platform, arch)
  const executable = getAgentExecutableName(platform)
  const candidates = []
  const envOverride = String(env?.ANYWHERE_COMPUTER_USE_AGENT || '').trim()
  if (envOverride) candidates.push(path.resolve(envOverride))
  if (platformKey) {
    if (isPackaged && resourcesPath) {
      candidates.push(path.join(resourcesPath, 'computer-use', platformKey, executable))
    }
    candidates.push(path.join(cwd, 'resources', 'computer-use', platformKey, executable))
  }
  const seen = new Set()
  const unique = candidates.filter((candidate) => {
    const key = platform === 'win32' ? candidate.toLowerCase() : candidate
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  const foundPath =
    unique.find((candidate) => {
      try {
        return fs.statSync(candidate).isFile()
      } catch {
        return false
      }
    }) || ''
  let reason = ''
  if (!platformKey) {
    reason =
      platform === 'darwin' && arch !== 'arm64'
        ? '当前 macOS Computer Use Agent 仅提供 Apple Silicon（arm64）构建，暂不支持 Intel Mac。'
        : `不支持的平台/架构组合：${platform}/${arch}`
  } else if (!foundPath) {
    reason = `未找到 Computer Use Agent 可执行文件，期望路径：${unique.join(' 或 ') || '(无)'}`
  }
  return {
    platform,
    arch,
    platformKey,
    executable,
    candidates: unique,
    found: Boolean(foundPath),
    path: foundPath,
    expectedPath: unique[0] || '',
    reason
  }
}
