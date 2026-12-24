<script setup>
import { ref, onMounted, computed, watch, onUnmounted, nextTick, onActivated, onDeactivated, inject } from 'vue'
import { useI18n } from 'vue-i18n'
import { useIdleView } from '../utils/useIdleView.js'
import { Refresh, Delete as DeleteIcon, ChatDotRound, InfoFilled, Edit, Upload, Download, Switch, QuestionFilled, Brush, FolderOpened, Share, ArrowRight, Folder, Plus } from '@element-plus/icons-vue'
import { ElMessage, ElMessageBox } from 'element-plus'

import { formatConversationReference, normalizeConversationId } from '../../../shared/conversationReference.js';

const { t } = useI18n();
const currentConfig = inject('config');

// --- Component State ---
const activeView = ref('local');
const localChatPath = ref('');
const webdavConfig = ref(null);
const isWebdavConfigValid = ref(false);
const isCloudDataLoaded = ref(false);

const CHAT_HISTORY_PAGE_SIZE_STORAGE_KEY = 'chats-page-size';
const CHAT_HISTORY_PAGE_SIZE_OPTIONS = [10, 20, 50, 100];
const CHAT_HISTORY_DEFAULT_PAGE_SIZE = 20;

function normalizeChatHistoryPageSize(value) {
    const numericValue = Number(value);
    return CHAT_HISTORY_PAGE_SIZE_OPTIONS.includes(numericValue)
        ? numericValue
        : CHAT_HISTORY_DEFAULT_PAGE_SIZE;
}

function loadChatHistoryPageSize() {
    try {
        return normalizeChatHistoryPageSize(localStorage.getItem(CHAT_HISTORY_PAGE_SIZE_STORAGE_KEY));
    } catch {
        return CHAT_HISTORY_DEFAULT_PAGE_SIZE;
    }
}

function persistChatHistoryPageSize(value) {
    try {
        localStorage.setItem(CHAT_HISTORY_PAGE_SIZE_STORAGE_KEY, String(normalizeChatHistoryPageSize(value)));
    } catch {
        // ignore localStorage persistence failure
    }
}

const COLLAPSED_PROJECTS_STORAGE_KEY = 'chats-collapsed-projects';

