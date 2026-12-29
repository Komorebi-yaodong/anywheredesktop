<script setup>
import ChoiceCard from './components/ChoiceCard.vue';
import SaveOptions from './components/SaveOptions.vue';
import { useWorkSelection } from './utils/useWorkSelection.js';
import { buildTurnRows, projectWorkProcess, workProcessHeading } from './utils/workProcess.mjs';
import { buildRuntimeInstructions, withRuntimeInstructions } from '../../shared/prompts/runtime.js';
import { DEFAULT_SUMMARY_PREFIX, buildNamingInstructions, buildScheduledMessage } from '../../shared/prompts/tasks.js';
import { ref, shallowRef, onMounted, onBeforeUnmount, nextTick, watch, h, computed, defineAsyncComponent, getCurrentInstance, render } from 'vue';
import { ElContainer, ElMain, ElDialog, ElImageViewer, ElMessage, ElMessageBox, ElInput, ElButton, ElCheckbox, ElButtonGroup, ElTag, ElTooltip, ElIcon, ElAvatar, ElSwitch, ElSelect, ElOption } from 'element-plus';
import { DocumentCopy, QuestionFilled, Download, Search, Tools, CaretRight, CaretTop, CaretBottom, Collection, Warning, Cpu, ArrowUp, ArrowDown, Refresh } from '@element-plus/icons-vue';

import TitleBar from './components/TitleBar.vue';
import ChatHeader from './components/ChatHeader.vue';
const ChatMessage = defineAsyncComponent(() => import('./components/ChatMessage.vue'));
const ChatInput = defineAsyncComponent(() => import('./components/ChatInput.vue'));
import TaskPanel from './components/TaskPanel.vue';
import ModelSelectionDialog from './components/ModelSelectionDialog.vue';
import defaultAiAvatarUrl from '../../resources/icon.png?asset';
import defaultUserAvatarUrl from '../../build/user.png?asset';
import TextSearchUI from './utils/TextSearchUI.js';
import { useConversationViewport } from './utils/useConversationViewport.js';
import { formatMessageText, formatTimestamp, formatTokenUsageText, sanitizeToolArgs, sanitizeToolFunctionName } from './utils/formatters.js';
import { resolveSafeConversationMutationTarget } from './utils/conversationMessageTarget.js';
import { buildUnsavedForkSessionData } from './utils/unsavedFork.js';
import { createConversationMutationRecovery } from './utils/conversationDeleteRecovery.js';
import { prepareViewImageBatch, prepareViewImagePayload, prepareDraftImageAttachment } from './utils/viewImageCompression.js';
import { attachmentPathPart, localAttachmentPath } from './utils/attachmentPathContext.js';
import { hasLocalAttachmentPathContext } from '../../packages/conversation-core/messageLinkContent.js';
import { useModelLogo } from './utils/useModelLogo.js';
import { resolvePromptBackground } from '../../shared/promptBackground.js';

import {replaceConversationEditableText} from './utils/conversationEditableText.js';
import { createLinkedUserMessagePair } from './utils/linkedUserMessage.js';
import { createConversationWriteQueue } from './utils/conversationWriteQueue.js';
import { executeConversationMetadataCommand } from './utils/conversationMetadataCommand.js';
import { completeConversationClose, createConversationMutationQueue, createConversationPersistenceTracker, mergeConversationMutationRequests as mergeAutoSaveRequests } from './utils/conversationMutationQueue.js';
import { MAX_AUTOMATIC_NETWORK_RETRIES, createNetworkRetryingStream, runWithNetworkRetries } from './utils/conversationNetworkRetry.js';


let gptTokenizerEncodePromise = null;
const loadGptTokenizerEncode = () => {
  if (!gptTokenizerEncodePromise) {
    gptTokenizerEncodePromise = import('gpt-tokenizer').then((mod) => mod.encode || mod.default?.encode);
  }
  return gptTokenizerEncodePromise;
};

let html2canvasPromise = null;
const loadHtml2Canvas = () => {
  if (!html2canvasPromise) {
    html2canvasPromise = import('html2canvas').then((mod) => mod.default || mod);
  }
  return html2canvasPromise;
};

let exportHtmlDepsPromise = null;
const loadExportHtmlDeps = () => {
  if (!exportHtmlDepsPromise) {
    exportHtmlDepsPromise = Promise.all([
      import('dompurify'),
      import('marked')
    ]).then(([dompurifyMod, markedMod]) => ({
      DOMPurify: dompurifyMod.default || dompurifyMod,
      marked: markedMod.marked || markedMod.default || markedMod
    }));
  }
  return exportHtmlDepsPromise;
};


const normalizeToolsForRequest = (tools = []) => {
  const usedNames = new Set();
  return (Array.isArray(tools) ? tools : []).map((tool, index) => {
    if (!tool || tool.type !== 'function' || !tool.function) {
      return tool;
    }

    const clonedTool = JSON.parse(JSON.stringify(tool));
    const rawName = clonedTool.function.name;
    let safeName = sanitizeToolFunctionName(rawName, `tool_${index + 1}`);
    const baseName = safeName;
    let suffix = 2;
    while (usedNames.has(safeName)) {
      safeName = `${baseName}_${suffix}`;
      suffix += 1;
    }
    usedNames.add(safeName);
    clonedTool.function.name = safeName;
    return clonedTool;
  });
};

const shouldBackfillAssistantReasoningContent = (reasoningEffort) => {
  return typeof reasoningEffort === 'string' && !['', 'default', 'none'].includes(reasoningEffort);
};

const ensureAssistantReasoningContentForThinkingMode = (messages = [], reasoningEffort) => {
  if (!Array.isArray(messages) || !shouldBackfillAssistantReasoningContent(reasoningEffort)) {
    return messages;
  }

  messages.forEach(msg => {
    if (msg?.role === 'assistant' && typeof msg.reasoning_content !== 'string') {
      msg.reasoning_content = '';
    }
  });

  return messages;
};

const isAsyncIterableResponse = (value) => {
  return value && typeof value[Symbol.asyncIterator] === 'function';
};

const collectChatCompletionStreamToMessage = async (streamLike, reasoningEffort = 'default') => {
  let aggregatedReasoningContent = '';
  let aggregatedContent = '';
  let aggregatedMedia = [];
  let aggregatedToolCalls = [];
  let aggregatedExtraContent = null;
  let aggregatedUsage = null;

  for await (const part of streamLike) {
    if (part?.usage) {
      aggregatedUsage = part.usage;
    }

    const delta = part?.choices?.[0]?.delta;
    if (!delta) continue;

    if (delta.extra_content) {
      aggregatedExtraContent = { ...aggregatedExtraContent, ...delta.extra_content };
    }
    if (delta.thought_signature) {
      aggregatedExtraContent = aggregatedExtraContent || {};
      aggregatedExtraContent.google = aggregatedExtraContent.google || {};
      aggregatedExtraContent.google.thought_signature = delta.thought_signature;
    }
    if (delta.reasoning_content || delta.reasoning) {
      aggregatedReasoningContent += delta.reasoning_content || delta.reasoning;
    }
    if (delta.content) {
      if (typeof delta.content === 'string') {
        aggregatedContent += delta.content;
      } else if (Array.isArray(delta.content)) {
        delta.content.forEach(item => {
          if (item?.type === 'text') {
            aggregatedContent += (item.text || '');
          } else if (item?.type === 'image_url') {
            aggregatedMedia.push(item);
          }
        });
      }
    }
    if (delta.tool_calls) {
      for (const toolCallChunk of delta.tool_calls) {
        const index = toolCallChunk.index ?? aggregatedToolCalls.length;
        if (!aggregatedToolCalls[index]) {
          aggregatedToolCalls[index] = { id: '', type: 'function', function: { name: '', arguments: '' } };
        }
        const currentTool = aggregatedToolCalls[index];
        if (toolCallChunk.id) currentTool.id = toolCallChunk.id;
        if (toolCallChunk.function?.name) currentTool.function.name = toolCallChunk.function.name;
        if (toolCallChunk.function?.arguments) currentTool.function.arguments += toolCallChunk.function.arguments;
        if (toolCallChunk.extra_content) {
          currentTool.extra_content = { ...currentTool.extra_content, ...toolCallChunk.extra_content };
        }
      }
    }
  }

  let normalizedContent = aggregatedContent || null;
  if (aggregatedMedia.length > 0) {
    normalizedContent = [];
    if (aggregatedContent) normalizedContent.push({ type: 'text', text: aggregatedContent });
    normalizedContent.push(...aggregatedMedia);
  }

  const message = {
    role: 'assistant',
    content: normalizedContent,
    reasoning_content: aggregatedReasoningContent || (shouldBackfillAssistantReasoningContent(reasoningEffort) ? '' : null),
    extra_content: aggregatedExtraContent
  };

  const validToolCalls = aggregatedToolCalls.filter(tc => tc?.id && tc?.function?.name);
  if (validToolCalls.length > 0) {
    message.tool_calls = validToolCalls;
  }
  if (aggregatedUsage) {
    message.tokenUsage = normalizeAssistantTokenUsage(aggregatedUsage);
  }

  return message;
};


const showDismissibleMessage = (options) => {
  const opts = typeof options === 'string' ? { message: options } : options;
  const duration = opts.duration !== undefined ? opts.duration : 1000;

  let messageInstance = null;
  const finalOpts = {
    ...opts,
    duration: duration,
    showClose: false,
    grouping: true,
    offset: 40,
    onClick: () => {
      if (messageInstance) {
        messageInstance.close();
      }
    }
  };
  messageInstance = ElMessage(finalOpts);
};

showDismissibleMessage.success = (message) => showDismissibleMessage({ message, type: 'success' });
showDismissibleMessage.error = (message) => showDismissibleMessage({ message, type: 'error' });
showDismissibleMessage.info = (message) => showDismissibleMessage({ message, type: 'info' });
showDismissibleMessage.warning = (message) => showDismissibleMessage({ message, type: 'warning' });



const handleMinimize = () => window.api.windowControl('minimize-window');
const handleMaximize = () => window.api.windowControl('maximize-window');
const handleCloseWindow = () => {
  if (isClosingWindow.value) return;
  setTimeout(() => {
    closePage();
  }, 0);
};

const getErrorMessage = (input, fallback = '未知错误') => {
  if (!input) return fallback;
  if (typeof input === 'string') return input;
  if (input instanceof Error) {
    return getErrorMessage(input.message || input.details || input.cause, fallback);
  }
  if (typeof input === 'object') {
    if (typeof input.message === 'string' && input.message) return input.message;
    if (typeof input.error === 'string' && input.error) return input.error;
    if (input.error && typeof input.error === 'object') {
      return getErrorMessage(input.error, fallback);
    }
    if (input.details) {
      return getErrorMessage(input.details, fallback);
    }
    if (input.cause) {
      return getErrorMessage(input.cause, fallback);
    }
    try {
      return JSON.stringify(input);
    } catch {
      return fallback;
    }
  }
  return String(input);
};


const formatErrorMessageForDisplay = (input, fallback = '未知错误') => {
  const rawMessage = getErrorMessage(input, fallback);
  const normalized = String(rawMessage)
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const finalMessage = normalized || fallback;
  return finalMessage.length > 200 ? `${finalMessage.slice(0, 200)}...` : finalMessage;
};

const normalizeZoomLevel = (value) => {
  const numericValue = Number(value);
  if (!Number.isFinite(numericValue)) return null;
  return Math.max(0.5, Math.min(2.0, numericValue));
};

const resolveWindowZoomLevel = (...candidates) => {
  for (const candidate of candidates) {
    const normalizedZoom = normalizeZoomLevel(candidate);
    if (normalizedZoom !== null) return normalizedZoom;
  }
  return 1;
};

const applyZoomFactor = (factor) => {
  zoomLevel.value = resolveWindowZoomLevel(factor);
  if (window.api && typeof window.api.setZoomFactor === 'function') {
    window.api.setZoomFactor(zoomLevel.value);
  }
};

const resolveDirectSendConfig = (promptConfig = null) => {
  const resolvedPromptConfig = promptConfig && typeof promptConfig === 'object'
    ? promptConfig
    : sourcePromptConfig.value || currentConfig.value?.prompts?.[CODE.value] || defaultConfig.config.prompts.AI || {};

  return {
    normal: resolvedPromptConfig?.isDirectSend_normal ?? true,
    image: resolvedPromptConfig?.isDirectSend_image ?? true,
    file: resolvedPromptConfig?.isDirectSend_file ?? false
  };
};


const syncThemeClass = (isDarkMode) => {
  document.documentElement.classList.toggle('dark', Boolean(isDarkMode));
};

const REASONING_EFFORT_VALUES = new Set(['default', 'none', 'low', 'medium', 'high', 'xhigh', 'max']);
const normalizeReasoningEffort = (value) => REASONING_EFFORT_VALUES.has(value) ? value : 'default';


const applyPromptRuntimeConfig = async (config, options = {}) => {
  if (!config || !CODE.value || isClosingWindow.value) return;
  if (options.skipIfSavingWindowSettings && isSavingWindowSettings.value) return;
  const promptConfig = config?.prompts?.[CODE.value] || defaultConfig.config.prompts.AI || {};
  sourcePromptConfig.value = promptConfig;

  syncThemeClass(config.isDarkMode);
  updateModelListAndMap(config);

  isAlwaysOnTop.value = promptConfig.isAlwaysOnTop ?? config.isAlwaysOnTop_global ?? true;
  tempReasoningEffort.value = normalizeReasoningEffort(promptConfig.reasoning_effort);
  selectedVoice.value = promptConfig.voice || null;
  if (!options.preserveCurrentModel) {
    model.value = promptConfig.model || modelList.value[0]?.value || '';
  } else if (!model.value) {
    model.value = promptConfig.model || modelList.value[0]?.value || '';
  }
  autoCloseOnBlur.value = promptConfig.autoCloseOnBlur ?? false;

  if (currentTaskConfig.value) {
    autoCloseOnBlur.value = false;
  }

  syncAutoCloseOnBlurListener();

  if (model.value) {
    currentProviderID.value = model.value.split('|')[0];
    base_url.value = config.providers?.[currentProviderID.value]?.url || '';
    api_key.value = config.providers?.[currentProviderID.value]?.api_key || '';
  }

  if (promptConfig.icon) {
    AIAvart.value = promptConfig.icon;
    favicon.value = promptConfig.icon;
  } else {
    AIAvart.value = defaultAiAvatarUrl;
    favicon.value = defaultAiAvatarUrl;
  }

  const nextZoomLevel = options.preserveCurrentZoom
    ? resolveWindowZoomLevel(zoomLevel.value, promptConfig.zoom, config.zoom, 1)
    : resolveWindowZoomLevel(promptConfig.zoom, config.zoom, 1);
  applyZoomFactor(nextZoomLevel);

  if (!options.skipSystemPromptSync) {
    updateConversationSystemPrompt(promptConfig.prompt || '', { removeEmpty: true });
  }
};




const getPromptConfigForWindow = (config) => {
  if (!CODE.value) return defaultConfig.config.prompts.AI || {};
  return config?.prompts?.[CODE.value] || defaultConfig.config.prompts.AI || {};
};

const syncProviderContextFromModel = (config, nextModel = model.value) => {
  if (!nextModel) {
    currentProviderID.value = '';
    base_url.value = '';
    api_key.value = '';
    return;
  }

  currentProviderID.value = String(nextModel).split('|')[0];
  base_url.value = config?.providers?.[currentProviderID.value]?.url || '';
  api_key.value = config?.providers?.[currentProviderID.value]?.api_key || '';
};

const buildConfigSnapshotPreservingWindowRuntime = (config) => {
  if (!config || !CODE.value) return config;
  const promptConfig = getPromptConfigForWindow(config);

  return {
    ...config,
    prompts: {
      ...(config.prompts || {}),
      [CODE.value]: {
        ...promptConfig,
        prompt: currentSystemPrompt.value,
        isAlwaysOnTop: isAlwaysOnTop.value,
        autoCloseOnBlur: currentTaskConfig.value ? false : autoCloseOnBlur.value,
        reasoning_effort: normalizeReasoningEffort(tempReasoningEffort.value),
        voice: selectedVoice.value || null
      }
    }
  };
};

const chatInputRef = ref(null);
const lastSelectionStart = ref(null);
const lastSelectionEnd = ref(null);
const chatContainerRef = ref(null);
const isAtBottom = ref(true);
const showScrollToBottomButton = ref(false);
const isForcingScroll = ref(false);
const jumpingToConversationStart = ref(false);
const messageRefs = new Map();
const focusedMessageIndex = ref(null);
const navTimelineScrollerRef = ref(null);

const turnTokenUsageText = (row) => formatTokenUsageText(row?.reply?.message?.tokenUsage || row?.tokenUsage);
const canCollapseTurn = (row) => Boolean(row?.reply) && !(row.reply.index === chat_show.value.length - 1 && loading.value);

const getLastNavigableMessageIndex = () => {
  const rows = timelineEntries.value || [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    const message = row?.reply?.message || row?.message;
    if (message?.role && message.role !== 'system') return row.index;
  }
  return null;
};

const centerActiveNavNode = async (targetIndex = focusedMessageIndex.value) => {
  if (targetIndex === null || targetIndex === undefined) return;
  await nextTick();
  const scroller = navTimelineScrollerRef.value;
  if (!scroller) return;
  const position = navMessages.value.findIndex(item => item.originalIndex === targetIndex);
  if (position < 0) return;
  const targetScrollTop = (position + 0.5) * TIMELINE_ROW_PX - scroller.clientHeight / 2;
  scroller.scrollTo({
    top: Math.max(0, targetScrollTop),
    behavior: 'smooth'
  });
};


// 核心状态：是否粘滞在底部
const isSticky = ref(true);
let chatObserver = null;    // ResizeObserver 实例，用于兜底监听消息高度变化
let stickyObservedContainer = null;
let stickyObservedMessage = null;
let stickyScrollGuardUntil = 0;
let lastUserScrollIntentAt = 0;
let lastKnownChatScrollTop = 0;
let stickyScrollRafIds = [];
const STICKY_SCROLL_GUARD_MS = 220;
const USER_SCROLL_INTENT_MS = 260;

const AUTO_SAVE_INPUT_DEBOUNCE_MS = 800;
const AUTO_SAVE_REQUEST_CONFIG_DEBOUNCE_MS = 250;
const AUTO_SAVE_LOADING_THROTTLE_MS = 2500;
let autoSaveTimer = null;
let scheduledAutoSaveRequest = null;
let autoSaveExecutionPromise = null;
const conversationWriteQueue = createConversationWriteQueue();
const localMetadataExecutions = new Set();

let sessionMutationVersion = 0;
const conversationPersistenceTracker = createConversationPersistenceTracker();
let lastAutoSaveAt = 0;
let lastAutoSaveError = null;

let textSearchInstance = null;

const setMessageRef = (el, id) => {
  if (el) messageRefs.set(id, el);
  else messageRefs.delete(id);
};

const getMessageComponentByIndex = (index) => {
  const msg = chat_show.value[index];
  if (!msg) return undefined;
  return messageRefs.get(msg.id);
};

const getMessageElementByIndex = (index) => {
  const target = getMessageComponentByIndex(index);
  return target?.$el?.nodeType === 1 ? target.$el : null;
};

let navigationScrollRequestId = 0;
const NAVIGATION_SCROLL_ALIGNMENT_TOLERANCE = 3;

// ChatMessage is nested in flex wrappers with margins, so offsetTop is not reliably relative
// to the el-main scrollport. Use viewport rectangles to derive the actual scroll-container target.
const getContainerRelativeScrollTop = (container, messageElement) => {
  const containerRect = container.getBoundingClientRect();
  const messageRect = messageElement.getBoundingClientRect();
  const desired = container.scrollTop + messageRect.top - containerRect.top;
  return Math.max(0, Math.min(desired, container.scrollHeight - container.clientHeight));
};

const getMessageViewportOffset = (container, messageElement) => (
  messageElement.getBoundingClientRect().top - container.getBoundingClientRect().top
);

const nextAnimationFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));


const getLastMessageElement = () => {
  const lastIndex = getLastNavigableMessageIndex();
  return lastIndex === null || lastIndex === undefined
    ? null
    : getMessageComponentByIndex(lastIndex)?.$el || null;
};



const normalizeModelDialogProviderCollapseStates = (input, providerNames = []) => {
  const nextStates = {};
  const source = input && typeof input === 'object' ? input : {};
  const providerSet = new Set(providerNames.filter(Boolean));

  providerSet.forEach((providerName) => {
    nextStates[providerName] = typeof source[providerName] === 'boolean' ? source[providerName] : true;
  });

  return nextStates;
};

const syncModelDialogProviderCollapseStates = (config) => {
  const providerNames = (modelList.value || [])
    .map(item => String(item?.label || '').split('|')[0])
    .filter(Boolean)
    .filter((value, index, array) => array.indexOf(value) === index);

  const savedStates = config?.ui?.windowModelDialogProviderCollapseStates;
  const normalizedStates = normalizeModelDialogProviderCollapseStates(savedStates, providerNames);
  const prevSerialized = JSON.stringify(modelDialogProviderCollapseStates.value || {});
  const nextSerialized = JSON.stringify(normalizedStates);

  if (prevSerialized !== nextSerialized) {
    modelDialogProviderCollapseStates.value = normalizedStates;
  }

  return normalizedStates;
};

const handleProviderCollapseStatesChange = async (nextStates) => {
  const normalizedStates = normalizeModelDialogProviderCollapseStates(
    nextStates,
    (modelList.value || []).map(item => String(item?.label || '').split('|')[0])
  );
  const prevSerialized = JSON.stringify(modelDialogProviderCollapseStates.value || {});
  const nextSerialized = JSON.stringify(normalizedStates);

  if (prevSerialized === nextSerialized) {
    return;
  }

  modelDialogProviderCollapseStates.value = normalizedStates;
  currentConfig.value.ui = currentConfig.value.ui || {};
  currentConfig.value.ui.windowModelDialogProviderCollapseStates = normalizedStates;

  try {
    await window.api.saveSetting('ui.windowModelDialogProviderCollapseStates', normalizedStates);
  } catch (error) {
    console.warn('保存模型弹窗折叠状态失败', error);
  }
};



const updateModelListAndMap = (config) => {
  const newModelList = [];
  const newModelMap = {};

  const folders = config.providerFolders || {};
  const order = config.providerOrder || [];

  // 1. 文件夹按字母序排序
  const sortedFolderIds = Object.keys(folders).sort((a, b) =>
    (folders[a].name || '').localeCompare(folders[b].name || '')
  );

  const orderedProviderIds = [];
  // 2. 优先提取文件夹内的服务商
  sortedFolderIds.forEach(folderId => {
    order.forEach(id => {
      const p = config.providers[id];
      if (p && p.folderId === folderId) orderedProviderIds.push(id);
    });
  });
  // 3. 提取根目录的服务商
  order.forEach(id => {
    const p = config.providers[id];
    if (p && (!p.folderId || !folders[p.folderId])) orderedProviderIds.push(id);
  });

  // 4. 组装最终的模型列表
  orderedProviderIds.forEach(id => {
    const provider = config.providers[id];
    if (provider?.enable) {
      const providerName = String(provider.name || id);
      provider.modelList.forEach(m => {
        const key = `${id}|${m}`;
        newModelList.push({
          key,
          value: key,
          label: `${providerName}|${m}`,
          providerName,
          modelName: String(m || ''),
          providerId: String(id),
          providerUrl: String(provider.url || ''),
          providerApiKey: String(provider.api_key || '')
        });
        newModelMap[key] = `${providerName}|${m}`;
      });
    }
  });

  modelList.value = newModelList;
  modelMap.value = newModelMap;
  syncModelDialogProviderCollapseStates(config);
  syncEnabledModelCompactCache().catch((error) => {
    console.warn('[compact] sync enabled model cache failed:', error);
  });
};

const urlParams = new URLSearchParams(window.location.search);
const isDarkInit = urlParams.get('dark') === '1';
if (isDarkInit) {
  document.documentElement.classList.add('dark');
}

const defaultConfig = window.api.defaultConfig;
const UserAvart = ref(defaultUserAvatarUrl);
const userNickname = ref('User');
const AIAvart = ref(defaultAiAvatarUrl);
const favicon = ref(defaultAiAvatarUrl);
const CODE = ref("");
const conversationOwnerId = ref('');
let summonConversationOwnerId = '';

const ensureConversationOwnerId = () => {
  if (typeof conversationOwnerId.value === 'string' && conversationOwnerId.value.trim()) {
    return conversationOwnerId.value.trim();
  }
  const nextId = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
    ? `conv_${crypto.randomUUID()}`
    : `conv_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  conversationOwnerId.value = nextId;
  return nextId;
};

const withConversationOwnerContext = (context = null) => {
  const ownerId = ensureConversationOwnerId();
  const base = context && typeof context === 'object' ? { ...context } : {};
  base.conversationOwnerId = ownerId;
  return base;
};

const withConversationOwnerArgs = (args = {}) => {
  const ownerId = ensureConversationOwnerId();
  const nextArgs = args && typeof args === 'object' ? { ...args } : {};
  nextArgs.conversation_owner_id = ownerId;
  return nextArgs;
};

const isInit = ref(false);
const isFilePickerOpen = ref(false); // 标记文件选择器是否打开
const isPreparingSend = ref(false); // 防止发送文件异步解析时的并发触发
const basic_msg = ref({ os: "macos", code: "AI", type: "over", payload: "请简洁地介绍一下你自己" });
const initialConfigData = JSON.parse(JSON.stringify(defaultConfig.config));
if (isDarkInit) {
  initialConfigData.isDarkMode = true;
}
const currentConfig = ref(initialConfigData);
const autoCloseOnBlur = ref(false);
const modelList = ref([]);
const modelMap = ref({});
const model = ref("");
// Boot the executor immediately, but wait for Main's visibility before mounting any chat UI.
const conversationUiHidden = ref(true);
const visibleLogoModel = computed(() => conversationUiHidden.value ? '' : model.value);
const { currentModelLogo, modelLogoRequestId, handleModelLogoError } = useModelLogo(visibleLogoModel, defaultAiAvatarUrl);

watch(model, () => {
  // 换模型不改历史，但需确保 role=tool 仍在 history 中
  rehydrateHistoryToolsIfNeeded();
  loadCompactConfigForCurrentModel({ forceRefresh: false }).catch((error) => {
    console.warn('[compact] model change config load failed:', error);
  });
}, { immediate: false });


const modelDialogProviderCollapseStates = ref({});
const isAlwaysOnTop = ref(true);
const currentOS = ref('win');
const currentTaskConfig = ref(null);

const isClosingWindow = ref(false);
const isSavingWindowSettings = ref(false);
const isWindowBootstrapped = ref(false);
const remoteCommandAdapterReady = ref(false);
const pendingWindowPayloadQueue = [];


const normalizeWindowEventPayload = (input) => {
  if (!input) return null;

  if (input.event === 'coderedirect' && input.payload && typeof input.payload === 'object') {
    return input.payload.payload || null;
  }

  if (input.event === 'task:run-now' && input.payload && typeof input.payload === 'object') {
    return input.payload;
  }

  return input.payload ?? input;
};

const enqueueWindowPayload = (payload) => {
  if (!payload || typeof payload !== 'object') return;
  pendingWindowPayloadQueue.push(payload);
};

const flushPendingWindowPayloadQueue = async () => {
  if (!isWindowBootstrapped.value || pendingWindowPayloadQueue.length === 0) return;
  while (pendingWindowPayloadQueue.length > 0) {
    const nextPayload = pendingWindowPayloadQueue.shift();
    if (!nextPayload) continue;
    await handleAppendMessageEvent(nextPayload);
  }
};


const handleAppendMessageEvent = async (data, options = {}) => {
  if (!data || !ensureLocalConversationWriteAccess(true)) return;

  if (!options.deferSend && (loading.value || isPreparingSend.value)) {
    pendingAppendBuffer.value.push({
      kind: 'window',
      data,
      preview: getAppendPayloadPreview(data)
    });
    showDismissibleMessage.info('正在生成，追问已加入缓冲区，将在本轮结束后自动发送');
    return;
  }

  let isFileDirectSend = false;
  let shouldAutoSend = true;
  const nowTime = new Date().toLocaleString('sv-SE');
  const normalizedUserText = typeof data?.userText === 'string' ? data.userText.trim() : '';
  const shouldRespectDirectSendConfig = data?.triggerMode === 'shortcut';
  const directSendConfig = resolveDirectSendConfig(
    typeof data?.code === 'string' && currentConfig.value?.prompts?.[data.code]
      ? currentConfig.value.prompts[data.code]
      : null
  );

  if (data.type === "multiline-text" && data.payload) {
    const multilineText = String(data.payload);
    if (shouldRespectDirectSendConfig && !directSendConfig.normal) {
      prompt.value = multilineText;
      shouldAutoSend = false;
    } else {
      appendLinkedUserMessage({ historyContent: multilineText, uiContent: [{ type: "text", text: multilineText }], timestamp: nowTime });
    }
  } else if (data.type === "over" && data.payload) {
    const overText = String(data.payload);
    if (shouldRespectDirectSendConfig && !directSendConfig.normal) {
      prompt.value = overText;
      shouldAutoSend = false;
    } else {
      appendLinkedUserMessage({ historyContent: overText, uiContent: [{ type: "text", text: overText }], timestamp: nowTime });
    }
  } else if (data.type === "img" && data.payload) {
    const imageAttachment = await prepareDraftImageAttachment({ uid: fileList.value.length + 1, name: '截图.png', size: 0, type: 'image/png', url: String(data.payload) });
    if (isClosingWindow.value) return;
    if (shouldRespectDirectSendConfig && !directSendConfig.image) {
      fileList.value.push(imageAttachment);
      if (normalizedUserText) {
        prompt.value = normalizedUserText;
      }
      shouldAutoSend = false;
    } else {
      const imageContent = [{ type: "image_url", image_url: { url: imageAttachment.url } }];
      appendLinkedUserMessage({ historyContent: imageContent, uiContent: imageContent,
        uiExtras: { attachmentMeta: [{ name: imageAttachment.name, size: imageAttachment.size }] }, timestamp: nowTime });
      if (normalizedUserText) {
        prompt.value = normalizedUserText;
      }
    }
  } else if (data.type === "files" && data.payload) {
    try {
      const payloadList = Array.isArray(data.payload) ? data.payload : [];
      const fileProcessingPromises = payloadList.map(async (fileInfo, index) => {
        if (fileInfo?.path) {
          return processFilePath(fileInfo.path);
        }
        if (fileInfo?.dataUrl) {
          return file2fileList({
            name: fileInfo.name || `clipboard-image-${index + 1}.png`,
            type: 'image/png',
            size: 0,
            url: fileInfo.dataUrl
          }, fileList.value.length + index + 1);
        }
        return null;
      });
      await Promise.all(fileProcessingPromises);
      if (normalizedUserText) {
        prompt.value = normalizedUserText;
      }
      if (shouldRespectDirectSendConfig) {
        if (directSendConfig.file) {
          isFileDirectSend = true;
        } else {
          shouldAutoSend = false;
        }
      } else {
        isFileDirectSend = true;
      }
    } catch (error) {
      console.error(error);
      showDismissibleMessage.error("处理文件失败: " + error.message);
      return;
    }
  } else if (data.type === "task" && data.payload) {
    appendLinkedUserMessage({ historyContent: data.payload, uiContent: [{ type: "text", text: data.payload }], timestamp: nowTime });
  } else {
    return;
  }

  if (!shouldAutoSend) {
    return;
  }

  scrollToBottom();
  if (options.deferSend) {
    // 延迟发送：把可能仍留在 fileList 的文件折叠进历史，避免随后 askAI(true) 跳过输入处理
    if (fileList.value.length > 0) {
      await appendCurrentInputToHistory();
    }
    return;
  }
  if (isFileDirectSend) {
    await askAI(false);
  } else {
    await askAI(true);
  }
};


const normalizeAssistantTokenUsage = (usage) => {
  if (!usage || typeof usage !== 'object') return null;

  const promptTokens = Number.isFinite(Number(usage.prompt_tokens))
    ? Number(usage.prompt_tokens)
    : (Number.isFinite(Number(usage.input_tokens)) ? Number(usage.input_tokens) : null);
  const completionTokens = Number.isFinite(Number(usage.completion_tokens))
    ? Number(usage.completion_tokens)
    : (Number.isFinite(Number(usage.output_tokens)) ? Number(usage.output_tokens) : null);
  const reasoningTokens = Number.isFinite(Number(usage.reasoning_tokens))
    ? Number(usage.reasoning_tokens)
    : (Number.isFinite(Number(usage.completion_tokens_details?.reasoning_tokens))
      ? Number(usage.completion_tokens_details.reasoning_tokens)
      : (Number.isFinite(Number(usage.output_tokens_details?.reasoning_tokens))
        ? Number(usage.output_tokens_details.reasoning_tokens)
        : null));

  if (promptTokens === null && completionTokens === null) return null;

  const totalTokens = Number.isFinite(Number(usage.total_tokens)) ? Number(usage.total_tokens) : null;
  return {
    prompt_tokens: promptTokens ?? 0,
    completion_tokens: completionTokens ?? 0,
    reasoning_tokens: reasoningTokens ?? 0,
    total_tokens: totalTokens ?? ((promptTokens ?? 0) + (completionTokens ?? 0)),
    raw: usage
  };
};

const canRestoreCompact = computed(() => canRestoreCompactMarker());

const resolveProviderByModelValue = (modelValue = '') => {
  const raw = String(modelValue || '');
  if (!raw.includes('|')) return null;
  const providerId = raw.split('|')[0];
  return currentConfig.value?.providers?.[providerId] || null;
};

const syncEnabledModelCompactCache = async () => {
  try {
    const enabled = (modelList.value || []).map((item) => item.value).filter(Boolean);
    if (window.api?.pruneCompactCache) {
      await window.api.pruneCompactCache(enabled);
    }
  } catch (error) {
    console.warn('[compact] prune cache failed:', error);
  }
};

const normalizeCompactConfigState = (nextConfig = {}) => ({
  autoCompactEnabled: nextConfig.autoCompactEnabled !== false,
  triggerRatio: Number.isFinite(Number(nextConfig.triggerRatio)) ? Number(nextConfig.triggerRatio) : 0.9,
  contextLength: Number.isFinite(Number(nextConfig.contextLength)) ? Number(nextConfig.contextLength) : 262144,
  contextLengthSource: nextConfig.contextLengthSource || 'default',
  contextLengthManual: nextConfig.contextLengthManual === true || nextConfig.contextLengthSource === 'manual',
  keepRecentRounds: Number.isFinite(Number(nextConfig.keepRecentRounds)) ? Number(nextConfig.keepRecentRounds) : 3,
  hideCompactedMessages: nextConfig.hideCompactedMessages !== false,
  compactPrompt: typeof nextConfig.compactPrompt === 'string' ? nextConfig.compactPrompt : '',
  resolvedId: typeof nextConfig.resolvedId === 'string' ? nextConfig.resolvedId : ''
});

const loadCompactConfigForCurrentModel = async ({
  forceRefresh = false,
  preferManual = true
} = {}) => {
  if (!window.api?.getModelCompactConfig) return;
  const loadVersion = ++compactConfigLoadVersion;
  const requestedModel = model.value;
  try {
    // 优先级：用户手动值最高；其他模型均复用“重新检索”的 API resolve；API 失败才回退默认值。
    let resolveResult = null;
    if (window.api.resolveModelContext) {
      const cached = await window.api.getModelCompactConfig(requestedModel);
      const cachedConfig = cached?.config || {};
      const hasManualOverride = cachedConfig.contextLengthManual === true
        || cachedConfig.contextLengthSource === 'manual';

      // 非手动模型在切换/打开时执行与“重新检索”完全相同的 API resolve；
      // 只有用户保存过的长度可以跳过刷新并保持最高优先级。
      resolveResult = await window.api.resolveModelContext(requestedModel, {
        forceRefresh: forceRefresh || !hasManualOverride,
        preferManual,
        requireApi: forceRefresh && !preferManual
      });
      if (forceRefresh && !preferManual && (!resolveResult?.ok || resolveResult.source !== 'api')) {
        throw new Error('未能从检索服务获取当前模型长度，已保留原值；请检查 Desktop 网络或手动填写。');
      }
    }

    const configResult = await window.api.getModelCompactConfig(requestedModel);
    // A newer load/save or model switch happened while this request was in flight.
    if (loadVersion !== compactConfigLoadVersion || requestedModel !== model.value) return;
    // A saved manual value is authoritative unless the user explicitly refreshes from API.
    if (
      !forceRefresh
      && compactConfigModelValue === requestedModel
      && (compactConfig.value.contextLengthManual === true
        || compactConfig.value.contextLengthSource === 'manual')
    ) return;

    const nextConfig = {
      ...(configResult?.config || {}),
      ...(resolveResult?.config || {})
    };

    // 仅在没有 manual 覆盖、或明确 preferManual=false 时，才用 resolve 结果覆盖长度
    const manualLocked = preferManual && (
      nextConfig.contextLengthManual === true || nextConfig.contextLengthSource === 'manual'
    );
    if (resolveResult?.contextLength && !manualLocked) {
      nextConfig.contextLength = resolveResult.contextLength;
      nextConfig.contextLengthSource = resolveResult.source || nextConfig.contextLengthSource;
      nextConfig.resolvedId = resolveResult.resolvedId || nextConfig.resolvedId;
      if (resolveResult.source === 'api') {
        nextConfig.contextLengthManual = false;
      }
    }

    compactConfig.value = normalizeCompactConfigState(nextConfig);
    compactConfigModelValue = requestedModel;
  } catch (error) {
    console.warn('[compact] load model config failed:', error);
    if (forceRefresh && !preferManual) throw error;
  }
};

const handleOpenCompactDialog = async () => {
  await compactSaveQueue;
  // 打开时读缓存；保留用户手动上下文长度，不强制 API 覆盖
  await loadCompactConfigForCurrentModel({ forceRefresh: false, preferManual: true });
  await refreshPromptTokenBreakdown();
};

let compactSaveQueue = Promise.resolve();
const handleSaveCompactConfig = async (patch = {}, silent = false) => {
  // A completed save must win over any older asynchronous config load.
  const saveVersion = ++compactConfigLoadVersion;
  try {
    // Only update compact cache; never touch active chat request/abort controllers.
    const nextPatch = patch && typeof patch === 'object' ? { ...patch } : {};
    const nextConfig = normalizeCompactConfigState({
      ...compactConfig.value,
      ...nextPatch
    });

    const targetModel = model.value;
    compactConfig.value = nextConfig;
    compactConfigModelValue = targetModel;
    if (window.api?.updateModelCompactConfig) {
      const write = compactSaveQueue.then(() => window.api.updateModelCompactConfig(targetModel, nextConfig));
      compactSaveQueue = write.catch(() => {});
      const result = await write;
      if (saveVersion !== compactConfigLoadVersion || targetModel !== model.value) return false;
      if (result?.config) compactConfig.value = normalizeCompactConfigState({...nextConfig, ...result.config});
    }
    if (currentConversationStorage.value?.conversationId && ensureLocalConversationWriteAccess(false)) {
      scheduleAutoSave({reason: 'compact-config', stateOnly: true, delay: AUTO_SAVE_REQUEST_CONFIG_DEBOUNCE_MS});
    }
    if (!silent) showDismissibleMessage.success('压缩参数已保存');
    return true;
  } catch (error) {
    console.error('[compact] save config failed:', error);
    showDismissibleMessage.error(`保存压缩参数失败: ${error?.message || error}`);
    return false;
  }
};

const handleRefreshCompactContext = async () => {
  try {
    // 用户明确点「重新检索」：允许 API 覆盖手动值
    await loadCompactConfigForCurrentModel({ forceRefresh: true, preferManual: false });
    await refreshPromptTokenBreakdown();
    showDismissibleMessage.success('已重新检索模型上下文长度');
  } catch (error) {
    showDismissibleMessage.error(`检索失败: ${error?.message || error}`);
  }
};

const handleResetCompactConfig = async () => {
  try {
    // 恢复当前模型的共享参数默认值；上下文长度清掉手动覆盖后重新检索
    const defaultPatch = {
      autoCompactEnabled: true,
      triggerRatio: 0.9,
      keepRecentRounds: 3,
      hideCompactedMessages: true,
      keepRecentRoundsUserSet: true,
      compactPrompt: '',
      contextLengthManual: false,
      contextLengthSource: 'default'
    };

    if (window.api?.updateModelCompactConfig) {
      const result = await window.api.updateModelCompactConfig(model.value, defaultPatch);
      if (result?.config) {
        compactConfig.value = normalizeCompactConfigState({
          ...compactConfig.value,
          ...result.config,
          ...defaultPatch,
          // compactPrompt 存库后会被填成完整默认模板
          compactPrompt: result.config.compactPrompt || '',
          contextLengthManual: false
        });
      } else {
        compactConfig.value = normalizeCompactConfigState({
          ...compactConfig.value,
          ...defaultPatch
        });
      }
    } else {
      compactConfig.value = normalizeCompactConfigState({
        ...compactConfig.value,
        ...defaultPatch
      });
    }

    // 重新检索 API 上下文长度（覆盖手动值）
    await loadCompactConfigForCurrentModel({ forceRefresh: true, preferManual: false });
    showDismissibleMessage.success('已恢复默认压缩参数');
  } catch (error) {
    console.error('[compact] reset config failed:', error);
    showDismissibleMessage.error(`恢复默认失败: ${error?.message || error}`);
  }
};

const handleApplyCompactAdvancedGlobal = async (patch = {}) => {
  try {
    // 先保存当前模型参数
    await handleSaveCompactConfig({
      ...compactConfig.value,
      ...(patch || {}),
      contextLengthManual: true,
      contextLengthSource: 'manual'
    });

    if (typeof window.api?.applyAdvancedCompactConfigToAll !== 'function') {
      showDismissibleMessage.error('全局应用 IPC 未注册，请完全退出并重启应用后再试');
      return;
    }

    const result = await window.api.applyAdvancedCompactConfigToAll({
      autoCompactEnabled: patch?.autoCompactEnabled ?? compactConfig.value.autoCompactEnabled,
      triggerRatio: patch?.triggerRatio ?? compactConfig.value.triggerRatio,
      keepRecentRounds: patch?.keepRecentRounds ?? compactConfig.value.keepRecentRounds,
      hideCompactedMessages: patch?.hideCompactedMessages ?? compactConfig.value.hideCompactedMessages,
      compactPrompt: patch?.compactPrompt ?? compactConfig.value.compactPrompt
    });

    if (result?.ok === false) {
      throw new Error(result?.error?.message || result?.error || 'apply_advanced_failed');
    }

    const updated = Number(result?.updated) || 0;
    showDismissibleMessage.success(updated > 0
      ? `高级参数已应用到 ${updated} 个模型缓存`
      : '当前没有可更新的模型缓存');
  } catch (error) {
    console.error('[compact] apply advanced global failed:', error);
    const msg = String(error?.message || error || '');
    if (/No handler registered/i.test(msg)) {
      showDismissibleMessage.error('主进程未加载新 IPC，请完全退出并重启应用后再试');
      return;
    }
    showDismissibleMessage.error(`应用到全局失败: ${msg}`);
  }
};


const handleRunCompactWithConfig = async (patch = {}) => {
  const saved = await handleSaveCompactConfig(patch);
  if (!saved) return false;
  return runConversationCompact({ manual: true });
};

const handleCancelCompact = () => {
  if (compactAbortController) {
    try {
      compactAbortController.abort();
    } catch {
      // ignore
    }
  }
  // 仅跳过当前回合剩余的自动检测；下一回合必须恢复自动压缩。
  autoCompactSuppressedForTurn.value = true;
  compactProgress.value = {
    percent: compactProgress.value?.percent || 0,
    message: '正在取消压缩…',
    stage: 'cancelling'
  };
};

const deepCloneSafe = (value) => {
  try {
    return JSON.parse(JSON.stringify(value ?? null));
  } catch {
    return value;
  }
};


const normalizeToolResultContent = (result) => {
  if (typeof result === 'string') return result;
  if (result == null) return '';
  try {
    return JSON.stringify(result);
  } catch {
    return String(result);
  }
};

// UI 里 tool 结果挂在 assistant.tool_calls[].result；API history 需要独立 role=tool 消息
const toApiToolCallsFromUi = (toolCalls = []) => {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) return [];
  return toolCalls
    .map((tc) => {
      if (!tc || typeof tc !== 'object') return null;
      // 已是 OpenAI 结构
      if (tc.function && (tc.id || tc.function.name)) {
        return {
          id: tc.id || '',
          type: tc.type || 'function',
          function: {
            name: tc.function.name || '',
            arguments: typeof tc.function.arguments === 'string'
              ? tc.function.arguments
              : JSON.stringify(tc.function.arguments ?? {})
          }
        };
      }
      // chat_show 结构：{ id, name, args, result, approvalStatus }
      const id = tc.id || '';
      const name = tc.name || tc.function?.name || '';
      if (!id && !name) return null;
      const args = tc.args ?? tc.arguments ?? tc.function?.arguments ?? '{}';
      return {
        id,
        type: 'function',
        function: {
          name,
          arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {})
        }
      };
    })
    .filter(Boolean);
};

const toToolResultMessagesFromUiAssistant = (message = {}) => {
  const toolCalls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
  if (!toolCalls.length) return [];
  return toolCalls
    .map((tc) => {
      if (!tc || typeof tc !== 'object') return null;
      const id = tc.id || tc.tool_call_id || '';
      // 只有已有结果时才还原为 role=tool；否则 API 会报 tool_calls 未响应
      const hasResult = Object.prototype.hasOwnProperty.call(tc, 'result')
        || Object.prototype.hasOwnProperty.call(tc, 'content');
      if (!id || !hasResult) return null;
      const content = Object.prototype.hasOwnProperty.call(tc, 'result')
        ? normalizeToolResultContent(tc.result)
        : normalizeToolResultContent(tc.content);
      // 尚未真正执行的占位状态不写入 history，避免脏上下文
      if (
        tc.approvalStatus === 'waiting'
        || tc.approvalStatus === 'executing'
        || content === '等待批准...'
        || content === '执行中...'
      ) {
        return null;
      }
      return {
        role: 'tool',
        tool_call_id: id,
        name: tc.name || tc.function?.name || '',
        content
      };
    })
    .filter(Boolean);
};

const toHistoryMessageFromUi = (message) => {
  if (!message || typeof message !== 'object') return null;
  if (message.role === 'system') {
    return { role: 'system', content: typeof message.content === 'string' ? message.content : '' };
  }
  if (message.role === 'compaction') {
    const summary = String(message.summary || message.content || '').trim() || '(no summary available)';
    const prefix = String(message.summaryPrefix || DEFAULT_SUMMARY_PREFIX);
    return {
      role: 'user',
      content: `${prefix}\n${summary}`
    };
  }
  if (message.role === 'user') {
    const next = {
      role: 'user',
      content: message.content
    };
    if (message.origin === 'view_image' || message.origin === 'view_pdf') next.origin = message.origin;
    if (message.sourceToolCallId) next.sourceToolCallId = message.sourceToolCallId;
    return next;
  }
  if (message.role === 'assistant') {
    const next = {
      role: 'assistant',
      content: message.content ?? null
    };
    if (typeof message.reasoning_content === 'string') next.reasoning_content = message.reasoning_content;
    const apiToolCalls = toApiToolCallsFromUi(message.tool_calls);
    if (apiToolCalls.length) next.tool_calls = apiToolCalls;
    if (message.tokenUsage) next.tokenUsage = deepCloneSafe(message.tokenUsage);
    return next;
  }
  if (message.role === 'tool') {
    // 兼容：若 chat_show 里已有独立 tool 消息
    const next = {
      role: 'tool',
      content: message.content
    };
    if (message.tool_call_id) next.tool_call_id = message.tool_call_id;
    if (message.name) next.name = message.name;
    return next;
  }
  return null;
};


// Complete API transcript → current request window. The latest compaction checkpoint replaces
// earlier messages only for outbound context; the earlier messages remain in fullHistory.
const toRequestMessageFromFullHistory = (message = {}) => {
  if (!message || typeof message !== 'object') return null;
  if (message.role === 'compaction') {
    const summary = String(message.summary || message.content || '').trim() || '(no summary available)';
    return {
      role: 'user',
      content: `${String(message.summaryPrefix || DEFAULT_SUMMARY_PREFIX)}\n${summary}`
    };
  }
  if (!['system', 'user', 'assistant', 'tool'].includes(message.role)) return null;
  const cloned = deepCloneSafe(message);
  delete cloned.id;
  delete cloned.timestamp;
  delete cloned.aiName;
  delete cloned.voiceName;
  delete cloned.status;
  delete cloned.approvalStatus;
  delete cloned.result;
  delete cloned.canRestore;
  delete cloned.coveredCount;
  // UI-only metadata: the actual user content remains the durable multimodal API payload.
  delete cloned.origin;
  delete cloned.sourceToolCallId;
  delete cloned.storageId;
  delete cloned.uiStorageId;
  delete cloned.storageOrdinal;
  delete cloned.uiStorageOrder;
  return cloned;
};

const projectFullHistoryToRequestHistory = (messages = fullHistory.value) => {
  const list = Array.isArray(messages) ? messages : [];
  const out = [];
  for (const message of list) {
    if (message?.role === 'system') {
      const projected = toRequestMessageFromFullHistory(message);
      if (projected) out.push(projected);
    }
  }
  let lastCompactIndex = -1;
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (list[index]?.role === 'compaction') {
      lastCompactIndex = index;
      break;
    }
  }
  const startIndex = lastCompactIndex >= 0 ? lastCompactIndex : 0;
  for (let index = startIndex; index < list.length; index += 1) {
    const message = list[index];
    if (!message || message.role === 'system') continue;
    if (message.role === 'compaction' && index !== lastCompactIndex) continue;
    const projected = toRequestMessageFromFullHistory(message);
    if (projected) out.push(projected);
  }
  return out;
};

const reloadConversationWindowFromStore = async ({ activeOnly = true, pageSize = 200, expectedSnapshotId = '' } = {}) => {
  const storage = currentConversationStorage.value;
  if (!storage?.conversationId || !storage?.dirPath) return false;
  const opened = await window.api.openConversation({
    dirPath: storage.dirPath,
    reference: storage.conversationId,
    activeOnly,
    pageSize
  });
  if (expectedSnapshotId) {
    const restoredMarkers = (opened.sessionData?.fullHistory || []).filter((message) => message?.role === 'compaction');
    const uiMarkers = (opened.sessionData?.chat_show || []).filter((message) => message?.role === 'compaction');
    if (restoredMarkers[restoredMarkers.length - 1]?.snapshotId !== expectedSnapshotId || uiMarkers[uiMarkers.length - 1]?.snapshotId !== expectedSnapshotId) {
      throw new Error('压缩检查点保存后校验失败，已保留内存中的压缩结果');
    }
  }
  replaceFullHistory(opened.sessionData?.fullHistory || []);
  if (typeof opened.descriptor?.title === 'string') defaultConversationName.value = opened.descriptor.title;
  chat_show.value = Array.isArray(opened.sessionData?.chat_show) ? opened.sessionData.chat_show : [];
  messageIdCounter.value = chat_show.value.reduce((nextId, message) => Math.max(nextId, (Number(message?.id) || 0) + 1), messageIdCounter.value);
  const paging = opened.sessionData?.conversationStorage || {};
  currentConversationStorage.value = {
    ...storage,
    title: opened.descriptor?.title || storage.title,
    revision: Number(opened.descriptor?.revision) || storage.revision,
    isPaged: paging.isPaged === true,
    loadedFromOrdinal: Number(paging.loadedFromOrdinal) || 0,
    loadedFromUiOrder: Number(paging.loadedFromUiOrder) || 0,
    pageSize: Number(paging.pageSize) || 0,
    hasMore: paging.isPaged === true
  };
  return true;
};

const hydratePagedConversationForCompaction = async () => {
  if (!currentConversationStorage.value?.isPaged) return false;
  await reloadConversationWindowFromStore({ activeOnly: false, pageSize: 0 });
  return true;
};


const findActiveConversationToolResult = (id) => {
  const messages = fullHistory.value;
  for (let index = getOutermostCompactionIndexIn(messages) + 1; index < messages.length; index += 1) {
    const message = messages[index];
    if (message?.role === 'tool' && message.tool_call_id === id) return message;
  }
  return null;
};

const buildRequestHistoryForCurrentConversation = async () => {
  const storage = currentConversationStorage.value;
  const paging = storage?.isPaged ? storage : null;
  if (!paging?.conversationId || !paging?.dirPath) {
    return projectFullHistoryToRequestHistory();
  }
  const result = await window.api.getConversationRequestMessages({
    dirPath: paging.dirPath,
    conversationId: paging.conversationId
  });
  const persisted = Array.isArray(result?.messages) ? result.messages : [];
  const loadedFrom = Math.max(1, Number(paging.loadedFromOrdinal) || 1);
  const prefix = persisted.filter((message) => message?.role !== 'system' && Number(message?.storageOrdinal) < loadedFrom);
  const merged = [...fullHistory.value.filter((message) => message?.role === 'system'), ...prefix, ...fullHistory.value.filter((message) => message?.role !== 'system')];
  return projectFullHistoryToRequestHistory(merged);
};


const appendFullHistory = (...messages) => {
  const nextMessages = messages.filter((message) => message && typeof message === 'object');
  if (!nextMessages.length) return;
  fullHistory.value.push(...nextMessages.map((message) => deepCloneSafe(message)));
};

const replaceFullHistory = (messages = []) => {
  fullHistory.value = Array.isArray(messages)
    ? messages.filter((message) => message && typeof message === 'object').map((message) => deepCloneSafe(message))
    : [];
};


// Keep edit mapping in terms of visible messages so tool records never shift indexes.
// Bounded recovery for a stale UI cache after compaction. It only inspects the latest compacted tail
// and inserts one missing user bubble; never call this from save, serialization, or close paths.
const TAIL_BUBBLE_RECOVERY_LIMIT = 80;
let tailBubbleRecoveryRafId = null;

const normalizeRenderableContent = (content) => {
  if (!Array.isArray(content)) return content ?? null;
  const parts = content.filter((part) => part && !part.isTranscript);
  if (parts.length > 0 && parts.every((part) => part?.type === 'text')) {
    return parts.map((part) => part.text ?? '').join('');
  }
  return parts.map((part) => (
    part?.type === 'text' ? { type: 'text', text: part.text ?? '' } : part
  ));
};

// Recovery aligns visible bubbles, not API/tool metadata. Assistant tool_calls use different
// storage shapes in fullHistory and chat_show, so they must not affect the visual anchor.
const getComparableRenderableSignature = (message = {}, { fromUi = false } = {}) => {
  const source = fromUi ? toHistoryMessageFromUi(message) : toRequestMessageFromFullHistory(message);
  if (!source || !['user', 'assistant'].includes(source.role)) return '';
  return JSON.stringify({
    role: source.role,
    content: normalizeRenderableContent(source.content)
  });
};


const getTailFullHistoryStartIndex = () => {
  const full = Array.isArray(fullHistory.value) ? fullHistory.value : [];
  return Math.max(getOutermostCompactionIndexIn(full) + 1, full.length - TAIL_BUBBLE_RECOVERY_LIMIT);
};

const getTailChatShowStartIndex = () => {
  const ui = Array.isArray(chat_show.value) ? chat_show.value : [];
  return Math.max(0, getOutermostCompactionIndexIn(ui) + 1, ui.length - TAIL_BUBBLE_RECOVERY_LIMIT);
};

const findTailUiMessageIndexBySignature = (signature, occurrenceFromEnd = 1) => {
  if (!signature) return -1;
  const ui = Array.isArray(chat_show.value) ? chat_show.value : [];
  let seen = 0;
  for (let index = ui.length - 1; index >= getTailChatShowStartIndex(); index -= 1) {
    if (getComparableRenderableSignature(ui[index], { fromUi: true }) !== signature) continue;
    seen += 1;
    if (seen === occurrenceFromEnd) return index;
  }
  return -1;
};

const countTailUiMessageSignatures = (signature) => {
  if (!signature) return 0;
  let count = 0;
  for (let index = getTailChatShowStartIndex(); index < chat_show.value.length; index += 1) {
    if (getComparableRenderableSignature(chat_show.value[index], { fromUi: true }) === signature) count += 1;
  }
  return count;
};

const getTailFullSignatureOccurrence = (targetIndex, signature) => {
  if (!signature) return 0;
  let count = 0;
  for (let index = getTailFullHistoryStartIndex(); index <= targetIndex; index += 1) {
    if (getComparableRenderableSignature(fullHistory.value[index]) === signature) count += 1;
  }
  return count;
};

const recoverTailUserBubbleAt = (targetIndex) => {
  const full = fullHistory.value;
  const target = full[targetIndex];
  // Do not clone model-only paths into a bubble when the UI projection differs.
  // Those rows need a verified UI projection, not signature-based display recovery.
  if (target?.role !== 'user' || hasLocalAttachmentPathContext(target.content)) return false;
  const signature = getComparableRenderableSignature(target);
  if (!signature) return false;

  // Preserve duplicate user turns: a matching signature is only present when its full-history
  // occurrence count is already represented in the bounded UI tail.
  const occurrence = getTailFullSignatureOccurrence(targetIndex, signature);
  if (countTailUiMessageSignatures(signature) >= occurrence) return false;

  let insertIndex = -1;
  for (let index = targetIndex + 1; index < full.length && index < targetIndex + TAIL_BUBBLE_RECOVERY_LIMIT; index += 1) {
    if (full[index]?.role === 'tool' || full[index]?.role === 'compaction') continue;
    const nextUiIndex = findTailUiMessageIndexBySignature(getComparableRenderableSignature(full[index]));
    if (nextUiIndex >= 0) {
      insertIndex = nextUiIndex;
      break;
    }
  }
  if (insertIndex < 0) {
    for (let index = targetIndex - 1; index >= getTailFullHistoryStartIndex(); index -= 1) {
      if (full[index]?.role === 'tool' || full[index]?.role === 'compaction') continue;
      const previousUiIndex = findTailUiMessageIndexBySignature(getComparableRenderableSignature(full[index]));
      if (previousUiIndex >= 0) {
        insertIndex = previousUiIndex + 1;
        break;
      }
    }
  }
  if (insertIndex < 0) insertIndex = chat_show.value.length;

  chat_show.value.splice(insertIndex, 0, {
    ...deepCloneSafe(target),
    id: messageIdCounter.value++,
    timestamp: target.timestamp || new Date().toLocaleString('sv-SE')
  });
  return true;
};

// Recover every missing user bubble in the bounded compacted tail, preserving full-history order.
// This intentionally does not rebuild existing UI bubbles or inspect save/close hot paths.
const ensureLatestTailUserBubble = (preferredUiMessage = null) => {
  const preferredSignature = preferredUiMessage?.role === 'user'
    ? getComparableRenderableSignature(preferredUiMessage, { fromUi: true })
    : '';
  let recovered = false;
  for (let index = getTailFullHistoryStartIndex(); index < fullHistory.value.length; index += 1) {
    const message = fullHistory.value[index];
    if (message?.role !== 'user') continue;
    const signature = getComparableRenderableSignature(message);
    if (preferredSignature && signature !== preferredSignature) continue;
    recovered = recoverTailUserBubbleAt(index) || recovered;
  }
  return recovered;
};

const scheduleLatestTailUserBubbleRecovery = () => {
  if (tailBubbleRecoveryRafId !== null) cancelAnimationFrame(tailBubbleRecoveryRafId);
  tailBubbleRecoveryRafId = requestAnimationFrame(() => {
    tailBubbleRecoveryRafId = null;
    if (isClosingWindow.value) return;
    ensureLatestTailUserBubble();
  });
};


// UI metadata is not part of fullHistory. Fill only missing assistant names from adjacent UI bubbles.
// Do not infer a model name when the whole conversation has no recorded assistant name.
const inheritMissingAssistantDisplayNames = () => {
  const messages = Array.isArray(chat_show.value) ? chat_show.value : [];
  let previousAiName = '';
  messages.forEach((message) => {
    if (message?.role !== 'assistant') return;
    const aiName = typeof message.aiName === 'string' ? message.aiName.trim() : '';
    if (aiName) {
      previousAiName = aiName;
    } else if (previousAiName) {
      message.aiName = previousAiName;
    }
  });

  let nextAiName = '';
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== 'assistant') continue;
    const aiName = typeof message.aiName === 'string' ? message.aiName.trim() : '';
    if (aiName) {
      nextAiName = aiName;
    } else if (nextAiName) {
      message.aiName = nextAiName;
    }
  }
};

const projectUiToFullHistoryForLegacyMigration = (messages = []) => {
  const full = [];
  for (const message of (Array.isArray(messages) ? messages : [])) {
    if (!message || typeof message !== 'object') continue;
    if (message.role === 'compaction') {
      full.push({
        role: 'compaction',
        content: String(message.summary || message.content || ''),
        summary: String(message.summary || message.content || ''),
        summaryPrefix: String(message.summaryPrefix || DEFAULT_SUMMARY_PREFIX),
        ...(message.historyPruned ? {historyPruned: true, canRestore: false} : {}),
        snapshotId: message.snapshotId || message.id || `compact_legacy_${full.length}`,
        createdAt: message.createdAt || Date.now()
      });
      continue;
    }
    const projected = toHistoryMessageFromUi(message);
    if (projected) full.push(projected);
    if (message.role === 'assistant') {
      full.push(...toToolResultMessagesFromUiAssistant(message));
    }
  }
  return full;
};

const estimateCompactHistoryTokens = async (messages = []) => {
  if (!window.api?.estimateCompactTokens) return 0;
  const estimate = await window.api.estimateCompactTokens(messages, { modelInput: model.value });
  return Math.max(0, Number(estimate?.tokens) || 0);
};

const splitFullHistoryPrefixAndTail = async (
  messages = fullHistory.value,
  { maxPrefixTokens = 0, keepRecentRounds = 0 } = {}
) => {
  const list = Array.isArray(messages) ? messages : [];
  let windowStart = 0;
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (list[index]?.role === 'compaction') {
      windowStart = index;
      break;
    }
  }
  if (windowStart === 0) {
    const first = list.findIndex((message) => message?.role !== 'system');
    windowStart = first >= 0 ? first : list.length;
  }

  const systemMessages = list.filter((message) => message?.role === 'system');
  const windowMessages = list.slice(windowStart);
  const userStartIndexes = [];
  windowMessages.forEach((message, index) => {
    if (isUserAuthoredMessage(message) && index > 0) userStartIndexes.push(index);
  });
  if (userStartIndexes.length === 0 || !Number.isFinite(Number(maxPrefixTokens)) || maxPrefixTokens <= 0) {
    return { insertIndex: list.length, prefix: [], tail: windowMessages, prefixTokens: 0, tailTokens: await estimateCompactHistoryTokens([...systemMessages, ...windowMessages]), maxPrefixTokens: Math.max(0, Number(maxPrefixTokens) || 0) };
  }

  const budget = Math.floor(Number(maxPrefixTokens));
  const estimatePrefixAt = async (cutIndex) => estimateCompactHistoryTokens([...systemMessages, ...windowMessages.slice(0, cutIndex)]);
  let low = 0;
  let high = userStartIndexes.length - 1;
  let bestCandidate = -1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = userStartIndexes[middle];
    const tokens = await estimatePrefixAt(candidate);
    if (tokens <= budget) {
      bestCandidate = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  if (bestCandidate < 0) {
    return { insertIndex: list.length, prefix: [], tail: windowMessages, prefixTokens: 0, tailTokens: await estimateCompactHistoryTokens([...systemMessages, ...windowMessages]), maxPrefixTokens: budget };
  }

  const thresholdCutIndex = userStartIndexes[bestCandidate];
  const requestedKeepRounds = Math.max(0, Math.floor(Number(keepRecentRounds) || 0));
  // Move the threshold cut backwards by N complete user rounds to keep them verbatim.
  const tailStartUserOrdinal = Math.max(0, bestCandidate - requestedKeepRounds);
  let cutIndex = userStartIndexes[tailStartUserOrdinal] ?? thresholdCutIndex;
  // Never summarize only an existing compaction marker: that would not reduce history.
  const hasRealPrefixMessage = windowMessages
    .slice(0, cutIndex)
    .some((message) => message?.role && message.role !== 'system' && message.role !== 'compaction');
  if (!hasRealPrefixMessage) cutIndex = thresholdCutIndex;

  const prefix = windowMessages.slice(0, cutIndex);
  const tail = windowMessages.slice(cutIndex);
  return {
    insertIndex: windowStart + cutIndex,
    prefix,
    tail,
    prefixTokens: await estimateCompactHistoryTokens([...systemMessages, ...prefix]),
    tailTokens: await estimateCompactHistoryTokens([...systemMessages, ...tail]),
    maxPrefixTokens: budget
  };
};


const getOutermostCompactionIndexIn = (list = []) => {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]?.role === 'compaction') return i;
  }
  return -1;
};

// This computed intentionally depends only on list structure and message roles. Streaming updates
// mutate the last message content, so Vue keeps this projection cached instead of re-scanning history.

const renderedChatMessages = computed(() => {
  const messages = Array.isArray(chat_show.value) ? chat_show.value : [];
  const outermostIndex = compactConfig.value.hideCompactedMessages === false
    ? -1
    : getOutermostCompactionIndexIn(messages);
  const startIndex = outermostIndex >= 0 ? outermostIndex : 0;
  return messages.slice(startIndex).map((message, index) => ({
    message,
    index: startIndex + index
  }));
});


// 旧会话可能只有 [compaction{archivedMessages}]；展开为「完整列表 + 摘要插入」
const migrateInsertStyleChatShow = (messages = []) => {
  const walk = (list = [], allowExpand = true) => {
    const result = [];
    for (const msg of (Array.isArray(list) ? list : [])) {
      if (
        allowExpand &&
        msg?.role === 'compaction' &&
        Array.isArray(msg.archivedMessages) &&
        msg.archivedMessages.length > 0
      ) {
        const hasVisiblePrefix = result.some((m) => m?.role && m.role !== 'system' && m.role !== 'compaction');
        if (!hasVisiblePrefix) {
          result.push(...walk(msg.archivedMessages, true));
          const { archivedMessages, expanded, collapsed, ...rest } = msg;
          result.push({
            ...rest,
            coveredCount: archivedMessages.length
          });
          continue;
        }
      }
      if (msg?.role === 'compaction') {
        const { archivedMessages, expanded, collapsed, ...rest } = msg;
        result.push(rest);
      } else {
        result.push(msg);
      }
    }
    return result;
  };
  return walk(messages, true);
};

/**
 * AI 投影规则：
 * - 系统提示词
 * - 仅最后一层（最外层）summary
 * - 该 summary 之后的消息
 * 关键：assistant.tool_calls[].result 必须还原为独立 role=tool 消息，
 * 否则保存/换模型/sync 后 tool 结果会丢失。
 */
const appendProjectedUiMessage = (out, message) => {
  if (!message || message.role === 'system' || message.role === 'compaction') return;
  // 独立 tool 行（少数场景）直接投影
  if (message.role === 'tool') {
    const projected = toHistoryMessageFromUi(message);
    if (projected) out.push(projected);
    return;
  }
  if (message.role === 'user') {
    const projected = toHistoryMessageFromUi(message);
    if (projected) out.push(projected);
    return;
  }
  if (message.role === 'assistant') {
    const projected = toHistoryMessageFromUi(message);
    if (projected) out.push(projected);
    // 从 UI 气泡还原 tool 返回
    const toolMsgs = toToolResultMessagesFromUiAssistant(message);
    if (toolMsgs.length) out.push(...toolMsgs);
  }
};

const projectCascadeToHistory = (messages = []) => {
  const list = Array.isArray(messages) ? messages : [];
  const out = [];

  for (const message of list) {
    if (message?.role === 'system') {
      const projected = toHistoryMessageFromUi(message);
      if (projected) out.push(projected);
    }
  }

  const lastCompactIdx = getOutermostCompactionIndexIn(list);
  if (lastCompactIdx < 0) {
    for (const message of list) {
      appendProjectedUiMessage(out, message);
    }
    return out;
  }

  const summaryProjected = toHistoryMessageFromUi(list[lastCompactIdx]);
  if (summaryProjected) out.push(summaryProjected);

  for (let i = lastCompactIdx + 1; i < list.length; i += 1) {
    const message = list[i];
    if (!message || message.role === 'system') continue;
    // 只认最后一层 summary；其后若还有旧 compaction 标记，跳过其自身，仍保留后续真实消息
    if (message.role === 'compaction') continue;
    appendProjectedUiMessage(out, message);
  }
  return out;
};

// Only bootstrap legacy input when the canonical transcript is missing.
const rehydrateHistoryToolsIfNeeded = () => {
  if (fullHistory.value.length > 0) return false;
  const projected = projectCascadeToHistory(chat_show.value);
  if (!projected.length) return false;
  replaceFullHistory(projected);
  return true;
};

const getOutermostCompactionIndex = () => getOutermostCompactionIndexIn(chat_show.value);

const canRestoreCompactMarker = (message = null) => {
  const outermostIndex = getOutermostCompactionIndex();
  if (outermostIndex < 0) return false;
  if (chat_show.value[outermostIndex]?.historyPruned) return false;
  if (!message) return true;
  const snapshotId = message?.snapshotId || message?.id;
  const outermost = chat_show.value[outermostIndex];
  if (!snapshotId) return outermostIndex >= 0;
  return outermost?.snapshotId === snapshotId || outermost?.id === snapshotId;
};

const markOutermostCanRestore = () => {
  const outermost = getOutermostCompactionIndex();
  chat_show.value = chat_show.value.map((msg, idx) => {
    if (msg?.role !== 'compaction') return msg;
    return { ...msg, canRestore: idx === outermost && !msg.historyPruned };
  });
};

const compactToolSchemaTokenCache = new Map();
const estimateCurrentDynamicToolPrompt = async () => {
  if (!window.api?.estimateCompactTokens) {
    return { systemPromptTokens: 0, schemaTokens: 0, totalTokens: 0 };
  }
  let activeTools = await getRequestMcpTools();
  if (sessionSkillIds.value.length > 0) {
    try {
      const runtimeSkillPath = await getRuntimeSkillPath();
      if (runtimeSkillPath) {
        const skillTool = await window.api.getSkillToolDefinition(runtimeSkillPath, sessionSkillIds.value);
        if (skillTool) activeTools.push(skillTool);
      }
    } catch (error) {
      console.warn('[compact] skill tool token estimate skipped:', error);
    }
  }
  const runtimePrompt = generateMcpSystemPrompt(activeTools,
    activeRemoteCommand.value?.autoApproveTools === true || isAutoApproveTools.value);
  const overheadMessages = runtimePrompt ? [{ role: 'system', content: runtimePrompt }] : [];
  let schemaTokens = 0;
  if (activeTools.length > 0) {
    const schemaText = JSON.stringify(normalizeToolsForRequest(activeTools));
    if (compactToolSchemaTokenCache.has(schemaText)) {
      schemaTokens = compactToolSchemaTokenCache.get(schemaText);
    } else {
      const estimate = await window.api.estimateCompactTokens([{ role: 'system', content: schemaText }], { modelInput: model.value });
      schemaTokens = Math.max(0, Number(estimate?.tokens) || 0);
      compactToolSchemaTokenCache.clear();
      compactToolSchemaTokenCache.set(schemaText, schemaTokens);
    }
  }
  const promptEstimate = overheadMessages.length
    ? await window.api.estimateCompactTokens(overheadMessages, { modelInput: model.value })
    : { tokens: 0 };
  const systemPromptTokens = Math.max(0, Number(promptEstimate?.tokens) || 0);
  return {
    systemPromptTokens,
    schemaTokens,
    totalTokens: systemPromptTokens + schemaTokens
  };
};

const estimateCurrentDynamicRequestOverhead = async () => (
  (await estimateCurrentDynamicToolPrompt()).totalTokens
);

let promptTokenBreakdownJob = null;
const refreshPromptTokenBreakdown = () => {
  if (promptTokenBreakdownJob) return promptTokenBreakdownJob;
  const conversationId = currentConversationStorage.value?.conversationId;
  const modelInput = model.value;
  const isCurrent = () => currentConversationStorage.value?.conversationId === conversationId && model.value === modelInput;
  promptTokenBreakdown.value = { ...promptTokenBreakdown.value, loading: true, error: '' };
  const job = (async () => {
    try {
      const requestMessages = await buildRequestHistoryForCurrentConversation();
      if (!isCurrent()) return;
      // Only the current, not-yet-canonical assistant may supplement the request window.
      // Never use the UI message list as a substitute for paged canonical history.
      const streamingBubble = loading.value && activeAssistantTurnMeta
        ? chat_show.value.find((message) => message?.id === activeAssistantTurnMeta.assistantMessageId)
        : null;
      if (streamingBubble?.storageId && !streamingBubble.isPreparing
        && !fullHistory.value.some((message) => message?.storageId === streamingBubble.storageId)) {
        const streamingMessage = toHistoryMessageFromUi(streamingBubble);
        if (streamingMessage) requestMessages.push(deepCloneSafe(streamingMessage));
      }
      const systemMessages = requestMessages.filter((message) => message?.role === 'system');
      const conversationMessages = requestMessages.filter((message) => message?.role !== 'system');
      const [systemEstimate, conversationEstimate, toolPrompt] = await Promise.all([
        window.api.estimateCompactTokens(systemMessages, { modelInput }),
        window.api.estimateCompactTokens(conversationMessages, { modelInput }),
        estimateCurrentDynamicToolPrompt()
      ]);
      const systemTokens = Math.max(0, Number(systemEstimate?.tokens) || 0);
      const conversationTokens = Math.max(0, Number(conversationEstimate?.tokens) || 0);
      const toolTokens = Math.max(0, Number(toolPrompt?.totalTokens) || 0);
      if (!isCurrent()) return;
      promptTokenBreakdown.value = {
        loading: false,
        error: '',
        systemTokens,
        conversationTokens,
        toolTokens,
        effectiveTokens: systemTokens + conversationTokens + toolTokens,
        updatedAt: Date.now()
      };
    } catch (error) {
      if (isCurrent()) promptTokenBreakdown.value = {
        ...promptTokenBreakdown.value,
        loading: false,
        error: error?.message || String(error)
      };
    }
  })().finally(() => {
    if (promptTokenBreakdownJob === job) {
      promptTokenBreakdownJob = null;
      promptTokenBreakdown.value = { ...promptTokenBreakdown.value, loading: false };
    }
  });
  promptTokenBreakdownJob = job;
  return job;
};


const getCompactTokenSnapshot = async (messagesForAi) => {
  // 自动压缩只看本地估算：压缩后对 summary + 尾部原文重新 estimate，
  // 避免沿用压缩前 assistant.tokenUsage.total_tokens 导致立刻二次压缩。
  let localTokens = 0;
  if (window.api?.estimateCompactTokens) {
    const estimate = await window.api.estimateCompactTokens(messagesForAi ?? await buildRequestHistoryForCurrentConversation(), { modelInput: model.value });
    localTokens = Math.max(0, Number(estimate?.tokens) || 0);
  }
  const requestOverheadTokens = await estimateCurrentDynamicRequestOverhead();
  return {
    localTokens,
    requestOverheadTokens,
    usageTotalTokens: 0,
    activeTokens: localTokens + requestOverheadTokens
  };
};

const shouldCompactNow = async (messagesForAi) => {
  if (!window.api?.shouldAutoCompact) return false;
  const tokenSnapshot = await getCompactTokenSnapshot(messagesForAi);
  const contextLength = Number(compactConfig.value.contextLength) || 0;
  const triggerRatio = Number(compactConfig.value.triggerRatio) || 0;
  const decision = await window.api.shouldAutoCompact({
    activeTokens: tokenSnapshot.activeTokens,
    contextLength,
    triggerRatio,
    autoCompactEnabled: true
  });
  return Boolean(decision?.should);
};

// 当前 AI 可见窗口起点：最后一个 compaction（含），否则第一个非 system。
const findAiWindowStartIndex = (list = []) => {
  const lastCompact = getOutermostCompactionIndexIn(list);
  if (lastCompact >= 0) return lastCompact;
  for (let i = 0; i < list.length; i += 1) {
    if (list[i]?.role !== 'system') return i;
  }
  return 0;
};

/**
 * 在「AI 可见窗口」内切 prefix/tail。
 * UI 不删除 prefix，只在 prefix 后插入 summary。
 */
const splitAiWindowPrefixAndTail = (messages, fullInsertIndex) => {
  const target = fullHistory.value[fullInsertIndex];
  const windowStart = findAiWindowStartIndex(messages);
  const matches = [];
  for (let index = windowStart; index < messages.length; index++) {
    const ui = messages[index];
    if (!isUserAuthoredMessage(ui)) continue;
    if (target?.storageId && ui.storageId && ui.storageId !== target.storageId) continue;
    if (resolveLiveConversationMutationTarget(index) === fullInsertIndex) matches.push(index);
  }
  if (matches.length !== 1) throw new Error('无法唯一定位保留消息，已停止压缩以保护会话历史');
  const insertIndex = matches[0];
  return { insertIndex, prefix: messages.slice(windowStart, insertIndex) };
};

// UI：在 insertIndex 插入一条压缩消息；压缩前消息全部保留可见。
const applyCascadeCompactStep = (marker, insertIndex, prefix, fullInsertIndex = insertIndex) => {
  const nextMarker = {
    id: messageIdCounter.value++,
    role: 'compaction',
    content: marker?.summary || marker?.content || '',
    summary: marker?.summary || marker?.content || '',
    summaryPrefix: marker?.summaryPrefix || DEFAULT_SUMMARY_PREFIX,
    snapshotId: marker?.snapshotId || `compact_${Date.now()}`,
    createdAt: marker?.createdAt || Date.now(),
    canRestore: true,
    // 仅作备份/调试；UI 已保留原文，还原时删除该 marker 即可
    coveredCount: Array.isArray(prefix) ? prefix.length : 0,
    timestamp: new Date().toLocaleString('sv-SE')
  };

  const safeIndex = Math.max(0, Math.min(Number(insertIndex) || 0, chat_show.value.length));
  chat_show.value = [
    ...chat_show.value.slice(0, safeIndex),
    nextMarker,
    ...chat_show.value.slice(safeIndex)
  ];
  markOutermostCanRestore();
  const safeFullInsertIndex = Math.max(0, Math.min(Number(fullInsertIndex) || 0, fullHistory.value.length));
  fullHistory.value.splice(safeFullInsertIndex, 0, {
    role: 'compaction',
    content: nextMarker.summary,
    summary: nextMarker.summary,
    summaryPrefix: nextMarker.summaryPrefix,
    snapshotId: nextMarker.snapshotId,
    createdAt: nextMarker.createdAt
  });
  compactArchives.value = [...compactArchives.value, {
    id: nextMarker.snapshotId,
    createdAt: nextMarker.createdAt,
    summary: nextMarker.summary,
    markerId: nextMarker.id,
    insertIndex: safeIndex
  }].slice(-50);
};

const pruneCompactHistory = async (snapshotId, manual) => {
  const storage = currentConversationStorage.value;
  if (!storage?.conversationId || !storage.dirPath) throw new Error('请先保存会话');
  if (manual && !ensureLocalConversationWriteAccess(true)) return;
  if (manual && !await executeAutoSaveRequest({force: true, version: ++sessionMutationVersion, reason: 'before-prune'})) {
    throw new Error('保存会话失败，未清理');
  }
  await conversationWriteQueue.run(async () => {
    const current = currentConversationStorage.value;
    if (current?.conversationId !== storage.conversationId || current.dirPath !== storage.dirPath ||
        chat_show.value[getOutermostCompactionIndex()]?.snapshotId !== snapshotId) throw new Error('会话已变化');
    if (manual && !ensureLocalConversationWriteAccess(true)) return;
    const result = await window.api.pruneConversationCompaction({
      dirPath: current.dirPath, conversationId: current.conversationId, expectedRevision: current.revision, snapshotId, manual
    });
    if (!result.changed || currentConversationStorage.value?.conversationId !== current.conversationId) return;
    currentConversationStorage.value = {...current, revision: result.revision};
    compactArchives.value = compactArchives.value.filter(item => result.retainedIds.includes(item.id));
    if (manual) {
      const trim = list => {
        const index = list.findIndex(item => item.role === 'compaction' && item.snapshotId === snapshotId);
        if (index < 0) return list;
        const marker = {...list[index], historyPruned: true, canRestore: false};
        delete marker.archivedMessages;
        return [...list.slice(0, index).filter(item => item.role === 'system'), marker, ...list.slice(index + 1)];
      };
      replaceFullHistory(trim(fullHistory.value));
      chat_show.value = trim(chat_show.value);
      collapsedMessages.value.clear();
    }
    await reloadConversationWindowFromStore({activeOnly: true, expectedSnapshotId: snapshotId});
    markOutermostCanRestore();
    if (manual) showDismissibleMessage.success(result.reclaimPending ? '历史已清理，磁盘空间暂未完全回收' : '已清理压缩历史');
  });
};

const handleClearCompactHistory = async () => {
  if (loading.value || compacting.value || !canRestoreCompact.value) return;
  const snapshotId = chat_show.value[getOutermostCompactionIndex()]?.snapshotId;
  const storage = currentConversationStorage.value;
  if (!storage?.conversationId) return showDismissibleMessage.info('请先保存会话');
  try {
    await ElMessageBox.confirm('将永久删除最新摘要之前的原始消息、旧摘要及不再使用的附件。保留系统提示、最新摘要和后续消息，清理后无法解压还原。',
      '清理压缩历史', {type: 'warning', confirmButtonText: '永久清理', cancelButtonText: '取消'});
  } catch { return; }
  if (loading.value || compacting.value || currentConversationStorage.value?.conversationId !== storage.conversationId) return;
  compacting.value = true;
  try { await pruneCompactHistory(snapshotId, true); }
  catch (error) { showDismissibleMessage.error(`清理压缩历史异常：${error.message}`); }
  finally { compacting.value = false; }
};

const handleRestoreCompact = async (payload = null) => {
  if (compacting.value) {
    showDismissibleMessage.warning('压缩进行中，暂不可恢复');
    return;
  }

  const outermostIndex = getOutermostCompactionIndex();
  if (outermostIndex < 0) {
    showDismissibleMessage.info('没有可恢复的压缩检查点');
    return;
  }

  const requestedId = typeof payload === 'string'
    ? payload
    : (payload?.snapshotId || payload?.id || '');
  const outermost = chat_show.value[outermostIndex];
  if (outermost.historyPruned) return showDismissibleMessage.info('压缩前的历史已清理');
  if (requestedId && outermost?.snapshotId !== requestedId && outermost?.id !== requestedId) {
    showDismissibleMessage.warning('请先恢复更外层的压缩，再恢复内层（级联还原）');
    return;
  }

  try {
    await ElMessageBox.confirm(
      '将移除最外层压缩摘要。压缩前消息本就在列表中，移除后 AI 将重新看到更早的上下文。',
      '恢复压缩前',
      {
        type: 'warning',
        confirmButtonText: '恢复',
        cancelButtonText: '取消'
      }
    );
  } catch {
    return;
  }

  const storage = currentConversationStorage.value;
  if (storage?.format === 'sqlite' && storage?.conversationId && storage?.dirPath) {
    if (!ensureLocalConversationWriteAccess(true)) return;
    try {
      const restored = await window.api.restoreConversationCompaction({
        dirPath: storage.dirPath,
        conversationId: storage.conversationId,
        snapshotId: outermost.snapshotId || outermost.id,
        expectedRevision: storage.revision,
        holderInstanceId: conversationInstanceId,
        leaseEpoch: conversationLease.value?.leaseEpoch,
        pageSize: 200
      });
      const sessionData = restored?.sessionData || {};
      const paging = sessionData.conversationStorage || {};
      replaceFullHistory(Array.isArray(sessionData.fullHistory) ? sessionData.fullHistory : []);
      chat_show.value = Array.isArray(sessionData.chat_show) ? sessionData.chat_show : [];
      compactArchives.value = Array.isArray(sessionData.compactArchives)
        ? sessionData.compactArchives
        : compactArchives.value.filter((item) => item?.id !== outermost.snapshotId);
      currentConversationStorage.value = {
        ...storage,
        title: restored?.descriptor?.title || storage.title,
        revision: Number(restored?.descriptor?.revision) || storage.revision,
        isPaged: paging.isPaged === true,
        loadedFromOrdinal: Number(paging.loadedFromOrdinal) || 0,
        loadedFromUiOrder: Number(paging.loadedFromUiOrder) || 0,
        pageSize: Number(paging.pageSize) || 0,
        hasMore: paging.isPaged === true
      };
      markOutermostCanRestore();
      await nextTick();
      scrollToBottom();
      showDismissibleMessage.success('已还原最外层压缩');
      return;
    } catch (error) {
      showDismissibleMessage.error(`恢复压缩失败: ${error?.message || error}`);
      return;
    }
  }

  // Legacy JSON sessions keep the complete transcript in memory, so removing the marker is sufficient.
  chat_show.value = [
    ...chat_show.value.slice(0, outermostIndex),
    ...chat_show.value.slice(outermostIndex + 1)
  ];
  markOutermostCanRestore();
  fullHistory.value = fullHistory.value.filter((message) => (
    message?.role !== 'compaction' || (message?.snapshotId || message?.id) !== outermost.snapshotId
  ));
  compactArchives.value = compactArchives.value.filter((item) => item?.id !== outermost.snapshotId);
  scheduleAutoSave({ reason: 'compact-restored', immediate: true });
  showDismissibleMessage.success('已还原最外层压缩');
};

const runConversationCompact = async ({
  manual = true,
  // 工具循环中：允许在 loading 时压缩，避免 tool 轮次撞上下文上限
  allowDuringLoading = false,
  quiet = false
} = {}) => {
  let hydratedPagedConversation = false;
  let hasUnpersistedCompaction = false;
  let expectedSnapshotId = '';

  if (compacting.value) return false;
  if (loading.value && !allowDuringLoading) {
    if (!quiet) showDismissibleMessage.warning('请等待当前回复完成后再压缩');
    return false;
  }
  if (!window.api?.runConversationCompact) {
    if (!quiet) showDismissibleMessage.error('压缩能力不可用');
    return false;
  }
  if (!Array.isArray(chat_show.value) || chat_show.value.length === 0) {
    if (!quiet && manual) showDismissibleMessage.info('当前没有可压缩的会话内容');
    return false;
  }

  // Full API history is the compression source; paged DB sessions hydrate only for the compact transaction.
  hydratedPagedConversation = await hydratePagedConversationForCompaction();
  rehydrateHistoryToolsIfNeeded();

  compacting.value = true;
  compactProgress.value = { percent: 2, message: '准备级联压缩…', stage: 'prepare' };
  compactAbortController = new AbortController();
  // 发送区仅 loading 时用户不易感知原因；气泡提示当前在做会话压缩
  showDismissibleMessage({
    message: manual ? '正在进行会话压缩，请稍候…' : '上下文将超限，正在自动压缩会话…',
    type: 'info',
    duration: 2500
  });

  try {
    // 无层数上限：每步将超阈值前缀有损压成单条 summary，直到低于阈值、无前缀或用户取消
    let steps = 0;
    let didAny = false;

    while (true) {
      if (compactAbortController?.signal?.aborted) {
        const abortError = new Error('Aborted');
        abortError.name = 'AbortError';
        throw abortError;
      }

      steps += 1;
      const projected = projectFullHistoryToRequestHistory();

      // 手动首步强制压一次；工具轮/自动轮只按阈值判断
      const need = manual && steps === 1 && !allowDuringLoading
        ? true
        : await shouldCompactNow(projected);
      if (!need) {
        // 未执行任何压缩时 steps 回退，避免成功文案显示虚高步数
        if (!didAny) steps = 0;
        else steps -= 1;
        break;
      }

      const maxPrefixTokens = Math.floor(
        Number(compactConfig.value.contextLength || 0)
        * Number(compactConfig.value.triggerRatio || 0)
      );
      const fullSplit = await splitFullHistoryPrefixAndTail(fullHistory.value, {
        maxPrefixTokens,
        keepRecentRounds: compactConfig.value.keepRecentRounds
      });
      const { insertIndex: fullInsertIndex, prefix } = fullSplit;
      if (!prefix.length) {
        if (manual && steps === 1 && !quiet) {
          showDismissibleMessage.info('可压缩前缀不足，已跳过');
        }
        if (!didAny) steps = 0;
        else steps -= 1;
        break;
      }

      const uiSplit = splitAiWindowPrefixAndTail(chat_show.value, fullInsertIndex);
      const retainedMessage = fullHistory.value[fullInsertIndex];
      // 无限级联：进度按步渐进，上限 96%，避免依赖固定层数
      const progressBase = Math.min(88, 4 + (steps - 1) * 6);
      const progressSpan = 8;
      compactProgress.value = {
        percent: progressBase + 1,
        message: `级联压缩第 ${steps} 层…`,
        stage: 'cascade'
      };

      // Summary is an ordinary request over the exact API-level prefix being covered.
      const result = await window.api.runConversationCompact({
        messages: [
          ...fullHistory.value.filter((message) => message?.role === 'system'),
          ...prefix
        ],
        modelValue: model.value,
        agentName: CODE.value || '__DEFAULT__',
        provider: resolveProviderByModelValue(model.value),
        config: compactConfig.value,
        stream: (currentConfig.value.prompts?.[CODE.value]?.stream ?? true) && !selectedVoice.value,
        signal: compactAbortController.signal,
        progressBase,
        progressSpan,
        onProgress: (payload) => {
          compactProgress.value = {
            percent: Number(payload?.percent) || compactProgress.value.percent || 0,
            message: payload?.message || compactProgress.value.message || '',
            stage: payload?.stage || ''
          };
        }
      });

      if (result?.ok === false) {
        throw new Error(result?.error?.message || 'compact_failed');
      }

      const marker = result.marker || {
        summary: result.summary,
        snapshotId: result.snapshotId,
        summaryPrefix: result.summaryPrefix
      };
      // UI keeps the original messages; fullHistory receives the checkpoint at the same logical cut.
      if (retainedMessage !== fullHistory.value[fullInsertIndex] ||
          splitAiWindowPrefixAndTail(chat_show.value, fullInsertIndex).insertIndex !== uiSplit.insertIndex) {
        throw new Error('压缩期间消息边界发生变化，请重试');
      }
      applyCascadeCompactStep(marker, uiSplit.insertIndex, uiSplit.prefix, fullInsertIndex);
      hasUnpersistedCompaction = true;
      expectedSnapshotId = fullHistory.value[fullInsertIndex]?.snapshotId || '';
      didAny = true;

      if (result.modelConfig) {
        const currentConfig = compactConfig.value;
        const preserveManualContext = currentConfig.contextLengthManual === true
          || currentConfig.contextLengthSource === 'manual';
        compactConfig.value = {
          ...currentConfig,
          ...result.modelConfig,
          ...(preserveManualContext
            ? {
                contextLength: currentConfig.contextLength,
                contextLengthManual: true,
                contextLengthSource: 'manual',
                triggerRatio: currentConfig.triggerRatio
              }
            : {})
        };
      }
      // 继续循环：若仍超阈值则再压一层，直至阈值以下
    }

    if (!didAny) {
      if (manual && !quiet) showDismissibleMessage.info('当前上下文未超过阈值，无需压缩');
      return false;
    }

    autoCompactSuppressedForTurn.value = false;
    // Persist first, then always reload only the active SQLite window. Canonical compressed prefixes
    // stay untouched in SQLite but no longer remain reactive in this renderer after compaction.
    const saved = await executeAutoSaveRequest({ reason: 'conversation-compacted', force: true, version: ++sessionMutationVersion });
    if (saved !== true) {
      throw new Error('压缩结果保存失败，已保留内存中的压缩结果，请重试保存');
    }
    if (!expectedSnapshotId) throw new Error('压缩检查点缺失，无法确认压缩结果');
    const restored = await reloadConversationWindowFromStore({ activeOnly: true, pageSize: 200, expectedSnapshotId });
    if (restored !== true) throw new Error('压缩结果重载失败');
    hasUnpersistedCompaction = false;
    if (window.api.pruneConversationCompaction) {
      try { await pruneCompactHistory(expectedSnapshotId, false); }
      catch (error) { showDismissibleMessage.warning(`压缩已保存，旧历史清理异常：${error.message}`); }
    }
    await refreshPromptTokenBreakdown();
    if (!quiet) {
      showDismissibleMessage.success(manual ? `手动级联压缩完成（${steps} 步）` : `自动级联压缩完成（${steps} 步）`);
    }
    return true;
  } catch (error) {
    // 仅认定本地压缩控制器已真实中止为用户取消；网关返回的 abort 文案仍是请求失败。
    const cancelledByUser = compactAbortController?.signal?.aborted === true;
    if (cancelledByUser) {
      if (!manual) autoCompactSuppressedForTurn.value = true;
      if (!quiet) showDismissibleMessage.info('已取消压缩');
      return false;
    }
    if (!quiet) showDismissibleMessage.error(`压缩失败: ${error?.message || error}`);
    return false;
  } finally {
    if (hydratedPagedConversation && !hasUnpersistedCompaction && currentConversationStorage.value?.isPaged === false) {
      await reloadConversationWindowFromStore({ activeOnly: true, pageSize: 200 }).catch(() => {});
    }
    compacting.value = false;
    compactAbortController = null;
    compactProgress.value = { percent: 0, message: '', stage: '' };
  }
};

// 工具循环内：tool 结果写回后、下一轮 AI 请求前检测并压缩
const maybeAutoCompactBeforeNextRequest = async ({ reason = 'pre-request', onCompacting, requestMessages = null } = {}) => {
  if (autoCompactSuppressedForTurn.value) {
    autoCompactSuppressedForTurn.value = false;
    return false;
  }
  if (compacting.value) return false;
  if (compactConfig.value.autoCompactEnabled === false) return false;
  try {
    // The first user request already has an immutable, canonical request DTO. Tool-loop
    // continuations still rehydrate before projection because their tool result may be new.
    if (!Array.isArray(requestMessages)) rehydrateHistoryToolsIfNeeded();
    const messagesForCheck = Array.isArray(requestMessages)
      ? requestMessages
      : await buildRequestHistoryForCurrentConversation();
    const need = await shouldCompactNow(messagesForCheck);
    if (!need) return false;
    onCompacting?.();
    const ok = await runConversationCompact({
      manual: false,
      allowDuringLoading: true,
      quiet: true
    });
    if (ok) {
      // 压缩后投影会变短；确保 tool 仍完整
      rehydrateHistoryToolsIfNeeded();
      scheduleAutoSave({ reason: `compacted-${reason}`, immediate: true });
      showDismissibleMessage.success('上下文已自动压缩，继续处理…');
    }
    return ok;
  } catch (error) {
    console.warn('[compact] pre-request compact failed:', error);
    return false;
  }
};

const maybeAutoCompactAfterTurn = async () => {
  if (autoCompactSuppressedForTurn.value) {
    autoCompactSuppressedForTurn.value = false;
    return;
  }
  if (compacting.value) return;
  // 回合结束后 loading 通常已 false；若仍 true 也允许压缩
  if (compactConfig.value.autoCompactEnabled === false) return;
  try {
    rehydrateHistoryToolsIfNeeded();
    const need = await shouldCompactNow(await buildRequestHistoryForCurrentConversation());
    if (need) {
      await runConversationCompact({
        manual: false,
        allowDuringLoading: true
      });
    }
  } catch (error) {
    console.warn('[compact] auto compact after turn failed:', error);
  } finally {
    autoCompactSuppressedForTurn.value = false;
  }
};

const applyTokenUsageToAssistantMessage = (chatShowIndex, tokenUsage) => {
  const normalizedUsage = normalizeAssistantTokenUsage(tokenUsage);
  if (!normalizedUsage || chatShowIndex < 0) return null;

  const bubble = chat_show.value[chatShowIndex];
  if (bubble?.role === 'assistant') {
    bubble.tokenUsage = normalizedUsage;
  }
  return normalizedUsage;
};


const currentProviderID = ref(defaultConfig.config.providerOrder[0]);
const base_url = ref("");
const api_key = ref("");
// Keep only the canonical transcript and UI projection in memory. Request DTOs are transient.
const fullHistory = ref([]);
const chat_show = ref([]);
const loading = ref(false);
const editingMessageId = ref(null);
const conversationAppContext = getCurrentInstance().appContext;
const compacting = ref(false);
const compactProgress = ref({ percent: 0, message: '', stage: '' });

// Invalidate stale async config loads whenever the active compact settings change.
let compactConfigLoadVersion = 0;
let compactConfigModelValue = '';

const compactConfig = ref({
  autoCompactEnabled: true,
  triggerRatio: 0.9,
  contextLength: 262144,
  contextLengthSource: 'default',
  contextLengthManual: false,
  keepRecentRounds: 3,
  hideCompactedMessages: true,
  compactPrompt: '',
  resolvedId: ''
});
const activeWorkMessageId = computed(() => loading.value && chat_show.value.at(-1)?.role === 'assistant' ? chat_show.value.at(-1).id : null);
const workTimeline = computed(() => projectWorkProcess(renderedChatMessages.value, activeWorkMessageId.value));
const timelineEntries = computed(() => buildTurnRows(workTimeline.value.rows));
const expandedWork = ref(new Set());
const selectedTimelineMessageId = ref(null);
const selectedTimelineMode = ref('');
const selectTimelineMessage = (id, mode = '') => {
  selectedTimelineMessageId.value = id;
  selectedTimelineMode.value = mode;
};
const workNow = ref(Date.now());
watch(loading, (busy, _old, onCleanup) => {
  if (!busy) return;
  workNow.value = Date.now();
  const timer = setInterval(() => { workNow.value = Date.now(); }, 1000);
  onCleanup(() => clearInterval(timer));
});
const setWorkExpanded = (id, expanded) => {
  if (!expanded && workTimeline.value.parents.get(editingMessageId.value) === id) return;
  const next = new Set(expandedWork.value);
  if (expanded) next.add(id);
  else next.delete(id);
  expandedWork.value = next;
};
const toggleWork = (id, event, fromBottom = false) => {
  isSticky.value = false;
  const work = event.currentTarget?.closest?.('.work-process');
  const header = work?.querySelector('.work-process-toggle') || event.currentTarget;
  const reply = work?.nextElementSibling;
  // Collapsing from the bottom keeps the reply body in place; collapsing from
  // the header keeps the header in place, as before.
  const anchor = fromBottom && reply?.classList?.contains('chat-message') ? reply : header;
  return keepMessageAnchor(anchor, () => setWorkExpanded(id, !expandedWork.value.has(id)));
};
const interactiveMessageIds = computed(() => chat_show.value
  .filter(message => message?.tool_calls?.some(tool => ['choosing', 'waiting'].includes(tool.approvalStatus)))
  .map(message => workTimeline.value.parents.get(message.id) ?? message.id));
const chatViewport = useConversationViewport({
  entries: timelineEntries,
  scrollport: () => chatContainerRef.value?.$el,
  visible: computed(() => !conversationUiHidden.value),
  sticky: isSticky,
  startPinned: jumpingToConversationStart,
  pinned: computed(() => [editingMessageId.value, activeWorkMessageId.value].map(id => workTimeline.value.parents.get(id) ?? id).concat(interactiveMessageIds.value)),
});
const viewportRows = computed(() => chatViewport.rows.value.map(row => row.kind !== 'work' ? row : ({
  ...row,
  heading: workProcessHeading(row, activeWorkMessageId.value,
    row.items.at(-1)?.message.id === activeWorkMessageId.value ? workNow.value : null),
})));
const workSelection = useWorkSelection(viewportRows, expandedWork, selectTimelineMessage);
const { menu: workMenu, selected: selectedSteps, range: workRange } = workSelection;

function expandSelectedWork() {
  const id = workRange.value?.id;
  workSelection.cancel();
  if (id) setWorkExpanded(id, true);
}

function copySelectedWork(image = false) {
  const parts = selectedSteps.value.map(item => workSelection.components.get(item.message));
  if (!parts.length || parts.some(part => !part)) return;
  if (image) parts[0].onCopyImage(parts.map(part => part.snapshotMessage));
  else handleCopyText(parts.map(part => part.getCopyText()).filter(Boolean).join('\n\n'));
  workSelection.cancel();
}

const viewportHeight = computed(() => chatViewport.layout.value.total);
const compactArchives = ref([]);
const promptTokenBreakdown = ref({
  loading: false,
  error: '',
  systemTokens: 0,
  conversationTokens: 0,
  toolTokens: 0,
  effectiveTokens: 0,
  updatedAt: 0
});

const autoCompactSuppressedForTurn = ref(false);
let compactAbortController = null;
const prompt = ref("");
const signalController = ref(null);
const activeAssistantTurnId = ref(0);
const fileList = ref([]);
const zoomLevel = ref(1);
const collapsedMessages = ref(new Set());
const defaultConversationName = ref("");

const sessionCreatedAt = ref(new Date().toISOString());
const currentConversationStorage = ref(null);
const temporaryConversation = ref(false);
watch(() => currentConversationStorage.value?.conversationId, (id, previous) => {
  if (previous && id !== previous) {
    workSelection.clear();
    expandedWork.value = new Set();
    selectTimelineMessage(null);
  }
});
const conversationReadOnly = ref(false);
const mobileControlActive = ref(false);

const desktopTakeoverPending = ref(false);
const controlTransferPending = ref(false);
const requestDesktopTakeover = async () => {
  try {
    await ElMessageBox.confirm('接管后由 Desktop 控制，当前请求继续运行，Mobile 将变为只读。', '接管会话', {type: 'warning', confirmButtonText: '接管', cancelButtonText: '取消'});
    const result = await window.api.takeoverRemoteConversation(currentConversationStorage.value?.conversationId, true);
    if (result?.ok === false) throw new Error(result.error || 'remote_desktop_takeover_failed');
  } catch (error) {
    if (error !== 'cancel' && error !== 'close') showDismissibleMessage.error('接管未完成，请等待当前窗口保存后重试。');
  }
};
const conversationLeasePending = ref(false);
const conversationLease = ref(null);
const conversationInstanceId = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
  ? crypto.randomUUID()
  : `window_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
let conversationLeaseHeartbeatTimer = null;

const remoteConversationDeleted = ref(false);
let conversationStatusSyncTimer = null;
let lastConversationStatusFingerprint = '';

const buildConversationWindowStatus = () => ({

  dirPath: currentConversationStorage.value?.dirPath || '',
  conversationId: typeof currentConversationStorage.value?.conversationId === 'string'
    ? currentConversationStorage.value.conversationId
    : '',
  localConversationSaved: currentConversationStorage.value?.format === 'sqlite'
    && currentConversationStorage.value?.storageMode === 'local' && !remoteConversationDeleted.value,
  summonedConversationSaved: Boolean(summonConversationOwnerId && summonConversationOwnerId === conversationOwnerId.value
    && currentConversationStorage.value?.format === 'sqlite'
    && currentConversationStorage.value?.storageMode === 'local' && !remoteConversationDeleted.value),
  title: typeof defaultConversationName.value === 'string' ? defaultConversationName.value : '',
  revision: Math.max(0, Number(currentConversationStorage.value?.revision) || 0),
  busy: loading.value || compacting.value || isPreparingSend.value,
  generating: loading.value,
  compacting: compacting.value,
  readOnly: conversationReadOnly.value,
  mobileControlled: mobileControlActive.value,
  leasePending: conversationLeasePending.value,
  rendererReady: remoteCommandAdapterReady.value && isWindowBootstrapped.value
});

const scheduleConversationWindowStatusSync = () => {
  if (!isWindowBootstrapped.value || !window.api?.updateConversationWindowStatus) return;
  if (conversationStatusSyncTimer) clearTimeout(conversationStatusSyncTimer);
  conversationStatusSyncTimer = setTimeout(() => {
    conversationStatusSyncTimer = null;
    const nextStatus = buildConversationWindowStatus();
    const fingerprint = JSON.stringify(nextStatus);
    if (fingerprint === lastConversationStatusFingerprint) return;
    lastConversationStatusFingerprint = fingerprint;
    window.api.updateConversationWindowStatus(nextStatus).catch(() => {});
  }, 80);
};

watch([
  isWindowBootstrapped,
  remoteCommandAdapterReady,
  () => currentConversationStorage.value?.conversationId,
  () => currentConversationStorage.value?.revision,
  () => currentConversationStorage.value?.dirPath,
  () => currentConversationStorage.value?.storageMode,
  remoteConversationDeleted,
  conversationOwnerId,
  defaultConversationName,
  loading,
  compacting,
  isPreparingSend,
  conversationReadOnly,
  mobileControlActive,
  conversationLeasePending
], scheduleConversationWindowStatusSync, { immediate: true });

const activeRemoteCommand = shallowRef(null);
const activeLocalExecution = shallowRef(null);
let remoteCommandExecutionPromise = null;
let remoteConfigExecutionPromise = null;
const pendingRemoteConfigPatch = ref(null);
const mergeRemoteConfigPatch = (left, right) => JSON.parse(JSON.stringify({...(left || {}), ...right,
  ...((left?.compact || right?.compact) ? {compact: {...left?.compact, ...right?.compact}} : {})}));
const remoteHiddenWriter = ref(false);

const emitRemoteRendererEvent = (event, command = {}, payload = {}) => {
  if (!window.api?.emitRemoteRendererEvent) return;
  const conversationId = typeof currentConversationStorage.value?.conversationId === 'string'
    ? currentConversationStorage.value.conversationId
    : '';
  const requestId = typeof command?.requestId === 'string' ? command.requestId : '';
  if (!conversationId || !requestId) return;
  window.api.emitRemoteRendererEvent({
    event,
    requestId,
    conversationId,
    payload
  }).catch(() => {});
};

const emitRemoteRendererEventAndWait = async (event, command = {}, payload = {}) => {
  if (!window.api?.emitRemoteRendererEvent) return null;
  const conversationId = typeof currentConversationStorage.value?.conversationId === 'string'
    ? currentConversationStorage.value.conversationId
    : '';
  const requestId = typeof command?.requestId === 'string' ? command.requestId : '';
  if (!conversationId || !requestId) return null;
  return window.api.emitRemoteRendererEvent({ event, requestId, conversationId, payload });
};


const finalizeRemoteCommand = (event, command = activeRemoteCommand.value, payload = {}) => {
  if (!command || command !== activeRemoteCommand.value) return false;
  emitRemoteRendererEvent(event, command, payload);
  activeRemoteCommand.value = null;
  return true;
};

// The original local call must settle even when cancelAskAI already detached its UI turn.
const settleLocalExecution = async (command) => {
  if (!command?.__local || command.__settled) return;
  command.__settled = true;
  try {
    if (command.__registered) {
      const saved = await persistRemoteTranscript('local-turn-finalized').catch(() => false);
      const event = saved ? command.__remoteTerminalEvent || 'assistant.completed' : 'assistant.failed';
      await emitRemoteRendererEventAndWait(event, command, saved ? command.__remoteTerminalPayload || {} : {code: 'remote_conversation_save_failed'}).catch(() => null);
    }
  } finally {if (activeLocalExecution.value === command) activeLocalExecution.value = null;}
};

const extractRemoteText = (content) => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((item) => item?.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text)
    .join('');
};

const remoteToolSnapshot = (toolCalls = []) => (Array.isArray(toolCalls) ? toolCalls : [])
  .slice(0, 16)
  .map((call) => {
    const source = call && typeof call === 'object' ? call : {};
    const id = String(source.id || '').slice(0, 160);
    const name = String(source.name || '').slice(0, 240);
    if (!id && !name) return null;
    return {
      id, name, approvalStatus: String(source.approvalStatus || source.status || '').slice(0, 80),
      // Live Remote deltas are progress-only: never copy raw tool args/results
      // out of Renderer. The durable Desktop record is separately sanitized.
      args: source.args == null && source.arguments == null ? '' : '[参数已隐藏]'
    };
  })
  .filter(Boolean);

const emitRemoteAssistantDelta = (command = activeRemoteCommand.value, text = '', reasoning = '', status = '', segmentId = '', toolCalls = [], uiMessageId = '', startTime = null) => {
  if (!command || command !== activeRemoteCommand.value && command !== activeAssistantTurnMeta?.remoteCommand) return;
  const safeSegmentId = String(segmentId || 'assistant');
  const clockField = Number.isFinite(startTime) && startTime > 0 ? {startTime} : {};
  if (command.__remoteSegmentId !== safeSegmentId) {
    command.__remoteSegmentId = safeSegmentId;
    command.__remoteTextOffset = 0;
    command.__remoteReasoningOffset = 0;
    command.__remoteToolSnapshot = '';
  }
  const safeTools = remoteToolSnapshot(toolCalls);
  const toolFingerprint = safeTools.length ? JSON.stringify(safeTools) : '';
  const toolChanged = Boolean(toolFingerprint && toolFingerprint !== command.__remoteToolSnapshot);
  if (toolChanged) command.__remoteToolSnapshot = toolFingerprint;
  let emittedToolSnapshot = false;
  const emitChunks = (value, key, offsetKey) => {
    const safeValue = typeof value === 'string' ? value : '';
    let offset = Math.min(Number(command[offsetKey]) || 0, safeValue.length);
    while (offset < safeValue.length) {
      const nextOffset = Math.min(safeValue.length, offset + 12 * 1024);
      emitRemoteRendererEvent('assistant.delta', command, {
        [key]: safeValue.slice(offset, nextOffset), [key === 'textDelta' ? 'textOffset' : 'reasoningOffset']: offset, segmentId: safeSegmentId, uiMessageId, ...clockField,
        status: typeof status === 'string' ? status.slice(0, 80) : '',
        ...(toolChanged && !emittedToolSnapshot ? { toolCalls: safeTools } : {})
      });
      if (toolChanged) emittedToolSnapshot = true;
      offset = nextOffset;
    }
    command[offsetKey] = safeValue.length;
  };
  emitChunks(text, 'textDelta', '__remoteTextOffset');
  emitChunks(reasoning, 'reasoningDelta', '__remoteReasoningOffset');
  if (toolChanged && !emittedToolSnapshot) {
    emitRemoteRendererEvent('assistant.delta', command, {
      textDelta: '', reasoningDelta: '', segmentId: safeSegmentId, uiMessageId, ...clockField,
      status: typeof status === 'string' ? status.slice(0, 80) : '', toolCalls: safeTools
    });
  }
};

// Called at a complete response or tool-result boundary, never in the middle of a tool batch.
const drainRemoteAppendBuffer = async (command, beforeAppend = () => {}) => {
  if (!command || command.__local && !command.__registered || (activeRemoteCommand.value !== command && activeAssistantTurnMeta?.remoteCommand !== command) || command.__remoteCancelled ||
      isClosingWindow.value || desktopTakeoverPending.value || !ensureConversationWriteAccess(false)) return false;
  const response = await emitRemoteRendererEventAndWait('conversation.queue.drain', command);
  if (!response?.ok) throw new Error('remote_buffered_message_unavailable');
  let consumed = false;
  for (const item of response.items || []) {
    let appended = false;
    try {
      const content = [];
      const attachmentMeta = [];
      if (item.text?.trim()) content.push({type: 'text', text: item.text});
      for (const uploadId of item.uploadIds || []) {
        if (command.__remoteCancelled || isClosingWindow.value || desktopTakeoverPending.value || !ensureConversationWriteAccess(false)) throw new Error('remote_request_cancelled');
        const attachment = await window.api.consumeRemoteUpload({requestId: item.requestId, uploadId});
        if (!attachment?.content) throw new Error('remote_attachment_parse_failed');
        content.push(attachment.content);
        attachmentMeta.push({name: attachment.name, size: attachment.size});
      }
      if ((activeRemoteCommand.value !== command && activeAssistantTurnMeta?.remoteCommand !== command) || command.__remoteCancelled || isClosingWindow.value || desktopTakeoverPending.value || !ensureConversationWriteAccess(false)) throw new Error('remote_request_cancelled');
      if (!content.length) throw new Error('remote_message_invalid');
      beforeAppend();
      appendLinkedUserMessage({
        historyContent: content.length === 1 && content[0].type === 'text' ? content[0].text : content,
        uiContent: content, timestamp: new Date().toLocaleString('sv-SE'),
        uiExtras: { attachmentMeta }
      });
      appended = true;
      if (!await persistRemoteTranscript('remote-buffered-user-message')) throw new Error('remote_conversation_save_failed');
      const acknowledged = await emitRemoteRendererEventAndWait('conversation.queue.appended', item, {revision: currentConversationStorage.value?.revision || 0});
      if (!acknowledged?.ok) throw new Error('remote_buffered_message_unconfirmed');
      consumed = true;
    } catch (error) {
      await emitRemoteRendererEventAndWait('conversation.queue.append.failed', item).catch(() => {});
      // A persisted/partially saved input cannot safely be replayed or ignored.
      if (appended || command.__remoteCancelled || isClosingWindow.value || desktopTakeoverPending.value || !ensureConversationWriteAccess(false)) throw error;
    }
  }
  return consumed;
};


const normalizeRemoteCommand = (input = {}) => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const type = typeof input.type === 'string' ? input.type.trim() : '';
  const requestId = typeof input.requestId === 'string' ? input.requestId.trim() : '';
  const conversationId = typeof input.conversationId === 'string' ? input.conversationId.trim() : '';
  if (!type || !conversationId) return null;
  return {
    type,
    requestId,
    conversationId,
    liveEdit: input.liveEdit === true && type === 'conversation.message.edit',
    controlEpoch: typeof input.controlEpoch === 'string' ? input.controlEpoch : '',
    expiresAt: Number(input.expiresAt) || 0,
    text: typeof input.text === 'string' ? input.text : '',
    content: typeof input.content === 'string' ? input.content : '',
    uiMessageId: typeof input.uiMessageId === 'string' ? input.uiMessageId.trim() : '',
    title: typeof input.title === 'string' ? input.title.trim() : '',

    projectId: typeof input.projectId === 'string' ? input.projectId : null,
    confirmed: input.confirmed === true,
    patch: input.patch && typeof input.patch === 'object' && !Array.isArray(input.patch) ? input.patch : null,
    uploadIds: Array.isArray(input.uploadIds)
      ? input.uploadIds.filter((item) => typeof item === 'string' && item.trim()).slice(0, 16)
      : [],
    autoApproveTools: input.autoApproveTools === true,
    toolCallId: typeof input.toolCallId === 'string' ? input.toolCallId.trim() : '',
    responses: Array.isArray(input.responses) ? input.responses.slice(0, 12) : [],
    targetRequestId: typeof input.targetRequestId === 'string' ? input.targetRequestId.trim() : '',
    reason: type === 'conversation.cancel' && input.reason === 'interjection' ? 'interjection' : '',
    acquireLease: input.acquireLease === true,
    reload: input.reload === true,
    closeWindow: input.closeWindow === true,
    closeHidden: input.closeHidden === true,
    conversationDeleted: input.conversationDeleted === true
  };
};

const REMOTE_REASONING_EFFORTS = ['default', 'none', 'low', 'medium', 'high', 'xhigh', 'max'];
const getRemoteSessionConfigSnapshot = (patched = []) => {
  const snapshot = ({
  revision: currentConversationStorage.value?.revision || 0,
  patched,
  busy: Boolean(loading.value || compacting.value || isPreparingSend.value || isMcpLoading.value || activeRemoteCommand.value),
  config: {
    model: model.value || '',
    reasoningEffort: tempReasoningEffort.value || 'default',
    voice: selectedVoice.value || '',
    mcpServerIds: [...sessionMcpServerIds.value],
    skillIds: [...sessionSkillIds.value],
    systemPrompt: currentSystemPrompt.value || '',
    compact: {
      autoCompactEnabled: compactConfig.value.autoCompactEnabled !== false,
      triggerRatio: Number(compactConfig.value.triggerRatio) || 0.9,
      contextLength: Number(compactConfig.value.contextLength) || 262144,
      contextLengthSource: compactConfig.value.contextLengthSource || 'default',
      contextLengthManual: compactConfig.value.contextLengthManual === true,
      keepRecentRounds: Number(compactConfig.value.keepRecentRounds) || 0,
      compactPrompt: compactConfig.value.compactPrompt || ''
    }
  },
  options: {
    models: modelList.value.map((item) => ({ value: item.value, label: item.label || item.value })),
    reasoningEfforts: [...REMOTE_REASONING_EFFORTS],
    voices: (currentConfig.value.voiceList || []).filter((item) => typeof item === 'string'),
    mcpServers: availableMcpServers.value.map((item) => ({
      id: item.id,
      name: item.name || item.id,
      transport: ['builtin', 'stdio', 'sse', 'http', 'streamable-http'].includes(item.transport || item.type) ? item.transport || item.type : 'local',
      tags: Array.isArray(item.tags) || Array.isArray(item.labels) ? [...new Set((Array.isArray(item.tags) ? item.tags : item.labels).filter((tag) => typeof tag === 'string').map((tag) => tag.trim().slice(0, 80)).filter(Boolean))].slice(0, 32) : [],
      preset: Array.isArray(currentConfig.value?.prompts?.[CODE.value]?.defaultMcpServers) && currentConfig.value.prompts[CODE.value].defaultMcpServers.includes(item.id)
    })),
    skills: allSkillsList.value.map((item) => ({ id: item.id || item.name, name: item.name }))
  }
});
  snapshot.config = mergeRemoteConfigPatch(snapshot.config, pendingRemoteConfigPatch.value || {});
  if (Object.hasOwn(pendingRemoteConfigPatch.value?.compact || {}, 'contextLength')) {
    snapshot.config.compact.contextLengthSource = 'manual';
    snapshot.config.compact.contextLengthManual = true;
  }
  snapshot.deferred = Boolean(pendingRemoteConfigPatch.value);

  const breakdown = promptTokenBreakdown.value;
  snapshot.contextUsage = breakdown ? {
    status: breakdown.error || loading.value || compacting.value ? 'stale' : breakdown.loading ? 'calculating' : breakdown.updatedAt ? 'ready' : 'unavailable',
    estimated: true,
    systemTokens: Math.max(0, Math.floor(Number(breakdown.systemTokens) || 0)),
    conversationTokens: Math.max(0, Math.floor(Number(breakdown.conversationTokens) || 0)),
    toolTokens: Math.max(0, Math.floor(Number(breakdown.toolTokens) || 0)),
    updatedAt: Math.max(0, Number(breakdown.updatedAt) || 0)
  } : null;
  return snapshot;
};

// Track changes while the first outbound snapshot is reused across awaited preflight.
let systemPromptRevision = 0;
// Update the canonical system row and the UI row by role, not by shared index.
const updateConversationSystemPrompt = (content, { removeEmpty = false } = {}) => {
  const nextPrompt = typeof content === 'string' ? content : '';
  currentSystemPrompt.value = nextPrompt;
  systemPromptRevision += 1;
  for (const [messages, isUi] of [[fullHistory.value, false], [chat_show.value, true]]) {
    const index = messages.findIndex((message) => message?.role === 'system');
    if (removeEmpty && !nextPrompt) {
      if (index >= 0) messages.splice(index, 1);
    } else if (index >= 0) {
      messages[index].content = nextPrompt;
    } else {
      messages.unshift({ role: 'system', content: nextPrompt, ...(isUi ? { id: messageIdCounter.value++ } : {}) });
    }
  }
};

const restoreConversationSystemPrompt = (configuredPrompt) => {
  const saved = fullHistory.value.find((message) => message?.role === 'system');
  // A saved empty prompt is explicit; it must not resurrect the Agent default.
  if (saved) updateConversationSystemPrompt(saved.content);
  else updateConversationSystemPrompt(configuredPrompt, { removeEmpty: true });
};

const setSessionSystemPromptOnly = (nextPrompt) => {
  updateConversationSystemPrompt(nextPrompt);
  sourcePromptConfig.value = { ...(sourcePromptConfig.value || {}), prompt: currentSystemPrompt.value };
};

const persistRemoteTranscript = async (reason) => {

  if (remoteConversationDeleted.value) return true;
  clearScheduledAutoSave();
  const version = ++sessionMutationVersion;
  const request = { reason, force: true, stateOnly: false, version };
  const saved = await executeAutoSaveRequest(request);
  await autoSaveMutationQueue.whenIdle();
  const state = conversationPersistenceTracker.getState();
  return saved === true && state.persistedFullSnapshotVersion >= version;
};


const validateRemoteConfigPatch = (patch) => {
  if (Object.hasOwn(patch, 'model') && (!patch.model || !modelMap.value[patch.model])) throw new Error('remote_model_unavailable');
  if (Object.hasOwn(patch, 'reasoningEffort') && !REMOTE_REASONING_EFFORTS.includes(patch.reasoningEffort)) throw new Error('remote_reasoning_effort_invalid');
  if (patch.voice && !(currentConfig.value.voiceList || []).includes(patch.voice)) throw new Error('remote_voice_unavailable');
  if (patch.skillIds) {
    const known = new Set(allSkillsList.value.flatMap(item => [item.id, item.name]).filter(Boolean));
    if (patch.skillIds.some(item => !known.has(item))) throw new Error('remote_skill_unavailable');
  }
  if (patch.mcpServerIds) {
    const known = new Set(availableMcpServers.value.map(item => item.id));
    if (patch.mcpServerIds.some(item => !known.has(item))) throw new Error('remote_mcp_unavailable');
  }
};
const captureRemoteRuntimeConfig = () => ({model: model.value, reasoningEffort: tempReasoningEffort.value, voice: selectedVoice.value,
  skillIds: [...sessionSkillIds.value], mcpServerIds: [...sessionMcpServerIds.value], systemPrompt: currentSystemPrompt.value, compact: {...compactConfig.value}});
const restoreRemoteRuntimeConfig = async (before) => {
  if (before.model && modelMap.value[before.model]) handleChangeModel(before.model);
  tempReasoningEffort.value = before.reasoningEffort;
  selectedVoice.value = before.voice;
  applyNormalizedSkillSelection(before.skillIds);
  sessionMcpServerIds.value = [...before.mcpServerIds];
  tempSessionMcpServerIds.value = [...before.mcpServerIds];
  setSessionSystemPromptOnly(before.systemPrompt);
  compactConfig.value = {...before.compact};
  await requestApplyMcpTools(false, 'remote-config-rollback').catch(() => {});
  await window.api?.updateModelCompactConfig?.(before.model, before.compact).catch(() => {});
};
const enqueueRemoteConfig = async (execute) => {
  const job = (remoteConfigExecutionPromise || Promise.resolve()).catch(() => {}).then(execute);
  remoteConfigExecutionPromise = job;
  try { return await job; }
  finally { if (remoteConfigExecutionPromise === job) remoteConfigExecutionPromise = null; }
};
const applyRemoteConfigPatch = async (patch) => {
  validateRemoteConfigPatch(patch);
  const before = captureRemoteRuntimeConfig();
  try {
          if (Object.hasOwn(patch, 'model')) {
            if (!patch.model || !modelMap.value[patch.model]) throw new Error('remote_model_unavailable');
            handleChangeModel(patch.model);
          }
          if (Object.hasOwn(patch, 'reasoningEffort')) {
            if (!REMOTE_REASONING_EFFORTS.includes(patch.reasoningEffort)) throw new Error('remote_reasoning_effort_invalid');
            tempReasoningEffort.value = patch.reasoningEffort;
          }
          if (Object.hasOwn(patch, 'voice')) {
            const voices = currentConfig.value.voiceList || [];
            if (patch.voice && !voices.includes(patch.voice)) throw new Error('remote_voice_unavailable');
            selectedVoice.value = patch.voice || '';
          }
          if (Object.hasOwn(patch, 'skillIds')) {
            const known = new Set(allSkillsList.value.flatMap((item) => [item.id, item.name]).filter(Boolean));
            if (patch.skillIds.some((item) => !known.has(item))) throw new Error('remote_skill_unavailable');
            applyNormalizedSkillSelection(patch.skillIds);
          }
          if (Object.hasOwn(patch, 'mcpServerIds')) {
            const known = new Set(availableMcpServers.value.map((item) => item.id));
            if (patch.mcpServerIds.some((item) => !known.has(item))) throw new Error('remote_mcp_unavailable');
            sessionMcpServerIds.value = [...patch.mcpServerIds];
            tempSessionMcpServerIds.value = [...patch.mcpServerIds];
            await requestApplyMcpTools(false, 'remote-config-patch');
            if (patch.mcpServerIds.some((item) => !sessionMcpServerIds.value.includes(item))) throw new Error('remote_mcp_apply_failed');
          }
          if (Object.hasOwn(patch, 'systemPrompt')) setSessionSystemPromptOnly(patch.systemPrompt);
          if (Object.hasOwn(patch, 'compact')) {
            const manualContext = Object.hasOwn(patch.compact, 'contextLength')
              ? { contextLengthManual: true, contextLengthSource: 'manual' } : {};
            compactConfig.value = normalizeCompactConfigState({ ...compactConfig.value, ...patch.compact, ...manualContext });
            compactConfigLoadVersion += 1;
            compactConfigModelValue = model.value;
            if (window.api?.updateModelCompactConfig) {
              const cached = await window.api.updateModelCompactConfig(model.value, { ...patch.compact, ...manualContext });
              if (cached?.ok === false) throw new Error('remote_session_config_apply_failed');
            }
          }

  } catch (error) {
    await restoreRemoteRuntimeConfig(before);
    throw error;
  }
};
const persistPendingRemoteConfig = async () => {
  const version = ++sessionMutationVersion;
  const saved = await executeAutoSaveRequest({reason: 'remote-next-turn-config', force: true, stateOnly: true, version});
  await autoSaveMutationQueue.whenIdle();
  if (saved !== true) throw new Error('remote_conversation_save_failed');
};
const applyPendingRemoteConfig = () => enqueueRemoteConfig(async () => {
  const patch = pendingRemoteConfigPatch.value;
  if (!patch) return;
  const before = captureRemoteRuntimeConfig();
  try {
    await applyRemoteConfigPatch(patch);
    pendingRemoteConfigPatch.value = null;
    // System-prompt changes also update the transcript: persist both together.
    if (!await persistRemoteTranscript('remote-next-turn-applied')) throw new Error('remote_conversation_save_failed');
  } catch (error) {
    pendingRemoteConfigPatch.value = patch;
    await restoreRemoteRuntimeConfig(before);
    throw error;
  }
});

const runRemoteConversationCommand = async (input = {}) => {
  const command = normalizeRemoteCommand(input);
  if (!command) return;
  const activeConversationId = currentConversationStorage.value?.conversationId || '';
  if (command.conversationId !== activeConversationId) return;

  if (['conversation.desktop.takeover', 'conversation.mobile.takeover', 'conversation.mobile.handoff'].includes(command.type)) {
    const event = command.type === 'conversation.mobile.takeover' ? 'conversation.mobile.control.result'
      : command.type === 'conversation.mobile.handoff' ? 'conversation.handoff.control.result' : 'conversation.desktop.control.result';
    const mobile = command.type === 'conversation.mobile.takeover';
    const reply = (ok, code = '') => emitRemoteRendererEventAndWait(event, command, {ok, code, controlEpoch: command.controlEpoch});
    if (!isWindowBootstrapped.value || controlTransferPending.value || desktopTakeoverPending.value || isClosingWindow.value || !ensureConversationWriteAccess(false)) {
      await reply(false, 'remote_conversation_read_only'); return;
    }
    // Control admission is briefly locked; the active AI/tool stack is never cancelled.
    // Saving uses the existing writer lane and does not await the whole AI request.
    const previous = mobileControlActive.value;
    controlTransferPending.value = true;
    try {
      const saved = await persistRemoteTranscript(mobile ? 'mobile-takeover' : 'mobile-handoff').catch(() => false);
      if (!saved || isClosingWindow.value || !ensureConversationWriteAccess(false)) {await reply(false, 'remote_conversation_save_failed'); return;}
      if (command.expiresAt && Date.now() >= command.expiresAt) return;
      mobileControlActive.value = mobile;
      const accepted = await reply(true);
      if (accepted?.ok !== true) {mobileControlActive.value = previous; return;}
      scheduleConversationWindowStatusSync();
    } catch {
      // An IPC failure is not proof that Main rejected the transfer. Never
      // unlock Desktop on an unknown result; query this exact receipt only.
      let state = null;
      for (let attempt = 0; attempt < 3 && state?.ok !== true; attempt++) {
        state = await emitRemoteRendererEventAndWait('conversation.control.status', command).catch(() => null);
      }
      if (state?.ok === true) mobileControlActive.value = state.mobileControlled === true;
      else mobileControlActive.value = true;
      await reply(false, 'remote_conversation_save_failed').catch(() => {});
      scheduleConversationWindowStatusSync();
    } finally { controlTransferPending.value = false; }
    return;
  }
  if (command.type === 'remote.revealed') {
    remoteHiddenWriter.value = false;
    return;
  }
  if (command.type === 'remote.shutdown') {

    if (command.conversationDeleted) {
      remoteConversationDeleted.value = true;
      mobileControlActive.value = false;
      clearScheduledAutoSave();
      stopConversationLeaseHeartbeat();
      conversationLease.value = null;
      scheduleConversationWindowStatusSync();
    }
    const wasTakingOver = desktopTakeoverPending.value;
    desktopTakeoverPending.value = true;
    try {
      const settlement = activeAssistantTurnMeta?.settlementPromise;
      if (activeRemoteCommand.value) activeRemoteCommand.value.__remoteCancelled = true;
      if (compacting.value) handleCancelCompact();
      if (loading.value) cancelAskAI();
      await remoteCommandExecutionPromise;
      await settlement;
      await remoteConfigExecutionPromise;
      if (remoteHiddenWriter.value || command.closeWindow) {
        // closePage owns the final stable snapshot + lease release. Do not save twice.
        const closed = await closePage(!remoteConversationDeleted.value);
        if (!closed) throw new Error('remote_conversation_save_failed');
      } else {
        await waitForPendingWindowMutationsBeforeClose();
        if (compacting.value) await waitForCompactionToSettleBeforeClose();
        if (!await persistRemoteTranscript('remote-shutdown')) throw new Error('remote_conversation_save_failed');
        mobileControlActive.value = false;
        scheduleConversationWindowStatusSync();
      }
      await emitRemoteRendererEventAndWait('conversation.shutdown.result', command, {ok: true});
    } catch {
      await emitRemoteRendererEventAndWait('conversation.shutdown.result', command, {ok: false, code: 'remote_conversation_save_failed'}).catch(() => {});
    } finally {
      desktopTakeoverPending.value = wasTakingOver;
    }
    return;
  }
  if (command.type === 'conversation.choice.submit') {
    if (!isWindowBootstrapped.value || !command.toolCallId) return;
    if (pendingToolApprovals.value.has(command.toolCallId)) {
      const approved = command.responses?.[0]?.selected?.includes('允许执行') === true;
      handleToolApproval(command.toolCallId, approved, true);
    } else handleChoiceSubmit(command.toolCallId, { responses: command.responses }, true);
    return;
  }

  if (!isWindowBootstrapped.value || !command.requestId) {
    emitRemoteRendererEvent('assistant.failed', command, { code: 'remote_renderer_not_ready' });
    return;
  }
  if (command.type === 'conversation.cancel') {
    const target = activeRemoteCommand.value || activeAssistantTurnMeta?.remoteCommand;
    if (!target || target.requestId !== command.targetRequestId) return;
    if (command.reason === 'interjection' && !canInterruptAssistantTurn()) return;
    target.__remoteCancelled = true;
    if (loading.value) cancelAskAI({ interjection: command.reason === 'interjection' });
    return;
  }
  if (command.type === 'conversation.compact.cancel') {
    if (activeRemoteCommand.value?.requestId === command.targetRequestId && compacting.value) handleCancelCompact();
    return;
  }
  if (command.type === 'conversation.compact') {
    if (!ensureConversationWriteAccess(false) || isClosingWindow.value || loading.value || compacting.value || isPreparingSend.value || isMcpLoading.value || activeRemoteCommand.value) {
      emitRemoteRendererEvent('conversation.compact.failed', command, { code: 'remote_conversation_busy' });
      return;
    }
    activeRemoteCommand.value = command;
    emitRemoteRendererEvent('conversation.command.acknowledged', command, { hidden: remoteHiddenWriter.value });
    const stopProgress = watch(compactProgress, (progress) => {
      emitRemoteRendererEvent('conversation.compact.progress', command, {
        percent: progress?.percent || 0, stage: progress?.stage || '', message: progress?.message || ''
      });
    }, { deep: true });
    remoteCommandExecutionPromise = (async () => {
      let event = 'conversation.compact.completed';
      let payload = { changed: false };
      try {
        const changed = await runConversationCompact({ manual: true, quiet: true, throwOnError: true });
        const saved = changed ? await persistRemoteTranscript('remote-compact-finalized') : true;
        if (!saved) throw new Error('remote_conversation_save_failed');
        payload = { changed, completedAt: new Date().toISOString(), revision: currentConversationStorage.value?.revision || 0 };
      } catch (error) {
        if (error?.name === 'AbortError') {
          event = 'conversation.compact.cancelled';
          payload = { changed: false, completedAt: new Date().toISOString(), revision: currentConversationStorage.value?.revision || 0 };
        } else {
          event = 'conversation.compact.failed';
          payload = { code: error?.message?.startsWith('remote_') ? error.message : 'remote_compact_failed' };
        }
      } finally {
        stopProgress();
        finalizeRemoteCommand(event, command, payload);
      }
    })();
    try { await remoteCommandExecutionPromise; }
    finally { remoteCommandExecutionPromise = null; syncAutoCloseOnBlurListener(); await flushAppendBuffer(); }
    return;
  }


  if (command.type === 'conversation.config.get') {
    try {
      // Return immediately, then warm the numeric cache without taking the AI/write lane.
      if (isClosingWindow.value) throw new Error('remote_conversation_busy');
      await emitRemoteRendererEventAndWait('conversation.config.result', command, getRemoteSessionConfigSnapshot());
      void refreshPromptTokenBreakdown().catch(() => {});
    } catch {
      await emitRemoteRendererEventAndWait('conversation.operation.failed', command, {code: 'remote_resource_read_failed'}).catch(() => {});
    }
    return;
  }


  if (command.type === 'conversation.config.patch') {
    const execute = async () => {
      if (!ensureConversationWriteAccess(false) || isClosingWindow.value || desktopTakeoverPending.value) {
        await emitRemoteRendererEventAndWait('conversation.operation.failed', command, {code: 'remote_conversation_busy'});
        return;
      }
      const previous = pendingRemoteConfigPatch.value;
      const before = captureRemoteRuntimeConfig();
      let applied = false;
      let staged = false;
      try {
        const patch = mergeRemoteConfigPatch(previous, command.patch || {});
        validateRemoteConfigPatch(patch);
        const deferred = Boolean(loading.value || compacting.value || isPreparingSend.value || isMcpLoading.value || activeRemoteCommand.value);
        if (deferred) {
          pendingRemoteConfigPatch.value = patch;
          staged = true;
          await persistPendingRemoteConfig();
        } else {
          await applyRemoteConfigPatch(patch);
          applied = true;
          pendingRemoteConfigPatch.value = null;
          if (!await persistRemoteTranscript('remote-config-patch')) throw new Error('remote_conversation_save_failed');
        }
        await emitRemoteRendererEventAndWait('conversation.config.result', command, {...getRemoteSessionConfigSnapshot(Object.keys(command.patch || {})), deferred});
      } catch (error) {
        if (staged || applied) pendingRemoteConfigPatch.value = previous;
        if (applied) await restoreRemoteRuntimeConfig(before);
        await emitRemoteRendererEventAndWait('conversation.operation.failed', command, {code: error?.message?.startsWith('remote_') ? error.message : 'remote_session_config_apply_failed'});
      }
    };
    await enqueueRemoteConfig(execute);
    return;
  }

  if (command.type === 'conversation.context.refresh') {
    if (!ensureConversationWriteAccess(false) || isClosingWindow.value || loading.value || compacting.value || isPreparingSend.value || isMcpLoading.value || activeRemoteCommand.value) {
      emitRemoteRendererEvent('conversation.operation.failed', command, { code: 'remote_conversation_busy' });
      return;
    }
    activeRemoteCommand.value = command;
    emitRemoteRendererEvent('conversation.command.acknowledged', command, { hidden: remoteHiddenWriter.value });
    remoteCommandExecutionPromise = (async () => {
      let terminalEvent = 'conversation.config.result';
      let terminalPayload = getRemoteSessionConfigSnapshot();
      let contextLookupApplied = false;
      const rollback = {
        model: model.value, reasoningEffort: tempReasoningEffort.value, voice: selectedVoice.value,
        mcpServerIds: [...sessionMcpServerIds.value], skillIds: [...sessionSkillIds.value],
        systemPrompt: currentSystemPrompt.value, compact: { ...compactConfig.value }
      };
      try {
          if (!window.api?.resolveModelContext) throw new Error('remote_context_resolve_unavailable');
          const requestedModel = model.value;
          // Invalidate an older automatic model-config load before awaiting I/O.
          compactConfigLoadVersion += 1;
          const resolved = await window.api.resolveModelContext(requestedModel, { forceRefresh: true, preferManual: false, requireApi: true });
          const contextLength = Number(resolved?.contextLength);
          if (!resolved?.ok || resolved.source !== 'api' || !Number.isFinite(contextLength) || contextLength < 4096 || contextLength > 10_000_000) {
            const codes = ['context_model_missing', 'context_service_auth_failed', 'context_model_not_found', 'context_service_unavailable', 'context_response_invalid', 'context_lookup_timeout', 'context_network_unavailable'];
            throw new Error(codes.includes(resolved?.code) ? `remote_${resolved.code}` : 'remote_context_resolve_failed');
          }
          contextLookupApplied = true;
          if (model.value !== requestedModel) throw new Error('remote_model_changed');
          compactConfigLoadVersion += 1;
          compactConfigModelValue = model.value;
          compactConfig.value = normalizeCompactConfigState({ ...compactConfig.value, contextLength: Math.floor(contextLength), contextLengthManual: false, contextLengthSource: 'api' });
          const saved = await persistRemoteTranscript('remote-context-refresh');
          if (!saved) throw new Error('remote_conversation_save_failed');
          // Capacity lookup changes the limit, not token usage. Do not delay its
          // confirmed result on an unrelated full transcript/tool token recount.
          terminalPayload = { ...getRemoteSessionConfigSnapshot(['compact']), busy: false };
      } catch (error) {
        compactConfig.value = { ...rollback.compact };
        if (contextLookupApplied && window.api?.updateModelCompactConfig) {
          await window.api.updateModelCompactConfig(rollback.model, rollback.compact).catch(() => {});
        }
        terminalEvent = 'conversation.operation.failed';
        terminalPayload = { code: error?.message?.startsWith('remote_') ? error.message : 'remote_session_config_apply_failed' };
      } finally {
        finalizeRemoteCommand(terminalEvent, command, terminalPayload);
      }
    })();
    try { await remoteCommandExecutionPromise; }
    finally { remoteCommandExecutionPromise = null; syncAutoCloseOnBlurListener(); await flushAppendBuffer(); }
    return;
  }


  if (['conversation.rename', 'conversation.delete', 'conversation.project.set'].includes(command.type)) {
    // Restoring a hidden writer may still be applying its MCP selection. This
    // is preparation, not an AI turn. Await it, then revalidate all write gates.
    if (!loading.value && !compacting.value && !isPreparingSend.value && !activeRemoteCommand.value && activeApplyMcpPromise) {
      const leaseEpoch = conversationLease.value?.leaseEpoch;
      try { await activeApplyMcpPromise; }
      catch {
        emitRemoteRendererEvent('conversation.operation.failed', command, { code: 'remote_mcp_apply_failed' });
        return;
      }
      if (!mobileControlActive.value || desktopTakeoverPending.value || conversationLease.value?.leaseEpoch !== leaseEpoch) {
        emitRemoteRendererEvent('conversation.operation.failed', command, { code: 'remote_conversation_read_only' });
        return;
      }
    }
    if (currentConversationStorage.value?.conversationId !== command.conversationId) {
      emitRemoteRendererEvent('conversation.operation.failed', command, { code: 'remote_conversation_not_found' });
      return;
    }

    if (!ensureConversationWriteAccess(false) || isClosingWindow.value || loading.value || compacting.value || isPreparingSend.value || isMcpLoading.value || activeRemoteCommand.value) {
      emitRemoteRendererEvent('conversation.operation.failed', command, { code: 'remote_conversation_busy' });
      return;
    }
    if (command.type === 'conversation.rename' && (!command.title.trim() || command.title.length > 240)) {
      emitRemoteRendererEvent('conversation.operation.failed', command, { code: 'remote_conversation_title_invalid' });
      return;
    }
    if (command.type === 'conversation.delete' && command.confirmed !== true) {
      emitRemoteRendererEvent('conversation.operation.failed', command, { code: 'remote_confirmation_required' });
      return;
    }
    activeRemoteCommand.value = command;
    emitRemoteRendererEvent('conversation.command.acknowledged', command, { hidden: remoteHiddenWriter.value });
    remoteCommandExecutionPromise = (async () => {
      let terminalEvent = 'conversation.operation.completed';
      let terminalPayload = { operation: command.type };
      let closeAfterDelete = false;
      try {
        if (autoSaveExecutionPromise) await autoSaveExecutionPromise;
        const storage = currentConversationStorage.value;
        const dirPath = storage?.dirPath || currentConfig.value?.webdav?.localChatPath || '';
        if (!storage?.conversationId || storage.conversationId !== command.conversationId || !dirPath) {
          throw new Error('remote_conversation_not_found');
        }
        if (command.type === 'conversation.rename' || command.type === 'conversation.project.set') {
          if (command.type === 'conversation.project.set') {
            if (command.projectId === null) throw new Error('remote_project_id_invalid');
            const projects = await window.api.readLocalProjects(dirPath);
            if (command.projectId && !projects?.projects?.some(project => project.id === command.projectId)) throw new Error('remote_project_not_found');
          }
          const renamed = await renameOwnedConversation({
            dirPath,
            conversationId: storage.conversationId,
            ...(command.type === 'conversation.rename' ? {title: command.title} : {projectId: command.projectId})
          });
          terminalPayload = {
            operation: command.type,
            title: renamed.title,
            revision: Number(renamed.revision) || storage.revision,
            completedAt: new Date().toISOString()
          };
        } else {
          clearScheduledAutoSave();
          const deleted = await window.api.deleteConversation({
            dirPath,
            conversationId: storage.conversationId,
            holderInstanceId: conversationInstanceId,
            leaseEpoch: conversationLease.value?.leaseEpoch,
            deleteLegacyJson: false
          });
          if (!deleted?.removed) throw new Error('remote_conversation_not_found');
          remoteConversationDeleted.value = true;

          mobileControlActive.value = false;
          scheduleConversationWindowStatusSync();

          stopConversationLeaseHeartbeat();
          conversationLease.value = null;
          terminalPayload = {
            operation: command.type,
            deleted: true,
            revision: Number(storage.revision) || 0,
            completedAt: new Date().toISOString()
          };
          closeAfterDelete = true;
        }
      } catch (error) {
        terminalEvent = 'conversation.operation.failed';
        terminalPayload = {
          code: error?.message?.startsWith('remote_') ? error.message : 'remote_conversation_metadata_failed'
        };
      } finally {
        if (closeAfterDelete && terminalEvent === 'conversation.operation.completed') {
          await emitRemoteRendererEventAndWait(terminalEvent, command, terminalPayload).catch(() => null);
          activeRemoteCommand.value = null;
        } else {
          finalizeRemoteCommand(terminalEvent, command, terminalPayload);
        }
      }
      if (closeAfterDelete && terminalEvent === 'conversation.operation.completed') await closePage(false);
    })();
    try { await remoteCommandExecutionPromise; }
    finally { remoteCommandExecutionPromise = null; syncAutoCloseOnBlurListener(); await flushAppendBuffer(); }
    return;
  }



  if (['conversation.message.edit', 'conversation.message.delete', 'conversation.message.reask', 'conversation.message.fork'].includes(command.type)) {
    const targetIndex = chat_show.value.findIndex((message) => message?.uiStorageId === command.uiMessageId);
    const target = targetIndex >= 0 ? chat_show.value[targetIndex] : null;
    const ambiguousTarget = target && ['conversation.message.edit', 'conversation.message.delete'].includes(command.type)
      && chat_show.value.findLastIndex(message => message?.uiStorageId === command.uiMessageId) !== targetIndex;
    if ((!target || ambiguousTarget || ['system', 'tool', 'compaction'].includes(target.role)) && command.type !== 'conversation.message.fork') {
      emitRemoteRendererEvent('conversation.operation.failed', command, { code: 'remote_message_not_found' });
      return;
    }
    if (command.liveEdit) {
      let code = 'remote_conversation_busy';
      try {
        if (mobileControlActive.value && command.content.trim() && command.content.length <= 128 * 1024 &&
            await handleEditMessage(targetIndex, command.content, command)) {
          code = await persistRemoteTranscript('remote-live-edit') ? '' : 'remote_conversation_save_failed';
        }
      } catch { code = 'remote_conversation_save_failed'; }
      emitRemoteRendererEvent(code ? 'conversation.operation.failed' : 'conversation.operation.completed', command,
        code ? {code} : {operation: command.type, uiMessageId: command.uiMessageId, revision: currentConversationStorage.value?.revision || 0});
      return;
    }
    if (!ensureConversationWriteAccess(false) || isClosingWindow.value || loading.value || compacting.value || isPreparingSend.value || isMcpLoading.value || activeRemoteCommand.value) {
      emitRemoteRendererEvent('conversation.operation.failed', command, { code: 'remote_conversation_busy' });
      return;
    }
    if (command.type === 'conversation.message.reask') {
      const latestVisibleIndex = chat_show.value.findLastIndex((message) => message?.role === 'user' || message?.role === 'assistant');
      if (!['user', 'assistant'].includes(target.role) || targetIndex !== latestVisibleIndex) {
        emitRemoteRendererEvent('conversation.operation.failed', command, { code: 'remote_reask_latest_visible_required' });
        return;
      }
    }
    if (command.type === 'conversation.message.edit' && (!command.content.trim() || command.content.length > 128 * 1024)) {
      emitRemoteRendererEvent('conversation.operation.failed', command, { code: 'remote_message_invalid' });
      return;
    }
    activeRemoteCommand.value = command;
    emitRemoteRendererEvent('conversation.command.acknowledged', command, { hidden: remoteHiddenWriter.value });
    remoteCommandExecutionPromise = (async () => {
      let terminalEvent = 'conversation.operation.completed';
      let terminalPayload = { operation: command.type, uiMessageId: command.uiMessageId };
      try {
        if (command.type === 'conversation.message.fork') {
          terminalPayload = {...terminalPayload, ...await handleForkMessage(targetIndex, command)};
        } else if (command.type === 'conversation.message.edit') {
          if (!await handleEditMessage(targetIndex, command.content, command)) throw new Error('remote_message_state_changed');
        } else if (command.type === 'conversation.message.delete') {
          if (!await deleteMessage(targetIndex, command)) throw new Error('remote_message_state_changed');
        } else {
          await reaskAI(target.id, command);
          terminalEvent = command.__remoteTerminalEvent || 'assistant.completed';
          terminalPayload = command.__remoteTerminalPayload || {};
          if (!command.__remoteStarted) { terminalEvent = 'assistant.failed'; terminalPayload = { code: 'remote_assistant_not_started' }; }
        }
      } catch (error) {
        terminalEvent = command.type === 'conversation.message.reask' ? 'assistant.failed' : 'conversation.operation.failed';
        terminalPayload = { code: error?.message?.startsWith('remote_') ? error.message : 'remote_message_operation_failed' };
      } finally {
        const saved = await persistRemoteTranscript('remote-message-operation').catch(() => false);
        if (!saved) {
          terminalEvent = command.type === 'conversation.message.reask' ? 'assistant.failed' : 'conversation.operation.failed';
          terminalPayload = { code: 'remote_conversation_save_failed' };
        }
        finalizeRemoteCommand(terminalEvent, command, {
          completedAt: new Date().toISOString(), revision: currentConversationStorage.value?.revision || 0,
          ...terminalPayload
        });
      }
    })();
    try { await remoteCommandExecutionPromise; }
    finally { remoteCommandExecutionPromise = null; syncAutoCloseOnBlurListener(); await flushAppendBuffer(); }
    return;
  }


  if (command.type !== 'conversation.send') return;
  const text = command.text;
  if ((!text.trim() && command.uploadIds.length === 0) || text.length > 128 * 1024) {
    emitRemoteRendererEvent('assistant.failed', command, { code: 'remote_message_invalid' });
    return;
  }
  if (!ensureConversationWriteAccess(false) || isClosingWindow.value || loading.value || compacting.value || isPreparingSend.value || isMcpLoading.value || activeRemoteCommand.value) {
    emitRemoteRendererEvent('assistant.failed', command, { code: 'remote_conversation_busy' });
    return;
  }
  activeRemoteCommand.value = command;
  emitRemoteRendererEvent('conversation.command.acknowledged', command, { hidden: remoteHiddenWriter.value });
  remoteCommandExecutionPromise = (async () => {
    let terminalEvent = 'assistant.completed';
    let terminalPayload = {};
    let attachmentsPrepared = command.uploadIds.length === 0;
    try {
      const userContentList = [];
      const attachmentMeta = [];
      if (text.trim()) userContentList.push({ type: 'text', text });
      for (const uploadId of command.uploadIds) {
        if (command.__remoteCancelled) throw new Error('remote_request_cancelled');
        const attachment = await window.api.consumeRemoteUpload({ requestId: command.requestId, uploadId });
        if (command.__remoteCancelled) throw new Error('remote_request_cancelled');
        if (!attachment?.content) throw new Error('remote_attachment_parse_failed');
        userContentList.push(attachment.content);
        attachmentMeta.push({name: attachment.name, size: attachment.size});
      }
      attachmentsPrepared = true;
      if (command.__remoteCancelled) throw new Error('remote_request_cancelled');
      if (userContentList.length === 0) throw new Error('remote_message_invalid');
      const contentForHistory = userContentList.length === 1 && userContentList[0].type === 'text'
        ? userContentList[0].text
        : userContentList;
      appendLinkedUserMessage({
        historyContent: contentForHistory,
        uiContent: userContentList,
        uiExtras: { attachmentMeta },
        timestamp: new Date().toLocaleString('sv-SE')
      });
      const userSaved = await persistRemoteTranscript('remote-user-message');
      if (!userSaved) throw new Error('remote_conversation_save_failed');
      if (!command.__remoteCancelled) await askAI(true, command);
      terminalEvent = command.__remoteCancelled ? 'assistant.cancelled' : command.__remoteTerminalEvent || terminalEvent;
      terminalPayload = command.__remoteTerminalPayload || {};

      if (!command.__remoteCancelled && !command.__remoteStarted) {
        terminalEvent = 'assistant.failed'; terminalPayload = { code: 'remote_assistant_not_started' };
      }

    } catch (error) {
      if (command.__remoteCancelled || error?.message === 'remote_request_cancelled') {
        terminalEvent = 'assistant.cancelled';
        terminalPayload = {};
      } else {
        terminalEvent = 'assistant.failed';
        const errorText = String(error?.message || '');
        terminalPayload = {
          code: !attachmentsPrepared
            ? (errorText.includes('remote_upload_') ? 'remote_attachment_unavailable' : 'remote_attachment_parse_failed')
            : 'remote_conversation_save_or_send_failed'
        };
      }
    } finally {
      // A terminal event promises that the current transcript has been persisted by its lease owner.
      try {
        const saved = await persistRemoteTranscript('remote-turn-finalized');
        if (!saved) { terminalEvent = 'assistant.failed'; terminalPayload = { code: 'remote_conversation_save_failed' }; }
      } catch {
        terminalEvent = 'assistant.failed'; terminalPayload = { code: 'remote_conversation_save_failed' };
      }
      finalizeRemoteCommand(terminalEvent, command, {
        completedAt: new Date().toISOString(), revision: currentConversationStorage.value?.revision || 0,
        ...terminalPayload
      });
    }
  })();
  try { await remoteCommandExecutionPromise; }
  finally {
    remoteCommandExecutionPromise = null;
    syncAutoCloseOnBlurListener();
    await flushAppendBuffer();
  }
};



const appendLinkedUserMessage = ({ historyContent, uiContent = historyContent, timestamp = '', historyExtras = {}, uiExtras = {} } = {}) => {
  const pair = createLinkedUserMessagePair({
    storageId: createConversationStorageId(),
    uiId: messageIdCounter.value++,
    historyContent,
    uiContent,
    timestamp,
    historyExtras,
    uiExtras
  });
  appendFullHistory(pair.historyMessage);
  chat_show.value.push(pair.uiMessage);
  return pair;
};


const createConversationStorageId = () => (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
  ? crypto.randomUUID()
  : `msg_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;


const stopConversationLeaseHeartbeat = () => {
  if (conversationLeaseHeartbeatTimer) {
    clearInterval(conversationLeaseHeartbeatTimer);
    conversationLeaseHeartbeatTimer = null;
  }
};

const releaseCurrentConversationLease = async () => {
  stopConversationLeaseHeartbeat();
  const storage = currentConversationStorage.value;
  const lease = conversationLease.value;
  conversationLease.value = null;
  const dirPath = storage?.dirPath || currentConfig.value?.webdav?.localChatPath || '';
  if (!storage?.conversationId || !lease?.leaseEpoch || !dirPath) return;
  await window.api.releaseConversationWriteLease({
    dirPath,
    conversationId: storage.conversationId,
    holderInstanceId: conversationInstanceId,
    leaseEpoch: lease.leaseEpoch
  }).catch(() => {});
};

const ensureConversationWriteAccess = (message = '') => {
  const storage = currentConversationStorage.value;
  if (!storage?.conversationId) return true;
  if (conversationLeasePending.value) {
    if (message) showDismissibleMessage.warning('正在确认会话编辑权，请稍后再试');
    return false;
  }
  return true;
};

const ensureLocalConversationWriteAccess = (message = '') => {
  if (mobileControlActive.value || controlTransferPending.value) {
    if (message) showDismissibleMessage.warning('该会话正在由 Mobile 控制，本窗口保持实时观察');
    return false;
  }
  return ensureConversationWriteAccess(message);
};


const acquireCurrentConversationLease = async () => {
  stopConversationLeaseHeartbeat();
  const storage = currentConversationStorage.value;
  const dirPath = storage?.dirPath || currentConfig.value?.webdav?.localChatPath || '';
  if (!storage?.conversationId || !dirPath) {
    conversationLeasePending.value = false;
    return;
  }
  conversationLeasePending.value = true;
  conversationLease.value = null;
  try {
    const lease = await window.api.acquireConversationWriteLease({
      dirPath,
      conversationId: storage.conversationId,
      holderInstanceId: conversationInstanceId,
      holderApp: 'desktop'
    });
    conversationReadOnly.value = false;
    conversationLease.value = lease;
    const authoritativeRevision = Number(lease.revision);
    currentConversationStorage.value = {
      ...storage,
      revision: Number.isFinite(authoritativeRevision) ? authoritativeRevision : storage.revision
    };
    const repaired = await window.api.repairConversationUiLinks({
      dirPath,
      conversationId: storage.conversationId,
      expectedRevision: currentConversationStorage.value.revision,
      holderInstanceId: conversationInstanceId,
      leaseEpoch: lease.leaseEpoch
    });
    const repairedRevision = Number(repaired?.revision);
    currentConversationStorage.value = {
      ...currentConversationStorage.value,
      revision: Number.isFinite(repairedRevision) ? repairedRevision : currentConversationStorage.value.revision
    };
    if (Number(repaired?.changed) > 0) {
      await reloadConversationWindowFromStore({ activeOnly: true, pageSize: Number(storage.pageSize) || 200 });
      showDismissibleMessage.info('已安全修复历史会话的消息索引映射');
    }

  } catch (error) {
    const failedLease = conversationLease.value;
    if (failedLease?.leaseEpoch) {
      await window.api.releaseConversationWriteLease({
        dirPath,
        conversationId: storage.conversationId,
        holderInstanceId: conversationInstanceId,
        leaseEpoch: failedLease.leaseEpoch
      }).catch(() => {});
    }
    conversationReadOnly.value = false;
    conversationLease.value = null;
    showDismissibleMessage.warning(`读取或修复会话状态失败: ${error?.message || error}`);
  } finally {
    conversationLeasePending.value = false;
  }
};
const selectedVoice = ref(null);
const tempReasoningEffort = ref('default');
const messageIdCounter = ref(0);
const sourcePromptConfig = ref(null);
const cachedBackgroundBlobUrl = ref("");

const backgroundLoadState = ref('idle');
const backgroundResolvedSource = ref('');
let backgroundLoadToken = 0;

let isRestoringSessionSnapshot = false;
const failedRemoteBackgroundLoads = new Map();
const BACKGROUND_FAILURE_COOLDOWN_MS = 60 * 1000;


const promptBackgroundImage = computed(() => {
  if (!CODE.value || !currentConfig.value?.prompts) return "";
  const promptConfig = currentConfig.value.prompts[CODE.value];
  return promptConfig?.backgroundImage || "";
});

const windowBackgroundImage = computed(() => {
  return backgroundLoadState.value === 'ready' ? backgroundResolvedSource.value : '';
});

const windowBackgroundStyle = computed(() => resolvePromptBackground(currentConfig.value?.prompts?.[CODE.value]));

const clearCachedBackgroundBlobUrl = () => {
  if (cachedBackgroundBlobUrl.value && cachedBackgroundBlobUrl.value.startsWith('blob:')) {
    URL.revokeObjectURL(cachedBackgroundBlobUrl.value);
  }
  cachedBackgroundBlobUrl.value = "";
};

const preloadImage = (src) => new Promise((resolve, reject) => {
  const img = new Image();
  img.onload = () => resolve(src);
  img.onerror = (error) => reject(error);
  img.src = src;
});

const loadBackground = async (newUrl) => {
  const token = ++backgroundLoadToken;
  const nextUrl = typeof newUrl === 'string' ? newUrl.trim() : '';

  if (!nextUrl) {
    backgroundLoadState.value = 'idle';
    backgroundResolvedSource.value = '';
    clearCachedBackgroundBlobUrl();
    return;
  }

  backgroundLoadState.value = 'loading';

  const lastFailureAt = failedRemoteBackgroundLoads.get(nextUrl) || 0;
  if (lastFailureAt > 0 && Date.now() - lastFailureAt < BACKGROUND_FAILURE_COOLDOWN_MS) {
    backgroundLoadState.value = 'error';
    backgroundResolvedSource.value = '';
    clearCachedBackgroundBlobUrl();
    return;
  }

  try {
    if (nextUrl.startsWith('data:') || nextUrl.startsWith('file:')) {
      await preloadImage(nextUrl);
      if (token !== backgroundLoadToken) return;
      backgroundResolvedSource.value = nextUrl;
      backgroundLoadState.value = 'ready';
      clearCachedBackgroundBlobUrl();
      return;
    }

    const buffer = await window.api.getCachedBackgroundImage(nextUrl);
    if (token !== backgroundLoadToken) return;

    if (buffer) {
      const blob = new Blob([buffer]);
      const newBlobUrl = URL.createObjectURL(blob);
      try {
        await preloadImage(newBlobUrl);
      } catch (error) {
        URL.revokeObjectURL(newBlobUrl);
        throw error;
      }
      if (token !== backgroundLoadToken) {
        URL.revokeObjectURL(newBlobUrl);
        return;
      }
      clearCachedBackgroundBlobUrl();
      cachedBackgroundBlobUrl.value = newBlobUrl;
      backgroundResolvedSource.value = newBlobUrl;
      backgroundLoadState.value = 'ready';
      failedRemoteBackgroundLoads.delete(nextUrl);
      return;
    }

    await window.api.cacheBackgroundImage(nextUrl);
    if (token !== backgroundLoadToken) return;

    const refreshedBuffer = await window.api.getCachedBackgroundImage(nextUrl);
    if (token !== backgroundLoadToken) return;

    if (refreshedBuffer) {
      const blob = new Blob([refreshedBuffer]);
      const newBlobUrl = URL.createObjectURL(blob);
      try {
        await preloadImage(newBlobUrl);
      } catch (error) {
        URL.revokeObjectURL(newBlobUrl);
        throw error;
      }
      if (token !== backgroundLoadToken) {
        URL.revokeObjectURL(newBlobUrl);
        return;
      }
      clearCachedBackgroundBlobUrl();
      cachedBackgroundBlobUrl.value = newBlobUrl;
      backgroundResolvedSource.value = newBlobUrl;
      backgroundLoadState.value = 'ready';
      failedRemoteBackgroundLoads.delete(nextUrl);
      return;
    }

    backgroundResolvedSource.value = nextUrl;
    backgroundLoadState.value = 'ready';
    failedRemoteBackgroundLoads.delete(nextUrl);
  } catch (e) {
    if (token !== backgroundLoadToken) return;
    failedRemoteBackgroundLoads.set(nextUrl, Date.now());
    console.error("Failed to load cached background:", e);
    backgroundLoadState.value = 'error';
    backgroundResolvedSource.value = '';
    clearCachedBackgroundBlobUrl();
  }
};

watch([promptBackgroundImage, conversationUiHidden], async ([newUrl, hidden]) => {
  await loadBackground(hidden ? '' : newUrl);
}, { immediate: true });

const inputLayout = computed(() => currentConfig.value.inputLayout || 'horizontal');
const currentSystemPrompt = ref("");

const normalizeSessionTimestamp = (value) => {
  if (value == null || value === '') return '';

  if (typeof value === 'number' && Number.isFinite(value)) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) || date.getTime() <= 0 ? '' : date.toISOString();
  }

  const raw = String(value).trim();
  if (!raw) return '';

  if (/^\d+$/.test(raw)) {
    const numericValue = Number(raw);
    if (Number.isFinite(numericValue) && numericValue > 0) {
      const normalizedNumber = raw.length <= 10 ? numericValue * 1000 : numericValue;
      const numericDate = new Date(normalizedNumber);
      if (!Number.isNaN(numericDate.getTime()) && numericDate.getTime() > 0) {
        return numericDate.toISOString();
      }
    }
  }

  const date = new Date(raw);
  return Number.isNaN(date.getTime()) || date.getTime() <= 0 ? '' : date.toISOString();
};


const resolveSessionCreatedAt = (sessionData) => {
  const metadataCreatedAt = normalizeSessionTimestamp(sessionData?.sessionMetadata?.createdAt);
  if (metadataCreatedAt) return metadataCreatedAt;

  const timestamps = [];
  [sessionData?.fullHistory, sessionData?.history, sessionData?.chat_show].forEach((messages) => {
    if (!Array.isArray(messages)) return;
    messages.forEach((message) => {
      [message?.createdAt, message?.timestamp, message?.updatedAt, message?.completedTimestamp].forEach((candidate) => {
        const normalized = normalizeSessionTimestamp(candidate);
        if (normalized) timestamps.push(normalized);
      });
    });
  });
  timestamps.sort((a, b) => new Date(a).getTime() - new Date(b).getTime());
  return timestamps[0] || '';
};

const getConversationDisplayName = () => {
  const normalizedTitle = typeof defaultConversationName.value === 'string' ? defaultConversationName.value.trim() : '';
  if (normalizedTitle) return normalizedTitle;

  const firstUserMsg = chat_show.value.find(isUserAuthoredMessage);
  if (!firstUserMsg) return CODE.value || 'AI';

  const content = firstUserMsg.content;
  if (Array.isArray(content)) {
    const textPart = content.find(part => part?.type === 'text' && typeof part.text === 'string' && part.text.trim());
    if (textPart?.text) return textPart.text.trim().slice(0, 50);
    if (content.some(part => part?.type === 'image_url')) return '图片对话';
    if (content.some(part => part?.type === 'file' || part?.type === 'input_file')) return '文件对话';
  }

  if (typeof content === 'string' && content.trim()) return content.trim().slice(0, 50);
  return CODE.value || 'AI';
};

const getSessionMetadata = () => {
  const updatedAt = new Date().toISOString();
  const createdAt = normalizeSessionTimestamp(sessionCreatedAt.value) || updatedAt;
  sessionCreatedAt.value = createdAt;
  return {
    title: getConversationDisplayName(),
    createdAt,
    updatedAt
  };
};


const changeModel_page = ref(false);
const systemPromptDialogVisible = ref(false);
const systemPromptContent = ref('');
const imageViewerVisible = ref(false);
const imageViewerSrcList = ref([]);
const imageViewerInitialIndex = ref(0);
const currentImageViewerIndex = ref(0);

const toolCallControllers = ref(new Map());
let activeAssistantTurnMeta = null;
// Must be initialized before reask/buffer guards and MCP completion watchers reference it.
const isMcpLoading = ref(false);
const cancelMcpLoading = () => window.api.cancelMcpLoading();

const isModelIterationConfigLocked = ref(false);
let isFlushingAppendBuffer = false;
let isReasking = false;
const tempSessionMcpServerIds = ref([]);

const isAutoApproveTools = ref(true);
const pendingToolApprovals = ref(new Map());
const approvalMinimized = ref(false);
const pendingApproval = computed(() => {
  if (mobileControlActive.value || controlTransferPending.value || conversationLeasePending.value) return null;
  return pendingToolApprovals.value.values().next().value ?? null;
});
watch(pendingApproval, () => { approvalMinimized.value = false; });
const approvalArguments = computed(() => {
  const args = pendingApproval.value?.args ?? '{}';
  try { return JSON.stringify(JSON.parse(args), null, 2); }
  catch { return String(args); }
});
const pendingChoices = ref(new Map());
const hiddenChoiceId = ref(null);
const pendingChoice = computed(() => {
  if (mobileControlActive.value || controlTransferPending.value) return null;
  const toolCallId = pendingChoices.value.keys().next().value;
  if (!toolCallId) return null;
  for (let i = chat_show.value.length - 1; i >= 0; i--) {
    const call = chat_show.value[i]?.tool_calls?.find(tool => tool.id === toolCallId && tool.approvalStatus === 'choosing');
    if (call?.choiceData?.questions?.length) return { id: toolCallId, questions: call.choiceData.questions };
  }
  return null;
});
watch(() => pendingChoice.value?.id, (id, previous) => {
  if (id !== previous) hiddenChoiceId.value = null;
});
const taskList = ref([]);
const taskPanelVisible = ref(false);

// --- 追加消息缓冲区：loading 期间发送的消息暂存于此，本轮结束后自动追加并续请求 ---
const pendingAppendBuffer = ref([]);
// Admission saves reserve the queue, never the active AI turn or composer.
let scheduledTaskQueueSaving = 0;


const normalizePendingInputBuffer = (items) => (Array.isArray(items) ? items : [])
  .filter((item) => ['input', 'agent', 'scheduled-task'].includes(item?.kind))
  .map((item) => {
    if (item.kind === 'scheduled-task') {
      if (typeof item.requestId !== 'string' || !item.requestId || typeof item.text !== 'string'
        || !item.taskConfig?.id || !item.taskConfig?.conversationId) return null;
      return {kind: 'scheduled-task', requestId: item.requestId, text: item.text,
        taskConfig: JSON.parse(JSON.stringify(item.taskConfig)), preview: item.preview || item.taskConfig.name || '定时任务'};
    }
    if (item.kind === 'agent') {
      const text = typeof item.text === 'string' ? item.text : '';
      const filePaths = Array.isArray(item.filePaths) ? item.filePaths.filter((path) => typeof path === 'string' && path.trim()) : [];
      if (!text.trim() && !filePaths.length) return null;
      return { kind: 'agent', text, filePaths, source: 'continue_agent_chats', preview: text || `[${filePaths.length} files]` };
    }
    const text = typeof item.text === 'string' ? item.text : '';
    const files = Array.isArray(item.files) ? item.files.filter((file) => file && typeof file === 'object') : [];
    if (!text.trim() && files.length === 0) return null;
    return {
      kind: 'input',
      text,
      files: files.slice(),
      preview: typeof item.preview === 'string' && item.preview ? item.preview : (text || `[${files.length} 个文件]`)
    };
  })
  .filter(Boolean);

const enqueueInputToBuffer = () => {
  const text = prompt.value.trim();
  const files = Array.isArray(fileList.value) ? fileList.value.slice() : [];
  if (!text && files.length === 0) return false;
  pendingAppendBuffer.value.push({
    kind: 'input',
    text,
    files,
    preview: text || `[${files.length} 个文件]`
  });
  prompt.value = "";
  fileList.value = [];
  scheduleAutoSave({ reason: 'append-buffer-enqueued', immediate: true });
  return true;
};

const removeBufferedMessage = (index) => {
  if (!ensureLocalConversationWriteAccess(false)) return;
  if (index >= 0 && index < pendingAppendBuffer.value.length) {
    pendingAppendBuffer.value.splice(index, 1);
    scheduleAutoSave({ reason: 'append-buffer-removed', immediate: true });
  }
};

const getAppendPayloadPreview = (data) => {
  if (!data) return '追问';
  if (data.type === 'img') return '[图片]';
  if (data.type === 'files') return '[文件]';
  const text = typeof data.payload === 'string' ? data.payload : (data.userText || '');
  return text ? text.slice(0, 40) : '追问';
};

// Consume a durable scheduled input without replacing this turn's task/configuration.
let scheduledQueueMutationTail = Promise.resolve();
const acquireScheduledQueueMutation = async () => {
  const previous = scheduledQueueMutationTail;
  let release;
  scheduledQueueMutationTail = new Promise(resolve => {release = resolve;});
  await previous.catch(() => {});
  return release;
};
const consumeScheduledInputAtRequestBoundary = async (item, turnMeta, canContinue) => {
  if (!turnMeta || item.taskConfig?.conversationId !== currentConversationStorage.value?.conversationId) return false;
  const release = await acquireScheduledQueueMutation();
  try {
  const index = pendingAppendBuffer.value.indexOf(item);
  if (index < 0 || !canContinue()) return false;
  const requestId = item.requestId;
  appendLinkedUserMessage({historyContent: item.text, uiContent: [{type: 'text', text: item.text}], timestamp: new Date().toISOString(),
    historyExtras: {scheduledTaskRequestId: requestId}, uiExtras: {scheduledTaskRequestId: requestId}});
  pendingAppendBuffer.value.splice(index, 1);
  let saved = false;
  try {
    saved = await executeAutoSaveRequest({reason: 'scheduled-task-request-boundary', force: true, stateOnly: false, version: ++sessionMutationVersion}) === true;
    if (!saved || !canContinue()) throw new Error('scheduled_task_boundary_save_failed');
    (turnMeta.bufferedScheduledTasks ||= []).push({requestId, taskConfig: {...item.taskConfig}});
    return true;
  } catch {
    fullHistory.value = fullHistory.value.filter(message => message.scheduledTaskRequestId !== requestId);
    chat_show.value = chat_show.value.filter(message => message.scheduledTaskRequestId !== requestId);
    if (!pendingAppendBuffer.value.includes(item)) pendingAppendBuffer.value.splice(Math.min(index, pendingAppendBuffer.value.length), 0, item);
    scheduleAutoSave({reason: 'scheduled-task-boundary-rollback', immediate: true, force: true});
    if (!saved) showDismissibleMessage.error('定时指令保存失败，已保留在缓冲区。');
    return false;
  }
  } finally {release();}
};

const settleBufferedScheduledTasks = async (turnMeta) => {
  const items = turnMeta.bufferedScheduledTasks || [];
  if (!items.length || turnMeta.bufferedScheduledTasksSettled) return;
  turnMeta.bufferedScheduledTasksSettled = true;
  let saved = false;
  try {saved = await executeAutoSaveRequest({reason: 'buffered-scheduled-tasks-finalized', force: true, version: ++sessionMutationVersion}) === true;} catch { /* report error below */ }
  const status = saved && !turnMeta.controller?.signal?.aborted && !turnMeta.cancelledByUser && !turnMeta.failed ? 'success' : 'error';
  for (const item of items) {
    await window.api.addTaskHistory(item.taskConfig.id, {time: Date.now(), status, requestId: item.requestId,
      file: saved ? (defaultConversationName.value || '已保存会话') : '报错', conversationId: currentConversationStorage.value?.conversationId || ''}).catch(error => console.error('[tasks] buffered task history failed:', error));
  }
  // Buffered tasks share an existing turn: their autoClose must never close the user's work.
};

const drainBufferIntoHistory = async ({ toolBoundaryTurn = null, admittedStart = false } = {}) => {
  const canDrain = () => !isClosingWindow.value && ensureConversationWriteAccess(false)
    && !compacting.value && !isMcpLoading.value
    && (toolBoundaryTurn
      ? activeAssistantTurnMeta === toolBoundaryTurn && !toolBoundaryTurn.controller?.signal?.aborted
      : (!loading.value || admittedStart) && !activeAssistantTurnMeta && !controlTransferPending.value && !desktopTakeoverPending.value);
  if (!canDrain() || pendingAppendBuffer.value.length === 0) return false;
  // Admission must finish before consumption; never race a state-only queue snapshot.
  while (scheduledTaskQueueSaving && canDrain()) await new Promise(resolve => setTimeout(resolve, 15));
  if (!canDrain()) return false;
  const taskIndex = toolBoundaryTurn ? -1 : pendingAppendBuffer.value.findIndex(item => item.kind === 'scheduled-task');
  const items = pendingAppendBuffer.value.slice(0, taskIndex < 0 ? pendingAppendBuffer.value.length : taskIndex);
  // 还原用户在缓冲期间可能输入但尚未发送的内容
  const savedPrompt = prompt.value;
  const savedFiles = Array.isArray(fileList.value) ? fileList.value.slice() : [];
  let appendedAny = false;
  let draftSwapped = false;
  let stagedItem = null, stagedIndex = -1;
  try {
    for (const item of items) {
      if (!canDrain()) break;
      if (!pendingAppendBuffer.value.includes(item)) continue;
      if (item.kind !== 'scheduled-task') {stagedItem = item; stagedIndex = pendingAppendBuffer.value.indexOf(item); pendingAppendBuffer.value.splice(stagedIndex, 1);}
      if (item.kind === 'scheduled-task') {
        if (!await consumeScheduledInputAtRequestBoundary(item, toolBoundaryTurn, canDrain)) break;
        appendedAny = true;
      } else if (item.kind === 'agent') {
        isPreparingSend.value = true;
        try {
          const { contentList } = await buildAgentToolContentList(item);
          if (!canDrain()) break;
          appendAgentToolContent(contentList);
          appendedAny = true;
        } finally {
          isPreparingSend.value = false;
        }
      } else if (item.kind === 'input') {
        draftSwapped = true;
        prompt.value = item.text || '';
        fileList.value = Array.isArray(item.files) ? item.files : [];
        isPreparingSend.value = true;
        try {
          const added = await appendCurrentInputToHistory();
          if (!added && item.files?.some(file => file.pathOnly)) break;
          if (added) appendedAny = true;
        } finally {
          isPreparingSend.value = false;
        }
      } else if (item.kind === 'window' && item.data) {
        draftSwapped = true;
        await handleAppendMessageEvent(item.data, { deferSend: true });
        appendedAny = true;
      }
      const index = pendingAppendBuffer.value.indexOf(item);
      if (index >= 0) pendingAppendBuffer.value.splice(index, 1);
      stagedItem = null;
    }
  } catch (error) {
    showDismissibleMessage.error(`Buffered message was not sent: ${error?.message || 'Message preparation failed.'}`);
  } finally {
    if (stagedItem && !pendingAppendBuffer.value.includes(stagedItem)) pendingAppendBuffer.value.splice(Math.max(0, stagedIndex), 0, stagedItem);
    // Failed/unconsumed entries keep their FIFO position.
    if (draftSwapped) {
      prompt.value = savedPrompt;
      fileList.value = savedFiles;
    }
    scheduleAutoSave({ reason: 'append-buffer-drained', immediate: true });
  }
  return appendedAny;
};

const flushAppendBuffer = async () => {
  // A buffered turn may begin only after the previous turn has fully released ownership.
  // isMcpLoading is deliberately declared before this function.
  if (desktopTakeoverPending.value || isClosingWindow.value || !ensureConversationWriteAccess(false)) return;
  if (!pendingAppendBuffer.value.length) return;
  if (isFlushingAppendBuffer || loading.value || isPreparingSend.value || compacting.value || isMcpLoading.value || activeAssistantTurnMeta || activeLocalExecution.value || scheduledTaskQueueSaving || currentTaskConfig.value || controlTransferPending.value || activeRemoteCommand.value || remoteCommandExecutionPromise) return;
  isFlushingAppendBuffer = true;
  let startedTurn = false;
  let attemptedTask = null;
  try {
    if (pendingAppendBuffer.value[0]?.kind === 'scheduled-task') {
      if (!conversationTaskReady.value) return;
      attemptedTask = pendingAppendBuffer.value[0];
      startedTurn = await startQueuedConversationTask(attemptedTask);
      return;
    }
    // Admission reserves Main's executor before removing buffered agent inputs.
    // Mobile keeps control; the same Renderer still owns history and generation.
    await askAI(true, null, true, async () => {
      const appendedAny = await drainBufferIntoHistory({admittedStart: true});
      startedTurn = appendedAny;
      return appendedAny;
    });
  } finally {
    isFlushingAppendBuffer = false;
    // The turn finalizer cannot drain while this lock is held. Resume later arrivals now.
    if ((startedTurn || attemptedTask && !pendingAppendBuffer.value.includes(attemptedTask)) && pendingAppendBuffer.value.length) nextTick(() => { flushAppendBuffer(); });
  }
};

watch([conversationLeasePending, loading, currentTaskConfig, isMcpLoading, compacting, isPreparingSend, controlTransferPending, desktopTakeoverPending, activeRemoteCommand, activeLocalExecution], (now, prev) => {
  if (!isFlushingAppendBuffer && prev.some((busy, index) => busy && !now[index])) {
    nextTick(() => { flushAppendBuffer(); });
  }
});

const isAbortError = (error) => {
  if (!error) return false;
  return error.name === 'AbortError' || String(error?.message || '').includes('aborted');
};

const createAbortError = () => {
  if (typeof DOMException === 'function') {
    return new DOMException('The operation was aborted.', 'AbortError');
  }
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  return error;
};


const hasMeaningfulAssistantStreamOutput = (part) => {
  const delta = part?.choices?.[0]?.delta;
  if (delta && (delta.content || delta.reasoning_content || delta.reasoning || delta.tool_calls?.length || delta.extra_content || delta.thought_signature)) return true;
  return Boolean(
    (part?.type === 'response.output_text.delta' && part.delta)
    || (part?.type === 'response.reasoning_summary_text.delta' && part.delta)
    || (part?.type === 'response.output_item.added' && part.item?.type === 'function_call')
    || (part?.type === 'response.function_call_arguments.delta' && part.delta)
  );
};


const normalizeAssistantMessageContent = (content) => {
  if (Array.isArray(content)) return content.filter(part => part && typeof part === 'object');
  if (typeof content === 'string') {
    return content.trim() ? [{ type: 'text', text: content }] : [];
  }
  return [];
};

const appendTerminalNoticeToAssistantContent = (content, terminalNotice) => {
  const normalizedContent = normalizeAssistantMessageContent(content);
  if (!terminalNotice || !terminalNotice.trim()) {
    return normalizedContent;
  }
  const noticeText = terminalNotice.trim();
  if (noticeText && normalizedContent.some(part => part?.type === 'text' && typeof part.text === 'string' && part.text.includes(noticeText))) {
    return normalizedContent;
  }

  if (normalizedContent.length === 0) {
    return [{ type: 'text', text: terminalNotice }];
  }

  const nextContent = normalizedContent.map(part => ({ ...part }));
  for (let index = nextContent.length - 1; index >= 0; index -= 1) {
    const part = nextContent[index];
    if (part?.type === 'text' && typeof part.text === 'string') {
      part.text = `${part.text}${terminalNotice}`;
      return nextContent;
    }
  }

  nextContent.push({ type: 'text', text: terminalNotice });
  return nextContent;
};

const ASSISTANT_CANCELLED_NOTICE_MARKDOWN = "\n\n> **请求已取消**";

const getAssistantTerminalNoticeMarkdown = (aborted, errorDisplay) => {
  if (aborted) {
    return ASSISTANT_CANCELLED_NOTICE_MARKDOWN;
  }
  return `\n\n> **错误信息**：${errorDisplay}`;
};

const getCurrentAssistantDisplayName = () => {
  return modelMap.value[model.value] || model.value.split('|')[1] || model.value || '';
};

const findAssistantTurnBubbleIndex = (turnMeta = activeAssistantTurnMeta) => {
  const assistantMessageId = turnMeta?.assistantMessageId;
  if (assistantMessageId !== undefined && assistantMessageId !== null) {
    const index = chat_show.value.findIndex(msg => msg?.role === 'assistant' && msg.id === assistantMessageId);
    if (index !== -1) return index;
  }

  for (let index = chat_show.value.length - 1; index >= 0; index -= 1) {
    const message = chat_show.value[index];
    if (message?.role === 'assistant' && !message.endTime && !message.completedTimestamp) {
      return index;
    }
  }
  return -1;
};

// Inspect only the active canonical tail. No request payload clone is needed
// to pair already-recorded responses with the last assistant tool batch.
const buildMissingToolAbortMessages = () => {
  const messages = fullHistory.value;
  const responded = new Set();
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    switch (message?.role) {
      case 'tool':
        if (message.tool_call_id) responded.add(message.tool_call_id);
        break;
      case 'assistant':
        return (Array.isArray(message.tool_calls) ? message.tool_calls : [])
          .filter((call) => call?.id && !responded.has(call.id))
          .map((call) => ({
            tool_call_id: call.id,
            role: 'tool',
            name: call.function?.name || call.name || '',
            content: '[System Note]: Tool call was aborted by user.'
          }));
      case 'user':
      case 'compaction':
        return [];
    }
  }
  return [];
};

// A tool/response already in canonical history owns its identity permanently. Errors and
// cancellation after that point are a separate terminal segment, never a second row with that ID.
const ensureAssistantTerminalBubble = (bubbleIndex, turnMeta) => {
  const bubble = chat_show.value[bubbleIndex];
  if (bubble && !bubble.startTime && turnMeta?.startedAt) bubble.startTime = turnMeta.startedAt;
  if (bubble && !fullHistory.value.some((message) => message?.storageId && message.storageId === bubble.storageId)) return bubbleIndex;
  chat_show.value.push({
    id: messageIdCounter.value++, storageId: createConversationStorageId(),
    role: 'assistant', content: [], reasoning_content: '', status: '', tool_calls: [], answerStage: 'process',
    aiName: bubble?.aiName || getCurrentAssistantDisplayName(),
    voiceName: bubble?.voiceName || selectedVoice.value,
    startTime: bubble?.startTime || turnMeta?.startedAt || Date.now()
  });
  const nextIndex = chat_show.value.length - 1;
  if (turnMeta) turnMeta.assistantMessageId = chat_show.value[nextIndex].id;
  return nextIndex;
};


const finalizeCancelledAssistantTurn = (turnMeta = activeAssistantTurnMeta) => {
  let assistantBubbleIndex = findAssistantTurnBubbleIndex(turnMeta);
  if (turnMeta?.cancellationRecorded) return assistantBubbleIndex;
  assistantBubbleIndex = ensureAssistantTerminalBubble(assistantBubbleIndex, turnMeta);
  const currentBubble = chat_show.value[assistantBubbleIndex];
  currentBubble.storageId = currentBubble.storageId || createConversationStorageId();
  delete currentBubble.isPreparing;
  const interjected = Boolean(turnMeta?.interjected);
  const finalContent = interjected
    ? normalizeAssistantMessageContent(currentBubble.content)
    : appendTerminalNoticeToAssistantContent(currentBubble.content, ASSISTANT_CANCELLED_NOTICE_MARKDOWN);
  const finalReasoningContent = typeof currentBubble.reasoning_content === 'string'
    ? currentBubble.reasoning_content
    : (currentBubble.reasoning_content ? String(currentBubble.reasoning_content) : '');
  const endTime = Date.now();

  currentBubble.content = finalContent;
  currentBubble.reasoning_content = finalReasoningContent;
  currentBubble.status = 'cancelled';
  currentBubble.interjected = interjected;
  currentBubble.answerStage = 'process';
  currentBubble.endTime = endTime;
  currentBubble.completedTimestamp = new Date().toLocaleString('sv-SE');

  if (turnMeta && !turnMeta.cancellationRecorded) {
    const missingToolMessages = buildMissingToolAbortMessages();
    if (missingToolMessages.length > 0) {
      appendFullHistory(...missingToolMessages);
    }
    const hasAssistantOutput = normalizeAssistantMessageContent(finalContent).length > 0 || !!finalReasoningContent.trim();
    if (!interjected || hasAssistantOutput) {
      appendFullHistory({
        role: 'assistant',
        storageId: currentBubble.storageId || createConversationStorageId(),
        content: finalContent,
        reasoning_content: finalReasoningContent || null
      });
    } else if (!fullHistory.value.some(message => message?.storageId && message.storageId === currentBubble.storageId)) {
      const uiIndex = chat_show.value.indexOf(currentBubble);
      if (uiIndex >= 0) chat_show.value.splice(uiIndex, 1);
    }
    turnMeta.cancellationRecorded = true;
  }

  return assistantBubbleIndex;
};

// view_image results become regular, visible user media messages. This makes image context
// durable across reask, save/restore, exports, and model-protocol switches.
const getViewImagePayload = prepareViewImageBatch;

const getViewPdfPayload = (result) => {
  if (result?.__anywhereToolResult !== 'pdf') return null;
  const encodedBytes = result?.pdf?.encodedBytes;
  const fileName = typeof result?.pdf?.fileName === 'string' && result.pdf.fileName.trim()
    ? result.pdf.fileName.trim()
    : 'document.pdf';
  if (result?.pdf?.mimeType !== 'application/pdf') return null;
  if (typeof encodedBytes !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(encodedBytes)) return null;
  return {
    dataUrl: `data:application/pdf;base64,${encodedBytes}`,
    fileName,
    pageCount: Math.max(1, Number(result?.pdf?.pageCount) || 1),
    displayText: typeof result?.display?.text === 'string' ? result.display.text : 'Local PDF loaded as complete document context.'
  };
};


const isToolMediaMessage = (message = {}) => (
  message?.role === 'user' && (message?.origin === 'view_image' || message?.origin === 'view_pdf')
);
const isViewImageMessage = (message = {}) => message?.role === 'user' && message?.origin === 'view_image';
const isUserAuthoredMessage = (message = {}) => message?.role === 'user' && !isToolMediaMessage(message);

const createViewImageMessage = (toolCallId, payload) => ({
  id: messageIdCounter.value++,
  storageId: createConversationStorageId(),
  role: 'user',
  origin: 'view_image',
  sourceToolCallId: toolCallId,
  timestamp: new Date().toLocaleString('sv-SE'),
  content: [
    { type: 'text', text: 'The images returned by view_image are attached in input order. Use them as visual context.' },
    ...payload.images.map(image => ({ type: 'image_url', image_url: { url: image.dataUrl, detail: image.detail } }))
  ]
});


const createViewPdfMessage = (toolCallId, payload) => ({
  id: messageIdCounter.value++,
  storageId: createConversationStorageId(),
  role: 'user',
  origin: 'view_pdf',
  sourceToolCallId: toolCallId,
  timestamp: new Date().toLocaleString('sv-SE'),
  content: [
    { type: 'text', text: 'The PDF returned by the view_pdf tool is attached below. Use the complete document as context to continue the task.' },
    { type: 'file', file: { filename: payload.fileName, file_data: payload.dataUrl, tokenEstimate: { pageCount: payload.pageCount } } }
  ]
});


const MAX_TOOL_RESULT_CHARS = 48 * 1000;

const truncateToolResultForHistory = (text = '') => {
  const value = String(text ?? '');
  if (value.length <= MAX_TOOL_RESULT_CHARS) return value;
  const head = Math.floor(MAX_TOOL_RESULT_CHARS * 0.2);
  const tail = MAX_TOOL_RESULT_CHARS - head - 160;
  return `${value.slice(0, head)}\n\n--- [SYSTEM NOTE: TOOL RESULT TRUNCATED] ---\nOriginal characters: ${value.length}. Kept head ${head} + tail ${Math.max(0, tail)} chars to protect conversation context.\n\n${value.slice(-Math.max(0, tail))}`;
};

const formatToolResult = (result) => {
  let text = '';
  if (result == null) text = '';
  else if (typeof result === 'string') text = result;
  else if (Array.isArray(result)) {
    const textItems = result.filter(item => item?.type === 'text' && typeof item.text === 'string').map(item => item.text);
    if (textItems.length > 0) text = textItems.join('\n\n');
    else {
      try { text = JSON.stringify(result, null, 2); } catch { text = String(result); }
    }
  } else if (typeof result === 'object') {
    if (typeof result.content === 'string') text = result.content;
    else if (Array.isArray(result.content)) {
      const textItems = result.content.filter(item => item?.type === 'text' && typeof item.text === 'string').map(item => item.text);
      if (textItems.length > 0) text = textItems.join('\n\n');
      else {
        try { text = JSON.stringify(result, null, 2); } catch { text = String(result); }
      }
    } else {
      try { text = JSON.stringify(result, null, 2); } catch { text = String(result); }
    }
  } else {
    text = String(result);
  }
  return truncateToolResultForHistory(text);
};


const subAgentTasks = ref([]);
let subAgentStatusPollTimer = null;

const unwrapSubAgentToolText = (value) => {
  let current = formatToolResult(value);
  for (let index = 0; index < 2; index += 1) {
    try {
      const parsed = JSON.parse(current);
      if (Array.isArray(parsed)) {
        const text = parsed.find((item) => item?.type === 'text' && typeof item.text === 'string')?.text;
        if (text) {
          current = text;
          continue;
        }
      }
    } catch {
      // The tool already returned plain text.
    }
    break;
  }
  return current;
};

const parseSubAgentStatus = (value) => {
  try {
    const parsed = JSON.parse(unwrapSubAgentToolText(value));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
};

const upsertSubAgentTask = (snapshot) => {
  if (!snapshot?.subagent_id) return;
  const normalized = { ...snapshot };
  const index = subAgentTasks.value.findIndex((item) => item.subagent_id === normalized.subagent_id);
  if (index >= 0) subAgentTasks.value.splice(index, 1, { ...subAgentTasks.value[index], ...normalized });
  else subAgentTasks.value.unshift(normalized);
};

const registerSubAgentFromToolContent = (toolContent, taskText = '') => {
  const idMatch = String(toolContent || '').match(/(subagent_[\w-]+)/i);
  if (!idMatch) return;
  upsertSubAgentTask({
    subagent_id: idMatch[1],
    status: 'running',
    task: typeof taskText === 'string' && taskText.trim() ? taskText.trim() : '后台 Sub-Agent'
  });
  void refreshSubAgentStatuses();
  scheduleAutoSave({ reason: 'subagent-registered', immediate: true });
};


const normalizeSubAgentSummary = (task) => {
  if (!task || typeof task !== 'object') return null;
  const id = typeof task.subagent_id === 'string' ? task.subagent_id.trim() : '';
  if (!id) return null;
  return {
    subagent_id: id,
    status: task.status || 'running',
    task: typeof task.task === 'string' ? task.task : '后台 Sub-Agent',
    model_route: task.model_route || '',
    model_name: task.model_name || '',
    provider_name: task.provider_name || '',
    created_at: task.created_at || null,
    started_at: task.started_at || null,
    finished_at: task.finished_at || null,
    updated_at: task.updated_at || null
  };
};

const restoreSubAgentTasksFromSession = (sessionData = {}) => {
  const restoredTasks = Array.isArray(sessionData.subAgentTasks)
    ? sessionData.subAgentTasks.map(normalizeSubAgentSummary).filter(Boolean)
    : [];
  subAgentTasks.value = restoredTasks;
  const restoredDetails = sessionData.subAgentDetails && typeof sessionData.subAgentDetails === 'object' && !Array.isArray(sessionData.subAgentDetails)
    ? sessionData.subAgentDetails
    : {};
  const allowedIds = new Set(restoredTasks.map((item) => item.subagent_id));
  const nextDetails = {};
  Object.entries(restoredDetails).forEach(([id, detail]) => {
    if (allowedIds.has(id) && detail && typeof detail === 'object') nextDetails[id] = detail;
  });
  subAgentDetails.value = nextDetails;
  closeSubAgentDetailFromInput();
  void refreshSubAgentStatuses();
};

const clearSubAgentSessionState = () => {
  subAgentTasks.value = [];
  subAgentDetails.value = {};
  closeSubAgentDetailFromInput();
};

const refreshSubAgentStatuses = async () => {
  if (!window.api?.invokeMcpTool || subAgentTasks.value.length === 0) return;
  await Promise.all(subAgentTasks.value.map(async (task) => {
    try {
      const response = await window.api.invokeMcpTool(
        'get_subagent_status',
        withConversationOwnerArgs({ subagent_id: task.subagent_id }),
        null,
        withConversationOwnerContext()
      );
      const snapshot = parseSubAgentStatus(response);
      if (snapshot?.subagent_id) {
        upsertSubAgentTask(snapshot);
        return;
      }
      if (snapshot?.error) {
        // Backend no longer has this task (process restart / expired). Keep conversation-local snapshot.
        if (task.status === 'running') {
          upsertSubAgentTask({ ...task, status: 'stopped', finished_at: Date.now(), updated_at: Date.now() });
        }
      }
    } catch (error) {
      console.warn('[Sub-Agent] Failed to refresh status:', error);
    }
  }));
};

const subAgentDetails = ref({});

const loadSubAgentDetail = async (subagentId) => {
  if (!subagentId || !window.api?.invokeMcpTool) return;
  try {
    const response = await window.api.invokeMcpTool(
      'get_subagent_status',
      withConversationOwnerArgs({
        subagent_id: subagentId,
        include_output: true
      }),
      null,
      withConversationOwnerContext()
    );
    const snapshot = parseSubAgentStatus(response);
    if (!snapshot?.subagent_id) return;
    subAgentDetails.value = { ...subAgentDetails.value, [snapshot.subagent_id]: snapshot };
    upsertSubAgentTask({
      subagent_id: snapshot.subagent_id,
      status: snapshot.status,
      task: snapshot.task,
      model_route: snapshot.model_route,
      model_name: snapshot.model_name,
      provider_name: snapshot.provider_name,
      created_at: snapshot.created_at,
      started_at: snapshot.started_at,
      finished_at: snapshot.finished_at,
      updated_at: snapshot.updated_at
    });
  } catch (error) {
    console.warn('[Sub-Agent] Failed to load detail:', error);
  }
};


const startSubAgentStatusPolling = () => {
  if (subAgentStatusPollTimer) return;
  subAgentStatusPollTimer = window.setInterval(() => void refreshSubAgentStatuses(), 1500);
};

const selectedSubAgentDetailId = ref('');
let subAgentDetailPollTimer = null;

const closeSubAgentDetailFromInput = () => {
  selectedSubAgentDetailId.value = '';
  if (subAgentDetailPollTimer) {
    window.clearInterval(subAgentDetailPollTimer);
    subAgentDetailPollTimer = null;
  }
};

const openSubAgentDetailFromInput = async (subagentId) => {
  selectedSubAgentDetailId.value = subagentId;
  await loadSubAgentDetail(subagentId);
  if (subAgentDetailPollTimer || conversationUiHidden.value || selectedSubAgentDetailId.value !== subagentId) return;
  subAgentDetailPollTimer = window.setInterval(() => {
    const task = subAgentTasks.value.find((item) => item.subagent_id === selectedSubAgentDetailId.value);
    if (!selectedSubAgentDetailId.value) return;
    if (!task || task.status !== 'running') {
      if (subAgentDetailPollTimer) {
        window.clearInterval(subAgentDetailPollTimer);
        subAgentDetailPollTimer = null;
      }
      return;
    }
    void loadSubAgentDetail(task.subagent_id);
  }, 2500);
};


const stopSubAgentFromInput = async (subagentId) => {
  if (!subagentId || !window.api?.invokeMcpTool) return;
  try {
    const response = await window.api.invokeMcpTool(
      'kill_subagent',
      withConversationOwnerArgs({ subagent_id: subagentId }),
      null,
      withConversationOwnerContext()
    );
    const snapshot = parseSubAgentStatus(response);
    if (snapshot?.subagent_id) upsertSubAgentTask(snapshot);
    await refreshSubAgentStatuses();
    if (selectedSubAgentDetailId.value === subagentId) await loadSubAgentDetail(subagentId);
  } catch (error) {
    showDismissibleMessage.error(`结束 Sub-Agent 失败：${error?.message || error}`);
  }
};

const acknowledgeSubAgentFromInput = (subagentId) => {
  const index = subAgentTasks.value.findIndex((task) => task.subagent_id === subagentId);
  if (index >= 0) subAgentTasks.value.splice(index, 1);
  if (subagentId && subAgentDetails.value[subagentId]) {
    const next = { ...subAgentDetails.value };
    delete next[subagentId];
    subAgentDetails.value = next;
  }
  if (selectedSubAgentDetailId.value === subagentId) closeSubAgentDetailFromInput();
};

const acknowledgeAllFinishedSubAgentsFromInput = () => {
  const keepRunning = [];
  const removedIds = new Set();
  subAgentTasks.value.forEach((task) => {
    if (task?.status === 'running') keepRunning.push(task);
    else if (task?.subagent_id) removedIds.add(task.subagent_id);
  });
  subAgentTasks.value = keepRunning;
  if (removedIds.size > 0) {
    const nextDetails = { ...subAgentDetails.value };
    removedIds.forEach((id) => { delete nextDetails[id]; });
    subAgentDetails.value = nextDetails;
  }
  if (selectedSubAgentDetailId.value && removedIds.has(selectedSubAgentDetailId.value)) {
    closeSubAgentDetailFromInput();
  }
  scheduleAutoSave({ reason: 'subagent-ack-all', immediate: true });
};

const killAllRunningSubAgentsForCurrentConversation = async () => {
  if (!window.api?.invokeMcpTool) return;
  const runningTasks = subAgentTasks.value.filter((task) => task?.status === 'running' && task?.subagent_id);
  if (runningTasks.length === 0) return;

  await Promise.all(runningTasks.map(async (task) => {
    try {
      await window.api.invokeMcpTool(
        'kill_subagent',
        withConversationOwnerArgs({ subagent_id: task.subagent_id }),
        null,
        withConversationOwnerContext()
      );
      upsertSubAgentTask({
        ...task,
        status: 'stopped',
        finished_at: Date.now(),
        updated_at: Date.now()
      });
    } catch (error) {
      console.warn('[Sub-Agent] Failed to kill on conversation close:', task.subagent_id, error);
      upsertSubAgentTask({
        ...task,
        status: 'stopped',
        finished_at: Date.now(),
        updated_at: Date.now()
      });
    }
  }));
};

const rerunSubAgentFromInput = async (subagentId) => {
  if (!subagentId || !window.api?.invokeMcpTool) return;
  try {
    const response = await window.api.invokeMcpTool(
      'rerun_subagent',
      withConversationOwnerArgs({ subagent_id: subagentId }),
      null,
      withConversationOwnerContext()
    );
    const returnedId = String(formatToolResult(response) || '').match(/(subagent_[\w-]+)/i)?.[1];
    if (returnedId !== subagentId) throw new Error('重新运行未保持当前 Sub-Agent ID');
    if (subAgentDetails.value[subagentId]) {
      const next = { ...subAgentDetails.value };
      delete next[subagentId];
      subAgentDetails.value = next;
    }
    upsertSubAgentTask({ subagent_id: subagentId, status: 'running', task: '后台 Sub-Agent' });
    void refreshSubAgentStatuses();
    if (selectedSubAgentDetailId.value === subagentId) void openSubAgentDetailFromInput(subagentId);
  } catch (error) {
    showDismissibleMessage.error(`重新运行 Sub-Agent 失败：${error?.message || error}`);
  }
};


const resolvePendingToolApprovals = (isApproved = false) => {
  pendingToolApprovals.value.forEach(({resolve}) => {
    try {
      resolve(isApproved);
    } catch {
      // ignore approval resolve race
    }
  });
  pendingToolApprovals.value.clear();
};

const handleToolApproval = (toolCallId, isApproved, remote = false) => {
  if (!remote && !ensureLocalConversationWriteAccess(false)) return;
  const approval = pendingToolApprovals.value.get(toolCallId);
  if (approval) {
    approval.resolve(isApproved);
    pendingToolApprovals.value.delete(toolCallId);
    const execution = activeRemoteCommand.value || activeAssistantTurnMeta?.remoteCommand;
    if (execution) emitRemoteRendererEvent('conversation.choice.resolved', execution, {toolCallId});
  }
};

// --- Better Work：前端拦截的交互工具（不走审批 / invokeMcpTool） ---
const BETTERWORK_FRONTEND_TOOLS = new Set(['ask_user_choice', 'task_write', 'task_read']);

const resolvePendingChoices = (payload = null) => {
  pendingChoices.value.forEach((resolve) => {
    try { resolve(payload); } catch { /* ignore choice resolve race */ }
  });
  pendingChoices.value.clear();
};

const handleChoiceSubmit = (toolCallId, payload, remote = false) => {
  if (!remote && !ensureLocalConversationWriteAccess(false)) return;
  const resolver = pendingChoices.value.get(toolCallId);
  if (resolver) {
    resolver(payload);
    pendingChoices.value.delete(toolCallId);
    const execution = activeRemoteCommand.value || activeAssistantTurnMeta?.remoteCommand;
    if (execution) emitRemoteRendererEvent('conversation.choice.resolved', execution, {toolCallId});
  }
};

const buildChoiceResultText = (questions, answer) => {
  if (!answer || !Array.isArray(answer.responses)) {
    return 'The user cancelled the selection (the request was interrupted).';
  }
  const lines = answer.responses.map((r, i) => {
    const q = questions[r.questionIndex] || questions[i] || {};
    const qText = q.question || r.question || `Question ${i + 1}`;
    if (r.type === 'discuss') {
      return `Q: ${qText}\nA: The user wants to discuss this question further. Proactively ask clarifying follow-up questions before proceeding.`;
    }
    if (r.type === 'custom') {
      return `Q: ${qText}\nA (user's own input): ${r.customText || ''}`;
    }
    const selected = Array.isArray(r.selected) ? r.selected.join('; ') : '';
    return `Q: ${qText}\nA: ${selected}`;
  });
  return lines.join('\n\n');
};

const normalizeTaskStatus = (status) => {
  const s = String(status || '').toLowerCase();
  if (s === 'in_progress' || s === 'doing' || s === 'active' || s === 'running') return 'in_progress';
  if (s === 'completed' || s === 'done' || s === 'finished') return 'completed';
  return 'pending';
};

const normalizeTaskList = (tasks) => {
  if (!Array.isArray(tasks)) return [];
  return tasks
    .filter(t => t && typeof t.content === 'string')
    .map((t, i) => ({
      id: i,
      content: t.content,
      status: normalizeTaskStatus(t.status),
      steps: Array.isArray(t.steps)
        ? t.steps
            .filter(s => s && typeof s.content === 'string')
            .map(s => ({ content: s.content, status: normalizeTaskStatus(s.status) }))
        : []
    }));
};

const applyTaskList = (tasks) => {
  taskList.value = normalizeTaskList(tasks);
  if (taskList.value.length > 0) {
    taskPanelVisible.value = true;
  }
  const execution = activeRemoteCommand.value || activeAssistantTurnMeta?.remoteCommand;
  if (execution) {
    emitRemoteRendererEvent('conversation.tasks.updated', execution, {
      tasks: taskList.value
    });
  }
};

const serializeTaskListForModel = (tasks) => {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    return 'The task list is currently empty.';
  }
  const lines = tasks.map((t, i) => {
    let block = `${i + 1}. [${t.status}] ${t.content}`;
    if (Array.isArray(t.steps) && t.steps.length > 0) {
      block += '\n' + t.steps.map(s => `   - [${s.status}] ${s.content}`).join('\n');
    }
    return block;
  });
  return 'Current task list:\n' + lines.join('\n');
};

const handleBetterWorkTool = async (toolCall, args, uiToolCall, onToolUpdate = () => {}) => {
  if (toolCall.function.name === 'ask_user_choice') {
    const questions = Array.isArray(args?.questions) ? args.questions : [];
    if (questions.length === 0) {
      if (uiToolCall) { uiToolCall.approvalStatus = 'finished'; uiToolCall.result = 'No questions were provided.'; onToolUpdate(); }
      return 'No questions were provided.';
    }
    if (uiToolCall) {
      uiToolCall.choiceData = { questions };
      uiToolCall.approvalStatus = 'choosing';
      uiToolCall.result = '等待用户选择...';
      onToolUpdate();
    }
    const answer = await new Promise((resolve) => {
      // Register before notifying Mobile so an immediate tap cannot arrive
      // before this renderer has a resolver for the tool call.
      pendingChoices.value.set(toolCall.id, resolve);
      const execution = activeRemoteCommand.value || activeAssistantTurnMeta?.remoteCommand;
      if (execution) {
        emitRemoteRendererEvent('conversation.choice.required', execution, {
          toolCallId: toolCall.id,
          questions
        });
      }
    });
    const resultText = buildChoiceResultText(questions, answer);
    if (uiToolCall) {
      uiToolCall.approvalStatus = answer ? 'finished' : 'rejected';
      uiToolCall.result = resultText;
      onToolUpdate();
    }
    return resultText;
  }
  if (toolCall.function.name === 'task_write') {
    const tasks = Array.isArray(args?.tasks) ? args.tasks : [];
    applyTaskList(tasks);
    const total = taskList.value.length;
    const done = taskList.value.filter(t => t.status === 'completed').length;
    const ack = `Task list updated: ${total} task(s) total, ${done} completed.`;
    if (uiToolCall) { uiToolCall.approvalStatus = 'finished'; uiToolCall.result = ack; onToolUpdate(); }
    return ack;
  }
  if (toolCall.function.name === 'task_read') {
    const text = serializeTaskListForModel(taskList.value);
    if (uiToolCall) { uiToolCall.approvalStatus = 'finished'; uiToolCall.result = text; onToolUpdate(); }
    return text;
  }
  return '';
};

const isMcpDialogVisible = ref(false);
const sessionMcpServerIds = ref([]);
const openaiFormattedTools = ref([]);
const builtinAgentListToolName = ref('');
const builtinPromptCapabilities = ref([]);
const mcpSearchQuery = ref('');
const mcpFilter = ref('all');
const isRefreshingMcp = ref(false);
const mcpToolCache = ref({});
const sessionMcpToolOverrides = ref({});
const expandedMcpServers = ref(new Set());

const lastAppliedMcpConfigFingerprint = ref('');

const stableComparableValue = (value) => {
  if (Array.isArray(value)) return value.map(stableComparableValue);
  if (value && typeof value === 'object') {
    return Object.keys(value).sort().reduce((acc, key) => {
      const item = stableComparableValue(value[key]);
      if (item !== undefined) acc[key] = item;
      return acc;
    }, {});
  }
  return value;
};


const buildComparableMcpServerConfig = (server = {}) => ({
  type: server?.type || '',
  command: server?.command || '',
  args: Array.isArray(server?.args) ? [...server.args] : [],
  baseUrl: server?.baseUrl || '',
  env: server?.env && typeof server.env === 'object'
    ? Object.entries(server.env).sort(([a], [b]) => String(a).localeCompare(String(b)))
    : [],
  headers: server?.headers && typeof server.headers === 'object'
    ? Object.entries(server.headers).sort(([a], [b]) => String(a).localeCompare(String(b)))
    : [],
  auth: stableComparableValue(server?.auth || null),
  isPersistent: Boolean(server?.isPersistent),
  cacheMinutes: Number(server?.cacheMinutes) || 1440,
  timeoutSeconds: Number(server?.timeoutSeconds) || 120
});

const buildSelectedMcpConfigFingerprint = (serverIds = sessionMcpServerIds.value, mcpServers = currentConfig.value?.mcpServers || {}) => {
  const payload = (Array.isArray(serverIds) ? [...serverIds] : [])
    .filter(id => mcpServers && mcpServers[id])
    .sort()
    .map((id) => ({
      id,
      config: buildComparableMcpServerConfig(mcpServers[id])
    }));

  return JSON.stringify(payload);
};


const cloneMcpTools = (tools = []) => Array.isArray(tools)
  ? tools.map(tool => ({ ...tool }))
  : [];

const getSessionToolList = (serverId) => {
  const cachedTools = Array.isArray(mcpToolCache.value?.[serverId])
    ? cloneMcpTools(mcpToolCache.value[serverId])
    : [];
  const overrideTools = Array.isArray(sessionMcpToolOverrides.value?.[serverId])
    ? sessionMcpToolOverrides.value[serverId]
    : [];

  if (cachedTools.length === 0) {
    return cloneMcpTools(overrideTools);
  }

  if (overrideTools.length === 0) {
    return cachedTools;
  }

  const overrideStateMap = new Map(
    overrideTools.map(tool => [tool.name, tool.enabled !== false])
  );

  return cachedTools.map(tool => overrideStateMap.has(tool.name)
    ? { ...tool, enabled: overrideStateMap.get(tool.name) }
    : tool);
};

// Only session enablement may override the main process catalog, never a saved schema.
const getEffectiveMcpToolCache = () => sessionMcpToolOverrides.value;

const stopMcpRefreshListener = window.api.onMcpToolsRefreshed?.(() => {
  requestApplyMcpTools(false, 'mcp-tools-refreshed');
});

const stopMcpFailureListener = window.api.onMcpStartupFailed?.(({ serverId, needsAuth }) => {
  if (!sessionMcpServerIds.value.includes(serverId)) return;
  const name = currentConfig.value.mcpServers?.[serverId]?.name || serverId;
  sessionMcpServerIds.value = sessionMcpServerIds.value.filter(id => id !== serverId);
  tempSessionMcpServerIds.value = tempSessionMcpServerIds.value.filter(id => id !== serverId);
  showDismissibleMessage.error(`MCP「${name}」加载失败，已取消勾选。${needsAuth ? '请在 MCP 设置中登录。' : ''}`);
  requestApplyMcpTools(false, 'startup-failed');
});

const toggleMcpServerExpansion = (serverId) => {
  if (expandedMcpServers.value.has(serverId)) {
    expandedMcpServers.value.delete(serverId);
  } else {
    expandedMcpServers.value.add(serverId);
  }
};

const refreshSelectedMcpServers = async () => {
  if (tempSessionMcpServerIds.value.length === 0) {
    showDismissibleMessage.warning('请先勾选需要刷新的 MCP 服务');
    return;
  }
  isRefreshingMcp.value = true;
  let successCount = 0;
  let failCount = 0;

  for (const id of tempSessionMcpServerIds.value) {
    const serverConf = currentConfig.value.mcpServers[id];
    if (!serverConf || serverConf.type === 'builtin') continue;

    const configToTest = {
      id: id,
      type: serverConf.type,
      command: serverConf.command,
      baseUrl: serverConf.baseUrl,
      env: serverConf.env,
      headers: serverConf.headers,
      auth: serverConf.auth,
      args: serverConf.args,
      timeoutSeconds: serverConf.timeoutSeconds
    };

    const res = await window.api.testMcpConnection(configToTest);
    if (res.success) {
      successCount++;
    } else {
      failCount++;
    }
  }

  // 刷新完毕后，重新拉取最新的全局缓存；当前窗口 override 继续保留，不做广播
  mcpToolCache.value = await window.api.getMcpToolCache() || {};
  isRefreshingMcp.value = false;

  if (failCount === 0 && successCount > 0) {
    showDismissibleMessage.success(`成功刷新 ${successCount} 个服务的工具缓存`);
  } else if (failCount > 0) {
    showDismissibleMessage.warning(`刷新完成: ${successCount} 成功, ${failCount} 失败`);
  } else {
    showDismissibleMessage.info(`选中的皆为内置服务，无需手动刷新`);
  }
};

// 切换具体工具的启用状态（仅当前会话生效，不写入全局缓存，避免广播风暴）
const handleMcpToolStatusChange = async (serverId, toolName, enabled) => {
  const currentTools = cloneMcpTools(getSessionToolList(serverId));
  if (!currentTools.length) return;

  const toolIndex = currentTools.findIndex(t => t.name === toolName);
  if (toolIndex === -1) return;

  currentTools[toolIndex].enabled = enabled;
  sessionMcpToolOverrides.value = {
    ...sessionMcpToolOverrides.value,
    [serverId]: currentTools
  };
};

const getToolCounts = (serverId) => {
  const tools = getSessionToolList(serverId);
  if (!tools || !Array.isArray(tools) || tools.length === 0) return null;

  const total = tools.length;
  const enabled = tools.filter(t => t.enabled !== false).length;

  return { enabled, total };
};

const isMcpActive = computed(() => sessionMcpServerIds.value.length > 0);

const availableMcpServers = computed(() => {
  if (!currentConfig.value || !currentConfig.value.mcpServers) return [];
  return Object.entries(currentConfig.value.mcpServers)
    .filter(([, server]) => server.isActive)
    .map(([id, server]) => ({ id, ...server }))
    .sort((a, b) => a.name.localeCompare(b.name));
});

const filteredMcpServers = computed(() => {
  let servers = availableMcpServers.value;
  if (mcpFilter.value === 'selected') {
    servers = servers.filter(server => tempSessionMcpServerIds.value.includes(server.id));
  } else if (mcpFilter.value === 'unselected') {
    servers = servers.filter(server => !tempSessionMcpServerIds.value.includes(server.id));
  } else if (mcpFilter.value === 'preset') {
    const presetMcpServerIds = currentConfig.value?.prompts?.[CODE.value]?.defaultMcpServers;
    const presetMcpServerIdSet = new Set(Array.isArray(presetMcpServerIds) ? presetMcpServerIds : []);
    servers = servers.filter(server => presetMcpServerIdSet.has(server.id));
  }
  if (mcpSearchQuery.value) {
    const query = mcpSearchQuery.value.toLowerCase();
    servers = servers.filter(server =>
      (server.name && server.name.toLowerCase().includes(query)) ||
      (server.description && server.description.toLowerCase().includes(query)) ||
      (server.tags && Array.isArray(server.tags) && server.tags.some(tag => tag.toLowerCase().includes(query))) ||
      // 新增：支持按原始类型(如 'builtin')和显示名称(如 '内置')搜索
      (server.type && server.type.toLowerCase().includes(query)) ||
      (server.type && getDisplayTypeName(server.type).toLowerCase().includes(query))
    );
  }
  return servers;
});

const isSkillDialogVisible = ref(false);
const sessionSkillIds = ref([]);
const tempSessionSkillIds = ref([]); // 弹窗内的临时选择状态
const allSkillsList = ref([]);
const skillSearchQuery = ref('');
const skillFilter = ref('all'); // 新增筛选状态
const expandedSkillDescriptions = ref(new Set());

const toggleSkillDescriptionExpansion = (skillName) => {
  if (expandedSkillDescriptions.value.has(skillName)) {
    expandedSkillDescriptions.value.delete(skillName);
  } else {
    expandedSkillDescriptions.value.add(skillName);
  }
};

const filteredSkillsList = computed(() => {
  let list = allSkillsList.value;

  // 1. 状态筛选
  if (skillFilter.value === 'selected') {
    list = list.filter(s => tempSessionSkillIds.value.includes(s.name));
  } else if (skillFilter.value === 'unselected') {
    list = list.filter(s => !tempSessionSkillIds.value.includes(s.name));
  }

  // 2. 搜索筛选
  if (skillSearchQuery.value) {
    const query = skillSearchQuery.value.toLowerCase();
    list = list.filter(s =>
      s.name.toLowerCase().includes(query) ||
      (s.description && s.description.toLowerCase().includes(query))
    );
  }
  return list;
});

const selectAllSkills = () => {
  const visibleNames = filteredSkillsList.value.map(s => s.name);
  const newSet = new Set([...tempSessionSkillIds.value, ...visibleNames]);
  tempSessionSkillIds.value = Array.from(newSet);
};

const clearSkills = () => {
  tempSessionSkillIds.value = [];
};

const getRuntimeSkillPath = async () => {
  const currentPath = typeof currentConfig.value?.skillPath === 'string' ? currentConfig.value.skillPath.trim() : '';
  if (currentPath) return currentPath;
  if (!window.api?.getConfig) return '';

  try {
    const configResult = await window.api.getConfig();
    const runtimePath = typeof configResult?.config?.skillPath === 'string' ? configResult.config.skillPath.trim() : '';
    if (runtimePath && currentConfig.value) {
      currentConfig.value.skillPath = runtimePath;
    }
    return runtimePath;
  } catch (error) {
    console.error('获取运行时 Skill 路径失败:', error);
    return '';
  }
};

const normalizeSkillSelectionToNames = (skillSelection = [], availableSkills = []) => {
  const normalizedSelection = Array.isArray(skillSelection)
    ? skillSelection.map((item) => String(item || '').trim()).filter(Boolean)
    : [];

  if (normalizedSelection.length === 0) return [];

  const skillNameSet = new Set();
  const skillMap = new Map();

  (Array.isArray(availableSkills) ? availableSkills : []).forEach((skill) => {
    const normalizedName = String(skill?.name || '').trim();
    const normalizedId = String(skill?.id || '').trim();
    if (normalizedName) {
      skillMap.set(normalizedName, normalizedName);
      skillNameSet.add(normalizedName);
    }
    if (normalizedId && normalizedName) {
      skillMap.set(normalizedId, normalizedName);
    }
  });

  const resolved = [];
  normalizedSelection.forEach((item) => {
    const mappedName = skillMap.get(item) || item;
    if (mappedName && !resolved.includes(mappedName)) {
      resolved.push(mappedName);
    }
  });

  return resolved.filter((name) => !skillNameSet.size || skillNameSet.has(name));
};

const applyNormalizedSkillSelection = (skillSelection = [], availableSkills = allSkillsList.value) => {
  const normalizedSkillNames = normalizeSkillSelectionToNames(skillSelection, availableSkills);
  sessionSkillIds.value = [...normalizedSkillNames];
  tempSessionSkillIds.value = [...normalizedSkillNames];
  return normalizedSkillNames;
};



const toggleSkillDialog = async () => {
  if (!isSkillDialogVisible.value) {
    tempSessionSkillIds.value = [...sessionSkillIds.value];
    skillFilter.value = 'all';
    skillSearchQuery.value = '';
    expandedSkillDescriptions.value = new Set();

    const path = await getRuntimeSkillPath();
    if (path) {
      try {
        const skills = await window.api.listSkills(path);
        // 过滤并排序
        allSkillsList.value = skills.filter(s => !s.disabled).sort((a, b) => a.name.localeCompare(b.name));
      } catch (e) {
        console.error("Fetch skills failed:", e);
        ElMessage.error("刷新技能列表失败");
      }
    }
  }
  isSkillDialogVisible.value = !isSkillDialogVisible.value;
};

const fetchSkillsList = async () => {
  const path = await getRuntimeSkillPath();
  if (!path) return;

  try {
    const skills = await window.api.listSkills(path);
    allSkillsList.value = skills.filter(s => !s.disabled).sort((a, b) => a.name.localeCompare(b.name));
    applyNormalizedSkillSelection(sessionSkillIds.value, allSkillsList.value);
  } catch (e) {
    console.error("Fetch skills failed:", e);
  }
};

const getActiveBuiltinIds = () => {
  if (!currentConfig.value.mcpServers) return [];
  return Object.entries(currentConfig.value.mcpServers)
    .filter(([, server]) => server.type === 'builtin' && server.isActive !== false)
    .map(([id]) => id);
};

const handleQuickSkillToggle = async (skillName) => {
  const index = sessionSkillIds.value.indexOf(skillName);
  if (index === -1) {
    sessionSkillIds.value.push(skillName);
    // 同步更新 tempSessionSkillIds 防止弹窗状态不同步
    if (!tempSessionSkillIds.value.includes(skillName)) {
      tempSessionSkillIds.value.push(skillName);
    }

    // 检查是否需要自动启用内置 MCP
    {
      const builtinIds = getActiveBuiltinIds();

      let changed = false;
      builtinIds.forEach(id => {
        if (!sessionMcpServerIds.value.includes(id)) {
          sessionMcpServerIds.value.push(id);
          changed = true;
        }
        // 同步 temp 列表
        if (!tempSessionMcpServerIds.value.includes(id)) {
          tempSessionMcpServerIds.value.push(id);
        }
      });

      if (changed) {
        showDismissibleMessage.success(`已启用 Skill "${skillName}" (并自动关联内置 MCP)`);
        await requestApplyMcpTools(false, 'skill-builtin-auto-enable'); // 重新加载 MCP
        return;
      }
    }
    showDismissibleMessage.success(`已启用 Skill "${skillName}"`);
  } else {
    sessionSkillIds.value.splice(index, 1);
    // 同步删除 temp
    const tempIndex = tempSessionSkillIds.value.indexOf(skillName);
    if (tempIndex !== -1) tempSessionSkillIds.value.splice(tempIndex, 1);
    showDismissibleMessage.info(`已禁用 Skill "${skillName}"`);
  }
};

const handleSkillForkToggle = async (skill) => {
  const newForkState = skill.context !== 'fork';
  try {
    const path = await getRuntimeSkillPath();
    if (!path) {
      throw new Error('Skill 路径未配置');
    }

    await window.api.toggleSkillForkMode(path, skill.id, newForkState);

    // 更新本地状态
    skill.context = newForkState ? 'fork' : 'normal';
    ElMessage.success(newForkState ? '已开启 Sub-Agent 模式' : '已关闭 Sub-Agent 模式');
  } catch (e) {
    ElMessage.error('模式切换失败: ' + e.message);
  }
};

const toggleSkillSelection = (skillName) => {
  const idx = tempSessionSkillIds.value.indexOf(skillName);
  if (idx === -1) {
    tempSessionSkillIds.value.push(skillName);
  } else {
    tempSessionSkillIds.value.splice(idx, 1);
  }
};

const handleSkillSelectionConfirm = async () => {
  sessionSkillIds.value = [...tempSessionSkillIds.value];
  isSkillDialogVisible.value = false;

  if (sessionSkillIds.value.length > 0) {
    const builtinIds = getActiveBuiltinIds();

    let changed = false;
    builtinIds.forEach(id => {
      if (!sessionMcpServerIds.value.includes(id)) {
        sessionMcpServerIds.value.push(id);
        changed = true;
      }
      if (!tempSessionMcpServerIds.value.includes(id)) {
        tempSessionMcpServerIds.value.push(id);
      }
    });

    if (changed) {
      showDismissibleMessage.success('已自动启用内置 MCP 服务以支持 Skill');
      await requestApplyMcpTools(false, 'skill-builtin-auto-enable');
    }
  }
};

const isViewingLastMessage = computed(() => {
  if (focusedMessageIndex.value === null) return false;
  return focusedMessageIndex.value === getLastNavigableMessageIndex();
});

const nextButtonTooltip = computed(() => {
  return isViewingLastMessage.value ? '滚动到底部' : '查看下一条消息';
});

// 滚动到底部函数
const scrollToBottom = async (behavior = 'auto') => {
  await nextTick();
  const el = chatContainerRef.value?.$el;
  if (el) {
    // 重新激活粘滞状态
    isSticky.value = true;
    el.scrollTo({
      top: el.scrollHeight,
      behavior: behavior
    });
    chatViewport.readScrollport(el);
  }
};

const visibleHistoryStartsAtCompaction = () => compactConfig.value.hideCompactedMessages !== false
  && chatViewport.layout.value.rows[0]?.message.role === 'compaction';

const cancelConversationStartJump = () => {
  if (!jumpingToConversationStart.value) return;
  navigationScrollRequestId += 1;
  jumpingToConversationStart.value = false;
};

const scrollToTop = async () => {
  const el = chatContainerRef.value?.$el;
  if (!el || jumpingToConversationStart.value) return;
  const requestId = ++navigationScrollRequestId;
  const startStorage = currentConversationStorage.value;
  const isCurrent = () => {
    const current = currentConversationStorage.value;
    return requestId === navigationScrollRequestId && el === chatContainerRef.value?.$el
      && !conversationUiHidden.value && !isClosingWindow.value
      && current?.conversationId === startStorage?.conversationId && current?.dirPath === startStorage?.dirPath;
  };
  const pinStart = () => {
    el.scrollTo({ top: 0, behavior: 'auto' });
    chatViewport.readScrollport(el);
    lastKnownChatScrollTop = el.scrollTop;
    const atBottom = el.scrollHeight - el.clientHeight <= 20;
    isAtBottom.value = atBottom;
    showScrollToBottomButton.value = !atBottom;
    focusedMessageIndex.value = chatViewport.layout.value.rows[0]?.index ?? null;
  };
  jumpingToConversationStart.value = true;
  isForcingScroll.value = false;
  isSticky.value = false;
  clearStickyScrollFrames();
  try {
    pinStart();
    await nextTick();
    while (isCurrent()) {
      const storage = currentConversationStorage.value;
      if (!storage?.isPaged || storage.hasMore === false || !(Number(storage.loadedFromUiOrder) > 1)
        || visibleHistoryStartsAtCompaction()) break;
      const result = await loadOlderConversationPage();
      if (!isCurrent()) return;
      if (result === 'failed') {
        showDismissibleMessage.warning('更早的消息未能加载，已跳到当前历史顶部。');
        break;
      }
      if (result !== 'loaded' || Number(currentConversationStorage.value?.loadedFromUiOrder) >= Number(storage.loadedFromUiOrder)) break;
      // Let virtual geometry settle before proceeding, keeping the explicit top intent.
      await nextTick();
      if (isCurrent()) pinStart();
    }
    if (isCurrent()) pinStart();
  } finally {
    if (requestId === navigationScrollRequestId) jumpingToConversationStart.value = false;
  }
};

// 强制滚动（点击按钮时）
const forceScrollToBottom = () => {
  cancelConversationStartJump();
  isForcingScroll.value = true;
  isSticky.value = true; // 强制激活粘滞
  isAtBottom.value = true;
  showScrollToBottomButton.value = false;
  focusedMessageIndex.value = getLastNavigableMessageIndex();

  // 点击按钮时，为了视觉反馈，可以使用平滑滚动
  scrollToBottom('smooth');
  centerActiveNavNode(focusedMessageIndex.value);

  setTimeout(() => { isForcingScroll.value = false; }, 500);
};

const findFocusedMessageIndex = () => {
  const container = chatContainerRef.value?.$el;
  if (!container) return;
  const containerRect = container.getBoundingClientRect();
  let closestIndex = -1;
  let smallestDistance = Infinity;
  for (const row of viewportRows.value) {
    const element = row.kind === 'work'
      ? container.querySelector(`.chat-virtual-row[data-timeline-row-id="${row.id}"]`)
      : getMessageElementByIndex(row.index);
    if (!element) continue;
    const index = row.index;
    const messageRect = element.getBoundingClientRect();
    if (messageRect.top >= containerRect.bottom || messageRect.bottom <= containerRect.top) continue;
    const distance = Math.abs(messageRect.top - containerRect.top);
    if (distance < smallestDistance) {
      smallestDistance = distance;
      closestIndex = index;
    }
  }
  if (closestIndex !== -1) focusedMessageIndex.value = closestIndex;
  else if (isSticky.value || isAtBottom.value) focusedMessageIndex.value = getLastNavigableMessageIndex();
};

const markUserScrollIntent = () => {
  cancelConversationStartJump();
  lastUserScrollIntentAt = Date.now();
};


let olderConversationPageFlight = null;
const loadOlderConversationPage = () => {
  const storage = currentConversationStorage.value;
  if (!storage?.isPaged || storage.hasMore === false || (!storage.loadedFromOrdinal && !storage.loadedFromUiOrder)) return;
  if (olderConversationPageFlight?.storage === storage) return olderConversationPageFlight.promise;
  const promise = readOlderConversationPage(storage);
  const flight = { storage, promise };
  olderConversationPageFlight = flight;
  void promise.then(() => {
    if (olderConversationPageFlight === flight) olderConversationPageFlight = null;
  });
  return promise;
};

const readOlderConversationPage = async (storage) => {
  try {
    const page = await window.api.loadConversationPage({
      dirPath: storage.dirPath,
      conversationId: storage.conversationId,
      beforeOrdinal: storage.loadedFromOrdinal || null,
      beforeUiOrder: storage.loadedFromUiOrder || null,
      pageSize: storage.pageSize || 200
    });
    // A late read must not merge into a reloaded or switched transcript.
    if (currentConversationStorage.value !== storage || isClosingWindow.value) return 'stopped';
    const earlier = (next, previous) => {
      const value = Number(next);
      return Number.isSafeInteger(value) && value > 0 && (!previous || value < Number(previous)) ? value : previous;
    };
    const loadedFromOrdinal = earlier(page.loadedFromOrdinal, storage.loadedFromOrdinal);
    const loadedFromUiOrder = earlier(page.loadedFromUiOrder, storage.loadedFromUiOrder);
    const progressed = loadedFromOrdinal !== storage.loadedFromOrdinal || loadedFromUiOrder !== storage.loadedFromUiOrder;
    const knownMessageIds = new Set(fullHistory.value.map((message) => message?.storageId).filter(Boolean));
    const olderMessages = (page.messages || []).filter((message) => message?.role !== 'system' && !knownMessageIds.has(message?.storageId));
    const knownUiIds = new Set(chat_show.value.map((message) => message?.uiStorageId).filter(Boolean));
    const olderUi = (page.uiMessages || []).filter((message) => message?.role !== 'system' && !knownUiIds.has(message?.uiStorageId));
    if (olderMessages.length) {
      fullHistory.value = [
        ...fullHistory.value.filter((message) => message?.role === 'system'),
        ...olderMessages,
        ...fullHistory.value.filter((message) => message?.role !== 'system')
      ];
    }
    if (olderUi.length) {
      chat_show.value = [
        ...chat_show.value.filter((message) => message?.role === 'system'),
        ...olderUi,
        ...chat_show.value.filter((message) => message?.role !== 'system')
      ];
    }
    currentConversationStorage.value = {
      ...storage,
      loadedFromOrdinal,
      loadedFromUiOrder,
      hasMore: progressed && page.hasMore !== false
    };
    return progressed ? 'loaded' : 'stopped';
  } catch (error) {
    console.warn('[conversation] load older page failed:', error);
    return 'failed';
  }
};


// 滚动监听：仅负责更新 isSticky 状态和 UI 按钮显示
const handleScroll = (event) => {
  const el = event.target;
  if (!el) return;
  chatViewport.readScrollport(el);
  if (isForcingScroll.value || jumpingToConversationStart.value) return;
  if (el.scrollTop <= 80 && !visibleHistoryStartsAtCompaction()) void loadOlderConversationPage();

  // 计算距离底部的距离
  const distanceToBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
  const tolerance = 20; // 容差值
  const previousScrollTop = lastKnownChatScrollTop;
  const scrollTopDelta = el.scrollTop - previousScrollTop;
  lastKnownChatScrollTop = el.scrollTop;

  // 核心逻辑：用户只要向上滚动离开底部，就取消粘滞；一旦触底，重新激活粘滞
  const atBottom = distanceToBottom <= tolerance;

  if (atBottom) {
    if (!isSticky.value) isSticky.value = true;
    if (!isAtBottom.value) isAtBottom.value = true;
    showScrollToBottomButton.value = false;
    focusedMessageIndex.value = getLastNavigableMessageIndex();
  } else {
    const hasRecentUserIntent = Date.now() - lastUserScrollIntentAt <= USER_SCROLL_INTENT_MS;
    const isLikelyProgrammaticStickyScroll = isSticky.value
      && !hasRecentUserIntent
      && (Date.now() <= stickyScrollGuardUntil || scrollTopDelta >= -1);

    if (isLikelyProgrammaticStickyScroll) {
      // 流式 Markdown/代码块后续排版会让 scrollHeight 继续增长；不要误判为用户离开底部。
      isAtBottom.value = true;
      showScrollToBottomButton.value = false;
      scheduleStickyScrollFrames();
      return;
    }

    if (isSticky.value) isSticky.value = false; // 用户主动离开了底部
    if (isAtBottom.value) isAtBottom.value = false;
    showScrollToBottomButton.value = true;
    findFocusedMessageIndex();
  }
};

const navigateToPreviousMessage = () => {
  findFocusedMessageIndex();
  const current = navMessages.value.findIndex(item => item.originalIndex === focusedMessageIndex.value);
  if (current > 0) scrollToNavMessage(navMessages.value[current - 1]);
  else if (current === 0) scrollToNavMessage(navMessages.value[0]);
};

const navigateToNextMessage = () => {
  findFocusedMessageIndex();
  const current = navMessages.value.findIndex(item => item.originalIndex === focusedMessageIndex.value);
  if (current >= 0 && current < navMessages.value.length - 1) scrollToNavMessage(navMessages.value[current + 1]);
  else forceScrollToBottom();
};

watch(focusedMessageIndex, (value) => {
  if (value === null || value === undefined) return;
  centerActiveNavNode(value);
});
watch(() => chat_show.value.length, () => {
  const hasNavigableMessage = chat_show.value.some(msg => msg?.role !== 'system');
  if (!hasNavigableMessage) {
    focusedMessageIndex.value = null;
    return;
  }
  if (isSticky.value || isAtBottom.value) {
    focusedMessageIndex.value = getLastNavigableMessageIndex();
  }
});



const isCollapsed = (index) => collapsedMessages.value.has(index);

const handleMainClick = async (event) => {
  const target = event.target;
  if (!target.closest('.chat-message')) selectedTimelineMessageId.value = null;
  // 1. 处理图片点击
  const img = target.closest('.sent-image')?.querySelector('.attachment-preview') || target.closest('.markdown-wrapper img');
  if (img) {
    event.preventDefault();
    event.stopPropagation();
    if (img.src) {
      // The gallery must include offscreen structured attachments as well as
      // rendered Markdown images. The viewport alone is not the conversation.
      const mountedImages = new Map(viewportRows.value.flatMap(row => (row.kind === 'work' ? row.items.concat(row.reply || []) : [row]).map(entry => [entry.message.id,
        Array.from(getMessageElementByIndex(entry.index)?.querySelectorAll('.markdown-wrapper img, .attachment-preview') || [], element => element.src).filter(Boolean)])));
      const validSrcList = [];
      for (const {message} of renderedChatMessages.value) {
        const mounted = mountedImages.get(message.id);
        if (mounted?.length) validSrcList.push(...mounted);
        else if (Array.isArray(message.content)) {
          for (const part of message.content) {
            const url = part?.type === 'image_url' && part.image_url?.url;
            if (typeof url === 'string' && url && !/^javascript:/i.test(url)) validSrcList.push(url);
          }
        }
      }
      let initialIndex = validSrcList.indexOf(img.src);
      if (initialIndex === -1) {
        initialIndex = 0;
        validSrcList.unshift(img.src);
      }

      imageViewerSrcList.value = validSrcList;
      imageViewerInitialIndex.value = initialIndex;
      currentImageViewerIndex.value = initialIndex;
      imageViewerVisible.value = true;
    }
    return;
  }

  // 2. 处理内联代码块点击
  const codeEl = target.closest('code') || target.closest('.inline-code-tag');

  if (codeEl) {
    const inMarkdown = codeEl.closest('.markdown-wrapper');
    const inPre = codeEl.closest('pre');

    if (inMarkdown && !inPre) {
      event.preventDefault();
      event.stopPropagation();

      const codeContent = (codeEl.textContent || '').trim();

      if (codeContent) {
        try {
          const result = await window.api.handleCodeClick(codeContent);

          if (result === 'opened-url') {
            showDismissibleMessage.success('已在浏览器中打开链接');
          } else if (result === 'opened-path') {
            showDismissibleMessage.success('已在系统中打开文件/目录');
          } else { // 'copied'
            showDismissibleMessage.success('内容已复制到剪贴板');
          }
        } catch (error) {
          console.error('[Click Error]', error);
          showDismissibleMessage.error('操作失败: ' + error.message);
        }
      }
    }
  }
};

const handleWheel = (event) => {
  if (event.ctrlKey) {
    event.preventDefault();
    const zoomStep = 0.05;
    const newZoom = (event.deltaY < 0) ? zoomLevel.value + zoomStep : zoomLevel.value - zoomStep;
    applyZoomFactor(newZoom);
    if (currentConfig.value) currentConfig.value.zoom = zoomLevel.value;
  }
};

const handleSaveWindowSize = () => saveWindowSize();
const handleOpenModelDialog = async () => {
  try {
    const result = await window.api.getConfig();
    if (result && result.config) {
      currentConfig.value.providers = result.config.providers;
      currentConfig.value.providerOrder = result.config.providerOrder;

      updateModelListAndMap(currentConfig.value);

      if (currentProviderID.value && currentConfig.value.providers[currentProviderID.value]) {
        const activeProvider = currentConfig.value.providers[currentProviderID.value];
        base_url.value = activeProvider.url;
        api_key.value = activeProvider.api_key;
      }
    }
  } catch (e) {
    console.warn("自动刷新模型列表失败，将使用缓存数据", e);
  }
  changeModel_page.value = true;
};
const handleChangeModel = (chosenModel) => {
  model.value = chosenModel;
  currentProviderID.value = chosenModel.split("|")[0];
  const provider = currentConfig.value.providers[currentProviderID.value];
  base_url.value = provider.url;
  api_key.value = provider.api_key;
  // 换模型后立刻自愈 tool 消息，防止下一次请求上下文暴跌
  rehydrateHistoryToolsIfNeeded();
  chatInputRef.value?.focus({ cursor: 'end' });
};
let hidingConversationUi = false;
const handleAutoCloseOnBlur = async () => {
  const devToolsFocused = await window.api.isDevToolsFocused().catch(() => false);
  if (!devToolsFocused && !document.hasFocus() && autoCloseOnBlur.value && !loading.value
    && !currentTaskConfig.value && !pendingAppendBuffer.value.length && !scheduledTaskQueueSaving
    && !conversationUiHidden.value && !hidingConversationUi) return closePage(false);
};
const syncAutoCloseOnBlurListener = () => {
  window.removeEventListener('blur', handleAutoCloseOnBlur);
  if (autoCloseOnBlur.value && !loading.value && !currentTaskConfig.value && !pendingAppendBuffer.value.length && !scheduledTaskQueueSaving) {
    window.addEventListener('blur', handleAutoCloseOnBlur);
  }
};


const handleTogglePin = () => {
  autoCloseOnBlur.value = !autoCloseOnBlur.value;
  if (CODE.value && currentConfig.value?.prompts?.[CODE.value]) {
    currentConfig.value.prompts[CODE.value].autoCloseOnBlur = autoCloseOnBlur.value;
  }
  syncAutoCloseOnBlurListener();
};
const handleToggleAlwaysOnTop = () => {
  window.api.toggleAlwaysOnTop();
};

const withTemporaryAutoScroll = (chatContainer, updater) => {
  if (!chatContainer) return;
  const previousBehavior = chatContainer.style.scrollBehavior;
  chatContainer.style.scrollBehavior = 'auto';
  updater();
  chatContainer.style.scrollBehavior = previousBehavior || 'smooth';
};

const markStickyProgrammaticScroll = () => {
  stickyScrollGuardUntil = Date.now() + STICKY_SCROLL_GUARD_MS;
};

const clearStickyScrollFrames = () => {
  stickyScrollRafIds.forEach((id) => cancelAnimationFrame(id));
  stickyScrollRafIds = [];
};

const scrollToBottomImmediately = () => {
  const chatContainer = chatContainerRef.value?.$el;
  if (!chatContainer) return;
  markStickyProgrammaticScroll();
  withTemporaryAutoScroll(chatContainer, () => {
    chatContainer.scrollTop = chatContainer.scrollHeight;
    chatViewport.readScrollport(chatContainer);
    lastKnownChatScrollTop = chatContainer.scrollTop;
  });
  isAtBottom.value = true;
  showScrollToBottomButton.value = false;
};

const scheduleStickyScrollFrames = () => {
  if (!isSticky.value) return;
  clearStickyScrollFrames();
  scrollToBottomImmediately();

  const firstFrameId = requestAnimationFrame(() => {
    stickyScrollRafIds = stickyScrollRafIds.filter((id) => id !== firstFrameId);
    if (!isSticky.value) return;
    scrollToBottomImmediately();

    const secondFrameId = requestAnimationFrame(() => {
      stickyScrollRafIds = stickyScrollRafIds.filter((id) => id !== secondFrameId);
      if (isSticky.value) scrollToBottomImmediately();
    });
    stickyScrollRafIds.push(secondFrameId);
  });
  stickyScrollRafIds.push(firstFrameId);
};

const keepMessageAnchor = async (messageElement, updater, fallbackToBottom = false) => {
  const chatContainer = chatContainerRef.value?.$el;
  if (!chatContainer || !messageElement) {
    await updater();
    return;
  }

  if (fallbackToBottom && isSticky.value) {
    await updater();
    await nextTick();
    scheduleStickyScrollFrames();
    return;
  }

  const originalScrollTop = chatContainer.scrollTop;
  const originalElementTop = messageElement.offsetTop;
  const originalVisualPosition = originalElementTop - originalScrollTop;

  await updater();
  await nextTick();

  const newElementTop = messageElement.offsetTop;
  withTemporaryAutoScroll(chatContainer, () => {
    chatContainer.scrollTop = newElementTop - originalVisualPosition;
    lastKnownChatScrollTop = chatContainer.scrollTop;
  });
};

const ensureStickyResizeObserver = () => {
  if (chatObserver || typeof ResizeObserver === 'undefined') return chatObserver;
  chatObserver = new ResizeObserver(() => {
    if (!isSticky.value) return;
    if (Date.now() - lastUserScrollIntentAt <= USER_SCROLL_INTENT_MS) return;
    scheduleStickyScrollFrames();
  });
  return chatObserver;
};

const updateStickyResizeObserver = async () => {
  await nextTick();
  if (conversationUiHidden.value || !chatContainerRef.value?.$el) return;
  const observer = ensureStickyResizeObserver();
  if (!observer) return;

  const chatContainer = chatContainerRef.value?.$el || null;
  const lastMessageElement = getLastMessageElement();

  if (stickyObservedContainer !== chatContainer) {
    if (stickyObservedContainer) observer.unobserve(stickyObservedContainer);
    stickyObservedContainer = chatContainer;
    if (stickyObservedContainer) observer.observe(stickyObservedContainer);
  }

  if (stickyObservedMessage !== lastMessageElement) {
    if (stickyObservedMessage) observer.unobserve(stickyObservedMessage);
    stickyObservedMessage = lastMessageElement;
    if (stickyObservedMessage) observer.observe(stickyObservedMessage);
  }
};

const cleanupStickyResizeObserver = () => {
  clearStickyScrollFrames();
  if (chatObserver) {
    chatObserver.disconnect();
    chatObserver = null;
  }
  stickyObservedContainer = null;
  stickyObservedMessage = null;
};

const syncStickyScrollAfterRender = () => {
  if (conversationUiHidden.value || !isSticky.value) return;
  nextTick(() => {
    updateStickyResizeObserver();
    scheduleStickyScrollFrames();
  });
};

const hideConversationToTray = async () => {
  if (conversationUiHidden.value || hidingConversationUi || !isWindowBootstrapped.value || isClosingWindow.value) return;
  const editorOpen = changeModel_page.value || systemPromptDialogVisible.value || isMcpDialogVisible.value || isSkillDialogVisible.value || document.querySelector('.editing-wrapper');
  const confirmationOpen = [...document.querySelectorAll('.el-message-box')].some(box => box.getClientRects().length);
  if (isFilePickerOpen.value || chatInputRef.value?.isRecording || editorOpen || confirmationOpen) {
    showDismissibleMessage.info('请先完成当前编辑、录音或确认，再隐藏会话。');
    return;
  }
  hidingConversationUi = true;
  try {
    const result = await window.api.hideConversationToTray();
    if (!result?.ok) showDismissibleMessage.warning('暂时无法隐藏会话，请稍后重试。');
  } catch {
    showDismissibleMessage.warning('暂时无法隐藏会话，请稍后重试。');
  } finally {
    hidingConversationUi = false;
  }
};

const handleSaveSession = () => handleSaveAction();
const handleDeleteMessage = (index) => deleteMessage(index);
const handleCopyText = (content) => copyText(content);
const handleReAsk = (assistantMessageId) => reaskAI(assistantMessageId);
const handleShowSystemPrompt = () => {
  systemPromptContent.value = currentSystemPrompt.value;
  systemPromptDialogVisible.value = true;
};
const handleToggleCollapse = async (index, event) => {
  const messageElement = event.currentTarget?.closest('.chat-message') || event.currentTarget?.closest('.assistant-turn')?.querySelector('.chat-message--joined');
  if (!messageElement) return;

  const isExpanding = isCollapsed(index);
  await keepMessageAnchor(messageElement, async () => {
    if (isExpanding) {
      collapsedMessages.value.delete(index);
    } else {
      collapsedMessages.value.add(index);
    }
  }, index === chat_show.value.length - 1);
};
const onAvatarClick = async (role, event) => {
  const messageElement = event.currentTarget.closest('.chat-message, .assistant-turn');
  if (!messageElement) return;

  const roleMessageIndices = timelineEntries.value.filter(row => row.reply?.message.role === role).map(row => row.reply.index);
  if (roleMessageIndices.length === 0) return;

  const anyExpanded = roleMessageIndices.some(index => !collapsedMessages.value.has(index));
  await keepMessageAnchor(messageElement, async () => {
    if (anyExpanded) roleMessageIndices.forEach(index => collapsedMessages.value.add(index));
    else roleMessageIndices.forEach(index => collapsedMessages.value.delete(index));
  }, roleMessageIndices.includes(chat_show.value.length - 1));
};

const canInterruptAssistantTurn = () => loading.value && !compacting.value && !isPreparingSend.value &&
  !!activeAssistantTurnMeta && !activeAssistantTurnMeta.taskConfig && (!activeAssistantTurnMeta.inToolBatch || (pendingChoices.value.size > 0 &&
    chat_show.value.at(-1)?.tool_calls?.every(tool => tool.approvalStatus === 'choosing' || ['finished', 'rejected'].includes(tool.approvalStatus)))) &&
  chat_show.value.at(-1)?.answerStage !== 'final';

const handleSubmit = () => {
  if (pendingDraftAttachments.value > 0) { showDismissibleMessage.info('图片或附件正在处理，请稍后发送'); return; }
  if (!ensureLocalConversationWriteAccess(true)) return;

  if (compacting.value) {
    if (enqueueInputToBuffer()) showDismissibleMessage.info('消息已排队，压缩完成后发送');
    return;
  }
  if (loading.value || isPreparingSend.value) {
    if (!enqueueInputToBuffer()) return;
    // Keep the follow-up in the durable FIFO; the current turn finishes first.
    showDismissibleMessage.info('消息已排队，将在本轮结束后发送');
    return;
  }
  askAI(false);
};
const handleCancel = () => {
  if (!ensureLocalConversationWriteAccess(false)) return;
  if (compacting.value) {
    handleCancelCompact();
    return;
  }
  cancelAskAI();
};
const handleClearHistory = () => clearHistory();
const handleRemoveFile = (index) => fileList.value.splice(index, 1);
const pendingDraftAttachments = ref(0);
const handleUpload = async ({ fileList: newFiles }) => {
  pendingDraftAttachments.value++;
  try {
    for (const file of newFiles) {
      try {
        await file2fileList(file, fileList.value.length + 1);
      } catch (error) {
        showDismissibleMessage.error(`处理文件 ${file.name} 失败: ${error.message}`);
      }
    }
  } finally {
    pendingDraftAttachments.value--;
  }
  chatInputRef.value?.focus({ cursor: 'end' });
};
const handleOpenMcpDialog = () => toggleMcpDialog();

const handleSendAudio = async (audioFile) => {
  if (!ensureLocalConversationWriteAccess(true)) return;
  fileList.value = [];
  await file2fileList(audioFile, 0);
  await askAI(false);
};

const handleWindowBlur = () => {
  const textarea = chatInputRef.value?.senderRef?.$refs.textarea;
  if (textarea) {
    lastSelectionStart.value = textarea.selectionStart;
    lastSelectionEnd.value = textarea.selectionEnd;
  }
};


const getChatInputTextarea = () => chatInputRef.value?.senderRef?.$refs.textarea || null;

const isVisibleElement = (element) => {
  if (!(element instanceof Element)) return false;
  const style = window.getComputedStyle(element);
  if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
  const rect = element.getBoundingClientRect();
  return rect.width > 0 || rect.height > 0;
};

const hasVisibleElement = (selector) => Array.from(document.querySelectorAll(selector)).some(isVisibleElement);

const isEditableElement = (element) => {
  if (!(element instanceof HTMLElement)) return false;
  const tagName = element.tagName.toLowerCase();
  return tagName === 'input' || tagName === 'textarea' || element.isContentEditable;
};

const isInteractiveElement = (element) => {
  if (!(element instanceof HTMLElement)) return false;
  return Boolean(element.closest('button, [role="button"], a[href], select, .el-button, .el-select, .el-checkbox, .el-switch'));
};

const isChatInputInternalElement = (element) => {
  if (!(element instanceof Element)) return false;
  return Boolean(element.closest('.input-footer, .chat-input-area-vertical'));
};

const hasOpenChatInputSelector = () => hasVisibleElement('.mcp-quick-select, .option-selector-row');

const hasBlockingOverlay = () => {
  if (
    systemPromptDialogVisible.value ||
    changeModel_page.value ||
    isMcpDialogVisible.value ||
    isSkillDialogVisible.value ||
    imageViewerVisible.value
  ) {
    return true;
  }

  return hasVisibleElement('.el-message-box, .el-overlay-message-box, .el-dialog__wrapper, .el-overlay-dialog, .el-image-viewer__wrapper');
};

const shouldAutoFocusChatInput = () => {
  const textarea = getChatInputTextarea();
  if (!textarea) return false;
  const activeElement = document.activeElement;

  if (!activeElement || activeElement === document.body || activeElement === document.documentElement) {
    return !hasBlockingOverlay() && !hasOpenChatInputSelector();
  }

  if (activeElement === textarea) return true;

  if (hasBlockingOverlay() || hasOpenChatInputSelector()) return false;

  if (hasVisibleElement('.editing-wrapper, .text-search-container, .tool-choice-wrapper, .tool-approval-actions')) {
    return false;
  }

  if (activeElement.closest?.('.editing-wrapper, .text-search-container, .tool-choice-wrapper, .tool-approval-actions')) {
    return false;
  }

  if (isEditableElement(activeElement)) return false;

  if (isInteractiveElement(activeElement) && !isChatInputInternalElement(activeElement)) {
    return false;
  }

  return true;
};

const focusChatInputIfSafe = (options = { cursor: 'end' }) => {
  if (!shouldAutoFocusChatInput()) return false;
  chatInputRef.value?.focus(options);
  return true;
};

const handleWindowFocus = () => {
  if (isFilePickerOpen.value) {
    isFilePickerOpen.value = false;
  }
  setTimeout(() => {
    if (lastSelectionStart.value !== null && lastSelectionEnd.value !== null) {
      focusChatInputIfSafe({ position: { start: lastSelectionStart.value, end: lastSelectionEnd.value } });
    } else {
      focusChatInputIfSafe({ cursor: 'end' });
    }
  }, 50);
};



const decodeSerializedBinaryToUint8 = (data) => {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (Array.isArray(data)) return new Uint8Array(data);

  if (
    data &&
    typeof data === 'object' &&
    typeof data.__type === 'string' &&
    typeof data.data === 'string' &&
    data.encoding === 'base64'
  ) {
    return Uint8Array.from(atob(data.data), char => char.charCodeAt(0));
  }

  if (data && typeof data === 'object' && Array.isArray(data.data)) {
    return new Uint8Array(data.data);
  }

  return new Uint8Array();
};

const inferImageExtension = (contentType = '', fallback = 'png') => {
  const normalized = String(contentType || '').toLowerCase();
  if (normalized.includes('jpeg') || normalized.includes('jpg')) return 'jpg';
  if (normalized.includes('webp')) return 'webp';
  if (normalized.includes('gif')) return 'gif';
  if (normalized.includes('bmp')) return 'bmp';
  if (normalized.includes('svg')) return 'svg';
  if (normalized.includes('png')) return 'png';
  return fallback;
};

const inferImageContentTypeFromPath = (filePath = '') => {
  const normalized = String(filePath || '').toLowerCase().split('?')[0].split('#')[0];
  if (normalized.endsWith('.jpg') || normalized.endsWith('.jpeg')) return 'image/jpeg';
  if (normalized.endsWith('.webp')) return 'image/webp';
  if (normalized.endsWith('.gif')) return 'image/gif';
  if (normalized.endsWith('.bmp')) return 'image/bmp';
  if (normalized.endsWith('.svg')) return 'image/svg+xml';
  return 'image/png';
};


const parseDataImageUrl = (url = '') => {
  const match = String(url || '').match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
  if (!match) return null;
  return {
    contentType: match[1],
    uint8: Uint8Array.from(atob(match[2]), char => char.charCodeAt(0))
  };
};

const uint8ToBase64 = (uint8 = new Uint8Array()) => {
  const bytes = uint8 instanceof Uint8Array ? uint8 : new Uint8Array(uint8 || []);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
};

const uint8ToDataUrl = (uint8, contentType = 'image/png') => {
  const safeContentType = typeof contentType === 'string' && contentType.startsWith('image/') ? contentType : 'image/png';
  return `data:${safeContentType};base64,${uint8ToBase64(uint8)}`;
};

const canvasToUint8Png = async (canvas) => {
  const blob = await new Promise((resolve, reject) => {
    canvas.toBlob((result) => {
      if (result) resolve(result);
      else reject(new Error('图片编码失败'));
    }, 'image/png');
  });
  return new Uint8Array(await blob.arrayBuffer());
};

const waitForNextPaint = () => new Promise(resolve => requestAnimationFrame(() => resolve()));


const readImageBinaryFromSource = async (url) => {
  const normalizedUrl = String(url || '').trim();
  if (!normalizedUrl) {
    throw new Error('图片地址为空');
  }

  const dataImage = parseDataImageUrl(normalizedUrl);
  if (dataImage) {
    return dataImage;
  }

  if (/^https?:\/\//i.test(normalizedUrl)) {
    const response = await window.api.readRemoteBinary(normalizedUrl);
    if (!response?.ok) throw new Error(response?.message || '远程读取失败');

    const uint8 = decodeSerializedBinaryToUint8(response.data);
    if (uint8.length === 0) {
      throw new Error('远程图片数据为空');
    }

    return {
      contentType: typeof response.contentType === 'string' && response.contentType ? response.contentType : 'image/png',
      uint8
    };
  }

  let localPath = normalizedUrl;
  if (/^file:\/\//i.test(localPath)) {
    localPath = decodeURIComponent(localPath.replace(/^file:\/\//i, ''));
    if (/^\/[A-Za-z]:/.test(localPath)) {
      localPath = localPath.slice(1);
    }
  }

  const localBase64 = await window.api.readLocalFile(localPath, { encoding: 'base64' });
  if (typeof localBase64 !== 'string' || !localBase64) {
    throw new Error('本地图片读取失败');
  }

  return {
    contentType: inferImageContentTypeFromPath(localPath),
    uint8: Uint8Array.from(atob(localBase64), char => char.charCodeAt(0))
  };
};

const handleCopyImageFromViewer = (url) => {
  if (!url) return;
  (async () => {
    try {
      const { contentType, uint8 } = await readImageBinaryFromSource(url);
      const dataUrl = uint8ToDataUrl(uint8, contentType);
      const result = await window.api.copyImage({ dataUrl });

      if (!result?.ok) {
        throw new Error(result?.message || result?.reason || '写入系统剪贴板失败');
      }

      showDismissibleMessage.success('图片已复制到剪贴板');
    } catch (error) {
      console.error('复制图片失败:', error);
      showDismissibleMessage.error(`复制失败: ${error.message}`);
    }
  })();
};

const handleDownloadImageFromViewer = async (url) => {
  if (!url) return;
  try {
    const { contentType, uint8 } = await readImageBinaryFromSource(url);
    const defaultFilename = `image_${Date.now()}.${inferImageExtension(contentType)}`;
    await window.api.saveFile({ title: '保存图片', defaultPath: defaultFilename, buttonLabel: '保存', fileContent: uint8 });
    showDismissibleMessage.success('图片保存成功！');
  } catch (error) {
    if (!error.message.includes('User cancelled') && !error.message.includes('用户取消')) {
      console.error('下载图片失败:', error);
      showDismissibleMessage.error(`下载失败: ${error.message}`);
    }
  }
};

const handleEditMessage = (index, newContent, remoteCommand = null, recovered = false) => {
  if (!(remoteCommand ? ensureConversationWriteAccess(false) : ensureLocalConversationWriteAccess(true))) return false;
  if (isClosingWindow.value || isPreparingSend.value || compacting.value || controlTransferPending.value || desktopTakeoverPending.value) return false;
  const active = activeRemoteCommand.value;
  if (active && active !== remoteCommand && !['conversation.send', 'conversation.message.reask'].includes(active.type)) return false;
  const uiMessage = chat_show.value[index];
  if (loading.value && uiMessage?.role === 'assistant' &&
      (uiMessage.id === activeAssistantTurnMeta?.assistantMessageId || index === chat_show.value.length - 1)) return false;
  if (typeof newContent !== 'string') return false;
  if (!['user', 'assistant'].includes(uiMessage?.role)) return false;
  const fullIndex = resolveLiveConversationMutationTarget(index);
  if (fullIndex < 0) {
    if (!loading.value && !remoteCommand?.liveEdit && !recovered && currentConversationStorage.value?.conversationId) {
      return conversationMutationRecovery.recover(uiMessage, remoteCommand, {type: 'edit', content: newContent});
    }
    return false;
  }

  const fullMessage = fullHistory.value[fullIndex];
  const nextUi = replaceConversationEditableText(uiMessage.content, newContent);
  const nextFull = replaceConversationEditableText(fullMessage.content, newContent);
  uiMessage.content = nextUi;
  fullMessage.content = nextFull;
  systemPromptRevision += 1; // Invalidate only the reusable preflight snapshot.
  if (fullMessage.storageId) uiMessage.storageId = fullMessage.storageId;
  return true;
};

const handleEditStart = async (index) => {
  const sourceId = chat_show.value[index]?.id;
  if (!getMessageComponentByIndex(index)) {
    if (sourceId == null || !await scrollToMessageByIndex(index)) return;
    index = chat_show.value.findIndex(message => message?.id === sourceId);
  }
  const scrollContainer = chatContainerRef.value?.$el;
  const childComponent = getMessageComponentByIndex(index);
  const element = childComponent?.$el;

  if (!scrollContainer || !element || !childComponent) return;

  if (editingMessageId.value !== null && editingMessageId.value !== chat_show.value[index]?.id) {
    messageRefs.get(editingMessageId.value)?.switchToShowMode();
  }
  editingMessageId.value = chat_show.value[index]?.id ?? null;
  childComponent.switchToEditMode();

  await nextTick();

  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      element.scrollIntoView({ behavior: 'auto', block: 'nearest' });
    });
  });
};

const handleEditEnd = async ({ id, action, content }) => {
  if (editingMessageId.value === id) editingMessageId.value = null;
  if (action !== 'save') return;

  const currentIndex = chat_show.value.findIndex(m => m.id === id);
  if (currentIndex === -1 || chat_show.value.findLastIndex(m => m.id === id) !== currentIndex) return;
  const target = chat_show.value[currentIndex];

  const updated = await handleEditMessage(currentIndex, content);
  if (!updated) {
    showDismissibleMessage.warning('消息状态已变化，请重新编辑');
    return;
  }
  if (!chat_show.value.includes(target)) return;
  scheduleAutoSave({ reason: 'message-edited', immediate: true });
  showDismissibleMessage.success('消息已更新');

  if (!loading.value && !activeAssistantTurnMeta && target === chat_show.value.at(-1) && target.role === 'user') {
    await nextTick();
    if (target === chat_show.value.at(-1)) await reaskAI();
  }
};

const handleSystemPromptKeydown = (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    saveSystemPrompt();
  }
};

const saveSystemPrompt = async () => {
  const newPromptContent = systemPromptContent.value;
  setSessionSystemPromptOnly(newPromptContent);

  try {
    const promptExists = !!currentConfig.value.prompts[CODE.value];
    if (promptExists) {
      await window.api.saveSetting(`prompts.${CODE.value}.prompt`, newPromptContent);
      currentConfig.value.prompts[CODE.value].prompt = newPromptContent;
      showDismissibleMessage.success('智能体提示词已更新');
    } else {
      const latestConfigData = await window.api.getConfig();
      const baseConfig = sourcePromptConfig.value || defaultConfig.config.prompts.AI;
      const newPrompt = {
        ...baseConfig,
        icon: AIAvart.value,
        prompt: newPromptContent,
        enable: true,
        model: model.value || baseConfig.model,
        enable: true,
        stream: true,
        isTemperature: false,
        temperature: 0.7,
        ifTextNecessary: false,
        isDirectSend_file: true,
        isDirectSend_normal: true,
        isDirectSend_image: true,
        voice: "",
        isAlwaysOnTop: latestConfigData.config.isAlwaysOnTop_global,
        autoCloseOnBlur: latestConfigData.config.autoCloseOnBlur_global,
        window_width: 540,
        window_height: 700,
        position_x: 0,
        position_y: 0,
        reasoning_effort: "default",
        zoom: 1
      };
      latestConfigData.config.prompts[CODE.value] = newPrompt;
      await window.api.updateConfig(latestConfigData);
      currentConfig.value = latestConfigData.config;
      sourcePromptConfig.value = newPrompt;
      showDismissibleMessage.success(`已为您创建并保存新的智能体: "${CODE.value}"`);
    }
  } catch (error) {
    console.error("保存系统提示词失败:", error);
    showDismissibleMessage.error(`保存失败: ${error.message}`);
  }

  systemPromptDialogVisible.value = false;
};

const waitForPendingWindowMutationsBeforeClose = async (timeoutMs = 15_000) => {
  const startedAt = Date.now();
  while (isPreparingSend.value || isMcpLoading.value || isApplyMcpRunning.value || pendingApplyMcpRequest.value) {
    if (Date.now() - startedAt >= timeoutMs) throw new Error('conversation_runtime_mutations_close_timeout');
    if (pendingApplyMcpRequest.value && !isApplyMcpRunning.value && !isModelIterationConfigLocked.value) {
      await requestApplyMcpTools(false, 'window-close-settle');
      continue;
    }
    if (activeApplyMcpPromise) {
      await activeApplyMcpPromise;
      continue;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};


const waitForAssistantTurnToSettleBeforeClose = async (settlementPromise, timeoutMs = 15_000) => {
  if (!settlementPromise || typeof settlementPromise.then !== 'function') return;
  let timeoutId;
  try {
    await Promise.race([
      settlementPromise,
      new Promise((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error('conversation_assistant_close_timeout')), timeoutMs);
      })
    ]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
};


const waitForCompactionToSettleBeforeClose = async (timeoutMs = 10_000) => {
  const startedAt = Date.now();
  while (compacting.value) {
    if (Date.now() - startedAt >= timeoutMs) throw new Error('conversation_compaction_close_timeout');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};


const persistLatestSessionBeforeClose = async (shouldForceSave) => {
  const pendingScheduledRequest = scheduledAutoSaveRequest;
  clearScheduledAutoSave();
  let request = mergeAutoSaveRequests(pendingScheduledRequest, {
    reason: 'window-close-final',
    force: shouldForceSave,
    version: ++sessionMutationVersion,
    skipProjectAssignment: true,
    stateOnly: false
  });

  for (let attempt = 0; attempt < 8; attempt += 1) {
    const targetVersion = Number(request.version) || sessionMutationVersion;
    const saved = await executeAutoSaveRequest(request);
    await autoSaveMutationQueue.whenIdle();
    const persistenceState = conversationPersistenceTracker.getState();
    if (persistenceState.persistedFullSnapshotVersion < targetVersion && saved !== true) {
      throw lastAutoSaveError || new Error('conversation_close_save_incomplete');
    }
    if (
      sessionMutationVersion <= targetVersion
      && persistenceState.persistedMutationVersion >= targetVersion
      && persistenceState.persistedFullSnapshotVersion >= targetVersion
    ) return true;
    request = {
      reason: 'window-close-final-latest',
      force: shouldForceSave,
      version: ++sessionMutationVersion,
      skipProjectAssignment: true,
      stateOnly: false
    };
  }

  throw new Error('conversation_close_mutations_unstable');
};


const closePage = async (force_save = false) => {
  if (isClosingWindow.value || isFilePickerOpen.value) return false;

  const shouldForceSave = force_save === true;
  isClosingWindow.value = true;

  try {
    const assistantSettlementPromise = activeAssistantTurnMeta?.settlementPromise || null;
    if (loading.value) {
      cancelAskAI();
      await waitForAssistantTurnToSettleBeforeClose(assistantSettlementPromise);
    }
    await remoteConfigExecutionPromise;

    await waitForPendingWindowMutationsBeforeClose();
    await Promise.allSettled([...localMetadataExecutions]);
    await conversationWriteQueue.whenIdle();
    if (compacting.value) {
      handleCancelCompact();
      await waitForCompactionToSettleBeforeClose();
    }

    try {
      await killAllRunningSubAgentsForCurrentConversation();
    } catch (error) {
      console.warn('[Sub-Agent] Kill-on-close failed:', error);
    }

    const dirPath = currentConversationStorage.value?.dirPath || currentConfig.value?.webdav?.localChatPath || '';
    const persistenceState = conversationPersistenceTracker.getState();
    const hasUnpersistedSession = persistenceState.hasUnpersistedMutations || persistenceState.hasUnpersistedFullSnapshot;
    const deleted = remoteConversationDeleted.value === true;
    const canWriteCurrentConversation = !currentConversationStorage.value?.conversationId || ensureConversationWriteAccess(false);
    if (!deleted && hasUnpersistedSession && !canWriteCurrentConversation) {
      throw lastAutoSaveError || new Error('conversation_unpersisted_changes_without_write_access');
    }
    const shouldPersistOnClose = Boolean(
      !deleted && dirPath &&
      (defaultConversationName.value || shouldForceSave) &&
      canWriteCurrentConversation &&
      (hasUnpersistedSession || shouldForceSave)
    );
    return await completeConversationClose({
      persist: async () => shouldPersistOnClose
        ? await persistLatestSessionBeforeClose(shouldForceSave)
        : true,
      release: releaseCurrentConversationLease,
      close: () => window.api.windowControl('close-window')
    });
  } catch (error) {
    isClosingWindow.value = false;
    console.error('关闭窗口失败:', error);
    showDismissibleMessage.error(`会话保存失败，窗口已保持打开: ${getErrorMessage(error)}`);
    return false;
  }
};

const handlePickFileStart = () => {
  isFilePickerOpen.value = true;
};

watch(prompt, () => {
  if (isRestoringSessionSnapshot) return;
  scheduleInputDraftAutoSave('prompt-draft');
});

watch(fileList, () => {
  if (isRestoringSessionSnapshot) return;
  scheduleInputDraftAutoSave('file-draft');
}, { deep: true });


watch(zoomLevel, (newZoom) => {
  if (window.api && typeof window.api.setZoomFactor === 'function') window.api.setZoomFactor(newZoom);
});
watch(() => conversationUiHidden.value ? null : viewportRows.value.find(row => row.reply?.message === chat_show.value.at(-1) || row.message === chat_show.value.at(-1) || row.items?.some(entry => entry.message === chat_show.value.at(-1)))?.id, () => {
  if (!conversationUiHidden.value) void updateStickyResizeObserver();
}, { flush: 'post' });
watch(() => currentConfig.value?.isDarkMode, (isDark) => {
  if (isDark) {
    document.documentElement.classList.add('dark');
  } else {
    document.documentElement.classList.remove('dark');
  }

  if (textSearchInstance) {
    textSearchInstance.setTheme(isDark ? 'dark' : 'light');
  }
}, { immediate: true });

watch(conversationUiHidden, async (hidden) => {
  if (hidden) {
    cancelConversationStartJump();
    cleanupStickyResizeObserver();
    textSearchInstance?.destroy();
    textSearchInstance = null;
    editingMessageId.value = null;
    closeSubAgentDetailFromInput();
    imageViewerVisible.value = false;
    imageViewerSrcList.value = [];
    return;
  }
  await nextTick();
  if (conversationUiHidden.value || isClosingWindow.value) return;
  textSearchInstance ??= new TextSearchUI({
    scope: '.chat-virtual-stage',
    theme: currentConfig.value?.isDarkMode ? 'dark' : 'light',
    getRows: () => renderedChatMessages.value.filter(({message}) => message.role !== 'system'),
    revealRow: async (id) => {
      const index = chat_show.value.findIndex(message => message.id === id);
      return index >= 0 && await scrollToMessageByIndex(index) ? getMessageElementByIndex(index) : null;
    },
    getSearchText: ({message}) => [formatMessageText(message.role === 'compaction' ? message.summary || message.content : message.content), message.reasoning_content,
      ...(message.tool_calls || []).flatMap(tool => [tool.name, typeof tool.args === 'string' ? tool.args : '', typeof tool.result === 'string' ? tool.result : ''])],
  });
  await updateStickyResizeObserver();
  if (!conversationUiHidden.value) scrollToBottomImmediately();
});

onMounted(async () => {
  if (isInit.value) return;
  isInit.value = true;

  startSubAgentStatusPolling();



  if (window.api && window.api.onAlwaysOnTopChanged) {
    window.api.onAlwaysOnTopChanged((newState) => {
      isAlwaysOnTop.value = newState;
    });
  }

  // 暴露给后台MCP调用的 Agent API

  window.__AGENT_API__ = {
    optimizeSubAgentImage: prepareViewImagePayload,
    isBusy: () => isAgentMessageBusy(),

    getChatLength: () => chat_show.value.length,

    getOutline: () => {
      const isBusy = loading.value;
      const statusLine = isBusy ? "Current State: [Busy: Thinking or Generating...]" : "Current State: [Idle: Ready]";

      const outlineStr = chat_show.value.map((msg, idx) => {
        if (msg.role === 'system') return null;
        let type = msg.role === 'user' ? 'User' : (msg.role === 'assistant' ? 'AI' : 'Tool');
        let prev = '';

        if (msg.role === 'user' || msg.role === 'assistant') {
          // 提取文本内容
          let textContent = '';
          if (typeof msg.content === 'string') {
            textContent = msg.content;
          } else if (Array.isArray(msg.content)) {
            const txt = msg.content.find(p => p.type === 'text');
            if (txt && txt.text) textContent = txt.text;
          }

          // 优先级 1: 显示文本内容
          if (textContent && textContent.trim()) {
            prev = textContent.trim().substring(0, 40).replace(/\n/g, ' ');
          }
          // 优先级 2: 文本为空，但有工具调用
          else if (msg.tool_calls && msg.tool_calls.length > 0) {
            const tools = msg.tool_calls.map(t => t.name).join(', ');
            prev = `[Calling Tool: ${tools}]`;
          }
          // 优先级 3: 有附件(图片/文件)
          else if (Array.isArray(msg.content) && msg.content.length > 0) {
            prev = '[Media/Files Attached]';
          }
          // 优先级 4: 真正的空消息或正在生成
          else {
            if (msg.role === 'assistant') {
              // 结合全局 loading 状态判断是否正在生成
              if (isBusy && idx === chat_show.value.length - 1) {
                if (msg.status === 'thinking') prev = '[Thinking...]';
                else prev = '[Generating...]';
              } else {
                prev = '[Empty Response]';
              }
            } else {
              prev = '[Empty Message]';
            }
          }
        }
        return `[Index ${idx}] ${type}: ${prev}...`;
      }).filter(Boolean).join('\n');

      return `${statusLine}\n\nMessages Outline:\n${outlineStr}`;
    },

    getMessage: (index) => {
      let actualIndex = parseInt(index);
      if (isNaN(actualIndex)) return "Error: Invalid index format.";

      // 转换负数索引
      if (actualIndex < 0) {
        actualIndex = chat_show.value.length + actualIndex;
      }

      const msg = chat_show.value[actualIndex];
      if (!msg) return `Error: Message index ${index} out of bounds (Total: ${chat_show.value.length - 1}).`;

      let headerInfo = `[Message Info] Index: ${actualIndex} (Requested: ${index})/Total ${chat_show.value.length} messages | Role: ${msg.role}\n`;

      // 如果还在生成中，追加提示
      if (actualIndex === chat_show.value.length - 1 && loading.value) {
        headerInfo += "[SYSTEM NOTICE]: This message is currently being generated. Content may be incomplete.\n";
      }

      if (msg.role === 'system') {
        return `${headerInfo}\n[System Prompt]:\n${msg.content}`;
      }

      let contentStr = "";
      if (msg.role === 'user' || msg.role === 'assistant') {
        if (Array.isArray(msg.content)) {
          contentStr = msg.content.map(p => {
            if (p.type === 'text') return p.text;
            if (p.type === 'image_url') return '[Image attachment]';
            if (p.type === 'file' || p.type === 'input_file') return `[File attachment: ${p.filename || p.name}]`;
            return '';
          }).join('\n');
        } else {
          contentStr = msg.content || "";
        }

        if (msg.role === 'assistant') {
          let extraInfo = "";
          if (msg.status === 'thinking') extraInfo += "(State: Thinking...)\n";

          if (msg.tool_calls && msg.tool_calls.length > 0) {
            extraInfo += `\n[Tools Execution History]:\n`;
            msg.tool_calls.forEach(tc => {
              extraInfo += `> Tool: ${tc.name}\n  Args: ${tc.args}\n  Status: ${tc.approvalStatus}\n`;
              const toolResultMsg = findActiveConversationToolResult(tc.id);
              if (toolResultMsg) {
                let resultPreview = toolResultMsg.content;
                if (typeof resultPreview !== 'string') {
                  try { resultPreview = JSON.stringify(resultPreview, null, 2); } catch (e) { }
                }
                extraInfo += `  < Result: ${resultPreview}\n`;
              } else {
                extraInfo += `  < Result: (Pending or not in history)\n`;
              }
              extraInfo += `\n`;
            });
            contentStr = extraInfo + `[Final Response Text]:\n${contentStr}`;
          }
        }
        return headerInfo + contentStr;
      } else if (msg.role === 'tool') {
        return `${headerInfo}\n[Tool Output]:\n${msg.content}`;
      }
      return "Unknown message format.";
    },
    readChatMessage: (index, offset = 0, length = 128000) => {
      const message = window.__AGENT_API__?.getMessage(index);
      if (typeof message !== 'string') return null;
      const safeOffset = Number.isFinite(Number(offset)) ? Math.max(0, Number(offset)) : 0;
      const safeLength = Number.isFinite(Number(length)) ? Math.max(0, Number(length)) : 128000;
      return message.slice(safeOffset, safeOffset + safeLength);
    },

    sendMessage: async (text, filePaths) => {
      return await sendAgentToolMessage({
        text,
        filePaths,
        source: 'continue_agent_chats'
      });
    },
    closeWindow: async () => {
      await closePage(true);
      return "Window closing initiated.";
    }
  };

  window.addEventListener('wheel', handleWheel, { passive: false });
  window.addEventListener('focus', handleWindowFocus);
  window.addEventListener('blur', handleWindowBlur);

  const refreshUserProfile = async () => {
    try {
      const userInfo = await window.api.getUser();
      const nextAvatar = typeof userInfo?.avatar === 'string' ? userInfo.avatar.trim() : '';
      const nextNickname = typeof userInfo?.nickname === 'string' ? userInfo.nickname.trim() : '';
      if (!nextAvatar || nextAvatar.includes('/resources/user.png') || nextAvatar.startsWith('file:///')) {
        UserAvart.value = defaultUserAvatarUrl;
      } else {
        UserAvart.value = nextAvatar;
      }
      userNickname.value = nextNickname || 'User';
    } catch (err) {
      UserAvart.value = defaultUserAvatarUrl;
      userNickname.value = 'User';
    }
  };

  const initializeWindow = async (data = null) => {
    summonConversationOwnerId = '';
    remoteHiddenWriter.value = data?.remoteHidden === true;
    mobileControlActive.value = data?.mobileControlled === true || data?.remoteHidden === true;
    conversationUiHidden.value = data?.desktopHidden === true || data?.remoteHidden === true;
    try {
      const configData = await window.api.getConfig();
      currentConfig.value = configData.config;

      if (data?.tempPromptConfig && data?.code) {
        if (!currentConfig.value.prompts) currentConfig.value.prompts = {};
        currentConfig.value.prompts[data.code] = data.tempPromptConfig;
      }
    } catch (err) {
      currentConfig.value = defaultConfig.config;
      showDismissibleMessage.error('加载用户配置失败，使用默认配置。');
    }

    await refreshUserProfile();

    if (data?.os) {
      currentOS.value = data.os;
    }

    updateModelListAndMap(currentConfig.value);

    const code = data?.code || "AI";
    CODE.value = code;
    document.title = code;
    const currentPromptConfig = currentConfig.value.prompts[code] || defaultConfig.config.prompts.AI;
    const directSendConfig = resolveDirectSendConfig(currentPromptConfig);
    await applyPromptRuntimeConfig(currentConfig.value, { skipSystemPromptSync: true });


    if (model.value) {
      currentProviderID.value = model.value.split("|")[0];
      base_url.value = currentConfig.value.providers[currentProviderID.value]?.url;
      api_key.value = currentConfig.value.providers[currentProviderID.value]?.api_key;
    }

    if (currentPromptConfig.prompt) {
      currentSystemPrompt.value = currentPromptConfig.prompt;
      replaceFullHistory([{ role: "system", content: currentPromptConfig.prompt }]);
      chat_show.value = [{
        role: "system",
        content: currentPromptConfig.prompt,
        id: messageIdCounter.value++
      }];
    } else {
      currentSystemPrompt.value = "";
      replaceFullHistory([]);
      chat_show.value = [];
    }

    if (currentPromptConfig.defaultSkills && Array.isArray(currentPromptConfig.defaultSkills)) {
      applyNormalizedSkillSelection(currentPromptConfig.defaultSkills);
    } else {
      sessionSkillIds.value = [];
      tempSessionSkillIds.value = [];
    }

    let shouldDirectSend = false;
    let isFileDirectSend = false;
    let isSessionRestored = false;
    let pendingAgentToolSend = null;
    const normalizedUserText = typeof data?.userText === 'string' ? data.userText.trim() : '';
    if (typeof data?.contextId === 'string' && data.contextId && window.api?.markShortcutPayloadConsumed) {
      try {
        await window.api.markShortcutPayloadConsumed(data.contextId);
      } catch {
        // ignore shortcut payload consume reporting failure
      }
    }

    if (data) {
      basic_msg.value = { code: data.code, type: data.type, payload: data.payload };
      if (data.conversation?.descriptor && data.conversation?.sessionData) {
        const descriptor = data.conversation.descriptor;
        conversationLeasePending.value = true;
        conversationReadOnly.value = false;
        conversationLease.value = null;
        currentConversationStorage.value = {
          format: 'sqlite',
          conversationId: descriptor.conversationId,
          dbFile: descriptor.dbFile,
          title: descriptor.title,
          revision: Number(descriptor.revision) || 0,
          dirPath: data.conversation.dirPath || data.conversation.worktreeDir || currentConfig.value?.webdav?.localChatPath || '',
          storageMode: data.conversation.storageMode || descriptor.storageMode || 'local',
          isPaged: data.conversation.sessionData?.conversationStorage?.isPaged === true,
          loadedFromOrdinal: Number(data.conversation.sessionData?.conversationStorage?.loadedFromOrdinal) || 0,
          loadedFromUiOrder: Number(data.conversation.sessionData?.conversationStorage?.loadedFromUiOrder) || 0,
          pageSize: Number(data.conversation.sessionData?.conversationStorage?.pageSize) || 0,
          hasMore: data.conversation.sessionData?.conversationStorage?.isPaged === true
        };
        defaultConversationName.value = descriptor.title || data.conversationTitle || '';
        isSessionRestored = true;
        await loadSession(data.conversation.sessionData);
        autoCloseOnBlur.value = false;
        await acquireCurrentConversationLease();
      } else if (data.conversation?.sessionData) {
        currentConversationStorage.value = null;
        conversationLeasePending.value = false;
        conversationReadOnly.value = false;
        conversationLease.value = null;
        defaultConversationName.value = data.conversation.title || data.conversation.sessionData?.sessionMetadata?.title || '';
        isSessionRestored = true;
        await loadSession(data.conversation.sessionData);
        autoCloseOnBlur.value = false;
      } else if (data.conversationTitle) {
        defaultConversationName.value = data.conversationTitle;
      } else if (data.filename) {
        defaultConversationName.value = data.filename.replace(/\.json$/i, '');
      }
      if (data.type === "task") {
        currentTaskConfig.value = data.taskConfig;

        // 覆盖 MCP 与 Skill 配置
        if (data.taskConfig.extraMcp) {
          sessionMcpServerIds.value = [...data.taskConfig.extraMcp];
          tempSessionMcpServerIds.value = [...data.taskConfig.extraMcp];
        }
        if (data.taskConfig.extraSkills) {
          applyNormalizedSkillSelection(data.taskConfig.extraSkills);
        }

        // 将任务内容直接作为用户的输入，压入历史记录，而不是放到输入框
        const system_time = new Date().toLocaleString('sv-SE');
        const scheduledTaskContent = buildScheduledMessage(data.payload, system_time);
        appendLinkedUserMessage({
          historyContent: scheduledTaskContent,
          uiContent: [{ type: "text", text: scheduledTaskContent }],
          timestamp: new Date().toLocaleString('sv-SE')
        });

        // 标记需要直接发送
        shouldDirectSend = true;
      } else if (data.type === "summon") {
        summonConversationOwnerId = ensureConversationOwnerId();
        defaultConversationName.value = buildConversationTimestampedBasename('召唤', { force: false, includeCode: true, includeSummonPrefix: false }) || `召唤-${CODE.value}-${buildConversationTimestampSuffix()}`;
        if (data.summonData) {
          const { text, file_paths, enable_tools } = data.summonData;
          const normalizedText = typeof text === 'string' ? text.trim() : '';
          const normalizedPaths = Array.isArray(file_paths)
            ? file_paths.filter((p) => typeof p === 'string' && p.trim())
            : [];
          if (normalizedText || normalizedPaths.length > 0) {
            pendingAgentToolSend = {
              text: normalizedText,
              filePaths: normalizedPaths,
              source: 'summon_agent'
            };
          }
          if (enable_tools) {
            const builtinIds = getActiveBuiltinIds();
            builtinIds.forEach(id => {
              if (!sessionMcpServerIds.value.includes(id)) {
                sessionMcpServerIds.value.push(id);
              }
              if (!tempSessionMcpServerIds.value.includes(id)) {
                tempSessionMcpServerIds.value.push(id);
              }
            });
          }
        }
      }
      if (data.type === "multiline-text" && data.payload) {
        if (directSendConfig.normal) {
          const multilineText = String(data.payload);
          appendLinkedUserMessage({ historyContent: multilineText, uiContent: [{ type: "text", text: multilineText }] });
          shouldDirectSend = true;
        } else {
          prompt.value = String(data.payload);
        }
      } else if (data.type === "over" && data.payload) {
        let sessionLoaded = false;
        try {
          let old_session = JSON.parse(data.payload);
          if (old_session && old_session.anywhere_history === true) {
            sessionLoaded = true;
            isSessionRestored = true; // 标记会话已恢复
            await loadSession(old_session);
            autoCloseOnBlur.value = false;
          }
        } catch (error) { }
        if (!sessionLoaded) {
          if (CODE.value.trim().toLowerCase().includes(data.payload.trim().toLowerCase())) { /* do nothing */ }
          else {
            if (directSendConfig.normal) {
              appendLinkedUserMessage({ historyContent: data.payload, uiContent: [{ type: "text", text: data.payload }] });
              shouldDirectSend = true;
            } else { prompt.value = data.payload; }
          }
        }
      } else if (data.type === "img" && data.payload) {
        const imageAttachment = await prepareDraftImageAttachment({ uid: 1, name: '截图.png', size: 0, type: 'image/png', url: String(data.payload) });
        if (isClosingWindow.value) return;
        if (directSendConfig.image) {
          const imageContent = [{ type: "image_url", image_url: { url: imageAttachment.url } }];
          appendLinkedUserMessage({ historyContent: imageContent, uiContent: imageContent,
            uiExtras: { attachmentMeta: [{ name: imageAttachment.name, size: imageAttachment.size }] } });
          if (normalizedUserText) {
            prompt.value = normalizedUserText;
          }
          shouldDirectSend = true;
        } else {
          fileList.value.push(imageAttachment);
          if (normalizedUserText) {
            prompt.value = normalizedUserText;
          }
        }
      } else if (data.type === "files" && data.payload) {
        try {
          let sessionLoaded = false;
          const payloadList = Array.isArray(data.payload) ? data.payload : [];
          if (payloadList.length === 1 && payloadList[0]?.path && payloadList[0].path.toLowerCase().endsWith('.json')) {
            const fileObject = await window.api.handleFilePath(payloadList[0].path);
            if (fileObject) {
              sessionLoaded = await checkAndLoadSessionFromFile(fileObject);
              if (sessionLoaded) isSessionRestored = true; // 标记会话已恢复
            }
          }
          if (!sessionLoaded) {
            const fileProcessingPromises = payloadList.map(async (fileInfo, index) => {
              if (fileInfo?.path) {
                return processFilePath(fileInfo.path);
              }
              if (fileInfo?.dataUrl) {
                return file2fileList({
                  name: fileInfo.name || `clipboard-image-${index + 1}.png`,
                  type: 'image/png',
                  size: 0,
                  url: fileInfo.dataUrl
                }, fileList.value.length + index + 1);
              }
              return null;
            });
            await Promise.all(fileProcessingPromises);
            if (normalizedUserText) {
              prompt.value = normalizedUserText;
            }
            if (directSendConfig.file) {
              shouldDirectSend = true;
              isFileDirectSend = true;
            }
          }
        } catch (error) { console.error("Error during initial file processing:", error); showDismissibleMessage.error("文件处理失败: " + error.message); }
      }
    }
    syncAutoCloseOnBlurListener();

    if (!isSessionRestored) {
      const defaultMcpServers = currentPromptConfig.defaultMcpServers || [];

      let mcpServersToLoad = [...new Set([...defaultMcpServers, ...sessionMcpServerIds.value])];

      if (sessionSkillIds.value.length > 0) {
        const builtinIds = getActiveBuiltinIds();
        mcpServersToLoad = [...new Set([...mcpServersToLoad, ...builtinIds])];
      }

      if (mcpServersToLoad.length > 0) {
        const validIds = mcpServersToLoad.filter(id =>
          currentConfig.value.mcpServers && currentConfig.value.mcpServers[id]
        );

        if (validIds.length > 0) {
          sessionMcpServerIds.value = [...validIds];
          tempSessionMcpServerIds.value = [...validIds];
          await requestApplyMcpTools(false, 'skill-builtin-auto-enable');
        }
      }
    }

    await fetchSkillsList();
    conversationTaskReady.value = true;
    nextTick(() => {flushAppendBuffer();});

    if (data?.remoteCreate === true && remoteHiddenWriter.value && !currentConversationStorage.value?.conversationId) {
      autoCloseOnBlur.value = false;
      const saved = await persistRemoteTranscript('remote-create-conversation');
      if (!saved || !currentConversationStorage.value?.conversationId || !ensureConversationWriteAccess(false)) {
        throw new Error('remote_conversation_create_failed');
      }
    }


    isWindowBootstrapped.value = true;
    await flushPendingWindowPayloadQueue();

    if (pendingAgentToolSend) {
      if (isAtBottom.value) scrollToBottom();
      await sendAgentToolMessage(pendingAgentToolSend);
    } else if (shouldDirectSend) {
      if (isAtBottom.value) scrollToBottom();
      if (isFileDirectSend) await askAI(false);
      else await askAI(true);
    }

    setTimeout(() => {
      chatInputRef.value?.focus({ cursor: 'end' });
    }, 100);
  };

  let hasDesktopInitBinding = false;
  if (window.api && typeof window.api.onWindowInit === 'function') {
    hasDesktopInitBinding = true;
    window.api.onWindowInit(async (data) => {
      await initializeWindow(data);
    });
  }

  if (!hasDesktopInitBinding && window.preload && typeof window.preload.receiveMsg === 'function') {
    window.preload.receiveMsg(async (data) => {
      await initializeWindow(data);
    });
  } else if (!hasDesktopInitBinding) {
    const data = {
      os: "win",
      code: "Moss",
      config: (await window.api.getConfig()).config,
    };
    await initializeWindow(data);
  }

    // 优先接桌面端事件总线，同时保留原插件 preload 回退
  if (window.api && typeof window.api.onWindowEvent === 'function') {
    window.api.onWindowEvent(async (envelope) => {
      if (envelope?.sourceId === 'window-manager' && envelope.event === 'window:conversation-visibility') {
        conversationUiHidden.value = envelope.payload?.hidden === true;
        if (!conversationUiHidden.value) remoteHiddenWriter.value = false;
        return;
      }
      if (envelope?.event === 'task:conversation-run' && envelope.sourceId === 'task-runner') {
        await handleConversationTask(envelope.payload); return;
      }
      if (envelope?.event === 'conversation:metadata-command') {
        if (envelope.sourceId !== 'conversation-metadata-router') return;
        await runLocalConversationMetadataCommand(envelope.payload);
        return;
      }
      if (envelope?.event === 'conversation.remote.updated' && envelope.sourceId === 'conversation-writer') {
        const update = envelope.payload && typeof envelope.payload === 'object' ? envelope.payload : {};
        const conversationId = typeof update.conversationId === 'string' ? update.conversationId : '';
        const revision = Math.max(0, Number(update.revision) || 0);
        const storage = currentConversationStorage.value;
        if (conversationId && storage?.conversationId === conversationId && revision > Number(storage.revision || 0) && !loading.value && !compacting.value && !isPreparingSend.value) {
          await reloadConversationWindowFromStore({ activeOnly: true, pageSize: Number(storage.pageSize) || 200 }).catch(() => {});
        }
        return;
      }

      if (envelope?.event === 'remote:command') {
        if (envelope.sourceId !== 'remote-session-manager') return;
        await runRemoteConversationCommand(envelope.payload);
        return;
      }
      const payload = normalizeWindowEventPayload(envelope);
      if (payload && typeof payload === 'object' && payload.type) {
        if (!isWindowBootstrapped.value) {
          enqueueWindowPayload(payload);
          return;
        }
        await handleAppendMessageEvent(payload);
      }
    });
    remoteCommandAdapterReady.value = true;
    scheduleConversationWindowStatusSync();
  }

  if (window.preload && typeof window.preload.onAppendMessage === 'function') {
    window.preload.onAppendMessage(async (data) => {
      if (!isWindowBootstrapped.value) {
        enqueueWindowPayload(data);
        return;
      }
      await handleAppendMessageEvent(data);
    });
  }

  window.addEventListener('error', handleGlobalImageError, true);
  window.addEventListener('keydown', handleGlobalKeyDown);

  if (window.api && window.api.onAlwaysOnTopChanged) {
    window.api.onAlwaysOnTopChanged((value) => {
      if (isClosingWindow.value) return;
      isAlwaysOnTop.value = Boolean(value);
      if (CODE.value && currentConfig.value?.prompts?.[CODE.value]) {
        currentConfig.value.prompts[CODE.value].isAlwaysOnTop = isAlwaysOnTop.value;
      }
    });
  }


  if (window.api && typeof window.api.onToggleAutoCloseOnBlurShortcut === 'function') {
    window.api.onToggleAutoCloseOnBlurShortcut(() => {
      if (isClosingWindow.value || currentTaskConfig.value) return;
      handleTogglePin();
    });
  }

  if (window.api && window.api.onConfigUpdated) {
    window.api.onConfigUpdated(async (newConfig) => {
      if (!newConfig || isClosingWindow.value) return;

      const previousPromptConfig = currentConfig.value?.prompts?.[CODE.value] || null;
      const mergedConfig = buildConfigSnapshotPreservingWindowRuntime(newConfig);
      currentConfig.value = mergedConfig;

      await refreshUserProfile();
      syncThemeClass(mergedConfig.isDarkMode);
      updateModelListAndMap(mergedConfig);

      const nextPromptConfig = getPromptConfigForWindow(mergedConfig);
      sourcePromptConfig.value = nextPromptConfig;
      if (nextPromptConfig.icon) {
        AIAvart.value = nextPromptConfig.icon;
        favicon.value = nextPromptConfig.icon;
      } else {
        AIAvart.value = defaultAiAvatarUrl;
        favicon.value = defaultAiAvatarUrl;
      }

      const previousSavedModel = typeof previousPromptConfig?.model === 'string' ? previousPromptConfig.model : '';
      const nextSavedModel = typeof nextPromptConfig?.model === 'string' ? nextPromptConfig.model : '';
      const shouldSyncModelSelection = nextSavedModel !== previousSavedModel;
      const hasValidCurrentModel = Boolean(model.value && modelMap.value[model.value]);

      if (shouldSyncModelSelection || !hasValidCurrentModel) {
        if (nextSavedModel && modelMap.value[nextSavedModel]) {
          model.value = nextSavedModel;
        } else {
          model.value = modelList.value[0]?.value || '';
        }
      }
      syncProviderContextFromModel(mergedConfig);

      if (newConfig.mcpServers) {
        let mcpChanged = false;
        const previousFingerprint = lastAppliedMcpConfigFingerprint.value;
        const validMcpIds = sessionMcpServerIds.value.filter(id => {
          const server = newConfig.mcpServers[id];
          return server && server.isActive;
        });

        if (validMcpIds.length !== sessionMcpServerIds.value.length) {
          sessionMcpServerIds.value = validMcpIds;
          tempSessionMcpServerIds.value = tempSessionMcpServerIds.value.filter(id => {
            const server = newConfig.mcpServers[id];
            return server && server.isActive;
          });
          mcpChanged = true;
        }

        const nextFingerprint = buildSelectedMcpConfigFingerprint(validMcpIds, newConfig.mcpServers);
        if (nextFingerprint !== previousFingerprint) {
          mcpChanged = true;
        }

        if (mcpChanged) {
          requestApplyMcpTools(false, 'config-runtime-changed');
        }
      }
    });
  }

  if (window.api && window.api.onMcpCacheUpdated) {
    window.api.onMcpCacheUpdated(async (payload) => {
      try {
        const cache = await window.api.getMcpToolCache() || {};
        mcpToolCache.value = cache;

        const serverId = typeof payload?.serverId === 'string' ? payload.serverId : '';
        const reason = typeof payload?.reason === 'string' ? payload.reason : '';
        const emitReloadSuggested = payload?.emitReloadSuggested !== false;

        if (!serverId || !sessionMcpServerIds.value.includes(serverId)) {
          return;
        }

        if (reason === 'auto-bootstrap' || !emitReloadSuggested) {
          return;
        }

        requestApplyMcpTools(false, `mcp-cache-updated:${reason || 'manual'}`);
      } catch (error) {
        console.error("Auto refresh MCP cache failed:", error);
      }
    });
  }

  if (window.api && window.api.onSkillsUpdated) {
    window.api.onSkillsUpdated(async () => {
      // 内部已经集成了无效选中清理逻辑
      await fetchSkillsList();
    });
  }
});

const AUTO_NAMING_TIMEOUT_MS = 30000;
const AUTO_NAMING_MAX_TEXT_CHARS = 1000;
const AUTO_NAMING_MAX_IMAGES = 1;
const AUTO_NAMING_MAX_TITLE_TOKENS = 16;
const buildAutoNamingSystemPrompt = () => {
  const locale = currentConfig.value?.language === 'en'
    ? 'English'
    : currentConfig.value?.language === 'zh'
      ? 'Chinese'
      : (currentConfig.value?.language || 'the user primary language');

  return buildNamingInstructions(locale, AUTO_NAMING_MAX_TITLE_TOKENS);
};

const sanitizeConversationTitlePart = (value, maxLength = 30) => {
  const normalized = typeof value === 'string' ? value : String(value ?? '');
  return normalized
    .replace(/^\s*(?:标题|会话标题|名称|命名)\s*[:：-]\s*/i, '')
    .replace(/^[`'"“”‘’\s]+|[`'"“”‘’\s]+$/g, '')
    .replace(/[\\/:*?"<>|\n\r]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength)
    .trim();
};

const countConversationTitleTokens = async (value = '') => {
  try {
    const encodeGptTokens = await loadGptTokenizerEncode();
    if (typeof encodeGptTokens !== 'function') {
      throw new Error('gpt-tokenizer encode export is unavailable');
    }
    return encodeGptTokens(String(value || '')).length;
  } catch {
    return Array.from(String(value || '')).length;
  }
};

const truncateConversationTitleByTokens = async (value, maxTokens = AUTO_NAMING_MAX_TITLE_TOKENS) => {
  const normalized = typeof value === 'string' ? value.trim() : String(value ?? '').trim();
  if (!normalized) return '';

  if (await countConversationTitleTokens(normalized) <= maxTokens) {
    return normalized;
  }

  let result = '';
  for (const char of Array.from(normalized)) {
    const next = result + char;
    if (await countConversationTitleTokens(next) > maxTokens) break;
    result = next;
  }

  return result.trim();
};

const sanitizeAutoNamingTitlePart = async (value) => {
  const normalized = sanitizeConversationTitlePart(value, 1000)
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();

  return truncateConversationTitleByTokens(normalized, AUTO_NAMING_MAX_TITLE_TOKENS);
};

const buildConversationTimestampSuffix = (date = new Date()) => {
  const year = String(date.getFullYear()).slice(-2);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  const seconds = String(date.getSeconds()).padStart(2, '0');
  const milliseconds = String(date.getMilliseconds()).padStart(3, '0');
  return `${year}${month}${day}-${hours}${minutes}${seconds}-${milliseconds}`;
};

const buildConversationTimestampedBasename = (namePrefix = '', { force = false, date = new Date(), includeCode = true, includeSummonPrefix = true } = {}) => {
  const safeNamePrefix = sanitizeConversationTitlePart(namePrefix, 36);
  if (!safeNamePrefix) return '';
  const safeCodeName = sanitizeConversationTitlePart(CODE.value || 'AI', 36).replace(/[\\/:*?"<>|]/g, '_');
  const timestampSuffix = buildConversationTimestampSuffix(date);
  return includeCode && safeCodeName
    ? `${getAutoSavePrefixTag({ force, includeSummonPrefix })}${safeNamePrefix}-${safeCodeName}-${timestampSuffix}`
    : `${getAutoSavePrefixTag({ force, includeSummonPrefix })}${safeNamePrefix}-${timestampSuffix}`;
};

const getAutoSavePrefixTag = (options = {}) => {
  const normalizedOptions = typeof options === 'boolean'
    ? { force: options }
    : (options && typeof options === 'object' ? options : {});
  const { force = false, includeSummonPrefix = true } = normalizedOptions;
  if (includeSummonPrefix && basic_msg.value?.type === "summon") return "召唤-";
  if (force) return "关闭留档-";
  return "";
};

const buildConversationTitleOnly = (namePrefix, force = false, options = {}) => {
  const safeNamePrefix = sanitizeConversationTitlePart(namePrefix, 36);
  if (!safeNamePrefix) return '';
  return `${getAutoSavePrefixTag({ force, ...options })}${safeNamePrefix}`;
};

const resolveUniqueConversationFileName = async (baseTitle = '', dirPath = '') => {
  const normalizedBaseTitle = sanitizeConversationTitlePart(baseTitle, 80);
  const normalizedDirPath = typeof dirPath === 'string' ? dirPath.trim() : '';
  if (!normalizedBaseTitle || !normalizedDirPath) return normalizedBaseTitle;

  try {
    const existingFiles = await window.api.listJsonFiles(normalizedDirPath);
    const existingTitles = new Set(
      (Array.isArray(existingFiles) ? existingFiles : [])
        .map(item => {
          const rawTitle = typeof item?.title === 'string' && item.title.trim()
            ? item.title.trim()
            : typeof item?.basename === 'string'
              ? item.basename.replace(/\.json$/i, '').trim()
              : '';
          return rawTitle;
        })
        .filter(Boolean)
    );

    if (!existingTitles.has(normalizedBaseTitle)) {
      return normalizedBaseTitle;
    }

    let suffix = 2;
    while (existingTitles.has(`${normalizedBaseTitle}-${suffix}`)) {
      suffix += 1;
    }

    return `${normalizedBaseTitle}-${suffix}`;
  } catch (error) {
    console.warn('[Auto Naming] failed to inspect existing local chat files, fallback to base title:', error);
    return normalizedBaseTitle;
  }
};


const buildLegacyFallbackConversationFileName = (namePrefix, force = false) => {
  return buildConversationTimestampedBasename(namePrefix, { force });
};

const autoNamingAbortController = ref(null);
const autoNamingPromise = ref(null);


const isCurrentPromptAutoSaveEnabled = () => {
  const promptConfig = currentConfig.value?.prompts?.[CODE.value];
  return Boolean(promptConfig?.autoSaveChat);
};

const isNamedLocalConversationAvailable = () => Boolean(
  (currentConversationStorage.value?.dirPath || currentConfig.value?.webdav?.localChatPath) &&
  typeof defaultConversationName.value === 'string' &&
  defaultConversationName.value.trim()
);

const shouldPersistCurrentSessionAutomatically = () => {
  if (temporaryConversation.value) return false;
  if (remoteConversationDeleted.value) return false;
  // A new Agent task uses its own save setting/project in the finalizer, not the prompt's autosave.
  if (currentTaskConfig.value && !currentTaskConfig.value.conversationId && !currentConversationStorage.value?.conversationId) return false;
  return basic_msg.value?.type === 'summon' || isCurrentPromptAutoSaveEnabled() || isNamedLocalConversationAvailable();
};

const cancelAutoNamingRequest = () => {
  if (autoNamingAbortController.value) {
    try {
      autoNamingAbortController.value.abort();
    } catch {
      // ignore abort race
    }
    autoNamingAbortController.value = null;
  }
};

const getFallbackConversationNamePrefix = (firstUserMsg) => {
  if (!firstUserMsg) return '';
  const content = firstUserMsg.content;

  if (Array.isArray(content)) {
    const hasImage = content.some(p => p?.type === 'image_url');
    const hasFile = content.some(p => p?.type === 'file' || p?.type === 'input_file');
    const textPart = content.find(p => p?.type === 'text' && typeof p.text === 'string' && p.text.trim());

    if (hasImage) return '图片';
    if (hasFile) return '文件';
    if (textPart?.text) return sanitizeConversationTitlePart(textPart.text, 20);
    return '';
  }

  if (typeof content === 'string') {
    return sanitizeConversationTitlePart(content, 20);
  }

  return '';
};

const isConfiguredFastModelAvailable = (modelKey = '') => {
  if (typeof modelKey !== 'string' || !modelKey.trim()) return false;
  const separatorIndex = modelKey.indexOf('|');
  if (separatorIndex <= 0) return false;

  const providerId = modelKey.slice(0, separatorIndex);
  const modelName = modelKey.slice(separatorIndex + 1);
  const provider = currentConfig.value?.providers?.[providerId];
  return Boolean(
    provider &&
    provider.enable !== false &&
    modelName &&
    Array.isArray(provider.modelList) &&
    provider.modelList.includes(modelName)
  );
};

const takeLastTextChars = (value, maxChars = AUTO_NAMING_MAX_TEXT_CHARS) => {
  const normalized = typeof value === 'string' ? value.trim() : String(value ?? '').trim();
  if (!normalized) return '';
  if (normalized.length <= maxChars) return normalized;
  return normalized.slice(-maxChars);
};

const getFirstUserMessageTextTail = (firstUserMsg) => {
  const content = firstUserMsg?.content;

  if (typeof content === 'string') {
    return takeLastTextChars(content, AUTO_NAMING_MAX_TEXT_CHARS);
  }

  if (!Array.isArray(content)) return '';

  const textContent = content
    .filter(part => part?.type === 'text' && typeof part.text === 'string' && part.text.trim())
    .map(part => part.text.trim())
    .join('\n');

  return takeLastTextChars(textContent, AUTO_NAMING_MAX_TEXT_CHARS);
};

const buildAutoNamingUserMessageText = (firstUserMsg) => {
  const sections = [];
  const firstUserMessage = getFirstUserMessageTextTail(firstUserMsg);
  const fileNames = [];

  if (firstUserMessage) sections.push(firstUserMessage);

  if (Array.isArray(firstUserMsg?.content)) {
    firstUserMsg.content.forEach((part) => {
      if (part?.type === 'file' || part?.type === 'input_file') {
        const fileInput = part.file || part;
        const fileName = fileInput?.filename || fileInput?.name;
        if (fileName) fileNames.push(String(fileName).split(/[\\/]/).pop().slice(0, 128));
      }
    });
  }

  if (fileNames.length > 0) {
    sections.push(`Attached file names:\n${fileNames.slice(0, 10).join('\n')}`);
  }

  return sections.join('\n\n').trim();
};

const buildAutoNamingImageParts = (firstUserMsg) => {
  const content = firstUserMsg?.content;
  if (!Array.isArray(content)) return [];

  return content
    .filter(part => part?.type === 'image_url')
    .slice(0, AUTO_NAMING_MAX_IMAGES)
    .map((part) => {
      const imageUrl = part.image_url?.url || part.image_url;
      if (!imageUrl) return null;
      return {
        type: 'image_url',
        image_url: typeof imageUrl === 'string' ? { url: imageUrl } : imageUrl
      };
    })
    .filter(Boolean);
};

const buildAutoNamingPromptText = (content) => String(content ?? '').trim();

const buildAutoNamingUserContent = (firstUserMsg) => {
  const userMessageText = buildAutoNamingUserMessageText(firstUserMsg);
  const imageParts = userMessageText ? [] : buildAutoNamingImageParts(firstUserMsg);

  if (!userMessageText && imageParts.length === 0) return '';
  if (imageParts.length === 0) return buildAutoNamingPromptText(userMessageText);

  return [
    ...(userMessageText ? [{ type: 'text', text: buildAutoNamingPromptText(userMessageText) }] : []),
    ...imageParts
  ];
};

const extractAssistantTextFromContent = (content) => {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(part => {
        if (typeof part === 'string') return part;
        if (typeof part?.text === 'string') return part.text;
        if (typeof part?.content === 'string') return part.content;
        return '';
      })
      .filter(Boolean)
      .join(' ');
  }
  if (content && typeof content === 'object') {
    if (typeof content.text === 'string') return content.text;
    if (typeof content.content === 'string') return content.content;
  }
  return '';
};

const extractAutoNamingResponseText = async (response, apiType = 'chat_completions') => {
  if (!response) return '';

  if (isAsyncIterableResponse(response)) {
    const message = await collectChatCompletionStreamToMessage(response, 'default');
    return extractAssistantTextFromContent(message?.content);
  }

  if (apiType === 'responses') {
    if (typeof response.output_text === 'string' && response.output_text.trim()) {
      return response.output_text;
    }

    if (Array.isArray(response.output)) {
      return response.output
        .flatMap(item => Array.isArray(item?.content) ? item.content : [])
        .map(part => part?.text || '')
        .filter(Boolean)
        .join(' ');
    }
  }

  return extractAssistantTextFromContent(response?.choices?.[0]?.message?.content);
};

const generateConversationNamePrefixWithFastModel = async (firstUserMsg, signal = null) => {
  const fastModelKey = currentConfig.value?.defaultFastModel;
  if (!isConfiguredFastModelAvailable(fastModelKey)) return '';

  const separatorIndex = fastModelKey.indexOf('|');
  const providerId = fastModelKey.slice(0, separatorIndex);
  const modelName = fastModelKey.slice(separatorIndex + 1);
  const provider = currentConfig.value.providers[providerId];
  const userContent = buildAutoNamingUserContent(firstUserMsg);

  if (!userContent || (Array.isArray(userContent) && userContent.length === 0)) return '';

  const namingController = signal instanceof AbortSignal ? null : new AbortController();
  const namingSignal = signal || namingController?.signal || null;
  const timeoutId = namingController ? setTimeout(() => namingController.abort(), AUTO_NAMING_TIMEOUT_MS) : null;

  try {
    if (namingSignal?.aborted) {
      throw new DOMException('The operation was aborted.', 'AbortError');
    }

    const apiType = provider?.apiType || 'chat_completions';
    const response = await window.api.createChatCompletion({
      usageContext: { providerId, providerName: provider.name, agentName: CODE.value || '__DEFAULT__', source: 'naming' },
      baseUrl: provider.url,
      apiKey: provider.api_key,
      model: modelName,
      apiType,
      headers: JSON.parse(JSON.stringify(provider?.headers || {})),
      messages: [
        { role: 'system', content: buildAutoNamingSystemPrompt() },
        { role: 'user', content: userContent }
      ],
      stream: false,
      signal: namingSignal,
      temperature: 0.2
    });

    if (namingSignal?.aborted) {
      throw new DOMException('The operation was aborted.', 'AbortError');
    }

    const rawTitle = await extractAutoNamingResponseText(response, apiType);
    return await sanitizeAutoNamingTitlePart(rawTitle);
  } catch (error) {
    if (isAbortError(error)) {
      throw error;
    }
    console.warn('[Auto Naming] fast model naming failed, fallback to local naming:', error);
    return '';
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  }
};




const generateSuggestedConversationBasename = async ({
  force = false,
  uniqueDirPath = '',
  signal = null,
  firstUserMsg = null,
  allowFastModel = true
} = {}) => {
  const targetFirstUserMsg = firstUserMsg || chat_show.value.find(isUserAuthoredMessage) || null;
  const fallbackNamePrefix = getFallbackConversationNamePrefix(targetFirstUserMsg) || CODE.value || 'AI';
  let generatedBaseTitle = '';

  if (targetFirstUserMsg && allowFastModel && isConfiguredFastModelAvailable(currentConfig.value?.defaultFastModel)) {
    const aiNamePrefix = await generateConversationNamePrefixWithFastModel(targetFirstUserMsg, signal);
    if (aiNamePrefix) {
      generatedBaseTitle = buildConversationTitleOnly(aiNamePrefix, force);
    }
  }

  if (!generatedBaseTitle) {
    generatedBaseTitle = buildLegacyFallbackConversationFileName(fallbackNamePrefix, force)
      || buildLegacyFallbackConversationFileName(CODE.value || 'AI', force);
  }

  if (!generatedBaseTitle) return '';
  return resolveUniqueConversationFileName(generatedBaseTitle, uniqueDirPath);
};

const renderFilenameAutoNamingButton = ({ isAutoNaming, onClick }) => {
  return h(ElButton, {
    class: 'filename-auto-name-button',
    size: 'small',
    loading: Boolean(isAutoNaming?.value),
    disabled: Boolean(isAutoNaming?.value),
    onClick
  }, () => isAutoNaming?.value ? '命名中...' : '自动命名');
};

const renderFilenamePromptTitleRow = ({ text = '请输入文件名。', isAutoNaming, onClick }) => h(
  'div',
  { class: 'filename-prompt-title-row' },
  [
    h('p', { class: 'filename-prompt-title-text' }, text),
    renderFilenameAutoNamingButton({ isAutoNaming, onClick })
  ].filter(Boolean)
);

const createManualAutoNamingHandler = ({ inputValue, isAutoNaming, uniqueDirPath = '', fallbackBasename = '' }) => async () => {
  if (isAutoNaming.value) return;
  isAutoNaming.value = true;
  const hasFastModel = isConfiguredFastModelAvailable(currentConfig.value?.defaultFastModel);
  try {
    const generatedName = await generateSuggestedConversationBasename({
      uniqueDirPath,
      allowFastModel: true
    });
    const nextName = sanitizeConversationTitlePart(generatedName || fallbackBasename || CODE.value || 'AI', 80);
    if (nextName) {
      inputValue.value = nextName;
      if (!hasFastModel) {
        showDismissibleMessage.warning('未配置可用的默认快速模型，已使用本地规则生成名称');
      }
    } else {
      showDismissibleMessage.warning('当前对话内容不足，无法自动命名');
    }
  } catch (error) {
    console.warn('[Auto Naming] manual naming failed:', error);
    const fallbackName = sanitizeConversationTitlePart(fallbackBasename || CODE.value || 'AI', 80);
    if (fallbackName) {
      inputValue.value = fallbackName;
    }
  } finally {
    isAutoNaming.value = false;
  }
};


// --- 保存/重命名时的项目（目录）归属 ---
const stripJsonName = (value) => {
  const name = String(value || '').trim();
  return name.toLowerCase().endsWith('.json') ? name.slice(0, -5) : name;
};

const normalizeWindowProjects = (data) => {
  const projects = Array.isArray(data?.projects) ? data.projects : [];
  const conversations = data?.conversations && typeof data.conversations === 'object' && !Array.isArray(data.conversations)
    ? data.conversations
    : {};
  return {
    version: Number(data?.version) || 2,
    ...(typeof data?._localRevision === 'string' ? { _localRevision: data._localRevision } : {}),
    conversations,
    projects: projects
      .filter((p) => p && typeof p === 'object')
      .map((p) => ({
        id: String(p.id || '').trim(),
        name: String(p.name || '').trim() || String(p.id || '').trim(),
        files: Array.isArray(p.files) ? p.files.map((f) => String(f || '').trim()).filter(Boolean) : [],
        conversationIds: Array.isArray(p.conversationIds) ? p.conversationIds.map((id) => String(id || '').trim()).filter(Boolean) : []
      }))
      .filter((p) => p.id)
  };
};

const buildWindowWebdavConfig = () => {
  const webdav = currentConfig.value?.webdav || {};
  const dataPath = String(webdav.data_path || '').trim();
  const remoteDir = dataPath.endsWith('/') ? dataPath.slice(0, -1) : dataPath;
  return {
    url: String(webdav.url || '').trim(),
    username: String(webdav.username || '').trim(),
    password: String(webdav.password || ''),
    path: remoteDir
  };
};


const buildWindowChatMetadataPayload = (basename, options = {}) => {
  const {
    sessionData = null,
    createdAt = '',
    updatedAt = ''
  } = options;

  const metadata = sessionData?.sessionMetadata && typeof sessionData.sessionMetadata === 'object'
    ? sessionData.sessionMetadata
    : getSessionMetadata();

  const normalizedCreatedAt = normalizeSessionTimestamp(createdAt);
  const normalizedUpdatedAt = normalizeSessionTimestamp(updatedAt);
  const fallbackNow = new Date().toISOString();

  return {
    title: typeof metadata?.title === 'string' && metadata.title.trim()
      ? metadata.title.trim()
      : (basename.endsWith('.json') ? basename.slice(0, -5) : basename),
    createdAt: normalizedCreatedAt || normalizedUpdatedAt || fallbackNow,
    updatedAt: normalizedUpdatedAt || normalizedCreatedAt || fallbackNow
  };
};


const resolveWindowCloudSaveFileSystemTimes = async (filename) => {
  const localDir = currentConfig.value?.webdav?.localChatPath || '';
  const nowIso = new Date().toISOString();
  if (!localDir) {
    return { createdAt: nowIso, updatedAt: nowIso, source: 'now' };
  }

  try {
    const files = await window.api.listJsonFiles(localDir);
    const matchedFile = (Array.isArray(files) ? files : []).find((item) => item?.basename === filename);
    if (!matchedFile) {
      return { createdAt: nowIso, updatedAt: nowIso, source: 'now' };
    }

    const createdAt = normalizeSessionTimestamp(matchedFile.createdAt) || normalizeSessionTimestamp(matchedFile.updatedAt) || nowIso;
    const updatedAt = normalizeSessionTimestamp(matchedFile.updatedAt) || normalizeSessionTimestamp(matchedFile.createdAt) || nowIso;
    return { createdAt, updatedAt, source: 'local-file' };
  } catch {
    return { createdAt: nowIso, updatedAt: nowIso, source: 'now' };
  }
};

const loadProjectsForScope = async (scope) => {
  try {
    if (scope === 'cloud') {
      const webdavConfig = buildWindowWebdavConfig();
      if (!webdavConfig.url || !webdavConfig.path) return { version: 1, projects: [] };
      return normalizeWindowProjects(await window.api.readCloudProjects({ webdavConfig }));
    }
    const localPath = currentConfig.value?.webdav?.localChatPath || '';
    if (!localPath) return { version: 1, projects: [] };
    return normalizeWindowProjects(await window.api.readLocalProjects(localPath));
  } catch (error) {
    console.warn('[projects] load for scope failed:', error);
    return { version: 1, projects: [] };
  }
};

const findProjectIdByFilename = (projectsData, filename) => {
  const stripped = stripJsonName(filename);
  const project = (projectsData?.projects || []).find((p) =>
    (p.files || []).some((f) => stripJsonName(f) === stripped)
  );
  return project?.id || '';
};

const findProjectIdByConversation = (projectsData, conversationId) => {
  if (!conversationId) return '';
  return (projectsData?.projects || []).find((p) => (p.conversationIds || []).includes(conversationId))?.id || '';
};

const renderProjectSelectRow = ({ projects, selectedProjectId }) => h(
  'div',
  { class: 'filename-project-row' },
  [
    h('span', { class: 'filename-project-label' }, '项目'),
    h(ElSelect, {
      modelValue: selectedProjectId.value,
      'onUpdate:modelValue': (val) => { selectedProjectId.value = val; },
      placeholder: '未分组',
      clearable: true,
      class: 'filename-project-select',
      popperClass: 'filename-project-popper',
      teleported: true,
      placement: 'bottom-start'
    }, () => [
      h(ElOption, { label: '未分组', value: '' }),
      ...projects.map((p) => h(ElOption, { key: p.id, label: p.name, value: p.id }))
    ])
  ]
);

// 本地项目归属重写：移除旧名 + 当前名，按需加入目标项目（projectId 为空=未分组）。
const reassignLocalProject = async ({ projectId, projectName, addFilename, removeFilenames = [] }) => {
  const localPath = currentConfig.value?.webdav?.localChatPath || '';
  if (!localPath) return;
  const data = normalizeWindowProjects(await window.api.readLocalProjects(localPath));
  const removeSet = new Set([addFilename, ...removeFilenames].map((n) => stripJsonName(n)).filter(Boolean));
  let projects = data.projects.map((p) => ({
    ...p,
    files: (p.files || []).filter((f) => !removeSet.has(stripJsonName(f)))
  }));
  if (projectId && addFilename) {
    if (!projects.some((p) => p.id === projectId)) {
      projects.push({ id: projectId, name: projectName || projectId, files: [] });
    }
    projects = projects.map((p) =>
      p.id === projectId ? { ...p, files: [...p.files, addFilename] } : p
    );
  }
  await window.api.writeLocalProjects(localPath, { ...data, version: data.version || 1, projects });
};

const assignCloudProject = async ({ projectId, projectName, basename }) => {
  const webdavConfig = buildWindowWebdavConfig();
  if (!webdavConfig.url || !webdavConfig.path) return;
  await window.api.mergeFileCloudProjects({ webdavConfig }, {
    basename,
    projectId: projectId || '',
    projectName: projectName || ''
  });
};


const triggerAutoNamingForFirstUserMessage = async ({ force = false, requestSignal = null } = {}) => {
  if (!force && !isCurrentPromptAutoSaveEnabled()) {
    return '';
  }

  if (defaultConversationName.value || !currentConfig.value?.webdav?.localChatPath) {
    return defaultConversationName.value || '';
  }

  const firstUserMsg = chat_show.value.find(isUserAuthoredMessage);
  if (!firstUserMsg) return '';

  cancelAutoNamingRequest();
  const localController = requestSignal instanceof AbortSignal ? null : new AbortController();
  const namingSignal = requestSignal || localController?.signal || null;
  if (localController) {
    autoNamingAbortController.value = localController;
  }

  const namingTask = (async () => {
    try {
      const generatedName = await generateSuggestedConversationBasename({
        force,
        uniqueDirPath: currentConfig.value.webdav.localChatPath,
        signal: namingSignal,
        firstUserMsg
      });
      if (!defaultConversationName.value && generatedName) {
        defaultConversationName.value = generatedName;
        scheduleAutoSave({
          reason: isConfiguredFastModelAvailable(currentConfig.value?.defaultFastModel)
            ? 'auto-naming-completed'
            : 'auto-naming-fallback-completed',
          immediate: true
        });
      }
      return defaultConversationName.value || generatedName || '';
    } finally {
      if (autoNamingAbortController.value === localController) {
        autoNamingAbortController.value = null;
      }
      if (autoNamingPromise.value === namingTask) {
        autoNamingPromise.value = null;
      }
    }
  })();

  autoNamingPromise.value = namingTask;
  return namingTask;
};

const serializeSessionMcpToolOverrides = () => Object.fromEntries(
  Object.entries(sessionMcpToolOverrides.value || {})
    .map(([serverId, tools]) => [
      serverId,
      (Array.isArray(tools) ? tools : [])
        .filter((tool) => tool && typeof tool.name === 'string' && tool.name)
        .map((tool) => ({ name: tool.name, enabled: tool.enabled !== false }))
    ])
    .filter(([, tools]) => tools.length > 0)
);

const getSessionTransientStatePatch = () => ({
  compactConfig: {...compactConfig.value},
  pendingRemoteConfigPatch: pendingRemoteConfigPatch.value,
  promptDraft: prompt.value,
  draftFileList: fileList.value,
  pendingAppendBuffer: normalizePendingInputBuffer(pendingAppendBuffer.value)
});

const getSessionRequestConfigStatePatch = () => {
  const selectedModel = model.value || '';
  const providerId = selectedModel.includes('|') ? selectedModel.split('|', 1)[0] : '';
  const providerName = typeof currentConfig.value?.providers?.[providerId]?.name === 'string'
    ? currentConfig.value.providers[providerId].name.trim().slice(0, 160)
    : '';
  const currentPromptConfig = {
    ...(currentConfig.value.prompts?.[CODE.value] || {}),
    ...(sourcePromptConfig.value || {}),
    model: selectedModel,
    modelProviderName: providerName,
    reasoning_effort: normalizeReasoningEffort(tempReasoningEffort.value),
    voice: selectedVoice.value || null
  };
  sourcePromptConfig.value = { ...currentPromptConfig };
  return {
    model: model.value || '',
    currentPromptConfig,
    selectedVoice: selectedVoice.value || '',
    activeMcpServerIds: [...(sessionMcpServerIds.value || [])],
    activeSkillIds: [...(sessionSkillIds.value || [])],
    isAutoApproveTools: isAutoApproveTools.value === true,
    sessionMcpToolOverrides: serializeSessionMcpToolOverrides()
  };
};


const autoSaveSession = async (force = false, { skipProjectAssignment = false, version = sessionMutationVersion } = {}) => {
  if (!currentConversationStorage.value?.dirPath && !currentConfig.value?.webdav?.localChatPath) {
    lastAutoSaveError = new Error('conversation_local_dir_required');
    return false;
  }

  const promptConfig = currentConfig.value?.prompts?.[CODE.value] || {};
  const taskConfig = currentTaskConfig.value;
  const configuredProjectId = taskConfig && !taskConfig.conversationId ? taskConfig.autoSaveProjectId : promptConfig.autoSaveProjectId;
  const autoSaveProjectId = !skipProjectAssignment && typeof configuredProjectId === 'string' ? configuredProjectId : '';

  // 2. 获取当前智能体的配置
  const shouldAutoSave = shouldPersistCurrentSessionAutomatically();

  if (!shouldAutoSave && !force) {
    return false;
  }

  // 自动命名已前移到首条消息发送阶段；自动保存阶段仅负责持久化已有会话名。

  // 5. 如果经过尝试后仍然没有对话名称（例如空对话），则不保存
  if (!defaultConversationName.value) {
    lastAutoSaveError = new Error('conversation_title_required');
    return false;
  }

  // 6. 执行数据库增量快照写入；物理 dbFile 永远不参与会话标题。
  try {
    if (!ensureConversationWriteAccess(false)) {
      lastAutoSaveError = new Error('conversation_write_access_unavailable');
      return false;
    }
    let storage = currentConversationStorage.value;
    const dirPath = storage?.dirPath || currentConfig.value.webdav.localChatPath;
    const sessionData = getSessionDataAsObject();

    if (!storage?.conversationId) {
      const localProjects = normalizeWindowProjects(await window.api.readLocalProjects(dirPath));
      const projectName = localProjects.projects.find((p) => p.id === autoSaveProjectId)?.name || '';
      const created = await window.api.createConversation({
        dirPath,
        title: defaultConversationName.value,
        sessionData,
        projectId: autoSaveProjectId,
        projectName
      });
      storage = {
        format: 'sqlite',
        conversationId: created.descriptor.conversationId,
        dbFile: created.descriptor.dbFile,
        title: created.descriptor.title,
        revision: Number(created.descriptor.revision) || 0,
        dirPath,
        storageMode: 'local'
      };
      currentConversationStorage.value = storage;
      await acquireCurrentConversationLease();
    } else {
      const saved = await window.api.saveConversationSnapshot({
        dirPath,
        conversationId: storage.conversationId,
        expectedRevision: storage.revision,
        holderInstanceId: conversationInstanceId,
        leaseEpoch: conversationLease.value?.leaseEpoch,
        title: defaultConversationName.value,
        sessionData
      });
      storage = {
        ...storage,
        title: saved.title || defaultConversationName.value,
        revision: Number(saved.revision) || storage.revision
      };
      currentConversationStorage.value = storage;
    }

    conversationPersistenceTracker.markPersisted({ version, stateOnly: false });
    lastAutoSaveAt = Date.now();
    lastAutoSaveError = null;
    return true;
  } catch (error) {
    lastAutoSaveError = error;
    console.error('Auto-save failed:', error);
    return false;
  }
};

const autoSaveSessionRequestConfig = async (force = false, { version = sessionMutationVersion } = {}) => {
  const storage = currentConversationStorage.value;
  if (!storage?.conversationId) {
    return autoSaveSession(force, { version });
  }
  if (!force && !shouldPersistCurrentSessionAutomatically()) return false;
  if (!ensureConversationWriteAccess(false)) {
    lastAutoSaveError = new Error('conversation_write_access_unavailable');
    return false;
  }

  try {
    const saved = await window.api.saveConversationState({
      dirPath: storage.dirPath || currentConfig.value.webdav?.localChatPath || '',
      conversationId: storage.conversationId,
      expectedRevision: storage.revision,
      holderInstanceId: conversationInstanceId,
      leaseEpoch: conversationLease.value?.leaseEpoch,
      title: defaultConversationName.value,
      state: {
        ...getSessionRequestConfigStatePatch(),
        ...getSessionTransientStatePatch()
      }
    });
    currentConversationStorage.value = {
      ...storage,
      title: saved.title || storage.title,
      revision: Number(saved.revision) || storage.revision
    };
    conversationPersistenceTracker.markPersisted({ version, stateOnly: true });
    lastAutoSaveAt = Date.now();
    lastAutoSaveError = null;
    return true;
  } catch (error) {
    lastAutoSaveError = error;
    console.error('Request-config state save failed:', error);
    return false;
  }
};



const clearScheduledAutoSave = () => {
  if (autoSaveTimer) {
    clearTimeout(autoSaveTimer);
    autoSaveTimer = null;
  }
  scheduledAutoSaveRequest = null;
};

const autoSaveMutationQueue = createConversationMutationQueue((request = {}) => conversationWriteQueue.run(async () => {
  if (remoteConversationDeleted.value) return true;
  if ((!request || !request.force) && !shouldPersistCurrentSessionAutomatically()) return false;

  const saveOptions = {
    skipProjectAssignment: request.skipProjectAssignment === true,
    version: Number(request.version) || sessionMutationVersion
  };
  return request.stateOnly === true
    ? await autoSaveSessionRequestConfig(Boolean(request.force), saveOptions)
    : await autoSaveSession(Boolean(request.force), saveOptions);
}));

// All local/remote rename entry points share the same writer lane as autosave.
const renameOwnedConversation = (input = {}, beforeWrite = null) => conversationWriteQueue.run(async () => {
  if (beforeWrite) await beforeWrite();
  if (isClosingWindow.value) throw new Error('conversation_closing');
  if (remoteConversationDeleted.value) throw new Error('conversation_not_found');
  if (compacting.value) throw new Error('conversation_busy');
  if (!ensureConversationWriteAccess(false)) throw new Error('conversation_write_lease_lost');
  const storage = currentConversationStorage.value;
  const dirPath = storage?.dirPath || currentConfig.value?.webdav?.localChatPath || '';
  if (!storage?.conversationId || storage.conversationId !== input.conversationId || dirPath !== input.dirPath) throw new Error('conversation_metadata_window_mismatch');
  const renamed = await window.api.renameConversation({
    dirPath, conversationId: storage.conversationId, title: Object.hasOwn(input, 'title') ? input.title : defaultConversationName.value || storage.title,
    ...(Object.hasOwn(input, 'projectId') ? {projectId: input.projectId} : {}),
    expectedRevision: storage.revision, holderInstanceId: conversationInstanceId,
    leaseEpoch: conversationLease.value?.leaseEpoch
  });
  defaultConversationName.value = renamed.title;
  currentConversationStorage.value = {...storage, title: renamed.title, revision: Number(renamed.revision) || storage.revision};
  scheduleConversationWindowStatusSync();
  return renamed;
});

// Local metadata does not acquire Remote control or replace the active AI command.
const runLocalConversationMetadataCommand = (command) => {
  const execution = executeConversationMetadataCommand(command, {
    getStorage: () => currentConversationStorage.value,
    canWrite: () => ensureConversationWriteAccess(false), isClosing: () => isClosingWindow.value,
    checkRequest: (input) => window.api.checkConversationMetadataRequest(input),
    rename: (input) => renameOwnedConversation(input, async () => {
      if (!(input.expiresAt > Date.now()) || !(await window.api.checkConversationMetadataRequest(input))?.ok) throw new Error('conversation_metadata_request_expired');
    }),
    complete: (input) => window.api.completeConversationMetadataRequest(input),
    publish: () => window.api.updateConversationWindowStatus?.(buildConversationWindowStatus())
  });
  localMetadataExecutions.add(execution);
  void execution.finally(() => localMetadataExecutions.delete(execution));
  return execution;
};


const executeAutoSaveRequest = async (request = {}) => {

  if (remoteConversationDeleted.value) return true;
  const normalizedRequest = { ...request, version: Math.max(0, Number(request.version) || sessionMutationVersion) };
  conversationPersistenceTracker.markRequired(normalizedRequest);
  const completionPromise = autoSaveMutationQueue.enqueue(normalizedRequest);
  const idlePromise = autoSaveMutationQueue.whenIdle();
  autoSaveExecutionPromise = idlePromise;
  void idlePromise.finally(() => {
    if (autoSaveExecutionPromise === idlePromise) autoSaveExecutionPromise = null;
  });
  return await completionPromise;
};

const persistScheduledTaskConversation = async (task) => {
  const storage = currentConversationStorage.value;
  if (task.conversationId) {
    // An existing target must never be replaced by a new conversation or moved to another project.
    if (storage?.conversationId !== task.conversationId) throw new Error('task_save_failed');
  } else {
    if (task.autoSave !== true || !(storage?.dirPath || currentConfig.value.webdav?.localChatPath)) {
      return { savedFileName: '未保存', savedConversationId: '' };
    }
    if (!storage?.conversationId && !defaultConversationName.value) {
      const timeStr = new Date().toLocaleString('zh-CN', { hour12: false }).replace(/[\/ :]/g, '-').replace(/,/g, '');
      defaultConversationName.value = `定时任务-${task.name}-${timeStr}`;
    }
  }

  const saved = await executeAutoSaveRequest({
    reason: 'scheduled-task-finalized',
    force: true,
    skipProjectAssignment: Boolean(task.conversationId),
    version: ++sessionMutationVersion
  });
  if (!saved) throw new Error('task_save_failed');
  return {
    savedFileName: defaultConversationName.value,
    savedConversationId: currentConversationStorage.value?.conversationId || ''
  };
};

const scheduleAutoSave = ({ reason = 'generic', immediate = false, force = false, delay = 0, stateOnly = false } = {}) => {
  if (!force && !shouldPersistCurrentSessionAutomatically()) return null;
  if (isClosingWindow.value) immediate = true;

  let request = { reason, force, stateOnly: Boolean(stateOnly), version: ++sessionMutationVersion };
  request = mergeAutoSaveRequests(scheduledAutoSaveRequest, request);
  conversationPersistenceTracker.markRequired(request);

  if (immediate || force || delay <= 0) {
    clearScheduledAutoSave();
    return executeAutoSaveRequest(request);
  }

  scheduledAutoSaveRequest = request;
  if (autoSaveTimer) clearTimeout(autoSaveTimer);
  autoSaveTimer = setTimeout(() => {
    const pendingRequest = scheduledAutoSaveRequest;
    autoSaveTimer = null;
    scheduledAutoSaveRequest = null;
    if (pendingRequest) void executeAutoSaveRequest(pendingRequest);
  }, delay);
  return null;
};

watch([model, selectedVoice, tempReasoningEffort, sessionMcpServerIds, sessionSkillIds, isAutoApproveTools, sessionMcpToolOverrides], () => {
  if (isRestoringSessionSnapshot || conversationReadOnly.value || conversationLeasePending.value) return;
  scheduleAutoSave({
    reason: 'session-request-config',
    delay: AUTO_SAVE_REQUEST_CONFIG_DEBOUNCE_MS,
    stateOnly: true
  });
}, { deep: true });


const scheduleInputDraftAutoSave = (reason = 'input-draft') => {
  // Draft-only changes belong in session_state and must not rebuild the full transcript/UI snapshot.
  scheduleAutoSave({ reason, delay: AUTO_SAVE_INPUT_DEBOUNCE_MS, stateOnly: true });
};

const scheduleLoadingAutoSave = (reason = 'loading-progress') => {
  const elapsed = Date.now() - lastAutoSaveAt;
  if (elapsed >= AUTO_SAVE_LOADING_THROTTLE_MS) {
    scheduleAutoSave({ reason, immediate: true });
  } else {
    scheduleAutoSave({ reason, delay: Math.max(120, AUTO_SAVE_LOADING_THROTTLE_MS - elapsed) });
  }
};


onBeforeUnmount(() => {
  stopMcpFailureListener?.();
  stopMcpRefreshListener?.();
  void releaseCurrentConversationLease();
  if (conversationStatusSyncTimer) {
    clearTimeout(conversationStatusSyncTimer);
    conversationStatusSyncTimer = null;
  }


  if (tailBubbleRecoveryRafId !== null) {
    cancelAnimationFrame(tailBubbleRecoveryRafId);
    tailBubbleRecoveryRafId = null;
  }



  closeSubAgentDetailFromInput();

  if (subAgentStatusPollTimer) {
    window.clearInterval(subAgentStatusPollTimer);
    subAgentStatusPollTimer = null;
  }

  window.removeEventListener('wheel', handleWheel);
  window.removeEventListener('focus', handleWindowFocus);
  window.removeEventListener('blur', handleWindowBlur);
  if (textSearchInstance) textSearchInstance.destroy();
  window.removeEventListener('blur', handleAutoCloseOnBlur);

  window.removeEventListener('error', handleGlobalImageError, true);
  window.removeEventListener('keydown', handleGlobalKeyDown);

  cleanupStickyResizeObserver();
  clearScheduledAutoSave();
});

const saveWindowSize = async () => {
  if (!CODE.value || !currentConfig.value.prompts[CODE.value]) {
    showDismissibleMessage.warning('无法保存窗口设置，因为当前不是一个已定义的智能体。');
    return;
  }

  if (window.fullScreen) {
    showDismissibleMessage.warning('无法在全屏模式下保存窗口位置和大小。');
    return;
  }

  const settingsToSave = {
    window_height: window.outerHeight,
    window_width: window.outerWidth,
    zoom: zoomLevel.value,
    position_x: window.screenX,
    position_y: window.screenY,
  };

  isSavingWindowSettings.value = true;

  try {
    const result = await window.api.savePromptWindowSettings(CODE.value, settingsToSave);
    const isSuccess = Boolean(result?.success || result?.ok);
    const errorMessage = getErrorMessage(result, '保存失败');

    if (isSuccess) {
      showDismissibleMessage.success('当前智能体的窗口大小、位置与缩放已保存');
      if (currentConfig.value.prompts[CODE.value]) {
        Object.assign(currentConfig.value.prompts[CODE.value], settingsToSave);
      }
      if (currentConfig.value) {
        currentConfig.value.zoom = settingsToSave.zoom;
      }
      applyZoomFactor(settingsToSave.zoom);
    } else {
      showDismissibleMessage.error(`保存失败: ${errorMessage}`);
    }
  } catch (error) {
    const message = getErrorMessage(error, '保存窗口设置时出错');
    console.error('Error saving window settings:', error);
    showDismissibleMessage.error(`保存失败: ${message}`);
  } finally {
    setTimeout(() => {
      isSavingWindowSettings.value = false;
    }, 200);
  }
}

const forkInProgress = ref(false);
const handleForkMessage = async (index, remoteCommand = null) => {
  if (forkInProgress.value || isClosingWindow.value || loading.value || compacting.value || isPreparingSend.value || isMcpLoading.value) throw new Error('remote_conversation_busy');
  if (!(remoteCommand ? ensureConversationWriteAccess(false) : ensureLocalConversationWriteAccess(true))) throw new Error('remote_conversation_read_only');
  const target = remoteCommand ? {uiStorageId: remoteCommand.uiMessageId} : chat_show.value[index];
  if (!target || !remoteCommand && !['user', 'assistant'].includes(target.role)) throw new Error('remote_message_not_found');
  forkInProgress.value = true;
  try {
    const storage = currentConversationStorage.value;
    if (!remoteCommand && !storage?.conversationId) {
      const baseTitle = String(defaultConversationName.value || '').trim().replace(/^fork\d*-/, '') || '临时会话';
      const forkTitle = `fork-${baseTitle}`;
      const source = getSessionDataAsObject({ title: forkTitle });
      const { sessionData } = buildUnsavedForkSessionData({
        source, history: fullHistory.value, chatShow: chat_show.value,
        targetIndex: index, target, title: forkTitle,
        ownerId: createConversationStorageId(), clone: deepCloneSafe
      });
      // IPC uses structured clone; strip Vue proxies and other non-serializable fields.
      const plainSessionData = deepCloneSafe(sessionData);
      const conversation = { sessionData: plainSessionData, title: forkTitle, storageMode: 'temporary', unsaved: true };
      await window.api.openWindow('window', {type: 'conversation', code: plainSessionData.CODE || CODE.value, conversationTitle: forkTitle, conversation: deepCloneSafe(conversation)});
      return {title: forkTitle, temporary: true};
    }
    clearScheduledAutoSave();
    const saved = await executeAutoSaveRequest({reason: 'fork-source', force: true, stateOnly: false, version: ++sessionMutationVersion});
    await autoSaveMutationQueue.whenIdle();
    if (!saved || isClosingWindow.value) throw new Error('remote_conversation_save_failed');
    const savedStorage = currentConversationStorage.value;
    const dirPath = savedStorage?.dirPath || currentConfig.value?.webdav?.localChatPath || '';
    if (!savedStorage?.conversationId || !dirPath || !target.uiStorageId) throw new Error('请先开启本地会话存储');
    const forked = await window.api.forkConversation({dirPath, conversationId: savedStorage.conversationId, uiMessageId: target.uiStorageId});
    const conversation = {...forked, dirPath, storageMode: 'local'};
    if (!remoteCommand) await window.api.openWindow('window', {type: 'conversation', code: forked.sessionData?.CODE || CODE.value, conversation});
    return {forkedConversationId: forked.descriptor.conversationId, title: forked.descriptor.title};
  } finally {forkInProgress.value = false;}
};
const onForkMessage = (index) => {void handleForkMessage(index).catch(error => showDismissibleMessage.error(`Fork失败: ${error?.message || error}`));};

const conversationTaskReady = ref(false);
const acceptedConversationTaskRequests = new Set();
// Called under the append-buffer lock; each task owns a separate model turn.
const startQueuedConversationTask = async (item) => {
  if (item.taskConfig.conversationId !== currentConversationStorage.value?.conversationId) return false;
  currentTaskConfig.value = {...item.taskConfig};
  appendLinkedUserMessage({historyContent: item.text, uiContent: [{type: 'text', text: item.text}], timestamp: new Date().toISOString(),
    historyExtras: {scheduledTaskRequestId: item.requestId}, uiExtras: {scheduledTaskRequestId: item.requestId}});
  let started = false;
  const admit = async () => {
    const release = await acquireScheduledQueueMutation();
    try {
    const index = pendingAppendBuffer.value.indexOf(item);
    if (index < 0) return false;
    pendingAppendBuffer.value.splice(index, 1);
    const saved = await executeAutoSaveRequest({reason: 'scheduled-task-started', force: true, stateOnly: false, version: ++sessionMutationVersion}).catch(() => false);
    if (saved !== true || isClosingWindow.value || currentConversationStorage.value?.conversationId !== item.taskConfig.conversationId) {
      pendingAppendBuffer.value.splice(index, 0, item);
      showDismissibleMessage.error('定时任务启动前保存失败，消息已保留在缓冲队列。');
      return false;
    }
    started = true;
    return true;
    } finally {release();}
  };
  try {
    await askAI(true, null, true, admit);
  } finally {
    if (!started) {
      // No model was admitted. Roll back only this staged user message, never other history/drafts.
      fullHistory.value = fullHistory.value.filter(message => message.scheduledTaskRequestId !== item.requestId);
      chat_show.value = chat_show.value.filter(message => message.scheduledTaskRequestId !== item.requestId);
      currentTaskConfig.value = null;
      scheduleAutoSave({reason: 'scheduled-task-start-rollback', immediate: true, force: true});
    }
  }
  return started;
};
const handleConversationTask = async (input = {}) => {
  const receipt = {requestId: input.requestId, conversationId: input.conversationId};
  const reply = (ok, reason = '') => window.api.reportConversationTask({...receipt, ok, reason});
  if (!input.requestId || !(input.expiresAt > Date.now())) {await reply(false, 'task_expired'); return;}
  let item = null;
  scheduledTaskQueueSaving++;
  const release = await acquireScheduledQueueMutation();
  syncAutoCloseOnBlurListener();
  try {
    while (!conversationTaskReady.value && Date.now() < input.expiresAt && !isClosingWindow.value) await new Promise(resolve => setTimeout(resolve, 30));
    if (Date.now() >= input.expiresAt || isClosingWindow.value || currentConversationStorage.value?.conversationId !== input.conversationId
      || !ensureConversationWriteAccess(false)) {await reply(false, 'task_target_unavailable'); return;}
    if (!input.taskConfig?.id) {await reply(false, 'task_config_invalid'); return;}
    if (acceptedConversationTaskRequests.has(input.requestId)) {await reply(true, 'task_queued'); return;}
    item = pendingAppendBuffer.value.find(entry => entry.kind === 'scheduled-task' && entry.requestId === input.requestId);
    if (!item) {
      const text = buildScheduledMessage(input.payload, new Date().toLocaleString('sv-SE'));
      item = {kind: 'scheduled-task', requestId: input.requestId, text,
        taskConfig: JSON.parse(JSON.stringify({...input.taskConfig, conversationId: input.conversationId})),
        preview: `定时任务：${input.taskConfig.name || input.taskConfig.id}`};
      pendingAppendBuffer.value.push(item);
    }
    // Queue admission is durable, not a promise that model execution has completed.
    const saved = await executeAutoSaveRequest({reason: 'scheduled-task-enqueued', force: true, stateOnly: true, version: ++sessionMutationVersion});
    if (saved !== true || isClosingWindow.value || currentConversationStorage.value?.conversationId !== input.conversationId) throw new Error('task_queue_save_failed');
    acceptedConversationTaskRequests.add(input.requestId);
    // Keep only live-window dedup receipts; persisted queue entries carry their own IDs.
    if (acceptedConversationTaskRequests.size > 2000) acceptedConversationTaskRequests.delete(acceptedConversationTaskRequests.values().next().value);
    await reply(true, 'task_queued');
  } catch (error) {
    if (!acceptedConversationTaskRequests.has(input.requestId) && item) {
      const index = pendingAppendBuffer.value.indexOf(item);
      if (index >= 0) pendingAppendBuffer.value.splice(index, 1);
      scheduleAutoSave({reason: 'scheduled-task-admission-failed', immediate: true, force: true, stateOnly: true});
    }
    await reply(false, error?.message || 'task_conversation_failed');
  } finally {
    release();
    scheduledTaskQueueSaving--;
    syncAutoCloseOnBlurListener();
    if (!scheduledTaskQueueSaving) nextTick(() => {flushAppendBuffer();});
  }
};

const getSessionDataAsObject = (options = {}) => {
  // Bootstrap legacy input before assigning persistent IDs to newly recovered rows.
  rehydrateHistoryToolsIfNeeded();
  const createStorageId = createConversationStorageId;
  fullHistory.value.forEach((message) => {
    if (message && typeof message === 'object' && !message.storageId) message.storageId = createStorageId();
  });
  chat_show.value.forEach((message) => {
    if (message && typeof message === 'object' && !message.uiStorageId) message.uiStorageId = createStorageId();
  });

  const requestConfigState = getSessionRequestConfigStatePatch();
  const currentPromptConfig = requestConfigState.currentPromptConfig;
  const explicitTitle = typeof options?.title === 'string' ? options.title.trim() : '';
  // SQLite uses the canonical transcript. Only legacy JSON needs the extra request projection.
  // Do not reconcile chat_show here: serializing must stay off the close/save hot path.
  // A preparing bubble is visual feedback only; never persist it as conversation history.
  const fullChatShow = Array.isArray(chat_show.value)
    ? chat_show.value.filter((message) => message?.isPreparing !== true)
    : [];
  return {
    pendingRemoteConfigPatch: pendingRemoteConfigPatch.value,
    anywhere_history: true, CODE: CODE.value, basic_msg: basic_msg.value, isInit: isInit.value,
    autoCloseOnBlur: autoCloseOnBlur.value, model: requestConfigState.model,
    sessionMetadata: { ...getSessionMetadata(), ...(explicitTitle ? { title: explicitTitle } : {}) },
    currentPromptConfig: currentPromptConfig,
    fullHistory: fullHistory.value,
    ...(options.includeLegacyHistory === true ? { history: projectFullHistoryToRequestHistory() } : {}),
    chat_show: fullChatShow,
    selectedVoice: requestConfigState.selectedVoice,
    promptDraft: prompt.value,
    draftFileList: fileList.value,
    pendingAppendBuffer: normalizePendingInputBuffer(pendingAppendBuffer.value),
    activeMcpServerIds: requestConfigState.activeMcpServerIds,
    activeSkillIds: requestConfigState.activeSkillIds,
    isAutoApproveTools: requestConfigState.isAutoApproveTools,
    sessionMcpToolOverrides: requestConfigState.sessionMcpToolOverrides,
    taskList: taskList.value,
    ...(temporaryConversation.value ? {temporaryConversation: true} : {}),
    conversationOwnerId: ensureConversationOwnerId(),
    subAgentTasks: subAgentTasks.value.map(normalizeSubAgentSummary).filter(Boolean),
    subAgentDetails: subAgentDetails.value,
    compactArchives: compactArchives.value,
    compactConfig: compactConfig.value,
    conversationStorage: currentConversationStorage.value ? {
      isPaged: currentConversationStorage.value.isPaged === true,
      loadedFromOrdinal: Number(currentConversationStorage.value.loadedFromOrdinal) || 0,
      loadedFromUiOrder: Number(currentConversationStorage.value.loadedFromUiOrder) || 0,
      pageSize: Number(currentConversationStorage.value.pageSize) || 0
    } : null
  };
}
const saveSessionToCloud = async () => {
  const defaultBasename = defaultConversationName.value || buildConversationTimestampedBasename(CODE.value || 'AI', { force: false, includeCode: false });
  const inputValue = ref(defaultBasename);
  const isAutoNaming = ref(false);
  const projectsData = await loadProjectsForScope('cloud');
  const selectedProjectId = ref(findProjectIdByConversation(projectsData, currentConversationStorage.value?.conversationId) || findProjectIdByFilename(projectsData, defaultBasename));
  const handleManualAutoNaming = createManualAutoNamingHandler({
    inputValue,
    isAutoNaming,
    uniqueDirPath: currentConfig.value?.webdav?.localChatPath || '',
    fallbackBasename: defaultBasename
  });
  try {
    await ElMessageBox({
      title: '保存到云端',
      message: () => h('div', null, [
        renderFilenamePromptTitleRow({
          text: '会话名称',
          isAutoNaming,
          onClick: handleManualAutoNaming
        }),
        h(ElInput, {
          modelValue: inputValue.value,
          'onUpdate:modelValue': (val) => { inputValue.value = val; },
          placeholder: '会话名称',
          ref: (elInputInstance) => {
            if (elInputInstance) {
              setTimeout(() => elInputInstance.focus(), 100);
            }
          },
          onKeydown: (event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              document.querySelector('.filename-prompt-dialog .el-message-box__btns .el-button--primary')?.click();
            }
          }
        }),
        renderProjectSelectRow({ projects: projectsData.projects, selectedProjectId })]),
      showCancelButton: true, confirmButtonText: '确认', cancelButtonText: '取消', customClass: 'filename-prompt-dialog',
      beforeClose: async (action, instance, done) => {
        if (action === 'confirm') {
          let finalBasename = inputValue.value.trim();
          if (!finalBasename) { showDismissibleMessage.error('会话名称不能为空'); return; }
          if (finalBasename.toLowerCase().endsWith('.json')) finalBasename = finalBasename.slice(0, -5);
          instance.confirmButtonLoading = true;
          showDismissibleMessage.info('正在保存到云端...');
          try {
            const sessionData = getSessionDataAsObject({ title: finalBasename });
            const webdavConfig = buildWindowWebdavConfig();
            let storage = currentConversationStorage.value;
            if (!storage?.conversationId) {
              const localDir = currentConfig.value?.webdav?.localChatPath || '';
              const created = localDir
                ? await window.api.createConversation({ dirPath: localDir, title: finalBasename, sessionData })
                : await window.api.createCloudConversationWorktree({ title: finalBasename, sessionData });
              storage = {
                format: 'sqlite',
                conversationId: created.descriptor.conversationId,
                dbFile: created.descriptor.dbFile,
                title: created.descriptor.title,
                revision: Number(created.descriptor.revision) || 0,
                dirPath: created.worktreeDir || localDir,
                storageMode: created.storageMode || (localDir ? 'local' : 'cloud')
              };
              currentConversationStorage.value = storage;
              await acquireCurrentConversationLease();
            } else if (finalBasename !== storage.title) {
              if (!ensureLocalConversationWriteAccess(true)) return;
              await renameOwnedConversation({dirPath: storage.dirPath, conversationId: storage.conversationId, title: finalBasename});
              storage = currentConversationStorage.value;
            }
            await executeAutoSaveRequest({ reason: 'manual-cloud-save', force: true, version: ++sessionMutationVersion });
            storage = currentConversationStorage.value;
            const uploadResult = await window.api.uploadCloudConversationRemote({
              dirPath: storage.dirPath,
              conversationId: storage.conversationId,
              remote: { webdavConfig, useChatMetadata: false }
            });
            if (!uploadResult?.descriptor) throw new Error('保存到云端失败');
            const cloudProjects = normalizeWindowProjects(await window.api.readCloudProjects({ webdavConfig }));
            const descriptor = {
              ...uploadResult.descriptor,
              storageMode: 'cloud'
            };
            await window.api.writeCloudProjects({ webdavConfig }, {
              ...cloudProjects,
              conversations: { ...cloudProjects.conversations, [storage.conversationId]: descriptor }
            });
            defaultConversationName.value = finalBasename;
            temporaryConversation.value = false;
            showDismissibleMessage.success('会话已成功保存到云端！');
            done();
          } catch (error) {
            console.error("WebDAV save failed:", error);
            showDismissibleMessage.error(`保存到云端失败: ${error.message}`);
          } finally { instance.confirmButtonLoading = false; }
        } else { done(); }
      }
    });
  } catch (error) { if (error !== 'cancel' && error !== 'close') console.error("MessageBox error:", error); }
};

const saveSessionAsMarkdown = async () => {
  let markdownContent = '';
  const now = new Date();
  const timestamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const fileTimestamp = `${String(now.getFullYear()).slice(-2)}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`;
  const defaultBasename = defaultConversationName.value || `${CODE.value || 'AI'}-${fileTimestamp}`;

  const formatContent = (content) => !Array.isArray(content) ? String(content).trim() : content.map(p => p.type === 'text' ? p.text.trim() : '').join(' ');
  const formatFiles = (content) => Array.isArray(content) ? content.filter(p => p.type !== 'text').map(p => p.type === 'file' ? p.file.filename : 'Image') : [];

  const addBlockquote = (text) => {
    if (!text) return '';
    return text.split('\n').map(line => `> ${line}`).join('\n');
  };

  const truncate = (str, len = 50) => {
    if (!str) return '';
    const s = String(str);
    return s.length > len ? s.substring(0, len) + '...' : s;
  };

  markdownContent += `# 聊天记录: ${CODE.value} (${timestamp})\n\n### 当前模型: ${modelMap.value[model.value] || 'N/A'}\n\n`;

  if (currentSystemPrompt.value && currentSystemPrompt.value.trim()) {
    markdownContent += `### 系统提示词\n\n${addBlockquote(currentSystemPrompt.value.trim())}\n\n`;
  }
  markdownContent += '---\n\n';

  for (const message of chat_show.value) {
    if (message.role === 'system') continue;

    if (message.role === 'user') {
      let userHeader = '### 👤 用户';
      if (message.timestamp) userHeader += ` - *${formatTimestamp(message.timestamp)}*`;
      markdownContent += `${userHeader}\n\n`;

      const mainContent = formatContent(message.content);
      const files = formatFiles(message.content);

      if (mainContent) markdownContent += `${addBlockquote(mainContent)}\n\n`;

      if (files.length > 0) {
        markdownContent += `> **附件列表:**\n`;
        files.forEach(f => { markdownContent += `> - \`${f}\`\n`; });
        markdownContent += `\n`;
      }
    } else if (message.role === 'assistant') {
      let assistantHeader = `### 🤖 ${message.aiName || 'AI'}`;
      if (message.voiceName) assistantHeader += ` (${message.voiceName})`;
      if (message.completedTimestamp) assistantHeader += ` - *${formatTimestamp(message.completedTimestamp)}*`;
      markdownContent += `${assistantHeader}\n\n`;

      if (message.reasoning_content) {
        markdownContent += `> *思考过程:*\n${addBlockquote(message.reasoning_content)}\n\n`;
      }

      if (message.tool_calls && message.tool_calls.length > 0) {
        markdownContent += `> **工具调用:**\n`;
        message.tool_calls.forEach(tool => {
          markdownContent += `> - 🛠️ \`${tool.name}\`: ${truncate(tool.result)}\n`;
        });
        markdownContent += `\n`;
      }

      const mainContent = formatContent(message.content);
      if (mainContent) markdownContent += `${addBlockquote(mainContent)}\n\n`;
      else if (message.status) markdownContent += `> *(AI正在思考...)*\n\n`;
    }
    markdownContent += '---\n\n';
  }

  const inputValue = ref(defaultBasename);
  const isAutoNaming = ref(false);
  const handleManualAutoNaming = createManualAutoNamingHandler({
    inputValue,
    uniqueDirPath: currentConfig.value?.webdav?.localChatPath || '',
    isAutoNaming,
    fallbackBasename: defaultBasename
  });
  try {
    await ElMessageBox({
      title: '保存为 Markdown',
      message: () => h('div', null, [
        renderFilenamePromptTitleRow({
          text: '文件名',
          isAutoNaming,
          onClick: handleManualAutoNaming
        }),
        h(ElInput, {
          modelValue: inputValue.value,
          'onUpdate:modelValue': (val) => { inputValue.value = val; },
          placeholder: '文件名',
          ref: (elInputInstance) => {
            if (elInputInstance) {
              setTimeout(() => elInputInstance.focus(), 100);
            }
          },
          onKeydown: (event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              document.querySelector('.filename-prompt-dialog .el-message-box__btns .el-button--primary')?.click();
            }
          }
        },
          { append: () => h('div', { class: 'input-suffix-display' }, '.md') })]),
      showCancelButton: true, confirmButtonText: '保存', cancelButtonText: '取消', customClass: 'filename-prompt-dialog',
      beforeClose: async (action, instance, done) => {
        if (action === 'confirm') {
          let finalBasename = inputValue.value.trim();
          if (!finalBasename) { showDismissibleMessage.error('文件名不能为空'); return; }
          if (finalBasename.toLowerCase().endsWith('.md')) finalBasename = finalBasename.slice(0, -3);
          const finalFilename = finalBasename + '.md';
          instance.confirmButtonLoading = true;
          try {
            await window.api.saveFile({ title: '保存为 Markdown', defaultPath: finalFilename, buttonLabel: '保存', filters: [{ name: 'Markdown 文件', extensions: ['md'] }, { name: '所有文件', extensions: ['*'] }], fileContent: markdownContent });
            showDismissibleMessage.success('Markdown 文件已成功导出！');
            done();
          } catch (error) {
            if (!error.message.includes('canceled by the user')) { console.error('保存 Markdown 失败:', error); showDismissibleMessage.error(`保存失败: ${error.message}`); }
            done();
          } finally { instance.confirmButtonLoading = false; }
        } else { done(); }
      }
    });
  } catch (error) { if (error !== 'cancel' && error !== 'close') console.error('MessageBox error:', error); }
};

const saveSessionAsHtml = async () => {
  const now = new Date();
  const timestamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const fileTimestamp = `${String(now.getFullYear()).slice(-2)}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`;
  const defaultBasename = defaultConversationName.value || `${CODE.value || 'AI'}-${fileTimestamp}`;
  const inputValue = ref(defaultBasename);
  const isAutoNaming = ref(false);
  const handleManualAutoNaming = createManualAutoNamingHandler({
    inputValue,
    uniqueDirPath: currentConfig.value?.webdav?.localChatPath || '',
    isAutoNaming,
    fallbackBasename: defaultBasename
  });

  const defaultAiSvg = `<svg width="200" height="200" viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg"><circle cx="50" cy="50" r="50" fill="#FDA5A5" /><g stroke="white" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round" fill="none"><rect x="25" y="32" width="50" height="42" rx="8" /><line x1="40" y1="63" x2="60" y2="63" /><line x1="35" y1="32" x2="32" y2="22" /><line x1="65" y1="32" x2="68" y2="22" /></g><g fill="white" stroke="none"><circle cx="40" cy="48" r="3.5" /><circle cx="60" cy="48" r="3.5" /><circle cx="32" cy="20" r="3" /><circle cx="68" cy="20" r="3" /></g></svg>`;

  const generateHtmlContent = async () => {
    const { DOMPurify, marked } = await loadExportHtmlDeps();
    let bodyContent = '';
    let tocContent = '';

    const truncate = (str, len = 50) => {
      if (!str) return '';
      const s = String(str);
      return s.length > len ? s.substring(0, len) + '...' : s;
    };

    const formatMessageText = (content) => {
      if (!content) return "";
      if (typeof content === 'string') return content;
      if (!Array.isArray(content)) return String(content);

      let textString = "";
      content.forEach(part => {
        if (part.type === 'text' && part.text && !(part.text.toLowerCase().startsWith('file name:') && part.text.toLowerCase().endsWith('file end'))) {
          textString += part.text;
        }
      });
      return textString.trim();
    };

    const processContentToHtml = (content) => {
      if (!content) return "";
      let markdownString = "";
      if (typeof content === 'string') {
        markdownString = content;
      } else if (Array.isArray(content)) {
        markdownString = content.map(part => {
          if (part.type === 'text') {
            return part.text || '';
          } else if (part.type === 'image_url' && part.image_url?.url) {
            return `![Image](${part.image_url.url})`;
          } else if (part.type === 'input_audio' && part.input_audio?.data) {
            return `<audio controls src="data:audio/${part.input_audio.format};base64,${part.input_audio.data}"></audio>`;
          } else if (part.type === 'file' && part.file?.filename) {
            return `*📎 附件: ${part.file.filename}*`;
          }
          return '';
        }).join(' ');
      } else {
        markdownString = String(content);
      }
      return marked.parse(markdownString);
    };

    if (currentSystemPrompt.value && currentSystemPrompt.value.trim()) {
      const sysTocText = '系统提示词';
      const sysDotClass = 'system-dot';
      const sysMsgId = 'msg-system';
      tocContent += `
        <li class="timeline-item">
            <a href="#${sysMsgId}" class="timeline-dot ${sysDotClass}" aria-label="${sysTocText}">
                <span class="timeline-tooltip">${sysTocText}</span>
            </a>
        </li>`;

      bodyContent += `
            <div id="${sysMsgId}" class="message-wrapper align-left">
              <div class="header system-header"><strong>系统提示词</strong></div>
              <div class="message-body system-body">${DOMPurify.sanitize(marked.parse(currentSystemPrompt.value))}</div>
            </div>
          `;
    }

    chat_show.value.forEach((message, index) => {
      if (message.role === 'system') return;

      const isUser = message.role === 'user';
      const msgId = `msg-${index}`;

      let tocText = '';
      if (isUser) tocText = truncate(formatMessageText(message.content), 30) || '用户发送图片/文件';
      else tocText = truncate(formatMessageText(message.content), 30) || 'AI 回复';

      let dotClass = isUser ? 'user-dot' : 'ai-dot';

      tocContent += `
        <li class="timeline-item">
            <a href="#${msgId}" class="timeline-dot ${dotClass}" aria-label="${tocText}">
                <span class="timeline-tooltip">${tocText}</span>
            </a>
        </li>`;

      let avatar = isUser ? UserAvart.value : AIAvart.value;
      if (!isUser) {
        if (avatar === 'ai.svg' || (!avatar.startsWith('http') && !avatar.startsWith('data:'))) {
          avatar = `data:image/svg+xml;base64,${btoa(defaultAiSvg)}`;
        }
      }

      let author = isUser ? '用户' : (message.aiName || 'AI');
      let time = message.timestamp || message.completedTimestamp;
      let alignClass = isUser ? 'align-right' : 'align-left';

      const processedHtml = processContentToHtml(message.content);
      let contentHtml = '';
      if (processedHtml && processedHtml.trim() !== '') {
        contentHtml = DOMPurify.sanitize(processedHtml, {
          ADD_TAGS: ['video', 'audio', 'source', 'blockquote'],
          USE_PROFILES: { html: true, svg: true },
          ADD_ATTR: ['style']
        });
      }

      let toolsHtml = '';
      if (message.tool_calls && message.tool_calls.length > 0) {
        toolsHtml = '<div class="tool-calls-wrapper">';
        message.tool_calls.forEach(tool => {
          const truncatedResult = truncate(tool.result, 100);
          const safeResult = truncatedResult.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
          toolsHtml += `
                <div class="tool-call-box">
                    <span class="tool-icon">🛠️</span>
                    <span class="tool-name">${tool.name}</span>
                    <span class="tool-result">${safeResult}</span>
                </div>`;
        });
        toolsHtml += '</div>';
      }

      if (contentHtml || toolsHtml) {
        let headerHtml = '';
        if (isUser) {
          headerHtml = `
               <div class="header user-header">
                 <span class="timestamp">${time ? formatTimestamp(time) : ''}</span>
                 <img src="${avatar}" class="avatar" alt="avatar">
               </div>`;
        } else {
          headerHtml = `
               <div class="header ai-header">
                 <img src="${avatar}" class="avatar" alt="avatar">
                 <div class="ai-meta">
                    <div class="ai-name-row">
                        <strong>${author}</strong>
                        ${message.voiceName ? `<span class="voice-tag">(${message.voiceName})</span>` : ''}
                    </div>
                    <span class="timestamp">${time ? formatTimestamp(time) : ''}</span>
                 </div>
               </div>`;
        }

        const bodyHtml = contentHtml ? `<div class="message-body ${isUser ? 'user-body' : 'ai-body'}">${contentHtml}</div>` : '';

        bodyContent += `
            <div id="${msgId}" class="message-wrapper ${alignClass}">
              ${headerHtml}
              ${toolsHtml}
              ${bodyHtml}
            </div>
          `;
      }
    });

    const cssStyles = `
      <style>
        :root {
            --bg-color: #f7f7f7;
            --text-color: #333;
            --card-bg: #fff;
            --user-bg: #e1f5fe;
            --ai-bg: #fff;
            --border-color: #eee;
            --accent-color: #1F2937;
            --timeline-line: #e0e0e0;
            --timeline-dot-default: #bdbdbd;
            --timeline-dot-active: #1F2937;
        }
        @media (prefers-color-scheme: dark) {
          :root {
              --bg-color: #1a1a1a;
              --text-color: #e0e0e0;
              --card-bg: #2a2a2a;
              --user-bg: #0d47a1;
              --ai-bg: #3a3a3a;
              --border-color: #444;
              --accent-color: #64b5f6;
              --timeline-line: #444;
              --timeline-dot-default: #666;
              --timeline-dot-active: #64b5f6;
          }
        }
        body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; margin: 0; padding: 20px; background-color: var(--bg-color); color: var(--text-color); line-height: 1.6; }
        .main-container { max-width: 900px; margin: 0 auto; background-color: var(--card-bg); border-radius: 12px; padding: 40px; box-shadow: 0 4px 20px rgba(0,0,0,0.05); position: relative; }
        .page-header { margin-bottom: 40px; border-bottom: 1px solid var(--border-color); padding-bottom: 20px; }
        .page-header h1 { margin: 0 0 10px 0; font-size: 24px; }
        .page-header p { margin: 0; color: #888; font-size: 13px; }
        .timeline-toc {
            position: fixed;
            top: 50%;
            right: 20px;
            transform: translateY(-50%);
            display: flex;
            flex-direction: column;
            align-items: center;
            z-index: 100;
            max-height: 80vh;
            overflow-y: auto;
            scrollbar-width: none;
            padding: 10px;
        }
        .timeline-toc::-webkit-scrollbar { display: none; }
        .timeline-list {
            list-style: none;
            padding: 0;
            margin: 0;
            position: relative;
            display: flex;
            flex-direction: column;
            align-items: center;
            gap: 12px;
        }
        .timeline-list::before {
            content: '';
            position: absolute;
            top: 0;
            bottom: 0;
            left: 50%;
            width: 2px;
            background-color: var(--timeline-line);
            transform: translateX(-50%);
            z-index: -1;
            border-radius: 2px;
        }
        .timeline-item { position: relative; }
        .timeline-dot {
            display: block;
            width: 10px;
            height: 10px;
            border-radius: 50%;
            background-color: var(--card-bg);
            border: 2px solid var(--timeline-dot-default);
            transition: all 0.2s ease;
            position: relative;
        }
        .timeline-dot.user-dot {
            background-color: var(--timeline-dot-active);
            border-color: var(--timeline-dot-active);
            width: 12px;
            height: 12px;
        }
        .timeline-dot.ai-dot {
            border-color: var(--timeline-dot-default);
        }
        .timeline-dot.system-dot {
            border-color: #795548;
            background-color: #795548;
        }
        .timeline-dot:hover {
            transform: scale(1.4);
            border-color: var(--accent-color);
            background-color: var(--accent-color);
        }
        .timeline-tooltip {
            position: absolute;
            right: 25px;
            top: 50%;
            transform: translateY(-50%);
            background-color: var(--accent-color);
            color: #fff;
            padding: 4px 8px;
            border-radius: 4px;
            font-size: 12px;
            white-space: nowrap;
            opacity: 0;
            pointer-events: none;
            transition: opacity 0.2s, transform 0.2s;
            max-width: 200px;
            overflow: hidden;
            text-overflow: ellipsis;
            box-shadow: 0 2px 8px rgba(0,0,0,0.15);
        }
        .timeline-dot:hover .timeline-tooltip {
            opacity: 1;
            transform: translateY(-50%) translateX(-5px);
        }
        .message-wrapper { display: flex; flex-direction: column; margin-bottom: 30px; scroll-margin-top: 60px; max-width: 100%; }
        .align-right { align-items: flex-end; }
        .align-left { align-items: flex-start; }
        .header { display: flex; align-items: center; gap: 10px; margin-bottom: 6px; font-size: 12px; color: #888; }
        .user-header { flex-direction: row; }
        .ai-header { flex-direction: row; align-items: flex-start; }
        .avatar { width: 32px; height: 32px; border-radius: 6px; object-fit: cover; background-color: #eee; flex-shrink: 0; }
        .ai-meta { display: flex; flex-direction: column; line-height: 1.3; }
        .ai-name-row { display: flex; align-items: center; gap: 5px; }
        .voice-tag { opacity: 0.8; font-size: 11px; }
        .message-body { padding: 12px 16px; border-radius: 12px; word-break: break-word; overflow-wrap: break-word; max-width: 100%; }
        .user-body { background-color: var(--user-bg); border-bottom-right-radius: 2px; color: var(--text-color); max-width: 90%; }
        .ai-body { background-color: var(--ai-bg); border: 1px solid var(--border-color); border-top-left-radius: 2px; width: 100%; box-sizing: border-box; }
        .system-body { background-color: #fff3e0; color: #5d4037; border: 1px dashed #d7ccc8; width: 100%; text-align: center; }
        .tool-calls-wrapper { width: 100%; margin-bottom: 8px; display: flex; flex-direction: column; gap: 4px; }
        .tool-call-box { background-color: var(--bg-color); border: 1px solid var(--border-color); border-radius: 6px; padding: 6px 10px; font-size: 12px; color: #666; display: flex; align-items: center; gap: 8px; }
        .tool-name { font-weight: bold; }
        .tool-result { opacity: 0.7; font-family: monospace; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        img { max-width: 100%; border-radius: 8px; margin: 5px 0; }
        pre { background-color: #2d2d2d; color: #f8f8f2; padding: 1em; border-radius: 8px; overflow-x: auto; font-family: monospace; }
        blockquote { border-left: 4px solid #ccc; padding-left: 1em; margin: 1em 0; color: #666; background: rgba(0,0,0,0.03); }
        @media (max-width: 768px) {
          .timeline-toc { display: none; }
          .main-container { padding: 20px; width: 100%; box-sizing: border-box; border-radius: 0; box-shadow: none; background-color: transparent; }
          .message-body { max-width: 100%; }
          .user-body { max-width: 95%; }
          body { padding: 0; }
        }
      </style>
    `;

    return `
      <!DOCTYPE html>
      <html lang="zh-CN">
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>聊天记录: ${CODE.value} (${timestamp})</title>
        ${cssStyles}
      </head>
      <body>
        <nav class="timeline-toc">
            <ul class="timeline-list">
                ${tocContent}
            </ul>
        </nav>
        <div class="main-container">
            <header class="page-header">
                <h1>${CODE.value}</h1>
                <p>模型: ${modelMap.value[model.value] || 'N/A'} &bull; 导出时间: ${timestamp}</p>
            </header>
            <div class="chat-container">
                ${bodyContent}
            </div>
        </div>
      </body>
      </html>
    `;
  };

  try {
    await ElMessageBox({
      title: '保存为 HTML',
      message: () => h('div', null, [
        renderFilenamePromptTitleRow({
          text: '文件名',
          isAutoNaming,
          onClick: handleManualAutoNaming
        }),
        h(ElInput, {
          modelValue: inputValue.value,
          'onUpdate:modelValue': (val) => { inputValue.value = val; },
          placeholder: '文件名',
          ref: (elInputInstance) => {
            if (elInputInstance) {
              setTimeout(() => elInputInstance.focus(), 100);
            }
          },
          onKeydown: (event) => { if (event.key === 'Enter') { event.preventDefault(); document.querySelector('.filename-prompt-dialog .el-message-box__btns .el-button--primary')?.click(); } }
        },
          { append: () => h('div', { class: 'input-suffix-display' }, '.html') })]),
      showCancelButton: true, confirmButtonText: '保存', cancelButtonText: '取消', customClass: 'filename-prompt-dialog',
      beforeClose: async (action, instance, done) => {
        if (action === 'confirm') {
          let finalBasename = inputValue.value.trim();
          if (!finalBasename) { showDismissibleMessage.error('文件名不能为空'); return; }
          if (finalBasename.toLowerCase().endsWith('.html')) finalBasename = finalBasename.slice(0, -5);
          const finalFilename = finalBasename + '.html';
          instance.confirmButtonLoading = true;
          try {
            const htmlContent = await generateHtmlContent();
            await window.api.saveFile({ title: '保存为 HTML', defaultPath: finalFilename, buttonLabel: '保存', filters: [{ name: 'HTML 文件', extensions: ['html'] }, { name: '所有文件', extensions: ['*'] }], fileContent: htmlContent });
            showDismissibleMessage.success('HTML 文件已成功导出！');
            done();
          } catch (error) {
            if (!error.message.includes('User cancelled') && !error.message.includes('用户取消')) { console.error('保存 HTML 失败:', error); showDismissibleMessage.error(`保存失败: ${error.message}`); }
            done();
          } finally { instance.confirmButtonLoading = false; }
        } else { done(); }
      }
    });
  } catch (error) { if (error !== 'cancel' && error !== 'close') console.error('MessageBox error:', error); }
};

const saveSessionAsJson = async () => {
  const defaultBasename = defaultConversationName.value || buildConversationTimestampedBasename(CODE.value || 'AI', { force: false, includeCode: false });
  const inputValue = ref(defaultBasename);
  const isAutoNaming = ref(false);
  const projectsData = await loadProjectsForScope('local');
  const originalProjectId = findProjectIdByConversation(projectsData, currentConversationStorage.value?.conversationId);
  const selectedProjectId = ref(originalProjectId || findProjectIdByFilename(projectsData, defaultBasename));
  const handleManualAutoNaming = createManualAutoNamingHandler({
    inputValue,
    isAutoNaming,
    uniqueDirPath: currentConfig.value?.webdav?.localChatPath || '',
    fallbackBasename: defaultBasename
  });
  try {
    await ElMessageBox({
      title: '保存到本地',
      message: () => h('div', null, [
        renderFilenamePromptTitleRow({
          text: '会话名称',
          isAutoNaming,
          onClick: handleManualAutoNaming
        }),
        h(ElInput, {
          modelValue: inputValue.value,
          'onUpdate:modelValue': (val) => { inputValue.value = val; },
          placeholder: '会话名称',
          ref: (elInputInstance) => {
            if (elInputInstance) {
              setTimeout(() => elInputInstance.focus(), 100);
            }
          },
          onKeydown: (event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              document.querySelector('.filename-prompt-dialog .el-message-box__btns .el-button--primary')?.click();
            }
          }
        }),
        renderProjectSelectRow({ projects: projectsData.projects, selectedProjectId })]),
      showCancelButton: true, confirmButtonText: '保存', cancelButtonText: '取消', customClass: 'filename-prompt-dialog',
      beforeClose: async (action, instance, done) => {
        if (action === 'confirm') {
          let finalBasename = inputValue.value.trim();
          if (!finalBasename) { showDismissibleMessage.error('会话名称不能为空'); return; }
          if (finalBasename.toLowerCase().endsWith('.json')) finalBasename = finalBasename.slice(0, -5);
          instance.confirmButtonLoading = true;
          try {
            const localChatPath = currentConfig.value.webdav?.localChatPath;
            const sessionData = getSessionDataAsObject({ title: finalBasename, includeLegacyHistory: !localChatPath });

            if (localChatPath) {
              const projectName = projectsData.projects.find((p) => p.id === selectedProjectId.value)?.name || '';
              if (currentConversationStorage.value?.conversationId) {
                if (!ensureLocalConversationWriteAccess(true)) return;
                const storage = currentConversationStorage.value;
                const projectChanged = selectedProjectId.value !== originalProjectId;
                await renameOwnedConversation({dirPath: storage.dirPath || localChatPath, conversationId: storage.conversationId,
                  ...(finalBasename !== storage.title ? {title: finalBasename} : {}),
                  ...(projectChanged ? {projectId: selectedProjectId.value} : {})});
                await executeAutoSaveRequest({ reason: 'manual-save', force: true, version: ++sessionMutationVersion });
              } else {
                const created = await window.api.createConversation({
                  dirPath: localChatPath,
                  title: finalBasename,
                  sessionData,
                  projectId: selectedProjectId.value,
                  projectName
                });
                currentConversationStorage.value = {
                  format: 'sqlite',
                  conversationId: created.descriptor.conversationId,
                  dbFile: created.descriptor.dbFile,
                  title: created.descriptor.title,
                  revision: Number(created.descriptor.revision) || 0,
                  dirPath: localChatPath,
                  storageMode: 'local'
                };
                defaultConversationName.value = created.descriptor.title;
                await acquireCurrentConversationLease();
              }
            } else {
              // Compatibility export only: the managed conversation store is SQLite.
              const jsonString = JSON.stringify(sessionData, null, 2);
              await window.api.saveFile({
                title: '导出旧版 JSON 会话',
                defaultPath: finalBasename + '.json',
                buttonLabel: '导出',
                filters: [{ name: 'JSON 文件', extensions: ['json'] }, { name: '所有文件', extensions: ['*'] }],
                fileContent: jsonString
              });
              defaultConversationName.value = finalBasename;
            }
            temporaryConversation.value = false;
            showDismissibleMessage.success('会话已成功保存！');
            done();
          } catch (error) {
            if (!error.message.includes('canceled by the user') && !error.message.includes('用户取消')) {
              console.error('保存会话失败:', error);
              showDismissibleMessage.error(`保存失败: ${error.message}`);
            }
            done();
          } finally { instance.confirmButtonLoading = false; }
        } else { done(); }
      }
    });
  } catch (error) { if (error !== 'cancel' && error !== 'close') console.error('MessageBox error:', error); }
};

// 重命名只更新逻辑 title；随机数据库文件名永不随标题变化。
const handleRenameSession = async () => {
  if (autoCloseOnBlur.value) handleTogglePin();

  const localPath = currentConfig.value.webdav?.localChatPath;
  const storage = currentConversationStorage.value;
  if (!localPath) {
    showDismissibleMessage.error('请先在设置中配置本地对话路径');
    return;
  }
  if (!storage?.conversationId) {
    showDismissibleMessage.warning('当前对话尚未保存，无法重命名');
    return;
  }
  if (!ensureLocalConversationWriteAccess(true)) return;

  const oldTitle = defaultConversationName.value || storage.title || '';
  const inputValue = ref(oldTitle);
  const isAutoNaming = ref(false);
  const handleManualAutoNaming = createManualAutoNamingHandler({
    inputValue,
    uniqueDirPath: '',
    isAutoNaming,
    fallbackBasename: oldTitle
  });
  const projectsData = await loadProjectsForScope('local');
  const originalProjectId = (projectsData.projects || []).find((project) =>
    (project.conversationIds || []).includes(storage.conversationId)
  )?.id || '';
  const selectedProjectId = ref(originalProjectId);

  try {
    await ElMessageBox({
      title: '重命名对话',
      message: () => h('div', null, [
        renderFilenamePromptTitleRow({ text: '会话名称', isAutoNaming, onClick: handleManualAutoNaming }),
        h(ElInput, {
          modelValue: inputValue.value,
          'onUpdate:modelValue': (val) => { inputValue.value = val; },
          placeholder: '会话名称',
          ref: (instance) => { if (instance) setTimeout(() => instance.focus(), 100); },
          onKeydown: (event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              document.querySelector('.filename-prompt-dialog .el-message-box__btns .el-button--primary')?.click();
            }
          }
        }),
        renderProjectSelectRow({ projects: projectsData.projects, selectedProjectId })
      ]),
      showCancelButton: true,
      confirmButtonText: '确认',
      cancelButtonText: '取消',
      customClass: 'filename-prompt-dialog',
      beforeClose: async (action, instance, done) => {
        if (action !== 'confirm') return done();
        const nextTitle = String(inputValue.value || '').trim();
        if (!nextTitle) {
          showDismissibleMessage.error('名称不能为空');
          return;
        }
        instance.confirmButtonLoading = true;
        try {
          const projectChanged = selectedProjectId.value !== originalProjectId;
          if (nextTitle !== oldTitle || projectChanged) {
            const liveStorage = currentConversationStorage.value || storage;
            await renameOwnedConversation({
              dirPath: liveStorage.dirPath || localPath,
              conversationId: liveStorage.conversationId,
              ...(nextTitle !== oldTitle ? {title: nextTitle} : {}),
              ...(projectChanged ? {projectId: selectedProjectId.value} : {})
            });
          }
          showDismissibleMessage.success('会话名称已更新');
          done();
        } catch (error) {
          showDismissibleMessage.error(`操作失败: ${error.message}`);
        } finally {
          instance.confirmButtonLoading = false;
        }
      }
    });
  } catch (error) {
    if (error !== 'cancel' && error !== 'close') showDismissibleMessage.error(`操作失败: ${error.message}`);
  }
};

const saveSessionAsImage = async () => {
  const now = new Date();
  const fileTimestamp = `${String(now.getFullYear()).slice(-2)}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(now.getSeconds()).padStart(2, '0')}`;
  const defaultBasename = defaultConversationName.value || `${CODE.value || 'AI'}-${fileTimestamp}`;
  const inputValue = ref(defaultBasename);
  const isAutoNaming = ref(false);
  const handleManualAutoNaming = createManualAutoNamingHandler({
    inputValue,
    uniqueDirPath: currentConfig.value?.webdav?.localChatPath || '',
    isAutoNaming,
    fallbackBasename: defaultBasename
  });

  try {
    await ElMessageBox({
      title: '保存为图片',
      message: () => h('div', null, [
        renderFilenamePromptTitleRow({
          text: '文件名',
          isAutoNaming,
          onClick: handleManualAutoNaming
        }),
        h(ElInput, {
          modelValue: inputValue.value,
          'onUpdate:modelValue': (val) => { inputValue.value = val; },
          placeholder: '文件名',
          ref: (elInputInstance) => {
            if (elInputInstance) {
              setTimeout(() => elInputInstance.focus(), 100);
            }
          },
          onKeydown: (event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              document.querySelector('.filename-prompt-dialog .el-message-box__btns .el-button--primary')?.click();
            }
          }
        },
          { append: () => h('div', { class: 'input-suffix-display' }, '.png') })]),
      showCancelButton: true, confirmButtonText: '保存', cancelButtonText: '取消', customClass: 'filename-prompt-dialog',
      beforeClose: async (action, instance, done) => {
        if (action === 'confirm') {
          let finalBasename = inputValue.value.trim();
          if (!finalBasename) { showDismissibleMessage.error('文件名不能为空'); return; }
          const finalFilename = finalBasename + '.png';
          instance.confirmButtonLoading = true;

          // 还原最开始的消息提示，不作更改
          const loadingMsg = ElMessage.info({ message: '正在生成长图，请稍候...', duration: 0 });

          const chunkCanvases = [];
          let renderWrapper;
          let finalCanvas;
          try {
            const chatMain = chatContainerRef.value.$el;

            const html2canvas = await loadHtml2Canvas();
            const MessageComponent = (await import('./components/ChatMessage.vue')).default;
            const messageEntries = renderedChatMessages.value.filter(({message}) => message.role !== 'system');

            const computedStyle = getComputedStyle(document.documentElement);
            const isDarkScreenshot = document.documentElement.classList.contains('dark');
            let themeBgColor = computedStyle.getPropertyValue('--el-bg-color').trim();
            if (!themeBgColor || themeBgColor === 'transparent' || themeBgColor === 'rgba(0, 0, 0, 0)') {
              themeBgColor = isDarkScreenshot ? '#212121' : '#FFFFFD';
            }

            const exportBubbleBg = isDarkScreenshot ? '#23262D' : '#FFFFFF';
            const exportBubbleBorder = isDarkScreenshot ? 'rgba(255, 255, 255, 0.10)' : 'rgba(220, 210, 194, 0.92)';
            const exportTextColor = isDarkScreenshot ? '#F5F7FA' : '#2B2620';
            const exportSubTextColor = isDarkScreenshot ? '#AAB2BF' : '#7A6B5B';
            const exportCodeBg = isDarkScreenshot ? '#1B1D23' : '#F6F1E8';
            const exportCodeBorder = isDarkScreenshot ? 'rgba(255, 255, 255, 0.08)' : 'rgba(214, 203, 186, 0.92)';
            const exportThinkingBg = isDarkScreenshot ? '#1F232B' : '#F4EEE4';

            const targetWidth = Math.max(chatMain.clientWidth, 800);
            const exportScale = Math.min(1.5, Math.max(1, Number(window.devicePixelRatio) || 1));

            // 1. 创建离线渲染容器
            renderWrapper = document.createElement('div');
            renderWrapper.style.cssText = `
              position: absolute; top: -10000px; left: 0;
              width: ${targetWidth}px;
              padding: 0 10px; /* 模拟原容器边距 */
              box-sizing: border-box;
              background: transparent;
              z-index: -9999;
            `;
            chatMain.appendChild(renderWrapper);

            // ================== 分组分块渲染 ==================
            const CHUNK_SIZE = 10;

            for (let i = 0; i < messageEntries.length; i += CHUNK_SIZE) {
              const batch = messageEntries.slice(i, i + CHUNK_SIZE);
              const source = document.createElement('div');
              renderWrapper.appendChild(source);
              const sourceTree = h('div', batch.map(({message, index}) => h(MessageComponent, {
                key: message.id, message, index, isAutoApprove: true, isDarkMode: isDarkScreenshot,
                userAvatar: UserAvart.value, userNickname: userNickname.value, aiAvatar: AIAvart.value,
              })));
              sourceTree.appContext = conversationAppContext;
              let chunkNodes;
              try {
                render(sourceTree, source);
                await nextTick();
                chunkNodes = Array.from(source.querySelectorAll('.chat-message')).map(node => node.cloneNode(true));
              } finally {
                render(null, source);
                source.remove();
              }
              if (chunkNodes.length !== batch.length) throw new Error('部分消息无法渲染为长图，请改用文本导出');
              const chunkContainer = document.createElement('div');
              chunkContainer.style.display = 'flex';
              chunkContainer.style.flexDirection = 'column';

              chunkContainer.style.background = exportBubbleBg;
              chunkContainer.style.borderRadius = '18px';
              chunkContainer.style.padding = '4px';
              chunkContainer.style.boxSizing = 'border-box';
              chunkContainer.style.gap = '10px';


              const chunkImages = [];

              for (const clone of chunkNodes) {
                clone.classList.add('screenshot-export');
                clone.style.setProperty('--screenshot-export-bubble-bg', exportBubbleBg);
                clone.style.setProperty('--screenshot-export-bubble-border', exportBubbleBorder);
                clone.style.setProperty('--screenshot-export-text', exportTextColor);
                clone.style.setProperty('--screenshot-export-sub-text', exportSubTextColor);
                clone.style.setProperty('--screenshot-export-code-bg', exportCodeBg);
                clone.style.setProperty('--screenshot-export-code-border', exportCodeBorder);
                clone.style.setProperty('--screenshot-export-thinking-bg', exportThinkingBg);
                clone.querySelectorAll('*').forEach((element) => {
                  element.style.animation = 'none';
                  element.style.transition = 'none';
                  element.style.backdropFilter = 'none';
                  element.style.webkitBackdropFilter = 'none';
                  element.style.filter = 'none';
                  element.style.backgroundImage = 'none';
                  element.style.boxShadow = 'none';
                  element.style.mixBlendMode = 'normal';
                  element.style.maskImage = 'none';
                  element.style.webkitMaskImage = 'none';
                });
                clone.querySelectorAll('.message-wrapper, .el-bubble-content-wrapper').forEach((element) => {
                  element.style.background = 'transparent';
                  element.style.border = 'none';
                  element.style.boxShadow = 'none';
                });
                clone.querySelectorAll('.el-bubble-content-wrapper .el-bubble-content').forEach((bubble) => {
                  bubble.style.background = exportBubbleBg;
                  bubble.style.backgroundImage = 'none';
                  bubble.style.border = `1px solid ${exportBubbleBorder}`;
                  bubble.style.boxShadow = 'none';
                  bubble.style.outline = 'none';
                  bubble.style.color = exportTextColor;
                });
                clone.querySelectorAll('.el-thinking .trigger, .el-thinking-popper').forEach((element) => {
                  element.style.background = exportThinkingBg;
                  element.style.backgroundImage = 'none';
                  element.style.border = `1px solid ${exportCodeBorder}`;
                  element.style.boxShadow = 'none';
                  element.style.color = exportTextColor;
                });
                clone.querySelectorAll('pre, .table-scroll-wrapper, blockquote, .markdown-mermaid .mermaid-content, .markdown-mermaid .mermaid-source-code').forEach((element) => {
                  element.style.background = exportCodeBg;
                  element.style.backgroundImage = 'none';
                  element.style.border = `1px solid ${exportCodeBorder}`;
                  element.style.boxShadow = 'none';
                  element.style.color = exportTextColor;
                });
                clone.querySelectorAll('.message-footer').forEach((footer) => footer.remove());

                // 解除 Markdown 容器高度限制，防止排版截断
                const restrictSelectors = ['.markdown-wrapper', '.elx-xmarkdown-container', 'pre', '.table-scroll-wrapper'];
                restrictSelectors.forEach(sel => {
                  clone.querySelectorAll(sel).forEach(el => {
                    el.style.display = 'block';
                    el.style.height = 'auto';
                    el.style.maxHeight = 'none';
                    el.style.overflow = 'visible';
                  });
                });

                // 强制关闭图片的懒加载机制，解决底部图片发白的问题
                const images = Array.from(clone.querySelectorAll('img'));
                images.forEach(img => {
                  img.removeAttribute('loading');
                  img.setAttribute('loading', 'eager');
                  img.decoding = 'sync';
                  const currentSrc = img.src;
                  img.src = '';
                  img.src = currentSrc;
                  chunkImages.push(img);
                });

                chunkContainer.appendChild(clone);
              }

              renderWrapper.innerHTML = '';
              renderWrapper.appendChild(chunkContainer);

              // 严格等待本组图片加载完毕
              await Promise.all(chunkImages.map(img => {
                if (img.complete && img.naturalHeight !== 0) return Promise.resolve();
                return new Promise(resolve => {
                  img.onload = resolve;
                  img.onerror = resolve;
                });
              }));

              await waitForNextPaint();

              // 生成局部碎片。降低倍率并保留 Canvas，避免 dataURL 编解码和二次 DOM 截图。
              const msgCanvas = await html2canvas(renderWrapper, {
                useCORS: true,
                allowTaint: true,
                backgroundColor: exportBubbleBg,
                scale: exportScale,
                logging: false
              });

              chunkCanvases.push(msgCanvas);
            }

            // ================== Canvas 直接拼接与背景合成 ==================
            const finalPadding = Math.round(12 * exportScale);
            const finalGap = Math.round(12 * exportScale);
            const finalRadius = Math.round(24 * exportScale);
            const chunkRadius = Math.round(18 * exportScale);
            finalCanvas = document.createElement('canvas');
            const finalWidth = Math.max(...chunkCanvases.map(canvas => canvas.width), Math.round(targetWidth * exportScale)) + finalPadding * 2;
            const finalHeight = chunkCanvases.reduce((sum, canvas) => sum + canvas.height, finalPadding * 2 + finalGap * Math.max(0, chunkCanvases.length - 1));
            finalCanvas.width = finalWidth;
            finalCanvas.height = finalHeight;
            const ctx = finalCanvas.getContext('2d');

            const fillRoundedRect = (context, x, y, width, height, radius, fillStyle) => {
              const safeRadius = Math.max(0, Math.min(radius, width / 2, height / 2));
              context.save();
              context.beginPath();
              context.moveTo(x + safeRadius, y);
              context.lineTo(x + width - safeRadius, y);
              context.quadraticCurveTo(x + width, y, x + width, y + safeRadius);
              context.lineTo(x + width, y + height - safeRadius);
              context.quadraticCurveTo(x + width, y + height, x + width - safeRadius, y + height);
              context.lineTo(x + safeRadius, y + height);
              context.quadraticCurveTo(x, y + height, x, y + height - safeRadius);
              context.lineTo(x, y + safeRadius);
              context.quadraticCurveTo(x, y, x + safeRadius, y);
              context.closePath();
              context.fillStyle = fillStyle;
              context.fill();
              context.restore();
            };

            fillRoundedRect(ctx, 0, 0, finalWidth, finalHeight, finalRadius, themeBgColor);

            let drawY = finalPadding;
            for (const canvas of chunkCanvases) {
              const drawX = Math.round((finalWidth - canvas.width) / 2);
              fillRoundedRect(ctx, drawX, drawY, canvas.width, canvas.height, chunkRadius, exportBubbleBg);
              ctx.drawImage(canvas, drawX, drawY);
              drawY += canvas.height + finalGap;
            }

            try {
              if (chatMain.contains(renderWrapper)) {
                chatMain.removeChild(renderWrapper);
              }
            } catch {
              renderWrapper.remove();
            }

            // 导出与保存：使用 toBlob，避免超大 dataURL 字符串转换拖慢主线程。
            const ia = await canvasToUint8Png(finalCanvas);

            await window.api.saveFile({
              title: '保存为图片',
              defaultPath: finalFilename,
              buttonLabel: '保存',
              filters: [{ name: 'PNG 图片', extensions: ['png'] }],
              fileContent: ia
            });

            chunkCanvases.forEach((canvas) => {
              canvas.width = 0;
              canvas.height = 0;
            });
            chunkCanvases.length = 0;
            finalCanvas.width = 0;
            finalCanvas.height = 0;

            try {
              if (chatMain.contains(renderWrapper)) {
                chatMain.removeChild(renderWrapper);
              }
            } catch {
              renderWrapper.remove();
            }
            loadingMsg.close();
            showDismissibleMessage.success('图片已成功导出！');
            done();
          } catch (error) {
            loadingMsg.close();
            if (!error.message.includes('canceled by the user') && !error.message.includes('用户取消')) {
              console.error('保存图片失败:', error);
              showDismissibleMessage.error(`保存失败: ${error.message}`);
            }
            done();
          } finally {
            renderWrapper?.remove();
            for (const canvas of chunkCanvases) canvas.width = canvas.height = 0;
            if (finalCanvas) finalCanvas.width = finalCanvas.height = 0;
            instance.confirmButtonLoading = false;
          }
        } else { done(); }
      }
    });
  } catch (error) { if (error !== 'cancel' && error !== 'close') console.error('MessageBox error:', error); }
};

const shareSession = async () => {
  try {
    const title = String(defaultConversationName.value || '会话').trim() || '会话';
    const safeName = sanitizeConversationTitlePart(title, 80) || '会话';
    const selected = await window.api.showSaveDialog({
      title: '分享会话', defaultPath: `${safeName}.db`, buttonLabel: '保存',
      filters: [{name: '会话数据库', extensions: ['db']}, {name: '所有文件', extensions: ['*']}]
    });
    if (!selected || selected.canceled || !selected.filePath) return;
    const targetPath = selected.filePath.toLowerCase().endsWith('.db') ? selected.filePath : `${selected.filePath}.db`;
    const storage = currentConversationStorage.value;
    if (storage?.conversationId) {
      if (!ensureLocalConversationWriteAccess(true)) return;
      const saved = await executeAutoSaveRequest({reason: 'share-conversation', force: true, stateOnly: false, version: ++sessionMutationVersion});
      if (!saved) throw new Error('保存当前会话失败');
      await window.api.exportConversationDatabase({dirPath: storage.dirPath, conversationId: storage.conversationId, targetPath});
    } else {
      const sessionData = getSessionDataAsObject({ title });
      await window.api.exportConversationDatabase({sessionData, targetPath});
    }
    showDismissibleMessage.success('会话数据库已保存');
  } catch (error) {
    if (!String(error?.message || '').includes('cancel')) {
      console.error('分享会话失败:', error);
      showDismissibleMessage.error(`分享失败: ${error?.message || error}`);
    }
  }
};

const handleSaveAction = async () => {
  if (autoCloseOnBlur.value) handleTogglePin();
  const isCloudEnabled = currentConfig.value.webdav?.url && currentConfig.value.webdav?.data_path;
  const saveOptions = [
    { id: 'local', group: 'save', title: '保存到本地', action: saveSessionAsJson },
    { id: 'cloud', group: 'save', title: '保存到云端', action: saveSessionToCloud, disabled: !isCloudEnabled },
    { id: 'markdown', title: 'Markdown', action: saveSessionAsMarkdown },
    { id: 'html', title: 'HTML', action: saveSessionAsHtml },
    { id: 'image', title: '图片', action: saveSessionAsImage },
    { id: 'share', title: '分享会话', action: shareSession },
    { id: 'rename', title: '重命名此会话', action: handleRenameSession, disabled: !defaultConversationName.value }
  ];
  const messageVNode = h(SaveOptions, {
    options: saveOptions,
    onChoose(option) {
      if (option.disabled) return;
      ElMessageBox.close();
      void option.action();
    }
  });
  ElMessageBox({
    title: '保存与导出',
    message: messageVNode,
    showConfirmButton: false,
    showCancelButton: false,
    customClass: 'save-options-dialog',
    showClose: true
  }).catch(() => { });
  setTimeout(() => {
    document.querySelector('.save-options-dialog .save-option-item.local')?.focus();
  }, 100);
};

const loadSession = async (jsonData) => {
  cancelConversationStartJump();
  temporaryConversation.value = jsonData?.temporaryConversation === true;
  pendingRemoteConfigPatch.value = jsonData.pendingRemoteConfigPatch && typeof jsonData.pendingRemoteConfigPatch === 'object' ? deepCloneSafe(jsonData.pendingRemoteConfigPatch) : null;
  loading.value = true;
  sessionCreatedAt.value = resolveSessionCreatedAt(jsonData) || sessionCreatedAt.value;
  isRestoringSessionSnapshot = true;
  collapsedMessages.value.clear();
  messageRefs.clear();
  focusedMessageIndex.value = null;
  taskList.value = Array.isArray(jsonData.taskList) ? normalizeTaskList(jsonData.taskList) : [];
  taskPanelVisible.value = false;
  pendingAppendBuffer.value = normalizePendingInputBuffer(jsonData.pendingAppendBuffer);
  conversationOwnerId.value = typeof jsonData.conversationOwnerId === 'string' && jsonData.conversationOwnerId.trim()
    ? jsonData.conversationOwnerId.trim()
    : '';
  ensureConversationOwnerId();
  restoreSubAgentTasksFromSession(jsonData);
  compactArchives.value = Array.isArray(jsonData.compactArchives) ? jsonData.compactArchives : [];
  if (jsonData.compactConfig && typeof jsonData.compactConfig === 'object') {
    compactConfig.value = {
      ...compactConfig.value,
      ...jsonData.compactConfig
    };
  }

  try {
    CODE.value = jsonData.CODE;
    document.title = CODE.value;
    basic_msg.value = jsonData.basic_msg;
    isInit.value = jsonData.isInit;
    autoCloseOnBlur.value = jsonData.autoCloseOnBlur;

    // New format: fullHistory is the only complete API transcript. Older files migrate once.
    const rawFullHistory = Array.isArray(jsonData.fullHistory) ? jsonData.fullHistory : [];
    const rawChatShow = Array.isArray(jsonData.chat_show) ? jsonData.chat_show : [];
    const rawHistory = Array.isArray(jsonData.history) ? jsonData.history : [];
    const hasNewFullHistory = rawFullHistory.length > 0;

    if (hasNewFullHistory) {
      replaceFullHistory(rawFullHistory);
    } else if (rawHistory.length > 0 && !rawChatShow.some((message) => message?.role === 'compaction')) {
      replaceFullHistory(rawHistory);
    } else if (rawChatShow.length > 0) {
      replaceFullHistory(projectUiToFullHistoryForLegacyMigration(rawChatShow));
    } else {
      replaceFullHistory(rawHistory);
    }

    // Preserve the existing rendered tree where available; it is a UI cache, never the API truth.
    if (rawChatShow.length > 0) {
      chat_show.value = migrateInsertStyleChatShow(rawChatShow);
    } else {
      chat_show.value = fullHistory.value
        .filter((message) => message?.role !== 'tool')
        .map((message, index) => ({
          id: messageIdCounter.value + index + 1,
          ...deepCloneSafe(message),
          timestamp: message.timestamp || new Date().toLocaleString('sv-SE')
        }));
      messageIdCounter.value += chat_show.value.length + 1;
    }
    markOutermostCanRestore();

    prompt.value = typeof jsonData.promptDraft === 'string' ? jsonData.promptDraft : '';
    fileList.value = Array.isArray(jsonData.draftFileList) ? jsonData.draftFileList : [];

    selectedVoice.value = typeof jsonData.selectedVoice === 'string'
      ? jsonData.selectedVoice
      : (jsonData.currentPromptConfig?.voice || '');
    tempReasoningEffort.value = normalizeReasoningEffort(jsonData.currentPromptConfig?.reasoning_effort);
    isAutoApproveTools.value = typeof jsonData.isAutoApproveTools === 'boolean'
      ? jsonData.isAutoApproveTools
      : true;
    sessionMcpToolOverrides.value = jsonData.sessionMcpToolOverrides && typeof jsonData.sessionMcpToolOverrides === 'object'
      ? deepCloneSafe(jsonData.sessionMcpToolOverrides)
      : {};

    const configData = await window.api.getConfig();
    currentConfig.value = configData.config;

    zoomLevel.value = resolveWindowZoomLevel(
      jsonData.currentPromptConfig?.zoom,
      currentConfig.value.prompts?.[CODE.value]?.zoom,
      currentConfig.value.zoom,
      1
    );
    if (window.api && typeof window.api.setZoomFactor === 'function') window.api.setZoomFactor(zoomLevel.value);

    if (currentConfig.value.isDarkMode) { document.documentElement.classList.add('dark'); }
    else { document.documentElement.classList.remove('dark'); }

    const currentPromptConfigFromLoad = jsonData.currentPromptConfig || currentConfig.value.prompts[CODE.value] || {};
    sourcePromptConfig.value = { ...currentPromptConfigFromLoad };
    if (currentPromptConfigFromLoad.icon) {
      AIAvart.value = currentPromptConfigFromLoad.icon;
      favicon.value = currentPromptConfigFromLoad.icon;
    } else {
      AIAvart.value = defaultAiAvatarUrl;
      favicon.value = defaultAiAvatarUrl;
    }

    updateModelListAndMap(currentConfig.value);

    let restoredModel = '';
    if (jsonData.model && modelMap.value[jsonData.model]) restoredModel = jsonData.model;
    else if (jsonData.currentPromptConfig?.model && modelMap.value[jsonData.currentPromptConfig.model]) restoredModel = jsonData.currentPromptConfig.model;
    else {
      const currentPromptConfig = currentConfig.value.prompts[CODE.value];
      restoredModel = (currentPromptConfig?.model && modelMap.value[currentPromptConfig.model]) ? currentPromptConfig.model : (modelList.value[0]?.value || '');
    }
    model.value = restoredModel;

    if (jsonData.activeSkillIds && Array.isArray(jsonData.activeSkillIds)) {
      applyNormalizedSkillSelection(jsonData.activeSkillIds);
    } else {
      sessionSkillIds.value = [];
      tempSessionSkillIds.value = [];
    }

    if (chat_show.value && chat_show.value.length > 0) {
      chat_show.value.forEach(msg => { if (msg.id === undefined) msg.id = messageIdCounter.value++; });
      const maxId = Math.max(...chat_show.value.map(m => m.id || 0));
      messageIdCounter.value = maxId + 1;
    }
    // Preserve historical model labels from adjacent assistant bubbles without rebuilding the UI cache.
    inheritMissingAssistantDisplayNames();

    restoreConversationSystemPrompt(currentConfig.value.prompts[CODE.value]?.prompt);

    if (model.value) {
      currentProviderID.value = model.value.split("|")[0];
      const provider = currentConfig.value.providers[currentProviderID.value];
      base_url.value = provider?.url;
      api_key.value = provider?.api_key;
    } else {
      showDismissibleMessage.error("没有可用的模型。请检查您的服务商配置。");
      loading.value = false;
      syncAutoCloseOnBlurListener();
      return;
    }

    loading.value = false;
    syncAutoCloseOnBlurListener();
    await nextTick();
    scrollToBottom();

    // Deferred and bounded: recover only a missing latest user bubble after the UI is visible.
    // It never runs in auto-save, serialization, or close paths.
    scheduleLatestTailUserBubbleRecovery();


    let mcpServersToLoad = [];
    if (jsonData.activeMcpServerIds && Array.isArray(jsonData.activeMcpServerIds)) {
      mcpServersToLoad = jsonData.activeMcpServerIds;
    } else {
      mcpServersToLoad = jsonData.currentPromptConfig?.defaultMcpServers || [];
    }

    if (sessionSkillIds.value.length > 0 && currentConfig.value.mcpServers) {
      const builtinIds = Object.entries(currentConfig.value.mcpServers)
        .filter(([, server]) => server.type === 'builtin')
        .map(([id]) => id);
      mcpServersToLoad = [...new Set([...mcpServersToLoad, ...builtinIds])];
    }

    const validMcpServerIds = mcpServersToLoad.filter(id =>
      currentConfig.value.mcpServers && currentConfig.value.mcpServers[id]
    );

    if (validMcpServerIds.length > 0) {
      sessionMcpServerIds.value = [...validMcpServerIds];
      tempSessionMcpServerIds.value = [...validMcpServerIds];
      requestApplyMcpTools(false, 'config-or-session-sync');
    } else {
      sessionMcpServerIds.value = [];
      tempSessionMcpServerIds.value = [];
      requestApplyMcpTools(false, 'config-or-session-sync');
    }

  } catch (error) {
    console.error("加载会话失败:", error);
    showDismissibleMessage.error(`加载会话失败: ${error.message}`);
    loading.value = false;
    syncAutoCloseOnBlurListener();
  } finally {
    isRestoringSessionSnapshot = false;
    if (pendingAppendBuffer.value.length > 0) {
      nextTick(() => { flushAppendBuffer(); });
    }
  }
};


const checkAndLoadSessionFromFile = async (file) => {
  if (file && file.name.toLowerCase().endsWith('.json')) {
    try {
      const fileContent = await file.text();
      const jsonData = JSON.parse(fileContent);
      if (jsonData && jsonData.anywhere_history === true) {
        defaultConversationName.value = file.name.replace(/\.json$/i, '');
        await loadSession(jsonData);
        return true;
      }
    } catch (e) { console.warn("一个JSON文件被检测到，但它不是一个有效的会话文件:", e.message); }
  }
  return false;
};

const validateDraftFileBeforeAppend = async ({ name = '', url = '' } = {}) => {
  const fileName = typeof name === 'string' ? name.trim() : '';
  const fileUrl = typeof url === 'string' ? url : '';

  if (!fileName || !fileUrl) {
    throw new Error(`读取文件 ${fileName || 'unknown'} 失败：无可用的文件数据`);
  }

  await window.api.parseFileObject({
    name: fileName,
    url: fileUrl
  });
};

const fileOperationsEnabled = () => (
  sessionMcpServerIds.value.includes('builtin_filesystem') &&
  currentConfig.value?.mcpServers?.builtin_filesystem?.type === 'builtin' &&
  currentConfig.value.mcpServers.builtin_filesystem.isActive === true
);

const appendPathOnlyDraft = (name, path, size, uid) => {
  if (!fileOperationsEnabled() || !localAttachmentPath(path)) return false;
  fileList.value.push({ uid, name, path, size, type: 'application/octet-stream', pathOnly: true });
  return true;
};

const file2fileList = async (file, idx, sourcePath = '') => {
  const path = localAttachmentPath(sourcePath || (file instanceof Blob ? window.api.getDroppedFilePath?.(file) : file?.path));
  const isSessionFile = await checkAndLoadSessionFromFile(file);
  if (isSessionFile) { chatInputRef.value?.focus({ cursor: 'end' }); return; }
  if (!window.api.isFileTypeSupported(file.name) && appendPathOnlyDraft(file.name, path, file.size, idx)) return;

  if (!window.api.isFileTypeSupported(file.name)) {
    const errorMsg = `不支持的文件类型: ${file.name}`;
    showDismissibleMessage.warning(errorMsg);
    throw new Error(errorMsg);
  }

  const mimeType = file.type || 'application/octet-stream';
  const appendDraftFile = async (fileUrl) => {
    const draftFiles = fileList.value;
    const attachment = await prepareDraftImageAttachment({
      uid: idx, name: file.name, originalName: file.name, size: file.size, type: mimeType, url: fileUrl, path
    });
    try {
      await validateDraftFileBeforeAppend({ name: attachment.name, url: attachment.url });
    } catch (error) {
      if (isClosingWindow.value || fileList.value !== draftFiles) return;
      if (error?.message?.includes('不支持的文件类型') && appendPathOnlyDraft(attachment.name, path, file.size, idx)) return;
      throw error;
    }
    if (isClosingWindow.value || fileList.value !== draftFiles) return;
    fileList.value.push(attachment);
    if (attachment.animationFlattened) showDismissibleMessage.info('图片已压缩为静态预览，动画不包含在发送内容中');
  };

  const normalizedBase64 =
    typeof file?.base64 === 'string' && file.base64
      ? file.base64
      : typeof file?.buffer === 'string' && file.buffer
        ? file.buffer
        : '';

  if (normalizedBase64) {
    await appendDraftFile(`data:${mimeType};base64,${normalizedBase64}`);
    return;
  }

  if (typeof file?.url === 'string' && file.url.startsWith('data:')) {
    await appendDraftFile(file.url);
    return;
  }

  if (file instanceof Blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = async (e) => {
        try {
          await appendDraftFile(e.target.result);
          resolve();
        } catch (error) {
          if (error?.message?.includes('不支持的文件类型')) {
            showDismissibleMessage.warning(error.message);
          } else {
            showDismissibleMessage.error(`处理文件 ${file.name} 失败: ${error.message}`);
          }
          reject(error);
        }
      };
      reader.onerror = () => {
        const errorMsg = `读取文件 ${file.name} 失败`;
        showDismissibleMessage.error(errorMsg);
        reject(new Error(errorMsg));
      }
      reader.readAsDataURL(file);
    });
  }

  if (file?.__type === 'File' && typeof file?.buffer === 'string' && file.buffer) {
    await appendDraftFile(`data:${mimeType};base64,${file.buffer}`);
    return;
  }

  const errorMsg = `读取文件 ${file?.name || 'unknown'} 失败：无可用的 Blob 或 Base64 数据`;
  showDismissibleMessage.error(errorMsg);
  throw new Error(errorMsg);
};

const processFilePath = async (filePath) => {
  if (!filePath || typeof filePath !== 'string') {
    const error = new Error('无效的文件路径');
    showDismissibleMessage.error(error.message);
    throw error;
  }
  try {
    const probe = await window.api.probeFilePathSupport?.(filePath);
    if (probe?.supported === false) {
      const fileName = filePath.split(/[/\\]/).pop() || filePath;
      if (['unsupported_extension', 'binary_probe_rejected'].includes(probe.reason) &&
          appendPathOnlyDraft(fileName, filePath, probe.size, fileList.value.length + 1)) return;
      const error = new Error(`不支持的文件类型: ${fileName}`);
      showDismissibleMessage.warning(error.message);
      throw error;
    }

    const fileObject = await window.api.handleFilePath(filePath);
    if (!fileObject) {
      const error = new Error('无法读取或访问该文件，请检查路径和权限');
      showDismissibleMessage.error(error.message);
      throw error;
    }
    await file2fileList(fileObject, fileList.value.length + 1);
    return fileObject;
  } catch (error) {
    console.error('调用 handleFilePath 时发生意外错误:', error);
    const normalizedError = error instanceof Error ? error : new Error(error?.message || '处理文件路径时发生未知错误');
    const shouldSkipDuplicateToast =
      normalizedError.message.includes('不支持的文件类型') ||
      normalizedError.message.includes('无法读取或访问该文件，请检查路径和权限');
    if (!shouldSkipDuplicateToast) {
      showDismissibleMessage.error(normalizedError.message);
    }
    throw normalizedError;
  }
};

const sendFile = async () => {
  const historyParts = [];
  const uiParts = [];
  const attachmentMeta = [];
  const addCard = (part, file) => {
    uiParts.push(part);
    attachmentMeta.push({ name: String(file.originalName || file.name || '').split(/[/\\]/).pop(), size: file.size });
  };
  const includePaths = fileOperationsEnabled();
  if (!includePaths && fileList.value.some(file => file.pathOnly)) {
    showDismissibleMessage.warning('请先开启 File Operations，或移除仅路径附件后再发送。');
    return null;
  }
  for (const currentFile of fileList.value) {
    const pathPart = includePaths ? attachmentPathPart(currentFile, true) : null;
    if (currentFile.pathOnly) {
      if (!pathPart) {
        showDismissibleMessage.warning('附件路径无效，请重新添加文件。');
        return null;
      }
      historyParts.push(pathPart);
      addCard(attachmentPathPart(currentFile, false), currentFile);
      continue;
    }
    try {
      const processedContent = await window.api.parseFileObject({
        name: currentFile.name,
        url: currentFile.url
      });
      if (processedContent) {
        historyParts.push(processedContent);
        if (pathPart) historyParts.push(pathPart);
        addCard(processedContent, currentFile);
      }
    } catch (error) {
      if (pathPart && error?.message?.includes('不支持的文件类型')) {
        historyParts.push(pathPart);
        addCard(attachmentPathPart(currentFile, false), currentFile);
      } else {
        showDismissibleMessage.error(`处理文件 ${currentFile.name} 失败: ${error.message}`);
      }
    }
  }
  // A path-only draft must not be consumed if File Operations was disabled during preparation.
  if (includePaths && !fileOperationsEnabled()) {
    showDismissibleMessage.warning('File Operations 状态已变化，请重新发送。');
    return null;
  }
  fileList.value = [];
  return { historyParts, uiParts, attachmentMeta };
};

const buildAgentToolContentList = async ({ text, filePaths, source = 'agent_tool' } = {}) => {
  const normalizedText = typeof text === 'string' ? text.trim() : '';
  const normalizedPaths = Array.isArray(filePaths)
    ? filePaths.filter((item) => typeof item === 'string' && item.trim())
    : [];

  const contentList = [];
  if (normalizedText) {
    contentList.push({ type: 'text', text: normalizedText });
  }

  let fileContentList = [];
  if (normalizedPaths.length > 0) {
    try {
      fileContentList = await window.api.sendfileDirect(normalizedPaths.map((path) => ({ path })));
    } catch (error) {
      throw new Error(`Failed to attach files. ${error?.message || 'unknown error'}`);
    }
  }

  if (normalizedPaths.length && (!Array.isArray(fileContentList) || fileContentList.length !== normalizedPaths.length)) {
    throw new Error('One or more attachments could not be prepared. The message was not sent.');
  }
  if (Array.isArray(fileContentList) && fileContentList.length > 0) {
    contentList.push(...fileContentList);
  }

  return {
    normalizedText,
    normalizedPaths,
    attachedFiles: Array.isArray(fileContentList) ? fileContentList : [],
    contentList
  };
};

const AGENT_MESSAGE_QUEUED = 'Message accepted into the target conversation buffer. It will be included at the next safe model request boundary, or start a turn when idle. Do not resend it. Remote control remains unchanged.';

const isAgentMessageBusy = () => loading.value || isPreparingSend.value || compacting.value || isMcpLoading.value || Boolean(activeAssistantTurnMeta) || isFlushingAppendBuffer || scheduledTaskQueueSaving > 0 || pendingAppendBuffer.value.length > 0 || Boolean(currentTaskConfig.value);

const queueAgentToolMessage = async (message) => {
  const item = { kind: 'agent', ...message, preview: message.text || `[${message.filePaths.length} files]` };
  const conversationId = currentConversationStorage.value?.conversationId;
  scheduledTaskQueueSaving++;
  pendingAppendBuffer.value.push(item);
  syncAutoCloseOnBlurListener();
  try {
    if (conversationId) {
      const saved = await executeAutoSaveRequest({ reason: 'agent-message-buffered', force: true, stateOnly: true, version: ++sessionMutationVersion });
      if (saved !== true || isClosingWindow.value || currentConversationStorage.value?.conversationId !== conversationId) throw new Error('agent_message_queue_save_failed');
    } else {
      scheduleAutoSave({ reason: 'agent-message-buffered', immediate: true });
    }
    return AGENT_MESSAGE_QUEUED;
  } catch (error) {
    const index = pendingAppendBuffer.value.indexOf(item);
    if (index >= 0) pendingAppendBuffer.value.splice(index, 1);
    scheduleAutoSave({ reason: 'agent-message-admission-failed', immediate: true, force: Boolean(conversationId), stateOnly: true });
    throw error;
  } finally {
    scheduledTaskQueueSaving--;
    syncAutoCloseOnBlurListener();
    nextTick(() => { flushAppendBuffer(); });
  }
};

const appendAgentToolContent = (contentList) => {
  if (isClosingWindow.value || !ensureConversationWriteAccess(false)) {
    throw new Error('The target conversation is closing, read-only, or its write lease is unavailable.');
  }
  if (!contentList.length) throw new Error('No text or valid attachments were provided.');
  appendLinkedUserMessage({
    historyContent: contentList.length === 1 && contentList[0].type === 'text' ? contentList[0].text : contentList,
    uiContent: contentList,
    timestamp: new Date().toLocaleString('sv-SE')
  });
  scheduleAutoSave({ reason: 'agent-tool-message', immediate: true });
};

const sendAgentToolMessage = async ({ text, filePaths, source = 'agent_tool' } = {}) => {
  if (isClosingWindow.value || !ensureConversationWriteAccess(false)) {
    throw new Error('The target conversation is closing, read-only, or its write lease is unavailable.');
  }
  const message = {
    text: typeof text === 'string' ? text.trim() : '',
    filePaths: Array.isArray(filePaths) ? filePaths.filter((path) => typeof path === 'string' && path.trim()) : [],
    source
  };
  if (!message.text && !message.filePaths.length) throw new Error('No text or valid attachments were provided.');
  // Agent collaboration is an admitted input, not a local keyboard/control action.
  return await queueAgentToolMessage(message);
};



const isApplyMcpRunning = ref(false);

let activeApplyMcpPromise = null;
const pendingApplyMcpRequest = ref(null);

const requestApplyMcpTools = async (show_none = true, reason = 'unknown') => {
  pendingApplyMcpRequest.value = {
    show_none: show_none !== false,
    reason: typeof reason === 'string' && reason ? reason : 'unknown'
  };

  if (isModelIterationConfigLocked.value) {
    return;
  }

  if (isApplyMcpRunning.value) {
    return activeApplyMcpPromise;
  }

  isApplyMcpRunning.value = true;
  activeApplyMcpPromise = (async () => {
    try {
      while (pendingApplyMcpRequest.value) {
        const currentRequest = pendingApplyMcpRequest.value;
        pendingApplyMcpRequest.value = null;
        await applyMcpTools(currentRequest.show_none, currentRequest.reason);
      }
    } finally {
      isApplyMcpRunning.value = false;
    }
  })();
  try {
    return await activeApplyMcpPromise;
  } finally {
    activeApplyMcpPromise = null;
  }
};

const handleApplyMcpDialog = async () => {
  sessionMcpServerIds.value = [...tempSessionMcpServerIds.value];
  isMcpDialogVisible.value = false;
  await requestApplyMcpTools(true, 'dialog-apply');
};

async function applyMcpTools(show_none = true, reason = 'unknown') {
  isMcpDialogVisible.value = false;
  isMcpLoading.value = true;
  await nextTick();

  const activeServerConfigs = {};
  const serverIdsToLoad = [...sessionMcpServerIds.value];
  const effectiveToolCache = getEffectiveMcpToolCache();
  const windowSessionKey = String(window.api?.getWindowContext?.()?.senderId || 'global');

  for (const id of serverIdsToLoad) {
    if (currentConfig.value.mcpServers[id] && currentConfig.value.mcpServers[id].isActive !== false) {
      const serverConf = currentConfig.value.mcpServers[id];
      activeServerConfigs[id] = {
        transport: serverConf.type,
        command: serverConf.command,
        args: serverConf.args,
        url: serverConf.baseUrl,
        env: serverConf.env,
        headers: serverConf.headers,
        auth: serverConf.auth,
        isPersistent: serverConf.isPersistent,
        cacheMinutes: serverConf.cacheMinutes,
        currentAgentName: CODE.value || '',
        toolCacheOverride: effectiveToolCache[id] || undefined,
        timeoutSeconds: serverConf.timeoutSeconds,
      };
    }
  }

  try {
    const {
      openaiFormattedTools: newFormattedTools,
      builtinAgentListToolName: agentListToolName = '',
      promptCapabilities = [],
      successfulServerIds,
      failedServerIds
    } = await window.api.initializeMcpClient(activeServerConfigs, { sessionKey: windowSessionKey });

    openaiFormattedTools.value = newFormattedTools;
    builtinPromptCapabilities.value = promptCapabilities;
    builtinAgentListToolName.value = typeof agentListToolName === 'string' ? agentListToolName : '';

    if (!Array.isArray(successfulServerIds)) throw new Error('工具初始化失败');
    const accepted = new Set(successfulServerIds);
    sessionMcpServerIds.value = sessionMcpServerIds.value.filter(id => !serverIdsToLoad.includes(id) || accepted.has(id));
    lastAppliedMcpConfigFingerprint.value = buildSelectedMcpConfigFingerprint(successfulServerIds, currentConfig.value?.mcpServers || {});

    if (failedServerIds && failedServerIds.length > 0) {
      const failedNames = failedServerIds.map(id => currentConfig.value.mcpServers[id]?.name || id).join('、');
      showDismissibleMessage.error({
        message: `以下 MCP 服务加载失败，已自动取消勾选: ${failedNames}`,
        duration: 5000
      });
    }

    if (newFormattedTools.length > 0 && show_none) {
      showDismissibleMessage.success(`已成功启用 ${newFormattedTools.length} 个 MCP 工具`);

    } else if (serverIdsToLoad.length === 0 && show_none) {
      showDismissibleMessage.info('已清除所有 MCP 工具');
    }

  } catch (error) {
    console.error("Failed to initialize MCP tools:", error);
    showDismissibleMessage.error(`加载MCP工具失败: ${error.message}`);
    openaiFormattedTools.value = [];
    builtinAgentListToolName.value = '';
    builtinPromptCapabilities.value = [];
    sessionMcpServerIds.value = [];
    lastAppliedMcpConfigFingerprint.value = buildSelectedMcpConfigFingerprint([], currentConfig.value?.mcpServers || {});
  } finally {
    isMcpLoading.value = false;
  }
}

function clearMcpTools() {
  tempSessionMcpServerIds.value = [];
}

function selectAllMcpServers() {
  const allVisibleIds = filteredMcpServers.value.map(server => server.id);
  const selectedIdsSet = new Set(tempSessionMcpServerIds.value);
  allVisibleIds.forEach(id => selectedIdsSet.add(id));
  tempSessionMcpServerIds.value = Array.from(selectedIdsSet);
}


async function toggleMcpDialog() {
  if (!isMcpDialogVisible.value) {
    try {
      const result = await window.api.getConfig();

      if (result && result.config && result.config.mcpServers) {
        const newMcpServers = result.config.mcpServers;
        const currentLocalMcpServers = currentConfig.value.mcpServers || {};

        sessionMcpServerIds.value.forEach(activeId => {
          if (!newMcpServers[activeId] && currentLocalMcpServers[activeId]) {
            newMcpServers[activeId] = currentLocalMcpServers[activeId];
          }
        });

        currentConfig.value.mcpServers = newMcpServers;
      }
      mcpToolCache.value = await window.api.getMcpToolCache() || {};

    } catch (error) {
      console.error("Auto refresh MCP config failed:", error);
    }

    tempSessionMcpServerIds.value = [...sessionMcpServerIds.value];
  }
  isMcpDialogVisible.value = !isMcpDialogVisible.value;
}

async function toggleMcpPersistence(serverId, isPersistent) {
  if (!currentConfig.value.mcpServers[serverId]) return;

  const keyPath = `mcpServers.${serverId}.isPersistent`;
  try {
    const result = await window.api.saveSetting(keyPath, isPersistent);
    if (result && result.success) {
      currentConfig.value.mcpServers[serverId].isPersistent = isPersistent;
      showDismissibleMessage.success(`'${currentConfig.value.mcpServers[serverId].name}' 的持久化设置已更新`);
    } else {
      throw new Error(result?.message || '保存设置到数据库失败');
    }
  } catch (error) {
    console.error("Failed to save MCP persistence setting:", error);
    showDismissibleMessage.error("保存持久化设置失败");
  }
}

// Discovery metadata is refreshed before each model request, including tool continuations.
// It never enters fullHistory or triggers MCP client reinitialization.
const getRequestMcpTools = async () => {
  if (sessionMcpServerIds.value.includes('builtin_memory') && window.api?.refreshMemoryTools) {
    const updates = await window.api.refreshMemoryTools();
    const descriptions = new Map(updates.map(item => [item.name, item.description]));
    openaiFormattedTools.value = openaiFormattedTools.value.map(tool => descriptions.has(tool?.function?.name)
      ? { ...tool, function: { ...tool.function, description: descriptions.get(tool.function.name) } }
      : tool);
  }
  const tools = [...openaiFormattedTools.value];
  if (window.api?.robotTools && currentConversationStorage.value?.storageMode === 'local') {
    const scoped = await window.api.robotTools().catch(() => []);
    tools.push(...scoped);
  }
  if (!sessionMcpServerIds.value.includes('builtin_superagent') || !builtinAgentListToolName.value) return tools;
  const storage = currentConversationStorage.value;
  const conversationId = typeof storage?.conversationId === 'string' ? storage.conversationId.trim() : '';
  if (storage?.format !== 'sqlite' || storage.storageMode !== 'local'
    || typeof storage.dirPath !== 'string' || !storage.dirPath.trim()
    || !/^[a-zA-Z0-9_-]{1,128}$/.test(conversationId)) return tools;
  // Request-only copy: never put a window's identity into the shared tool cache or history.
  const note = `\n\n[CURRENT CONVERSATION]\nconversation_id: ${JSON.stringify(conversationId)}`;
  return tools.map(tool => tool?.function?.name === builtinAgentListToolName.value
    ? { ...tool, function: { ...tool.function, description: `${tool.function.description || ''}${note}` } }
    : tool);
};


const TASK_MCP_TOOL_NAMES = new Set(['task_write', 'task_read']);
const hasTaskMcpTool = computed(() => {
  return openaiFormattedTools.value.some(tool => TASK_MCP_TOOL_NAMES.has(tool?.function?.name));
});

const taskOverallStatus = computed(() => {
  const tasks = taskList.value;
  if (!Array.isArray(tasks) || tasks.length === 0) return '';
  const isActive = (t) => t.status === 'in_progress'
    || (Array.isArray(t.steps) && t.steps.some(s => s.status === 'in_progress'));
  if (tasks.some(isActive)) return 'in_progress';
  if (tasks.every(t => t.status === 'completed')) return 'completed';
  return 'pending';
});

const generateMcpSystemPrompt = (activeTools, automatic) => buildRuntimeInstructions({
  platform: currentOS.value, count: activeTools.length, builtins: builtinPromptCapabilities.value,
  approval: automatic ? 'auto' : 'manual'
});

const appendCurrentInputToHistory = async () => {
  const promptText = prompt.value.trim();
  const hasPendingFiles = fileList.value.length > 0;
  const userTimestamp = new Date().toLocaleString('sv-SE');

  if (!hasPendingFiles && promptText) {
    appendLinkedUserMessage({
      historyContent: promptText,
      uiContent: [{ type: "text", text: promptText }],
      timestamp: userTimestamp
    });
    prompt.value = "";
    scheduleAutoSave({ reason: 'user-message', immediate: true });
    return true;
  }

  const attachments = await sendFile();
  if (!attachments) return false;
  const promptParts = promptText ? [{ type: 'text', text: promptText }] : [];
  const historyParts = [...promptParts, ...attachments.historyParts];
  if (!historyParts.length) return false;
  const contentForHistory = historyParts.length === 1 && promptText ? promptText : historyParts;
  appendLinkedUserMessage({
    historyContent: contentForHistory,
    uiContent: [...promptParts.map(part => ({ ...part })), ...attachments.uiParts],
    uiExtras: { attachmentMeta: attachments.attachmentMeta },
    timestamp: userTimestamp
  });
  prompt.value = "";
  scheduleAutoSave({ reason: 'user-message', immediate: true });
  return true;
};

const askAI = async (forceSend = false, remoteCommand = null, admittedBuffer = false, onStarted = null) => {
  if (activeLocalExecution.value || activeRemoteCommand.value && activeRemoteCommand.value !== remoteCommand) return;
  if (desktopTakeoverPending.value || controlTransferPending.value || isClosingWindow.value || !(remoteCommand || admittedBuffer ? ensureConversationWriteAccess(false) : ensureLocalConversationWriteAccess(true))) return;
  if (loading.value || isPreparingSend.value || compacting.value) return;
  if (isMcpLoading.value) {
    showDismissibleMessage.info('正在加载工具，请稍后再试...');
    return;
  }

  isPreparingSend.value = true;
  try { await applyPendingRemoteConfig(); }
  catch { showDismissibleMessage.error('下一轮配置应用失败，已保留设置；请检查模型或工具配置后重试。'); return; }
  finally { isPreparingSend.value = false; }
  if (desktopTakeoverPending.value || controlTransferPending.value || isClosingWindow.value) return;

  // --- 1. 处理用户输入 ---
  if (!forceSend) {
    isPreparingSend.value = true;
    let added = false;
    try {
      added = await appendCurrentInputToHistory();
    } finally {
      isPreparingSend.value = false;
    }
    if (!added) return;
  }
  if (isClosingWindow.value) return;

  // --- 2. 初始化 AI 回合并立即显示 UI 专用准备气泡 ---
  // This bubble is deliberately absent from fullHistory until a real assistant result exists.
  loading.value = true;
  const turnRemoteCommand = remoteCommand || activeRemoteCommand.value || (currentConversationStorage.value?.conversationId ? {requestId: `desktop-turn-${crypto.randomUUID()}`, __local: true} : null);
  // A scheduled turn must reserve the shared executor before removing its durable queue item.
  // Otherwise a pending Mobile send can win Main's slot during the admission save await.
  if (onStarted && admittedBuffer && turnRemoteCommand?.__local) {
    activeLocalExecution.value = turnRemoteCommand;
    const reserved = await emitRemoteRendererEventAndWait('conversation.execution.started', turnRemoteCommand, {admittedBuffer: true}).catch(() => null);
    turnRemoteCommand.__registered = reserved?.ok === true;
    // Disabled/unavailable Remote tracking is optional, never a reason to strand a local task.
    // A real busy executor or Mobile ownership still vetoes admission and preserves the queue.
    if (!turnRemoteCommand.__registered && (mobileControlActive.value || reserved?.error === 'remote_conversation_busy')) {
      activeLocalExecution.value = null;
      loading.value = false;
      return;
    }
  }
  if (onStarted && await Promise.resolve(onStarted()).catch(() => false) === false) {
    if (turnRemoteCommand?.__local && activeLocalExecution.value === turnRemoteCommand) {
      if (turnRemoteCommand.__registered) await emitRemoteRendererEventAndWait('assistant.failed', turnRemoteCommand, {code: 'remote_conversation_save_failed'}).catch(() => null);
      activeLocalExecution.value = null;
    }
    loading.value = false;
    return;
  }
  syncAutoCloseOnBlurListener();
  const autoApproveThisTurn = () => turnRemoteCommand?.autoApproveTools === true || isAutoApproveTools.value;
  const turnStartedAt = Date.now();
  if (turnRemoteCommand) {
    turnRemoteCommand.__remoteStarted = true;
    turnRemoteCommand.__remoteTerminalEvent = 'assistant.completed';
    const submittedUser = chat_show.value.findLast(message => message.role === 'user' && !isToolMediaMessage(message));
    if (submittedUser) submittedUser.uiStorageId ||= createConversationStorageId();
    emitRemoteRendererEvent('assistant.started', turnRemoteCommand, { startedAt: new Date(turnStartedAt).toISOString(), userUiMessageId: submittedUser?.uiStorageId || '' });
  }
  const turnId = activeAssistantTurnId.value + 1;
  activeAssistantTurnId.value = turnId;
  signalController.value = new AbortController();
  const requestAbortController = signalController.value;
  const requestSignal = requestAbortController.signal;
  let resolveTurnSettlement;
  const turnSettlementPromise = new Promise((resolve) => { resolveTurnSettlement = resolve; });
  const turnMeta = {
    id: turnId,
    remoteCommand: turnRemoteCommand,
    controller: requestAbortController,
    assistantMessageId: null,
    startedAt: turnStartedAt,
    cancellationRecorded: false,
    cancelledByUser: false,
    taskConfig: currentTaskConfig.value,
    settlementPromise: turnSettlementPromise,
    resolveSettlement: resolveTurnSettlement
  };
  activeAssistantTurnMeta = turnMeta;
  if (turnRemoteCommand?.__local) {
    activeLocalExecution.value = turnRemoteCommand;
    if (!turnRemoteCommand.__registered) {
      const registered = await emitRemoteRendererEventAndWait('conversation.execution.started', turnRemoteCommand, {admittedBuffer: true}).catch(() => null);
      turnRemoteCommand.__registered = registered?.ok === true;
    }
  }
  const isCurrentAssistantTurn = () => activeAssistantTurnId.value === turnId && activeAssistantTurnMeta === turnMeta;
  const isTurnAborted = () => requestSignal.aborted || !isCurrentAssistantTurn();
  const throwIfTurnAborted = () => {
    if (isTurnAborted()) {
      throw createAbortError();
    }
  };

  try {
  const preparingAssistantMessageId = messageIdCounter.value++;
  const assistantStorageId = createConversationStorageId();
  chat_show.value.push({
    id: preparingAssistantMessageId,
    storageId: assistantStorageId,
    role: 'assistant',
    content: [],
    reasoning_content: '',
    status: 'preparing',
    answerStage: 'process',
    aiName: getCurrentAssistantDisplayName(),
    voiceName: selectedVoice.value,
    tool_calls: [],
    startTime: turnStartedAt,
    isPreparing: true
  });
  turnMeta.assistantMessageId = preparingAssistantMessageId;
  let currentAssistantChatShowIndex = chat_show.value.length - 1;
  let hasReusedPreparingBubble = false;
  let cancelPendingStreamingDisplay = null;

  // Yield for UI updates, but never gate a scheduled/background request on a paint frame.
  await nextTick();
  await new Promise(resolve => setTimeout(resolve, 0));
  if (isAtBottom.value) {
    isSticky.value = true;
    scrollToBottom('auto');
  }
  if (isTurnAborted()) {
    if (!turnMeta.cancellationRecorded) finalizeCancelledAssistantTurn(turnMeta);
    if (turnRemoteCommand?.__local) {turnRemoteCommand.__remoteTerminalEvent = 'assistant.cancelled'; await settleLocalExecution(turnRemoteCommand);}
    return;
  }

  // User-message preflight reads the SQLite request window once. If no compaction runs,
  // that same DTO is reused by the first model iteration below.
  let firstRequestMessages = null;
  const preflightSystemPromptRevision = systemPromptRevision;
  try {
    firstRequestMessages = await buildRequestHistoryForCurrentConversation();
    const compacted = await maybeAutoCompactBeforeNextRequest({
      reason: 'before-askAI',
      requestMessages: firstRequestMessages,
      onCompacting: () => {
        const preparingBubble = chat_show.value.find((message) => message?.id === preparingAssistantMessageId && message?.isPreparing === true);
        if (preparingBubble) preparingBubble.status = 'compacting';
      }
    });
    if (compacted) firstRequestMessages = null;
  } catch (error) {
    firstRequestMessages = null;
    console.warn('[compact] before-askAI compact failed:', error);
  }
  const preparingBubble = chat_show.value.find((message) => message?.id === preparingAssistantMessageId && message?.isPreparing === true);
  if (preparingBubble) preparingBubble.status = 'preparing';
  if (isTurnAborted()) {
    if (!turnMeta.cancellationRecorded) finalizeCancelledAssistantTurn(turnMeta);
    if (turnRemoteCommand?.__local) {turnRemoteCommand.__remoteTerminalEvent = 'assistant.cancelled'; await settleLocalExecution(turnRemoteCommand);}
    return;
  }

  const shouldTriggerAutoNaming = !currentTaskConfig.value && !defaultConversationName.value && chat_show.value.filter(isUserAuthoredMessage).length === 1;
  if (shouldTriggerAutoNaming) {
    triggerAutoNamingForFirstUserMessage({ force: false, requestSignal }).catch((error) => {
      if (!isAbortError(error)) {
        console.warn('[Auto Naming] trigger failed:', error);
      }
    });
  }

  let tool_calls_count = 0;

  try {
    // --- 3. 开始工具调用循环 ---
    while (!isTurnAborted()) {
      // Each HTTP request owns an immutable runtime snapshot. Remote patches
      // saved during the previous response/tool work apply at this boundary.
      isModelIterationConfigLocked.value = false;
      const hadPendingRemoteConfig = Boolean(pendingRemoteConfigPatch.value || remoteConfigExecutionPromise);
      await applyPendingRemoteConfig();
      throwIfTurnAborted();
      if (hadPendingRemoteConfig) firstRequestMessages = null;
      const currentPromptConfig = currentConfig.value.prompts[CODE.value];
      const currentProviderConfig = currentConfig.value.providers[currentProviderID.value];
      const apiType = currentProviderConfig?.apiType || 'chat_completions';

      if (isApplyMcpRunning.value && activeApplyMcpPromise) {
        await activeApplyMcpPromise;
        throwIfTurnAborted();
      }
      if (pendingApplyMcpRequest.value) {
        await requestApplyMcpTools(false, 'before-next-model-iteration');
        throwIfTurnAborted();
      }
      if (await drainBufferIntoHistory({toolBoundaryTurn: turnMeta})) firstRequestMessages = null;
      throwIfTurnAborted();
      const iterationReasoningEffort = tempReasoningEffort.value;
      const iterationVoice = selectedVoice.value;
      const iterationSkillIds = [...sessionSkillIds.value];
      const isVoiceReply = !!iterationVoice;
      let useStream = (currentPromptConfig?.stream ?? true) && !isVoiceReply;
      isModelIterationConfigLocked.value = true;
      // chatInputRef.value?.focus({ cursor: 'end' });

      // --- 为本次请求创建临时消息列表 ---
      // The first turn reuses the preflight DTO; tool continuations must rehydrate fresh history.
      const reusableRequestMessages = preflightSystemPromptRevision === systemPromptRevision ? firstRequestMessages : null;
      firstRequestMessages = null;
      if (!reusableRequestMessages) rehydrateHistoryToolsIfNeeded();
      let messagesForThisRequest = reusableRequestMessages || await buildRequestHistoryForCurrentConversation();

      messagesForThisRequest = messagesForThisRequest.filter(msg => {
        if (msg.role === 'system' && (!msg.content || msg.content.trim() === '')) {
          return false;
        }
        return true;
      });

      ensureAssistantReasoningContentForThinkingMode(messagesForThisRequest, iterationReasoningEffort);

      messagesForThisRequest.forEach(msg => {
        if (Array.isArray(msg.content)) {
          msg.content = msg.content.filter(part => !part.isTranscript);
          if (msg.content.length === 0) msg.content = null;
        }
        ['content', 'reasoning_content', 'extra_content'].forEach(key => {
          if (msg[key] === null) {
            delete msg[key];
          }
        });
        delete msg.tokenUsage;
      });

      if (currentPromptConfig && currentPromptConfig.ifTextNecessary) {
        const fallbackText = '[No text provided.]';

        messagesForThisRequest.forEach(msg => {
          if (msg.role === 'user') {
            if (msg.content === undefined || msg.content === null) {
              msg.content = fallbackText;
            }
            else if (typeof msg.content === 'string') {
              if (msg.content.trim() === '') {
                msg.content = fallbackText;
              }
            }
            else if (Array.isArray(msg.content)) {
              if (msg.content.length === 0) {
                msg.content = fallbackText;
              } else {
                const hasText = msg.content.some(part => part.type === 'text' && part.text && part.text.trim() !== '');
                if (!hasText) {
                  msg.content.push({
                    type: "text",
                    text: fallbackText
                  });
                }
              }
            }
          }
        });
      }

      // --- 构建工具列表 (MCP + Skill) ---
      let activeTools = await getRequestMcpTools();

      if (iterationSkillIds.length > 0) {
        try {
          const runtimeSkillPath = await getRuntimeSkillPath();
          throwIfTurnAborted();
          if (runtimeSkillPath) {
            const skillToolDef = await window.api.getSkillToolDefinition(runtimeSkillPath, iterationSkillIds);
            throwIfTurnAborted();
            if (skillToolDef) {
              activeTools.push(skillToolDef);
            }
          }
        } catch (e) {
          console.error("Failed to generate skill tool definition:", e);
        }
      }

      // Build from this iteration's resolved tool set; do not mutate saved Agent instructions.
      messagesForThisRequest = withRuntimeInstructions(messagesForThisRequest,
        generateMcpSystemPrompt(activeTools, autoApproveThisTurn()));

      // 构建请求参数对象
      const requestParams = {
        usageContext: { providerId: String(currentProviderID.value), providerName: currentProviderConfig?.name, agentName: CODE.value || '__DEFAULT__', source: 'chat' },
        baseUrl: base_url.value,
        apiKey: api_key.value,
        model: model.value.split("|")[1],
        apiType: apiType,
        retryCount: Number.isInteger(currentProviderConfig?.retryCount) ? currentProviderConfig.retryCount : 3,
        headers: JSON.parse(JSON.stringify(currentConfig.value.providers?.[currentProviderID.value]?.headers || {})),
        messages: messagesForThisRequest,
        stream: useStream,
        signal: requestSignal
      };

      if (currentPromptConfig?.isTemperature) requestParams.temperature = currentPromptConfig.temperature;
      if (iterationReasoningEffort && iterationReasoningEffort !== 'default') requestParams.reasoning_effort = iterationReasoningEffort;

      if (activeTools.length > 0) {
        requestParams.tools = normalizeToolsForRequest(activeTools);
        requestParams.tool_choice = "auto";
      }

      if (isVoiceReply) {
        requestParams.stream = false;
        useStream = false;
        requestParams.modalities = ["text", "audio"];
        requestParams.audio = { voice: iterationVoice.split('-')[0].trim(), format: "wav" };
      }

      if (pendingAppendBuffer.value.length && await drainBufferIntoHistory({toolBoundaryTurn: turnMeta})) {firstRequestMessages = null; continue;}
      throwIfTurnAborted();
      const preparingIndex = hasReusedPreparingBubble
        ? -1
        : chat_show.value.findIndex((message) => message?.id === preparingAssistantMessageId && message?.isPreparing === true);
      let assistantMessageId;
      let currentAssistantStorageId;
      if (preparingIndex >= 0) {
        currentAssistantChatShowIndex = preparingIndex;
        assistantMessageId = preparingAssistantMessageId;
        const preparingBubble = chat_show.value[preparingIndex];
        currentAssistantStorageId = preparingBubble.storageId || assistantStorageId;
        preparingBubble.storageId = currentAssistantStorageId;
        delete preparingBubble.isPreparing;
        preparingBubble.status = '';
        hasReusedPreparingBubble = true;
      } else {
        assistantMessageId = messageIdCounter.value++;
        currentAssistantStorageId = createConversationStorageId();
        chat_show.value.push({
          id: assistantMessageId,
          storageId: currentAssistantStorageId,
          role: "assistant", content: [], reasoning_content: "", status: "", answerStage: "process",
          aiName: modelMap.value[model.value] || model.value.split('|')[1],
          voiceName: iterationVoice, tool_calls: [],
          startTime: Date.now()
        });
        currentAssistantChatShowIndex = chat_show.value.length - 1;
      }
      turnMeta.assistantMessageId = assistantMessageId;

      if (isAtBottom.value) scrollToBottom('auto');

      let responseMessage;

      chat_show.value[currentAssistantChatShowIndex].status = 'requesting';
      if (useStream) {
        // --- 流式处理 ---
        const stream = createNetworkRetryingStream(
          async () => {
            const bubble = chat_show.value[currentAssistantChatShowIndex];
            if (bubble && !isTurnAborted()) bubble.status = 'requesting';
            const response = await window.api.createChatCompletion(requestParams);
            if (bubble && !isTurnAborted()) bubble.status = 'waiting-output';
            return response;
          },
          {
            maxRetries: MAX_AUTOMATIC_NETWORK_RETRIES,
            signal: requestSignal,
            isMeaningfulChunk: hasMeaningfulAssistantStreamOutput,
            onRetry: ({ retryAttempt, maxRetries }) => {
              const bubble = chat_show.value[currentAssistantChatShowIndex];
              if (bubble && !isTurnAborted()) {
                bubble.status = 'retrying';
                bubble.retryMessage = `网络异常，正在自动重试（${retryAttempt}/${maxRetries}）`;
              }
            }
          }
        );

        let aggregatedReasoningContent = "";
        let aggregatedContent = "";
        let aggregatedMedia = [];
        let aggregatedToolCalls = [];
        let aggregatedExtraContent = null;
        let aggregatedUsage = null;
        let lastUpdateTime = Date.now();
        let streamingDisplayRafId = null;
        let streamingDisplayTimer = null;

        const responsesItemIdToIndexMap = new Map();

        const flushStreamingDisplay = (force = false) => {
          const streamingBubble = chat_show.value[currentAssistantChatShowIndex];
          if ((!force && isTurnAborted()) || currentAssistantChatShowIndex < 0 || !streamingBubble) {
            return;
          }

          const currentDisplayContent = [];
          if (aggregatedContent) currentDisplayContent.push({ type: 'text', text: aggregatedContent });
          if (aggregatedMedia.length > 0) currentDisplayContent.push(...aggregatedMedia);

          streamingBubble.content = currentDisplayContent;
          if (currentDisplayContent.length && !streamingBubble.responseStartedAt) streamingBubble.responseStartedAt = Date.now();
          streamingBubble.streamToolName = aggregatedToolCalls.findLast(tool => tool?.function?.name)?.function.name || '';
          streamingBubble.streamHasToolCall = aggregatedToolCalls.length > 0;
          if (aggregatedReasoningContent) {
            streamingBubble.reasoning_content = aggregatedReasoningContent;
          }
          lastUpdateTime = Date.now();
          emitRemoteAssistantDelta(
            turnRemoteCommand,
            aggregatedContent,
            aggregatedReasoningContent,
            streamingBubble.status || '',
            streamingBubble.storageId || String(streamingBubble.id || ''),
            streamingBubble.tool_calls || [],
            (streamingBubble.uiStorageId ||= createConversationStorageId()),
            streamingBubble.startTime
          );
          syncStickyScrollAfterRender();
          scheduleLoadingAutoSave('assistant-stream');
        };

        // Receive every chunk immediately, but merge expensive Vue/Markdown/layout work into one frame.
        const cancelScheduledStreamingDisplay = () => {
          if (streamingDisplayRafId !== null) cancelAnimationFrame(streamingDisplayRafId);
          if (streamingDisplayTimer !== null) clearTimeout(streamingDisplayTimer);
          streamingDisplayRafId = null;
          streamingDisplayTimer = null;
        };
        cancelPendingStreamingDisplay = cancelScheduledStreamingDisplay;
        const scheduleStreamingDisplay = () => {
          if (streamingDisplayTimer !== null) return;
          const flush = () => {
            cancelScheduledStreamingDisplay();
            flushStreamingDisplay();
          };
          // Progress, Mobile deltas and autosave must not depend on a paint.
          streamingDisplayTimer = setTimeout(flush, 64);
          if (!conversationUiHidden.value) streamingDisplayRafId = requestAnimationFrame(flush);
        };

        for await (const part of stream) {
          if (['retrying', 'requesting', 'waiting-output'].includes(chat_show.value[currentAssistantChatShowIndex]?.status) && hasMeaningfulAssistantStreamOutput(part)) {
            chat_show.value[currentAssistantChatShowIndex].status = '';
            delete chat_show.value[currentAssistantChatShowIndex].retryMessage;
          }
          if (isTurnAborted()) {
            break;
          }
          // console.log(part);
          if (part?.usage) {
            aggregatedUsage = part.usage;
          }
          if (apiType === 'responses') {
            if (part.type === 'response.completed' && part.response?.usage) {
              aggregatedUsage = part.response.usage;
            }
            if (part.type === 'response.output_text.delta') {
              aggregatedContent += part.delta;
              if (chat_show.value[currentAssistantChatShowIndex].status === 'thinking') {
                chat_show.value[currentAssistantChatShowIndex].status = 'end';
              }
            }
            else if (part.type === 'response.reasoning_summary_text.delta') {
              aggregatedReasoningContent += part.delta;
              if (chat_show.value[currentAssistantChatShowIndex].status !== 'thinking') {
                chat_show.value[currentAssistantChatShowIndex].status = 'thinking';
              }
              // The content update below is frame-coalesced with regular output.
              // Keep this branch state-only so reasoning does not bypass the UI throttle.
            }
            else if (part.type === 'response.output_item.added') {
              if (part.item && part.item.type === 'function_call') {
                const index = aggregatedToolCalls.length;
                aggregatedToolCalls.push({
                  id: part.item.call_id || part.item.id,
                  type: "function",
                  function: { name: part.item.name || "", arguments: "" }
                });
                responsesItemIdToIndexMap.set(part.item.id, index);
              }
            }
            else if (part.type === 'response.function_call_arguments.delta') {
              const index = responsesItemIdToIndexMap.get(part.item_id);
              if (index !== undefined && aggregatedToolCalls[index]) {
                aggregatedToolCalls[index].function.arguments += (part.delta || "");
              }
            }
          }
          else {
            // Chat Completions 流式
            const delta = part.choices?.[0]?.delta;
            if (!delta) continue;
            if (delta.extra_content) {
              aggregatedExtraContent = { ...aggregatedExtraContent, ...delta.extra_content };
            }
            if (delta.thought_signature) {
              aggregatedExtraContent = aggregatedExtraContent || {};
              aggregatedExtraContent.google = aggregatedExtraContent.google || {};
              aggregatedExtraContent.google.thought_signature = delta.thought_signature;
            }

            if (delta.reasoning_content || delta.reasoning) {
              aggregatedReasoningContent += delta.reasoning_content || delta.reasoning;
              if (chat_show.value[currentAssistantChatShowIndex].status !== 'thinking') {
                chat_show.value[currentAssistantChatShowIndex].status = 'thinking';
              }
              // The content update below is frame-coalesced with regular output.
              // Keep this branch state-only so reasoning does not bypass the UI throttle.
            }

            if (delta.content) {
              if (typeof delta.content === 'string') {
                aggregatedContent += delta.content;
              } else if (Array.isArray(delta.content)) {
                delta.content.forEach(item => {
                  if (item.type === 'text') {
                    aggregatedContent += (item.text || '');
                  } else if (item.type === 'image_url') {
                    aggregatedMedia.push(item);
                  }
                });
              }
              if (chat_show.value[currentAssistantChatShowIndex].status == 'thinking') {
                chat_show.value[currentAssistantChatShowIndex].status = 'end';
              }
            }

            if (delta.tool_calls) {
              for (const toolCallChunk of delta.tool_calls) {
                const index = toolCallChunk.index ?? aggregatedToolCalls.length;
                if (!aggregatedToolCalls[index]) {
                  aggregatedToolCalls[index] = { id: "", type: "function", function: { name: "", arguments: "" } };
                }
                const currentTool = aggregatedToolCalls[index];
                if (toolCallChunk.id) currentTool.id = toolCallChunk.id;
                if (toolCallChunk.function?.name) currentTool.function.name = toolCallChunk.function.name;
                if (toolCallChunk.function?.arguments) currentTool.function.arguments += toolCallChunk.function.arguments;
                if (toolCallChunk.extra_content) {
                  currentTool.extra_content = { ...currentTool.extra_content, ...toolCallChunk.extra_content };
                }
              }
            }
          }

          let throttleDelay = 100;
          const currentTotalLength = aggregatedContent.length + aggregatedReasoningContent.length;
          if (currentTotalLength > 1500) throttleDelay = 160;
          if (currentTotalLength > 4000) throttleDelay = 250;
          if (currentTotalLength > 8000) throttleDelay = 400;

          // 未闭合代码围栏时加大节流，降低流式代码块重渲染频率
          const fenceTicks = (aggregatedContent.match(/```/g) || []).length
            + (aggregatedContent.match(/~~~/g) || []).length;
          if (fenceTicks % 2 === 1) {
            throttleDelay = Math.max(throttleDelay, 360);
          }

          if (isTurnAborted()) {
            break;
          }

          if (Date.now() - lastUpdateTime > throttleDelay) {
            scheduleStreamingDisplay();
          }
        }
        if (isTurnAborted()) {
          cancelScheduledStreamingDisplay();
          if (isCurrentAssistantTurn()) {
            flushStreamingDisplay(true);
          }
          throw createAbortError();
        }
        cancelScheduledStreamingDisplay();
        flushStreamingDisplay(true);


        let finalContentForHistory = null;
        if (aggregatedMedia.length > 0) {
          finalContentForHistory = [];
          if (aggregatedContent) finalContentForHistory.push({ type: 'text', text: aggregatedContent });
          finalContentForHistory.push(...aggregatedMedia);
        } else {
          finalContentForHistory = aggregatedContent || null;
        }

        responseMessage = {
          role: 'assistant',
          content: finalContentForHistory,
          reasoning_content: aggregatedReasoningContent || (shouldBackfillAssistantReasoningContent(iterationReasoningEffort) ? '' : null),
          extra_content: aggregatedExtraContent
        };

        if (aggregatedToolCalls.length > 0) {
          responseMessage.tool_calls = aggregatedToolCalls.filter(tc => tc.id && tc.function.name);
        }
        if (aggregatedUsage) {
          responseMessage.tokenUsage = normalizeAssistantTokenUsage(aggregatedUsage);
        }
      } else {
        // --- 非流式处理 ---
        const response = await runWithNetworkRetries(
          () => window.api.createChatCompletion(requestParams),
          {
            maxRetries: MAX_AUTOMATIC_NETWORK_RETRIES,
            signal: requestSignal,
            onRetry: ({ retryAttempt, maxRetries }) => {
              const bubble = chat_show.value[currentAssistantChatShowIndex];
              if (bubble && !isTurnAborted()) {
                bubble.status = 'retrying';
                bubble.retryMessage = `网络异常，正在自动重试（${retryAttempt}/${maxRetries}）`;
              }
            }
          }
        );
        throwIfTurnAborted();

        if (apiType === 'responses') {
          let contentText = "";
          let toolCalls = [];
          let reasoningText = "";

          if (response.output_text) {
            contentText = response.output_text;
          }

          // 完整解析 output 数组
          if (response.output && Array.isArray(response.output)) {
            response.output.forEach(item => {
              // 1. Message
              if (item.type === 'message' && item.content) {
                item.content.forEach(c => {
                  if (c.type === 'output_text') contentText += c.text;
                });
              }
              // 2. Tool Calls
              else if (item.type === 'function_call') {
                toolCalls.push({
                  id: item.call_id || item.id,
                  type: 'function',
                  function: {
                    name: item.name,
                    arguments: item.arguments
                  }
                });
              }
              // 3. Reasoning
              else if (item.type === 'reasoning' && item.summary) {
                item.summary.forEach(s => {
                  if (s.type === 'summary_text') reasoningText += s.text;
                });
              }
            });
          }

          responseMessage = {
            role: 'assistant',
            content: contentText || null,
            reasoning_content: reasoningText || (shouldBackfillAssistantReasoningContent(iterationReasoningEffort) ? '' : null),
            tool_calls: toolCalls.length > 0 ? toolCalls : undefined,
            tokenUsage: normalizeAssistantTokenUsage(response.usage)
          };
        } else {
          // Chat Completions
          if (isAsyncIterableResponse(response)) {
            responseMessage = await collectChatCompletionStreamToMessage(response, iterationReasoningEffort);
            throwIfTurnAborted();
          } else {
            responseMessage = response.choices[0].message;
            responseMessage.tokenUsage = normalizeAssistantTokenUsage(response.usage);
          }
        }
      }

      if (responseMessage.tool_calls && responseMessage.tool_calls.length > 0) {
        responseMessage.tool_calls.forEach(tc => {
          if (tc.function && tc.function.arguments) {
            tc.function.arguments = sanitizeToolArgs(tc.function.arguments);
          }
        });
      }

      throwIfTurnAborted();

      ensureAssistantReasoningContentForThinkingMode([responseMessage], iterationReasoningEffort);
      if (!responseMessage.tokenUsage) {
        delete responseMessage.tokenUsage;
      }



      responseMessage.storageId = currentAssistantStorageId;
      appendFullHistory(responseMessage);

      throwIfTurnAborted();

      // --- 更新 UI 气泡 ---
      const currentBubble = chat_show.value[currentAssistantChatShowIndex];
      delete currentBubble.retryMessage;
      if (currentBubble.status === 'retrying') currentBubble.status = '';
      applyTokenUsageToAssistantMessage(currentAssistantChatShowIndex, responseMessage.tokenUsage);



      // 更新正文
      if (responseMessage.content) {
        if (!currentBubble.responseStartedAt) currentBubble.responseStartedAt = Date.now();
        if (typeof responseMessage.content === 'string') {
          currentBubble.content = [{ type: 'text', text: responseMessage.content }];
        } else if (Array.isArray(responseMessage.content)) {
          currentBubble.content = responseMessage.content;
        }
      }

      // 更新思考内容并标记结束
      if (responseMessage.reasoning_content) {
        currentBubble.reasoning_content = responseMessage.reasoning_content;
        // 关键：非流式下如果存在思考内容，必须将 status 设为 end 才能正确显示
        currentBubble.status = 'end';
      }

      emitRemoteAssistantDelta(
        turnRemoteCommand,
        extractRemoteText(currentBubble.content),
        typeof currentBubble.reasoning_content === 'string' ? currentBubble.reasoning_content : '',
        currentBubble.status || '',
        currentBubble.storageId || String(currentBubble.id || ''),
        currentBubble.tool_calls || [],
        (currentBubble.uiStorageId ||= createConversationStorageId()),
        currentBubble.startTime
      );


      if (responseMessage.tool_calls && responseMessage.tool_calls.length > 0) {
        tool_calls_count++;
        delete currentBubble.streamToolName;
        delete currentBubble.streamHasToolCall;
        turnMeta.inToolBatch = true;
        currentBubble.answerStage = 'process';
        currentBubble.tool_calls = responseMessage.tool_calls.map(tc => ({
          id: tc.id,
          name: tc.function.name,
          args: tc.function.arguments,
          result: '等待批准...',
          approvalStatus: autoApproveThisTurn() ? 'approved' : 'waiting'
        }));
        const emitToolSnapshot = () => emitRemoteAssistantDelta(
          turnRemoteCommand,
          extractRemoteText(currentBubble.content),
          typeof currentBubble.reasoning_content === 'string' ? currentBubble.reasoning_content : '',
          currentBubble.status || '',
          currentBubble.storageId || String(currentBubble.id || ''),
          currentBubble.tool_calls || [],
        (currentBubble.uiStorageId ||= createConversationStorageId()),
          currentBubble.startTime
        );
        emitToolSnapshot();

        await nextTick();
        throwIfTurnAborted();

        // Tool-generated images are stored as visible, durable user media messages after
        // their matching text tool outputs. Keep an ID map because calls may execute in parallel.
        const toolMediaMessagesByToolCallId = new Map();
        // 工具调用执行逻辑
        const toolMessages = await Promise.all(
          responseMessage.tool_calls.map(async (toolCall) => {
            const uiToolCall = currentBubble.tool_calls.find(t => t.id === toolCall.id);
            let toolContent;

            // Better Work 交互工具：前端拦截，不走审批 / invokeMcpTool
            if (BETTERWORK_FRONTEND_TOOLS.has(toolCall.function.name)) {
              try {
                const bwArgs = JSON.parse(toolCall.function.arguments || '{}');
                toolContent = await handleBetterWorkTool(toolCall, bwArgs, uiToolCall, emitToolSnapshot);
                throwIfTurnAborted();
              } catch (e) {
                if (isTurnAborted()) {
                  throw createAbortError();
                }
                toolContent = `{'result':'Better Work tool error: ${e.message}'}`;
                if (uiToolCall) { uiToolCall.approvalStatus = 'finished'; uiToolCall.result = toolContent; emitToolSnapshot(); }
              }
              return { tool_call_id: toolCall.id, role: "tool", name: toolCall.function.name, content: toolContent };
            }

            if (!autoApproveThisTurn()) {
              try {
                const isApproved = await new Promise((resolve) => {
                  if (!toolCall.id || pendingToolApprovals.value.has(toolCall.id)) return resolve(false);
                  pendingToolApprovals.value.set(toolCall.id, {
                    id: toolCall.id, name: toolCall.function.name, args: toolCall.function.arguments, resolve
                  });
                  if (turnRemoteCommand) emitRemoteRendererEvent('conversation.choice.required', turnRemoteCommand, {
                    toolCallId: toolCall.id, questions: [{question: `是否允许执行工具 ${toolCall.function.name}？`, options: [{label: '允许执行'}, {label: '拒绝执行'}]}]
                  });
                });

                if (!isApproved) {
                  if (uiToolCall) {
                    uiToolCall.approvalStatus = 'rejected';
                    uiToolCall.result = requestSignal.aborted ? '[System Note]: Tool call was aborted by user.' : '用户已取消执行';
                    emitToolSnapshot();
                  }
                  return {
                    tool_call_id: toolCall.id,
                    role: "tool",
                    name: toolCall.function.name,
                    content: requestSignal.aborted ? '[System Note]: Tool call was aborted by user.' : 'User denied this tool execution.'
                  };
                }
              } catch (error) {
                pendingToolApprovals.value.delete(toolCall.id);
                throw error;
              }
            }

            throwIfTurnAborted();

            if (uiToolCall) {
              uiToolCall.approvalStatus = 'executing';
              uiToolCall.result = '执行中...';
              emitToolSnapshot();
            }
            const controller = new AbortController();
            toolCallControllers.value.set(toolCall.id, controller);

            try {
              if (requestSignal.aborted) {
                throw new DOMException('The operation was aborted.', 'AbortError');
              }

              const toolArgs = JSON.parse(toolCall.function.arguments);

              if (toolCall.function.name === 'Skill') {
                if (uiToolCall) { uiToolCall.result = `Activating skill: ${toolArgs.skill}...`; emitToolSnapshot(); }

                let executionContext = null;
                const currentApiKey = api_key.value;
                const currentBaseUrl = base_url.value;
                const currentModelName = model.value.split('|')[1] || model.value;

                executionContext = withConversationOwnerContext({
                  apiKey: currentApiKey,
                  baseUrl: currentBaseUrl,
                  model: currentModelName,
                  tools: activeTools.filter(t => t.function.name !== 'sub_agent'),
                  apiType: apiType
                });

                const runtimeSkillPath = await getRuntimeSkillPath();
                toolContent = await window.api.resolveSkillInvocation(
                  runtimeSkillPath,
                  toolArgs.skill,
                  toolArgs,
                  executionContext,
                  toolCallControllers.value.get(toolCall.id)?.signal || requestSignal
                );

                throwIfTurnAborted();

                if (uiToolCall) { uiToolCall.result = toolContent; emitToolSnapshot(); }

              } else {
                let executionContext = null;

                if (toolCall.function.name === 'sub_agent') {
                  const currentApiKey = api_key.value;
                  const currentBaseUrl = base_url.value;
                  const currentModelName = model.value.split('|')[1] || model.value;

                  const toolsContext = activeTools.filter(t => t.function.name !== 'sub_agent');

                  executionContext = withConversationOwnerContext({
                    apiKey: currentApiKey,
                    baseUrl: currentBaseUrl,
                    model: currentModelName,
                    tools: toolsContext,
                    apiType: apiType
                  });
                }

                const invokeArgs = (
                  toolCall.function.name === 'sub_agent'
                  || toolCall.function.name === 'get_subagent_status'
                  || toolCall.function.name === 'stop_subagent'
                  || toolCall.function.name === 'kill_subagent'
                  || toolCall.function.name === 'rerun_subagent'
                ) ? withConversationOwnerArgs(toolArgs) : toolArgs;

                const result = await window.api.invokeMcpTool(
                  toolCall.function.name,
                  invokeArgs,
                  toolCallControllers.value.get(toolCall.id)?.signal || requestSignal,
                  withConversationOwnerContext(executionContext)
                );

                const imagePayload = await getViewImagePayload(result, toolCallControllers.value.get(toolCall.id)?.signal || requestSignal);
                throwIfTurnAborted();
                const pdfPayload = getViewPdfPayload(result);
                if (imagePayload) {
                  if (imagePayload.images.length) {
                    toolMediaMessagesByToolCallId.set(toolCall.id, createViewImageMessage(toolCall.id, imagePayload));
                  }
                  toolContent = imagePayload.displayText;
                } else if (pdfPayload) {
                  toolMediaMessagesByToolCallId.set(toolCall.id, createViewPdfMessage(toolCall.id, pdfPayload));
                  toolContent = pdfPayload.displayText;
                } else {
                  toolContent = formatToolResult(result);
                }
                throwIfTurnAborted();

                if (uiToolCall) { uiToolCall.result = toolContent; emitToolSnapshot(); }
              }


              if (toolCall.function.name === 'sub_agent' || toolCall.function.name === 'Skill') {
                const taskText = toolCall.function.name === 'sub_agent'
                  ? (typeof toolArgs?.task === 'string' ? toolArgs.task : '')
                  : (typeof toolArgs?.task === 'string' ? toolArgs.task : (typeof toolArgs?.skill === 'string' ? `Skill: ${toolArgs.skill}` : ''));
                registerSubAgentFromToolContent(toolContent, taskText);
              }

              if (!isTurnAborted() && uiToolCall) { uiToolCall.approvalStatus = 'finished'; emitToolSnapshot(); }

            } catch (e) {
              if (e.name === 'AbortError') {
                toolContent = "[System Note]: Tool call was aborted by user.";
                if (uiToolCall) { uiToolCall.approvalStatus = 'rejected'; emitToolSnapshot(); }
              } else {
                toolContent = `{'result':'工具执行或参数解析错误: ${e.message}'}`;
                if (!isTurnAborted() && uiToolCall) { uiToolCall.approvalStatus = 'finished'; }
              }
              if (!isTurnAborted() && uiToolCall) { uiToolCall.result = toolContent; emitToolSnapshot(); }
            } finally {
              toolCallControllers.value.delete(toolCall.id);
            }
            return { tool_call_id: toolCall.id, role: "tool", name: toolCall.function.name, content: toolContent };
          })
        );

        throwIfTurnAborted();
        // 统一硬截断 tool 结果（覆盖 Skill/BetterWork 等未走 formatToolResult 的路径）
        const safeToolMessages = toolMessages.map((msg) => ({
          ...msg,
          content: truncateToolResultForHistory(msg?.content)
        }));
        // UI 气泡同步截断，避免显示与 history 不一致的超长结果
        if (Array.isArray(currentBubble?.tool_calls)) {
          currentBubble.tool_calls.forEach((tc) => {
            if (tc && Object.prototype.hasOwnProperty.call(tc, 'result')) {
              tc.result = truncateToolResultForHistory(tc.result);
            }
          });
        }
        emitToolSnapshot();

        const toolMediaMessages = responseMessage.tool_calls
          .map((toolCall) => toolMediaMessagesByToolCallId.get(toolCall.id))
          .filter(Boolean);
        // Preserve strict tool-call/result adjacency first; visible image/PDF messages follow as
        // ordinary user multimodal context and are therefore durable for reask and restore.
        appendFullHistory(...safeToolMessages, ...toolMediaMessages);
        if (toolMediaMessages.length > 0) {
          chat_show.value.push(...toolMediaMessages.map((message) => deepCloneSafe(message)));
        }
        scheduleAutoSave({ reason: 'tool-calls-completed', immediate: true });

        isModelIterationConfigLocked.value = false;
        // 工具调用完成后，把缓冲区消息插入历史，使下一轮请求即可纳入
        throwIfTurnAborted();
        currentBubble.endTime = Date.now();
        turnMeta.inToolBatch = false;
        await drainBufferIntoHistory({ toolBoundaryTurn: turnMeta });
        await drainRemoteAppendBuffer(turnRemoteCommand);
        throwIfTurnAborted();

        // 关键：tool 结果写回后、进入下一轮 AI 请求前做上下文检测。
        // 超限则先压缩，压缩完成后再 continue 循环发送。
        await applyPendingRemoteConfig();
        throwIfTurnAborted();
        await maybeAutoCompactBeforeNextRequest({ reason: 'after-tool-results' });
        throwIfTurnAborted();
      } else {
        isModelIterationConfigLocked.value = false;
        if (isVoiceReply && responseMessage.audio) {
          currentBubble.content = currentBubble.content || [];

          if (responseMessage.audio.transcript) {
            const rawTranscript = responseMessage.audio.transcript;
            currentBubble.content.push({
              type: "text",
              text: `\n\n${rawTranscript}`,
              isTranscript: true
            });
          }

          currentBubble.content.push({
            type: "input_audio",
            input_audio: {
              data: responseMessage.audio.data,
              format: 'wav'
            }
          });
        }
        // Legacy Mobile clients can still queue during a text-only completion.
        // Consume at this safe boundary, preserving the partial output as process text.
        if (turnRemoteCommand && (!turnRemoteCommand.__local || mobileControlActive.value) &&
          await drainRemoteAppendBuffer(turnRemoteCommand, () => {
            currentBubble.answerStage = 'process';
            currentBubble.endTime = Date.now();
          })) {
          throwIfTurnAborted();
          await applyPendingRemoteConfig();
          throwIfTurnAborted();
          await maybeAutoCompactBeforeNextRequest({ reason: 'after-remote-interruption' });
          continue;
        }
        currentBubble.answerStage = 'final';
        scheduleAutoSave({ reason: 'assistant-response-completed', immediate: true });
        break;
      }
    }
  } catch (error) {
    turnMeta.failed = true;
    // A queued frame must never overwrite the cancellation/error terminal state.
    cancelPendingStreamingDisplay?.();
    cancelPendingStreamingDisplay = null;
    const aborted = isAbortError(error);
    const staleTurn = !isCurrentAssistantTurn();
    if (staleTurn) {
      if (!aborted) {
        console.warn('[askAI] Ignored stale assistant turn error:', error);
      }
      return;
    }
    if (aborted && turnMeta.cancellationRecorded) {
      return;
    }
    let errorDisplay = `发生错误: ${formatErrorMessageForDisplay(error)}`;
    if (aborted) errorDisplay = "请求已取消";

    currentAssistantChatShowIndex = ensureAssistantTerminalBubble(currentAssistantChatShowIndex, turnMeta);
    const currentBubble = chat_show.value[currentAssistantChatShowIndex];
    currentBubble.storageId = currentBubble.storageId || createConversationStorageId();
    delete currentBubble.isPreparing;
    delete currentBubble.retryMessage;
    let finalContent;
    let finalReasoningContent;
    if (aborted) {
      finalizeCancelledAssistantTurn(turnMeta);
      finalContent = currentBubble.content;
      finalReasoningContent = currentBubble.reasoning_content;
    } else {
      const terminalNotice = getAssistantTerminalNoticeMarkdown(aborted, errorDisplay);
      finalContent = appendTerminalNoticeToAssistantContent(currentBubble.content, terminalNotice);
      finalReasoningContent = typeof currentBubble.reasoning_content === 'string'
        ? currentBubble.reasoning_content
        : (currentBubble.reasoning_content ? String(currentBubble.reasoning_content) : '');

      currentBubble.content = finalContent;
      currentBubble.reasoning_content = finalReasoningContent;
      currentBubble.status = 'error';
      currentBubble.answerStage = 'process';

      appendFullHistory({
        role: 'assistant',
        storageId: currentBubble.storageId || createConversationStorageId(),
        content: finalContent,
        reasoning_content: finalReasoningContent || null
      });
    }
    scheduleAutoSave({ reason: aborted ? 'assistant-cancelled-error' : 'assistant-error', immediate: true });
    if (turnRemoteCommand) {
      turnRemoteCommand.__remoteTerminalEvent = aborted ? 'assistant.cancelled' : 'assistant.failed';
      turnRemoteCommand.__remoteTerminalPayload = aborted ? {} : { code: 'remote_assistant_failed' };
    }

  } finally {
    try {
      cancelPendingStreamingDisplay?.();

      isModelIterationConfigLocked.value = false;
      if (pendingApplyMcpRequest.value && !isApplyMcpRunning.value) {
        await requestApplyMcpTools(false, 'assistant-turn-finalized');
      }
      cancelPendingStreamingDisplay = null;
      const stillOwnsTurn = activeAssistantTurnMeta === turnMeta;
      const stillOwnsSignal = signalController.value === requestAbortController;
      if (stillOwnsSignal) {
        signalController.value = null;
      }
      if (currentAssistantChatShowIndex > -1 && !turnMeta.cancellationRecorded) {
        const endTime = Date.now();
        chat_show.value[currentAssistantChatShowIndex].endTime = endTime;
        chat_show.value[currentAssistantChatShowIndex].completedTimestamp = new Date().toLocaleString('sv-SE');
      }
      await nextTick();
      focusChatInputIfSafe({ cursor: 'end' });

      const finishingTask = turnMeta.taskConfig;
      if (finishingTask) {
        try {
          const { savedFileName, savedConversationId } = await persistScheduledTaskConversation(finishingTask);
          await window.api.addTaskHistory(finishingTask.id, {
            time: Date.now(),
            status: 'success',
            file: savedFileName,
            conversationId: savedConversationId
          });

          // 自动关闭窗口
          if (finishingTask.autoClose && !turnMeta.bufferedScheduledTasks?.length && !pendingAppendBuffer.value.length && !scheduledTaskQueueSaving && !mobileControlActive.value && !controlTransferPending.value) {
            window.api.windowControl('close-window');
          }
        } catch (taskErr) {
          console.error("Task Finalize Error:", taskErr);
          await window.api.addTaskHistory(finishingTask.id, {
            time: Date.now(),
            status: 'error',
            file: '报错'
          }).catch(() => {});
        } finally {
          if (currentTaskConfig.value === finishingTask) currentTaskConfig.value = null;
        }
      } else {
        scheduleAutoSave({ reason: 'assistant-turn-finalized', immediate: true }); // 普通对话的自动保存
        if (stillOwnsTurn) {
          // 等待自动压缩检测完成，避免与 loading 结束后的缓冲消息续发竞争。
          await maybeAutoCompactAfterTurn();
        }
      }
      if (activeAssistantTurnMeta === turnMeta) {
        // Do not release busy state until this turn has completed every finalizer above.
        // The next buffered turn is started only after ownership is cleared.
        if (turnRemoteCommand && !turnRemoteCommand.__remoteTerminalPayload) {
          turnRemoteCommand.__remoteTerminalEvent = 'assistant.completed';
          turnRemoteCommand.__remoteTerminalPayload = {
            completedAt: new Date().toISOString(),
            revision: currentConversationStorage.value?.revision || 0
          };
        }
      }
    } catch (error) {
      if (turnRemoteCommand) {
        turnRemoteCommand.__remoteTerminalEvent = 'assistant.failed';
        turnRemoteCommand.__remoteTerminalPayload = {code: 'remote_assistant_finalize_failed'};
      }
      console.error('[conversation] assistant finalization failed:', error);
    }
  }
  } finally {
    try {await settleBufferedScheduledTasks(turnMeta);} catch (error) {console.error('[tasks] buffered settlement failed:', error);}
    // This guard also handles failures before the inner network/tool try block is entered.
    try {
      if (activeAssistantTurnMeta === turnMeta || activeLocalExecution.value === turnRemoteCommand) await settleLocalExecution(turnRemoteCommand);
    } finally {
      if (currentTaskConfig.value === turnMeta.taskConfig) currentTaskConfig.value = null;
      if (signalController.value === requestAbortController) signalController.value = null;
      if (activeAssistantTurnMeta === turnMeta) {
        activeAssistantTurnMeta = null;
        loading.value = false;
        syncAutoCloseOnBlurListener();
      }
      turnMeta.resolveSettlement?.();
      nextTick(() => { flushAppendBuffer(); });
    }
  }

};

const cancelAskAI = ({ interjection = false } = {}) => {
  if (!loading.value) {
    return;
  }

  const turnMeta = activeAssistantTurnMeta;
  const cancelledRemoteCommand = activeRemoteCommand.value || activeLocalExecution.value;
  const requestAbortController = signalController.value;
  if (turnMeta) {
    turnMeta.cancelledByUser = true;
    turnMeta.interjected = Boolean(interjection);
  }

  if (requestAbortController) {
    requestAbortController.abort();
  }
  cancelAutoNamingRequest();

  resolvePendingToolApprovals(false);
  resolvePendingChoices(null);
  toolCallControllers.value.forEach((controller) => {
    try {
      controller.abort();
    } catch {
      // ignore abort race
    }
  });

  chat_show.value.forEach(msg => {
    if (!Array.isArray(msg.tool_calls)) return;
    msg.tool_calls.forEach(tc => {
      if (tc.approvalStatus === 'waiting' || tc.approvalStatus === 'executing') {
        tc.approvalStatus = 'rejected';
        tc.result = '[System Note]: Tool call was aborted by user.';
      }
    });
  });

  finalizeCancelledAssistantTurn(turnMeta);
  if (turnMeta) {
    activeAssistantTurnId.value = Math.max(activeAssistantTurnId.value, turnMeta.id) + 1;
    if (activeAssistantTurnMeta === turnMeta) {
      activeAssistantTurnMeta = null;
    }
  } else {
    activeAssistantTurnId.value += 1;
  }
  toolCallControllers.value.clear();
  if (signalController.value === requestAbortController) {
    signalController.value = null;
  }
  loading.value = false;
  syncAutoCloseOnBlurListener();
  scheduleAutoSave({ reason: 'assistant-cancelled', immediate: true });
  if (cancelledRemoteCommand) {
    cancelledRemoteCommand.__remoteTerminalEvent = 'assistant.cancelled';
    cancelledRemoteCommand.__remoteTerminalPayload = {};
  }
  nextTick(() => { flushAppendBuffer(); });
  focusChatInputIfSafe({ cursor: 'end' });
};
const copyText = async (content) => { if (typeof content === 'string' && content) await window.api.copyText(content); };
const reaskAI = async (assistantMessageId = null, remoteCommand = null) => {
  if (!(remoteCommand ? ensureConversationWriteAccess(false) : ensureLocalConversationWriteAccess(true))) return;

  if (loading.value || isReasking) return;
  if (isMcpLoading.value || compacting.value || isPreparingSend.value) {
    showDismissibleMessage.warning(isMcpLoading.value ? '工具加载中，暂不可重新请求' : '当前状态暂不可重新请求');
    return;
  }

  isReasking = true;
  try {
    // The outbound projection never decides how many UI or canonical rows to remove.
    const lastVisibleMessageIndexInFullHistory = fullHistory.value.findLastIndex((message) => (
      message?.role === 'user' || message?.role === 'assistant'
    ));
    if (lastVisibleMessageIndexInFullHistory < 0) {
      showDismissibleMessage.warning('没有可以重新提问的用户消息');
      return;
    }

    const lastVisibleMessage = fullHistory.value[lastVisibleMessageIndexInFullHistory];
    if (lastVisibleMessage.role === 'assistant') {
      const assistantSignature = getComparableRenderableSignature(lastVisibleMessage);
      const hasAssistantMessageId = assistantMessageId !== null && assistantMessageId !== undefined;
      const idMatchedShowIndex = hasAssistantMessageId
        ? chat_show.value.findIndex((message) => message?.role === 'assistant' && message.id === assistantMessageId)
        : -1;
      // IDs are stable for live bubbles. Keep the signature lookup only for legacy callers that
      // cannot provide one; never mutate fullHistory until a UI deletion target is verified.
      const showIndex = hasAssistantMessageId
        ? idMatchedShowIndex
        : findTailUiMessageIndexBySignature(assistantSignature);
      const lastVisibleMessageIndexInShow = chat_show.value.findLastIndex((message) => (
        message?.role === 'user' || message?.role === 'assistant'
      ));
      if (showIndex < 0 || showIndex !== lastVisibleMessageIndexInShow) {
        showDismissibleMessage.warning('消息状态已变化，未重新请求');
        return;
      }

      const verifiedFullIndex = resolveSafeConversationMutationTarget(fullHistory.value, chat_show.value, showIndex);
      if (verifiedFullIndex !== lastVisibleMessageIndexInFullHistory) {
        showDismissibleMessage.warning('消息索引未能安全匹配，未重新请求；请重开会话后重试');
        return;
      }
      // UI identity and canonical/tool identity must name the same tail segment.
      // Never remove a tool bubble while truncating only a different error row.
      chat_show.value.splice(showIndex, 1);
      fullHistory.value.splice(verifiedFullIndex);
    } else if (lastVisibleMessage.role === 'user') {
      // A stale persisted cache can omit this bubble although the outgoing request has it.
      ensureLatestTailUserBubble();
    } else {
      showDismissibleMessage.warning('无法从此消息类型重新提问。');
      return;
    }

    collapsedMessages.value.clear();
    await askAI(true, remoteCommand);
  } finally {
    isReasking = false;
  }
};

// Recovery reads only persisted canonical history and merges an unloaded prefix; it never
// reloads the UI/draft or replaces a dirty in-memory tail.
const conversationMutationRecovery = createConversationMutationRecovery({
  getState: () => ({storage: currentConversationStorage.value, full: fullHistory.value, ui: chat_show.value, lease: conversationLease.value, version: sessionMutationVersion}),
  canMutate: (command) => !loading.value && !compacting.value && !isPreparingSend.value && !isClosingWindow.value && (command ? activeRemoteCommand.value === command && ensureConversationWriteAccess(false) : !activeRemoteCommand.value && ensureLocalConversationWriteAccess(false)),
  readHistory: (storage) => window.api.openConversation({dirPath: storage.dirPath, reference: storage.conversationId, activeOnly: false, pageSize: 0}),
  apply: ({fullHistory: merged, uiMessages, loadedFromOrdinal}) => {
    fullHistory.value = merged;
    // Keep live message object identities: a concurrent renderer event must not select a new row.
    uiMessages.forEach((message, index) => {if (message.storageId) chat_show.value[index].storageId = message.storageId;});
    if (loadedFromOrdinal !== null) currentConversationStorage.value = {...currentConversationStorage.value, loadedFromOrdinal};
  },
  mutate: (index, command, action) => action.type === 'edit'
    ? handleEditMessage(index, action.content, command, true) : deleteMessage(index, command, true),
  onFailure: (action) => {
    if (action.type === 'delete') showDismissibleMessage.warning('消息关联无法唯一确认，已阻止删除；未保存内容保持不变，请稍后重试');
  }
});

const resolveLiveConversationMutationTarget = (index) => {
  // A paged or compacted view cannot establish global uniqueness from live rows alone.
  const storage = currentConversationStorage.value;
  const allowUnlinkedAttachmentProjection = !storage?.conversationId || (!storage.isPaged
    && !fullHistory.value.some(message => message?.role === 'compaction'));
  return resolveSafeConversationMutationTarget(fullHistory.value, chat_show.value, index, {allowUnlinkedAttachmentProjection});
};

const deleteMessage = (index, remoteCommand = null, recovered = false) => {
  if (!(remoteCommand ? ensureConversationWriteAccess(false) : ensureLocalConversationWriteAccess(true))) return;

  if (loading.value || compacting.value) {
    showDismissibleMessage.warning(compacting.value ? '压缩进行中，暂不可编辑历史' : '请等待当前回复完成后再操作');
    return;
  }
  if (index < 0 || index >= chat_show.value.length) return;

  const msgToDeleteInShow = chat_show.value[index];
  if (msgToDeleteInShow?.role === 'system') {
    showDismissibleMessage.info('系统提示词不能被删除');
    return;
  }

  const fullIndex = resolveLiveConversationMutationTarget(index);
  if (fullIndex < 0) {
    if (!recovered && currentConversationStorage.value?.conversationId) return conversationMutationRecovery.recover(msgToDeleteInShow, remoteCommand);
    showDismissibleMessage.warning('消息关联无法唯一确认，已阻止删除；未保存内容保持不变');
    return;
  }
  const ui = new Set();
  const full = new Set();
  collectDeletion(chat_show.value, index, ui);
  collectDeletion(fullHistory.value, fullIndex, full);
  return applyDeletion(ui, full);
};

// Both projections can contain different numbers of tool results and media rows.
function collectDeletion(messages, index, indices) {
  indices.add(index);
  const message = messages[index];
  if (message?.role !== 'assistant' || !message.tool_calls?.length) return;
  const calls = new Set(message.tool_calls.map(call => call?.id).filter(Boolean));
  let cursor = index + 1;
  while (messages[cursor]?.role === 'tool' && calls.has(messages[cursor].tool_call_id)) {
    indices.add(cursor++);
  }
  while (isToolMediaMessage(messages[cursor]) && calls.has(messages[cursor].sourceToolCallId)) {
    indices.add(cursor++);
  }
}

function applyDeletion(ui, full) {
  const descending = (a, b) => b - a;
  const deleted = [...ui].sort(descending);
  for (const index of [...full].sort(descending)) fullHistory.value.splice(index, 1);
  for (const index of deleted) chat_show.value.splice(index, 1);
  markOutermostCanRestore();
  const newCollapsedMessages = new Set();
  for (const index of collapsedMessages.value) {
    if (!ui.has(index)) newCollapsedMessages.add(index - deleted.filter(i => i < index).length);
  }
  collapsedMessages.value = newCollapsedMessages;

  focusedMessageIndex.value = null;
  scheduleAutoSave({ reason: 'message-deleted', immediate: true });
  return true;
};

async function deleteSelectedWork() {
  const items = selectedSteps.value;
  const folded = workMenu.value?.folded;
  if (!items.length || !ensureLocalConversationWriteAccess(true)) return;
  const busy = () => loading.value || compacting.value || editingMessageId.value != null;
  if (busy()) return showDismissibleMessage.warning('请先完成回复、压缩或编辑再删除');
  workSelection.cancel();
  try {
    await ElMessageBox.confirm(folded ? '删除这组工作过程？正式回复将保留。' : `删除选中的 ${items.length} 条工作消息及关联工具结果？`,
      '删除工作过程', { confirmButtonText: '删除', cancelButtonText: '取消', type: 'warning' });
  } catch {
    return;
  }
  if (!ensureLocalConversationWriteAccess(true)) return;
  const changed = () => showDismissibleMessage.warning('无法确认所选消息，未删除。请重新选择');
  if (busy() || items.some(item => chat_show.value[item.index] !== item.message)) return changed();
  const ui = new Set();
  const full = new Set();
  let reasoning = null;
  for (const { message, index, mode } of items) {
    if (ui.has(index)) continue; // Already covered by its selected tool call.
    const target = resolveLiveConversationMutationTarget(index);
    if (target < 0 || full.has(target) || message.role === 'system') return changed();
    if (mode === 'reasoning') {
      reasoning = { message, source: fullHistory.value[target] };
      continue;
    }
    collectDeletion(chat_show.value, index, ui);
    collectDeletion(fullHistory.value, target, full);
  }
  // A final answer and its work-only reasoning share one source record.
  if (reasoning) {
    reasoning.message.reasoning_content = '';
    reasoning.source.reasoning_content = null;
  }
  applyDeletion(ui, full);
}

const clearHistory = async () => {
  if (!ensureLocalConversationWriteAccess(true)) return;

  if (loading.value) {
    return;
  }

  try {
    await killAllRunningSubAgentsForCurrentConversation();
  } catch (e) {
    console.warn('[Sub-Agent] Kill-on-clear failed:', e);
  }

  cancelConversationStartJump();
  const systemPromptFromConfig = currentConfig.value.prompts[CODE.value]?.prompt;
  const systemPromptFromHistory = fullHistory.value.find((message) => message?.role === 'system');
  const systemPromptToKeep = systemPromptFromConfig || systemPromptFromHistory
    ? { role: 'system', content: systemPromptFromConfig || systemPromptFromHistory.content }
    : null;

  if (systemPromptToKeep) {
    replaceFullHistory([systemPromptToKeep]);
    chat_show.value = [{ ...systemPromptToKeep, id: messageIdCounter.value++ }];
  } else {
    replaceFullHistory([]);
    chat_show.value = [];
  }
  currentSystemPrompt.value = systemPromptToKeep?.content ?? '';

  collapsedMessages.value.clear();
  messageRefs.clear();
  focusedMessageIndex.value = null;
  taskList.value = [];
  taskPanelVisible.value = false;
  pendingAppendBuffer.value = [];
  clearSubAgentSessionState();
  conversationOwnerId.value = '';
  ensureConversationOwnerId();
  cancelAutoNamingRequest();
  await releaseCurrentConversationLease();
  currentConversationStorage.value = null;
  temporaryConversation.value = false;
  conversationReadOnly.value = false;
  conversationLeasePending.value = false;
  defaultConversationName.value = "";
  chatInputRef.value?.focus({ cursor: 'end' });
  showDismissibleMessage.success('历史记录已清除');
};

function toggleMcpServerSelection(serverId) {
  const index = tempSessionMcpServerIds.value.indexOf(serverId);
  if (index === -1) {
    tempSessionMcpServerIds.value.push(serverId);
  } else {
    tempSessionMcpServerIds.value.splice(index, 1);
  }
}

async function handleQuickMcpToggle(serverId) {
  const index = sessionMcpServerIds.value.indexOf(serverId);
  if (index === -1) {
    sessionMcpServerIds.value.push(serverId);
  } else {
    sessionMcpServerIds.value.splice(index, 1);
  }

  tempSessionMcpServerIds.value = [...sessionMcpServerIds.value];

  await requestApplyMcpTools(false, 'quick-toggle');
}

const focusOnInput = () => {
  setTimeout(() => {
    chatInputRef.value?.focus({ cursor: 'end' });
  }, 100);
};

const handleCancelToolCall = (toolCallId) => {
  const controller = toolCallControllers.value.get(toolCallId);
  if (controller) {
    controller.abort();
    chat_show.value.forEach(msg => {
      if (msg.tool_calls) {
        msg.tool_calls.forEach(tc => {
          if (tc.id === toolCallId && tc.approvalStatus === 'executing') {
            tc.approvalStatus = 'rejected';
            tc.result = '[System Note]: Tool call was aborted by user.';
          }
        });
      }
    });
    showDismissibleMessage.info('已发送取消请求');
  }
};

function getDisplayTypeName(type) {
  if (!type) return '';
  const streamableHttpRegex = /^streamable[\s_-]?http$/i;
  const lowerType = type.toLowerCase();

  if (lowerType === 'builtin') {
    return "内置";
  }

  if (streamableHttpRegex.test(lowerType) || lowerType === 'http') {
    return "可流式 HTTP";
  }

  else return type
}

const handleSaveModel = async (modelToSave) => {
  if (!CODE.value || !currentConfig.value.prompts[CODE.value]) {
    showDismissibleMessage.warning('无法保存模型，因为当前不是一个已定义的智能体。');
    return;
  }

  try {
    const result = await window.api.saveSetting(`prompts.${CODE.value}.model`, modelToSave);
    changeModel_page.value = false;
    if (result && result.success) {
      currentConfig.value.prompts[CODE.value].model = modelToSave;
      showDismissibleMessage.success(`模型已为智能体 "${CODE.value}" 保存成功！`);
    } else {
      throw new Error(result?.message || '保存失败');
    }
  } catch (error) {
    console.error("保存模型失败:", error);
    showDismissibleMessage.error(`保存模型失败: ${error.message}`);
  }

  changeModel_page.value = false;
};

const handleGlobalImageError = (event) => {
  const img = event.target;

  if (!(img instanceof HTMLImageElement) || !img.closest('.markdown-wrapper')) {
    return;
  }

  event.preventDefault();

  const originalSrc = img.src;

  if (img.parentNode && img.parentNode.classList.contains('image-error-container')) {
    return;
  }

  const container = document.createElement('div');
  container.className = 'image-error-container';
  container.title = '图片加载失败，点击重试';

  const svgIcon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svgIcon.setAttribute('viewBox', '0 0 24 24');
  svgIcon.innerHTML = `<path d="M21 19V5c0-1.1-.9-2-2-2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2zM8.5 13.5l2.5 3.01L14.5 12l4.5 6H5l3.5-4.5z" fill="currentColor"></path>`;

  const textLabel = document.createElement('span');
  textLabel.textContent = 'Image';

  container.appendChild(svgIcon);
  container.appendChild(textLabel);

  if (img.parentNode) {
    img.parentNode.replaceChild(container, img);
  }

  container.onclick = (e) => {
    e.stopPropagation();
    const newImg = document.createElement('img');
    newImg.src = `${originalSrc}?t=${new Date().getTime()}`;
    if (container.parentNode) {
      container.parentNode.replaceChild(newImg, container);
    }
  };
};

const handleGlobalKeyDown = (event) => {
  const isCtrl = event.ctrlKey || event.metaKey;

  // 1. 保存功能 (Ctrl + S) - 保持原有逻辑
  const isSaveKey = event.key?.toLowerCase() === 's' || event.code === 'KeyS';
  if (isCtrl && isSaveKey) {
    event.preventDefault();

    if (loading.value) {
      showDismissibleMessage.warning('请等待 AI 回复完成后再保存');
      return;
    }

    // Element Plus keeps closed dialogs mounted; only a visible modal may block.
    if (hasVisibleElement('.el-dialog, .el-message-box')) {
      return;
    }
    handleSaveAction();
    return;
  }

  // Ctrl + T: 切换任务进度面板
  if (isCtrl && event.key.toLowerCase() === 't') {
    event.preventDefault();
    taskPanelVisible.value = !taskPanelVisible.value;
    return;
  }

  // 2. 缩放快捷键控制
  if (isCtrl) {
    // 重置缩放 (Ctrl + 0)
    if (event.key === '0') {
      event.preventDefault();
      applyZoomFactor(1);
      if (currentConfig.value) currentConfig.value.zoom = zoomLevel.value;
      showDismissibleMessage.info('缩放已重置 (100%)');
      return;
    }

    // 放大 (Ctrl + = 或 Ctrl + +)
    // 注意：在大多数键盘上，+ 号位于 = 键上，不按 Shift 时 key 为 '='
    if (event.key === '=' || event.key === '+') {
      event.preventDefault();
      applyZoomFactor(zoomLevel.value + 0.1);
      if (currentConfig.value) currentConfig.value.zoom = zoomLevel.value;
      showDismissibleMessage.info(`缩放: ${Math.round(zoomLevel.value * 100)}%`);
      return;
    }

    // 缩小 (Ctrl + -)
    if (event.key === '-') {
      event.preventDefault();
      applyZoomFactor(zoomLevel.value - 0.1);
      if (currentConfig.value) currentConfig.value.zoom = zoomLevel.value;
      showDismissibleMessage.info(`缩放: ${Math.round(zoomLevel.value * 100)}%`);
      return;
    }
  }
};

const handleOpenSearch = () => {
  if (textSearchInstance) {
    textSearchInstance.show();
  }
};

// Reuse the visible-message projection so hidden compacted history also leaves the
// navigation DOM. Keep original chat_show indexes for edit/delete/navigation compatibility.
const TIMELINE_ROW_PX = 18;
const timelineScrollTop = ref(0);
const timelineClientHeight = ref(600);
const navMessages = computed(() => timelineEntries.value
  .filter(row => {
    const message = row.reply?.message || row.message;
    return message?.role && message.role !== 'system';
  })
  .map(row => {
    const message = row.reply?.message || row.message;
    const rowId = row.viewportId ?? row.reply?.message?.id ?? row.message?.id;
    return {
      id: rowId,
      rowId,
      rowKind: row.kind,
      role: message.role,
      message,
      originalIndex: row.index,
      navKind: message.role === 'compaction' ? 'compaction' : 'normal'
    };
  })
);
const visibleTimelineRows = computed(() => {
  const start = Math.max(0, Math.min(navMessages.value.length - 1, Math.floor(timelineScrollTop.value / TIMELINE_ROW_PX) - 6));
  const count = Math.ceil(timelineClientHeight.value / TIMELINE_ROW_PX) + 12;
  return navMessages.value.slice(start, start + count).map((message, index) => ({...message, top: (start + index) * TIMELINE_ROW_PX}));
});
const syncTimelineViewport = (element = navTimelineScrollerRef.value) => {
  if (!element) return;
  timelineScrollTop.value = element.scrollTop;
  if (element.clientHeight) timelineClientHeight.value = element.clientHeight;
};
watch(navTimelineScrollerRef, (element, _, cleanup) => {
  if (!element) return;
  syncTimelineViewport(element);
  const observer = new ResizeObserver(() => syncTimelineViewport(element));
  observer.observe(element);
  cleanup(() => observer.disconnect());
}, {flush: 'post'});



const getMessagePreviewText = (message) => {
  let text = '';

  if (message?.role === 'compaction' || message?.navKind === 'compaction') {
    text = message.summary || (typeof message.content === 'string' ? message.content : '上下文已压缩');
    text = String(text || '').replace(/\s+/g, ' ').trim();
    return text.length > 40 ? `${text.slice(0, 40)}…` : (text || '上下文已压缩');
  }

  // 1. 尝试获取文本内容
  if (typeof message.content === 'string') {
    text = message.content;
  } else if (Array.isArray(message.content)) {
    const textPart = message.content.find(p => p.type === 'text' && p.text && p.text.trim());
    if (textPart) {
      text = textPart.text;
    } else {
      // 2. 如果没有文本，查找附件/图片
      const filePart = message.content.find(p => p.type === 'file' || p.type === 'input_file');
      const imgPart = message.content.find(p => p.type === 'image_url');
      const audioPart = message.content.find(p => p.type === 'input_audio');

      if (filePart) {
        // 优先显示文件名
        text = `[文件] ${filePart.filename || filePart.name || '未知文件'}`;
      } else if (imgPart) {
        text = '[图片]';
      } else if (audioPart) {
        text = '[语音消息]';
      }
    }
  }

  // 3. 如果还是空的，检查工具调用
  if (!text && message.tool_calls && message.tool_calls.length > 0) {
    const toolNames = message.tool_calls.map(t => t.name).join(', ');
    text = `调用工具: ${toolNames}`;
  }

  // 4. AI 思考中状态
  if (!text && message.role === 'assistant' && message.status === 'thinking') {
    text = '思考中...';
  }

  // 5. 兜底
  if (!text) text = message.role === 'user' ? '用户消息' : 'AI 回复';

  // 截断，防止太长
  return text.slice(0, 30) + (text.length > 30 ? '...' : '');
};

// 2. 滚动到指定消息
const scrollToNavMessage = async (nav) => {
  if (!nav) return false;
  if (nav.rowKind !== 'work') return scrollToMessageByIndex(nav.originalIndex);
  cancelConversationStartJump();
  const requestId = ++navigationScrollRequestId;
  isSticky.value = false;
  isAtBottom.value = false;
  showScrollToBottomButton.value = true;
  if (!chatViewport.reveal(nav.rowId)) return false;
  await nextTick();
  const container = chatContainerRef.value?.$el;
  const element = container?.querySelector(`.chat-virtual-row[data-timeline-row-id="${nav.rowId}"]`);
  if (container && element && requestId === navigationScrollRequestId) {
    const viewportOffset = getMessageViewportOffset(container, element);
    if (Math.abs(viewportOffset) > NAVIGATION_SCROLL_ALIGNMENT_TOLERANCE) {
      withTemporaryAutoScroll(container, () => {
        container.scrollTop = getContainerRelativeScrollTop(container, element);
        lastKnownChatScrollTop = container.scrollTop;
      });
    }
    focusedMessageIndex.value = nav.originalIndex;
    centerActiveNavNode(nav.originalIndex);
    return true;
  }
  return false;
};

const scrollToMessageByIndex = async (index) => {
  cancelConversationStartJump();
  const targetId = chat_show.value[index]?.id;
  if (targetId === undefined || targetId === null) return false;

  const requestId = ++navigationScrollRequestId;
  let didResolveTarget = false;
  if (!getMessageElementByIndex(index)) {
    isSticky.value = false;
    const parent = workTimeline.value.parents.get(targetId);
    if (parent) setWorkExpanded(parent, true);
    if (!chatViewport.reveal(parent ?? targetId)) return false;
    await nextTick();
  }
  // Explicit navigation only: compute against the actual scrollport and correct layout shifts
  // across two subsequent frames. No background polling survives this click.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (requestId !== navigationScrollRequestId) return false;
    const currentIndex = chat_show.value.findIndex((message) => message?.id === targetId);
    const container = chatContainerRef.value?.$el;
    const element = currentIndex >= 0 ? getMessageElementByIndex(currentIndex) : null;
    if (container && element) {
      didResolveTarget = true;
      isSticky.value = false;
      isAtBottom.value = false;
      showScrollToBottomButton.value = true;
      const viewportOffset = getMessageViewportOffset(container, element);
      if (Math.abs(viewportOffset) > NAVIGATION_SCROLL_ALIGNMENT_TOLERANCE) {
        withTemporaryAutoScroll(container, () => {
          container.scrollTop = getContainerRelativeScrollTop(container, element);
          lastKnownChatScrollTop = container.scrollTop;
        });
      }
      focusedMessageIndex.value = currentIndex;
      centerActiveNavNode(currentIndex);
    }
    if (attempt === 2) break;
    await nextTick();
    await nextAnimationFrame();
  }
  return didResolveTarget;
};
</script>

<template>
  <template v-if="!conversationUiHidden">
  <main>
    <div v-if="backgroundLoadState === 'ready' && windowBackgroundImage" class="window-bg-base"></div>
    <div class="window-bg-layer" :class="{ 'is-visible': backgroundLoadState === 'ready' && !!windowBackgroundImage }" :style="{
      backgroundImage: backgroundLoadState === 'ready' && windowBackgroundImage ? `url('${windowBackgroundImage}')` : 'none',
      opacity: backgroundLoadState === 'ready' && windowBackgroundImage ? windowBackgroundStyle.backgroundOpacity : 0,
      filter: `blur(${windowBackgroundStyle.backgroundBlur}px)`
    }">
    </div>
    <el-container class="app-container" :class="{ 'has-bg': backgroundLoadState === 'ready' && !!windowBackgroundImage }">
      <TitleBar :favicon="favicon" :promptName="CODE" :conversationName="defaultConversationName"
        :isAlwaysOnTop="isAlwaysOnTop" :autoCloseOnBlur="autoCloseOnBlur" :isDarkMode="currentConfig.isDarkMode"
        :os="currentOS" @save-window-size="handleSaveWindowSize" @save-session="handleSaveSession"
        @toggle-pin="handleTogglePin" @toggle-always-on-top="handleToggleAlwaysOnTop" @minimize="handleMinimize"
        @maximize="handleMaximize" @close="handleCloseWindow" @hide-to-tray="hideConversationToTray" />
      <ChatHeader :modelMap="modelMap" :model="model" :model-logo="currentModelLogo" :model-logo-request-id="modelLogoRequestId" :is-mcp-loading="isMcpLoading" :systemPrompt="currentSystemPrompt"
        :has-task-tool="hasTaskMcpTool" :task-panel-visible="taskPanelVisible" :task-status="taskOverallStatus"
        @cancel-mcp="cancelMcpLoading" @open-model-dialog="handleOpenModelDialog" @show-system-prompt="handleShowSystemPrompt"
        @model-logo-error="handleModelLogoError"
        @toggle-task-panel="taskPanelVisible = !taskPanelVisible" />

      <TaskPanel :tasks="taskList" :visible="taskPanelVisible" @close="taskPanelVisible = false" />

      <div class="main-area-wrapper">
        <div class="chat-scroll-stage">
          <el-main ref="chatContainerRef" class="chat-main custom-scrollbar" @click="handleMainClick"
            @wheel.passive="markUserScrollIntent" @touchstart.passive="markUserScrollIntent"
            @pointerdown="markUserScrollIntent" @scroll="handleScroll">
            <div class="chat-virtual-stage" :style="{height: `${viewportHeight}px`}">
            <div v-for="row in viewportRows" :key="row.id" :ref="el => chatViewport.setRow(row.id, el)"
              :data-timeline-row-id="row.id" class="chat-virtual-row" :class="{ 'chat-virtual-row--selected': selectedTimelineMessageId === row.reply?.message.id || selectedTimelineMessageId === row.message.id || row.items?.some(entry => entry.message.id === selectedTimelineMessageId) }" :style="{top: `${row.top}px`}">
            <div :class="{ 'assistant-turn': row.kind === 'work' }">
              <header v-if="row.kind === 'work'" class="turn-author">
                <img :src="AIAvart" alt="AI" @click="onAvatarClick('assistant', $event)" />
                <div>
                  <strong>{{ row.identity.aiName || row.reply?.message.aiName || CODE || 'Assistant' }}</strong>
                  <span v-if="row.identity.voiceName"> ({{ row.identity.voiceName }})</span>
                  <time>{{ formatTimestamp(row.identity.startTime || row.identity.timestamp || row.identity.completedTimestamp) }}</time>
                </div>
              </header>
              <div :class="{ 'turn-surface': row.kind === 'work' }">
              <section v-if="row.kind === 'work'" :data-work-index="row.index" class="work-process" @contextmenu="workSelection.context(row, $event)">
                <button type="button" class="work-process-toggle" :aria-expanded="expandedWork.has(row.id)"
                  :class="{ 'is-running': row.heading.active }" aria-label="工作过程" @click="toggleWork(row.id, $event)">
                  <svg class="work-chevron" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
                    <path d="M6 3.5 10.5 8 6 12.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
                  </svg>
                  <span class="work-process-label">{{ row.heading.text === '工作过程' && row.heading.elapsed ? '工作了' : row.heading.text }}</span>
                  <span v-if="row.heading.elapsed" class="work-process-time">{{ row.heading.elapsed }}</span>
                </button>
                <div v-if="expandedWork.has(row.id)" class="work-steps" @pointerdown.capture="workSelection.begin(row, $event)">
                <ChatMessage v-for="({ message, index, mode }, step) in row.items" :key="message.id"
                  :ref="el => { workSelection.bindStep(message, el); if (mode !== 'reasoning') setMessageRef(el, message.id) }"
                  :class="{ 'work-selected': selectedSteps.length > 1 && workRange.id === row.id && step >= workRange.start && step <= workRange.end }" :message="message"
                  :process-mode="mode" :index="index" :is-last-message="index === chat_show.length - 1"
                  :is-loading="loading" :is-auto-approve="isAutoApproveTools" :is-dark-mode="currentConfig.isDarkMode"
                  :user-avatar="UserAvart" :user-nickname="userNickname" :ai-avatar="AIAvart"
                  :is-selected="selectedTimelineMessageId === message.id && selectedTimelineMode === mode"
                  @select-message="workSelection.click(row, step, $event)"
                  @delete-message="handleDeleteMessage" @copy-text="handleCopyText" @re-ask="handleReAsk"
                  @fork-message="onForkMessage" @edit-message-requested="handleEditStart" @edit-finished="handleEditEnd"
                  @edit-message="handleEditMessage" @cancel-tool-call="handleCancelToolCall" @restore-compact="handleRestoreCompact" />
                </div>
                <button v-if="expandedWork.has(row.id)" type="button" class="work-process-collapse" aria-label="折叠工作过程"
                  @click.stop="toggleWork(row.id, $event, true)">
                  <svg class="work-collapse-chevron" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
                    <path d="M6 3.5 10.5 8 6 12.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
                  </svg>
                  <span>折叠工作过程</span>
                </button>
              </section>
              <ChatMessage v-if="row.reply" :key="row.reply.message.id" :joined="row.kind === 'work'" :is-auto-approve="isAutoApproveTools"
              :ref="el => setMessageRef(el, row.reply.message.id)" :message="row.reply.message"
              :index="row.reply.index" :is-last-message="row.reply.index === chat_show.length - 1" :is-loading="loading"
              :user-avatar="UserAvart" :user-nickname="userNickname" :ai-avatar="AIAvart" :is-collapsed="isCollapsed(row.reply.index)"
              :hide-reasoning="row.reply.hideReasoning" :is-selected="selectedTimelineMessageId === row.reply.message.id && !selectedTimelineMode"
              @select-message="selectTimelineMessage(row.reply.message.id)"
              :is-dark-mode="currentConfig.isDarkMode" @delete-message="handleDeleteMessage" @copy-text="handleCopyText"
              @re-ask="handleReAsk" @toggle-collapse="handleToggleCollapse" @show-system-prompt="handleShowSystemPrompt"
              @avatar-click="onAvatarClick" @fork-message="onForkMessage" @edit-message-requested="handleEditStart" @edit-finished="handleEditEnd"
              @edit-message="handleEditMessage" @cancel-tool-call="handleCancelToolCall"
              @restore-compact="handleRestoreCompact" />
              </div>
              <div v-if="row.kind === 'work'" class="turn-footer">
                <el-button v-if="row.reply && canCollapseTurn(row)" class="turn-collapse-btn" size="small" circle
                  :aria-label="isCollapsed(row.reply.index) ? '展开消息' : '折叠消息'"
                  :icon="isCollapsed(row.reply.index) ? CaretBottom : CaretTop"
                  @click="handleToggleCollapse(row.reply.index, $event)" />
                <span v-if="turnTokenUsageText(row)" class="turn-token-usage">{{ turnTokenUsageText(row) }}</span>
              </div>
            </div>
            </div>
            </div>
          </el-main>
          <Teleport to="body">
            <div v-if="workMenu && selectedSteps.length" class="work-selection-menu" :class="{ folded: workMenu.folded }"
              :style="{ left: workMenu.left, top: workMenu.top }" @contextmenu.prevent>
              <button v-if="workMenu.folded" @click="expandSelectedWork">展开</button>
              <template v-else>
                <button @click="copySelectedWork()">复制</button>
                <button @click="copySelectedWork(true)">截图</button>
              </template>
              <button class="danger" @click="deleteSelectedWork">{{ workMenu.folded ? '全部删除' : '删除' }}</button>
            </div>
          </Teleport>
          <div class="chat-edge-feather chat-edge-feather--top" aria-hidden="true"></div>
          <div class="chat-edge-feather chat-edge-feather--bottom" aria-hidden="true"></div>
        </div>

        <div class="unified-nav-sidebar" v-if="chat_show.length > 0">

          <!-- 上部控制区 -->
          <div class="nav-group top">
            <el-tooltip content="回到顶部" placement="left" :show-after="500">
              <div class="nav-mini-btn" @click="scrollToTop">
                <el-icon :size="16">
                  <svg viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg" fill="currentColor">
                    <path
                      d="M199.36 572.768a31.904 31.904 0 0 0 22.624-9.376l294.144-294.144 285.728 285.728a31.968 31.968 0 1 0 45.248-45.248L538.752 201.376a32 32 0 0 0-45.28 0L176.704 518.144a31.968 31.968 0 0 0 22.656 54.624z m339.424-115.392a32 32 0 0 0-45.28 0L176.736 774.144a31.968 31.968 0 1 0 45.248 45.248l294.144-294.144 285.728 285.728a31.968 31.968 0 1 0 45.248-45.248l-308.32-308.352z">
                    </path>
                  </svg>
                </el-icon>
              </div>
            </el-tooltip>
            <el-tooltip content="上一条消息" placement="left" :show-after="500">
              <div class="nav-mini-btn" @click="navigateToPreviousMessage">
                <el-icon>
                  <ArrowUp />
                </el-icon>
              </div>
            </el-tooltip>
          </div>

          <div class="nav-timeline-area">
            <div ref="navTimelineScrollerRef" class="timeline-scroller no-scrollbar" @scroll.passive="syncTimelineViewport($event.currentTarget)">
              <div class="timeline-virtual-stage" :style="{height: `${navMessages.length * TIMELINE_ROW_PX}px`}">
              <div v-for="msg in visibleTimelineRows" :key="msg.id" class="timeline-node-wrapper" :style="{top: `${msg.top}px`}"
                :data-original-index="msg.originalIndex" @click="scrollToNavMessage(msg)">
                <el-tooltip :content="getMessagePreviewText(msg.message)" placement="left" :show-after="200" :enterable="false"
                  effect="dark">
                  <div class="timeline-node" :class="[
                    msg.role,
                    msg.navKind === 'archived' ? 'archived' : '',
                    { 'active': focusedMessageIndex === msg.originalIndex }
                  ]" :data-role-label="msg.role === 'compaction' ? '压' : (msg.role === 'user' ? '你' : 'AI')">
                  </div>
                </el-tooltip>
              </div>
              </div>
            </div>
          </div>

          <!-- 下部控制区 -->
          <div class="nav-group bottom">
            <el-tooltip :content="nextButtonTooltip" placement="left" :show-after="500">
              <div class="nav-mini-btn" @click="navigateToNextMessage">
                <el-icon>
                  <ArrowDown />
                </el-icon>
              </div>
            </el-tooltip>

            <el-tooltip content="跳到底部" placement="left" :show-after="500">
              <div class="nav-mini-btn"
                @click="forceScrollToBottom">
                <el-icon :size="16">
                  <svg viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg" fill="currentColor">
                    <path
                      d="M493.504 558.144a31.904 31.904 0 0 0 45.28 0l308.352-308.352a31.968 31.968 0 1 0-45.248-45.248L516.16 490.272 221.984 196.128a31.968 31.968 0 1 0-45.248 45.248l316.768 316.768z m308.384-97.568L516.16 746.304 222.016 452.16a31.968 31.968 0 1 0-45.248 45.248l316.768 316.768a31.904 31.904 0 0 0 45.28 0l308.352-308.352a32 32 0 1 0-45.28-45.248z">
                    </path>
                  </svg>
                </el-icon>
              </div>
            </el-tooltip>
          </div>

        </div>

        <ChatInput ref="chatInputRef" v-model:prompt="prompt" v-model:fileList="fileList"
          v-model:selectedVoice="selectedVoice" v-model:tempReasoningEffort="tempReasoningEffort" :loading="loading || compacting" :write-locked="conversationReadOnly || mobileControlActive || controlTransferPending || desktopTakeoverPending || conversationLeasePending || isClosingWindow" :remote-controlled="mobileControlActive" :takeover-pending="desktopTakeoverPending" @takeover-session="requestDesktopTakeover"
          :ctrlEnterToSend="currentConfig.CtrlEnterToSend" :layout="inputLayout" :voiceList="currentConfig.voiceList"
          :is-mcp-active="isMcpActive" :all-mcp-servers="availableMcpServers" :active-mcp-ids="sessionMcpServerIds"
          :active-skill-ids="sessionSkillIds" :all-skills="allSkillsList"
          :compacting="compacting" :compact-progress="compactProgress" :compact-config="compactConfig"
          :prompt-token-breakdown="promptTokenBreakdown" :can-restore-compact="canRestoreCompact"
          :conversation-storage="currentConversationStorage" :conversation-title="defaultConversationName || currentConversationStorage?.title || ''"
          :local-conversation-directory="currentConfig.webdav?.localChatPath || ''"
          @submit="handleSubmit" @cancel="handleCancel"
          @clear-history="handleClearHistory" @remove-file="handleRemoveFile" @upload="handleUpload"
          @send-audio="handleSendAudio" @open-mcp-dialog="handleOpenMcpDialog" @pick-file-start="handlePickFileStart"
          @toggle-mcp="handleQuickMcpToggle" @toggle-skill="handleQuickSkillToggle"
          @open-skill-dialog="toggleSkillDialog" :append-buffer="pendingAppendBuffer" :sub-agent-tasks="subAgentTasks"
          :sub-agent-details="subAgentDetails"
          @cancel-buffer="removeBufferedMessage" @stop-subagent="stopSubAgentFromInput"
          @acknowledge-subagent="acknowledgeSubAgentFromInput"
          @acknowledge-all-subagents="acknowledgeAllFinishedSubAgentsFromInput"
          @rerun-subagent="rerunSubAgentFromInput"
          @open-subagent-detail="openSubAgentDetailFromInput" @close-subagent-detail="closeSubAgentDetailFromInput"
          @open-compact-dialog="handleOpenCompactDialog"
          @run-compact="handleRunCompactWithConfig"
          @cancel-compact="handleCancel"
          @clear-compact-history="handleClearCompactHistory"
          @save-compact-config="handleSaveCompactConfig"
          @apply-compact-advanced-global="handleApplyCompactAdvancedGlobal"
          @reset-compact-config="handleResetCompactConfig"
          @refresh-compact-context="handleRefreshCompactContext"
          @restore-compact="handleRestoreCompact" />
      </div>
    </el-container>
  </main>

  <el-dialog v-if="pendingApproval && !approvalMinimized" :key="pendingApproval.id"
    :model-value="true" class="chat-glass tool-approval-dialog" modal-class="chat-glass-overlay"
    append-to-body :show-close="false" :lock-scroll="false" :close-on-click-modal="false"
    title="工具调用审批" width="min(460px, calc(100vw - 32px))" @close="approvalMinimized = true">
    <template #header>
      <div class="approval-heading">
        <strong>工具调用审批</strong>
        <span v-if="pendingToolApprovals.size > 1">{{ pendingToolApprovals.size }} 项待审批</span>
        <button type="button" @click="approvalMinimized = true">稍后处理</button>
      </div>
    </template>
    <div class="approval-name"><el-icon><Tools /></el-icon><bdi>{{ pendingApproval.name }}</bdi></div>
    <pre class="approval-args custom-scrollbar" tabindex="0" aria-label="调用参数">{{ approvalArguments }}</pre>
    <template #footer>
      <div class="approval-actions">
        <button type="button" @click="handleToolApproval(pendingApproval.id, false)">拒绝</button>
        <button type="button" class="approve-once" @click="handleToolApproval(pendingApproval.id, true)">允许本次</button>
      </div>
    </template>
  </el-dialog>
  <Teleport to="body">
    <button v-if="pendingApproval && approvalMinimized" type="button" class="approval-launcher chat-glass"
      @click="approvalMinimized = false">待审批工具 · {{ pendingToolApprovals.size }}</button>
    <aside v-if="pendingChoice && hiddenChoiceId !== pendingChoice.id"
      class="work-choice-dialog" role="dialog" aria-label="需要你的选择">
      <header><strong>需要你的选择</strong><button type="button" @click="hiddenChoiceId = pendingChoice.id">暂时收起</button></header>
      <ChoiceCard :key="pendingChoice.id" :questions="pendingChoice.questions"
        @submit="payload => handleChoiceSubmit(pendingChoice.id, payload)" />
    </aside>
    <button v-else-if="pendingChoice" type="button" class="work-choice-launcher"
      @click="hiddenChoiceId = null">回答待定问题</button>
  </Teleport>

  <ModelSelectionDialog v-model="changeModel_page" :modelList="modelList" :currentModel="model"
    :provider-collapse-states="modelDialogProviderCollapseStates"
    @update:provider-collapse-states="handleProviderCollapseStatesChange"
    @select="handleChangeModel" @save-model="handleSaveModel" />

  <el-dialog v-model="systemPromptDialogVisible" title="" class="system-prompt-dialog chat-glass" modal-class="chat-glass-overlay" width="60%"
    :show-close="false" :lock-scroll="false" :append-to-body="true" center :close-on-click-modal="true"
    :close-on-press-escape="true">
    <template #header="{ close, titleId, titleClass }">
      <div style="display: none;"></div>
    </template>
    <el-input v-model="systemPromptContent" type="textarea" :autosize="{ minRows: 4, maxRows: 15 }"
      class="system-prompt-full-content" resize="none" @keydown="handleSystemPromptKeydown" />
    <template #footer>
      <el-button @click="systemPromptDialogVisible = false">取消</el-button>
      <el-button type="primary" @click="saveSystemPrompt">保存</el-button>
    </template>
  </el-dialog>

  <el-image-viewer v-if="imageViewerVisible" :url-list="imageViewerSrcList" :initial-index="imageViewerInitialIndex"
    @close="imageViewerVisible = false; imageViewerSrcList = []" @switch="(idx) => currentImageViewerIndex = idx" :hide-on-click-modal="true"
    teleported />
  <div v-if="imageViewerVisible" class="custom-viewer-actions">
    <el-button type="primary" :icon="DocumentCopy" circle
      @click="handleCopyImageFromViewer(imageViewerSrcList[currentImageViewerIndex])" title="复制图片" />
    <el-button type="primary" :icon="Download" circle
      @click="handleDownloadImageFromViewer(imageViewerSrcList[currentImageViewerIndex])" title="下载图片" />
  </div>

  <el-dialog v-model="isMcpDialogVisible" width="80%" class="mcp-dialog no-header-dialog chat-glass" modal-class="chat-glass-overlay" @close="focusOnInput"
    :show-close="false">
    <template #header>
      <div style="display: none;"></div>
    </template>
    <div class="mcp-dialog-content">
      <div class="mcp-dialog-toolbar">
        <div class="filter-tags">
          <span class="filter-tag" :class="{ active: mcpFilter === 'all' }" @click="mcpFilter = 'all'">全部</span>
          <span class="filter-tag" :class="{ active: mcpFilter === 'selected' }"
            @click="mcpFilter = 'selected'">已选</span>
          <span class="filter-tag" :class="{ active: mcpFilter === 'unselected' }"
            @click="mcpFilter = 'unselected'">未选</span>
          <span class="filter-tag" :class="{ active: mcpFilter === 'preset' }"
            @click="mcpFilter = 'preset'">预设</span>
        </div>
        <div class="action-tags">
          <span class="action-tag" @click="refreshSelectedMcpServers" title="强制重新拉取选中服务的最新工具配置">
            <el-icon :class="{ 'is-loading': isRefreshingMcp }">
              <Refresh />
            </el-icon>
          </span>
          <span class="action-tag" @click="selectAllMcpServers">全选</span>
          <span class="action-tag" @click="clearMcpTools">清空</span>
        </div>
      </div>
      <div class="mcp-server-list custom-scrollbar">
        <div v-for="server in filteredMcpServers" :key="server.id" class="mcp-server-item-wrapper">
          <!-- 主卡片区域 -->
          <div class="mcp-server-item" :class="{ 'is-checked': tempSessionMcpServerIds.includes(server.id) }"
            @click="toggleMcpServerSelection(server.id)">

            <div class="mcp-server-content">
              <!-- 第一行：勾选框 | Logo | 名称 | 间隔 | 持久化 | 标签 -->
              <div class="mcp-server-header-row">
                <el-checkbox :model-value="tempSessionMcpServerIds.includes(server.id)" size="large"
                  @change="() => toggleMcpServerSelection(server.id)" @click.stop class="header-checkbox" />

                <el-avatar :src="server.logoUrl" shape="square" :size="20" class="mcp-server-icon">
                  <el-icon :size="12">
                    <Tools />
                  </el-icon>
                </el-avatar>
                <span class="mcp-server-name">
                  {{ server.name }}
                  <span v-if="getToolCounts(server.id)" class="mcp-tool-count">
                    ({{ getToolCounts(server.id).enabled }}/{{ getToolCounts(server.id).total }})
                  </span>
                </span>

                <!-- 右侧分组：包含持久连接按钮和标签，统一靠右 -->
                <div class="mcp-header-right-group">
                  <el-tooltip :content="server.isPersistent ? '持久连接已开启' : '持久连接已关闭'" placement="top">
                    <el-button text circle :class="{ 'is-persistent-active': server.isPersistent }"
                      @click.stop="toggleMcpPersistence(server.id, !server.isPersistent)" class="persistent-btn">
                      <el-icon :size="16">
                        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                          stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                          <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"></polygon>
                        </svg>
                      </el-icon>
                    </el-button>
                  </el-tooltip>

                  <div class="mcp-server-tags">
                    <el-tag v-if="server.type" type="info" size="small" effect="plain" round>{{
                      getDisplayTypeName(server.type) }}</el-tag>
                    <el-tag v-for="tag in (server.tags || []).slice(0, 2)" :key="tag" size="small" effect="plain"
                      round>{{
                        tag
                      }}</el-tag>
                  </div>
                </div>
              </div>

              <!-- 第二行：折叠按钮 | 描述 -->
              <div class="mcp-server-body-row">
                <div class="mcp-tools-toggle" @click.stop="toggleMcpServerExpansion(server.id)">
                  <el-icon :class="{ 'is-expanded': expandedMcpServers.has(server.id) }">
                    <CaretRight />
                  </el-icon>
                  <span>{{ expandedMcpServers.has(server.id) ? '收起' : '工具' }}</span>
                </div>

                <span v-if="server.description" class="mcp-server-description"
                  @click.stop="toggleMcpServerExpansion(server.id)">{{ server.description }}</span>
              </div>
            </div>
          </div>

          <!-- 折叠的工具列表区域 (保持不变) -->
          <div v-if="expandedMcpServers.has(server.id)" class="mcp-tools-panel" @click.stop>
            <template v-if="getSessionToolList(server.id) && getSessionToolList(server.id).length > 0">
              <div v-for="tool in getSessionToolList(server.id)" :key="tool.name" class="mcp-tool-row">
                <el-switch :model-value="tool.enabled !== false" size="small"
                  @change="(val) => handleMcpToolStatusChange(server.id, tool.name, val)" />
                <div class="mcp-tool-info">
                  <span class="mcp-tool-name">{{ tool.name }}</span>
                  <span class="mcp-tool-desc" :title="tool.description">{{ tool.description || '暂无描述' }}</span>
                </div>
              </div>
            </template>
            <div v-else class="mcp-tools-empty">
              工具未缓存，使用/测试后即可查看具体工具
            </div>
          </div>
        </div>
      </div>
      <div class="mcp-dialog-footer-search">
        <el-input v-model="mcpSearchQuery" placeholder="搜索工具名称或描述..." :prefix-icon="Search" clearable />
      </div>
    </div>
    <template #footer>
      <div class="mcp-dialog-footer">
        <div class="footer-left-controls"> <!-- 使用新容器包裹左侧内容 -->
          <el-checkbox v-model="isAutoApproveTools" label="自动批准工具调用" class="bw-checkbox"
            style="margin-left: 0; margin-right: 0;" />
        </div>
        <div>
          <el-button type="primary" class="bw-btn" @click="handleApplyMcpDialog">应用</el-button>
        </div>
      </div>
    </template>
  </el-dialog>

  <el-dialog v-model="isSkillDialogVisible" width="80%" class="mcp-dialog no-header-dialog chat-glass" modal-class="chat-glass-overlay" :show-close="false">
    <template #header>
      <div style="display: none;"></div>
    </template>

    <div class="mcp-dialog-content">
      <div class="mcp-dialog-toolbar">
        <div class="filter-tags">
          <span class="filter-tag" :class="{ active: skillFilter === 'all' }" @click="skillFilter = 'all'">全部</span>
          <span class="filter-tag" :class="{ active: skillFilter === 'selected' }"
            @click="skillFilter = 'selected'">已选</span>
          <span class="filter-tag" :class="{ active: skillFilter === 'unselected' }"
            @click="skillFilter = 'unselected'">未选</span>
        </div>
        <div class="action-tags">
          <span class="action-tag" @click="selectAllSkills">全选</span>
          <span class="action-tag" @click="clearSkills">清空</span>
        </div>
      </div>

      <!-- 列表区域 -->
      <div class="mcp-server-list custom-scrollbar">
        <div v-if="filteredSkillsList.length === 0"
          style="padding: 20px; text-align: center; color: var(--el-text-color-placeholder);">
          暂无匹配的技能
        </div>
        <div v-else v-for="skill in filteredSkillsList" :key="skill.name" class="mcp-server-item-wrapper">
          <div class="mcp-server-item skill-dialog-item"
            :class="{ 'is-checked': tempSessionSkillIds.includes(skill.name), 'is-description-expanded': expandedSkillDescriptions.has(skill.name) }"
            @click="toggleSkillSelection(skill.name)">

            <div class="skill-single-row">
              <el-checkbox :model-value="tempSessionSkillIds.includes(skill.name)" size="large"
                @change="() => toggleSkillSelection(skill.name)" @click.stop class="header-checkbox" />

              <el-avatar shape="square" :size="20" class="mcp-server-icon"
                style="background:transparent; color: var(--el-text-color-primary); flex-shrink: 0;">
                <el-icon :size="16">
                  <Collection />
                </el-icon>
              </el-avatar>

              <div class="skill-summary-block">
                <div class="skill-summary-line">
                  <span class="mcp-server-name skill-name-fixed">{{ skill.name }}</span>
                  <span v-if="skill.description" class="skill-desc-inline"
                    :class="{ 'is-expanded': expandedSkillDescriptions.has(skill.name) }"
                    :title="expandedSkillDescriptions.has(skill.name) ? '' : skill.description">
                    {{ skill.description }}
                  </span>
                </div>
              </div>

              <div class="mcp-header-right-group skill-header-actions">
                <el-tooltip :content="expandedSkillDescriptions.has(skill.name) ? '收起描述' : '展开描述'" placement="top">
                  <div class="mcp-tools-toggle skill-description-toggle"
                    :class="{ 'is-expanded': expandedSkillDescriptions.has(skill.name) }"
                    @click.stop="toggleSkillDescriptionExpansion(skill.name)">
                    <el-icon :class="{ 'is-expanded': expandedSkillDescriptions.has(skill.name) }">
                      <CaretRight />
                    </el-icon>
                  </div>
                </el-tooltip>

                <el-tooltip :content="skill.context === 'fork' ? 'Sub-Agent 模式已开启' : 'Sub-Agent 模式已关闭'" placement="top">
                  <div class="subagent-toggle-btn-small" :class="{ 'is-active': skill.context === 'fork' }"
                    @click.stop="handleSkillForkToggle(skill)">
                    <el-icon :size="14">
                      <Cpu />
                    </el-icon>
                  </div>
                </el-tooltip>
              </div>
            </div>

          </div>
        </div>
      </div>

      <!-- 底部搜索框 -->
      <div class="mcp-dialog-footer-search">
        <el-input v-model="skillSearchQuery" placeholder="搜索技能名称或描述..." :prefix-icon="Search" clearable />
      </div>
    </div>

    <template #footer>
      <div class="mcp-dialog-footer">
        <div class="footer-left-controls">
          <!-- 状态计数 -->
          <span class="mcp-limit-hint" v-if="tempSessionSkillIds.length > 0"
            style="margin-right: 15px; font-weight: bold; color: var(--el-color-primary);">
            已选 {{ tempSessionSkillIds.length }} 个技能
          </span>
          <!-- Warning 提示 -->
          <span class="mcp-limit-hint warning" style="display: inline-flex; align-items: center; opacity: 0.8;">
            <el-icon style="margin-right: 4px;">
              <Warning />
            </el-icon>
            Skill 依赖内置 MCP 服务，请勿禁用
          </span>
        </div>
        <el-button type="primary" class="bw-btn" @click="handleSkillSelectionConfirm">确定</el-button>
      </div>
    </template>
  </el-dialog>
  </template>
</template>

<style>
html,
body {
  margin: 0;
  padding: 0;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background-color: transparent;
}

:root {
  /* 浅色模式变量 */
  --el-bg-color: #FFFFFD !important;
  --el-bg-color-userbubble: #F5F4ED;
  --el-fill-color: #F0F2F5 !important;
  --el-fill-color-light: #F6F6F6 !important;
  --el-bg-color-input: #F6F6F6 !important;
  /* 明确指定浅色输入框背景 */
  --el-fill-color-blank: var(--el-fill-color-light) !important;

  --text-primary: #000000;
  --el-text-color-primary: var(--text-primary);
}

html.dark {
  /* 深色模式变量强制覆盖 */
  --el-bg-color: #212121 !important;
  --el-bg-color-userbubble: #2F2F2F;
  --el-fill-color: #424242 !important;
  --el-fill-color-light: #2c2e33 !important;
  --el-bg-color-input: #303030 !important;
  --el-fill-color-blank: #212121 !important;

  --text-primary: #ECECF1 !important;
  --el-text-color-primary: #ECECF1 !important;
}

.el-dialog {
  border-radius: 8px !important;
  overflow: hidden;
}

.el-dialog:not(.chat-glass) {
  background-color: var(--el-bg-color) !important;
}

.el-message-box {
  border-radius: 8px !important;
  overflow: hidden;
}

.el-dialog__header {
  border-top-left-radius: 8px;
  border-top-right-radius: 8px;
  padding-bottom: 0 !important;
}

.el-dialog__footer {
  padding-top: 4px !important;
  border-bottom-left-radius: 8px;
  border-bottom-right-radius: 8px;
}

.mcp-dialog {
  border-radius: 8px !important;
}

.model-dialog {
  border-radius: 8px !important;
}

.el-dialog__body {
  padding-top: 10px !important;
  padding-bottom: 10px !important;
}

/* Save Options Dialog */
.el-message-box.save-options-dialog {
  width: min(420px, 94vw);
  max-width: none;
  max-height: 94vh;
  overflow-y: auto;
  padding: 26px clamp(14px, 5vw, 24px) 22px;
  border-radius: 21px !important;
  background: rgba(245, 245, 247, .86) !important;
  backdrop-filter: blur(24px) saturate(130%);
}
html.dark .el-message-box.save-options-dialog {
  background: rgba(34, 35, 40, .91) !important;
}
.save-options-dialog .el-message-box__header { position: relative; padding: 0 0 20px; }
.save-options-dialog .el-message-box__title { font-size: 17px; font-weight: 700; line-height: 26px; }
.save-options-dialog .el-message-box__headerbtn { top: 0; right: 0; width: 28px; height: 28px; }
.save-options-dialog .el-message-box__content { padding: 0; }
.save-options-dialog .el-message-box__btns { display: none; }
.save-options-dialog .el-message-box__message {
  flex: 1 1 auto;
  width: 100%;
  min-width: 0;
}

/* System Prompt Dialog */
.system-prompt-dialog .el-dialog__header {
  padding: 15px 20px;
  margin-right: 0;
  border-bottom: 1px solid var(--el-border-color-lighter);
}

html.dark .system-prompt-dialog .el-dialog__header {
  border-bottom-color: var(--el-border-color-dark);
}

.system-prompt-dialog .el-dialog__title {
  color: var(--el-text-color-primary);
}

.system-prompt-dialog .el-dialog__body {
  padding: 20px;
}

.system-prompt-dialog {
  border-radius: 12px !important;
  box-shadow: var(--el-box-shadow-light);
}

.system-prompt-dialog .el-dialog__headerbtn .el-icon {
  color: var(--el-text-color-regular);
}

.system-prompt-dialog .el-dialog__headerbtn .el-icon:hover {
  color: var(--el-color-primary);
}

html.dark .system-prompt-dialog {
  border: 1px solid rgba(255, 255, 255, 0.1);
}

.system-prompt-full-content {
  font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, Courier, monospace;
  white-space: pre-wrap;
  word-wrap: break-word;
  font-size: 14px;
  line-height: 1.6;
  color: var(--el-text-color-primary);
  width: 100%;
}

.system-prompt-full-content .el-textarea__inner {
  box-shadow: none !important;
  max-height: 60vh;
}

/* Filename Prompt Dialog */
.filename-prompt-dialog.el-dialog {
  position: fixed;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  margin: 0 !important;
  max-width: 600px;
  width: 90%;
}

.filename-prompt-dialog .el-message-box__content {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding-bottom: 20px;
}

.filename-prompt-dialog .el-input {
  width: 100%;
  max-width: 520px;
}

.filename-prompt-dialog .el-input__wrapper {
  height: 44px;
  font-size: 16px;
  border-top-right-radius: 0;
  border-bottom-right-radius: 0;
}

.filename-prompt-dialog .el-input-group__append {
  height: 44px;
  display: flex;
  align-items: center;
  font-size: 16px;
  border-top-left-radius: 0;
  border-bottom-left-radius: 0;
  color: var(--el-text-color-placeholder);
  background-color: var(--el-fill-color-light);
}

html.dark .filename-prompt-dialog .el-input-group__append {
  background-color: var(--el-bg-color);
  color: var(--el-text-color-placeholder);
  border-color: var(--el-border-color);
}

.filename-prompt-title-row {
  width: 100%;
  max-width: 520px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 15px;
}

.filename-prompt-title-text {
  margin: 0;
  font-size: 14px;
  color: var(--el-text-color-regular);
}

.filename-auto-name-button {
  flex-shrink: 0;
  border-radius: 8px;
}

.filename-project-row {
  width: 100%;
  max-width: 520px;
  display: flex;
  align-items: center;
  gap: 12px;
  margin-top: 12px;
}

.filename-project-label {
  flex-shrink: 0;
  font-size: 14px;
  color: var(--el-text-color-regular);
}

.filename-project-select {
  flex: 1;
  min-width: 0;
}

/* Monochrome save-session sheet */
.el-message-box.filename-prompt-dialog {
  --fp-ink: #18181b;
  --fp-muted: #7a7a7a;
  --fp-line: #dedee1;
  --fp-soft: #f4f4f5;
  --fp-on-ink: #fff;
  width: min(520px, 92vw);
  max-width: none;
  padding: 26px 28px 20px;
  border: 1px solid #e4e4e7 !important;
  border-radius: 22px !important;
  background: #fff !important;
  box-shadow: 0 24px 70px rgba(0, 0, 0, 0.16), 0 4px 14px rgba(0, 0, 0, 0.05) !important;
  backdrop-filter: none !important;
  overflow: hidden;
}
html.dark .el-message-box.filename-prompt-dialog {
  --fp-ink: #f4f4f5;
  --fp-muted: #a1a1aa;
  --fp-line: #45454b;
  --fp-soft: #2b2b30;
  --fp-on-ink: #18181b;
  border-color: #3d3d43 !important;
  background: #222226 !important;
  box-shadow: 0 24px 70px rgba(0, 0, 0, 0.48), 0 4px 14px rgba(0, 0, 0, 0.24) !important;
}
.filename-prompt-dialog .el-message-box__header {
  position: relative;
  padding: 0 0 20px;
}
.filename-prompt-dialog .el-message-box__title {
  color: var(--fp-ink);
  font-size: 22px;
  font-weight: 700;
  line-height: 1.35;
}
.filename-prompt-dialog .el-message-box__headerbtn {
  top: 0;
  right: 0;
  width: 34px;
  height: 34px;
  border: 1px solid var(--fp-line);
  border-radius: 10px;
  background: transparent;
  transition: background-color 0.15s ease;
}
.filename-prompt-dialog .el-message-box__headerbtn:hover {
  background: var(--fp-soft);
}
.filename-prompt-dialog .el-message-box__headerbtn .el-message-box__close {
  color: var(--fp-ink);
  font-size: 17px;
}
.filename-prompt-dialog .el-message-box__content {
  display: block;
  padding: 0 0 16px;
}
.filename-prompt-dialog .el-message-box__container,
.filename-prompt-dialog .el-message-box__message,
.filename-prompt-dialog .el-message-box__message > div {
  width: 100%;
  max-width: none;
}
.filename-prompt-dialog .filename-prompt-title-row {
  width: 100%;
  max-width: none;
  margin-bottom: 8px;
}
.filename-prompt-dialog .filename-prompt-title-text {
  color: var(--fp-muted);
  font-size: 14px;
  line-height: 20px;
}
.filename-prompt-dialog .filename-auto-name-button.el-button {
  height: 24px;
  padding: 0 2px;
  border: 0;
  background: transparent;
  color: var(--fp-ink);
  font-size: 14px;
  font-weight: 500;
  box-shadow: none;
}
.filename-prompt-dialog .filename-auto-name-button.el-button:hover {
  color: var(--fp-muted);
  background: transparent;
}
.filename-prompt-dialog .el-input {
  width: 100%;
  max-width: none;
}
.filename-prompt-dialog .el-input__wrapper {
  height: 48px;
  padding: 0 14px;
  border-radius: 10px;
  background: transparent !important;
  box-shadow: 0 0 0 1px var(--fp-line) inset !important;
}
.filename-prompt-dialog .el-input__wrapper.is-focus {
  box-shadow: 0 0 0 1px var(--fp-ink) inset !important;
}
.filename-prompt-dialog .el-input__inner {
  color: var(--fp-ink);
  font-size: 15px;
}
.filename-prompt-dialog .el-input__inner::placeholder {
  color: var(--fp-muted);
}
.filename-prompt-dialog .el-input-group .el-input__wrapper {
  border-top-right-radius: 0;
  border-bottom-right-radius: 0;
}
.filename-prompt-dialog .el-input-group__append {
  height: 48px;
  border: 0;
  border-radius: 0 10px 10px 0;
  background: var(--fp-soft) !important;
  box-shadow: 0 0 0 1px var(--fp-line) inset !important;
  color: var(--fp-muted);
  font-size: 14px;
}
.filename-prompt-dialog .filename-project-row {
  width: 100%;
  max-width: none;
  flex-direction: column;
  align-items: stretch;
  gap: 8px;
  margin-top: 16px;
}
.filename-prompt-dialog .filename-project-label {
  color: var(--fp-muted);
  font-size: 14px;
  line-height: 20px;
}
.filename-prompt-dialog .filename-project-select {
  width: 100%;
}
.filename-prompt-dialog .el-select__wrapper {
  min-height: 48px;
  border-radius: 10px;
  background: transparent !important;
  box-shadow: 0 0 0 1px var(--fp-line) inset !important;
}
.filename-prompt-dialog .el-select__wrapper.is-focused {
  box-shadow: 0 0 0 1px var(--fp-ink) inset !important;
}
.filename-prompt-dialog .el-select__selected-item {
  color: var(--fp-ink);
  font-size: 15px;
}
.filename-prompt-dialog .el-select__caret {
  color: var(--fp-muted);
}
.filename-prompt-dialog .el-message-box__btns {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  padding: 16px 0 0;
  border-top: 1px solid var(--fp-line);
}
.filename-prompt-dialog .el-message-box__btns .el-button {
  min-width: 88px;
  height: 42px;
  padding: 0 18px;
  border-radius: 10px;
  font-size: 14px;
  font-weight: 500;
}
.filename-prompt-dialog .el-message-box__btns .el-button:not(.el-button--primary) {
  border-color: var(--fp-line) !important;
  background: transparent !important;
  color: var(--fp-ink) !important;
}
.filename-prompt-dialog .el-message-box__btns .el-button:not(.el-button--primary):hover {
  background: var(--fp-soft) !important;
}
.filename-prompt-dialog .el-message-box__btns .el-button--primary {
  border-color: var(--fp-ink) !important;
  background: var(--fp-ink) !important;
  color: var(--fp-on-ink) !important;
}
.filename-prompt-dialog .el-message-box__btns .el-button--primary:hover {
  opacity: 0.86;
}
.filename-project-popper .el-select-dropdown__item.is-selected {
  color: var(--el-text-color-primary);
  font-weight: 600;
}


/* Custom Viewer Actions */
.custom-viewer-actions {
  position: fixed;
  bottom: 100px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 2100;
  padding: 6px 12px;
  background-color: rgba(0, 0, 0, 0.45);
  border-radius: 22px;
  display: flex;
  gap: 16px;
  align-items: center;
  justify-content: center;
  backdrop-filter: blur(4px);
  -webkit-backdrop-filter: blur(4px);
  border: 1px solid rgba(255, 255, 255, 0.2);
}

.custom-viewer-actions .el-button {
  background-color: transparent;
  border: none;
  color: white;
  font-size: 16px;
}

.custom-viewer-actions .el-button:hover {
  background-color: rgba(255, 255, 255, 0.2);
}

.elx-run-code-drawer .elx-run-code-content-view-iframe {
  height: 100% !important;
}

/* MCP Dialog Styles */
.mcp-dialog .mcp-dialog-content p {
  margin-top: 0;
  margin-bottom: 15px;
  color: var(--el-text-color-secondary);
  padding: 0 5px;
  flex-shrink: 0;
}

.mcp-server-header-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 0px;
}

.mcp-header-right-group {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.mcp-server-icon {
  flex-shrink: 0;
  background-color: var(--el-fill-color-light);
  /* 适配深/浅色模式的背景 */
  color: var(--el-text-color-secondary);
}

html.dark .mcp-server-icon {
  background-color: var(--el-fill-color);
}

.mcp-server-name {
  font-weight: 600;
  color: var(--el-text-color-primary);
  font-size: 14px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  display: inline-flex;
  align-items: center;
}

.mcp-tool-count {
  font-size: 12px;
  color: var(--el-text-color-secondary);
  margin-left: 6px;
  font-weight: normal;
  opacity: 0.8;
}

.mcp-server-tags {
  display: flex;
  flex-wrap: nowrap;
  gap: 4px;
  flex-shrink: 0;
  margin-left: auto;
}

.mcp-server-tags .el-tag {
  padding-top: 0px;
  padding-bottom: 2px;
  padding-left: 8px;
  padding-right: 8px;

}

.mcp-server-description {
  font-size: 12px;
  color: var(--el-text-color-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  display: block;
}

.skill-dialog-item {
  padding-top: 6px;
  padding-bottom: 6px;
}

.skill-single-row {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-width: 0;
}

.skill-summary-block {
  flex: 1;
  min-width: 0;
}

.skill-summary-line {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  width: 100%;
}

.skill-name-fixed {
  flex-shrink: 0;
  max-width: 180px;
}

.skill-desc-inline {
  flex: 1;
  min-width: 0;
  font-size: 12px;
  color: var(--el-text-color-secondary);
  opacity: 0.82;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  line-height: 1.45;
}

.skill-desc-inline.is-expanded {
  white-space: normal;
  overflow: visible;
  text-overflow: unset;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  line-clamp: unset;
}

.skill-header-actions {
  gap: 6px;
}

.skill-description-toggle {
  width: 24px;
  height: 24px;
  padding: 0;
  justify-content: center;
}

.skill-description-toggle .el-icon {
  font-size: 10px;
}

.skill-dialog-item.is-description-expanded {
  align-items: stretch;
}

.skill-dialog-item.is-description-expanded .skill-single-row {
  align-items: flex-start;
}

.skill-dialog-item.is-description-expanded .skill-summary-line {
  align-items: flex-start;
}


.mcp-dialog-footer-search {
  flex-shrink: 0;
  padding: 10px 4px 0 4px;
  margin-top: 10px;
  border-top: 1px solid var(--el-border-color-lighter);
}

html.dark .mcp-dialog-footer-search {
  border-top-color: var(--el-border-color-darker);
}

.mcp-dialog .mcp-dialog-content {
  display: flex;
  flex-direction: column;
  flex-grow: 1;
  overflow: hidden;
  padding: 0 10px;
}

.mcp-dialog-toolbar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 12px;
  flex-shrink: 0;
  padding: 0 4px;
}

.filter-tags,
.action-tags {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.filter-tag,
.action-tag {
  font-size: 12px;
  padding: 4px 12px;
  border-radius: 14px;
  cursor: pointer;
  user-select: none;
  transition: all 0.2s cubic-bezier(0.25, 0.8, 0.5, 1);
  display: inline-flex;
  align-items: center;
  gap: 4px;
  background-color: var(--el-fill-color-light);
  color: var(--el-text-color-regular);
  font-weight: 500;
  border: 1px solid transparent;
}

.filter-tag:hover,
.action-tag:hover {
  background-color: var(--el-fill-color-darker);
  color: var(--el-text-color-primary);
}

.filter-tag.active {
  background-color: var(--el-text-color-primary);
  color: var(--el-bg-color);
  font-weight: 600;
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.15);
}

html.dark .filter-tag.active {
  box-shadow: 0 2px 6px rgba(255, 255, 255, 0.15);
}

.mcp-server-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-height: 35vh;
  overflow-y: auto;
  padding: 5px;
}

.mcp-server-item-wrapper {
  display: flex;
  flex-direction: column;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 8px;
  overflow: hidden;
  transition: border-color 0.2s;
  flex-shrink: 0;
  min-height: min-content;
  background-color: var(--el-bg-color);
}

.mcp-server-item-wrapper:hover {
  border-color: var(--el-color-primary);
  background-color: var(--el-fill-color-light);
}

/* 主卡片区域 */
.mcp-server-item {
  display: flex;
  flex-direction: column;
  padding: 0px 8px 4px 8px;
  border: none;
  border-radius: 0;
  cursor: pointer;
  transition: background-color 0.2s;
  border-bottom: 1px solid transparent;
  width: 100%;
  box-sizing: border-box;
}

.mcp-server-item-wrapper:hover .mcp-server-item {
  background-color: transparent;
}

.mcp-server-item.is-checked {
  background-color: var(--el-color-primary-light-9);
}

.mcp-server-content {
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: 100%;
}

/* 第一行：Header */
.mcp-server-header-row {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
}

.header-checkbox {
  margin-right: 4px;
}

.mcp-server-name {
  font-weight: 600;
  color: var(--el-text-color-primary);
  font-size: 14px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 第二行：Body (Toggle + Description) */
.mcp-server-body-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding-left: 2px;
  /* 微调以对齐上方视觉 */
}

/* 折叠按钮 */
.mcp-tools-toggle {
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  color: var(--el-text-color-secondary);
  cursor: pointer;
  user-select: none;
  flex-shrink: 0;
  padding: 2px 6px;
  background-color: var(--el-fill-color-lighter);
  border-radius: 4px;
  transition: all 0.2s;
}

.mcp-tools-toggle:hover {
  color: var(--el-color-primary);
  background-color: var(--el-fill-color);
}

.mcp-tools-toggle .el-icon {
  transition: transform 0.2s;
  font-size: 10px;
}

.mcp-tools-toggle .el-icon.is-expanded {
  transform: rotate(90deg);
}

/* 描述文本 */
.mcp-server-description {
  font-size: 12px;
  color: var(--el-text-color-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  opacity: 0.8;
  flex: 1;
  min-width: 0;
  line-height: 1.5;
}

/* 工具列表面板 */
.mcp-tools-panel {
  background-color: var(--el-fill-color-lighter);
  padding: 0px 8px 4px 8px;
  display: flex;
  flex-direction: column;
  gap: 0px;
  font-size: 12px;
  animation: expand-tools 0.2s ease-out;
  border-top: 1px solid var(--el-border-color-lighter);
}

.mcp-server-item-wrapper:has(.mcp-tools-panel) .mcp-server-item {
  border-bottom-color: var(--el-border-color-lighter);
}

@keyframes expand-tools {
  from {
    opacity: 0;
    transform: translateY(-5px);
  }

  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.mcp-tool-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px 4px;
  border-bottom: 1px dashed var(--el-border-color-lighter);
}

.mcp-tool-row:last-child {
  border-bottom: none;
}

.mcp-tool-info {
  display: flex;
  flex-direction: column;
  min-width: 0;
  flex: 1;
  line-height: 1.4;
}

.mcp-tool-name {
  font-weight: 500;
  color: var(--el-text-color-primary);
  font-size: 13px;
}

.mcp-tool-desc {
  color: var(--el-text-color-secondary);
  font-size: 12px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  opacity: 0.8;
}

.mcp-tools-empty {
  color: var(--el-text-color-placeholder);
  text-align: center;
  padding: 15px 0;
  font-style: italic;
  font-size: 12px;
}

/* 深色模式适配 */
html.dark .mcp-server-item-wrapper {
  border-color: var(--el-border-color-lighter);
  background-color: var(--el-bg-color);
}

html.dark .mcp-server-item-wrapper:hover {
  background-color: var(--el-fill-color-darker);
  border-color: var(--el-border-color);
}

html.dark .mcp-server-item.is-checked {
  background-color: var(--el-fill-color-dark);
}

html.dark .mcp-tools-toggle {
  background-color: var(--el-fill-color-dark);
}

html.dark .mcp-tools-toggle:hover {
  background-color: var(--el-fill-color);
}

html.dark .mcp-server-item-wrapper:has(.mcp-tools-panel) .mcp-server-item {
  border-bottom-color: var(--el-border-color-lighter);
}

html.dark .mcp-tools-panel {
  background-color: var(--el-fill-color-dark);
  border-top-color: var(--el-border-color-lighter);
}

html.dark .mcp-tool-row {
  border-bottom-color: var(--el-border-color-lighter);
}

html.dark .mcp-server-list .el-checkbox__input.is-checked .el-checkbox__inner,
html.dark .mcp-dialog-footer .el-checkbox__input.is-checked .el-checkbox__inner {
  background-color: #fff !important;
  border-color: #fff !important;
}

html.dark .mcp-server-list .el-checkbox__input.is-checked .el-checkbox__inner::after,
html.dark .mcp-dialog-footer .el-checkbox__input.is-checked .el-checkbox__inner::after {
  border-color: #1d1d1d !important;
}

.no-header-dialog .el-dialog__header {
  display: none !important;
  padding: 0 !important;
}

.no-header-dialog .el-dialog__body {
  padding-top: 10px !important;
}

.no-header-msgbox .el-message-box__header {
  display: none !important;
}

.no-header-msgbox .el-message-box__content {
  padding-top: 10px !important;
}
</style>

<style scoped lang="less">
.app-container {
  width: 100vw;
  height: 100vh;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  color: var(--el-text-color-primary);
  font-family: ui-sans-serif, -apple-system, system-ui, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  box-sizing: border-box;
  position: relative;
  z-index: 1;
  background:
    radial-gradient(circle at top left, rgba(255, 255, 255, 0.9), rgba(255, 255, 255, 0) 38%),
    linear-gradient(180deg, rgba(251, 248, 242, 0.96) 0%, rgba(245, 240, 232, 0.94) 100%);
}

html.dark .app-container {
  background:
    radial-gradient(circle at top left, rgba(255, 255, 255, 0.08), rgba(255, 255, 255, 0) 36%),
    linear-gradient(180deg, rgba(28, 29, 33, 0.97) 0%, rgba(20, 21, 24, 0.985) 100%);
}

.main-area-wrapper {
  position: relative;
  flex: 1;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  min-height: 0;
  --window-nav-raise: 52px !important;
  --window-nav-safe-bottom: 138px !important;
  --window-nav-height: 62vh !important;
}

.chat-scroll-stage {
  --chat-edge-fade: 16px;
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
}

.chat-main {
  /* A mask on this scrolling ancestor would isolate the bubbles from the wallpaper. */
  flex-grow: 1;
  min-height: 0;
  padding: 0 18px var(--chat-edge-fade) 12px;
  scroll-padding-block: var(--chat-edge-fade);
  margin: 0;
  overflow-y: auto;
  overflow-anchor: none;
  scroll-behavior: auto !important;
  background-color: transparent !important;
  scrollbar-gutter: stable;
  will-change: scroll-position;
  transform: translateZ(0);
}

.chat-virtual-stage {
  position: relative;
  width: 100%;
}

.chat-virtual-row {
  position: absolute;
  display: flow-root;
  inset-inline: 0;
}

.chat-edge-feather {
  position: absolute;
  inset-inline: 0;
  height: var(--chat-edge-fade);
  z-index: 1;
  pointer-events: none;
  backdrop-filter: blur(5px);
}

.chat-edge-feather--top {
  top: 0;
  mask-image: linear-gradient(to bottom, #000, transparent);
}

.chat-edge-feather--bottom {
  bottom: 0;
  mask-image: linear-gradient(to bottom, transparent, #000);
}

.unified-nav-sidebar {
  position: absolute;
  right: 10px;
  top: calc(50% - var(--window-nav-raise));
  transform: translateY(-50%);
  height: min(var(--window-nav-height), calc(100% - var(--window-nav-safe-bottom)));
  max-height: calc(100% - var(--window-nav-safe-bottom));
  min-height: 240px;
  width: 30px;
  z-index: 90;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  pointer-events: none;
}

.nav-group {
  display: flex;
  flex-direction: column;
  gap: 0px;
  pointer-events: auto;
  flex-shrink: 0;
  padding: 2px 0;
}

.nav-mini-btn {
  width: 28px;
  height: 28px;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  color: rgba(46, 41, 34, 0.72);
  background: transparent !important;
  border: none;
  box-shadow: none;
  backdrop-filter: blur(10px) saturate(120%);
  -webkit-backdrop-filter: blur(10px) saturate(120%);
  transition: all 0.2s ease;
  font-size: 14px;
  border-radius: 999px;

  &:hover {
    color: rgba(28, 25, 22, 0.96);
    background: rgba(255, 255, 255, 0.2);
    transform: scale(1.05);
    box-shadow: none;
  }

}

.nav-timeline-area {
  flex: 1;
  position: relative;
  width: 100%;
  min-height: 0;
  display: flex;
  justify-content: center;
  overflow: hidden;
  pointer-events: auto;
}

.timeline-track {
  display: none;
}

.timeline-scroller {
  width: 100%;
  height: 100%;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 4px 0;
  scroll-behavior: smooth;

  &::-webkit-scrollbar {
    display: none;
  }

  scrollbar-width: none;
}

.timeline-virtual-stage {
  width: 100%;
  position: relative;
}

.timeline-node-wrapper {
  width: 100%;
  height: 12px;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  position: absolute;
  inset-inline: 0;
  padding: 2px 0;

  &:hover .timeline-node {
    transform: translateX(-1px);
  }

  &:hover .timeline-node.active {
    transform: translateX(-4px);
  }
}

.timeline-node {
  width: 9px;
  height: 2px;
  border-radius: 999px;
  transition: all 0.18s ease;
  box-shadow: none;
  border: none;
  opacity: 1;

  &::before {
    content: none;
  }

  &.user {
    background: rgba(64, 158, 255, 0.96);
  }

  &.assistant {
    background: rgba(0, 0, 0, 0.96);
  }

  &.compaction {
    background: linear-gradient(90deg, #f6c945 0%, #e0a800 100%);
    height: 3px;
    box-shadow: 0 0 6px rgba(224, 168, 0, 0.45);
  }

  &.archived {
    opacity: 0.55;
  }

  &.active {
    width: 15px;
    height: 3px;
    opacity: 1;
    transform: translateX(-4px);
  }
}

.timeline-node-text {
  display: none;
}

html.dark {
  .nav-mini-btn {
    color: rgba(235, 236, 240, 0.75);
    background: rgba(255, 255, 255, 0.06);
    border: none;
    box-shadow: none;

    &:hover {
      color: rgba(255, 255, 255, 0.96);
      background: rgba(255, 255, 255, 0.12);
      box-shadow: none;
    }

  }

  .timeline-node.user {
    background: rgba(96, 165, 250, 0.98);
  }

  .timeline-node.assistant {
    background: rgba(255, 255, 255, 0.96);
  }

  .timeline-node.compaction {
    background: linear-gradient(90deg, #ffd666 0%, #faad14 100%);
    box-shadow: 0 0 8px rgba(250, 173, 20, 0.5);
  }
}

.mcp-dialog-footer {
  display: flex;
  justify-content: space-between;
  align-items: center;
  width: 100%;
}

.mcp-limit-hint {
  font-size: 12px;
  color: var(--el-color-warning);
}

.mcp-limit-hint.warning {
  color: var(--el-color-danger);
  font-weight: bold;
}

.footer-left-controls {
  display: flex;
  align-items: center;
}

:deep(.image-error-container) {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 10px 15px;
  border: 1px dashed rgba(154, 145, 129, 0.42);
  border-radius: 14px;
  background-color: rgba(255, 255, 255, 0.48);
  color: var(--el-text-color-secondary);
  cursor: pointer;
  transition: all 0.2s ease;
  font-size: 14px;
  backdrop-filter: blur(8px) saturate(118%);
  -webkit-backdrop-filter: blur(8px) saturate(118%);
}

:deep(.image-error-container:hover) {
  border-color: rgba(64, 158, 255, 0.42);
  color: var(--el-color-primary);
  background-color: rgba(255, 255, 255, 0.62);
}

:deep(.image-error-container svg) {
  width: 24px;
  height: 24px;
  flex-shrink: 0;
}

.persistent-btn {
  color: var(--el-text-color-secondary);
  width: 28px;
  height: 28px;
}

.persistent-btn:hover {
  color: var(--el-color-primary);
  background-color: var(--el-color-primary-light-9);
}

html.dark .persistent-btn:hover {
  background-color: var(--el-fill-color-darker);
}

.persistent-btn.is-persistent-active {
  color: #67C23A;
}

.persistent-btn.is-persistent-active:hover {
  background-color: rgba(103, 194, 58, 0.1);
}

.window-bg-base {
  position: fixed;
  inset: 0;
  z-index: 0;
  background:
    radial-gradient(circle at top left, rgba(255, 255, 255, 0.88), rgba(255, 255, 255, 0) 32%),
    linear-gradient(180deg, rgba(251, 248, 242, 0.97) 0%, rgba(245, 240, 232, 0.95) 100%);
  transition: background 0.3s ease;
  pointer-events: none;
  will-change: background;
}

.window-bg-layer {
  position: fixed;
  inset: 0;
  z-index: 0;
  background-position: center;
  background-size: cover;
  background-repeat: no-repeat;
  pointer-events: none;
  will-change: transform, opacity;
  transform: translateZ(0) scale(1.03);
  opacity: 0;
  transition: opacity 0.2s ease-out, filter 0.24s ease, transform 0.35s ease;
}

.window-bg-layer::after {
  content: '';
  position: absolute;
  inset: 0;
  background:
    linear-gradient(180deg, rgba(248, 244, 235, 0.24) 0%, rgba(248, 244, 235, 0.34) 100%),
    radial-gradient(circle at top left, rgba(255, 255, 255, 0.2), rgba(255, 255, 255, 0) 44%);
}

html.dark .window-bg-base {
  background:
    radial-gradient(circle at top left, rgba(255, 255, 255, 0.08), rgba(255, 255, 255, 0) 30%),
    linear-gradient(180deg, rgba(27, 28, 32, 0.98) 0%, rgba(19, 20, 23, 0.99) 100%);
}

html.dark .window-bg-layer::after {
  background:
    linear-gradient(180deg, rgba(15, 16, 20, 0.4) 0%, rgba(15, 16, 20, 0.58) 100%),
    radial-gradient(circle at top left, rgba(255, 255, 255, 0.06), rgba(255, 255, 255, 0) 44%);
}

.app-container.has-bg,
html.dark .app-container.has-bg,
body .app-container.has-bg {
  background: transparent !important;
}

.app-container :deep(.title-bar),
.app-container :deep(.model-header),
.app-container :deep(.input-footer) {
  background: transparent !important;
  border: none !important;
  box-shadow: none !important;
}

.app-container :deep(.chat-input-area-vertical) {
  background: rgba(255, 255, 255, 0.12) !important;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.08);
  backdrop-filter: blur(10px) saturate(120%) !important;
  -webkit-backdrop-filter: blur(10px) saturate(120%) !important;
}

html.dark .app-container :deep(.chat-input-area-vertical) {
  background: rgba(19, 20, 24, 0.26) !important;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.05);
}

.app-container :deep(.waveform-display-area) {
  background: rgba(255, 255, 255, 0.62) !important;
  border: 1px solid rgba(255, 255, 255, 0.32) !important;
  backdrop-filter: blur(12px) saturate(125%);
}

html.dark .app-container :deep(.waveform-display-area) {
  background: rgba(20, 21, 25, 0.72) !important;
  border-color: rgba(255, 255, 255, 0.12) !important;
}

.app-container :deep(.recording-status-text) {
  text-shadow: 0 1px 2px rgba(255, 255, 255, 0.7);
}

html.dark .app-container :deep(.recording-status-text) {
  text-shadow: 0 1px 2px rgba(0, 0, 0, 0.7);
}

.app-container :deep(.el-thinking .trigger) {
  background-color: rgba(255, 255, 255, 0.42) !important;
  backdrop-filter: blur(16px) saturate(145%) !important;
  -webkit-backdrop-filter: blur(16px) saturate(145%) !important;
}

html:not(.dark) .app-container :deep(.el-thinking .trigger) {
  border-color: rgba(255, 255, 255, 0.28) !important;
}

html.dark .app-container :deep(.el-thinking .trigger) {
  background-color: rgba(0, 0, 0, 0.3) !important;
}

html.dark .app-container :deep(.el-thinking .trigger) {
  border-color: rgba(255, 255, 255, 0.08) !important;
}

.app-container :deep(.tool-collapse .el-collapse-item__wrap) {
  background-color: transparent !important;
}

@media (max-height: 760px) {
  .main-area-wrapper {
    --window-nav-raise: 64px;
    --window-nav-safe-bottom: 170px;
    --window-nav-height: 40vh;
  }
}

</style>

<style>
.chat-virtual-row--selected { z-index: 2; }
.assistant-turn {
  margin: 18px 5% 0;
  width: fit-content;
  max-width: 90%;
  color: var(--chat-ink, var(--el-text-color-primary));
}
.turn-author {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 8px;
  font-size: 13px;
  img { width: 34px; height: 34px; object-fit: cover; border-radius: 10px; cursor: pointer; }
  div { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  time { display: block; font-size: 11px; color: var(--chat-ink-secondary); margin-top: 2px; }
}
.turn-surface {
  display: inline-flex;
  flex-direction: column;
  align-items: stretch;
  width: max-content;
  min-width: min(420px, 90vw);
  max-width: 100%;
  box-sizing: border-box;
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.58) 0%, rgba(255, 255, 255, 0.34) 100%);
  border: none;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.4), 0 10px 28px rgba(31, 35, 45, 0.08);
  backdrop-filter: blur(16px) saturate(135%);
  -webkit-backdrop-filter: blur(16px) saturate(135%);
  border-radius: 7px 20px 20px 20px;
  padding: 9px 16px;
}
html.dark .turn-surface {
  background: linear-gradient(180deg, rgba(34, 37, 45, 0.7) 0%, rgba(17, 18, 22, 0.52) 100%);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.07), 0 12px 32px rgba(0, 0, 0, 0.22);
}
.turn-footer {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 6px;
  padding: 0 2px;
}
.turn-collapse-btn.el-button.is-circle {
  width: 24px;
  height: 24px;
  border: 0;
  background: transparent;
  color: var(--chat-ink-secondary, var(--el-text-color-secondary));
  box-shadow: none;
  &:hover, &:focus-visible { color: var(--chat-ink, var(--el-text-color-primary)); background: var(--chat-action-hover, var(--el-fill-color-light)); }
}
.turn-token-usage {
  font-size: 11px;
  line-height: 1.2;
  color: var(--chat-ink-secondary, var(--el-text-color-secondary));
  white-space: nowrap;
  user-select: none;
}
.work-process-toggle {
  display: flex;
  align-items: center;
  min-height: 29px;
  gap: 5px;
  padding: 0;
  max-width: 100%;
  background: none;
  border: 0;
  color: var(--chat-ink-secondary, var(--el-text-color-regular));
  font: inherit;
  font-size: 13px;
  cursor: pointer;
  &:hover { color: var(--el-color-primary); }
  &[aria-expanded='true'] .work-chevron { transform: rotate(90deg); }
  &.is-running .work-chevron { color: var(--el-color-primary); }
}
.work-chevron, .work-process-time { flex: none; }
.work-process-label { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.work-process-time { font-variant-numeric: tabular-nums; white-space: nowrap; }
.work-dragging, .work-dragging * { user-select: none !important; }
.work-steps .work-selected {
  background: color-mix(in srgb, var(--el-color-primary) 16%, transparent);
  border-radius: 8px;
}
.work-selection-menu {
  position: fixed;
  z-index: 2050;
  display: flex;
  padding: 5px;
  border-radius: 12px;
  background: var(--el-bg-color-overlay);
  box-shadow: 0 4px 20px rgba(0, 0, 0, .18);
}
.work-selection-menu.folded { flex-direction: column; width: 134px; }
.work-selection-menu button {
  padding: 7px 11px;
  background: transparent;
  border: 0;
  border-radius: 8px;
  font-size: 13px;
  text-align: left;
  color: var(--el-text-color-primary);
  cursor: pointer;
}
.work-selection-menu button:hover { background: var(--el-fill-color-light); }
.work-selection-menu .danger { color: var(--el-color-danger); }
.work-steps { padding: 1px 0 2px 14px; }
.work-process-collapse {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  width: 100%;
  box-sizing: border-box;
  margin: 0;
  /* Reserve the icon+gap on the right so the text, not the icon+text group, is centered. */
  padding: 4px 18px 2px 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: var(--chat-ink-secondary, var(--el-text-color-regular));
  font: inherit;
  font-size: 12px;
  line-height: 1.4;
  cursor: pointer;
  &:hover { color: var(--el-color-primary); }
}
.work-collapse-chevron { transform: rotate(-90deg); flex: none; }
.work-process:has(.work-steps) + .chat-message { padding-top: 6px; }
.tool-approval-dialog.el-dialog {
  margin-top: max(12px, 12vh);
  max-height: 84vh;
  overflow: auto;
  border-radius: 22px;
  padding: 20px;
  box-shadow: 0 22px 64px rgba(10,16,28,.22), inset 0 1px rgba(255,255,255,.18);
  color: var(--el-text-color-primary);
}
.approval-heading, .approval-name, .approval-actions {
  display: flex;
  align-items: center;
  gap: 10px;
}
.approval-heading { font-size: 16px; flex-wrap: wrap; }
.approval-heading span, .approval-heading button { font-size: 12px; color: var(--el-text-color-regular); }
.approval-heading button { border: 0; background: none; margin-left: auto; cursor: pointer; }
.approval-name { font-weight: 600; overflow-wrap: anywhere; }
.approval-name .el-icon { color: var(--el-color-primary); }
.approval-args {
  margin: 12px 0 0;
  padding: 14px;
  max-height: 38vh;
  overflow: auto;
  overscroll-behavior: contain;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  border-radius: 13px;
  background: var(--chat-glass-card);
  border: 1px solid var(--chat-glass-edge);
  font: 13px/1.6 Consolas, monospace;
  user-select: text;
}
.approval-actions { justify-content: flex-end; }
.approval-actions button, .approval-launcher {
  border: 1px solid var(--chat-glass-edge);
  border-radius: 18px;
  background: var(--chat-glass-card);
  padding: 9px 20px;
  cursor: pointer;
  font: inherit;
  color: var(--el-text-color-primary);
}
.approval-actions .approve-once {
  background: var(--el-color-primary);
  color: var(--chat-control-on-ink);
}
.approval-actions button:hover { filter: brightness(1.1); }
.approval-launcher { position: fixed; z-index: 2001; top: 90px; right: 24px; box-shadow: var(--el-box-shadow-light); }
.work-choice-dialog { position: fixed; right: 24px; bottom: 100px; width: min(430px, calc(100vw - 48px)); max-height: min(70vh, 550px); overflow: auto; z-index: 2000; border-radius: 15px; padding: 14px; border: 1px solid var(--el-border-color-light); background: var(--el-bg-color-overlay); color: var(--el-text-color-primary); box-shadow: var(--el-box-shadow-dark); }
.work-choice-dialog header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px; }
.work-choice-dialog header button, .work-choice-launcher { color: var(--el-text-color-primary); border: 1px solid var(--el-border-color); border-radius: 8px; background: var(--el-bg-color); padding: 6px 10px; cursor: pointer; }
.work-choice-launcher { position: fixed; bottom: 100px; right: 24px; z-index: 2000; }
</style>
