import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Message links are untrusted. Allow ordinary files, not installers, scripts,
// OS shortcuts, or other types whose default association may execute a command.
const DOCUMENT_EXTENSIONS = new Set([
  '.xlsx',
  '.xls',
  '.ods',
  '.csv',
  '.tsv',
  '.doc',
  '.docx',
  '.odt',
  '.rtf',
  '.ppt',
  '.pptx',
  '.odp',
  '.pdf',
  '.txt',
  '.md',
  '.log',
  '.json',
  '.jsonl',
  '.xml',
  '.yaml',
  '.yml',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.bmp',
  '.tif',
  '.tiff',
  '.heic',
  '.ico',
  '.mp3',
  '.wav',
  '.ogg',
  '.m4a',
  '.flac',
  '.mp4',
  '.webm',
  '.mov',
  '.mkv',
  '.zip',
  '.7z',
  '.rar',
  '.tar',
  '.gz'
])

function isLocalPath(value) {
  if (!path.isAbsolute(value)) return false
  for (const character of value) {
    const code = character.charCodeAt(0)
    if (code < 32 || code === 127) return false
  }
  if (process.platform !== 'win32') return !value.startsWith('//')
  // Reject UNC/device paths and NTFS alternate data streams, including after decoding.
  return /^[a-z]:\\/i.test(value) && !value.slice(2).includes(':')
}

export async function openLocalFileLink(url, openPath) {
  let filePath
  try {
    if (url.protocol !== 'file:' || url.hostname || url.search || url.hash) {
      return { ok: false, reason: 'invalid_local_file_url' }
    }
    filePath = fileURLToPath(url)
    if (!isLocalPath(filePath)) return { ok: false, reason: 'invalid_local_file_url' }
    if (!DOCUMENT_EXTENSIONS.has(path.extname(filePath).toLowerCase())) {
      return { ok: false, reason: 'unsupported_local_file_type' }
    }
  } catch {
    return { ok: false, reason: 'invalid_local_file_url' }
  }

  try {
    const realPath = await realpath(filePath)
    if (
      !isLocalPath(realPath) ||
      !DOCUMENT_EXTENSIONS.has(path.extname(realPath).toLowerCase()) ||
      !(await stat(realPath)).isFile()
    ) {
      return { ok: false, reason: 'unsupported_local_file_type' }
    }
    const message = await openPath(realPath)
    return message === '' ? { ok: true } : { ok: false, reason: 'local_file_open_failed' }
  } catch (error) {
    return {
      ok: false,
      reason: error?.code === 'ENOENT' ? 'local_file_not_found' : 'local_file_open_failed'
    }
  }
}