function loadCollapsedProjectIds() {
    try {
        const raw = localStorage.getItem(COLLAPSED_PROJECTS_STORAGE_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? parsed.filter((id) => typeof id === 'string') : [];
    } catch {
        return [];
    }
}

function persistCollapsedProjectIds(ids) {
    try {
        localStorage.setItem(COLLAPSED_PROJECTS_STORAGE_KEY, JSON.stringify(Array.from(ids)));
    } catch {
        // ignore localStorage persistence failure
    }
}

const localChatFiles = ref([]);
const cloudChatFiles = ref([]);
const isTableLoading = ref(false);
const selectedFiles = ref([]);

const remoteControlledSessions = ref([]);
let removeRemoteSessionsListener = null;
const remoteControlForFile = (file) => activeView.value === 'local'
    ? remoteControlledSessions.value.find(session => session.conversationId === file?.conversationId) : null;
const refreshRemoteControls = async () => {
    try {
        const result = await window.api.listRemoteControlledSessions?.();
        remoteControlledSessions.value = Array.isArray(result?.sessions) ? result.sessions : [];
    } catch { /* advisory control labels never block history loading */ }
};
const openRemoteControlledFile = async (file) => {
    try { await window.api.observeRemoteConversation(file.conversationId); }
    catch { ElMessage.error('打开远端控制会话失败，请刷新后重试。'); }
};

const currentPage = ref(1);
const pageSize = ref(loadChatHistoryPageSize());
const singleFileSyncing = ref({});
const isDeletingFiles = ref(false);
const sortMode = ref('createdAt');
const sortDirection = ref('desc');
const draggedFileBasenames = ref([]);
const dragOverProjectTarget = ref('');
const isProjectDragging = ref(false);
const dragGhostX = ref(0);
const dragGhostY = ref(0);
const dragGhostLabel = ref('');

const LOCAL_REFRESH_THROTTLE_MS = 2000;
const LOCAL_TITLE_HYDRATE_DELAY_MS = 120;
let localFilesInFlight = null;
let localFilesInFlightPath = '';
let localFilesRequestSeq = 0;
let localTitleHydrationSeq = 0;
let lastLocalFilesLoadedAt = 0;
let refreshDataInFlight = null;
let lastRefreshDataAt = 0;


// --- 项目（目录）分组状态 ---
const localProjects = ref({ version: 1, projects: [] });
const cloudProjects = ref({ version: 1, projects: [] });
const collapsedProjectIds = ref(new Set(loadCollapsedProjectIds()));

const initializedLocalCollapsePaths = new Set();

function initializeLocalProjectsCollapsed(projectsData) {
    const currentPath = String(localChatPath.value || '').trim();
    if (!currentPath || initializedLocalCollapsePaths.has(currentPath)) return;
    const projectIds = (Array.isArray(projectsData?.projects) ? projectsData.projects : [])
        .map((project) => String(project?.id || '').trim())
        .filter(Boolean);
    collapsedProjectIds.value = new Set([...collapsedProjectIds.value, ...projectIds]);
    initializedLocalCollapsePaths.add(currentPath);
}
const projectDeleteDialog = ref({ visible: false, id: '', name: '', busy: false });

const renameDialog = ref({ visible: false, file: null, title: '', projectId: '', originalProjectId: '', busy: false });

const applyWebdavConfig = (newWebdav) => {
    if (newWebdav) {
        const oldLocalPath = localChatPath.value;
        localChatPath.value = newWebdav.localChatPath || '';
        webdavConfig.value = {...newWebdav};
        isWebdavConfigValid.value = !!(webdavConfig.value.url && webdavConfig.value.data_path);

        isCloudDataLoaded.value = false;

        
        // 如果本地路径发生变化，且当前在"本地对话"视图，则重新获取列表
        if (oldLocalPath !== localChatPath.value) {
            if (activeView.value === 'local') {
                if (localChatPath.value) {
                    fetchLocalFiles(true);
                } else {
                    localChatFiles.value = [];
                }
            }
        }
    }
};
// Never redirect an in-flight transfer or its index write to a new account.
let configChangedDuringTransfer = false;
watch(() => currentConfig.value?.webdav, config => {
    if (isSyncing.value) {
        configChangedDuringTransfer = true;
        for (const job of [...transfers.value]) cancelTransfer(job);
    } else applyWebdavConfig(config || {});
}, {deep: true});

// --- Sync Progress State ---
const syncDialogVisible = ref(false);
const transfers = ref([]);
const isSyncing = computed(() => transfers.value.length > 0);
const transferIndicators = computed(() => ['upload', 'download', 'delete'].map(direction => ({
    direction, count: transfers.value.filter(job => job.direction === direction).length
})).filter(item => item.count));
let nextTransferId = 0;
let transferQueue = Promise.resolve();

function startTransfer(direction, title) {
    const job = {id: ++nextTransferId, direction, title, progress: 0, status: t('chats.alerts.queued'),
        controller: new AbortController(), running: false, finishing: false};
    transfers.value.push(job);
    return transfers.value.at(-1);
}

function finishTransfer(job) {
    transfers.value = transfers.value.filter(item => item.id !== job.id);
    if (!transfers.value.length) {
        syncDialogVisible.value = false;
        if (configChangedDuringTransfer) {
            configChangedDuringTransfer = false;
            cloudChatFiles.value = [];
            cloudProjects.value = {version: 2, projects: [], conversations: {}};
            applyWebdavConfig(currentConfig.value?.webdav || {});
            ElMessage.warning(t('chats.alerts.targetChanged'));
        }
    }
}

function cancelTransfer(job) {
    if (job.finishing || job.controller.signal.aborted) return;
    job.controller.abort();
    if (!job.running) finishTransfer(job);
}

// Keep full project commits in the same queue as their file transfers. Each
// queued job owns its own signal and captures its original source, not the tab.
function queueTransfer(direction, title, run) {
    if (isDeletingFiles.value || configChangedDuringTransfer) return;
    const job = startTransfer(direction, title);
    const directory = localChatPath.value;
    const execute = async () => {
        try {
            if (job.controller.signal.aborted) return;
            if (directory !== localChatPath.value) {
                throw new Error(t('chats.alerts.targetChanged'));
            }
            job.running = true;
            await run(job);
        } catch (error) {
            if (error.message !== 'Cancelled') ElMessage.error(formatSyncError(error));
        } finally {
            finishTransfer(job);
        }
    };
    transferQueue = transferQueue.then(execute, execute);
    return transferQueue;
}

let cloudProjectsWriteQueue = Promise.resolve();

const enqueueCloudProjectsWrite = (task) => {
    const run = cloudProjectsWriteQueue.then(task, task);
    cloudProjectsWriteQueue = run.catch(() => {});
    return run;
};

const retryCloudProjectsWrite = async (task) => {
    const delays = [200, 500, 1000];
    let lastError;
    for (let attempt = 0; attempt <= delays.length; attempt += 1) {
        try {
            return await task();
        } catch (error) {
            lastError = error;
            const message = formatSyncError(error, '').toLowerCase();
            const status = Number(error?.status ?? error?.statusCode ?? error?.response?.status ?? error?.response?.statusCode);
            const retryable = status === 423 || message.includes('423') || message.includes('locked') || message.includes('aborted');
            if (!retryable || attempt === delays.length) throw error;
            await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
        }
    }
    throw lastError;
};


// --- 自动清理功能状态 ---
const showCleanDialog = ref(false);
const cleanDaysOption = ref(30); 
const cleanCustomDays = ref(60);
const isCleaning = ref(false);

// --- 框选功能状态 ---
const isDragActive = ref(false); // 视觉上的选框是否显示
const selectionBox = ref({ top: 0, left: 0, width: 0, height: 0 });
const chatListRef = ref(null);
let savedScrollTop = 0;
const rowsSuspended = useIdleView({
    retire() {
        if (isMouseDown || isDragActive.value || isProjectDragging.value || isSyncing.value ||
            isDeletingFiles.value || isCleaning.value || Object.values(singleFileSyncing.value).some(Boolean) ||
            renameDialog.value.visible || projectDeleteDialog.value.visible || showCleanDialog.value) return false;
        savedScrollTop = getChatScrollWrap()?.scrollTop || 0;
    },
    restore() {
        nextTick(() => {
            const wrap = getChatScrollWrap();
            if (wrap) wrap.scrollTop = savedScrollTop;
        });
    }
});

let startX = 0;
let startY = 0;
let isMouseDown = false;
let hasMoved = false; 
// 记录拖拽开始前哪些文件是选中的 (Set<Basename>)
let initialSelectionSnap = new Set();
let selectionScrollWrap = null;
let selectionStartContentX = 0;
let selectionStartContentY = 0;
let selectionPointerX = 0;
let selectionPointerY = 0;

// --- Computed Properties ---
const getFileMap = (fileList) => new Map(fileList.map(f => [f.basename, f]));
const PROJECT_UNGROUPED_DROP_ID = '__ungrouped__';

const uploadableCount = computed(() => {
    if (!isWebdavConfigValid.value) return 0;
    const cloudMap = getFileMap(cloudChatFiles.value);
    return localChatFiles.value.filter(local => shouldUploadFile(local, cloudMap.get(local.basename))).length;
});

const downloadableCount = computed(() => {
    if (!isWebdavConfigValid.value) return 0;
    const localMap = getFileMap(localChatFiles.value);
    return cloudChatFiles.value.filter(cloud => shouldDownloadFile(cloud, localMap.get(cloud.basename))).length;
});

const currentFiles = computed(() => {
    const fileList = activeView.value === 'local' ? localChatFiles.value : cloudChatFiles.value;
    return [...fileList].sort(compareFilesBySortMode);
});
const paginatedFiles = computed(() => {
    const start = (currentPage.value - 1) * pageSize.value;
    const end = start + pageSize.value;
    return currentFiles.value.slice(start, end);
});

// --- 项目分组视图 ---
const activeProjectsData = computed(() =>
    activeView.value === 'local' ? localProjects.value : cloudProjects.value
);

const canCopyConversationId = (file) => activeView.value === 'local' && file?.format === 'sqlite' && !!normalizeConversationId(file.conversationId);
const copyConversationId = async (file) => {
    if (!canCopyConversationId(file)) return;
    const reference = formatConversationReference(normalizeTitleValue(file), file.conversationId);
    try { await window.api.copyText(reference); ElMessage.success('会话ID已复制'); }
    catch { ElMessage.error('复制会话ID失败'); }
};

const getConversationReference = (file) => {
    if (file?.format === 'sqlite' && typeof file?.conversationId === 'string' && file.conversationId.trim()) {
        return file.conversationId.trim();
    }
    return resolveFileBasename(file);
};

const fileByBasename = computed(() => {
    const fileList = activeView.value === 'local' ? localChatFiles.value : cloudChatFiles.value;
    const map = new Map();
    fileList.forEach((file) => {
        const basename = resolveFileBasename(file);
        const reference = getConversationReference(file);
        if (basename) map.set(basename, file);
        if (reference) map.set(reference, file);
        if (file?.legacyJson) map.set(String(file.legacyJson), file);
    });
    return map;
});

const getJsonBasenameCandidate = (value) => {
    const basename = String(value || '').trim();
    if (!basename) return '';
    return basename.toLowerCase().endsWith('.json') ? basename : `${basename}.json`;
};

const resolveProjectFileBasename = (value, map = fileByBasename.value) => {
    const basename = String(value || '').trim();
    if (!basename) return '';
    if (map.has(basename)) return basename;
    const jsonBasename = getJsonBasenameCandidate(basename);
    return map.has(jsonBasename) ? jsonBasename : basename;
};

const isSameProjectFile = (projectFile, basename) => {
    const rawProjectFile = String(projectFile || '').trim();
    const rawBasename = String(basename || '').trim();
    if (!rawProjectFile || !rawBasename) return false;
    return rawProjectFile === rawBasename || getJsonBasenameCandidate(rawProjectFile) === rawBasename;
};

const assignedBasenames = computed(() => {
    const set = new Set();
    const projects = Array.isArray(activeProjectsData.value?.projects) ? activeProjectsData.value.projects : [];
    const map = fileByBasename.value;
    projects.forEach((project) => {
        const references = [
            ...(Array.isArray(project?.conversationIds) ? project.conversationIds : []),
            ...(Array.isArray(project?.files) ? project.files : [])
        ];
        references.forEach((reference) => {
            const file = map.get(resolveProjectFileBasename(reference, map));
            const logicalReference = getConversationReference(file);
            if (logicalReference) set.add(logicalReference);
        });
    });
    return set;
});

// 项目按 name 字典序置顶；项目内文件按当前排序模式排序；保留空项目以便拖入。
const projectGroups = computed(() => {
    const projects = Array.isArray(activeProjectsData.value?.projects) ? [...activeProjectsData.value.projects] : [];
    projects.sort((a, b) =>
        String(a?.name || '').localeCompare(String(b?.name || ''), undefined, { numeric: true, sensitivity: 'base' })
    );
    const map = fileByBasename.value;
    return projects.map((project) => {
        const references = [
            ...(Array.isArray(project?.conversationIds) ? project.conversationIds : []),
            ...(Array.isArray(project?.files) ? project.files : [])
        ];
        const seen = new Set();
        const files = references
            .map((reference) => map.get(resolveProjectFileBasename(reference, map)))
            .filter((file) => {
                const logicalReference = getConversationReference(file);
                if (!logicalReference || seen.has(logicalReference)) return false;
                seen.add(logicalReference);
                return true;
            })
            .sort(compareFilesBySortMode);
        return {
            id: project.id,
            name: project.name || project.id,
            files,
            count: files.length,
            collapsed: collapsedProjectIds.value.has(project.id)
        };
    });
});

// 未分组文件（参与分页）
const ungroupedFiles = computed(() => {
    const assigned = assignedBasenames.value;
    return currentFiles.value.filter((file) => !assigned.has(getConversationReference(file)));
});

const paginatedUngrouped = computed(() => {
    const start = (currentPage.value - 1) * pageSize.value;
    const end = start + pageSize.value;
    return ungroupedFiles.value.slice(start, end);
});

// 扁平渲染行：项目头 + 项目内文件 + 未分组标签 + 未分组文件
const displayRows = computed(() => {
    const rows = [];
    const groups = projectGroups.value;
    groups.forEach((group) => {
        rows.push({ kind: 'project', id: group.id, name: group.name, count: group.count, collapsed: group.collapsed });
        if (!group.collapsed) {
            group.files.forEach((file) => rows.push({ kind: 'file', file, projectId: group.id }));
        }
    });
    const ungrouped = paginatedUngrouped.value;
    if (groups.length > 0) {
        rows.push({ kind: 'ungrouped-label' });
    }
    ungrouped.forEach((file) => rows.push({ kind: 'file', file, projectId: null }));
    return rows;
});

// 当前可见文件（用于全选/框选）
const visibleFiles = computed(() => displayRows.value.filter((r) => r.kind === 'file').map((r) => r.file));

// --- Helper Functions ---
const normalizeDateValue = (value) => {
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
    if (Number.isNaN(date.getTime()) || date.getTime() <= 0) return '';
    return date.toISOString();
};

const formatDate = (dateString) => {
    const normalized = normalizeDateValue(dateString);
    if (!normalized) return 'N/A';
    return new Date(normalized).toLocaleString();
};
const formatBytes = (bytes, decimals = 2) => {
    if (!bytes || bytes === 0) return '0 Bytes';
    const k = 1024; const dm = decimals < 0 ? 0 : decimals; const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
};

const getSafeString = (value) => (typeof value === 'string' ? value : '');


const formatSyncError = (error, fallback = '同步失败') => {
    if (!error) return fallback;
    const message = typeof error === 'string'
        ? error
        : typeof error?.message === 'string' && error.message
            ? error.message
            : '';
    const known = {
        webdav_uploaded_file_missing: '上传后未在云端找到会话文件。',
        webdav_uploaded_file_size_mismatch: '云端会话文件大小与本地快照不一致。',
        webdav_upload_verify_failed: '云端未确认会话文件已上传完成。',
        uploaded_database_descriptor_missing: '云端会话索引未写入，请重试。',
        uploaded_database_project_assignment_missing: '云端会话项目归属未写入，请重试。',
        conversation_snapshot_empty: '本地会话快照为空，无法上传。'
    };
    if (message && known[message]) return known[message];
    if (message) return message;

    const status = Number(error?.status ?? error?.statusCode ?? error?.response?.status ?? error?.response?.statusCode);
    const statusText = [error?.statusText, error?.response?.statusText]
        .find((value) => typeof value === 'string' && value.trim())?.trim() || '';
    return Number.isInteger(status) && status >= 100 && status <= 599
        ? `Invalid response: ${status}${statusText ? ` ${statusText}` : ''}`
        : fallback;
};



const resolveFileBasename = (file) => {
    if (!file || typeof file !== 'object') return '';

    if (typeof file.basename === 'string' && file.basename.trim()) {
        return file.basename.trim();
    }

    if (typeof file.name === 'string' && file.name.trim()) {
        return file.name.trim();
    }

    if (typeof file.path === 'string' && file.path.trim()) {
        const normalizedPath = file.path.replace(/\\/g, '/');
        const segments = normalizedPath.split('/').filter(Boolean);
        return segments.length > 0 ? segments[segments.length - 1] : '';
    }

    return '';
};

const resolveWebdavDataPath = () => {
    const rawPath = webdavConfig.value?.data_path ?? webdavConfig.value?.path ?? '';
    const normalized = String(rawPath || '').trim();
    if (!normalized) return '';
    return normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
};

const CHAT_METADATA_BATCH_SIZE = 10;

const buildChatWebdavInput = (extra = {}) => buildWebdavInput({
    useChatMetadata: true,
    ...extra
});

const extractSessionTitleFromContent = (jsonString, fallbackBasename = '') => {
    const normalizedFallback = typeof fallbackBasename === 'string' ? fallbackBasename.trim() : '';
    try {
        const sessionData = JSON.parse(typeof jsonString === 'string' ? jsonString : '{}');
        if (!sessionData || sessionData.anywhere_history !== true) return '';

        const rawMetadata = sessionData.sessionMetadata && typeof sessionData.sessionMetadata === 'object'
            ? sessionData.sessionMetadata
            : {};
        const rawTitle = typeof rawMetadata.title === 'string' ? rawMetadata.title.trim() : '';
        return rawTitle || (normalizedFallback.endsWith('.json') ? normalizedFallback.slice(0, -5) : normalizedFallback);
    } catch {
        return '';
    }
};

const buildChatMetadataPayload = (basename, jsonString, fallbackFile = null) => {
    const titleFromContent = extractSessionTitleFromContent(jsonString, basename);
    const fallbackTitle = normalizeTitleValue(fallbackFile || { basename });
    const fallbackCreatedAt = normalizeDateValue(fallbackFile?.createdAt || fallbackFile?.birthtime || fallbackFile?.ctime || fallbackFile?.lastmod || '');
    const fallbackUpdatedAt = normalizeDateValue(fallbackFile?.updatedAt || fallbackFile?.lastmod || fallbackCreatedAt || '');

    return {
        title: titleFromContent || fallbackTitle,
        createdAt: fallbackCreatedAt || fallbackUpdatedAt,
        updatedAt: fallbackUpdatedAt || fallbackCreatedAt
    };
};

const buildCloudUploadFilePayload = async (basename, options = {}) => {
    const normalizedBasename = getSafeString(basename);
    const localPath = options.localPath || `${localChatPath.value}/${normalizedBasename}`;
    const localFile = options.localFile || localChatFiles.value.find((file) => file.basename === normalizedBasename);
    if (!localFile) {
        throw new Error(t('chats.alerts.localFileMissing', { filename: normalizedBasename }));
    }

    const content = typeof options.content === 'string'
        ? options.content
        : await window.api.readLocalFile(localPath);

    return {
        filename: normalizedBasename,
        content,
        lastModified: toUtcString(getCompareTimestamp(localFile)),
        chatMetadata: buildChatMetadataPayload(normalizedBasename, content, localFile)
    };
};

const normalizeChatFile = (file, source = 'local') => {
    const basename = resolveFileBasename(file);
    const size = Number(file?.size);
    const normalizedTitle = typeof file?.title === 'string' ? file.title.trim() : '';

    const normalized = {
        ...file,
        basename,
        title: normalizedTitle || (file?.format === 'sqlite' ? '未命名会话' : (basename.endsWith('.json') ? basename.slice(0, -5) : basename)),
        size: Number.isFinite(size) ? size : 0,
        createdAt: normalizeDateValue(file?.createdAt ?? file?.birthtime ?? file?.ctime ?? ''),
        updatedAt: normalizeDateValue(file?.updatedAt ?? file?.lastmod ?? file?.lastModified ?? file?.mtime ?? ''),
        lastmod: normalizeDateValue(file?.lastmod ?? file?.lastModified ?? file?.mtime ?? file?.updatedAt ?? ''),
        type: typeof file?.type === 'string' && file.type ? file.type : 'file'
    };

    if (!normalized.createdAt) {
        normalized.createdAt = normalized.updatedAt || normalized.lastmod;
    }

    if (!normalized.updatedAt) {
        normalized.updatedAt = normalized.lastmod || normalized.createdAt;
    }

    if (source === 'local' && !normalized.path && localChatPath.value && basename) {
        normalized.path = `${localChatPath.value}/${basename}`;
    }

    return normalized;
};

const normalizeTitleValue = (file) => {
    const rawTitle = typeof file?.title === 'string' ? file.title.trim() : '';
    if (rawTitle) return rawTitle;
    if (file?.format === 'sqlite') return '未命名会话';
    const basename = resolveFileBasename(file);
    return basename.endsWith('.json') ? basename.slice(0, -5) : basename;
};

const isCloudView = computed(() => activeView.value === 'cloud');
const showCreatedAtColumn = computed(() => true);
const chatTableColumns = computed(() => (
    '24px minmax(0, 1.8fr) minmax(168px, 1fr) minmax(168px, 1fr) minmax(120px, 0.7fr) 168px'
));

const getSortDirectionLabel = () => sortDirection.value === 'asc' ? '↑' : '↓';

const getColumnSortLabel = (mode) => `${t(`chats.sort.${mode}`)} ${getSortDirectionLabel()}`;

const toggleSort = (mode) => {
    if (sortMode.value === mode) {
        sortDirection.value = sortDirection.value === 'asc' ? 'desc' : 'asc';
    } else {
        sortMode.value = mode;
        sortDirection.value = mode === 'name' ? 'asc' : 'desc';
    }

    currentPage.value = 1;
};

const ensureValidSortModeForView = () => {
    if (!['name', 'createdAt', 'updatedAt', 'size'].includes(sortMode.value)) {
        sortMode.value = 'updatedAt';
        sortDirection.value = 'desc';
    }
};


const formatFileTimeSummary = (file) => {
    const created = formatDate(file?.createdAt || file?.lastmod);
    const updated = formatDate(file?.updatedAt || file?.lastmod || file?.createdAt);
    return `${created} | ${updated}`;
};

const safeDateValue = (value) => {
    const normalized = normalizeDateValue(value);
    return normalized ? new Date(normalized).getTime() : 0;
};

const getCompareTimestamp = (file) => file?.updatedAt || file?.lastmod || file?.createdAt || '';

const compareFilesBySortMode = (a, b) => {
    let result = 0;

    if (sortMode.value === 'name') {
        result = normalizeTitleValue(a).localeCompare(normalizeTitleValue(b), undefined, {
            numeric: true,
            sensitivity: 'base'
        });
    } else if (sortMode.value === 'updatedAt') {
        result = safeDateValue(b?.updatedAt || b?.lastmod || b?.createdAt) - safeDateValue(a?.updatedAt || a?.lastmod || a?.createdAt);
    } else if (sortMode.value === 'size') {
        result = Number(b?.size || 0) - Number(a?.size || 0);
    } else {
        result = safeDateValue(b?.createdAt || b?.lastmod) - safeDateValue(a?.createdAt || a?.lastmod);
    }

    return sortDirection.value === 'asc' ? -result : result;
};

const shouldUploadFile = (local, cloudFile) => {
    if (!cloudFile) return true;
    return safeDateValue(getCompareTimestamp(local)) > safeDateValue(getCompareTimestamp(cloudFile));
};

const shouldDownloadFile = (cloud, localFile) => {
    if (!localFile) return true;
    return safeDateValue(getCompareTimestamp(cloud)) > safeDateValue(getCompareTimestamp(localFile));
};



const buildWebdavInput = (extra = {}) => ({
    webdavConfig: {
        url: getSafeString(webdavConfig.value?.url),
        username: getSafeString(webdavConfig.value?.username),
        password: getSafeString(webdavConfig.value?.password),
        path: resolveWebdavDataPath() || getSafeString(webdavConfig.value?.path) || '/anywhere_data'
    },
    ...extra
});

const ensureWebdavResult = (result, fallbackReason = 'webdav_operation_failed') => {
    if (!result || result.ok === false) {
        throw new Error(result?.reason || result?.error || fallbackReason);
    }
    return result;
};


const toUtcString = (value) => {
    const normalized = normalizeDateValue(value);
    if (!normalized) return '';
    return new Date(normalized).toUTCString();
};



const handleWindowFocus = () => {
    refreshData(true, { throttle: true });
};

async function saveLocalChatPath(pathValue = '') {
    const normalizedPath = typeof pathValue === 'string' ? pathValue.trim() : '';
    localChatPath.value = normalizedPath;

    if (currentConfig.value?.webdav && typeof currentConfig.value.webdav === 'object') {
        currentConfig.value.webdav.localChatPath = normalizedPath;
    }
    if (webdavConfig.value && typeof webdavConfig.value === 'object') {
        webdavConfig.value = {
            ...webdavConfig.value,
            localChatPath: normalizedPath
        };
    }

    await window.api.saveSetting('webdav.localChatPath', normalizedPath);

    if (!normalizedPath) {
        localChatFiles.value = [];
        selectedFiles.value = [];
        currentPage.value = 1;
        return;
    }

    await fetchLocalFiles();
}

async function selectLocalChatPath() {
    if (isSyncing.value) return;
    try {
        const path = await window.api.selectDirectory();
        if (!path || isSyncing.value) return;
        await saveLocalChatPath(path);
        ElMessage.success(t('chats.alerts.localPathConfigured'));
    } catch (error) {
        ElMessage.error(`${t('chats.alerts.localPathSaveFailed')}: ${error.message}`);
    }
}


onMounted(() => {
    // The shell has already loaded the configuration before mounting this page.
    const webdav = currentConfig.value?.webdav;
    if (webdav) {
        localChatPath.value = webdav.localChatPath || '';
        webdavConfig.value = {...webdav};
        isWebdavConfigValid.value = !!(webdav.url && webdav.data_path);
    }
});

onActivated(() => {
    void refreshRemoteControls();
    removeRemoteSessionsListener = window.api.onRemoteSessionsChanged?.(refreshRemoteControls);
    window.addEventListener('focus', handleWindowFocus);
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('mouseup', onGlobalMouseUp);
    window.addEventListener('mousemove', onGlobalMouseMove);
    window.addEventListener('wheel', onProjectDragWheel, { passive: false });
    refreshData(true, { throttle: true });
});

onDeactivated(() => {
    detachSelectionScroll();
    removeRemoteSessionsListener?.();
    removeRemoteSessionsListener = null;
    window.removeEventListener('focus', handleWindowFocus);
    window.removeEventListener('keydown', handleKeyDown);
    window.removeEventListener('mouseup', onGlobalMouseUp);
    window.removeEventListener('mousemove', onGlobalMouseMove);
    window.removeEventListener('wheel', onProjectDragWheel);
    resetProjectDragState();
});

onUnmounted(() => {
    detachSelectionScroll();
    removeRemoteSessionsListener?.();
    window.removeEventListener('focus', handleWindowFocus);
    window.removeEventListener('keydown', handleKeyDown);
    window.removeEventListener('mouseup', onGlobalMouseUp);
    window.removeEventListener('mousemove', onGlobalMouseMove);
    window.removeEventListener('wheel', onProjectDragWheel);
    resetProjectDragState();
});

// --- 框选核心逻辑 ---

const onMouseDown = (e) => {
    if (e.button !== 0) return; // 仅左键

    // 排除特定交互元素（名称区改用拖拽改归属，时间/大小区才触发框选）
    if (e.target.closest('.list-checkbox') || e.target.closest('.list-actions') || e.target.closest('.el-button') || e.target.closest('.project-header') || e.target.closest('.list-title')) {
        return;
    }

    const container = chatListRef.value?.closest('.table-container');
    if (!container) return;

    const containerRect = container.getBoundingClientRect();

    isMouseDown = true;
    hasMoved = false;
    startX = e.clientX;
    startY = e.clientY;
    selectionPointerX = startX;
    selectionPointerY = startY;
    selectionScrollWrap = getChatScrollWrap();
    selectionStartContentX = startX - containerRect.left + (selectionScrollWrap?.scrollLeft || 0);
    selectionStartContentY = startY - containerRect.top + (selectionScrollWrap?.scrollTop || 0);
    selectionScrollWrap?.addEventListener('scroll', onSelectionScroll, { passive: true });

    // 快照：记录当前已选中的文件ID
    initialSelectionSnap = new Set(selectedFiles.value.map(f => f.basename));

    selectionBox.value = {
        left: startX - containerRect.left,
        top: startY - containerRect.top,
        width: 0,
        height: 0
    };

    // 不在此处 preventDefault，以便支持点击事件冒泡
};

const onGlobalMouseMove = (e) => {
    if (dragPending) {
        handleProjectDragMove(e);
        return;
    }
    if (!isMouseDown) return;

    const currentX = e.clientX;
    const currentY = e.clientY;
    selectionPointerX = currentX;
    selectionPointerY = currentY;

    // 移动阈值判定，防止点击时的微小抖动被误判为拖拽
    if (!hasMoved && (Math.abs(currentX - startX) > 5 || Math.abs(currentY - startY) > 5)) {
        hasMoved = true;
        isDragActive.value = true; 
        // 拖拽开始，清除浏览器默认的文本选择
        window.getSelection()?.removeAllRanges();
    }

    if (hasMoved) {
        e.preventDefault(); // 阻止后续默认行为

        updateSelectionBoxFromPointer();
    }
};

const updateSelectionBoxFromPointer = () => {
    const container = chatListRef.value?.closest('.table-container');
    if (!container) return;
    const wrap = selectionScrollWrap || getChatScrollWrap();
    const scrollLeft = wrap?.scrollLeft || 0;
    const scrollTop = wrap?.scrollTop || 0;
    const currentContentX = selectionPointerX - container.getBoundingClientRect().left + scrollLeft;
    const currentContentY = selectionPointerY - container.getBoundingClientRect().top + scrollTop;
    const left = Math.min(selectionStartContentX, currentContentX) - scrollLeft;
    const top = Math.min(selectionStartContentY, currentContentY) - scrollTop;
    const width = Math.abs(currentContentX - selectionStartContentX);
    const height = Math.abs(currentContentY - selectionStartContentY);
    selectionBox.value = { left, top, width, height };
    updateSelectionInvert();
};

const onSelectionScroll = () => {
    if (!isMouseDown || !hasMoved) return;
    updateSelectionBoxFromPointer();
};

const detachSelectionScroll = () => {
    if (!selectionScrollWrap) return;
    selectionScrollWrap.removeEventListener('scroll', onSelectionScroll);
    selectionScrollWrap = null;
};

const updateSelectionInvert = () => {
    if (!chatListRef.value) return;

    const container = chatListRef.value.closest('.table-container');
    if (!container) return;

    const containerRect = container.getBoundingClientRect();
    const items = chatListRef.value.querySelectorAll('.chat-list-item');
    const boxRect = {
        left: containerRect.left + selectionBox.value.left,
        top: containerRect.top + selectionBox.value.top,
        right: containerRect.left + selectionBox.value.left + selectionBox.value.width,
        bottom: containerRect.top + selectionBox.value.top + selectionBox.value.height
    };

    const currentInBox = new Set();

    // 1. 找出当前所有在框内的文件（以 data-basename 标识，兼容分组渲染）
    items.forEach((item) => {
        const basename = item.dataset?.basename;
        if (!basename) return;
        const itemRect = item.getBoundingClientRect();

        // AABB 碰撞检测
        const isIntersecting = !(
            boxRect.left > itemRect.right ||
            boxRect.right < itemRect.left ||
            boxRect.top > itemRect.bottom ||
            boxRect.bottom < itemRect.top
        );

        if (isIntersecting) {
            currentInBox.add(basename);
        }
    });

    // 2. 应用反转逻辑 (XOR)，仅作用于当前可见文件
    selectedFiles.value = visibleFiles.value.filter(file => {
        const wasSelected = initialSelectionSnap.has(file.basename);
        const isInBox = currentInBox.has(file.basename);

        if (isInBox) {
            return !wasSelected; // 反转
        } else {
            return wasSelected;  // 保持
        }
    });
};

const onGlobalMouseUp = (e) => {
    if (dragPending) {
        finishProjectDrag();
        return;
    }
    if (isMouseDown) {
        // 如果没有发生拖拽，且没有按住 Ctrl/Shift，且点击的是空白处（不是列表项），则清空选择
        // 这是为了符合“点击空白处取消选择”的直觉
        if (!hasMoved && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
            if (!e.target.closest('.chat-list-item')) {
                selectedFiles.value = [];
            }
        }
    }

    isMouseDown = false;
    detachSelectionScroll();
    
    if (isDragActive.value) {
        isDragActive.value = false;
        // 延时重置 hasMoved，防止触发 click 事件
        setTimeout(() => { hasMoved = false; }, 0);
    } else {
        hasMoved = false;
    }
    
    selectionBox.value = { top: 0, left: 0, width: 0, height: 0 };
};

// 列表项点击处理 (保持原有逻辑)
const handleItemClick = (file) => {
    // 如果刚刚发生了框选或项目拖拽，则忽略此次点击（避免抬起鼠标时触发 click 导致状态再次反转）
    if (hasMoved || justDraggedProject) return;

    toggleFileSelection(file, !isFileSelected(file));
};

const handleKeyDown = (e) => {
    const activeEl = document.activeElement;
    const tagName = activeEl.tagName;
    
    if (
        (tagName === 'INPUT' && !['checkbox', 'radio'].includes(activeEl.type)) || 
        tagName === 'TEXTAREA' || 
        activeEl.isContentEditable
    ) {
        return;
    }

    if (e.key === 'Escape' && !e.defaultPrevented && !e.isComposing && !e.repeat &&
        !syncDialogVisible.value && !renameDialog.value.visible && !showCleanDialog.value && !projectDeleteDialog.value.visible) {
        isMouseDown = false;
        detachSelectionScroll();
        isDragActive.value = false;
        resetProjectDragState();
        selectedFiles.value = [];
        e.preventDefault();
        return;
    }

    // Ctrl+A 全选
    if ((e.ctrlKey || e.metaKey) && e.key === 'a') {
        e.preventDefault();
        toggleSelectAll();
        return;
    }

    if (e.key === 'Delete' || (e.key === 'Backspace' && !e.altKey && !e.ctrlKey && !e.shiftKey)) {
        if (e.repeat) return;
        if (selectedFiles.value.length > 0) {
            e.preventDefault();
            deleteFiles(selectedFiles.value);
        }
    }
};

watch(pageSize, (newValue, oldValue) => {
    const normalizedValue = normalizeChatHistoryPageSize(newValue);
    if (normalizedValue !== newValue) {
        pageSize.value = normalizedValue;
        return;
    }
    if (normalizedValue !== oldValue) {
        currentPage.value = 1;
    }
    persistChatHistoryPageSize(normalizedValue);
});

watch(ungroupedFiles, (files) => {
    const totalPages = Math.max(1, Math.ceil((Array.isArray(files) ? files.length : 0) / pageSize.value));
    if (currentPage.value > totalPages) {
        currentPage.value = totalPages;
    }
});

watch(sortMode, () => {
    currentPage.value = 1;
});

watch(activeView, () => {
    ensureValidSortModeForView();
}, { immediate: true });



watch(activeView, async (newView) => {
    if (newView === 'cloud' && !isCloudDataLoaded.value && isWebdavConfigValid.value) {
        const loaded = await fetchCloudFiles();
        isCloudDataLoaded.value = loaded;
    } else if (newView === 'local' && localChatPath.value) {
        await fetchLocalFiles();
    }
    selectedFiles.value = []; 
});

// --- Main Functions ---
const normalizeProjectsResult = (result) => {
    const projects = Array.isArray(result?.projects) ? result.projects : [];
    const conversations = result?.conversations && typeof result.conversations === 'object' && !Array.isArray(result.conversations)
        ? result.conversations
        : {};
    return {
        version: Number(result?.version) || 2,
        ...(typeof result?._localRevision === 'string' ? { _localRevision: result._localRevision } : {}),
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

async function fetchLocalProjects() {
    if (!localChatPath.value) {
        localProjects.value = { version: 1, projects: [] };
        return;
    }
    try {
        const result = await window.api.readLocalProjects(localChatPath.value);
        localProjects.value = normalizeProjectsResult(result);
        initializeLocalProjectsCollapsed(localProjects.value);
    } catch (error) {
        console.warn('[chats] 读取本地项目失败:', error);
        ElMessage.warning('读取项目目录失败，已保留当前列表');
    }
}

async function fetchCloudProjects() {
    if (!isWebdavConfigValid.value) {
        cloudProjects.value = { version: 1, projects: [] };
        return;
    }
    try {
        const result = await window.api.readCloudProjects(buildWebdavInput());
        cloudProjects.value = normalizeProjectsResult(result);
    } catch (error) {
        console.warn('[chats] 读取云端项目失败:', error);
        cloudProjects.value = { version: 1, projects: [] };
    }
}

async function persistLocalProjects() {
    if (!localChatPath.value) return;
    const saved = await window.api.writeLocalProjects(localChatPath.value, localProjects.value);
    localProjects.value = normalizeProjectsResult(saved.data);
}

async function persistCloudProjects() {
    if (!isWebdavConfigValid.value) return;
    await window.api.writeCloudProjects(buildWebdavInput(), cloudProjects.value);
}

const toggleProjectCollapse = (projectId) => {
    const id = String(projectId || '');
    if (!id) return;
    const next = new Set(collapsedProjectIds.value);
    if (next.has(id)) {
        next.delete(id);
    } else {
        next.add(id);
    }
    collapsedProjectIds.value = next;
    persistCollapsedProjectIds(next);
};

// --- 项目 CRUD ---
const setActiveProjectsData = (data) => {
    const previous = activeView.value === 'local' ? localProjects.value : cloudProjects.value;
    const next = normalizeProjectsResult({
        ...previous,
        ...data,
        conversations: data?.conversations || previous?.conversations || {}
    });
    if (activeView.value === 'local') {
        localProjects.value = next;
    } else {
        cloudProjects.value = next;
    }
};

async function persistActiveProjects() {
    if (activeView.value === 'local') {
        await persistLocalProjects();
    } else {
        await persistCloudProjects();
    }
}


const findProjectIdInData = (data, file) => {
    const normalized = normalizeProjectsResult(data);
    const reference = getConversationReference(file);
    const basename = resolveFileBasename(file);
    const aliases = new Set([reference, basename, file?.legacyJson, file?.title, file?.title ? `${file.title}.json` : ''].map((value) => String(value || '').trim()).filter(Boolean));
    return normalized.projects.find((project) =>
        (project.conversationIds || []).some((id) => String(id || '').trim() === reference)
    )?.id || normalized.projects.find((project) =>
        (project.files || []).some((name) => aliases.has(String(name || '').trim()))
    )?.id || '';
};

const findProjectIdForFile = (file) => findProjectIdInData(activeProjectsData.value, file);

const updateFileProjectAssignment = (data, file, { oldBasename = '', newBasename = '', projectId = '' } = {}) => {
    const normalized = normalizeProjectsResult(data);
    const conversationId = file?.format === 'sqlite' ? String(file?.conversationId || '').trim() : '';
    const aliases = new Set([
        oldBasename,
        newBasename,
        file?.basename,
        file?.legacyJson,
        file?.title,
        file?.title ? `${file.title}.json` : ''
    ].map((value) => String(value || '').trim()).filter(Boolean));

    let projects = normalized.projects.map((project) => ({
        ...project,
        files: (project.files || []).filter((name) => !aliases.has(String(name || '').trim())),
        conversationIds: (project.conversationIds || []).filter((id) => id !== conversationId)
    }));
    if (projectId) {
        projects = projects.map((project) => project.id === projectId
            ? {
                ...project,
                files: conversationId ? project.files : [...project.files, newBasename],
                conversationIds: conversationId ? [...project.conversationIds, conversationId] : project.conversationIds
            }
            : project);
    }
    return normalizeProjectsResult({ ...normalized, projects });
};

function generateProjectId(name) {
    const base = String(name || '').trim().toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, '-')
        .replace(/^-+|-+$/g, '');
    let id = base || `project-${Date.now().toString(36)}`;
    const existing = new Set((activeProjectsData.value.projects || []).map((p) => p.id));
    if (!existing.has(id)) return id;
    let suffix = 2;
    while (existing.has(`${id}-${suffix}`)) suffix += 1;
    return `${id}-${suffix}`;
}

async function createProject() {
    if (activeView.value === 'local' ? !localChatPath.value : !isWebdavConfigValid.value) return;
    try {
        const { value } = await ElMessageBox.prompt(t('chats.projects.createPrompt'), t('chats.projects.create'), {
            inputPattern: /\S/,
            inputErrorMessage: t('chats.projects.nameRequired')
        });
        const name = String(value || '').trim();
        if (!name) return;
        const projects = [...(activeProjectsData.value.projects || [])];
        if (projects.some((p) => p.name === name)) {
            ElMessage.warning(t('chats.projects.nameExists'));
            return;
        }
        projects.push({ id: generateProjectId(name), name, files: [] });
        setActiveProjectsData({ version: activeProjectsData.value.version || 1, projects });
        await persistActiveProjects();
        ElMessage.success(t('chats.projects.createSuccess'));
    } catch (error) {
        if (error !== 'cancel' && error !== 'close') ElMessage.error(String(error?.message || error));
    }
}

async function renameProject(projectId) {
    const project = (activeProjectsData.value.projects || []).find((p) => p.id === projectId);
    if (!project) return;
    try {
        const { value } = await ElMessageBox.prompt(t('chats.projects.renamePrompt'), t('chats.projects.rename'), {
            inputValue: project.name,
            inputPattern: /\S/,
            inputErrorMessage: t('chats.projects.nameRequired')
        });
        const name = String(value || '').trim();
        if (!name || name === project.name) return;
        if ((activeProjectsData.value.projects || []).some((p) => p.id !== projectId && p.name === name)) {
            ElMessage.warning(t('chats.projects.nameExists'));
            return;
        }
        const projects = (activeProjectsData.value.projects || []).map((p) =>
            p.id === projectId ? { ...p, name } : p
        );
        setActiveProjectsData({ version: activeProjectsData.value.version || 1, projects });
        await persistActiveProjects();
        ElMessage.success(t('chats.projects.renameSuccess'));
    } catch (error) {
        if (error !== 'cancel' && error !== 'close') ElMessage.error(String(error?.message || error));
    }
}

function deleteProject(projectId) {
    const project = (activeProjectsData.value.projects || []).find((p) => p.id === projectId);
    if (!project) return;
    projectDeleteDialog.value = { visible: true, id: project.id, name: project.name, busy: false };
}

// 仅删除项目：内部对话移回未分组，不删除对话文件
async function confirmDeleteProjectKeepChats() {
    const { id } = projectDeleteDialog.value;
    if (!id) return;
    projectDeleteDialog.value.busy = true;
    try {
        const projects = (activeProjectsData.value.projects || []).filter((p) => p.id !== id);
        setActiveProjectsData({ version: activeProjectsData.value.version || 1, projects });
        await persistActiveProjects();
        ElMessage.success(t('chats.projects.deleteSuccess'));
        projectDeleteDialog.value.visible = false;
    } catch (error) {
        ElMessage.error(String(error?.message || error));
    } finally {
        projectDeleteDialog.value.busy = false;
    }
}

// 删除项目及其内部对话历史（真实删除对话文件）
async function confirmDeleteProjectWithChats() {
    const { id } = projectDeleteDialog.value;
    if (!id) return;
    projectDeleteDialog.value.busy = true;
    try {
        const group = projectGroups.value.find((g) => g.id === id);
        const files = group ? group.files : [];
        for (const file of files) {
            if (activeView.value === 'local') {
                if (file?.format === 'sqlite' && file?.conversationId) {
                    await window.api.deleteConversation({
                        dirPath: localChatPath.value,
                        conversationId: file.conversationId,
                        deleteLegacyJson: true
                    });
                } else {
                    const localPath = getSafeString(file?.path) || `${localChatPath.value}/${file.basename}`;
                    await window.api.deleteLocalFile(localPath);
                }
                if (isWebdavConfigValid.value && cloudChatFiles.value.some((f) => f.basename === file.basename)) {
                    // 本地视图下不强制删云端，保持与单文件删除一致：仅删本地
                }
            }
        }
        if (activeView.value === 'cloud' && files.length > 0) {
            await deleteCloudFilesInBatches(files.map((file) => file.basename), null);
        }
        if (activeView.value === 'local') await fetchLocalProjects();
        const projects = (activeProjectsData.value.projects || []).filter((p) => p.id !== id);
        setActiveProjectsData({ version: activeProjectsData.value.version || 1, projects });
        await persistActiveProjects();
        ElMessage.success(t('chats.projects.deleteWithChatsSuccess', { count: files.length }));
        projectDeleteDialog.value.visible = false;
        selectedFiles.value = [];
        await refreshData();
    } catch (error) {
        ElMessage.error(String(error?.message || error));
    } finally {
        projectDeleteDialog.value.busy = false;
    }
}

// --- 自定义指针拖拽改归属（不用原生 HTML5 DnD，以便拖拽时滚轮可用、命中更可靠）---
let dragPending = false;
let dragActivated = false;
let dragStartX = 0;
let dragStartY = 0;
let dragPendingBasenames = [];
let lastDragClientX = 0;
let lastDragClientY = 0;
let justDraggedProject = false;

let projectAutoScrollRAF = null;
let projectAutoScrollDir = 0;
const PROJECT_AUTOSCROLL_EDGE = 56;
const PROJECT_AUTOSCROLL_SPEED = 14;

const getChatScrollWrap = () => chatListRef.value?.closest('.el-scrollbar__wrap') || null;

const stopProjectAutoScroll = () => {
    if (projectAutoScrollRAF) {
        cancelAnimationFrame(projectAutoScrollRAF);
        projectAutoScrollRAF = null;
    }
    projectAutoScrollDir = 0;
};

const runProjectAutoScroll = () => {
    const wrap = getChatScrollWrap();
    if (!wrap || !projectAutoScrollDir || !isProjectDragging.value) {
        projectAutoScrollRAF = null;
        projectAutoScrollDir = 0;
        return;
    }
    wrap.scrollTop += projectAutoScrollDir * PROJECT_AUTOSCROLL_SPEED;
    // 滚动后重新计算高亮目标
    updateDragTarget(lastDragClientX, lastDragClientY);
    projectAutoScrollRAF = requestAnimationFrame(runProjectAutoScroll);
};

const updateAutoScrollByY = (y) => {
    const wrap = getChatScrollWrap();
    if (!wrap) return;
    const rect = wrap.getBoundingClientRect();
    let dir = 0;
    if (y < rect.top + PROJECT_AUTOSCROLL_EDGE) dir = -1;
    else if (y > rect.bottom - PROJECT_AUTOSCROLL_EDGE) dir = 1;
    projectAutoScrollDir = dir;
    if (dir) {
        if (!projectAutoScrollRAF) projectAutoScrollRAF = requestAnimationFrame(runProjectAutoScroll);
    } else {
        stopProjectAutoScroll();
    }
};

// 命中检测：返回项目 id、PROJECT_UNGROUPED_DROP_ID 或 ''（无效目标）
const resolveDropTarget = (x, y) => {
    const el = document.elementFromPoint(x, y);
    if (!el) return '';
    const header = el.closest('.project-header');
    if (header) return header.dataset.projectId || '';
    const label = el.closest('.ungrouped-label');
    if (label) return PROJECT_UNGROUPED_DROP_ID;
    const row = el.closest('.chat-list-item');
    if (row) return row.dataset.projectId ? row.dataset.projectId : PROJECT_UNGROUPED_DROP_ID;
    if (el.closest('.chat-list')) return PROJECT_UNGROUPED_DROP_ID;
    return '';
};

const updateDragTarget = (x, y) => {
    dragOverProjectTarget.value = resolveDropTarget(x, y);
};

const onTitleMouseDown = (file, event) => {
    if (event.button !== 0) return;
    dragPendingBasenames = (isFileSelected(file) && selectedFiles.value.length > 0)
        ? selectedFiles.value.map(getConversationReference)
        : [getConversationReference(file)];
    dragStartX = event.clientX;
    dragStartY = event.clientY;
    lastDragClientX = event.clientX;
    lastDragClientY = event.clientY;
    dragPending = true;
    dragActivated = false;
};

const handleProjectDragMove = (event) => {
    lastDragClientX = event.clientX;
    lastDragClientY = event.clientY;
    if (!dragActivated) {
        if (Math.abs(event.clientX - dragStartX) <= 5 && Math.abs(event.clientY - dragStartY) <= 5) {
            return;
        }
        dragActivated = true;
        isProjectDragging.value = true;
        draggedFileBasenames.value = dragPendingBasenames;
        dragGhostLabel.value = dragPendingBasenames.length > 1
            ? t('chats.projects.dragCount', { count: dragPendingBasenames.length })
            : formatFilenameDisplay(dragPendingBasenames[0]);
        window.getSelection()?.removeAllRanges();
    }
    dragGhostX.value = event.clientX + 14;
    dragGhostY.value = event.clientY + 14;
    updateDragTarget(event.clientX, event.clientY);
    updateAutoScrollByY(event.clientY);
};

const resetProjectDragState = () => {
    dragPending = false;
    dragActivated = false;
    dragPendingBasenames = [];
    isProjectDragging.value = false;
    draggedFileBasenames.value = [];
    dragOverProjectTarget.value = '';
    stopProjectAutoScroll();
};

async function finishProjectDrag() {
    const wasActivated = dragActivated;
    const basenames = [...draggedFileBasenames.value];
    const target = dragOverProjectTarget.value;
    resetProjectDragState();
    if (!wasActivated || !basenames.length) return;
    justDraggedProject = true;
    setTimeout(() => { justDraggedProject = false; }, 0);
    if (!target) return; // 拖到列表外，视为取消
    const projectId = target === PROJECT_UNGROUPED_DROP_ID ? '' : target;
    await assignFilesToProject(basenames, projectId);
}

const onProjectDragWheel = (event) => {
    if (!isProjectDragging.value) return;
    const wrap = getChatScrollWrap();
    if (!wrap) return;
    event.preventDefault();
    wrap.scrollTop += event.deltaY;
    updateDragTarget(lastDragClientX, lastDragClientY);
};

async function assignFilesToProject(references, projectId) {
    if (!Array.isArray(references) || references.length === 0) return;
    try {
        const conversationIds = references.filter((reference) => activeProjectsData.value?.conversations?.[reference]);
        const legacyFiles = references.filter((reference) => !activeProjectsData.value?.conversations?.[reference]);
        const draggedFiles = new Set(legacyFiles.map((name) => getJsonBasenameCandidate(name)));
        const draggedConversations = new Set(conversationIds);
        let projects = (activeProjectsData.value.projects || []).map((project) => ({
            ...project,
            files: (project.files || []).filter((file) => !draggedFiles.has(getJsonBasenameCandidate(file))),
            conversationIds: (project.conversationIds || []).filter((id) => !draggedConversations.has(id))
        }));
        if (projectId) {
            if (!projects.some((project) => project.id === projectId)) return;
            projects = projects.map((project) => project.id === projectId
                ? {
                    ...project,
                    files: [...project.files, ...legacyFiles],
                    conversationIds: [...project.conversationIds, ...conversationIds]
                }
                : project);
        }
        setActiveProjectsData({ ...activeProjectsData.value, projects });
        await persistActiveProjects();
        selectedFiles.value = [];
        ElMessage.success(t('chats.projects.moveSuccess'));
    } catch (error) {
        ElMessage.error(`${t('chats.projects.moveFailed')}: ${error?.message || error}`);
    }
}

// --- 项目归属的云端同步（Step 7）---
const findProjectOfBasename = (projectsData, basename) => {
    for (const project of (projectsData?.projects || [])) {
        if ((project.files || []).some((f) => isSameProjectFile(f, basename))) {
            return { id: project.id, name: project.name };
        }
    }
    return null;
};

// 渲染端镜像后端 mergeFileAssignment：单文件归属合并（projectId 为空=移出）
const mergeFileAssignmentLocal = (data, { basename, projectId, projectName }) => {
    const candidate = getJsonBasenameCandidate(basename);
    let projects = (data?.projects || []).map((p) => ({
        ...p,
        files: (p.files || []).filter((f) => getJsonBasenameCandidate(f) !== candidate)
    }));
    if (projectId) {
        if (!projects.some((p) => p.id === projectId)) {
            projects.push({ id: projectId, name: projectName || projectId, files: [] });
        }
        projects = projects.map((p) => (p.id === projectId ? { ...p, files: [...p.files, basename] } : p));
    }
    return { ...data, version: data?.version || 1, projects };
};

// 渲染端镜像后端 mergeProjectAssignment：整项目 files 覆盖
const mergeProjectAssignmentLocal = (data, project) => {
    const incoming = (project.files || []).map((f) => String(f || '').trim()).filter(Boolean);
    const incomingSet = new Set(incoming.map(getJsonBasenameCandidate));
    let projects = (data?.projects || []).map((p) => ({
        ...p,
        files: (p.files || []).filter((f) => !incomingSet.has(getJsonBasenameCandidate(f)))
    }));
    if (!projects.some((p) => p.id === project.id)) {
        projects.push({ id: project.id, name: project.name, files: [] });
    }
    projects = projects.map((p) => (p.id === project.id ? { ...p, name: project.name, files: incoming } : p));
    return { ...data, version: data?.version || 1, projects };
};

// 单文件同步后，把它的项目归属同步到对端 yaml
const syncFileAssignmentAcross = async (basename, direction) => {
    try {
        if (direction === 'upload') {
            const proj = findProjectOfBasename(localProjects.value, basename);
            await window.api.mergeFileCloudProjects(
                buildWebdavInput({ ensureDirectory: false }),
                { basename, projectId: proj?.id || '', projectName: proj?.name || '' }
            );
        } else {
            const proj = findProjectOfBasename(cloudProjects.value, basename);
            const localData = normalizeProjectsResult(await window.api.readLocalProjects(localChatPath.value));
            const merged = mergeFileAssignmentLocal(localData, {
                basename,
                projectId: proj?.id || '',
                projectName: proj?.name || ''
            });
            const saved = await window.api.writeLocalProjects(localChatPath.value, merged);
        localProjects.value = normalizeProjectsResult(saved.data);
        }
    } catch (error) {
        console.warn('[projects] 同步单文件项目归属失败:', error);
    }
};

const syncProject = (projectId) => {
    const group = projectGroups.value.find(item => item.id === projectId);
    if (!group) return;
    if (activeView.value === 'local') return syncProjectToCloud(projectId);
    if (!localChatPath.value) return ElMessage.warning(t('chats.alerts.localPathRequired'));
    return queueTransfer('download', group.name, job => syncProjectToLocal(group, job));
};

async function syncProjectToCloud(projectId) {
    if (!isWebdavConfigValid.value) return ElMessage.warning(t('chats.alerts.webdavRequired'));
    const group = projectGroups.value.find(item => item.id === projectId);
    if (!group) return;
    return queueTransfer('upload', group.name, job => uploadProject(group, job));
}

async function uploadProject(group, job) {
    const projectFiles = Array.isArray(group.files) ? group.files : [];
    const legacyBasenames = projectFiles
        .filter((file) => file?.format !== 'sqlite')
        .map((file) => getSafeString(file?.basename))
        .filter(Boolean);
    const databaseFiles = projectFiles.filter((file) => file?.format === 'sqlite' && file?.conversationId);
    try {
        if (projectFiles.length > 0) {
            const projectSyncResult = await executeSync(job,
                projectFiles.map((file) => ({
                    name: getConversationReference(file),
                    action: (signal) => file?.format === 'sqlite' && file?.conversationId
                        ? uploadDatabaseConversation(file, { ensureDirectory: false })
                        : forceSyncFile(file.basename, 'upload', signal, { syncProject: false, ensureDirectory: false })
                })),
                false
            );
            if (projectSyncResult.cancelled) throw new Error('Cancelled');
            if (projectSyncResult.failed > 0 || projectSyncResult.completed !== projectFiles.length) {
                throw new Error(`project_upload_incomplete:${projectSyncResult.failed || projectFiles.length - projectSyncResult.completed}`);
            }
        }
        job.finishing = true;
        job.status = t('chats.alerts.syncValidating');
        const mergedProject = await window.api.mergeProjectCloudProjects(
            buildWebdavInput({ ensureDirectory: projectFiles.length === 0 }),
            {
                id: group.id,
                name: group.name,
                files: legacyBasenames,
                conversationIds: databaseFiles.map((file) => file.conversationId)
            }
        );
        const mergedConversations = mergedProject?.data?.conversations || {};
        const missingDescriptors = databaseFiles.filter((file) =>
            !mergedConversations[file.conversationId] ||
            mergedConversations[file.conversationId].dbFile !== file.basename
        );
        if (missingDescriptors.length > 0) {
            throw new Error(`uploaded_database_descriptor_missing:${missingDescriptors.length}`);
        }
        const verifiedCloudProjects = normalizeProjectsResult(
            await window.api.readCloudProjects(buildWebdavInput())
        );
        const verifiedProject = verifiedCloudProjects.projects.find((project) => project.id === group.id);
        const verifiedFiles = new Set(verifiedProject?.files || []);
        const verifiedConversationIds = new Set(verifiedProject?.conversationIds || []);
        const projectIndexIncomplete = legacyBasenames.some((basename) => !verifiedFiles.has(basename))
            || databaseFiles.some((file) =>
                !verifiedConversationIds.has(file.conversationId)
                || verifiedCloudProjects.conversations?.[file.conversationId]?.dbFile !== file.basename
            );
        if (projectIndexIncomplete) throw new Error('uploaded_project_index_readback_failed');
        cloudProjects.value = verifiedCloudProjects;
        isCloudDataLoaded.value = false;
        ElMessage.success(t('chats.projects.syncProjectSuccess'));
        await refreshData(true);
    } catch (error) {
        if (error?.message !== 'Cancelled') ElMessage.error(formatSyncError(error));
    }
}

async function syncProjectToLocal(group, job) {
    const tasks = group.files.map(file => ({
        name: file.basename,
        action: signal => forceSyncFile(file.basename, 'download', signal, {syncProject: false})
    }));
    const result = await executeSync(job, tasks, false);
    if (result.cancelled || result.failed) {
        if (result.failed) ElMessage.error(t('chats.alerts.syncFailedPartially', {failedCount: result.failed}));
        await fetchLocalFiles(true);
        return;
    }
    const localData = normalizeProjectsResult(await window.api.readLocalProjects(localChatPath.value));
    const merged = mergeProjectAssignmentLocal(localData, {
        id: group.id, name: group.name,
        files: group.files.filter(file => file.format !== 'sqlite').map(file => file.basename)
    });
    const ids = new Set(group.files.filter(file => file.format === 'sqlite').map(file => file.conversationId));
    for (const project of merged.projects) {
        project.conversationIds = project.id === group.id ? [...ids] : (project.conversationIds || []).filter(id => !ids.has(id));
    }
    const saved = await window.api.writeLocalProjects(localChatPath.value, merged);
    localProjects.value = normalizeProjectsResult(saved.data);
    await fetchLocalFiles(true);
    ElMessage.success(t('chats.projects.syncProjectSuccess'));
}

function scheduleLocalTitleHydration(expectedPath) {
    const hydrateSeq = ++localTitleHydrationSeq;
    window.setTimeout(async () => {
        if (hydrateSeq !== localTitleHydrationSeq || expectedPath !== localChatPath.value) return;
        try {
            const result = await window.api.listJsonFiles(expectedPath, { includeSessionMetadataTitle: true });
            if (hydrateSeq !== localTitleHydrationSeq || expectedPath !== localChatPath.value) return;
            const titleMap = new Map(
                (Array.isArray(result) ? result : [])
                    .map((item) => [resolveFileBasename(item), normalizeChatFile(item, 'local').title])
                    .filter(([basename, title]) => basename && title)
            );
            if (!titleMap.size) return;
            localChatFiles.value = localChatFiles.value.map((file) => {
                const hydratedTitle = titleMap.get(resolveFileBasename(file));
                return hydratedTitle && hydratedTitle !== file.title ? { ...file, title: hydratedTitle } : file;
            });
        } catch (error) {
            console.warn('[Chats] 后台补读本地对话标题失败:', error);
        }
    }, LOCAL_TITLE_HYDRATE_DELAY_MS);
}

async function fetchLocalFiles(silent = false, options = {}) {
    if (!localChatPath.value) return;
    const requestPath = localChatPath.value;
    if (localFilesInFlight && localFilesInFlightPath === requestPath && options.dedupe !== false) return localFilesInFlight;

    const requestSeq = ++localFilesRequestSeq;
    const includeSessionMetadataTitle = options.includeSessionMetadataTitle === true;

    localFilesInFlightPath = requestPath;
    localFilesInFlight = (async () => {
        if (!silent) isTableLoading.value = true;
        try {
            const result = await window.api.listLocalConversations(requestPath);
            if (requestSeq !== localFilesRequestSeq || requestPath !== localChatPath.value) return;
            const files = Array.isArray(result) ? result : [];
            const normalizedFiles = files.map((item) => normalizeChatFile(item, 'local'));
            localChatFiles.value = normalizedFiles;
            lastLocalFilesLoadedAt = Date.now();
            await fetchLocalProjects();
            if (!includeSessionMetadataTitle && normalizedFiles.some((file) => file.format === 'json')) {
                scheduleLocalTitleHydration(requestPath);
            }
        } catch (error) {
            if (requestSeq !== localFilesRequestSeq) return;
            ElMessage.error(`${t('chats.alerts.localListFailed')}: ${error.message}`);
            localChatFiles.value = [];
        } finally {
            if (requestSeq === localFilesRequestSeq) isTableLoading.value = false;
            if (localFilesInFlightPath === requestPath) {
                localFilesInFlight = null;
                localFilesInFlightPath = '';
            }
        }
    })();

    return localFilesInFlight;
}

const buildCloudConversationFiles = (projectsData, directoryFiles = [], legacyFiles = []) => {
    const remoteByName = new Map((Array.isArray(directoryFiles) ? directoryFiles : []).map((file) => [resolveFileBasename(file), file]));
    const mappedLegacy = new Set();
    const databaseFiles = [];
    Object.values(projectsData?.conversations || {}).forEach((descriptor) => {
        const remoteFile = remoteByName.get(descriptor.dbFile);
        if (!remoteFile) return;
        if (descriptor.legacyJson) mappedLegacy.add(descriptor.legacyJson);
        databaseFiles.push(normalizeChatFile({
            ...remoteFile,
            format: 'sqlite',
            basename: descriptor.dbFile,
            filename: descriptor.dbFile,
            conversationId: descriptor.conversationId,
            legacyJson: descriptor.legacyJson,
            title: descriptor.title,
            revision: descriptor.revision,
            createdAt: descriptor.createdAt || remoteFile.createdAt,
            updatedAt: descriptor.updatedAt || remoteFile.updatedAt || remoteFile.lastmod
        }, 'cloud'));
    });
    const remainingLegacy = legacyFiles.filter((file) => !mappedLegacy.has(file.basename));
    return [...databaseFiles, ...remainingLegacy];
};

const uploadDatabaseConversation = async (file, options = {}) => {
    const uploaded = await window.api.uploadCloudConversationRemote({
        dirPath: localChatPath.value,
        conversationId: file.conversationId,
        remote: buildChatWebdavInput({ useChatMetadata: false, ensureDirectory: options.ensureDirectory !== false })
    });
    const descriptor = uploaded?.descriptor;
    if (!descriptor) throw new Error('conversation_descriptor_missing');

    // The database payload is now safely on WebDAV. Its shared projects.yaml
    // mutation is committed by the batch-level serialized queue below.
    return { completedFiles: [descriptor.dbFile], projectDescriptors: [descriptor] };
};

// Upload metadata can be committed before the final whole-project merge (or on its own).
// Create a missing destination here so readback never depends on a manually created project.
const mergeUploadedDatabaseProjects = (cloudData, descriptors) => {
    const conversations = { ...cloudData.conversations };
    let projects = cloudData.projects.map((project) => ({ ...project, conversationIds: [...(project.conversationIds || [])] }));
    for (const descriptor of descriptors) {
        const localProject = (localProjects.value.projects || []).find((project) =>
            (project.conversationIds || []).includes(descriptor.conversationId)
            || (descriptor.legacyJson && (project.files || []).includes(descriptor.legacyJson))
        );
        projects = projects.map((project) => ({
            ...project,
            conversationIds: project.conversationIds.filter((id) => id !== descriptor.conversationId)
        }));
        if (localProject) {
            if (!projects.some((project) => project.id === localProject.id)) {
                projects.push({ id: localProject.id, name: localProject.name || localProject.id, files: [], conversationIds: [] });
            }
            projects = projects.map((project) => project.id === localProject.id
                ? { ...project, conversationIds: [...project.conversationIds, descriptor.conversationId] }
                : project);
        }
        conversations[descriptor.conversationId] = descriptor;
    }
    return normalizeProjectsResult({ ...cloudData, conversations, projects });
};


const commitDatabaseProjectDescriptors = async (descriptors) => {
    const uniqueDescriptors = Array.from(new Map(
        (Array.isArray(descriptors) ? descriptors : [])
            .filter((descriptor) => descriptor?.conversationId && descriptor?.dbFile)
            .map((descriptor) => [descriptor.conversationId, descriptor])
    ).values());
    if (uniqueDescriptors.length === 0) return;

    await enqueueCloudProjectsWrite(() => retryCloudProjectsWrite(async () => {
        const cloudData = normalizeProjectsResult(await window.api.readCloudProjects(buildWebdavInput()));
        const nextCloudData = mergeUploadedDatabaseProjects(cloudData, uniqueDescriptors);
        await window.api.writeCloudProjects(buildWebdavInput({ ensureDirectory: false }), nextCloudData);
        cloudProjects.value = normalizeProjectsResult(nextCloudData);
    }));
};

const reconcileUploadedCloudIndex = async ({ jsonBasenames = [], projectDescriptors = [] } = {}) => {
    const normalizedJsonBasenames = Array.from(new Set(
        (Array.isArray(jsonBasenames) ? jsonBasenames : [])
            .map((basename) => getSafeString(basename))
            .filter((basename) => basename.toLowerCase().endsWith('.json'))
    ));
    const uniqueDescriptors = Array.from(new Map(
        (Array.isArray(projectDescriptors) ? projectDescriptors : [])
            .filter((descriptor) => descriptor?.conversationId && descriptor?.dbFile)
            .map((descriptor) => [descriptor.conversationId, descriptor])
    ).values());

    if (normalizedJsonBasenames.length === 0 && uniqueDescriptors.length === 0) return;

    if (normalizedJsonBasenames.length > 0) {
        const backups = ensureWebdavResult(
            await window.api.listWebdavBackups(buildChatWebdavInput()),
            'webdav_list_failed'
        );
        const cloudJsonNames = new Set((Array.isArray(backups.files) ? backups.files : [])
            .map((file) => getSafeString(file?.basename || file?.filename))
            .filter(Boolean));
        const missingJson = normalizedJsonBasenames.filter((basename) => !cloudJsonNames.has(basename));
        if (missingJson.length > 0) {
            throw new Error(`uploaded_json_metadata_missing:${missingJson.length}`);
        }
    }

    await enqueueCloudProjectsWrite(() => retryCloudProjectsWrite(async () => {
        const cloudData = normalizeProjectsResult(await window.api.readCloudProjects(buildWebdavInput()));
        let nextCloudData = cloudData;

        for (const basename of normalizedJsonBasenames) {
            const project = findProjectOfBasename(localProjects.value, basename);
            nextCloudData = mergeFileAssignmentLocal(nextCloudData, {
                basename,
                projectId: project?.id || '',
                projectName: project?.name || ''
            });
        }

        nextCloudData = mergeUploadedDatabaseProjects(nextCloudData, uniqueDescriptors);
        await window.api.writeCloudProjects(buildWebdavInput({ ensureDirectory: false }), nextCloudData);

        const verified = normalizeProjectsResult(await window.api.readCloudProjects(buildWebdavInput()));
        for (const basename of normalizedJsonBasenames) {
            const expected = findProjectOfBasename(localProjects.value, basename)?.id || '';
            const actual = findProjectOfBasename(verified, basename)?.id || '';
            if (actual !== expected) throw new Error('uploaded_json_project_assignment_missing');
        }
        for (const descriptor of uniqueDescriptors) {
            const actualDescriptor = verified.conversations?.[descriptor.conversationId];
            if (!actualDescriptor || actualDescriptor.dbFile !== descriptor.dbFile) {
                throw new Error('uploaded_database_descriptor_missing');
            }
            const expectedProject = (localProjects.value.projects || []).find((project) =>
                (project.conversationIds || []).includes(descriptor.conversationId)
                || (descriptor.legacyJson && (project.files || []).includes(descriptor.legacyJson))
            )?.id || '';
            const actualProject = (verified.projects || []).find((project) =>
                (project.conversationIds || []).includes(descriptor.conversationId)
            )?.id || '';
            if (actualProject !== expectedProject) throw new Error('uploaded_database_project_assignment_missing');
        }

        cloudProjects.value = verified;
    }));
};


const downloadDatabaseConversation = async (file) => {
    const cloudData = normalizeProjectsResult(cloudProjects.value);
    const descriptor = cloudData.conversations?.[file.conversationId];
    if (!descriptor) throw new Error('conversation_descriptor_missing');

    await window.api.importCloudConversationRemote({
        dirPath: localChatPath.value,
        descriptor,
        remote: buildChatWebdavInput({ useChatMetadata: false })
    });
    const cloudProject = (cloudData.projects || []).find((project) => (project.conversationIds || []).includes(descriptor.conversationId));
    if (cloudProject) {
        const localData = normalizeProjectsResult(await window.api.readLocalProjects(localChatPath.value));
        let projects = localData.projects.map((project) => ({
            ...project,
            conversationIds: (project.conversationIds || []).filter((id) => id !== descriptor.conversationId)
        }));
        projects = projects.map((project) => project.id === cloudProject.id
            ? { ...project, conversationIds: [...project.conversationIds, descriptor.conversationId] }
            : project);
        if (!projects.some(project => project.id === cloudProject.id)) {
            projects.push({id: cloudProject.id, name: cloudProject.name, files: [], conversationIds: [descriptor.conversationId]});
        }
        const nextLocalData = { ...localData, projects };
        const saved = await window.api.writeLocalProjects(localChatPath.value, nextLocalData);
        localProjects.value = normalizeProjectsResult(saved.data);
    }
    return { completedFiles: [descriptor.dbFile] };
};


async function fetchCloudFiles(silent = false) {
    if (!isWebdavConfigValid.value) return false;
    if (!silent) isTableLoading.value = true;
    try {
        // One PROPFIND and one projects.yaml read cover the SQLite library. The
        // legacy JSON metadata pass is only needed when JSON conversations exist.
        const [projectsResult, directoryRawResult] = await Promise.all([
            window.api.readCloudProjects(buildWebdavInput()),
            window.api.listWebdavDirectory(buildWebdavInput({ includeDirectories: false, includeFiles: true }))
        ]);
        const directoryResult = ensureWebdavResult(directoryRawResult, 'webdav_list_failed');
        const nextCloudProjects = normalizeProjectsResult(projectsResult);
        cloudProjects.value = nextCloudProjects;

        if (!directoryResult.exists && Object.keys(nextCloudProjects.conversations || {}).length === 0) {
            cloudChatFiles.value = [];
            return true;
        }

        const directoryFiles = Array.isArray(directoryResult.files) ? directoryResult.files : [];
        const hasLegacyJson = directoryFiles.some((file) =>
            String(file?.basename || file?.filename || '').toLowerCase().endsWith('.json'));
        let normalizedFiles = [];
        if (hasLegacyJson) {
            const result = ensureWebdavResult(
                await window.api.listWebdavBackups(buildChatWebdavInput()),
                'webdav_list_failed'
            );
            normalizedFiles = (Array.isArray(result.files) ? result.files : [])
                .map((item) => normalizeChatFile(item, 'cloud'))
                .filter((item) => item.type === 'file' && item.basename && item.basename.endsWith('.json'));
        }
        cloudChatFiles.value = buildCloudConversationFiles(nextCloudProjects, directoryFiles, normalizedFiles);
        return true;
    } catch (error) {
        ElMessage.error(`${t('chats.alerts.fetchFailed')}: ${error.message}`);
        cloudChatFiles.value = [];
        return false;
    } finally {
        isTableLoading.value = false;
    }
}



async function refreshData(silent = false, options = {}) {
    const now = Date.now();
    if (options.throttle && refreshDataInFlight) return refreshDataInFlight;
    if (options.throttle && now - lastRefreshDataAt < LOCAL_REFRESH_THROTTLE_MS) return;

    refreshDataInFlight = (async () => {
        lastRefreshDataAt = Date.now();
        if (activeView.value === 'local') {
            if (localChatPath.value) {
                const justLoaded = options.throttle && now - lastLocalFilesLoadedAt < LOCAL_REFRESH_THROTTLE_MS;
                if (!justLoaded) await fetchLocalFiles(silent);
            }
        } else if (activeView.value === 'cloud') {
            if (isWebdavConfigValid.value) {
                isCloudDataLoaded.value = await fetchCloudFiles(silent);
            }
        }
    })();

    try {
        return await refreshDataInFlight;
    } finally {
        refreshDataInFlight = null;
    }
}


const handleItemContextMenu = async (file, event) => {
    event?.preventDefault?.();
    event?.stopPropagation?.();

    if (hasMoved) return;

    await startChat(file);
};

async function startChat(file) {
    ElMessage.info(t('chats.alerts.loadingChat'));
    try {
        const basename = resolveFileBasename(file);
        if (!basename) {
            throw new Error(t('common.operationFailed'));
        }

        if (activeView.value === 'local') {
            if (!localChatPath.value) throw new Error(t('chats.alerts.localPathRequired'));
            const existingRemote = file?.format === 'sqlite' && file?.conversationId
                ? await window.api.observeRemoteConversation(file.conversationId)
                : { reused: false };
            if (existingRemote?.reused) {
                ElMessage.success('已打开 Mobile 托管的实时会话（Desktop 观察模式）');
                return;
            }
            const opened = await window.api.openConversation({
                dirPath: localChatPath.value,
                reference: file?.conversationId || basename,
                activeOnly: true
            });
            const sessionData = opened?.sessionData;
            const descriptor = opened?.descriptor;
            if (!sessionData || !descriptor) throw new Error('conversation_open_failed');
            await window.api.openWindow('window', {
                code: sessionData?.CODE || 'AI',
                type: 'conversation',
                conversation: { descriptor, sessionData },
                conversationTitle: descriptor.title
            });
            await fetchLocalFiles(true, { includeSessionMetadataTitle: true });
        } else if (file?.format === 'sqlite' && file?.conversationId) {
            const descriptor = cloudProjects.value?.conversations?.[file.conversationId];
            if (!descriptor) throw new Error('conversation_descriptor_missing');
            const opened = await window.api.openCloudConversationRemote({
                descriptor,
                remote: buildChatWebdavInput({ useChatMetadata: false })
            });
            await window.api.openWindow('window', {
                code: opened.sessionData?.CODE || 'AI',
                type: 'conversation',
                conversation: { descriptor: opened.descriptor, sessionData: opened.sessionData, worktreeDir: opened.worktreeDir, storageMode: 'cloud' },
                conversationTitle: opened.descriptor.title
            });
        } else {
            const result = ensureWebdavResult(
                await window.api.readWebdavBackup(buildChatWebdavInput({ filename: basename })),
                'webdav_read_failed'
            );
            const jsonString = getSafeString(result.content);
            const parsedSession = JSON.parse(jsonString);
            await window.api.openWindow('window', {
                code: parsedSession?.CODE || 'AI',
                type: 'over',
                payload: jsonString,
                filename: basename
            });
        }
        ElMessage.success(t('chats.alerts.restoreInitiated'));
    } catch (error) { ElMessage.error(`${t('chats.alerts.restoreFailed')}: ${error.message}`); }
}

async function exportLocalChat(file) {
    if (activeView.value !== 'local') return;

    const basename = resolveFileBasename(file);
    const filePath = getSafeString(file?.path) || (localChatPath.value && basename ? `${localChatPath.value}/${basename}` : '');
    if (!filePath) {
        ElMessage.warning(t('chats.alerts.localFileMissing', { filename: basename || 'unknown' }));
        return;
    }

    try {
        const result = await window.api.exportLocalChatFile(filePath, {
            title: t('chats.export.dialogTitle'),
            defaultPath: basename || 'chat.json',
            filters: [{ name: 'JSON Files', extensions: ['json'] }]
        });

        const exportedPath = getSafeString(result?.path);
        if (exportedPath) {
            await window.api.shellShowItemInFolder(exportedPath);
        }

        ElMessage.success(t('chats.export.success'));
    } catch (error) {
        const message = String(error?.message || '');
        if (message.includes('用户取消了保存操作') || message.includes('cancel')) {
            ElMessage.info(t('chats.export.cancelled'));
            return;
        }
        ElMessage.error(`${t('chats.export.failed')}: ${message || t('common.operationFailed')}`);
    }
}

function renameFile(file) {
    const basename = resolveFileBasename(file);
    if (!basename) {
        ElMessage.error(t('chats.alerts.renameFailed'));
        return;
    }
    const projectId = findProjectIdForFile(file);
    renameDialog.value = {
        visible: true,
        file,
        title: normalizeTitleValue(file) || (basename.endsWith('.json') ? basename.slice(0, -5) : basename),
        projectId,
        originalProjectId: projectId,
        busy: false
    };
}

async function confirmRenameFile() {
    const file = renameDialog.value.file;
    const basename = resolveFileBasename(file);
    const nextTitle = String(renameDialog.value.title || '').trim();
    const projectId = String(renameDialog.value.projectId || '').trim();
    const titleChanged = nextTitle !== normalizeTitleValue(file);
    const projectChanged = projectId !== renameDialog.value.originalProjectId;
    if (!file || !basename || !nextTitle || (!titleChanged && !projectChanged)) {
        if (nextTitle) renameDialog.value.visible = false;
        return;
    }

    renameDialog.value.busy = true;
    try {
        if (file?.format === 'sqlite' && file?.conversationId) {
            if (activeView.value === 'local' && (titleChanged || projectChanged)) {
                await window.api.renameConversation({
                    dirPath: localChatPath.value,
                    conversationId: file.conversationId,
                    title: nextTitle,
                    projectId
                });
                await fetchLocalProjects();
            } else {
                const sourceData = activeView.value === 'local' ? localProjects.value : cloudProjects.value;
                const assigned = updateFileProjectAssignment(sourceData, file, { oldBasename: basename, newBasename: basename, projectId });
                if (activeView.value === 'cloud') {
                    assigned.conversations[file.conversationId] = {
                        ...assigned.conversations[file.conversationId],
                        title: nextTitle,
                        updatedAt: new Date().toISOString()
                    };
                    cloudProjects.value = assigned;
                    await persistCloudProjects();
                } else {
                    localProjects.value = assigned;
                    await persistLocalProjects();
                }
            }
        } else {
            const nextBasename = nextTitle.toLowerCase().endsWith('.json') ? nextTitle : `${nextTitle}.json`;
            const basenameChanged = nextBasename !== basename;
            if (activeView.value === 'local' && basenameChanged) {
                const sourcePath = getSafeString(file?.path) || `${localChatPath.value}/${basename}`;
                await window.api.renameLocalFile(sourcePath, `${localChatPath.value}/${nextBasename}`);
            } else if (activeView.value === 'cloud' && basenameChanged) {
                ensureWebdavResult(
                    await window.api.moveWebdavFile(buildChatWebdavInput({ fromFilename: basename, toFilename: nextBasename, useChatMetadata: true })),
                    'webdav_move_failed'
                );
            }

            const nextProjects = updateFileProjectAssignment(activeProjectsData.value, file, {
                oldBasename: basename,
                newBasename: nextBasename,
                projectId
            });
            setActiveProjectsData(nextProjects);
            await persistActiveProjects();

            if (basenameChanged && activeView.value === 'local' && isWebdavConfigValid.value && cloudChatFiles.value.some((item) => item.basename === basename)) {
                const confirm = await ElMessageBox.confirm(t('chats.rename.syncCloudConfirm'), t('chats.rename.syncTitle'), { type: 'info' }).catch(() => false);
                if (confirm) {
                    ensureWebdavResult(
                        await window.api.moveWebdavFile(buildChatWebdavInput({ fromFilename: basename, toFilename: nextBasename, useChatMetadata: true })),
                        'webdav_move_failed'
                    );
                    const cloudProjectId = findProjectIdInData(cloudProjects.value, file);
                    cloudProjects.value = updateFileProjectAssignment(cloudProjects.value, file, { oldBasename: basename, newBasename: nextBasename, projectId: cloudProjectId });
                    await persistCloudProjects();
                }
            } else if (basenameChanged && activeView.value === 'cloud' && localChatFiles.value.some((item) => item.basename === basename)) {
                const confirm = await ElMessageBox.confirm(t('chats.rename.syncLocalConfirm'), t('chats.rename.syncTitle'), { type: 'info' }).catch(() => false);
                if (confirm) {
                    await window.api.renameLocalFile(`${localChatPath.value}/${basename}`, `${localChatPath.value}/${nextBasename}`);
                    const localProjectId = findProjectIdInData(localProjects.value, file);
                    localProjects.value = updateFileProjectAssignment(localProjects.value, file, { oldBasename: basename, newBasename: nextBasename, projectId: localProjectId });
                    await persistLocalProjects();
                }
            }
        }

        renameDialog.value.visible = false;
        ElMessage.success(t('chats.alerts.renameSuccess'));
        await refreshData();
    } catch (error) {
        if (error !== 'cancel' && error !== 'close') ElMessage.error(`${t('chats.alerts.renameFailed')}: ${error?.message || error}`);
    } finally {
        renameDialog.value.busy = false;
    }
}
async function deleteFiles(filesToDelete) {

    const normalizedFiles = filesToDelete
        .map((file) => normalizeChatFile(file, activeView.value === 'local' ? 'local' : 'cloud'))
        .filter((file) => file.basename);

    if (isDeletingFiles.value || isSyncing.value) return;

    if (normalizedFiles.length === 0) {
        ElMessage.warning(t('common.noFileSelected'));
        return;
    }

    isDeletingFiles.value = true;
    let deletion;
    const deletingLocal = activeView.value === 'local';
    try {
        await refreshRemoteControls();
        const controlled = normalizedFiles.find(file => remoteControlForFile(file));
        if (controlled) {
            await ElMessageBox.confirm('所选会话仍由远端设备控制，需要打开被控制会话单独关闭。', '会话正在使用', {type: 'info', confirmButtonText: '打开会话', cancelButtonText: '取消'});
            await openRemoteControlledFile(controlled);
            return;
        }
        await ElMessageBox.confirm(t('common.confirmDeleteMultiple', { count: normalizedFiles.length }), t('common.warningTitle'), { type: 'warning' });

        let syncDeletions = false;

        if (isWebdavConfigValid.value && localChatPath.value) {
            const localMap = new Map(localChatFiles.value.map(f => [f.basename, f]));
            const cloudMap = new Map(cloudChatFiles.value.map(f => [f.basename, f]));

            const counterpartFiles = normalizedFiles.filter(file => {
                return activeView.value === 'local' ? cloudMap.has(file.basename) : localMap.has(file.basename);
            });

            if (counterpartFiles.length > 0) {
                const location = activeView.value === 'local' ? t('chats.view.cloud') : t('chats.view.local');
                try {
                    await ElMessageBox.confirm(
                        t('chats.alerts.confirmSyncDeleteMessage', { count: counterpartFiles.length, location: location }),
                        t('chats.alerts.confirmSyncDeleteTitle'),
                        { type: 'info' }
                    );
                    syncDeletions = true;
                } catch (e) {
                    syncDeletions = false;
                }
            }
        }

        isTableLoading.value = true;
        const localDeleteFiles = normalizedFiles.filter(file => activeView.value === 'local' ||
            (syncDeletions && localChatFiles.value.some(f => f.basename === file.basename)));
        const cloudDeleteFiles = normalizedFiles.filter(file => activeView.value === 'cloud' ||
            (syncDeletions && cloudChatFiles.value.some(f => f.basename === file.basename)));
        const totalSteps = localDeleteFiles.length + cloudDeleteFiles.length;
        deletion = startTransfer('delete', t('chats.alerts.deleteInProgress'));
        deletion.running = true;
        const controller = deletion.controller;
        deletion.status = t('chats.alerts.deletePreparing', { count: normalizedFiles.length });
        let processed = 0;
        const updateDeleteProgress = () => {
            deletion.progress = totalSteps > 0 ? Math.round((processed / totalSteps) * 100) : 100;
            deletion.status = t('chats.alerts.deleteProgress', { completed: processed, total: totalSteps });
        };

        for (const file of localDeleteFiles) {
            if (controller.signal.aborted) throw new Error('Cancelled');
            if (deletingLocal && file.format === 'sqlite' && file.conversationId) {
                await window.api.deleteConversation({
                    dirPath: localChatPath.value,
                    conversationId: file.conversationId,
                    deleteLegacyJson: true
                });
            } else {
                const localPath = getSafeString(file?.path) || `${localChatPath.value}/${file.basename}`;
                await window.api.deleteLocalFile(localPath);
            }
            processed += 1;
            updateDeleteProgress();
        }

        if (cloudDeleteFiles.length > 0) {
            await deleteCloudFilesInBatches(
                cloudDeleteFiles.map(file => file.basename),
                controller.signal,
                (done) => {
                    processed = localDeleteFiles.length + done;
                    updateDeleteProgress();
                }
            );
        }

        ElMessage.success(t('common.deleteSuccessMultiple'));
        deletion.finishing = true;
        deletion.status = t('chats.alerts.refreshingList');
        await refreshData();
        selectedFiles.value = [];

    } catch (error) {
        if (error !== 'cancel' && error !== 'close') {
            if (error?.name === 'AbortError' || error?.message === 'Cancelled') {
                ElMessage.warning(t('chats.alerts.deleteCancelled'));
            } else {
                ElMessage.error(String(error?.message || '').includes('conversation_write_lease_lost')
                    ? '会话仍有打开的写入窗口，需要打开对应会话并单独关闭后再删除。'
                    : `${t('common.deleteFailedMultiple')}: ${error.message}`);
            }
        }
    } finally {
        if (deletion) finishTransfer(deletion);
        isTableLoading.value = false;
        isDeletingFiles.value = false;
    }
}

async function deleteCloudFilesInBatches(filenames, signal, onProgress) {
    const uniqueNames = [...new Set((Array.isArray(filenames) ? filenames : [])
        .map((name) => getSafeString(name).trim())
        .filter(Boolean))];
    let processed = 0;
    for (let index = 0; index < uniqueNames.length; index += CHAT_METADATA_BATCH_SIZE) {
        if (signal?.aborted) throw new Error('Cancelled');
        const batch = uniqueNames.slice(index, index + CHAT_METADATA_BATCH_SIZE);
        if (typeof window.api.deleteWebdavBackups === 'function') {
            const result = ensureWebdavResult(
                await window.api.deleteWebdavBackups(buildChatWebdavInput({ filenames: batch, useChatMetadata: true })),
                'webdav_delete_failed'
            );
            if (Array.isArray(result.failed) && result.failed.length > 0) {
                throw new Error(result.failed[0]?.message || 'webdav_delete_failed');
            }
        } else {
            for (const basename of batch) {
                if (signal?.aborted) throw new Error('Cancelled');
                ensureWebdavResult(
                    await window.api.deleteWebdavBackup(buildChatWebdavInput({ filename: basename })),
                    'webdav_delete_failed'
                );
            }
        }
        processed += batch.length;
        onProgress?.(processed, uniqueNames.length);
    }
    return processed;
}

const handleSelectionChange = (val) => selectedFiles.value = val;

async function runConcurrentTasks(tasks, job, concurrencyLimit) {
    const signal = job.controller.signal;
    const results = { completed: 0, failed: 0, failedFiles: [], completedFiles: [], projectDescriptors: [] };
    const queue = [...tasks];
    let cancelled = false;

    const worker = async () => {
        while (queue.length > 0) {
            if (signal.aborted) {
                cancelled = true;
                break;
            }
            const task = queue.shift();
            try {
                job.status = t('chats.alerts.syncProcessingFile', {
                    filename: task.name || '',
                    completed: results.completed + results.failed,
                    total: tasks.length
                });
                const taskResult = await task.action(signal);
                if (Array.isArray(taskResult?.completedFiles)) {
                    results.completed += taskResult.completedFiles.length;
                    results.completedFiles.push(...taskResult.completedFiles);
                    if (Array.isArray(taskResult?.projectDescriptors)) {
                        results.projectDescriptors.push(...taskResult.projectDescriptors);
                    }
                } else {
                    results.completed++;
                    if (typeof task.name === 'string' && task.name.trim()) {
                        results.completedFiles.push(task.name);
                    }
                }
            } catch (error) {
                if (error.name === 'AbortError' || error.message === 'Cancelled') {
                    cancelled = true;
                    break;
                }
                results.failed++;
                results.failedFiles.push(task.name);
                console.error(`Task failed for ${task.name}:`, error);
            } finally {
                if (!signal.aborted) {
                    job.progress = Math.round(((results.completed + results.failed) / tasks.length) * 100);
                    job.status = t('chats.alerts.syncProcessing', { completed: results.completed + results.failed, total: tasks.length });
                }
            }
        }
    };

    const workers = Array(concurrencyLimit).fill(null).map(worker);
    await Promise.all(workers);
    return { ...results, cancelled: cancelled || signal.aborted };
}

async function intelligentUpload() {
    if (!isWebdavConfigValid.value) return ElMessage.warning(t('chats.alerts.webdavRequired'));
    const cloudMap = getFileMap(cloudChatFiles.value);
    const filesToUpload = localChatFiles.value.filter(local => shouldUploadFile(local, cloudMap.get(local.basename)));
    if (filesToUpload.length === 0) return ElMessage.info(t('chats.alerts.syncNoUpload'));

    try {
        await ElMessageBox.confirm(
            t('chats.tooltips.uploadChanges', { count: filesToUpload.length }) + ' ' + t('chats.alerts.continueConfirm'),
            t('chats.alerts.syncConfirmUploadTitle'),
            { type: 'info' }
        );
        await queueTransfer('upload', t('chats.alerts.syncConfirmUploadTitle'), async job => {
            await executeSync(job, filesToUpload.map(file => ({
                name: file.basename,
                action: signal => forceSyncFile(file.basename, 'upload', signal, {syncProject: false, ensureDirectory: false})
            })));
            await fetchCloudFiles(true);
        });
    } catch (error) {
        if (error === 'cancel' || error === 'close') return;
        ElMessage.error(formatSyncError(error));
    }
}

async function intelligentDownload() {
    if (!localChatPath.value) return ElMessage.warning(t('chats.alerts.localPathRequired'));
    const localMap = getFileMap(localChatFiles.value);
    const filesToDownload = cloudChatFiles.value.filter(cloud => shouldDownloadFile(cloud, localMap.get(cloud.basename)));
    if (filesToDownload.length === 0) return ElMessage.info(t('chats.alerts.syncNoDownload'));

    try {
        await ElMessageBox.confirm(
            t('chats.tooltips.downloadChanges', { count: filesToDownload.length }) + ' ' + t('chats.alerts.continueConfirm'),
            t('chats.alerts.syncConfirmDownloadTitle'),
            { type: 'info' }
        );
        const tasks = filesToDownload.map(file => ({ name: file.basename, action: (signal) => forceSyncFile(file.basename, 'download', signal, { syncProject: false }) }));
        await queueTransfer('download', t('chats.alerts.syncConfirmDownloadTitle'), async job => {
            const result = await executeSync(job, tasks);
            await syncProjectsBulk(result.completedFiles.filter(name => name.toLowerCase().endsWith('.json')), 'download');
            await fetchLocalFiles(true);
        });
    } catch (error) {
        if (error === 'cancel' || error === 'close') return;
        ElMessage.error(formatSyncError(error));
    }
}

// 批量同步结束后，一次性把多文件的项目归属合并进对端 yaml（读一次、改、写一次，避免并发竞争）
async function syncProjectsBulk(basenames, direction) {
    if (!Array.isArray(basenames) || basenames.length === 0) return;
    try {
        if (direction === 'upload') {
            let cloudData = normalizeProjectsResult(await window.api.readCloudProjects(buildWebdavInput()));
            for (const bn of basenames) {
                const proj = findProjectOfBasename(localProjects.value, bn);
                cloudData = mergeFileAssignmentLocal(cloudData, { basename: bn, projectId: proj?.id || '', projectName: proj?.name || '' });
            }
            await window.api.writeCloudProjects(buildWebdavInput({ ensureDirectory: false }), cloudData);
            cloudProjects.value = normalizeProjectsResult(cloudData);
        } else {
            let localData = normalizeProjectsResult(await window.api.readLocalProjects(localChatPath.value));
            for (const bn of basenames) {
                const proj = findProjectOfBasename(cloudProjects.value, bn);
                localData = mergeFileAssignmentLocal(localData, { basename: bn, projectId: proj?.id || '', projectName: proj?.name || '' });
            }
            const saved = await window.api.writeLocalProjects(localChatPath.value, localData);
            localProjects.value = normalizeProjectsResult(saved.data);
        }
    } catch (error) {
        console.warn('[projects] 批量同步项目归属失败:', error);
    }
}

async function executeSync(job, tasks, announce = true) {
    const upload = job.direction === 'upload';
    job.status = t(upload ? 'chats.alerts.syncPreparingUpload' : 'chats.alerts.syncPreparingDownload');
    if (upload) ensureWebdavResult(await window.api.ensureWebdavDirectory(buildChatWebdavInput()));
    // Imports also update the local project revision. Do not race those writes.
    const result = await runConcurrentTasks(tasks, job, upload ? 3 : 1);
    job.finishing = true;
    job.status = t(upload ? 'chats.alerts.syncValidating' : 'chats.alerts.refreshingList');
    if (upload) {
        // Even cancelled batches must register any files that already landed.
        await reconcileUploadedCloudIndex({jsonBasenames: result.completedFiles, projectDescriptors: result.projectDescriptors});
    }
    if (result.cancelled) ElMessage.warning(t('chats.alerts.syncCancelled'));
    else if (announce) {
        const message = t(upload ? 'chats.alerts.syncSuccessUpload' : 'chats.alerts.syncSuccessDownload', {count: result.completed});
        if (result.failed) ElMessage.warning(`${message} ${t('chats.alerts.syncFailedPartially', {failedCount: result.failed})}`);
        else ElMessage.success(message);
    }
    return result;
}

function transferFile(file) {
    const direction = activeView.value === 'local' ? 'upload' : 'download';
    return queueTransfer(direction, normalizeTitleValue(file), async job => {
        const result = await executeSync(job, [{name: file.basename,
            action: signal => forceSyncFile(file.basename, direction, signal, {syncProject: false, ensureDirectory: false})
        }]);
        if (direction === 'upload') await fetchCloudFiles(true);
        else {
            if (result.completed && file.format !== 'sqlite') await syncFileAssignmentAcross(file.basename, direction);
            await fetchLocalFiles(true);
        }
    });
}

async function forceSyncFile(basename, direction, signal, options = {}) {
    const { syncProject = true, ensureDirectory = true } = options;
    singleFileSyncing.value[basename] = true;
    try {
        const normalizedBasename = getSafeString(basename);
        const sourceList = direction === 'upload' ? localChatFiles.value : cloudChatFiles.value;
        const logicalFile = sourceList.find((file) => file.basename === normalizedBasename || file.conversationId === normalizedBasename);
        if (logicalFile?.format === 'sqlite' && logicalFile?.conversationId) {
            const result = direction === 'upload'
                ? await uploadDatabaseConversation(logicalFile, { ensureDirectory })
                : await downloadDatabaseConversation(logicalFile);
            // Batch uploads reconcile descriptors once after all workers finish.
            // A direct force upload has no batch coordinator, so it must commit
            // and verify the cloud conversation index before claiming success.
            if (direction === 'upload' && syncProject) {
                await reconcileUploadedCloudIndex({ projectDescriptors: result.projectDescriptors });
                await fetchCloudFiles(true);
                ElMessage.success(t('chats.alerts.syncSuccessUpload', { count: 1 }));
            }
            if (direction === 'download' && syncProject) {
                await fetchLocalFiles();
                ElMessage.success(t('chats.alerts.syncSuccessDownload', { count: 1 }));
            }
            return result;
        }
        const localPath = `${localChatPath.value}/${normalizedBasename}`;

        if (direction === 'upload') {
            const uploadPayload = await buildCloudUploadFilePayload(normalizedBasename, { localPath });
            if (signal?.aborted) throw new Error('Cancelled');
            ensureWebdavResult(
                await window.api.writeWebdavBackup(
                    buildChatWebdavInput({
                        filename: normalizedBasename,
                        content: uploadPayload.content,
                        overwrite: true,
                        ensureDirectory,
                        lastModified: uploadPayload.lastModified,
                        chatMetadata: uploadPayload.chatMetadata
                    })
                ),
                'webdav_write_failed'
            );
        } else { // download
            const cloudFile = cloudChatFiles.value.find(f => f.basename === normalizedBasename);
            if (!cloudFile) throw new Error(t('chats.alerts.cloudFileMissing', { filename: normalizedBasename }));

            const result = ensureWebdavResult(
                await window.api.readWebdavBackup(buildChatWebdavInput({ filename: normalizedBasename })),
                'webdav_read_failed'
            );
            if (signal?.aborted) throw new Error('Cancelled');
            await window.api.writeLocalFile(localPath, getSafeString(result.content));
            await window.api.setFileMtime(localPath, getCompareTimestamp(cloudFile));
        }

        // 单文件同步时，连带把该文件的项目归属同步到对端 projects.yaml（批量同步走末尾统一合并）
        if (syncProject) {
            await syncFileAssignmentAcross(normalizedBasename, direction);
            if (direction === 'upload') await fetchCloudFiles(true);
            else await fetchLocalFiles();
            ElMessage.success(direction === 'upload'
                ? t('chats.alerts.syncSuccessUpload', { count: 1 })
                : t('chats.alerts.syncSuccessDownload', { count: 1 }));
        }
    } catch (error) {



        if (error.name === 'AbortError' || error.message === 'Cancelled') throw new Error('Cancelled');
        ElMessage.error(t('chats.alerts.syncFileFailed', { filename: basename, message: formatSyncError(error) }));
        throw error;
    } finally {
        singleFileSyncing.value[basename] = false;
    }
}

const computedFilesToClean = computed(() => {
    const days = cleanDaysOption.value === -1 ? cleanCustomDays.value : cleanDaysOption.value;
    if (!days || days < 1) return [];

    // 计算截止时间戳
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - days);

    return currentFiles.value.filter(file => {
        const fileDate = new Date(getCompareTimestamp(file));
        return fileDate < cutoffDate;
    });
});

const totalCleanSize = computed(() => {
    return computedFilesToClean.value.reduce((acc, file) => acc + (file.size || 0), 0);
});

function openCleanDialog() {
    showCleanDialog.value = true;
}

async function executeAutoClean() {
    const filesToDelete = computedFilesToClean.value;
    if (filesToDelete.length === 0) return;

    isCleaning.value = true;
    try {
        const tasks = filesToDelete.map(file => async () => {
            const normalizedFile = normalizeChatFile(file, activeView.value === 'local' ? 'local' : 'cloud');
            const basename = normalizedFile.basename;
            if (!basename) return;

            if (activeView.value === 'local') {
                const localPath = getSafeString(normalizedFile?.path) || `${localChatPath.value}/${basename}`;
                await window.api.deleteLocalFile(localPath);
            } else {
                ensureWebdavResult(
                    await window.api.deleteWebdavBackup(buildChatWebdavInput({ filename: basename })),
                    'webdav_delete_failed'
                );
            }
        });

        const batchSize = 5;
        for (let i = 0; i < tasks.length; i += batchSize) {
            const batch = tasks.slice(i, i + batchSize);
            await Promise.all(batch.map(t => t()));
        }

        ElMessage.success(t('chats.clean.success', { count: filesToDelete.length }));
        await refreshData();
        showCleanDialog.value = false;
        selectedFiles.value = [];

    } catch (error) {
        ElMessage.error(t('chats.clean.failed', { message: error.message }));
    } finally {
        isCleaning.value = false;
    }
}

const isFileSelected = (file) => {
    return selectedFiles.value.some(f => f.basename === file.basename);
};

const toggleFileSelection = (file, isChecked) => {
    if (isChecked) {
        if (!isFileSelected(file)) {
            selectedFiles.value.push(file);
        }
    } else {
        selectedFiles.value = selectedFiles.value.filter(f => f.basename !== file.basename);
    }
};

const formatFilenameDisplay = (basename) => {
    const safeBasename = getSafeString(basename);
    return safeBasename.endsWith('.json') ? safeBasename.slice(0, -5) : safeBasename;
};

const isAllSelected = computed(() => {
    if (visibleFiles.value.length === 0) return false;
    return visibleFiles.value.every(f => isFileSelected(f));
});

const toggleSelectAll = () => {
    if (isAllSelected.value) {
        const visibleNames = new Set(visibleFiles.value.map(f => f.basename));
        selectedFiles.value = selectedFiles.value.filter(f => !visibleNames.has(f.basename));
    } else {
        visibleFiles.value.forEach(f => {
            if (!isFileSelected(f)) selectedFiles.value.push(f);
        });
    }
};

</script>

<template>
    <div class="chats-page-container">
        <div class="chats-content-wrapper">
            <div class="top-toolbar">
                <div class="info-button-container">
                    <el-popover placement="bottom-start" :title="t('chats.info.title')" :width="450" trigger="click">
                        <template #reference>
                            <el-button :icon="QuestionFilled" circle />
                        </template>
                        <div class="info-popover-content">
                            <p v-html="t('chats.info.localDesc', { path: localChatPath || t('chats.info.pathNotSet') })">
                            </p>
                            <p v-html="t('chats.info.cloudDesc')"></p>
                        </div>
                    </el-popover>
                    <el-tooltip :content="t('chats.tooltips.selectFolder')" placement="bottom">
                        <el-button :icon="FolderOpened" circle :disabled="isSyncing" @click="selectLocalChatPath" />
                    </el-tooltip>
                    <el-tooltip :content="t('chats.clean.button')" placement="bottom">
                        <el-button :icon="Brush" circle @click="openCleanDialog" />
                    </el-tooltip>
                    <el-tooltip :content="t('chats.projects.create')" placement="bottom">
                        <el-button :icon="Plus" circle @click="createProject"
                            :disabled="activeView === 'local' ? !localChatPath : !isWebdavConfigValid" />
                    </el-tooltip>
                </div>
                <div class="view-selector">
                    <el-radio-group v-model="activeView" @change="currentPage = 1">
                        <el-radio-button value="local">{{ t('chats.view.local') }}</el-radio-button>
                        <el-radio-button value="cloud" :disabled="!isWebdavConfigValid">{{ t('chats.view.cloud')
                            }}</el-radio-button>
                    </el-radio-group>
                </div>
                <div class="sync-buttons-container">
                    <div v-if="isSyncing" class="transfer-indicators">
                        <button v-for="item in transferIndicators" :key="item.direction" type="button"
                            :aria-label="t('chats.alerts.viewProgress') + ' ' + item.direction" @click="syncDialogVisible = true">
                            <el-icon :class="['transfer-icon', item.direction]">
                                <component :is="item.direction === 'upload' ? Upload : item.direction === 'download' ? Download : DeleteIcon" />
                            </el-icon>{{ item.count }}
                        </button>
                    </div>
                    <div class="sync-actions">
                    <el-tooltip :content="t('chats.tooltips.uploadChanges', { count: uploadableCount })" placement="bottom">
                        <el-badge :value="uploadableCount" :hidden="uploadableCount === 0" type="primary">
                            <el-button :icon="Upload" @click="intelligentUpload" circle
                                :disabled="!isWebdavConfigValid || !localChatPath" />
                        </el-badge>
                    </el-tooltip>
                    <el-tooltip :content="t('chats.tooltips.downloadChanges', { count: downloadableCount })"
                        placement="bottom">
                        <el-badge :value="downloadableCount" :hidden="downloadableCount === 0" type="success">
                            <el-button :icon="Download" @click="intelligentDownload" circle
                                :disabled="!isWebdavConfigValid || !localChatPath" />
                        </el-badge>
                    </el-tooltip>
                    </div>
                </div>
            </div>

            <div class="table-container">
                <!-- 拖拽选框 -->
                <div v-show="isDragActive" class="selection-box" :style="{
                    top: selectionBox.top + 'px',
                    left: selectionBox.left + 'px',
                    width: selectionBox.width + 'px',
                    height: selectionBox.height + 'px'
                }"></div>

                <!-- 空状态：本地未配置 -->
                <div v-if="activeView === 'local' && !localChatPath" class="config-prompt-small">
                    <el-empty :description="t('chats.configRequired.localPathDescription')">
                        <template #image>
                            <el-icon :size="50" color="#909399">
                                <Edit />
                            </el-icon>
                        </template>
                        <template #default>
                            <div class="config-prompt-actions">
                                <el-button type="primary" :icon="FolderOpened" @click="selectLocalChatPath">
                                    {{ t('chats.configRequired.selectFolder') }}
                                </el-button>
                                <div class="config-prompt-tip">{{ t('chats.configRequired.localPathHint') }}</div>
                            </div>
                        </template>
                    </el-empty>
                </div>

                <!-- 空状态：云端未配置 -->
                <div v-else-if="activeView === 'cloud' && !isWebdavConfigValid" class="config-prompt-small">
                    <el-empty :description="t('chats.configRequired.webdavDescription')">
                        <template #image>
                            <el-icon :size="50" color="#909399">
                                <Edit />
                            </el-icon>
                        </template>
                    </el-empty>
                </div>

                <!-- 空状态：无文件 -->
                <div v-else-if="displayRows.length === 0 && !isTableLoading" class="config-prompt-small">
                    <el-empty :description="t('chats.selection.empty')" :image-size="80" />
                </div>

                <!-- 列表视图 -->
                <div v-else class="chat-table-shell" v-loading="isTableLoading" :style="{ '--chat-table-columns': chatTableColumns }">
                    <div class="chat-table-header">
                        <div class="chat-column chat-column-checkbox"></div>
                        <button type="button" class="chat-column chat-column-title sortable" :class="{ active: sortMode === 'name' }"
                            :title="getColumnSortLabel('name')" @click="toggleSort('name')">
                            <span>{{ t('chats.table.filename') }}</span>
                            <span v-if="sortMode === 'name'" class="sort-indicator">{{ getSortDirectionLabel() }}</span>
                        </button>
                        <button v-if="showCreatedAtColumn" type="button" class="chat-column chat-column-created sortable"
                            :class="{ active: sortMode === 'createdAt' }" :title="getColumnSortLabel('createdAt')" @click="toggleSort('createdAt')">
                            <span>{{ t('chats.table.createdTime') }}</span>
                            <span v-if="sortMode === 'createdAt'" class="sort-indicator">{{ getSortDirectionLabel() }}</span>
                        </button>
                        <button type="button" class="chat-column chat-column-updated sortable" :class="{ active: sortMode === 'updatedAt' }"
                            :title="getColumnSortLabel('updatedAt')" @click="toggleSort('updatedAt')">
                            <span>{{ t('chats.table.modifiedTime') }}</span>
                            <span v-if="sortMode === 'updatedAt'" class="sort-indicator">{{ getSortDirectionLabel() }}</span>
                        </button>
                        <button type="button" class="chat-column chat-column-size sortable" :class="{ active: sortMode === 'size' }"
                            :title="getColumnSortLabel('size')" @click="toggleSort('size')">
                            <span>{{ t('chats.table.size') }}</span>
                            <span v-if="sortMode === 'size'" class="sort-indicator">{{ getSortDirectionLabel() }}</span>
                        </button>
                        <div class="chat-column chat-column-actions">{{ t('chats.table.actions') }}</div>
                    </div>
                    <el-scrollbar v-if="!rowsSuspended" view-class="chat-list-view">
                    <!-- 绑定 mousedown 启动框选；项目拖拽改用自定义指针拖拽（见 onTitleMouseDown） -->
                    <div class="chat-list" ref="chatListRef" @mousedown="onMouseDown">
                        <template v-for="row in displayRows" :key="row.kind === 'file' ? `file-${row.file.basename}` : (row.kind === 'project' ? `proj-${row.id}` : 'ungrouped-label')">

                            <!-- 项目头行 -->
                            <div v-if="row.kind === 'project'" class="project-header"
                                :class="{ 'drag-over': dragOverProjectTarget === row.id }"
                                :data-project-id="row.id"
                                @click="toggleProjectCollapse(row.id)">
                                <el-icon class="project-caret" :class="{ expanded: !row.collapsed }"><ArrowRight /></el-icon>
                                <el-icon class="project-folder"><Folder /></el-icon>
                                <span class="project-name" :title="row.name">{{ row.name }}</span>
                                <span class="project-count">{{ row.count }}</span>
                                <div class="project-actions" @click.stop>
                                    <el-tooltip v-if="isWebdavConfigValid"
                                        :content="activeView === 'local' ? t('chats.projects.syncToCloud') : t('chats.projects.syncToLocal')"
                                        placement="top" :show-after="500">
                                        <el-button link type="primary" :icon="Switch" class="action-icon-btn"
                                            @click.stop="syncProject(row.id)" />
                                    </el-tooltip>
                                    <el-tooltip :content="t('chats.projects.rename')" placement="top" :show-after="500">
                                        <el-button link type="warning" :icon="Edit" class="action-icon-btn"
                                            @click.stop="renameProject(row.id)" />
                                    </el-tooltip>
                                    <el-tooltip :content="t('chats.projects.delete')" placement="top" :show-after="500">
                                        <el-button link type="danger" :icon="DeleteIcon" class="action-icon-btn"
                                            @click.stop="deleteProject(row.id)" />
                                    </el-tooltip>
                                </div>
                            </div>

                            <!-- 未分组分隔标签（同时作为"移出项目"放置目标） -->
                            <div v-else-if="row.kind === 'ungrouped-label'" class="ungrouped-label"
                                :class="{ 'drag-over': dragOverProjectTarget === PROJECT_UNGROUPED_DROP_ID }">
                                {{ t('chats.projects.ungrouped') }}
                            </div>

                            <!-- 文件行 -->
                            <div v-else class="chat-list-item"
                                :class="{ 'is-selected': isFileSelected(row.file), 'in-project': row.projectId }"
                                :data-basename="row.file.basename"
                                :data-project-id="row.projectId || ''"
                                @click="handleItemClick(row.file)"
                                @contextmenu.prevent.stop="handleItemContextMenu(row.file, $event)">

                                <!-- 左侧：选择框 -->
                                <div class="list-checkbox">
                                    <el-checkbox :model-value="isFileSelected(row.file)"
                                        @change="(val) => toggleFileSelection(row.file, val)" @click.stop />
                                </div>

                                <div class="list-title" :class="{'is-remote-controlled': remoteControlForFile(row.file)}" :title="normalizeTitleValue(row.file)"
                                    @mousedown="onTitleMouseDown(row.file, $event)">
                                    <span class="conversation-title-text">{{ normalizeTitleValue(row.file) }}</span>
                                    <button v-if="remoteControlForFile(row.file)" type="button" class="remote-control-tag" :title="`${remoteControlForFile(row.file).deviceName} 正在控制 · 点击打开`" @mousedown.stop @click.stop="openRemoteControlledFile(row.file)">{{ remoteControlForFile(row.file).deviceName }} 控制中</button>
                                </div>
                                <div v-if="showCreatedAtColumn" class="meta-created">{{ formatDate(row.file.createdAt || row.file.lastmod) }}</div>
                                <div class="meta-updated">{{ formatDate(row.file.updatedAt || row.file.lastmod || row.file.createdAt) }}</div>
                                <div class="meta-size">{{ formatBytes(row.file.size) }}</div>

                                <div class="list-actions">
                                    <!-- 1. 聊天按钮 -->
                                    <el-tooltip :content="t('chats.actions.chat')" placement="top" :show-after="500">
                                        <el-button link type="primary" :icon="ChatDotRound"
                                            class="action-icon-btn chat-highlight" @click.stop="startChat(row.file)" />
                                    </el-tooltip>

                                    <el-tooltip v-if="canCopyConversationId(row.file)" content="复制会话ID" placement="top" :show-after="500">
                                        <el-button link type="info" :icon="InfoFilled" class="action-icon-btn"
                                            aria-label="复制会话ID" @click.stop="copyConversationId(row.file)" />
                                    </el-tooltip>

                                    <!-- 2. 分享/导出按钮（仅本地） -->
                                    <el-tooltip v-if="activeView === 'local'" :content="t('chats.actions.share')" placement="top" :show-after="500">
                                        <el-button link type="success" :icon="Share" class="action-icon-btn"
                                            @click.stop="exportLocalChat(row.file)" />
                                    </el-tooltip>

                                    <!-- 3. 同步按钮 -->
                                    <el-tooltip
                                        :content="activeView === 'local' ? t('chats.tooltips.forceUpload') : t('chats.tooltips.forceDownload')"
                                        placement="top" :show-after="500">
                                        <el-button link type="primary" :icon="Switch" class="action-icon-btn"
                                            @click.stop="transferFile(row.file)"
                                            :loading="singleFileSyncing[row.file.basename]" />
                                    </el-tooltip>

                                    <!-- 4. 重命名按钮 -->
                                    <el-tooltip :content="t('chats.actions.rename')" placement="top" :show-after="500">
                                        <el-button link type="warning" :icon="Edit" class="action-icon-btn"
                                            @click.stop="renameFile(row.file)" />
                                    </el-tooltip>

                                    <!-- 5. 删除按钮 -->
                                    <el-tooltip :content="t('chats.actions.delete')" placement="top" :show-after="500">
                                        <el-button link type="danger" :icon="DeleteIcon" class="action-icon-btn"
                                            @click.stop="deleteFiles([row.file])" />
                                    </el-tooltip>
                                </div>
                            </div>
                        </template>
                    </div>
                </el-scrollbar>
                </div>
            </div>

            <div class="footer-bar">
                <div class="footer-left">
                    <el-checkbox :model-value="isAllSelected" @change="toggleSelectAll" :label="t('chats.selection.selectAll')" size="large"
                        :disabled="visibleFiles.length === 0" />
                    <span v-if="selectedFiles.length > 0" class="selection-count">{{ t('chats.selection.selectedCount', { count: selectedFiles.length }) }}</span>
                </div>
                <div class="footer-center">
                    <el-pagination v-if="ungroupedFiles.length > 0" v-model:current-page="currentPage"
                        v-model:page-size="pageSize" :page-sizes="[10, 20, 50, 100]" :total="ungroupedFiles.length"
                        layout="total, sizes, prev, pager, next, jumper" background size="small" />
                </div>
                <div class="footer-right">
                    <el-tooltip :content="t('common.refresh')" placement="top">
                        <el-button :icon="Refresh" circle @click="refreshData" />
                    </el-tooltip>
                    <el-tooltip :content="t('common.deleteSelected')" placement="top">
                        <el-button type="danger" :icon="DeleteIcon" circle @click="deleteFiles(selectedFiles)"
                            :disabled="selectedFiles.length === 0" />
                    </el-tooltip>
                </div>
            </div>
        </div>
    </div>
    <el-dialog v-model="renameDialog.visible" :title="t('chats.rename.promptTitle')" width="440px" append-to-body
        align-center :close-on-click-modal="!renameDialog.busy" :close-on-press-escape="!renameDialog.busy">
        <el-form label-position="top">
            <el-form-item :label="t('chats.rename.nameLabel')">
                <el-input v-model="renameDialog.title" :placeholder="t('chats.rename.promptMessage')"
                    :disabled="renameDialog.busy" @keyup.enter="confirmRenameFile" />
            </el-form-item>
            <el-form-item :label="t('chats.rename.projectLabel')">
                <el-select v-model="renameDialog.projectId" :disabled="renameDialog.busy" style="width: 100%">
                    <el-option :label="t('chats.projects.ungrouped')" value="" />
                    <el-option v-for="project in [...(activeProjectsData.projects || [])].sort((a, b) => a.name.localeCompare(b.name))"
                        :key="project.id" :label="project.name" :value="project.id" />
                </el-select>
            </el-form-item>
        </el-form>
        <template #footer>
            <el-button :disabled="renameDialog.busy" @click="renameDialog.visible = false">{{ t('common.cancel') }}</el-button>
            <el-button type="primary" :loading="renameDialog.busy" :disabled="!renameDialog.title.trim()"
                @click="confirmRenameFile">{{ t('common.confirm') }}</el-button>
        </template>
    </el-dialog>


    <el-dialog v-model="syncDialogVisible" :title="t('chats.alerts.viewProgress')" width="min(480px, 94vw)" align-center append-to-body>
        <div class="transfer-list">
            <div v-for="job in transfers" :key="job.id" class="transfer-item">
                <strong>{{ job.direction === 'delete' ? job.title : t(job.direction === 'upload' ? 'chats.alerts.uploadLabel' : 'chats.alerts.downloadLabel') + ' · ' + job.title }}</strong>
                <el-button size="small" :disabled="job.finishing || job.controller.signal.aborted" @click="cancelTransfer(job)">{{ t('chats.alerts.cancelTask') }}</el-button>
                <el-progress :percentage="job.progress" :stroke-width="6" />
                <small>{{ job.controller.signal.aborted && !job.finishing ? t('chats.alerts.syncCancelling') : job.status }}</small>
            </div>
        </div>
        <template #footer><el-button @click="syncDialogVisible = false">{{ t('common.close') }}</el-button></template>
    </el-dialog>

    <el-dialog v-model="showCleanDialog" :title="t('chats.clean.title')" width="500px" append-to-body>
        <div class="clean-dialog-body">
            <div class="clean-options">
                <span class="label">{{ t('chats.clean.timeRangeLabel') }}:</span>
                <el-select v-model="cleanDaysOption" style="width: 140px; margin-right: 10px;">
                    <el-option :label="t('chats.clean.ranges.3')" :value="3" />
                    <el-option :label="t('chats.clean.ranges.7')" :value="7" />
                    <el-option :label="t('chats.clean.ranges.30')" :value="30" />
                    <el-option :label="t('chats.clean.ranges.custom')" :value="-1" />
                </el-select>
                <el-input-number v-if="cleanDaysOption === -1" v-model="cleanCustomDays" :min="1" :max="3650"
                    style="width: 120px;" controls-position="right" />
            </div>

            <div class="clean-preview">
                <p v-if="computedFilesToClean.length > 0" class="preview-title">
                    {{ t('chats.clean.previewTitle', {
                        count: computedFilesToClean.length,
                        days: cleanDaysOption === -1 ? cleanCustomDays : cleanDaysOption,
                        size: formatBytes(totalCleanSize)
                    }) }}
                </p>
                <p v-else class="preview-title text-gray">{{ t('chats.clean.noFilesFound') }}</p>

                <el-scrollbar max-height="30vh" v-if="computedFilesToClean.length > 0" class="custom-clean-scrollbar">
                    <ul class="file-preview-list">
                        <li v-for="file in computedFilesToClean" :key="file.basename">
                            <span class="fname">{{ normalizeTitleValue(file) }}</span>
                            <span class="fdate">{{ formatDate(getCompareTimestamp(file)) }}</span>
                        </li>
                    </ul>
                </el-scrollbar>
            </div>
        </div>
        <template #footer>
            <el-button @click="showCleanDialog = false">{{ t('common.cancel') }}</el-button>
            <el-button type="danger" @click="executeAutoClean" :loading="isCleaning"
                :disabled="computedFilesToClean.length === 0">
                {{ t('chats.clean.confirmBtn') }}
            </el-button>
        </template>
    </el-dialog>

    <!-- 删除项目：三选项 -->
    <el-dialog v-model="projectDeleteDialog.visible" :title="t('chats.projects.delete')" width="420px" append-to-body
        align-center class="project-delete-dialog">
        <p class="project-delete-message">{{ t('chats.projects.deleteDialogMessage', { name: projectDeleteDialog.name }) }}</p>
        <div class="project-delete-options">
            <button type="button" class="project-delete-option" :disabled="projectDeleteDialog.busy"
                @click="confirmDeleteProjectKeepChats">
                <span class="opt-title">{{ t('chats.projects.deleteKeepChats') }}</span>
                <span class="opt-desc">{{ t('chats.projects.deleteKeepChatsDesc') }}</span>
            </button>
            <button type="button" class="project-delete-option danger" :disabled="projectDeleteDialog.busy"
                @click="confirmDeleteProjectWithChats">
                <span class="opt-title">{{ t('chats.projects.deleteWithChats') }}</span>
                <span class="opt-desc">{{ t('chats.projects.deleteWithChatsDesc') }}</span>
            </button>
        </div>
        <template #footer>
            <el-button :disabled="projectDeleteDialog.busy" @click="projectDeleteDialog.visible = false">
                {{ t('chats.projects.deleteCancel') }}
            </el-button>
        </template>
    </el-dialog>

    <!-- 自定义拖拽悬浮提示 -->
    <div v-show="isProjectDragging" class="drag-ghost" :style="{ top: dragGhostY + 'px', left: dragGhostX + 'px' }">
        {{ dragGhostLabel }}
    </div>
