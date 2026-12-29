<script setup lang="ts">
import {
  ArrowLeft,
  ExternalLink,
  Image as ImageIcon,
  PanelRight,
  Plus,
  Save,
  Search,
  Sparkles,
  UploadCloud,
  X,
} from '@lucide/vue';
import {
  NButton,
  NDatePicker,
  NDrawer,
  NDrawerContent,
  NEmpty,
  NForm,
  NFormItem,
  NIcon,
  NInput,
  NInputNumber,
  NSelect,
  NSpin,
  NSwitch,
  NTag,
  NTooltip,
  useMessage,
} from 'naive-ui';
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { onBeforeRouteLeave, useRoute, useRouter } from 'vue-router';
import { ApiError, apiAllPages, apiFetch, apiJson } from '../api/client';
import MarkdownEditor from '../components/MarkdownEditor.vue';
import { useAdminI18n } from '../i18n';
import { useAuthStore } from '../stores/auth';

type ContentKind = 'posts' | 'pages';
type ContentStatus = 'publish' | 'draft' | 'pending' | 'private';
type MediaMode = 'content' | 'featured';

interface TermItem {
  id: number;
  name: string;
  parent?: number;
}

interface EditorContent {
  id: number;
  date: string;
  slug: string;
  status: ContentStatus;
  title: { rendered: string };
  content: { rendered: string };
  excerpt: { rendered: string };
  featured_image_url?: string;
  comment_status?: 'open' | 'closed';
  sticky?: boolean;
  categories?: number[];
  tags?: number[];
  parent?: number;
  menu_hidden?: boolean;
  menu_priority?: number;
}

interface MediaItem {
  id: number;
  title: { rendered: string };
  alt_text: string;
  media_type: string;
  source_url: string;
  media_details: { file: string };
}

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const props = defineProps<{ kind: ContentKind }>();
const auth = useAuthStore();
const message = useMessage();
const route = useRoute();
const router = useRouter();
const { t } = useAdminI18n();
const loading = ref(true);
const saving = ref(false);
const dependencyLoading = ref(false);
const creatingTag = ref(false);
const mediaLoading = ref(false);
const mediaUploading = ref(false);
const mediaOpen = ref(false);
const mediaMode = ref<MediaMode>('content');
const mediaItems = ref<MediaItem[]>([]);
const mediaSearch = ref('');
const mediaTotal = ref(0);
const categories = ref<TermItem[]>([]);
const tags = ref<TermItem[]>([]);
const parentPages = ref<EditorContent[]>([]);
const newTagName = ref('');
const sidebarCollapsed = ref(false);
const lastSavedTime = ref('');
const markdownEditor = ref<InstanceType<typeof MarkdownEditor> | null>(null);
const mediaFileInput = ref<HTMLInputElement | null>(null);
const savedSnapshot = ref('');
let requestVersion = 0;
let allowLeave = false;

const form = reactive({
  title: '',
  slug: '',
  content: '',
  excerpt: '',
  status: 'draft' as ContentStatus,
  commentStatus: 'open' as 'open' | 'closed',
  sticky: false,
  publishDate: null as number | null,
  categories: [] as number[],
  tags: [] as number[],
  featuredImageUrl: '',
  parent: 0,
  menuHidden: false,
  menuPriority: 0,
});

const isPost = computed(() => props.kind === 'posts');
const contentId = computed(() => {
  const id = Number(route.params.id);
  return Number.isInteger(id) && id > 0 ? id : null;
});
const isEditing = computed(() => contentId.value !== null);
const pageTitle = computed(() => t(isEditing.value
  ? (isPost.value ? 'editor.editPost' : 'editor.editPage')
  : (isPost.value ? 'editor.createPost' : 'editor.createPage')));
const listRoute = computed(() => (isPost.value ? '/posts' : '/pages'));
const liveUrl = computed(() => (isEditing.value && form.status === 'publish' && form.slug.trim() ? `/${form.slug.trim()}` : ''));

const statusMeta = computed(() => {
  switch (form.status) {
    case 'publish':
      return { label: t('content.statusPublish'), type: 'success' as const };
    case 'pending':
      return { label: t('content.statusPending'), type: 'warning' as const };
    case 'private':
      return { label: t('content.statusPrivate'), type: 'info' as const };
    default:
      return { label: t('content.statusDraft'), type: 'default' as const };
  }
});

