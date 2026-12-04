// File-parser text blocks are immutable attachments when editing prose.
export function isExtractedFileText(value) {
  return (
    typeof value === 'string' &&
    /^file name:[^\r\n]+\r?\nfile content:\r?\n/i.test(value) &&
    /\r?\nfile end\s*$/i.test(value)
  )
}

function isEditableProsePart(part) {
  return (
    part?.type === 'text' &&
    typeof part.text === 'string' &&
    !part.isTranscript &&
    !isExtractedFileText(part.text)
  )
}

export function getConversationEditableText(content) {
  if (typeof content === 'string') return isExtractedFileText(content) ? '' : content
  if (Array.isArray(content))
    return content
      .filter(isEditableProsePart)
      .map((part) => part.text)
      .join('')
  return isEditableProsePart(content) ? content.text : ''
}

export function replaceConversationEditableText(content, text) {
  if (!Array.isArray(content)) {
    if (isExtractedFileText(content))
      return [
        { type: 'text', text: content },
        { type: 'text', text }
      ]
    if (content && typeof content === 'object') {
      if (!isEditableProsePart(content)) return [content, { type: 'text', text }]
      return { ...content, text }
    }
    return text
  }
  // Keep original attachment objects and their order. Replace the complete
  // editable prose, not a lossy display/Markdown reconstruction of the message.
  const result = []
  let inserted = false
  for (const part of content) {
    if (!isEditableProsePart(part)) {
      result.push(part)
      continue
    }
    if (!inserted) {
      result.push({ ...part, text })
      inserted = true
    }
  }
  // Put newly added prose before attachments on both sides. The model may
  // have an extra trailing path block that has no matching position in the UI.
  if (!inserted) result.unshift({ type: 'text', text })
  return result
}