</template>

<style scoped>

.list-title.is-remote-controlled { display: flex; align-items: center; gap: 7px; color: var(--el-color-primary); }
.conversation-title-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.remote-control-tag { flex: 0 1 auto; max-width: 132px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; border: 1px solid var(--el-color-primary-light-7); border-radius: 9px; padding: 2px 7px; background: var(--el-color-primary-light-9); color: var(--el-color-primary); font: inherit; font-size: 11px; cursor: pointer; }
.remote-control-tag:hover { background: var(--el-color-primary-light-8); }

/* 框选矩形样式 */
.selection-box {
    position: absolute; /* 基于 table-container 局部坐标，避免受外层玻璃态容器影响 */
    background-color: rgba(24, 24, 27, 0.1); /* Panda Black 10% */
    border: 1px solid rgba(24, 24, 27, 0.2); /* Panda Black 20% */
    z-index: 9999;
    pointer-events: none; /* 确保不阻挡鼠标事件 */
}

/* 深色模式下的选框 */
:global(html.dark) .selection-box {
    background-color: rgba(255, 255, 255, 0.1);
    border: 1px solid rgba(255, 255, 255, 0.2);
}

.top-toolbar {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
    align-items: center;
    gap: 12px;
    padding: 8px 20px 0;
    flex-shrink: 0;
}

