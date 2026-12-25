import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { getAgentExecutableName, getPlatformKey } from '../main/core/computerUse/platform.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const sourceDir = path.resolve(
  process.env.COMPUTER_AGENT_SOURCE_DIR || path.join(root, 'native', 'computer-agent')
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

function buildAgent() {
  if (process.platform === 'win32') {
    run('cargo', ['build', '--release', '--manifest-path', 'client/win/Cargo.toml'], {
      cwd: sourceDir
    })
    return path.join(sourceDir, 'client', 'win', 'target', 'release', 'anywhere-computer-agent.exe')
  }
  if (process.platform === 'darwin') {
    run('swift', ['build', '-c', 'release', '--package-path', 'client/mac'], { cwd: sourceDir })
    return path.join(sourceDir, 'client', 'mac', '.build', 'release', 'anywhere-computer-agent')
  }
  if (process.platform === 'linux') {
    run('cargo', ['build', '--release', '--manifest-path', 'client/linux/Cargo.toml'], {
      cwd: sourceDir
    })
    return path.join(sourceDir, 'client', 'linux', 'target', 'release', 'anywhere-computer-agent')
  }
  throw new Error(`Unsupported platform: ${process.platform}`)
}

function copyThirdPartyLicense() {
  const destination = path.join(root, 'resources', 'computer-use')
  fs.mkdirSync(destination, { recursive: true })
  const source = path.join(sourceDir, 'LICENSE')
  if (fs.existsSync(source)) {
    fs.copyFileSync(source, path.join(destination, 'THIRD_PARTY_LICENSE.txt'))
  }
}

function main() {
  const platformKey = getPlatformKey()
  if (!platformKey) {
    throw new Error(`Unsupported platform/arch: ${process.platform}/${process.arch}`)
  }
  if (!fs.existsSync(sourceDir)) {
    throw new Error(`Computer Use Agent source not found: ${sourceDir}`)
  }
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
  copyThirdPartyLicense()
  const stat = fs.statSync(destination)
  console.log(
    `[computer-use] prepared ${platformKey}/${path.basename(destination)} (${stat.size} bytes)`
  )
}

main()
