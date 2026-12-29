<script setup lang="ts">
import {
  Bold,
  Code,
  Code2,
  Columns2,
  Eye,
  Heading2,
  Heading3,
  Image as ImageIcon,
  Italic,
  Link as LinkIcon,
  List,
  ListOrdered,
  Maximize2,
  Minimize2,
  Minus,
  PenLine,
  Quote,
  Strikethrough,
  Table2,
} from '@lucide/vue';
import { marked } from 'marked';
import { NButton, NIcon, NRadioButton, NRadioGroup, NSpin, NTooltip } from 'naive-ui';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useAdminI18n } from '../i18n';

type EditorMode = 'write' | 'split' | 'preview';

const props = defineProps<{
  modelValue: string;
  placeholder: string;
  allowMedia?: boolean;
  uploading?: boolean;
}>();
const emit = defineEmits<{
  'update:modelValue': [value: string];
  'request-media': [];
  'upload-files': [files: File[]];
}>();

const { t } = useAdminI18n();
const mode = ref<EditorMode>('write');
const isFocusMode = ref(false);
const isDragging = ref(false);
const textarea = ref<HTMLTextAreaElement | null>(null);
let dragCounter = 0;

const characterCount = computed(() => props.modelValue.length);
const lineCount = computed(() => (props.modelValue ? props.modelValue.split('\n').length : 0));