.view-selector {
    min-width: 0;
    text-align: center;
    display: flex;
    justify-content: center;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
    justify-self: center;
}

.chats-page-container {
    height: 100%;
    width: 100%;
    display: flex;
    flex-direction: column;
    padding: 2px;
    box-sizing: border-box;
    overflow: hidden;
}

.config-prompt {
    display: flex;
    justify-content: center;
    align-items: center;
    flex-direction: column;
    height: 100%;
    text-align: center;
    background-color: var(--bg-secondary);
    border-radius: var(--radius-lg);
    box-shadow: 0 0 0 1px var(--border-primary);
}

.config-prompt-title {
    font-size: 18px;
    color: var(--text-primary);
    margin-top: 0;
    margin-bottom: 8px;
    font-weight: 600;
}

:deep(.el-empty__description p) {
    color: var(--text-secondary);
    font-size: 14px;
}

.chats-content-wrapper {
    position: relative;
    display: flex;
    flex-direction: column;
    height: 100%;
    width: 100%;
    background-color: var(--bg-secondary);
    border-radius: var(--radius-lg);
    box-shadow: 0 0 0 1px var(--border-primary), var(--shadow-sm);
    overflow: hidden;
}


.chat-table-shell {
    height: 100%;
    display: flex;
    flex-direction: column;
    min-height: 0;
}

