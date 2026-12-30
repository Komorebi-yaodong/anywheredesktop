<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { pinyin } from 'pinyin-pro'

const senderId = ref('quick')
let hasInitPayloadApplied = false
const autoUploadContextId = ref('')

const currentConfig = ref(null)
const queryText = ref('')
const selectedPromptKey = ref('')
const shouldShowSelection = ref(false)
const restoreCandidates = ref([])
const attachment = ref(createEmptyAttachment())
const inputRef = ref(null)
const gridWrapRef = ref(null)
const contentRef = ref(null)
let contentObserver

const appendTargets = ref([])
const localConversations = ref([])
let conversationRequest = 0
let pendingConversationList = null
let manualSelection = false
const quickMode = ref('default')
const isAppendOnlyMode = computed(() => quickMode.value === 'append-only')

function syncQuickHeight() {
  if (isAppendOnlyMode.value || !contentRef.value || !currentConfig.value) return
  window.api.setQuickContentHeight?.(contentRef.value.getBoundingClientRect().height)
}

function createEmptyAttachment() {
  return {
    type: 'none',
    rawText: '',
    imageDataUrl: '',
    imageDataUrls: [],
    filePaths: [],
    previewLabel: ''
  }
}

function getErrorMessage(error, fallback = '操作失败') {
  if (!error) return fallback
  if (typeof error === 'string') return error
  if (typeof error?.message === 'string' && error.message) return error.message
  return fallback
}

function normalizeRegex(regexText = '') {
  const input = String(regexText || '').trim()
  if (!input) return null
  const match = input.match(/^\/(.*)\/([a-z]*)$/i)
  if (!match) return null
  try {
    return new RegExp(match[1], match[2])
  } catch {
    return null
  }
}

function normalizePromptType(type = '') {
  if (type === 'general') return 'general'
  if (type === 'over') return 'over'
  if (type === 'img') return 'img'
  if (type === 'files') return 'files'
  return 'general'
}

function getPromptIcon(prompt) {
  return typeof prompt?.icon === 'string' && prompt.icon ? prompt.icon : ''
}

function getPinyinProfile(text = '') {
  const source = String(text || '').trim()
  if (!source) {
    return {
      full: '',
      initials: '',
      compact: ''
    }
  }

  const normalized = source.toLowerCase()
  try {
    const full = pinyin(source, { toneType: 'none', type: 'array' })
      .map((item) => String(item || '').trim().toLowerCase())
      .filter(Boolean)
    const initials = full.map((item) => item[0] || '').join('')
    return {
      full: full.join(' '),
      initials,
      compact: full.join('')
    }
  } catch {
    const asciiWords = normalized.split(/[^a-z0-9]+/).filter(Boolean)
    return {
      full: asciiWords.join(' '),
      initials: asciiWords.map((item) => item[0] || '').join(''),
      compact: asciiWords.join('')
    }
  }
}

function buildPromptSearchProfile(prompt) {
  const name = String(prompt?.key || '')
  const lowerName = name.toLowerCase()
  const pinyinProfile = getPinyinProfile(name)

  return {
    lowerName,
    pinyinFull: pinyinProfile.full,
    pinyinInitials: pinyinProfile.initials,
    pinyinCompact: pinyinProfile.compact
  }
}

function getNameMatchScore(searchProfile, query = '', queryPinyin = { compact: '' }) {
  if (!query) return 0
  if (searchProfile.lowerName === query) return 3200
  if (searchProfile.lowerName.startsWith(query)) return 2800
  if (searchProfile.lowerName.includes(query)) return 2700
  if (searchProfile.pinyinInitials && searchProfile.pinyinInitials === query) return 2600
  if (searchProfile.pinyinInitials && searchProfile.pinyinInitials.startsWith(query)) return 2400
  if (searchProfile.pinyinCompact && searchProfile.pinyinCompact.startsWith(query)) return 2200
  if (queryPinyin.compact && searchProfile.pinyinCompact && searchProfile.pinyinCompact.startsWith(queryPinyin.compact)) return 2100
  if (searchProfile.pinyinFull && searchProfile.pinyinFull.includes(query)) return 1600
  return 0
}

function isPromptNameLookupQuery(prompt, rawQuery = '') {
  const normalizedRawQuery = String(rawQuery || '').trim()
  const query = normalizedRawQuery.toLowerCase()
  if (!query) return false

  const searchProfile = buildPromptSearchProfile(prompt)
  if (searchProfile.lowerName === query) return true
  if (searchProfile.lowerName.startsWith(query)) return true
  if (searchProfile.pinyinInitials && searchProfile.pinyinInitials === query) return true
  if (searchProfile.pinyinInitials && searchProfile.pinyinInitials.startsWith(query)) return true
  if (searchProfile.pinyinCompact && searchProfile.pinyinCompact === query) return true
  if (searchProfile.pinyinCompact && searchProfile.pinyinCompact.startsWith(query)) return true

  const normalizedPinyinFull = String(searchProfile.pinyinFull || '').replace(/\s+/g, '')
  const normalizedQueryNoSpaces = query.replace(/\s+/g, '')
  if (normalizedPinyinFull && normalizedQueryNoSpaces && normalizedPinyinFull.startsWith(normalizedQueryNoSpaces)) {
    return true
  }

  return false
}

function classifyTextAttachment(text = '') {
  const normalized = String(text || '')
  const trimmed = normalized.trim()
  if (!trimmed) return 'none'
  return /\r?\n/.test(trimmed) ? 'multiline-text' : 'singleline-text'
}

function getAttachmentPreviewLabel(next = createEmptyAttachment()) {
  if (next.type === 'files') {
    const first = next.previewLabel || next.filePaths[0]?.split(/[/\\]/).pop() || ''
    if (!first) return '文件'
    return first
  }

  if (next.type === 'img') {
    return '图片'
  }

  if (next.type === 'multiline-text' || next.type === 'text') {
    return String(next.rawText || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 60)
  }

  return ''
}

function clearAttachment() {
  attachment.value = createEmptyAttachment()
  restoreCandidates.value = []
}

async function discardAutoUploadedContentIfNeeded() {
  if (!autoUploadContextId.value) return
  const contextId = autoUploadContextId.value
  autoUploadContextId.value = ''
  try {
    await window.api.markShortcutPayloadDiscarded?.(contextId)
  } catch {
    // ignore discard reporting failure
  }
}

function resetAutoUploadContext() {
  autoUploadContextId.value = ''
}

async function clearQuickContent(options = {}) {
  if (options?.discardAutoUpload) {
    await discardAutoUploadedContentIfNeeded()
  } else {
    resetAutoUploadContext()
  }
  queryText.value = ''
  clearAttachment()
  shouldShowSelection.value = false
}

