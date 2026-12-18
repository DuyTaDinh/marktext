<template>
  <div class="selection-view">
    <p
      v-if="!selection.source"
      class="panel-hint"
    >
      {{ t('translatePanel.selectionHint') }}
    </p>
    <template v-else>
      <section class="source-block">
        <button
          class="plain-button source-toggle"
          type="button"
          :aria-expanded="sourceExpanded"
          aria-controls="translate-selection-source"
          @click="sourceExpanded = !sourceExpanded"
        >
          <svg
            :class="{ expanded: sourceExpanded }"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.6"
            aria-hidden="true"
          >
            <path d="m9 6 6 6-6 6" />
          </svg>
          <span>{{ t('translatePanel.fromSelection') }}</span>
        </button>
        <p
          id="translate-selection-source"
          class="source-text"
          :class="{ collapsed: !sourceExpanded }"
        >
          {{ selection.source }}
        </p>
        <p
          v-if="selection.truncated"
          class="panel-note"
        >
          {{ t('translatePanel.truncated', { max: TRANSLATE_MAX_SEGMENT_CHARS }) }}
        </p>
      </section>
      <section
        class="result-block"
        aria-live="polite"
      >
        <p
          v-if="selection.pending && !resultText"
          class="panel-note"
        >
          {{ t('translatePanel.translating') }}
        </p>
        <p
          v-if="resultText"
          class="result-text"
          :class="{ streaming: selection.pending }"
        >
          {{ resultText }}
        </p>
        <div
          v-if="selection.error"
          class="panel-error"
          role="alert"
        >
          <p>{{ failureText(selection.error) }}</p>
          <div class="error-actions">
            <button
              v-if="selection.error.code === 'engine-unavailable' && selection.error.engine === 'local'"
              class="panel-button primary"
              type="button"
              @click="retry('google')"
            >
              {{ t('translatePanel.useGoogleOnce') }}
            </button>
            <button
              class="panel-button"
              type="button"
              @click="retry()"
            >
              {{ t('translatePanel.retry') }}
            </button>
          </div>
        </div>
        <div
          v-if="selection.translation && !selection.pending"
          class="result-actions"
        >
          <button
            class="panel-button"
            type="button"
            @click="copyTranslation"
          >
            {{ copied ? t('translatePanel.copied') : t('translatePanel.copy') }}
          </button>
        </div>
      </section>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { storeToRefs } from 'pinia'
import { useI18n } from 'vue-i18n'
import { TRANSLATE_MAX_SEGMENT_CHARS, type TranslateEngine } from '@shared/types/translate'
import { useEditorStore } from '@/store/editor'
import { usePreferencesStore } from '@/store/preferences'
import { useTranslateStore } from '@/store/translate'
import { useFailureText } from './useFailureText'

// Quiet time after the selection stops changing before it is sent, in ms.
const SELECTION_DEBOUNCE_MS = 350
const COPIED_FEEDBACK_MS = 1500

const { t } = useI18n()
const failureText = useFailureText()
const editorStore = useEditorStore()
const preferencesStore = usePreferencesStore()
const translateStore = useTranslateStore()
const { selection } = translateStore
const { selectedText } = storeToRefs(editorStore)
const { translateEngine, translateSourceLanguage, translateTargetLanguage } = storeToRefs(preferencesStore)

const sourceExpanded = ref(false)
const copied = ref(false)
let debounceTimer: ReturnType<typeof setTimeout> | undefined
let copiedTimer: ReturnType<typeof setTimeout> | undefined

const resultText = computed(() => selection.translation || selection.streaming)

// An empty selection keeps the last result on screen, as Edge does.
const scheduleSelection = (text: string): void => {
  clearTimeout(debounceTimer)
  if (!text.trim() || translateStore.isSelectionCurrent(text)) return
  debounceTimer = setTimeout(() => {
    void translateStore.translateSelection(text)
  }, SELECTION_DEBOUNCE_MS)
}

watch(selectedText, scheduleSelection)

watch([translateEngine, translateSourceLanguage, translateTargetLanguage], () => {
  if (selection.source) void translateStore.translateSelection(selection.source)
})

const retry = (engine?: TranslateEngine): void => {
  void translateStore.translateSelection(selection.source, engine)
}

const copyTranslation = async(): Promise<void> => {
  const written = await window.electron.ipcRenderer.invoke('mt::clipboard::write-text', selection.translation)
  if (!written) return
  copied.value = true
  clearTimeout(copiedTimer)
  copiedTimer = setTimeout(() => {
    copied.value = false
  }, COPIED_FEEDBACK_MS)
}

onMounted(() => {
  scheduleSelection(selectedText.value)
})

onBeforeUnmount(() => {
  clearTimeout(debounceTimer)
  clearTimeout(copiedTimer)
  translateStore.cancelSelection()
})
</script>

<style scoped>
.selection-view {
  overflow-y: auto;
  padding: 12px;
}
.source-block {
  padding-bottom: 10px;
  margin-bottom: 12px;
  border-bottom: 1px solid var(--itemBgColor);
}
.source-toggle {
  gap: 4px;
  font-size: 12px;
  color: var(--sideBarColor);
}
.source-toggle svg {
  width: 14px;
  height: 14px;
  transition: transform 120ms ease;
}
.source-toggle svg.expanded {
  transform: rotate(90deg);
}
.source-text {
  margin: 6px 0 0;
  color: var(--editorColor50);
  font-size: 13px;
  line-height: 1.5;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.source-text.collapsed {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
}
.result-text {
  margin: 0;
  color: var(--editorColor);
  font-size: 14px;
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  user-select: text;
}
.result-actions,
.error-actions {
  display: flex;
  gap: 8px;
  margin-top: 10px;
}
@media (prefers-reduced-motion: reduce) {
  .source-toggle svg {
    transition: none;
  }
}
</style>