const statusOptions = computed(() => {
  const role = auth.user?.role || '';
  const canPublish = isPost.value
    ? ['administrator', 'editor', 'author'].includes(role)
    : ['administrator', 'editor'].includes(role);
  const options = [
    { label: t('content.statusDraft'), value: 'draft' },
    { label: t('content.statusPending'), value: 'pending' },
    { label: t('content.statusPrivate'), value: 'private' },
  ];
  if (canPublish || form.status === 'publish') {
    options.unshift({ label: t('content.statusPublish'), value: 'publish' });
  }
  return options;
});
const categoryOptions = computed(() => categories.value.map((item) => ({ label: item.name, value: item.id })));
const tagOptions = computed(() => tags.value.map((item) => ({ label: item.name, value: item.id })));
const parentOptions = computed(() => [
  { label: t('editor.noParent'), value: 0 },
  ...parentPages.value
    .filter((item) => item.id !== contentId.value)
    .map((item) => ({ label: item.title.rendered || t('content.untitled'), value: item.id })),
]);
const commentOptions = computed(() => [
  { label: t('content.statusOpen'), value: 'open' },
  { label: t('content.statusClosed'), value: 'closed' },
]);
const snapshot = computed(() => JSON.stringify({ ...form }));
const dirty = computed(() => !loading.value && savedSnapshot.value !== snapshot.value);
const excerptLength = computed(() => form.excerpt.trim().length);

function formatClock(date = new Date()) {
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
}

function resetForm() {
  Object.assign(form, {
    title: '', slug: '', content: '', excerpt: '', status: 'draft', commentStatus: 'open',
    sticky: false, publishDate: null, categories: [], tags: [], featuredImageUrl: '', parent: 0,
    menuHidden: false, menuPriority: 0,
  });
  lastSavedTime.value = '';
}

function applyContent(data: EditorContent) {
  Object.assign(form, {
    title: data.title.rendered || '',
    slug: data.slug || '',
    content: data.content.rendered || '',
    excerpt: data.excerpt.rendered || '',
    status: data.status || 'draft',
    commentStatus: data.comment_status || 'open',
    sticky: Boolean(data.sticky),
    publishDate: data.status === 'publish' && data.date ? Date.parse(data.date) : null,
    categories: data.categories || [],
    tags: data.tags || [],
    featuredImageUrl: data.featured_image_url || '',
    parent: data.parent || 0,
    menuHidden: Boolean(data.menu_hidden),
    menuPriority: Number(data.menu_priority || 0),
  });
}

async function loadDependencies() {
  dependencyLoading.value = true;
  try {
    if (isPost.value) {
      const [categoryData, tagData] = await Promise.all([
        apiAllPages<TermItem>('/categories', auth.token),
        apiAllPages<TermItem>('/tags', auth.token),
      ]);
      categories.value = categoryData;
      tags.value = tagData;
      return;
    }
    parentPages.value = await apiAllPages<EditorContent>('/pages?status=all', auth.token);
  } catch (error) {
    message.error(error instanceof ApiError ? error.message : t('editor.dependenciesFailed'));
  } finally {
    dependencyLoading.value = false;
  }
}

async function initializeEditor() {
  const version = ++requestVersion;
  loading.value = true;
  resetForm();
  categories.value = [];
  tags.value = [];
  parentPages.value = [];
  try {
    const requests: Promise<unknown>[] = [loadDependencies()];
    if (contentId.value) requests.push(apiJson<EditorContent>(`/${props.kind}/${contentId.value}`, {}, auth.token));
    const results = await Promise.all(requests);
    if (version !== requestVersion) return;
    if (contentId.value) applyContent(results[1] as EditorContent);
    if (isPost.value && !contentId.value && !form.categories.length) {
      const defaultCategory = categories.value.find((item) => item.id === 1) || categories.value[0];
      if (defaultCategory) form.categories = [defaultCategory.id];
    }
    savedSnapshot.value = snapshot.value;
  } catch (error) {
    message.error(error instanceof ApiError ? error.message : t('editor.loadFailed'));
    allowLeave = true;
    await router.replace(listRoute.value);
  } finally {
    if (version === requestVersion) loading.value = false;
  }
}