function setAttachment(next = {}) {
  attachment.value = {
    type: next.type || 'none',
    rawText: typeof next.rawText === 'string' ? next.rawText : '',
    imageDataUrl: typeof next.imageDataUrl === 'string' ? next.imageDataUrl : '',
    imageDataUrls: Array.isArray(next.imageDataUrls) ? next.imageDataUrls : [],
    filePaths: Array.isArray(next.filePaths) ? next.filePaths : [],
    previewLabel: typeof next.previewLabel === 'string' ? next.previewLabel : ''
  }
}

function focusInputToEnd() {
  nextTick(() => {
    const element = inputRef.value
    if (!element) return
    element.focus()
    const length = element.value?.length || 0
    try {
      element.setSelectionRange(length, length)
    } catch {
      // ignore unsupported selection API
    }
  })
}

function isPromptTextCompatible(prompt, rawText = '') {
  const promptType = normalizePromptType(prompt?.type)
  if (promptType === 'general') return true
  if (promptType !== 'over') return false

  const regex = normalizeRegex(prompt?.matchRegex)
  if (!regex) return true
  return regex.test(String(rawText || ''))
}

function isSvgFilePath(filePath = '') {
  return String(filePath || '').trim().toLowerCase().endsWith('.svg')
}

function isImageFilePath(filePath = '') {
  const normalized = String(filePath || '').trim().toLowerCase()
  if (!normalized) return false
  return ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'].some((ext) => normalized.endsWith(ext))
}

function classifyAttachmentInput(nextAttachment = createEmptyAttachment()) {
  if (nextAttachment.type === 'img' && nextAttachment.imageDataUrl) {
    return { kind: 'attachment-image', hasAttachment: true }
  }

  if (nextAttachment.type === 'image-files' && nextAttachment.imageDataUrls.length > 0) {
    return { kind: 'attachment-image', hasAttachment: true }
  }

  if (nextAttachment.type === 'files' && nextAttachment.filePaths.length > 0) {
    const allImageFiles = nextAttachment.filePaths.every((filePath) => isImageFilePath(filePath))
    return {
      kind: allImageFiles ? 'attachment-image' : 'attachment-file',
      hasAttachment: true,
      allImageFiles
    }
  }

  if (nextAttachment.type === 'multiline-text' && nextAttachment.rawText.trim()) {
    return { kind: 'attachment-text', hasAttachment: true }
  }

  if (nextAttachment.type === 'text' && nextAttachment.rawText.trim()) {
    return { kind: 'plain-text', hasAttachment: false }
  }

  return { kind: 'plain-text', hasAttachment: false }
}

async function filterSupportedFilePaths(paths = []) {
  const normalizedPaths = Array.isArray(paths) ? paths.filter(Boolean) : []
  if (!normalizedPaths.length) {
    return []
  }

  const supportedPaths = []
  for (const filePath of normalizedPaths) {
    const fileName = filePath.split(/[/\\]/).pop() || filePath
    try {
      const probe = await window.api.probeFilePathSupport?.(filePath)
      if (probe?.supported === false) {
        if (probe?.reason !== 'is_directory') {
          ElMessage.warning(`不支持的文件类型: ${fileName}`)
        }
        continue
      }
      supportedPaths.push(filePath)
    } catch {
      supportedPaths.push(filePath)
    }
  }

  return supportedPaths
}


async function inspectSessionCandidates(paths = []) {
  const candidates = []
  for (const filePath of paths) {
    if (!String(filePath).toLowerCase().endsWith('.json')) continue
    try {
      const content = await window.api.readLocalFile(filePath, { encoding: 'utf8' })
      const text = typeof content === 'string' ? content : content?.content || ''
      const json = JSON.parse(text)
      if (json && json.anywhere_history === true) {
        candidates.push({
          filePath,
          fileName: filePath.split(/[/\\]/).pop() || filePath,
          code: json.CODE || 'AI',
          raw: text
        })
      }
    } catch {
      // ignore invalid json
    }
  }
  restoreCandidates.value = candidates
}

const allPrompts = computed(() => {
  const prompts = currentConfig.value?.prompts || {}
  return Object.entries(prompts)
    .filter(([, prompt]) => prompt && prompt.enable !== false)
    .map(([key, prompt]) => ({ key, ...prompt }))
})

const runtimeMode = computed(() => {
  if (attachment.value.type === 'img') return 'img'
  if (attachment.value.type === 'files') return 'files'
  if (attachment.value.type === 'multiline-text') return 'multiline-text'
  if (attachment.value.type === 'text') return 'text'
  return 'singleline-text'
})

const hasAttachment = computed(() => attachment.value.type !== 'none')
const attachmentPreviewLabel = computed(() => getAttachmentPreviewLabel(attachment.value))

function getQuickAssistantWeight(promptKey = '') {
  const usage = currentConfig.value?.desktop?.quickAssistantUsage
  const activeDates = Array.isArray(usage?.activeDates) ? usage.activeDates.slice(-7) : []
  const counts = usage?.prompts?.[promptKey] || {}
  return activeDates.reduce((total, dateKey, index) => {
    const daysSinceLatestUse = activeDates.length - 1 - index
    return total + (Math.max(0, Number(counts?.[dateKey]) || 0) * ((7 - daysSinceLatestUse) / 7))
  }, 0)
}

async function recordQuickAssistantUsage(promptKey = '') {
  const result = await window.api.recordQuickAssistantUsage?.(promptKey)
  if (result?.usage && currentConfig.value) {
    currentConfig.value = {
      ...currentConfig.value,
      desktop: {
        ...(currentConfig.value.desktop || {}),
        quickAssistantUsage: result.usage
      }
    }
  }
}

function conversationTime(timestamp) {
  if (!timestamp) return ''
  const date = new Date(timestamp)
  const today = new Date()
  const pad = value => String(value).padStart(2, '0')
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  if (date.toDateString() === today.toDateString()) return time
  const day = `${pad(date.getMonth() + 1)}/${pad(date.getDate())}`
  return date.getFullYear() === today.getFullYear() ? `${day} ${time}` : `${date.getFullYear()}/${day}`
}

async function refreshQuickConversations() {
  const request = ++conversationRequest
  localConversations.value = []
  if (isAppendOnlyMode.value) return
  try {
    const rows = await window.api.listQuickConversations()
    if (request !== conversationRequest || !Array.isArray(rows)) return
    localConversations.value = rows.map(({ conversationId, title, agentCode, lastMessageAt }) => ({
      key: `\u0000chat:${conversationId}`,
      conversationId,
      title,
      agentCode,
      agentName: !agentCode || agentCode === '__DEFAULT__' ? '默认智能体' : agentCode,
      timestamp: Date.parse(lastMessageAt) || 0
    })).sort((a, b) => b.timestamp - a.timestamp)
  } catch {
    // A missing or unavailable local index must not block the Agent launcher.
  }
}

