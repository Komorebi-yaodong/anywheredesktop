<script setup>
import { computed } from 'vue';
import { ElHeader, ElIcon, ElTooltip } from 'element-plus';
import { Loading, Edit, List, Check } from '@element-plus/icons-vue';
import defaultModelLogo from '../../../resources/icon.png?asset';

const props = defineProps({
  modelMap: Object,
  model: String,
  modelLogo: String,
  modelLogoRequestId: Number,
  isMcpLoading: Boolean,
  systemPrompt: String,
  hasTaskTool: Boolean,
  taskPanelVisible: Boolean,
  taskStatus: { type: String, default: '' },
});

const emit = defineEmits([
  'cancel-mcp',
  'open-model-dialog',
  'show-system-prompt',
  'toggle-task-panel',
  'model-logo-error'
]);

const handleLogoError = (event) => {
  const image = event.currentTarget;
  if (!image) return;
  emit('model-logo-error', {
    requestId: Number(image.dataset.logoRequestId),
    url: image.getAttribute('src') || ''
  });
};


// 1. 字符串转颜色函数 (HSL 模式)
const stringToColor = (str) => {
  if (!str) return '#3b82f6';
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = str.charCodeAt(i) + ((hash << 5) - hash);
  }
  const h = Math.abs(hash) % 360;
  const s = 60 + (Math.abs(hash) % 20); 
  const l = 50 + (Math.abs(hash) % 10);
  return `hsl(${h}, ${s}%, ${l}%)`;
};

// 2. 计算当前 Logo 颜色
const logoColor = computed(() => {
  const seed = props.model ? (props.model.split("|")[1] || 'default') : 'default';
  return stringToColor(seed);
});
</script>

<template>
  <el-header class="model-header">
    <div class="model-header-wrapper">
      
      <div class="header-content-group">
        
        <!-- 1. 模型选择器 -->
        <div 
          class="model-pill expandable-pill" 
          :class="{ 'is-disabled': isMcpLoading, 'is-loading': isMcpLoading }" 
          @click="!isMcpLoading && emit('open-model-dialog')"
        >
          <!-- Logo -->
          <div class="model-logo-container" :style="{ color: isMcpLoading || !modelLogo ? (isMcpLoading ? '#F59E0B' : logoColor) : undefined }">
            <img
              :key="`${modelLogoRequestId}:${modelLogo || defaultModelLogo}`"
              class="model-logo model-logo-image"
              :src="modelLogo || defaultModelLogo"
              :data-logo-request-id="modelLogoRequestId"
              referrerpolicy="no-referrer"
              alt="Model logo"
              @error="handleLogoError"
            >
          </div>
          
          <!-- 隐藏内容，hover 时显示 -->
          <div class="expandable-content">
            <span class="model-text">
              {{ isMcpLoading ? 'MCP工具加载中...' : (modelMap[model] || model || '选择模型') }}
            </span>
            
            <el-icon class="arrow-icon" :size="12">
              <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                <path d="M7 10L12 5L17 10" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
                <path d="M7 14L12 19L17 14" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
            </el-icon>
          </div>
        </div>

        <el-button v-if="isMcpLoading" text size="small" @click="emit('cancel-mcp')">取消加载</el-button>
        <!-- 分隔线 -->
        <div class="header-divider"></div>

        <!-- 2. 系统提示词展示/编辑 -->
        <div class="model-pill prompt-pill" @click="emit('show-system-prompt')">
          <el-icon :size="14" class="prompt-icon"><Edit /></el-icon>
          <span v-if="systemPrompt" class="model-text prompt-text">{{ systemPrompt }}</span>
          <span v-else class="model-text prompt-text placeholder">系统提示词</span>
        </div>

        <!-- 3. 任务进度面板开关（仅启用 Better Work 任务工具时显示；搜索改用 Ctrl/Cmd+F） -->
        <el-tooltip v-if="hasTaskTool" content="任务进度" placement="bottom" :show-after="500">
          <div class="model-pill icon-pill task-pill" :class="{ 'is-active': taskPanelVisible }"
            @click="emit('toggle-task-panel')">
            <el-icon :size="14" class="header-icon"><List /></el-icon>
            <span v-if="taskStatus" class="task-status-badge" :class="taskStatus">
              <el-icon v-if="taskStatus === 'in_progress'" class="spin" :size="10"><Loading /></el-icon>
              <el-icon v-else-if="taskStatus === 'completed'" :size="12"><Check /></el-icon>
            </span>
          </div>
        </el-tooltip>

      </div>
    </div>
  </el-header>