async function saveContent() {
  if (saving.value || loading.value) return;
  if (!form.title.trim()) {
    message.warning(t('editor.titleRequired'));
    return;
  }
  saving.value = true;
  try {
    const payload: Record<string, unknown> = {
      title: form.title.trim(),
      content: form.content,
      excerpt: form.excerpt,
      status: form.status,
    };
    if (form.slug.trim() || isEditing.value) payload.slug = form.slug.trim();

    if (isPost.value) {
      const defaultCategory = categories.value.find((item) => item.id === 1) || categories.value[0];
      payload.categories = form.categories.length ? form.categories : defaultCategory ? [defaultCategory.id] : [];
      payload.tags = form.tags;
      payload.sticky = form.sticky;
      payload.featured_image_url = form.featuredImageUrl.trim() || null;
      if (form.publishDate) payload.date = new Date(form.publishDate).toISOString();
    } else {
      payload.parent = form.parent;
      payload.comment_status = form.commentStatus;
      payload.menu_hidden = form.menuHidden;
      payload.menu_priority = form.menuPriority;
    }

    const response = await apiFetch(contentId.value ? `/${props.kind}/${contentId.value}` : `/${props.kind}`, {
      method: contentId.value ? 'PUT' : 'POST',
      body: JSON.stringify(payload),
    }, auth.token);
    const data = await response.json() as EditorContent;
    applyContent(data);
    savedSnapshot.value = snapshot.value;
    lastSavedTime.value = formatClock();
    message.success(t(contentId.value ? 'editor.updated' : 'editor.created'));

    if (!contentId.value) {
      allowLeave = true;
      await router.replace({ name: isPost.value ? 'post-edit' : 'page-edit', params: { id: data.id } });
    }
  } catch (error) {
    message.error(error instanceof ApiError ? error.message : t('editor.saveFailed'));
  } finally {
    saving.value = false;
  }
}

function fillExcerptFromContent() {
  const plain = form.content
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s+/gm, '')
    .replace(/[*_~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!plain) return;
  form.excerpt = plain.length > 140 ? `${plain.slice(0, 140).trim()}…` : plain;
  message.success(t('editor.excerptAutoFilled'));
}

async function createTag() {
  const name = newTagName.value.trim();
  if (!name) return;
  creatingTag.value = true;
  try {
    const tag = await apiJson<TermItem>('/tags', {
      method: 'POST',
      body: JSON.stringify({ name }),
    }, auth.token);
    tags.value = [...tags.value, tag].sort((a, b) => a.name.localeCompare(b.name));
    form.tags = [...form.tags, tag.id];
    newTagName.value = '';
    message.success(t('editor.tagCreated'));
  } catch (error) {
    message.error(error instanceof ApiError ? error.message : t('editor.tagCreateFailed'));
  } finally {
    creatingTag.value = false;
  }
}

async function loadMedia() {
  mediaLoading.value = true;
  const params = new URLSearchParams({ per_page: '48', media_type: 'image' });
  if (mediaSearch.value.trim()) params.set('search', mediaSearch.value.trim());
  try {
    const response = await apiFetch(`/media?${params.toString()}`, {}, auth.token);
    mediaItems.value = await response.json() as MediaItem[];
    mediaTotal.value = Number(response.headers.get('X-WP-Total')) || mediaItems.value.length;
  } catch (error) {
    mediaItems.value = [];
    message.error(error instanceof ApiError ? error.message : t('editor.mediaLoadFailed'));
  } finally {
    mediaLoading.value = false;
  }
}

async function uploadSingleImage(file: File): Promise<MediaItem | null> {
  if (!file.type.startsWith('image/')) {
    message.warning(t('editor.imageOnly'));
    return null;
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    message.error(t('media.fileTooLarge'));
    return null;
  }
  const title = file.name.replace(/\.[^/.]+$/, '') || 'image';
  const formData = new FormData();
  formData.set('file', file);
  formData.set('title', title);
  const response = await apiFetch('/media', { method: 'POST', body: formData }, auth.token);
  return response.json() as Promise<MediaItem>;
}

async function handleEditorImageUpload(files: File[]) {
  if (!files.length || mediaUploading.value) return;
  mediaUploading.value = true;
  try {
    const snippets: string[] = [];
    for (const file of files) {
      const uploaded = await uploadSingleImage(file);
      if (uploaded?.source_url) {
        const alt = uploaded.alt_text || uploaded.title?.rendered || uploaded.media_details?.file || '';
        snippets.push(`![${alt}](${uploaded.source_url})`);
      }
    }
    if (snippets.length) {
      markdownEditor.value?.insertText(snippets.join('\n'));
      message.success(t('editor.uploadSuccess'));
    }
  } catch (error) {
    message.error(error instanceof ApiError ? error.message : t('editor.uploadFailed'));
  } finally {
    mediaUploading.value = false;
  }
}