// Cache phonetic titles only for the current invocation, not on every keystroke.
const conversationProfiles = computed(() => localConversations.value.map(chat => ({
  chat, profile: buildPromptSearchProfile({ key: chat.title })
})))

const candidateSections = computed(() => {
  const prompts = allPrompts.value
  const rawQuery = queryText.value.trim()
  const query = rawQuery.toLowerCase()
  const queryPinyin = getPinyinProfile(rawQuery)
  const hasQuery = Boolean(query)
  const attachmentInput = classifyAttachmentInput(attachment.value)

  const sorter = (a, b) => b.score - a.score || (b.timestamp || 0) - (a.timestamp || 0) ||
    b.weight - a.weight || a.key.localeCompare(b.key, 'zh-CN')
  const recommendations = []
  const nameMatches = []

  const getTypePriorityScore = (prompt, promptType) => {
    if (attachmentInput.kind === 'attachment-image') {
      if (promptType === 'img') return 3200
      if (promptType === 'files') return 2400
      if (promptType === 'general') return 1600
      return 0
    }

    if (attachmentInput.kind === 'attachment-file') {
      if (promptType === 'files') return 3200
      if (promptType === 'general') return 1600
      return 0
    }

    if (attachmentInput.kind === 'attachment-text') {
      if (promptType === 'over' && isPromptTextCompatible(prompt, attachment.value.rawText)) return 3200
      if (promptType === 'general') return 1600
      return 0
    }

    if (promptType === 'over') {
      if (!rawQuery) return 1800
      let score = 1800
      if (isPromptTextCompatible(prompt, rawQuery)) {
        score += prompt?.matchRegex ? 900 : 400
      }
      return score
    }

    if (promptType === 'general' || promptType === 'img') {
      return 1200
    }

    return 0
  }

  for (const prompt of prompts) {
    const promptType = normalizePromptType(prompt.type)
    const searchProfile = buildPromptSearchProfile(prompt)
    const nameScore = getNameMatchScore(searchProfile, query, queryPinyin)
    const item = {
      ...prompt,
      iconUrl: getPromptIcon(prompt),
      weight: getQuickAssistantWeight(prompt.key),
      score: 0
    }

    const typeScore = getTypePriorityScore(prompt, promptType)
    if (attachmentInput.hasAttachment && typeScore <= 0) continue

    if (nameScore > 0) {
      item.score = 6000 + nameScore
      nameMatches.push(item)
    } else if (typeScore > 0) {
      item.score = typeScore
      recommendations.push(item)
    }
  }

  if (!hasAttachment.value && !isAppendOnlyMode.value) {
    if (hasQuery) {
      for (const { chat, profile } of conversationProfiles.value) {
        const match = getNameMatchScore(profile, query, queryPinyin)
        if (match) nameMatches.push({ ...chat, score: 6000 + match, weight: 0 })
      }
    } else {
      for (const chat of localConversations.value.slice(0, 8)) {
        recommendations.push({ ...chat, score: 0, weight: 0 })
      }
    }
  }

  // Do not fill a short match list with unrelated Agents. Keep free-text dispatch
  // when the input is a question rather than an Agent or conversation name.
  const sections = nameMatches.length > 0 || (hasQuery && attachmentInput.hasAttachment)
    ? nameMatches.sort(sorter)
    : recommendations.sort(sorter)

  const deduped = []
  const seen = new Set()
  for (const item of sections) {
    if (seen.has(item.key)) continue
    seen.add(item.key)
    deduped.push(item)
  }

  return deduped
})

// Keep the best overall match for Enter, but navigate in visual order.
const agentResults = computed(() => candidateSections.value.filter(item => !item.conversationId))
const conversationResults = computed(() => candidateSections.value
  .filter(item => item.conversationId)
  .map(chat => ({ ...chat, iconUrl: getPromptIcon(currentConfig.value?.prompts?.[chat.agentCode]) })))

const selectedPrompt = computed(() => {
  return candidateSections.value.find((item) => item.key === selectedPromptKey.value) || candidateSections.value[0] || null
})

function resetResultScroll() {
  nextTick(() => {
    gridWrapRef.value?.querySelectorAll('.grid-wrap').forEach(grid => { grid.scrollTop = 0 })
  })
}

function revealSelection() {
  nextTick(() => gridWrapRef.value?.querySelector('.active')?.scrollIntoView({ block: 'nearest' }))
}

watch([queryText, attachment, quickMode], () => { manualSelection = false }, { flush: 'sync' })

watch(
  candidateSections,
  (list = []) => {
    if (isAppendOnlyMode.value) return

    if (!Array.isArray(list) || list.length === 0) {
      selectedPromptKey.value = ''
      shouldShowSelection.value = false
      return
    }

    // A late index response must not override keyboard navigation or an explicit shortcut.
    if (manualSelection && list.some(item => item.key === selectedPromptKey.value)) {
      revealSelection()
      return
    }
    manualSelection = false
    resetResultScroll()
    // Input changes may reorder candidates while the old selection is still present.
    selectedPromptKey.value = list[0].key

    shouldShowSelection.value = true
  },
  { immediate: true, flush: 'sync' }
)

function movePromptSelection(direction) {
  const rows = []
  for (const [items, selector] of [[agentResults.value, '.agent-grid'], [conversationResults.value, '.conversation-grid']]) {
    if (!items.length) continue
    const grid = gridWrapRef.value?.querySelector(selector)
    const columns = grid ? window.getComputedStyle(grid).gridTemplateColumns.split(/\s+/).length : 1
    for (let i = 0; i < items.length; i += columns) {
      rows.push({ columns, items: items.slice(i, i + columns) })
    }
  }
  if (!rows.length) return
  let row = rows.findIndex(line => line.items.some(item => item.key === selectedPromptKey.value))
  if (row < 0) row = 0
  let col = Math.max(0, rows[row].items.findIndex(item => item.key === selectedPromptKey.value))
  const previous = (row + rows.length - 1) % rows.length
  const next = (row + 1) % rows.length
  if (direction === 'up' || direction === 'down') {
    // One wide conversation card spans two narrower Agent columns.
    const position = col / rows[row].columns
    row = direction === 'up' ? previous : next
    col = Math.min(Math.floor(position * rows[row].columns), rows[row].items.length - 1)
  } else if (direction === 'left') {
    if (col === 0) {
      row = previous
      col = rows[row].items.length
    }
    col--
  } else if (direction === 'right') {
    col++
    if (col === rows[row].items.length) {
      row = next
      col = 0
    }
  }
  manualSelection = true
  selectedPromptKey.value = rows[row].items[col].key
  shouldShowSelection.value = true
  revealSelection()
}

