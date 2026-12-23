import { isExtractedFileText } from './conversationEditableText.js'

function displayName(value, fallback) {
  return String(value || '').split(/[\\/]/).pop().trim() || fallback
}

export function draftCard(file) {
  const name = displayName(file.originalName || file.name, '附件')
  const image = !file.pathOnly && (file.type?.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|ico|svg)$/i.test(name))
  const audio = !file.pathOnly && (file.type?.startsWith('audio/') || /\.(wav|mp3|m4a|ogg|aac|flac)$/i.test(name))
  return { name, size: file.size, image: image ? file.url : '', audio: audio ? file.url : '' }
}

// Count attachments, not content parts: editing can insert or remove a prose block.
export function userAttachments(content, metadata = []) {
  const parts = Array.isArray(content) ? content : [content]
  const cards = []
  for (const part of parts) {
    const text = typeof part === 'string' ? part : part?.type === 'text' && part.text
    const meta = metadata?.[cards.length]
    let name = part?.filename || part?.name
    let image = '', audio = ''
    if (isExtractedFileText(text)) {
      name = text.slice('file name:'.length, text.indexOf('\n')).trim()
    } else if (part?.type === 'input_file' || part?.type === 'file') {
      name ||= part.file?.filename || part.file?.name || '文件'
    } else if (part?.type === 'image_url') {
      const url = part.image_url?.url || part.image_url
      if (typeof url === 'string' && /^(data:image\/|https?:\/\/|blob:|file:\/\/)/i.test(url)) image = url
      name ||= part.image_url?.filename || part.image_url?.name || `图片 ${cards.length + 1}`
    } else if (part?.type === 'input_audio') {
      const {data, format, filename} = part.input_audio || {}
      const ext = /^[a-z0-9-]+$/i.test(format || '') ? format : 'wav'
      if (data) audio = `data:audio/${ext === 'mp3' ? 'mpeg' : ext};base64,${data}`
      name ||= filename || `音频 ${cards.length + 1}.${ext}`
    } else continue
    cards.push({name: displayName(meta?.name || name, '附件'), size: meta?.size, image, audio})
  }
  return cards
}

// Reserve the end of the stem and extension; CSS trims only the head when needed.
export function filenameParts(name) {
  const dot = name.lastIndexOf('.')
  const stem = Array.from(dot > 0 ? name.slice(0, dot) : name)
  const extension = dot > 0 ? name.slice(dot) : ''
  const keep = Math.min(3, Math.floor(stem.length / 2))
  const split = stem.length - keep
  return {head: stem.slice(0, split).join(''), tail: stem.slice(split).join('') + extension}
}