</template>

<style scoped>
.model-header {
  height: 40px; 
  width: 100%;
  padding: 0 16px;
  flex-shrink: 0;
  z-index: 9;
  background-color: transparent;
}

.model-header-wrapper {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: flex-end;
}

.header-content-group {
  display: flex;
  align-items: center;
  gap: 0px; /* 由分隔线控制间距 */
  flex: 1; 
  min-width: 0; 
}

/* 垂直分隔线样式 */
.header-divider {
  width: 1px;
  height: 14px;
  background-color: var(--el-border-color);
  margin: 0 8px; /* 左右间距 */
  flex-shrink: 0;
}

/* 统一的 Pill 样式基类 */
.model-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 8px;
  color: var(--chat-ink);
  background-color: transparent;
  border: 1px solid var(--chat-surface-edge);
  border-radius: 12px;
  cursor: pointer;
  transition: all 0.3s cubic-bezier(0.25, 0.8, 0.5, 1);
  user-select: none;
  height: 20px; 
  box-sizing: content-box; 
  flex-shrink: 0; 
}

.model-pill:hover {
  background-color: var(--chat-action-hover);
}

.model-pill:active {
  transform: scale(0.98);
}

.model-pill.is-disabled {
  opacity: 0.7;
  cursor: not-allowed;
}

/* === 可展开的模型选择器逻辑 === */
.expandable-pill .expandable-content {
  display: flex;
  align-items: center;
  gap: 6px;
  max-width: 0;
  overflow: hidden;
  opacity: 0;
  transition: max-width 0.3s cubic-bezier(0.25, 0.8, 0.5, 1), opacity 0.2s ease;
}

/* 悬浮时展开 OR 加载时展开 */
.expandable-pill:hover .expandable-content,
.expandable-pill.is-loading .expandable-content {
  max-width: 250px; 
  opacity: 1;
}

.expandable-pill:hover,
.expandable-pill.is-loading {
  padding-right: 12px; 
}

/* 旋转动画 */
@keyframes rotate-logo {
  0% { transform: rotate(0deg); }
  100% { transform: rotate(360deg); }
}

.model-logo-container {
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.model-logo {
  transition: transform 0.6s cubic-bezier(0.34, 1.56, 0.64, 1), color 0.3s;
}


.model-logo-image {
  width: 18px;
  height: 18px;
  object-fit: contain;
  display: block;
  border-radius: 4px;
}


.expandable-pill:hover .model-logo {
  transform: rotate(360deg);
}

/* 加载状态下的 Logo 动画 */
.expandable-pill.is-loading .model-logo {
  animation: rotate-logo 0.6s linear infinite;
}

/* === 系统提示词样式 === */
.prompt-pill {
  flex: 1; 
  min-width: 0; 
}

.prompt-icon {
  color: var(--chat-ink-secondary);
  flex-shrink: 0;
}

.prompt-text {
  font-size: 12px;
  color: var(--chat-ink);
  padding-right: 4px; /* 防止斜体或部分字体被截断 */
}

.prompt-text.placeholder {
  color: var(--chat-ink-secondary);
  font-style: italic;
}

/* 通用文本样式 */
.model-text {
  font-size: 13px;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 箭头和加载图标 */
.loading-icon, .arrow-icon {
  font-size: 12px;
  color: var(--chat-ink-secondary);
  flex-shrink: 0;
}

/* 新增：图标按钮样式 */
.icon-pill {
  color: var(--chat-ink-secondary);
  flex: 0 0 auto; 
  width: 28px;
  justify-content: center;
  margin-left: 2px;
}

.icon-pill:hover {
  color: var(--el-text-color-primary);
}

.header-icon {
  flex-shrink: 0;
}

/* 任务进度按钮 */
.task-pill {
  position: relative;
}

.task-pill.is-active {
  background-color: var(--el-color-primary-light-9);
  color: var(--el-color-primary);
}

.task-status-badge {
  position: absolute;
  top: -2px;
  right: -3px;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
}

.task-status-badge.pending {
  background-color: var(--el-text-color-placeholder);
}

.task-status-badge.completed {
  width: auto;
  height: auto;
  background-color: transparent;
  color: var(--el-color-success);
}

.task-status-badge.in_progress {
  width: auto;
  height: auto;
  background-color: transparent;
  color: var(--el-color-primary);
}

.task-status-badge.in_progress .spin {
  animation: task-badge-spin 1s linear infinite;
}

@keyframes task-badge-spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
</style>