function resolveQuickDispatchPayload(prompt = null) {
  const payload = {}
  const trimmedQueryText = queryText.value.trim()
  if (autoUploadContextId.value) {
    payload.contextId = autoUploadContextId.value
  }

  if (attachment.value.type === 'img' && attachment.value.imageDataUrl) {
    payload.type = 'img'
    payload.payload = attachment.value.imageDataUrl
    if (trimmedQueryText) payload.userText = trimmedQueryText
    return payload
  }

  if (attachment.value.type === 'image-files' && attachment.value.imageDataUrls.length > 0) {
    payload.type = 'files'
    payload.payload = attachment.value.imageDataUrls.map((dataUrl, index) => ({
      name: `clipboard-image-${index + 1}.png`,
      dataUrl
    }))
    if (trimmedQueryText) payload.userText = trimmedQueryText
    return payload
  }

  if (attachment.value.type === 'files' && attachment.value.filePaths.length > 0) {
    payload.type = 'files'
    payload.payload = attachment.value.filePaths.map((filePath) => ({ path: filePath }))
    if (trimmedQueryText) payload.userText = trimmedQueryText
    return payload
  }

  if (attachment.value.type === 'multiline-text' && attachment.value.rawText.trim()) {
    payload.type = 'multiline-text'
    payload.payload = attachment.value.rawText
    return payload
  }

  if (attachment.value.type === 'text' && attachment.value.rawText.trim()) {
    payload.type = 'over'
    payload.payload = attachment.value.rawText.trim()
    return payload
  }

  if (trimmedQueryText) {
    if (attachment.value.type === 'none' && isPromptNameLookupQuery(prompt, trimmedQueryText)) {
      payload.type = 'empty'
      payload.payload = ''
      return payload
    }

    payload.type = 'over'
    payload.payload = trimmedQueryText
    return payload
  }

  payload.type = 'empty'
  payload.payload = ''
  return payload
}

function resolveQuickOpenPayload(prompt) {
  if (!prompt) return null
  return {
    code: prompt.key,
    ...resolveQuickDispatchPayload(prompt)
  }
}

function isRasterImageDataUrl(value = '') {
  return /^data:image\/(png|jpe?g|webp|gif|bmp);base64,/i.test(String(value || '').trim())
}

function isPngDataUrl(value = '') {
  return /^data:image\/png;base64,/i.test(String(value || '').trim())
}

async function normalizeImageDataUrlToPng(dataUrl = '') {
  const normalized = String(dataUrl || '').trim()
  if (!isRasterImageDataUrl(normalized)) return ''
  if (isPngDataUrl(normalized)) return normalized

  return new Promise((resolve) => {
    const image = new Image()
    image.onload = () => {
      try {
        const canvas = document.createElement('canvas')
        canvas.width = image.naturalWidth || image.width
        canvas.height = image.naturalHeight || image.height
        const ctx = canvas.getContext('2d')
        if (!ctx || canvas.width <= 0 || canvas.height <= 0) {
          resolve('')
          return
        }
        ctx.drawImage(image, 0, 0)
        resolve(canvas.toDataURL('image/png'))
      } catch {
        resolve('')
      }
    }
    image.onerror = () => resolve('')
    image.src = normalized
  })
}

async function resolveExistingImagePayloadAsPng(payload = null) {
  if (!payload || payload.type !== 'img') return null
  const pngDataUrl = await normalizeImageDataUrlToPng(payload.payload)
  if (!pngDataUrl) return null
  return {
    ...payload,
    type: 'img',
    payload: pngDataUrl
  }
}


async function hideQuick() {
  try {
    await window.api.closeWindow('quick')
  } catch {
    // ignore fire-and-forget close
  }
}

let pendingActions = 0
async function openPrompt(prompt) {
  if (!prompt || (prompt.conversationId && pendingActions)) return
  pendingActions++
  try {
    if (prompt.conversationId) {
      await window.api.openQuickConversation(prompt.conversationId)
      await hideQuick()
      return
    }
    const payload = resolveQuickOpenPayload(prompt)
    const promptType = normalizePromptType(prompt.type)
    const showMode = prompt.showMode === 'fastinput' ? 'fast' : 'window'

    if (promptType === 'img') {
      const existingImagePayload = await resolveExistingImagePayloadAsPng(payload)
      if (existingImagePayload) {
        await window.api.openWindow(showMode, existingImagePayload)
        await recordQuickAssistantUsage(prompt.key)
        await hideQuick()
        return
      }

      await hideQuick()
      await window.api.startScreenshotPrompt?.({
        code: prompt.key,
        promptKey: prompt.key,
        showMode,
        userText: queryText.value.trim(),
        triggerMode: 'quick-screenshot',
        source: 'quick-img-helper',
        quickHiddenAt: Date.now()
      })
      await recordQuickAssistantUsage(prompt.key)
      return
    }

    await window.api.openWindow(showMode, payload)
    await recordQuickAssistantUsage(prompt.key)
    await hideQuick()
  } catch (error) {
    ElMessage.error(prompt.conversationId ? '无法打开此会话，请刷新后重试' : getErrorMessage(error))
  } finally {
    pendingActions--
  }
}


const canAppendPayload = computed(() => resolveQuickDispatchPayload().type !== 'empty')


async function refreshAppendTargets() {
  try {
    const targets = await window.api.listAppendTargets?.()
    appendTargets.value = Array.isArray(targets)
      ? targets.sort((a, b) => {
          if (Boolean(a?.visible) !== Boolean(b?.visible)) {
            return a?.visible ? -1 : 1
          }
          const promptCodeCompare = String(a?.promptCode || '').localeCompare(String(b?.promptCode || ''), 'zh-CN')
          if (promptCodeCompare !== 0) return promptCodeCompare
          return (Number(a?.promptOrdinal || 0) - Number(b?.promptOrdinal || 0)) || String(a?.displayName || '').localeCompare(String(b?.displayName || ''), 'zh-CN')
        })
      : []
  } catch {
    appendTargets.value = []
  }
}

async function appendToTarget(target) {
  if (!target?.id) return

  const payload = resolveQuickDispatchPayload()
  if (!payload || payload.type === 'empty') {
    ElMessage.warning('当前没有可发送的追问内容')
    return
  }

  try {
    await window.api.appendToWindow?.(target.id, payload)
    await hideQuick()
  } catch (error) {
    ElMessage.error(getErrorMessage(error, '发送追问失败'))
  }
}

