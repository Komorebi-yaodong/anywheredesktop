// UI and model history intentionally differ only in the projection of local attachment paths.
// Keep the legacy wire/storage envelope; interpret it only when comparing message identities.
function attachmentPathToken(part) {
  if (part?.type !== 'text' || typeof part.text !== 'string' || Object.keys(part).length !== 2)
    return null
  const match =
    /^file name:([^\r\n]{1,240})\nfile content:\n(?:Local attachment path: ([^\r\n]+)|(\[Local attachment\]))\nfile end$/.exec(
      part.text
    )
  if (!match || match[0] !== part.text) return null
  const [, name, path, redacted] = match
  if (redacted) return { name, redacted: true }
  if (!/^(?:[a-z]:[\\/]|\\\\|\/(?!\/))/i.test(path)) return null
  for (let index = 0; index < path.length; index += 1) {
    const code = path.charCodeAt(index)
    if (code < 32 || code === 127) return null
  }
  return { name, redacted: false }
}

function contentParts(content) {
  return content
    .filter((part) => part && !part.isTranscript)
    .map((part) => (part.type === 'text' ? { ...part, text: part.text ?? '' } : part))
}

export function normalizeRenderableContent(content, { attachmentIndex = false } = {}) {
  if (!Array.isArray(content)) {
    const value = content ?? ''
    return value === '' ? null : value
  }
  let parts = contentParts(content)
  // This is a candidate bucket, not proof of identity. The full comparison below
  // still requires matching redacted path-only filenames and the original attachment.
  if (attachmentIndex) parts = parts.filter((part) => !attachmentPathToken(part))
  if (!parts.length) return null
  if (parts.every((part) => part.type === 'text'))
    return parts.map((part) => part.text).join('') || null
  return parts.map((part) => (part.type === 'text' ? { type: 'text', text: part.text } : part))
}

export function hasLocalAttachmentPathContext(content) {
  return (
    Array.isArray(content) && content.some((part) => attachmentPathToken(part)?.redacted === false)
  )
}

function pathCanBeHidden(part, name) {
  if (!part || attachmentPathToken(part)) return false
  if (part.type === 'input_audio') return Boolean(part.input_audio?.data)
  if (part.type === 'image_url') return Boolean(part.image_url?.url)
  if (part.type === 'file')
    return typeof part.file?.filename === 'string' && part.file.filename.slice(0, 240) === name
  return (
    part.type === 'text' &&
    typeof part.text === 'string' &&
    part.text.startsWith(`file name:${name}\nfile content:\n`) &&
    part.text.endsWith('\nfile end')
  )
}

export function matchesLocalAttachmentProjection(uiContent, canonicalContent) {
  if (!Array.isArray(uiContent) || !hasLocalAttachmentPathContext(canonicalContent)) return false
  const ui = contentParts(uiContent)
  if (!ui.length) return false
  const canonical = contentParts(canonicalContent)
  const uiKeys = ui.map((part) =>
    JSON.stringify(part.type === 'text' ? { type: 'text', text: part.text } : part)
  )
  const canonicalKeys = canonical.map((part) =>
    JSON.stringify(part.type === 'text' ? { type: 'text', text: part.text } : part)
  )
  const uiPaths = ui.map(attachmentPathToken)
  // One canonical path block can be hidden behind a matching inline attachment,
  // or shown as a redacted path-only file. Keep both alignments when necessary.
  let offsets = new Set([0])
  for (let index = 0; index < canonical.length; index += 1) {
    const token = attachmentPathToken(canonical[index])
    const isContextPath = token?.redacted === false
    const canHide = isContextPath && pathCanBeHidden(canonical[index - 1], token.name)
    const next = new Set()
    for (const offset of offsets) {
      const other = uiPaths[offset]
      if (canHide) next.add(offset)
      if (
        offset < ui.length &&
        (canonicalKeys[index] === uiKeys[offset] ||
          (isContextPath && other?.redacted === true && other.name === token.name))
      )
        next.add(offset + 1)
    }
    if (!next.size) return false
    offsets = next
  }
  return offsets.has(ui.length)
}