.chat-table-header {
    display: grid;
    grid-template-columns: var(--chat-table-columns);
    align-items: center;
    gap: 12px;
    padding: 0 16px 10px 16px;
    margin: 4px 10px 6px 0;
    border-bottom: 1px solid var(--border-primary);
}

.chat-column {
    display: flex;
    align-items: center;
    justify-content: flex-start;
    min-width: 0;
    text-align: left;
    font-size: 12px;
    font-weight: 600;
    color: var(--text-tertiary);
    letter-spacing: 0.02em;
}

.chat-column.sortable {
    justify-content: flex-start;
    gap: 6px;
    width: 100%;
    border: none;
    background: transparent;
    padding: 0;
    cursor: pointer;
    transition: color 0.2s ease;
}

.chat-column.sortable:hover,
.chat-column.sortable.active {
    color: var(--el-color-primary);
}

.sort-indicator {
    font-size: 11px;
    line-height: 1;
}

.chat-column-actions {
    justify-content: flex-start;
    padding-right: 0;
}

.table-container {
    flex-grow: 1;
    overflow: hidden;
    padding: 5px 0px 10px 10px;
    position: relative; /* 为选框提供定位上下文 (虽然我们用了 fixed，但保持结构清晰) */
    user-select: none;  /* 防止拖拽时选中文本 */
}