async function appendToDefaultTarget() {
  if (!isAppendOnlyMode.value) return false

  if (!appendTargets.value.length) {
    await refreshAppendTargets()
  }

  const target = appendTargets.value.find((item) => item?.visible) || appendTargets.value[0]
  if (!target?.id) {
    ElMessage.warning('暂无可追问的目标窗口')
    return true
  }

  await appendToTarget(target)
  return true
}

async function restoreSession(candidate) {
  try {
    await window.api.openWindow('window', {
      code: candidate.code,
      type: 'over',
      payload: candidate.raw,
      filename: candidate.fileName
    })
  } catch (error) {
    ElMessage.error(getErrorMessage(error, '恢复对话失败'))
  }
}

function updateFromTextInput(text = '', forceOverride = false) {
  const normalizedText = String(text || '')
  const trimmed = normalizedText.trim()
  const textKind = classifyTextAttachment(normalizedText)

  if (!trimmed) {
    if (forceOverride) {
      void clearQuickContent()
    }
    return
  }

  if (forceOverride) {
    const preservedText = textKind === 'multiline-text' ? normalizedText : trimmed
    setAttachment({
      type: textKind === 'multiline-text' ? 'multiline-text' : 'text',
      rawText: preservedText,
      previewLabel: trimmed
    })
    queryText.value = ''
    focusInputToEnd()
    return
  }

  queryText.value = trimmed
}

async function handleClipboardPayload(result = {}, forceOverride = false) {
  restoreCandidates.value = []
  const nextFilePaths = Array.isArray(result?.filePaths) ? result.filePaths : []
  const nextImage = typeof result?.imageDataUrl === 'string' ? result.imageDataUrl : ''
  const nextText = typeof result?.text === 'string' ? result.text : ''

  if (nextFilePaths.length > 0) {
    await applyFileAttachment(nextFilePaths)
    if (nextText.trim()) {
      queryText.value = nextText.trim()
    }
    resetAutoUploadContext()
    return
  }

  if (nextImage) {
    applyImageAttachment(nextImage)
    resetAutoUploadContext()
    return
  }

  if (nextText.trim()) {
    updateFromTextInput(nextText, true)
    resetAutoUploadContext()
    return
  }

  if (forceOverride) {
    clearQuickContent()
  }
}

function applyRuntimeConfig(config = null) {
  // A hidden quick bar needs only search/display metadata, not scripts, prompts or provider data.
  const entries = Object.entries(config?.prompts || {}).filter(([, item]) => item && item.enable !== false)
  currentConfig.value = {
    isDarkMode: config?.isDarkMode,
    desktop: { quickAssistantUsage: config?.desktop?.quickAssistantUsage },
    prompts: Object.fromEntries(entries.map(([key, { type, matchRegex, icon, showMode }]) => [
      key, { type, matchRegex, icon, showMode }
    ]))
  }
  document.documentElement.classList.toggle('dark', Boolean(currentConfig.value?.isDarkMode))
}


async function refreshFromClipboard(forceOverride = false) {
  if (forceOverride && hasInitPayloadApplied) {
    return
  }

  try {
    const result = await window.api.readClipboardPayload()
    await handleClipboardPayload(result, forceOverride)
  } catch (error) {
    ElMessage.error(getErrorMessage(error, '读取剪贴板失败'))
  }
}

function applyImageAttachment(dataUrl = '') {
  const normalizedDataUrl = String(dataUrl || '')
  if (normalizedDataUrl.startsWith('data:image/svg+xml')) {
    setAttachment({
      type: 'files',
      filePaths: ['clipboard.svg'],
      previewLabel: 'clipboard.svg'
    })
    restoreCandidates.value = []
    return
  }

  setAttachment({
    type: 'img',
    imageDataUrl: normalizedDataUrl,
    previewLabel: '图片'
  })
  restoreCandidates.value = []
  focusInputToEnd()
}

async function applyFileAttachment(paths = [], previewLabel = '') {
  const normalizedPaths = Array.isArray(paths) ? paths.filter(Boolean) : []
  if (!normalizedPaths.length) return

  const supportedPaths = await filterSupportedFilePaths(normalizedPaths)
  if (!supportedPaths.length) {
    clearAttachment()
    return
  }

  const allImageFiles = supportedPaths.every((filePath) => isImageFilePath(filePath))

  setAttachment({
    type: 'files',
    filePaths: supportedPaths,
    previewLabel: previewLabel || supportedPaths[0]?.split(/[/\\]/).pop() || ''
  })
  queryText.value = ''
  if (!allImageFiles) {
    await inspectSessionCandidates(supportedPaths)
  } else {
    restoreCandidates.value = []
  }
  focusInputToEnd()
}

async function handlePaste(event) {
  const clipboardData = event.clipboardData
  if (!clipboardData) return

  const items = Array.from(clipboardData.items || [])
  const fileItems = items.filter((item) => item.kind === 'file')
  if (fileItems.length > 0) {
    event.preventDefault()

    const imageDataUrls = []
    const filePaths = []

    for (const item of fileItems) {
      const file = item.getAsFile()
      if (!file) continue

      if (file.type.startsWith('image/') && file.type !== 'image/svg+xml') {
        const dataUrl = await new Promise((resolve, reject) => {
          const reader = new FileReader()
          reader.onload = () => resolve(String(reader.result || ''))
          reader.onerror = () => reject(new Error('读取图片失败'))
          reader.readAsDataURL(file)
        }).catch(() => '')
        if (dataUrl) imageDataUrls.push(dataUrl)
        continue
      }

      const filePath = window.api.getDroppedFilePath?.(file)
      if (filePath) filePaths.push(filePath)
    }

    if (filePaths.length > 0) {
      await applyFileAttachment(filePaths, filePaths[0]?.split(/[/\\]/).pop() || '')
      return
    }

    if (imageDataUrls.length === 1) {
      applyImageAttachment(imageDataUrls[0])
      return
    }

    if (imageDataUrls.length > 1) {
      setAttachment({
        type: 'image-files',
        imageDataUrls,
        previewLabel: `图片 ${imageDataUrls.length}`
      })
      restoreCandidates.value = []
      focusInputToEnd()
      return
    }
  }

  const pastedText = clipboardData.getData('text')
  if (!pastedText) return
  if (/\r?\n/.test(pastedText)) {
    event.preventDefault()
    updateFromTextInput(pastedText, true)
    return
  }

  clearAttachment()
}