function triggerMediaUpload() {
  mediaFileInput.value?.click();
}

async function handleDrawerFileSelect(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file || mediaUploading.value) return;
  mediaUploading.value = true;
  try {
    const uploaded = await uploadSingleImage(file);
    if (uploaded?.source_url) {
      chooseMedia(uploaded);
      message.success(t('editor.uploadSuccess'));
    }
  } catch (error) {
    message.error(error instanceof ApiError ? error.message : t('editor.uploadFailed'));
  } finally {
    mediaUploading.value = false;
  }
}

function openMedia(mode: MediaMode) {
  mediaMode.value = mode;
  mediaSearch.value = '';
  mediaOpen.value = true;
  loadMedia();
}

function chooseMedia(item: MediaItem) {
  if (mediaMode.value === 'featured') {
    form.featuredImageUrl = item.source_url;
  } else {
    const alt = item.alt_text || item.title.rendered || item.media_details.file || '';
    markdownEditor.value?.insertText(`![${alt}](${item.source_url})`);
  }
  mediaOpen.value = false;
}

function mediaTitle(item: MediaItem) {
  return item.title.rendered || item.media_details.file || t('media.untitled');
}

function goBack() {
  router.push(listRoute.value);
}

function handleGlobalShortcut(event: KeyboardEvent) {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
    event.preventDefault();
    saveContent();
  }
}

function handleBeforeUnload(event: BeforeUnloadEvent) {
  if (!dirty.value) return;
  event.preventDefault();
  event.returnValue = '';
}

watch([() => props.kind, () => route.params.id], initializeEditor, { immediate: true });

onMounted(() => {
  window.addEventListener('keydown', handleGlobalShortcut);
  window.addEventListener('beforeunload', handleBeforeUnload);
});

onBeforeUnmount(() => {
  window.removeEventListener('keydown', handleGlobalShortcut);
  window.removeEventListener('beforeunload', handleBeforeUnload);
});

onBeforeRouteLeave(() => {
  if (!allowLeave && dirty.value && !window.confirm(t('editor.unsavedConfirm'))) return false;
  allowLeave = false;
  return true;
});
</script>