/* === 紧凑列表样式 Start === */
.chat-list {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding-right: 10px;
    min-height: 100%; /* 确保拖拽空白处也能触发 */
    cursor: default;  /* 默认鼠标 */
}

/* 项目头行 */
.project-header {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 12px;
    margin-top: 2px;
    border-radius: 10px;
    cursor: pointer;
    user-select: none;
    background-color: var(--bg-tertiary);
    transition: background-color 0.2s;
}

.project-header:hover {
    background-color: var(--bg-accent-soft, var(--bg-tertiary));
}

.project-header.drag-over {
    outline: 2px dashed var(--el-color-primary);
    outline-offset: -2px;
    background-color: var(--el-color-primary-light-9);
}

.ungrouped-label.drag-over {
    outline: 2px dashed var(--el-color-primary);
    outline-offset: -2px;
    border-radius: 8px;
    color: var(--el-color-primary);
}

.project-caret {
    font-size: 14px;
    color: var(--text-tertiary);
    transition: transform 0.2s ease;
}

.project-caret.expanded {
    transform: rotate(90deg);
}

.project-folder {
    font-size: 15px;
    color: var(--el-color-primary);
}

.project-name {
    font-size: 14px;
    font-weight: 600;
    color: var(--text-primary);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    min-width: 0;
    flex: 0 1 auto;
}