function handleKeydown(event) {
  if (event.isComposing) return

  if (['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'].includes(event.key)) {
    event.preventDefault()
    const directionMap = {
      ArrowDown: 'down',
      ArrowUp: 'up',
      ArrowLeft: 'left',
      ArrowRight: 'right'
    }
    movePromptSelection(directionMap[event.key])
    return
  }

  if (event.key === 'Enter') {
    event.preventDefault()
    if (isAppendOnlyMode.value) {
      void appendToDefaultTarget()
      return
    }
    if (restoreCandidates.value.length > 0 && !queryText.value.trim() && attachment.value.type === 'files') {
      restoreSession(restoreCandidates.value[0])
      return
    }
    if (event.repeat) return
    if (pendingConversationList && queryText.value.trim() && !hasAttachment.value && !manualSelection) {
      const request = conversationRequest
      const query = queryText.value
      pendingConversationList.then(() => {
        if (request === conversationRequest && query === queryText.value && !hasAttachment.value &&
            !manualSelection && document.hasFocus()) openPrompt(selectedPrompt.value)
      })
    } else {
      openPrompt(selectedPrompt.value)
    }
    return
  }

  if (event.key === 'Backspace' && !queryText.value && hasAttachment.value) {
    event.preventDefault()
    void clearQuickContent({ discardAutoUpload: true })
    return
  }

  if (event.key === 'Escape') {
    event.preventDefault()
    if (queryText.value.trim() || hasAttachment.value) {
      void clearQuickContent({ discardAutoUpload: true })
      shouldShowSelection.value = false
      focusInputToEnd()
      return
    }
    hideQuick()
  }
}

function handleGlobalKeydown(event) {
  const active = document.activeElement
  const isInputActive = active === inputRef.value || active === document.body || active === document.documentElement
  if (!isInputActive) return

  if (event.key === 'Backspace' && !queryText.value && hasAttachment.value) {
    event.preventDefault()
    event.stopPropagation()
    void clearQuickContent({ discardAutoUpload: true })
    return
  }

  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    if (queryText.value.trim() || hasAttachment.value) {
      void clearQuickContent({ discardAutoUpload: true })
      shouldShowSelection.value = false
      focusInputToEnd()
      return
    }
    hideQuick()
  }
}




onMounted(async () => {
  window.addEventListener('keydown', handleGlobalKeydown, true)
  contentObserver = new ResizeObserver(syncQuickHeight)
  contentObserver.observe(contentRef.value, { box: 'border-box' })

  window.api?.onIdleCheck?.(() => !pendingActions && !queryText.value && !hasAttachment.value &&
    !restoreCandidates.value.length && !autoUploadContextId.value)
  window.api?.onConfigUpdated?.((newConfig) => {
    applyRuntimeConfig(newConfig || {})
  })

  window.api?.onWindowInit?.((data) => {
    refreshAppendTargets().catch(() => {})

    hasInitPayloadApplied = false
    if (typeof data?.senderId === 'string' && data.senderId) {
      senderId.value = data.senderId
    }

    if (typeof data?.triggerMode === 'string' && data.triggerMode) {
      quickMode.value = data.triggerMode
    } else {
      quickMode.value = 'default'
    }

    if (typeof data?.contextId === 'string' && data.contextId) {
      autoUploadContextId.value = data.contextId
    } else {
      resetAutoUploadContext()
    }

    if (data?.type === 'files' && Array.isArray(data.payload)) {
      const paths = data.payload.map((item) => item?.path).filter(Boolean)
      applyFileAttachment(paths)
      hasInitPayloadApplied = paths.length > 0
    } else if (data?.type === 'img' && typeof data.payload === 'string') {
      applyImageAttachment(data.payload)
      hasInitPayloadApplied = Boolean(data.payload)
    } else if ((data?.type === 'over' || data?.type === 'multiline-text') && typeof data.payload === 'string') {
      updateFromTextInput(data.payload, true)
      hasInitPayloadApplied = Boolean(data.payload.trim())
    } else if (data?.type === 'empty') {
      void clearQuickContent()
      shouldShowSelection.value = false
      focusInputToEnd()
    }

    if (typeof data?.userText === 'string' && data.userText.trim()) {
      queryText.value = data.userText.trim()
    }

    manualSelection = false
    const request = refreshQuickConversations()
    pendingConversationList = request
    request.finally(() => {
      if (pendingConversationList === request) pendingConversationList = null
    })
    resetResultScroll()
    if (data?.promptKey) {
      manualSelection = true
      selectedPromptKey.value = data.promptKey
      shouldShowSelection.value = true
    } else if (!isAppendOnlyMode.value && candidateSections.value.length > 0) {
      selectedPromptKey.value = candidateSections.value[0].key
      shouldShowSelection.value = true
    } else {
      selectedPromptKey.value = ''
      shouldShowSelection.value = false
    }

    // Reopening resets the native bounds, even if the content height did not change.
    requestAnimationFrame(() => {
      syncQuickHeight()
      focusInputToEnd()
    })
  })

  try {
    const result = await window.api.getConfig()
    applyRuntimeConfig(result?.config || {})
    await nextTick()
    syncQuickHeight()
  } catch (error) {
    ElMessage.error(getErrorMessage(error, '加载配置失败'))
  }

  refreshAppendTargets().catch(() => {})

  requestAnimationFrame(() => {
    focusInputToEnd()
  })
  setTimeout(() => {
    focusInputToEnd()
  }, 30)
})

onBeforeUnmount(() => {
  conversationRequest++
  contentObserver?.disconnect()
  window.removeEventListener('keydown', handleGlobalKeydown, true)
})
</script>

