import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { getAgentExecutableName, getPlatformKey } from '../main/core/computerUse/platform.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const KALINO_REPOSITORY = process.env.KALINO_REPOSITORY || 'https://github.com/anycua/kalino.git'
const KALINO_REF = process.env.KALINO_REF || 'afac2469e93d263cccbf63827c0ead33c3c7809b'
const sourceDir = path.resolve(
  process.env.KALINO_SOURCE_DIR || path.join(root, '.tmp', 'kalino-source')
)

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    stdio: 'inherit',
    ...options
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed with exit code ${result.status}`)
  }
}

function ensureSource() {
  const hasSource =
    fs.existsSync(path.join(sourceDir, 'client')) && fs.existsSync(path.join(sourceDir, 'crates'))
  if (!hasSource) {
    fs.mkdirSync(path.dirname(sourceDir), { recursive: true })
    run('git', ['clone', '--filter=blob:none', '--no-checkout', KALINO_REPOSITORY, sourceDir])
  }
  run('git', ['-C', sourceDir, 'fetch', '--depth', '1', 'origin', KALINO_REF])
  run('git', ['-C', sourceDir, 'checkout', '--detach', 'FETCH_HEAD'])
}

function buildAgent() {
  if (process.platform === 'win32') {
    run('cargo', ['build', '--locked', '--release', '--manifest-path', 'client/win/Cargo.toml'], {
      cwd: sourceDir
    })
    return path.join(sourceDir, 'client', 'win', 'target', 'release', 'kalino-agent.exe')
  }
  if (process.platform === 'darwin') {
    run('swift', ['build', '-c', 'release', '--package-path', 'client/mac'], { cwd: sourceDir })
    return path.join(sourceDir, 'client', 'mac', '.build', 'release', 'kalino-agent')
  }
  if (process.platform === 'linux') {
    run('cargo', ['build', '--locked', '--release', '--manifest-path', 'client/linux/Cargo.toml'], {
      cwd: sourceDir
    })
    return path.join(sourceDir, 'client', 'linux', 'target', 'release', 'kalino-agent')
  }
  throw new Error(`Unsupported platform: ${process.platform}`)
}

function copyThirdPartyNotices() {
  const destination = path.join(root, 'resources', 'computer-use')
  fs.mkdirSync(destination, { recursive: true })
  for (const [sourceName, targetName] of [
    ['LICENSE', 'KALINO-LICENSE.txt'],
    ['NOTICE', 'KALINO-NOTICE.txt']
  ]) {
    const source = path.join(sourceDir, sourceName)
    if (fs.existsSync(source)) {
      fs.copyFileSync(source, path.join(destination, targetName))
    }
  }
}

function main() {
  const platformKey = getPlatformKey()
  if (!platformKey) {
    throw new Error(`Unsupported platform/arch: ${process.platform}/${process.arch}`)
  }
  ensureSource()
  const built = buildAgent()
  if (!fs.existsSync(built)) throw new Error(`Built agent not found: ${built}`)
  const destinationDir = path.join(root, 'resources', 'computer-use', platformKey)
  fs.mkdirSync(destinationDir, { recursive: true })
  const destination = path.join(destinationDir, getAgentExecutableName())
  fs.copyFileSync(built, destination)
  try {
    fs.chmodSync(destination, 0o755)
  } catch {
    // Windows 不需要 POSIX 可执行权限位。
  }
  copyThirdPartyNotices()
  const stat = fs.statSync(destination)
  console.log(
    `[computer-use] prepared ${platformKey}/${path.basename(destination)} (${stat.size} bytes)`
  )
  console.log(`[computer-use] source ${sourceDir} @ ${KALINO_REF}`)
}

main()