.project-count {
    font-size: 12px;
    color: var(--text-tertiary);
    background-color: var(--bg-primary);
    border-radius: 10px;
    padding: 0 8px;
    line-height: 18px;
    min-width: 18px;
    text-align: center;
}

.project-actions {
    margin-left: auto;
    display: flex;
    align-items: center;
    gap: 4px;
    opacity: 0;
    transition: opacity 0.2s;
}

.project-header:hover .project-actions {
    opacity: 1;
}

/* 未分组分隔标签 */
.ungrouped-label {
    font-size: 12px;
    font-weight: 600;
    color: var(--text-tertiary);
    padding: 10px 12px 4px;
    letter-spacing: 0.02em;
}

/* 项目内文件行缩进 */
.chat-list-item.in-project {
    padding-left: 28px;
}

/* 自定义拖拽悬浮提示 */
.drag-ghost {
    position: fixed;
    z-index: 99999;
    pointer-events: none;
    max-width: 260px;
    padding: 4px 10px;
    border-radius: 8px;
    background-color: var(--el-color-primary);
    color: #fff;
    font-size: 12px;
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.25);
}

.project-delete-message {
    margin: 0 0 16px;
    font-size: 14px;
    line-height: 1.6;
    color: var(--text-primary);
}

.project-delete-options {
    display: flex;
    flex-direction: column;
    gap: 10px;
}