<template>
  <div class="quick-shell">
    <div ref="contentRef" class="quick-content" :class="{ 'append-only': isAppendOnlyMode }">
      <div class="quick-drag-layer"></div>
      <div class="quick-search-row quick-drag-handle">
          <div v-if="hasAttachment" class="top-token" :title="attachmentPreviewLabel">
            <span class="top-token-icon" v-if="attachment.type === 'files'">📄</span>
            <span class="top-token-icon" v-else-if="attachment.type === 'img'">🖼</span>
            <span class="top-token-icon" v-else>≡</span>
            <span class="top-token-label">{{ attachmentPreviewLabel }}</span>
            <span v-if="attachment.type === 'files' && attachment.filePaths.length > 1" class="top-token-count">{{ attachment.filePaths.length }}</span>
          </div>
          <input
            ref="inputRef"
            v-model="queryText"
            class="search-input"
            type="text"
            spellcheck="false"
            autocomplete="off"
            :placeholder="isAppendOnlyMode ? '输入追问内容' : '搜索智能体或本地会话，或粘贴文本、图片、文件'"
            @paste="handlePaste"
            @keydown="handleKeydown"
          />
      </div>

      <div v-if="!isAppendOnlyMode && restoreCandidates.length > 0" class="restore-zone">
        <button
          v-for="candidate in restoreCandidates"
          :key="candidate.filePath"
          class="restore-chip"
          type="button"
          @click="restoreSession(candidate)"
        >
          <span class="restore-chip-badge">恢复会话</span>
          <span class="restore-chip-icon">↺</span>
          <span class="restore-chip-name">{{ candidate.fileName }}</span>
        </button>
      </div>

      <div v-if="!isAppendOnlyMode && candidateSections.length" ref="gridWrapRef" class="quick-results">
        <section v-if="agentResults.length" aria-label="智能体">
          <div class="recommend-title">智能体</div>
          <div class="grid-wrap agent-grid">
            <button v-for="prompt in agentResults" :key="prompt.key" class="prompt-tile" type="button"
              :class="{ active: shouldShowSelection && selectedPromptKey === prompt.key }"
              :title="prompt.key" @click="openPrompt(prompt)">
              <div class="tile-icon-wrap">
                <img v-if="prompt.iconUrl" :src="prompt.iconUrl" alt="" class="tile-icon" />
                <div v-else class="tile-fallback">{{ prompt.key.slice(0, 1).toUpperCase() }}</div>
              </div>
              <div class="tile-name">{{ prompt.key }}</div>
            </button>
          </div>
        </section>
        <section v-if="conversationResults.length" aria-label="本地会话">
          <div class="recommend-title">本地会话</div>
          <div class="grid-wrap conversation-grid">
            <button v-for="chat in conversationResults" :key="chat.key" type="button" class="prompt-tile conversation-tile"
              :class="{ active: shouldShowSelection && selectedPromptKey === chat.key }"
              :title="[chat.agentName, chat.title, conversationTime(chat.timestamp)].filter(Boolean).join(' · ')"
              @click="openPrompt(chat)">
              <img v-if="chat.iconUrl" :key="chat.iconUrl" class="conversation-logo" :src="chat.iconUrl"
                alt="" @error="$event.currentTarget.hidden = true" />
              <span class="conversation-labels">
                <span class="conversation-agent">{{ chat.agentName }}</span>
                <span class="conversation-title">{{ chat.title }}</span>
              </span>
            </button>
          </div>
        </section>
      </div>

      <div class="append-row">
        <div class="append-label">{{ isAppendOnlyMode ? '自动追问到' : '发送追问到' }}</div>
        <div v-if="appendTargets.length > 0" class="append-targets">
          <button
            v-for="target in appendTargets"
            :key="target.id"
            type="button"
            class="append-target-chip"
            :class="{ disabled: !canAppendPayload }"
            :title="target.displayName"
            @click="appendToTarget(target)"
          >
            <span v-if="Number(target.promptWindowCount || 0) > 1" class="append-target-badge">{{ target.promptOrdinal }}</span>
            <img v-if="target.icon" :src="target.icon" :alt="target.displayName" class="append-target-icon" />
            <div v-else class="append-target-fallback">{{ (target.displayName || '?').slice(0, 1).toUpperCase() }}</div>
            <span class="append-target-name">{{ target.displayName }}</span>
          </button>
        </div>
        <div v-else class="append-empty">暂无已打开窗口</div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.quick-shell {
  min-height: 100vh;
  height: 100vh;
  display: flex;
  align-items: flex-start;
  justify-content: stretch;
  padding: 0;
  box-sizing: border-box;
  background: transparent;
  overflow: hidden;
}

.quick-content {
  position: relative;
  width: 100%;
  display: flex;
  flex-direction: column;
  justify-content: flex-start;
  gap: 8px;
  padding: 14px;
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.96);
  box-shadow: none;
  box-sizing: border-box;
  -webkit-app-region: drag;
}

.quick-content.append-only {
  min-height: 100%;
  gap: 6px;
  padding: 12px 14px 10px;
}

html.dark .quick-content {
  background: rgba(29, 31, 37, 1);
  box-shadow: none;
}

.quick-drag-layer {
  position: absolute;
  inset: 0;
  border-radius: 22px;
  pointer-events: none;
}

.restore-zone,
.grid-wrap,
.prompt-tile,
.restore-chip,
.search-input,
.top-token,
.append-row,
.append-targets,
.append-target-chip {
  -webkit-app-region: no-drag;
}

.append-target-chip {
  position: relative;
}

.quick-search-row {
  min-height: 52px;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border-radius: 16px;
  background: rgba(248, 250, 252, 0.96);
  overflow: hidden;
  -webkit-app-region: drag;
}


.quick-content.append-only .quick-search-row {
  min-height: 46px;
  padding: 6px 10px;
}

.quick-content.append-only .top-token {
  max-width: 220px;
}

.quick-content.append-only .search-input {
  font-size: 14px;
}

.quick-content.append-only .append-row {
  align-items: flex-start;
  flex-direction: column;
  gap: 6px;
  min-height: 0;
  padding-top: 0;
}

.quick-content.append-only .append-targets {
  width: 100%;
  flex-wrap: wrap;
  gap: 8px;
  overflow: visible;
}

.quick-content.append-only .append-target-chip {
  min-height: 34px;
}

html.dark .quick-search-row {
  background: rgba(40, 43, 50, 0.98);
}

.top-token {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 320px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 8px;
  border-radius: 999px;
  background: rgba(231, 237, 244, 0.96);
  overflow: hidden;
}

html.dark .top-token {
  background: rgba(60, 64, 73, 0.94);
}

.top-token-icon {
  flex-shrink: 0;
  font-size: 11px;
}

.top-token-label {
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 12px;
  color: #2d2d36;
}

html.dark .top-token-label {
  color: #f3f3f6;
}

.top-token-count {
  flex-shrink: 0;
  width: 16px;
  height: 16px;
  border-radius: 999px;
  background: #2d2d36;
  color: #fff;
  font-size: 10px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.search-input {
  flex: 1;
  min-width: 0;
  height: 34px;
  border: none;
  outline: none;
  background: transparent;
  font-size: 15px;
  line-height: 34px;
  color: #1f1f24;
  padding: 0;
  cursor: text;
}

html.dark .search-input {
  color: #f5f5f7;
}

.search-input::placeholder {
  color: #9aa3b2;
}

.recommend-title {
  flex: 0 0 auto;
  font-size: 11px;
  font-weight: 700;
  color: #667085;
  padding-left: 2px;
}

html.dark .recommend-title {
  color: #aeb6c3;
}

.restore-zone {
  flex: 0 0 auto;
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  max-height: 76px;
  overflow-y: auto;
}

.restore-chip {
  border: none;
  min-height: 34px;
  max-width: 320px;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  border-radius: 999px;
  padding: 5px 12px 5px 8px;
  background: rgba(242, 245, 249, 0.98);
  color: #2f3441;
  cursor: pointer;
  transition: transform 0.12s ease, background 0.12s ease, box-shadow 0.12s ease;
}

.restore-chip:hover {
  background: rgba(234, 239, 245, 1);
  transform: translateY(-1px);
  box-shadow: 0 4px 12px rgba(15, 23, 42, 0.08);
}

.restore-chip-badge {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 2px 8px;
  border-radius: 999px;
  background: rgba(59, 130, 246, 0.12);
  color: #2563eb;
  font-size: 11px;
  font-weight: 700;
}

.restore-chip-icon {
  flex: 0 0 auto;
  font-size: 13px;
  color: #475467;
}

.restore-chip-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  font-weight: 600;
}