const wordCount = computed(() => {
  const plain = props.modelValue
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[#>*_~\-|]/g, ' ')
    .trim();
  if (!plain) return 0;
  const cjkMatches = plain.match(/[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/g);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const latinWords = plain
    .replace(/[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/g, ' ')
    .split(/\s+/)
    .filter(Boolean).length;
  return cjkCount + latinWords;
});

const readingMinutes = computed(() => Math.max(1, Math.ceil(wordCount.value / 350)));

const previewDocument = computed(() => {
  const content = props.modelValue.trim()
    ? (marked.parse(props.modelValue, { async: false, breaks: true, gfm: true }) as string)
    : `<p class="empty">${t('editor.previewEmpty')}</p>`;
  return `<!doctype html><html><head><meta charset="utf-8"><base target="_blank"><style>
    :root{color:#24303c;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;font-size:15px;line-height:1.8}
    *{box-sizing:border-box}
    body{margin:0;padding:22px 26px 36px;overflow-wrap:anywhere;word-break:break-word}
    h1,h2,h3,h4{margin:1.35em 0 .55em;color:#141d26;font-weight:700;line-height:1.35;letter-spacing:-0.01em}
    h1:first-child,h2:first-child,h3:first-child,p:first-child{margin-top:0}
    h1{font-size:1.75em;padding-bottom:.3em;border-bottom:1px solid #e6eaef}
    h2{font-size:1.4em}
    h3{font-size:1.18em}
    p,ul,ol,blockquote,pre,table{margin:.85em 0}
    ul,ol{padding-left:1.5em}
    li{margin:.3em 0}
    a{color:#2271b1;text-decoration:underline;text-underline-offset:2px}
    hr{margin:1.6em 0;border:0;border-top:1px solid #e2e7ec}
    img{display:block;max-width:100%;height:auto;margin:1.1em auto;border-radius:6px;outline:1px solid rgba(0,0,0,.08);outline-offset:-1px}
    blockquote{padding:.55em 1.05em;border-left:3px solid #2271b1;border-radius:0 6px 6px 0;background:#f5f8fb;color:#4a5866}
    blockquote>p{margin:.3em 0}
    code{padding:.15em .4em;border-radius:4px;background:#eef2f6;color:#1f2d3d;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.88em}
    pre{overflow:auto;padding:15px 18px;border-radius:8px;background:#18212b;color:#eef3f8;line-height:1.65}
    pre code{padding:0;background:transparent;color:inherit;font-size:.88em}
    table{width:100%;border-collapse:collapse;font-size:.92em}
    th,td{padding:8px 11px;border:1px solid #dce2e8;text-align:left}
    th{background:#f5f7fa;font-weight:600;color:#18212b}
    .empty{margin-top:3rem;color:#8a95a1;text-align:center;font-size:14px}
  </style></head><body>${content}</body></html>`;
});

function updateValue(value: string) {
  emit('update:modelValue', value);
}

async function ensureWriteVisible() {
  if (mode.value === 'preview') {
    mode.value = 'write';
    await nextTick();
  }
}

async function wrapSelection(prefix: string, suffix = '', fallback = '') {
  await ensureWriteVisible();
  const element = textarea.value;
  if (!element) return;
  const start = element.selectionStart;
  const end = element.selectionEnd;
  const selected = props.modelValue.slice(start, end) || fallback;
  const value = `${props.modelValue.slice(0, start)}${prefix}${selected}${suffix}${props.modelValue.slice(end)}`;
  updateValue(value);
  await nextTick();
  const selectionStart = start + prefix.length;
  element.focus();
  element.setSelectionRange(selectionStart, selectionStart + selected.length);
}

async function insertBlock(snippet: string, cursorOffset?: number) {
  await ensureWriteVisible();
  const element = textarea.value;
  if (!element) return;
  const start = element.selectionStart;
  const end = element.selectionEnd;
  const before = props.modelValue.slice(0, start);
  const after = props.modelValue.slice(end);
  const leading = before && !before.endsWith('\n\n') ? (before.endsWith('\n') ? '\n' : '\n\n') : '';
  const trailing = after && !after.startsWith('\n') ? '\n\n' : '';
  const value = `${before}${leading}${snippet}${trailing}${after}`;
  updateValue(value);
  await nextTick();
  const caret = before.length + leading.length + (cursorOffset ?? snippet.length);
  element.focus();
  element.setSelectionRange(caret, caret);
}

async function insertCodeBlock() {
  await ensureWriteVisible();
  const element = textarea.value;
  if (!element) return;
  const start = element.selectionStart;
  const end = element.selectionEnd;
  const selected = props.modelValue.slice(start, end) || 'code';
  const snippet = `\`\`\`\n${selected}\n\`\`\``;
  const before = props.modelValue.slice(0, start);
  const after = props.modelValue.slice(end);
  const leading = before && !before.endsWith('\n') ? '\n\n' : '';
  const trailing = after && !after.startsWith('\n') ? '\n\n' : '';
  updateValue(`${before}${leading}${snippet}${trailing}${after}`);
  await nextTick();
  const codeStart = before.length + leading.length + 4;
  element.focus();
  element.setSelectionRange(codeStart, codeStart + selected.length);
}

function insertTable() {
  insertBlock('| 列 1 | 列 2 | 列 3 |\n| --- | --- | --- |\n| 内容 | 内容 | 内容 |', 2);
}

function insertDivider() {
  insertBlock('---');
}

function insertText(value: string) {
  wrapSelection(value);
}

async function handleTab(event: KeyboardEvent) {
  const element = textarea.value;
  if (!element) return;
  const start = element.selectionStart;
  const end = element.selectionEnd;

  if (event.shiftKey) {
    const lineStart = props.modelValue.lastIndexOf('\n', start - 1) + 1;
    const line = props.modelValue.slice(lineStart, end);
    if (line.startsWith('  ')) {
      updateValue(`${props.modelValue.slice(0, lineStart)}${props.modelValue.slice(lineStart + 2)}`);
      await nextTick();
      element.focus();
      element.setSelectionRange(Math.max(lineStart, start - 2), Math.max(lineStart, end - 2));
    }
    return;
  }

  wrapSelection('  ');
}

async function handleEnter(event: KeyboardEvent) {
  const element = textarea.value;
  if (!element || event.shiftKey || event.metaKey || event.ctrlKey) return;
  const start = element.selectionStart;
  const end = element.selectionEnd;
  if (start !== end) return;

  const lineStart = props.modelValue.lastIndexOf('\n', start - 1) + 1;
  const currentLine = props.modelValue.slice(lineStart, start);

  const orderedMatch = currentLine.match(/^(\s*)(\d+)\.\s(.*)$/);
  if (orderedMatch) {
    event.preventDefault();
    const [, indent, num, body] = orderedMatch;
    if (!body.trim()) {
      updateValue(`${props.modelValue.slice(0, lineStart)}${props.modelValue.slice(end)}`);
      await nextTick();
      element.setSelectionRange(lineStart, lineStart);
      return;
    }
    const insertion = `\n${indent}${Number(num) + 1}. `;
    updateValue(`${props.modelValue.slice(0, start)}${insertion}${props.modelValue.slice(end)}`);
    await nextTick();
    const nextPos = start + insertion.length;
    element.setSelectionRange(nextPos, nextPos);
    return;
  }

  const unorderedMatch = currentLine.match(/^(\s*)([-*+]|\>)\s(.*)$/);
  if (unorderedMatch) {
    event.preventDefault();
    const [, indent, marker, body] = unorderedMatch;
    if (!body.trim()) {
      updateValue(`${props.modelValue.slice(0, lineStart)}${props.modelValue.slice(end)}`);
      await nextTick();
      element.setSelectionRange(lineStart, lineStart);
      return;
    }
    const insertion = `\n${indent}${marker} `;
    updateValue(`${props.modelValue.slice(0, start)}${insertion}${props.modelValue.slice(end)}`);
    await nextTick();
    const nextPos = start + insertion.length;
    element.setSelectionRange(nextPos, nextPos);
  }
}

function handleKeydown(event: KeyboardEvent) {
  if ((event.metaKey || event.ctrlKey) && !event.altKey) {
    const key = event.key.toLowerCase();
    if (key === 'b') {
      event.preventDefault();
      wrapSelection('**', '**', t('editor.selection'));
      return;
    }
    if (key === 'i') {
      event.preventDefault();
      wrapSelection('_', '_', t('editor.selection'));
      return;
    }
    if (key === 'k') {
      event.preventDefault();
      wrapSelection('[', '](https://)', t('editor.linkText'));
      return;
    }
    if (key === 'e') {
      event.preventDefault();
      wrapSelection('`', '`', t('editor.selection'));
      return;
    }
  }

  if (event.key === 'Tab') {
    event.preventDefault();
    handleTab(event);
    return;
  }

  if (event.key === 'Enter') {
    handleEnter(event);
  }
}

function extractImageFiles(fileList: FileList | null | undefined): File[] {
  if (!fileList?.length) return [];
  return Array.from(fileList).filter((file) => file.type.startsWith('image/'));
}

function handlePaste(event: ClipboardEvent) {
  if (!props.allowMedia) return;
  const files = extractImageFiles(event.clipboardData?.files);
  if (!files.length) return;
  event.preventDefault();
  emit('upload-files', files);
}

function handleDragEnter(event: DragEvent) {
  if (!props.allowMedia) return;
  if (!event.dataTransfer?.types?.includes('Files')) return;
  dragCounter += 1;
  isDragging.value = true;
}

function handleDragOver(event: DragEvent) {
  if (!props.allowMedia) return;
  if (!event.dataTransfer?.types?.includes('Files')) return;
  event.preventDefault();
}

function handleDragLeave() {
  if (!props.allowMedia) return;
  dragCounter = Math.max(0, dragCounter - 1);
  if (dragCounter === 0) isDragging.value = false;
}

function handleDrop(event: DragEvent) {
  if (!props.allowMedia) return;
  dragCounter = 0;
  isDragging.value = false;
  const files = extractImageFiles(event.dataTransfer?.files);
  if (!files.length) return;
  event.preventDefault();
  emit('upload-files', files);
}

function toggleFocusMode() {
  isFocusMode.value = !isFocusMode.value;
}

function handleGlobalKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && isFocusMode.value) {
    isFocusMode.value = false;
  }
}

let narrowQuery: MediaQueryList | null = null;

function handleViewportChange(event?: MediaQueryListEvent | MediaQueryList) {
  const isNarrow = event ? event.matches : Boolean(narrowQuery?.matches);
  if (isNarrow && mode.value === 'split') {
    mode.value = 'write';
  }
}

watch(isFocusMode, (active) => {
  document.body.classList.toggle('admin-editor-focus-lock', active);
});

onMounted(() => {
  window.addEventListener('keydown', handleGlobalKeydown);
  if (typeof window.matchMedia === 'function') {
    narrowQuery = window.matchMedia('(max-width: 960px)');
    handleViewportChange(narrowQuery);
    narrowQuery.addEventListener?.('change', handleViewportChange);
  }
});

onBeforeUnmount(() => {
  window.removeEventListener('keydown', handleGlobalKeydown);
  narrowQuery?.removeEventListener?.('change', handleViewportChange);
  document.body.classList.remove('admin-editor-focus-lock');
});

defineExpose({ insertText, toggleFocusMode });
</script>

<template>
  <div
    class="markdown-editor"
    :class="{
      'is-split': mode === 'split',
      'is-focus': isFocusMode,
      'is-dragging': isDragging,
    }"
    @dragenter="handleDragEnter"
    @dragover="handleDragOver"
    @dragleave="handleDragLeave"
    @drop="handleDrop"
  >
    <div class="markdown-editor-header">
      <div class="markdown-toolbar" :aria-label="t('editor.formatting')">
        <NTooltip trigger="hover">
          <template #trigger>
            <NButton quaternary circle :aria-label="t('editor.heading')" @click="wrapSelection('## ', '', t('editor.headingText'))">
              <template #icon><NIcon><Heading2 /></NIcon></template>
            </NButton>
          </template>
          {{ t('editor.heading') }}
        </NTooltip>
        <NTooltip trigger="hover">
          <template #trigger>
            <NButton quaternary circle :aria-label="t('editor.heading3')" @click="wrapSelection('### ', '', t('editor.headingText'))">
              <template #icon><NIcon><Heading3 /></NIcon></template>
            </NButton>
          </template>
          {{ t('editor.heading3') }}
        </NTooltip>
        <span class="markdown-toolbar-divider" aria-hidden="true"></span>
        <NTooltip trigger="hover">
          <template #trigger>
            <NButton quaternary circle :aria-label="t('editor.bold')" @click="wrapSelection('**', '**', t('editor.selection'))">
              <template #icon><NIcon><Bold /></NIcon></template>
            </NButton>
          </template>
          {{ t('editor.bold') }}
        </NTooltip>
        <NTooltip trigger="hover">
          <template #trigger>
            <NButton quaternary circle :aria-label="t('editor.italic')" @click="wrapSelection('_', '_', t('editor.selection'))">
              <template #icon><NIcon><Italic /></NIcon></template>
            </NButton>
          </template>
          {{ t('editor.italic') }}
        </NTooltip>
        <NTooltip trigger="hover">
          <template #trigger>
            <NButton quaternary circle :aria-label="t('editor.strikethrough')" @click="wrapSelection('~~', '~~', t('editor.selection'))">
              <template #icon><NIcon><Strikethrough /></NIcon></template>
            </NButton>
          </template>
          {{ t('editor.strikethrough') }}
        </NTooltip>
        <span class="markdown-toolbar-divider" aria-hidden="true"></span>
        <NTooltip trigger="hover">
          <template #trigger>
            <NButton quaternary circle :aria-label="t('editor.quote')" @click="wrapSelection('> ', '', t('editor.selection'))">
              <template #icon><NIcon><Quote /></NIcon></template>
            </NButton>
          </template>
          {{ t('editor.quote') }}
        </NTooltip>
        <NTooltip trigger="hover">
          <template #trigger>
            <NButton quaternary circle :aria-label="t('editor.bulletList')" @click="wrapSelection('- ', '', t('editor.selection'))">
              <template #icon><NIcon><List /></NIcon></template>
            </NButton>
          </template>
          {{ t('editor.bulletList') }}
        </NTooltip>
        <NTooltip trigger="hover">
          <template #trigger>
            <NButton quaternary circle :aria-label="t('editor.numberedList')" @click="wrapSelection('1. ', '', t('editor.selection'))">
              <template #icon><NIcon><ListOrdered /></NIcon></template>
            </NButton>
          </template>
          {{ t('editor.numberedList') }}
        </NTooltip>
        <span class="markdown-toolbar-divider" aria-hidden="true"></span>
        <NTooltip trigger="hover">
          <template #trigger>
            <NButton quaternary circle :aria-label="t('editor.link')" @click="wrapSelection('[', '](https://)', t('editor.linkText'))">
              <template #icon><NIcon><LinkIcon /></NIcon></template>
            </NButton>
          </template>
          {{ t('editor.link') }}
        </NTooltip>
        <NTooltip trigger="hover">
          <template #trigger>
            <NButton quaternary circle :aria-label="t('editor.code')" @click="wrapSelection('`', '`', t('editor.selection'))">
              <template #icon><NIcon><Code /></NIcon></template>
            </NButton>
          </template>
          {{ t('editor.code') }}
        </NTooltip>
        <NTooltip trigger="hover">
          <template #trigger>
            <NButton quaternary circle :aria-label="t('editor.codeBlock')" @click="insertCodeBlock">
              <template #icon><NIcon><Code2 /></NIcon></template>
            </NButton>
          </template>
          {{ t('editor.codeBlock') }}
        </NTooltip>
        <NTooltip trigger="hover">
          <template #trigger>
            <NButton quaternary circle :aria-label="t('editor.table')" @click="insertTable">
              <template #icon><NIcon><Table2 /></NIcon></template>
            </NButton>
          </template>
          {{ t('editor.table') }}
        </NTooltip>
        <NTooltip trigger="hover">
          <template #trigger>
            <NButton quaternary circle :aria-label="t('editor.divider')" @click="insertDivider">
              <template #icon><NIcon><Minus /></NIcon></template>
            </NButton>
          </template>
          {{ t('editor.divider') }}
        </NTooltip>
        <NTooltip v-if="allowMedia" trigger="hover">
          <template #trigger>
            <NButton quaternary circle :aria-label="t('editor.media')" @click="emit('request-media')">
              <template #icon><NIcon><ImageIcon /></NIcon></template>
            </NButton>
          </template>
          {{ t('editor.media') }}
        </NTooltip>
      </div>

      <div class="markdown-header-controls">
        <NRadioGroup v-model:value="mode" size="small" class="markdown-mode">
          <NRadioButton value="write">
            <span class="markdown-mode-label"><NIcon :size="13"><PenLine /></NIcon>{{ t('editor.write') }}</span>
          </NRadioButton>
          <NRadioButton value="split" class="markdown-mode-split">
            <span class="markdown-mode-label"><NIcon :size="13"><Columns2 /></NIcon>{{ t('editor.split') }}</span>
          </NRadioButton>
          <NRadioButton value="preview">
            <span class="markdown-mode-label"><NIcon :size="13"><Eye /></NIcon>{{ t('editor.preview') }}</span>
          </NRadioButton>
        </NRadioGroup>

        <NTooltip trigger="hover">
          <template #trigger>
            <NButton
              quaternary
              circle
              class="markdown-focus-button"
              :aria-label="isFocusMode ? t('editor.exitFocusMode') : t('editor.focusMode')"
              @click="toggleFocusMode"
            >
              <template #icon>
                <NIcon>
                  <Minimize2 v-if="isFocusMode" />
                  <Maximize2 v-else />
                </NIcon>
              </template>
            </NButton>
          </template>
          {{ isFocusMode ? t('editor.exitFocusMode') : t('editor.focusMode') }}
        </NTooltip>
      </div>
    </div>

    <div class="markdown-editor-body">
      <textarea
        v-show="mode !== 'preview'"
        ref="textarea"
        class="markdown-textarea"
        :value="modelValue"
        :placeholder="placeholder"
        :aria-label="t('editor.content')"
        @input="updateValue(($event.target as HTMLTextAreaElement).value)"
        @keydown="handleKeydown"
        @paste="handlePaste"
      ></textarea>
      <iframe
        v-if="mode !== 'write'"
        class="markdown-preview"
        sandbox=""
        :title="t('editor.preview')"
        :srcdoc="previewDocument"
      ></iframe>

      <div v-if="isDragging || uploading" class="markdown-upload-overlay">
        <NSpin v-if="uploading" size="small" />
        <NIcon v-else :size="24"><ImageIcon /></NIcon>
        <span>{{ uploading ? t('editor.uploading') : t('editor.dropImageHint') }}</span>
      </div>
    </div>

    <div class="markdown-editor-status">
      <span class="markdown-status-hint">{{ t('editor.shortcutHint') }}</span>
      <div class="markdown-status-metrics">
        <span>{{ t('editor.words').replace('{count}', String(wordCount)) }}</span>
        <span>{{ t('editor.readingTime').replace('{minutes}', String(readingMinutes)) }}</span>
        <span>{{ t('editor.characters').replace('{count}', String(characterCount)) }}</span>
        <span>{{ t('editor.lines').replace('{count}', String(lineCount)) }}</span>
      </div>
    </div>
  </div>
</template>