<template>
  <section class="content-editor-view" :class="{ 'is-sidebar-collapsed': sidebarCollapsed }">
    <header class="editor-view-header">
      <div class="editor-heading-group">
        <NButton quaternary circle class="editor-back" :aria-label="t('editor.back')" :title="t('editor.back')" @click="goBack">
          <template #icon><NIcon><ArrowLeft /></NIcon></template>
        </NButton>
        <div class="editor-heading-copy">
          <div class="editor-title-line">
            <h1>{{ pageTitle }}</h1>
            <NTag size="small" :bordered="false" :type="statusMeta.type">{{ statusMeta.label }}</NTag>
          </div>
          <p>{{ isPost ? t('editor.postEyebrow') : t('editor.pageEyebrow') }}</p>
        </div>
      </div>

      <div class="editor-header-actions">
        <NTooltip v-if="liveUrl" trigger="hover">
          <template #trigger>
            <NButton tag="a" :href="liveUrl" target="_blank" rel="noopener noreferrer" quaternary circle :aria-label="t('editor.viewLive')">
              <template #icon><NIcon><ExternalLink /></NIcon></template>
            </NButton>
          </template>
          {{ t('editor.viewLive') }}
        </NTooltip>

        <NTooltip trigger="hover">
          <template #trigger>
            <NButton
              quaternary
              circle
              class="editor-sidebar-toggle"
              :type="sidebarCollapsed ? 'default' : 'primary'"
              :aria-label="t('editor.toggleSidebar')"
              @click="sidebarCollapsed = !sidebarCollapsed"
            >
              <template #icon><NIcon><PanelRight /></NIcon></template>
            </NButton>
          </template>
          {{ t('editor.toggleSidebar') }}
        </NTooltip>
      </div>
    </header>

    <NSpin :show="loading">
      <NForm v-if="!loading" :model="form" label-placement="top" @submit.prevent="saveContent">
        <div class="editor-layout">
          <main class="editor-main-column">
            <div class="editor-document-surface">
              <div class="editor-document-head">
                <input
                  v-model="form.title"
                  type="text"
                  class="editor-document-title"
                  :placeholder="t(isPost ? 'editor.postTitlePlaceholder' : 'editor.pageTitlePlaceholder')"
                  :aria-label="t('editor.title')"
                  required
                />
                <label class="editor-permalink-row">
                  <span class="editor-permalink-label">{{ t('editor.slug') }}</span>
                  <span class="editor-permalink-prefix">/</span>
                  <input
                    v-model="form.slug"
                    type="text"
                    class="editor-permalink-input"
                    :placeholder="t('editor.slugPlaceholder')"
                  />
                </label>
              </div>

              <div class="editor-canvas-wrap">
                <MarkdownEditor
                  ref="markdownEditor"
                  v-model="form.content"
                  :placeholder="t(isPost ? 'editor.postContentPlaceholder' : 'editor.pageContentPlaceholder')"
                  :allow-media="true"
                  :uploading="mediaUploading"
                  @request-media="openMedia('content')"
                  @upload-files="handleEditorImageUpload"
                />
              </div>
            </div>

            <section class="editor-excerpt-surface">
              <div class="editor-excerpt-head">
                <div>
                  <h2>{{ t('editor.excerpt') }}</h2>
                  <p>{{ t('editor.excerptHint') }}</p>
                </div>
                <div class="editor-excerpt-actions">
                  <span class="editor-excerpt-count">{{ t('editor.characters').replace('{count}', String(excerptLength)) }}</span>
                  <NButton
                    size="small"
                    secondary
                    :disabled="!form.content.trim()"
                    @click="fillExcerptFromContent"
                  >
                    <template #icon><NIcon><Sparkles /></NIcon></template>
                    {{ t('editor.excerptAutoFill') }}
                  </NButton>
                </div>
              </div>
              <NInput
                v-model:value="form.excerpt"
                type="textarea"
                :autosize="{ minRows: 3, maxRows: 6 }"
                :placeholder="t('editor.excerptPlaceholder')"
              />
            </section>
          </main>

          <aside v-show="!sidebarCollapsed" class="editor-sidebar-surface">
            <section class="editor-sidebar-section">
              <h2>{{ t('editor.publishing') }}</h2>
              <NFormItem :label="t('editor.status')">
                <NSelect v-model:value="form.status" :options="statusOptions" />
              </NFormItem>
              <NFormItem v-if="isPost" :label="t('editor.publishDate')">
                <NDatePicker v-model:value="form.publishDate" type="datetime" clearable />
              </NFormItem>
              <NFormItem v-if="!isPost" :label="t('editor.parentPage')">
                <NSelect v-model:value="form.parent" filterable :options="parentOptions" />
              </NFormItem>
              <NFormItem v-if="!isPost" :label="t('editor.commentStatus')">
                <NSelect v-model:value="form.commentStatus" :options="commentOptions" />
              </NFormItem>
              <div v-if="isPost" class="editor-switch-row">
                <div>
                  <strong>{{ t('editor.sticky') }}</strong>
                  <small>{{ form.sticky ? t('editor.enabled') : t('editor.disabled') }}</small>
                </div>
                <NSwitch v-model:value="form.sticky" />
              </div>
            </section>

            <section v-if="!isPost" class="editor-sidebar-section">
              <h2>{{ t('editor.menuSettings') }}</h2>
              <div class="editor-switch-row">
                <div>
                  <strong>{{ t('editor.hideFromMenu') }}</strong>
                  <small>{{ form.menuHidden ? t('editor.menuHidden') : t('editor.menuVisible') }}</small>
                </div>
                <NSwitch v-model:value="form.menuHidden" />
              </div>
              <NFormItem :label="t('editor.menuPriority')" :feedback="t('editor.menuPriorityHint')">
                <NInputNumber v-model:value="form.menuPriority" :min="0" :max="9999" :step="1" />
              </NFormItem>
            </section>

            <section v-if="isPost" class="editor-sidebar-section">
              <h2>{{ t('editor.organization') }}</h2>
              <NFormItem :label="t('editor.categories')">
                <NSelect v-model:value="form.categories" multiple filterable :options="categoryOptions" :loading="dependencyLoading" />
              </NFormItem>
              <NFormItem :label="t('editor.tags')">
                <NSelect v-model:value="form.tags" multiple filterable :options="tagOptions" :loading="dependencyLoading" />
              </NFormItem>
              <div class="editor-inline-create">
                <NInput v-model:value="newTagName" :placeholder="t('editor.newTag')" @keydown.enter.prevent="createTag" />
                <NButton secondary circle :loading="creatingTag" :disabled="!newTagName.trim()" :aria-label="t('editor.addTag')" :title="t('editor.addTag')" @click="createTag">
                  <template #icon><NIcon><Plus /></NIcon></template>
                </NButton>
              </div>
            </section>

            <section v-if="isPost" class="editor-sidebar-section">
              <h2>{{ t('editor.featuredImage') }}</h2>
              <div v-if="form.featuredImageUrl" class="editor-featured-preview">
                <img :src="form.featuredImageUrl" :alt="t('editor.featuredImage')" />
                <NButton quaternary circle type="error" :aria-label="t('editor.removeImage')" :title="t('editor.removeImage')" @click="form.featuredImageUrl = ''">
                  <template #icon><NIcon><X /></NIcon></template>
                </NButton>
              </div>
              <button v-else type="button" class="editor-featured-empty" @click="openMedia('featured')">
                <NIcon :size="22"><ImageIcon /></NIcon>
                <span>{{ t('editor.featuredEmptyHint') }}</span>
              </button>
              <NInput v-model:value="form.featuredImageUrl" :placeholder="t('editor.imageUrlPlaceholder')" :input-props="{ type: 'url' }" />
              <NButton secondary class="editor-media-button" @click="openMedia('featured')">
                <template #icon><NIcon><ImageIcon /></NIcon></template>
                {{ t('editor.chooseMedia') }}
              </NButton>
            </section>
          </aside>
        </div>

        <footer class="editor-actionbar">
          <div class="editor-actionbar-status">
            <NTag v-if="dirty" size="small" :bordered="false" type="warning">{{ t('editor.unsaved') }}</NTag>
            <span v-else-if="lastSavedTime" class="editor-saved-time">
              {{ t('editor.savedAt').replace('{time}', lastSavedTime) }}
            </span>
            <span v-else class="editor-actionbar-hint">{{ t('editor.saved') }}</span>
          </div>
          <div class="editor-actionbar-buttons">
            <NButton @click="goBack">{{ t('content.cancel') }}</NButton>
            <NButton type="primary" :loading="saving" :disabled="loading || !form.title.trim()" @click="saveContent">
              <template #icon><NIcon><Save /></NIcon></template>
              {{ isEditing ? t('editor.saveChanges') : t('editor.create') }}
            </NButton>
          </div>
        </footer>
      </NForm>
    </NSpin>

    <input
      ref="mediaFileInput"
      type="file"
      accept="image/*"
      class="editor-hidden-file-input"
      @change="handleDrawerFileSelect"
    />

    <NDrawer v-model:show="mediaOpen" placement="right" width="min(720px, 100vw)">
      <NDrawerContent :title="mediaMode === 'featured' ? t('editor.chooseFeatured') : t('editor.insertMedia')" closable :native-scrollbar="false">
        <div class="editor-media-toolbar">
          <NInput v-model:value="mediaSearch" clearable :placeholder="t('media.searchPlaceholder')" @clear="loadMedia" @keydown.enter.prevent="loadMedia">
            <template #prefix><NIcon><Search /></NIcon></template>
          </NInput>
          <NButton secondary :loading="mediaLoading" @click="loadMedia">{{ t('editor.search') }}</NButton>
          <NButton type="primary" secondary :loading="mediaUploading" @click="triggerMediaUpload">
            <template #icon><NIcon><UploadCloud /></NIcon></template>
            {{ t('editor.uploadNow') }}
          </NButton>
          <span>{{ t('media.total').replace('{count}', String(mediaTotal)) }}</span>
        </div>
        <NSpin :show="mediaLoading || mediaUploading">
          <div v-if="mediaItems.length" class="editor-media-grid">
            <button v-for="item in mediaItems" :key="item.id" type="button" class="editor-media-item" @click="chooseMedia(item)">
              <img :src="item.source_url" :alt="item.alt_text || mediaTitle(item)" loading="lazy" />
              <span>{{ mediaTitle(item) }}</span>
            </button>
          </div>
          <NEmpty v-else-if="!mediaLoading" class="editor-media-empty" :description="t('editor.noImages')" />
        </NSpin>
      </NDrawerContent>
    </NDrawer>
  </section>
</template>