.project-delete-option {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
    width: 100%;
    padding: 12px 14px;
    border: 1px solid var(--border-primary);
    border-radius: var(--radius-md, 10px);
    background-color: var(--bg-primary);
    cursor: pointer;
    text-align: left;
    transition: border-color 0.15s ease, background-color 0.15s ease, transform 0.1s ease;
}

.project-delete-option:hover {
    border-color: var(--el-color-primary);
    background-color: var(--el-color-primary-light-9);
}

.project-delete-option:active {
    transform: scale(0.995);
}

.project-delete-option:disabled {
    cursor: not-allowed;
    opacity: 0.6;
}

.project-delete-option.danger:hover {
    border-color: var(--el-color-danger);
    background-color: var(--el-color-danger-light-9);
}

.project-delete-option .opt-title {
    font-size: 14px;
    font-weight: 600;
    color: var(--text-primary);
}

.project-delete-option.danger .opt-title {
    color: var(--el-color-danger);
}

.project-delete-option .opt-desc {
    font-size: 12px;
    color: var(--text-tertiary);
}

.chat-table-shell :deep(.el-scrollbar) {
    min-height: 0;
    flex: 1;
}

.chat-list-item {
    display: grid;
    grid-template-columns: var(--chat-table-columns);
    align-items: center;
    gap: 12px;
    padding: 8px 16px;
    background-color: transparent;
    border-radius: 16px 8px 8px 16px;
    transition: background-color 0.2s;
    cursor: pointer;
    position: relative;
    height: 44px;
    box-sizing: border-box;
    width: 100%;
}

.chat-list-item:hover {
    background-color: var(--bg-tertiary);
    border-radius: 16px 8px 8px 16px;
}

.chat-list-item.is-selected {
    background-color: var(--el-color-primary-light-9);
}

/* 深色模式下的选中状态 */
:global(html.dark) .chat-list-item.is-selected {
    background-color: rgba(64, 158, 255, 0.15);
}

.list-checkbox {
    width: 0;
    margin-right: 0;
    display: flex;
    align-items: center;
    opacity: 0;
    overflow: hidden;
    transition: all 0.2s ease;
    pointer-events: none;
}

.chat-list-item:hover .list-checkbox {
    pointer-events: auto;
}

.chat-list-item.is-selected .list-checkbox {
    width: 24px;
    margin-right: 0px;
    opacity: 1;
    pointer-events: auto;
}

.list-title {
    font-size: 14px;
    font-weight: 500;
    color: var(--text-primary);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    min-width: 0;
    padding-right: 8px;
    transition: transform 0.2s ease;
    cursor: grab;
}

.list-title:active {
    cursor: grabbing;
}

.meta-created,
.meta-updated,
.meta-size {
    min-width: 0;
    font-size: 12px;
    color: var(--text-tertiary);
    text-align: left;
    white-space: nowrap;
}

.list-actions {
    display: flex;
    align-items: center;
    justify-content: flex-start;
    gap: 4px;
    min-width: 0;
    flex-shrink: 0;
    opacity: 0;
    transition: opacity 0.2s;
}

.meta-separator {
    opacity: 0.5;
}

.meta-time {
    white-space: nowrap;
    flex-shrink: 0;
}

.meta-size {
    flex-shrink: 0;
    white-space: nowrap;
}


.chat-list-item:hover .list-actions,
.chat-list-item.is-selected .list-actions {
    opacity: 1;
}

.action-icon-btn {
    font-size: 16px;
    padding: 6px;
    margin-left: 0 !important;
    color: var(--text-secondary);
}

.action-icon-btn:hover {
    color: var(--el-color-primary);
    background-color: rgba(0, 0, 0, 0.05);
}

.action-icon-btn.chat-highlight {
    color: var(--text-secondary);
}

.action-icon-btn.chat-highlight:hover {
    color: var(--el-color-primary);
}

:deep(.chat-list-view) {
    min-height: 100%;
}

.footer-bar {
    display: flex;
    justify-content: space-between;
    align-items: center;
    width: 100%;
    flex-wrap: nowrap;
    gap: 10px;
    padding: 10px 15px;
    border-top: 1px solid var(--border-primary);
    background-color: var(--bg-primary);
    flex-shrink: 0;
}

.footer-left {
    display: flex;
    align-items: center;
    gap: 12px;
    min-width: 70px;
}

.selection-count {
    font-size: 12px;
    color: var(--el-color-primary);
    font-weight: 500;
}

.footer-center {
    flex-grow: 1;
    display: flex;
    justify-content: center;
}

.footer-right {
    display: flex;
    align-items: center;
    gap: 10px;
    justify-content: flex-end;
    min-width: 70px;
}

:deep(.el-pagination) {
    --el-pagination-text-color: var(--text-secondary);
}

:deep(.el-pagination.is-background .el-pager li),
:deep(.el-pagination.is-background .btn-prev),
:deep(.el-pagination.is-background .btn-next) {
    background-color: var(--bg-tertiary);
    color: var(--text-primary);
}

:deep(.el-pagination.is-background .el-pager li:not(.is-disabled).is-active) {
    background-color: var(--bg-accent);
    color: var(--text-on-accent);
}

:deep(.el-pagination.is-background .el-pager li:hover) {
    color: var(--text-accent);
}

:deep(.el-pagination.is-background .btn-prev:hover),
:deep(.el-pagination.is-background .btn-next:hover) {
    color: var(--text-accent);
}

.config-prompt-actions {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 10px;
    margin-top: 8px;
}

.config-prompt-tip {
    font-size: 12px;
    line-height: 1.6;
    color: var(--text-tertiary);
    text-align: center;
    max-width: 320px;
}


.config-prompt-small {
    display: flex;
    justify-content: center;
    align-items: center;
    height: 100%;
}

.transfer-indicators {
    display: flex;
    align-items: center;
    gap: 6px;
}
.transfer-indicators button {
    display: flex;
    align-items: center;
    gap: 3px;
    height: 30px;
    padding: 0 3px;
    background: transparent;
    border: 0;
    cursor: pointer;
    color: var(--el-color-primary);
    font-size: 12px;
}
.transfer-icon { font-size: 16px; animation: transfer-motion 1s ease-in-out infinite; }
.transfer-icon.download { animation-direction: reverse; color: var(--el-color-success); }
.transfer-icon.delete { color: var(--el-color-danger); }
@keyframes transfer-motion {
    0% { transform: translateY(3px); opacity: .35; }
    50% { opacity: 1; }
    100% { transform: translateY(-3px); opacity: .35; }
}
.transfer-list { max-height: 55vh; overflow: auto; }
.transfer-item {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    gap: 6px 12px;
    padding: 10px 4px;
    overflow-wrap: anywhere;
}
.transfer-item + .transfer-item { border-top: 1px solid var(--el-border-color-lighter); }
.transfer-item .el-progress, .transfer-item small { grid-column: 1 / -1; }
.transfer-item small { font-size: 12px; color: var(--el-text-color-secondary); }

.sync-buttons-container {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 12px;
    flex-shrink: 0;
    justify-self: end;
}

.sync-actions {
    display: flex;
    align-items: center;
    gap: 8px;
}

.sync-buttons-container .el-button {
    width: 32px;
    height: 32px;
}

.sync-buttons-container :deep(.el-badge__content) {
    font-size: 10px;
    padding: 0 5px;
    height: 16px;
    line-height: 16px;
    min-width: 16px;
    border-width: 1px;
    transform: translateY(-50%) translateX(70%);
}

html.dark .sync-buttons-container :deep(.el-badge__content--primary) {
    background-color: var(--el-color-primary);
    color: var(--bg-primary);
}

.info-button-container {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
    justify-self: start;
}

.info-button-container .el-button {
    width: 32px;
    height: 32px;
}

.info-popover-content p {
    margin: 0 0 8px 0;
    line-height: 1.6;
    color: var(--text-secondary);
}

.info-popover-content p:last-child {
    margin-bottom: 0;
}

.info-popover-content strong {
    color: var(--text-primary);
}

.info-popover-content code {
    background-color: var(--bg-tertiary);
    color: var(--el-color-primary);
    padding: 2px 6px;
    border-radius: 4px;
    font-size: 0.9em;
    word-break: break-all;
}

.clean-options {
    display: flex;
    align-items: center;
    margin-top: 10px;
}

.clean-options .label {
    margin-right: 10px;
    font-weight: 500;
    color: var(--text-primary);
}

.clean-preview {
    margin-top: 15px;
    border: 1px solid var(--border-primary);
    border-radius: var(--radius-md);
    padding: 10px 10px 5px 10px;
    background-color: var(--bg-tertiary);
}

.preview-title {
    margin: 0 0 8px 0;
    font-size: 13px;
    font-weight: 600;
    color: var(--el-color-danger);
}

.preview-title.text-gray {
    color: var(--text-tertiary);
}

.file-preview-list {
    list-style: none;
    padding: 0;
    margin: 0;
}

.custom-clean-scrollbar {
    width: 100%;
}

.custom-clean-scrollbar :deep(.el-scrollbar__view) {
    display: block;
}

html.dark .custom-clean-scrollbar :deep(.el-scrollbar__thumb) {
    background-color: var(--text-tertiary);
    opacity: 0.5;
}

html.dark .custom-clean-scrollbar :deep(.el-scrollbar__thumb:hover) {
    background-color: var(--text-secondary);
    opacity: 0.8;
}

.file-preview-list li {
    display: flex;
    justify-content: space-between;
    font-size: 12px;
    padding: 4px 0;
    border-bottom: 1px dashed var(--border-primary);
    color: var(--text-secondary);
}

.file-preview-list li:last-child {
    border-bottom: none;
}

.file-preview-list .fname {
    flex: 1;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    margin-right: 10px;
}

.file-preview-list .fdate {
    flex-shrink: 0;
    color: var(--text-tertiary);
    margin-right: 12px;
}
</style>

<!-- 非 scoped：el-dialog 内部结构在 append-to-body 后无 data-v 标记，需全局选择器统一内边距/对齐 -->
<style>
.project-delete-dialog .el-dialog__header {
    padding: 20px 20px 14px;
    margin-right: 0;
    border-bottom: 1px solid var(--border-primary);
}

.project-delete-dialog .el-dialog__body {
    padding: 18px 20px 6px;
}

.project-delete-dialog .el-dialog__footer {
    padding: 8px 20px 18px;
}

.project-delete-dialog .el-dialog__title {
    font-size: 16px;
    font-weight: 600;
}
</style>