html.dark .restore-chip {
  background: rgba(44, 47, 55, 0.96);
  color: #ececf0;
}

html.dark .restore-chip:hover {
  background: rgba(52, 56, 65, 0.98);
  box-shadow: 0 6px 16px rgba(0, 0, 0, 0.24);
}

html.dark .restore-chip-badge {
  background: rgba(96, 165, 250, 0.18);
  color: #93c5fd;
}

html.dark .restore-chip-icon {
  color: #c7ced9;
}

.quick-results {
  display: flex;
  flex-direction: column;
  gap: 14px;
  margin-bottom: 6px;
}
.quick-results section { min-width: 0; }
.recommend-title { line-height: 16px; margin-bottom: 6px; }
.grid-wrap {
  --row-height: 70px;
  display: grid;
  grid-template-columns: repeat(8, minmax(0, 1fr));
  grid-auto-rows: var(--row-height);
  max-height: calc(2 * var(--row-height) + 6px);
  gap: 6px 8px;
  overflow-x: hidden;
  overflow-y: auto;
  scrollbar-width: thin;
  scrollbar-gutter: stable;
  margin-right: -10px;
  overflow-anchor: none;
}
.conversation-grid {
  --row-height: 46px;
  grid-template-columns: repeat(4, minmax(0, 1fr));
}
.quick-content:not(.append-only) .append-targets {
  flex-wrap: nowrap;
  overflow-x: auto;
  scrollbar-width: thin;
  padding: 5px 3px 0 0;
  margin-top: -5px;
}

.append-row {
  flex: 0 0 auto;
  display: flex;
  align-items: flex-start;
  gap: 10px;
  min-height: 34px;
  padding-top: 2px;
}

.append-label {
  flex: 0 0 auto;
  font-size: 11px;
  font-weight: 700;
  color: #667085;
}

html.dark .append-label {
  color: #aeb6c3;
}

.append-targets {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  overflow: visible;
}

.append-target-chip {
  flex: 0 0 auto;
  max-width: 180px;
  min-height: 32px;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  border: none;
  border-radius: 999px;
  padding: 5px 10px 5px 8px;
  background: rgba(244, 247, 251, 0.98);
  color: #2d2d36;
  cursor: pointer;
  transition: transform 0.1s ease, background 0.1s ease, opacity 0.1s ease;
}

.append-target-chip:hover {
  background: rgba(235, 240, 246, 1);
  transform: translateY(-1px);
}

.append-target-chip.disabled {
  opacity: 0.5;
}

html.dark .append-target-chip {
  background: rgba(36, 39, 46, 0.96);
  color: #f2f2f6;
}

html.dark .append-target-chip:hover {
  background: rgba(49, 54, 63, 0.98);
}


.append-target-badge {
  position: absolute;
  top: -5px;
  right: -2px;
  min-width: 15px;
  height: 15px;
  padding: 0 4px;
  border-radius: 999px;
  background: #111827;
  color: #ffffff;
  font-size: 9px;
  font-weight: 700;
  line-height: 15px;
  text-align: center;
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.18);
}

html.dark .append-target-badge {
  background: #f3f4f6;
  color: #111827;
}

.append-target-icon,
.append-target-fallback {
  width: 20px;
  height: 20px;
  border-radius: 7px;
  flex: 0 0 auto;
}

.append-target-icon {
  object-fit: cover;
}

.append-target-fallback {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: rgba(215, 221, 229, 0.95);
  color: #525261;
  font-size: 11px;
  font-weight: 700;
}

html.dark .append-target-fallback {
  background: rgba(64, 69, 79, 0.95);
  color: #f2f2f6;
}

.append-target-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11.5px;
}

.append-empty {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 12px;
  color: #98a2b3;
}

html.dark .append-empty {
  color: #8f98a6;
}

.prompt-tile {
  min-width: 0;
  width: 100%;
  box-sizing: border-box;
  overflow: hidden;
  border: none;
  background: rgba(247, 249, 252, 0.96);
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 5px 6px;
  border-radius: 10px;
  cursor: pointer;
  transition: background-color 0.1s ease;
}

.prompt-tile:hover,
.prompt-tile.active {
  background: rgba(237, 242, 248, 1);
}

html.dark .prompt-tile {
  background: rgba(35, 38, 45, 0.92);
}

html.dark .prompt-tile:hover,
html.dark .prompt-tile.active {
  background: rgba(49, 54, 63, 0.98);
}

.conversation-tile {
  flex-direction: row;
  justify-content: flex-start;
  gap: 9px;
  padding: 5px 11px;
  text-align: left;
  border-radius: 9px;
}
.conversation-logo {
  flex: none;
  width: 22px;
  height: 22px;
  border-radius: 6px;
  object-fit: cover;
}
.conversation-labels {
  display: flex;
  flex-direction: column;
  min-width: 0;
  gap: 2px;
}
.conversation-agent,
.conversation-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.conversation-agent {
  font-size: 10.5px;
  line-height: 14px;
  color: #687283;
}
.conversation-title {
  font-size: 12px;
  line-height: 16px;
  color: #262831;
}
html.dark .conversation-agent { color: #a4acb9; }
html.dark .conversation-title { color: #f2f2f6; }

.agent-grid .tile-name { -webkit-line-clamp: 1; }
.tile-icon-wrap {
  flex: none;
  width: 30px;
  height: 30px;
  border-radius: 10px;
  overflow: hidden;
  background: transparent;
  display: flex;
  align-items: center;
  justify-content: center;
}

.tile-icon {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.tile-fallback {
  font-size: 14px;
  font-weight: 700;
  color: #565666;
}

html.dark .tile-fallback {
  color: #f2f2f6;
}

.tile-name {
  font-size: 11.5px;
  line-height: 1.25;
  text-align: center;
  color: #2d2d36;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
}

html.dark .tile-name {
  color: #f2f2f6;
}

@media (max-width: 860px) {
  .agent-grid { grid-template-columns: repeat(6, minmax(0, 1fr)); }
  .conversation-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }

  .search-input {
    font-size: 14px;
  }
}
</style>
