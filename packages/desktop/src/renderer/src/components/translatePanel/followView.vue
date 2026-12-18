<template>
  <div class="follow-view">
    <div
      v-if="translatePrefetch && followProgress.total > 0"
      class="follow-toolbar"
    >
      <span class="follow-progress">
        {{ t('translatePanel.progress', { done: followProgress.done, total: followProgress.total }) }}
      </span>
      <icon-tooltip :content="pauseLabel">
        <button
          class="plain-button toolbar-icon"
          type="button"
          :aria-label="pauseLabel"
          :aria-pressed="prefetchPaused"
          @click="translateStore.setPrefetchPaused(!prefetchPaused)"
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.6"
            aria-hidden="true"
          >
            <path
              v-if="prefetchPaused"
              d="M8 5v14l11-7z"
            />
            <path
              v-else
              d="M9 5v14M15 5v14"
            />
          </svg>
        </button>
      </icon-tooltip>
    </div>
    <div
      v-if="error"
      class="panel-error follow-error"
      role="alert"
    >
      <p>{{ failureText(error) }}</p>
      <div class="error-actions">
        <button
          class="panel-button"
          type="button"
          @click="translator.retry()"
        >
          {{ t('translatePanel.retry') }}
        </button>
      </div>
    </div>
    <div
      ref="scrollRef"
      class="follow-scroll"
    >
      <p
        v-if="items.length === 0"
        class="panel-hint"
      >
        {{ t('translatePanel.followHint') }}
      </p>
      <div
        ref="listRef"
        class="follow-list"
      >
        <div
          v-for="item in items"
          :key="item.id"
          class="follow-item"
          :class="[`kind-${item.kind}`, stateClass(item), { reading: item.id === readingId }]"
          :style="{ '--level': item.level }"
          :data-level="item.level"
          @click="scrollEditorTo(item)"
          @mouseenter="translator.setHover(item)"
          @mouseleave="translator.setHover(null)"
        >
          {{ displayText(item) }}
        </div>
      </div>
    </div>
    <teleport to="body">
      <div
        v-if="hoverRect"
        class="translate-source-outline"
        :style="{
          top: `${hoverRect.top}px`,
          left: `${hoverRect.left}px`,
          width: `${hoverRect.width}px`,
          height: `${hoverRect.height}px`
        }"
      />
    </teleport>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { storeToRefs } from 'pinia'
import { useI18n } from 'vue-i18n'
import { usePreferencesStore } from '@/store/preferences'
import { translationMemory, useTranslateStore } from '@/store/translate'
import { renderedTranslateView, sourceTranslateView } from '@/util/translateEditorViews'
import IconTooltip from '@/components/iconTooltip/index.vue'
import { FollowTranslator, type FollowItem } from './followTranslator'
import { useFailureText } from './useFailureText'

const { t } = useI18n()
const failureText = useFailureText()
const preferencesStore = usePreferencesStore()
const translateStore = useTranslateStore()
const { translateEngine, translateSourceLanguage, translateTargetLanguage, translatePrefetch } =
  storeToRefs(preferencesStore)
const { followProgress, prefetchPaused, localStatus } = storeToRefs(translateStore)

const translator = new FollowTranslator({
  settings: translateStore.currentSettings,
  backgroundEnabled: () => translatePrefetch.value && !prefetchPaused.value,
  progress: translateStore.setFollowProgress
})
const { items, readingId, error, hoverRect, streaming, failed } = translator

const scrollRef = ref<HTMLElement | null>(null)
const listRef = ref<HTMLElement | null>(null)

const pauseLabel = computed(() =>
  t(prefetchPaused.value ? 'translatePanel.resumePrefetch' : 'translatePanel.pausePrefetch')
)

const displayText = (item: FollowItem): string =>
  translationMemory.get(item.key) ?? streaming.get(item.key) ?? item.text

const stateClass = (item: FollowItem): string => {
  if (translationMemory.has(item.key)) return 'is-done'
  if (streaming.has(item.key)) return 'is-streaming'
  return failed.has(item.key) ? 'is-failed' : 'is-pending'
}

// Selecting translated text to copy it must not also scroll the editor.
const scrollEditorTo = (item: FollowItem): void => {
  const selection = window.getSelection()
  if (selection && !selection.isCollapsed && scrollRef.value?.contains(selection.anchorNode)) return
  translator.scrollEditorTo(item)
}

watch(
  [renderedTranslateView, sourceTranslateView],
  ([rendered, source]) => translator.attachEditor(rendered, source),
  { immediate: true }
)
watch([translateEngine, translateSourceLanguage, translateTargetLanguage], () => translator.settingsChanged())
watch([translatePrefetch, prefetchPaused], () => translator.backgroundChanged())
watch(items, () => translator.itemsRendered(), { flush: 'post' })
// The status poll noticed the local engine came back: resume where scheduling stopped.
watch(localStatus, (status) => {
  if (translator.isEngineDown && translateEngine.value === 'local' && status?.available && status.modelReady !== false) {
    translator.retry()
  }
})

onMounted(() => {
  if (scrollRef.value && listRef.value) translator.attachPanel(scrollRef.value, listRef.value)
})

onBeforeUnmount(() => {
  translator.dispose()
})
</script>

<style scoped>
.follow-view {
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.follow-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 12px;
  border-bottom: 1px solid var(--itemBgColor);
  font-size: 12px;
  color: var(--sideBarColor);
}
.follow-progress {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.toolbar-icon {
  flex: none;
  width: 24px;
  height: 24px;
  border-radius: 4px;
  color: var(--sideBarIconColor);
}
.toolbar-icon:hover {
  background: var(--sideBarItemHoverBgColor);
}
.toolbar-icon svg {
  width: 14px;
  height: 14px;
}
.follow-error {
  margin: 8px 12px 0;
}
.error-actions {
  display: flex;
  gap: 8px;
  margin-top: 8px;
}
/* Positioned so item offsetTop is measured in this element's scroll coordinates. */
.follow-scroll {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-anchor: none;
  padding: 12px 14px 0;
}
/* Room below the last item so it can still reach the reading line. */
.follow-list {
  padding-bottom: 60vh;
}
.follow-item {
  margin: 0 -6px 10px;
  padding: 2px 6px;
  border-radius: 4px;
  color: var(--editorColor);
  font-size: 14px;
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  cursor: pointer;
  transition: color 120ms ease;
}
.follow-item:hover {
  background: var(--floatHoverColor);
}
.follow-item.reading {
  box-shadow: inset 2px 0 0 var(--themeColor);
  background: var(--themeColor10);
}
.follow-item.is-pending,
.follow-item.is-failed {
  color: var(--editorColor40);
}
.follow-item.is-failed {
  text-decoration: underline dotted var(--deleteColor);
}
.follow-item.kind-heading {
  margin-top: 6px;
  color: var(--headingColor, var(--editorColor));
  font-weight: 600;
  line-height: 1.35;
}
.follow-item.kind-heading.is-pending {
  color: var(--editorColor40);
}
.follow-item.kind-heading[data-level='1'] {
  font-size: 1.5em;
}
.follow-item.kind-heading[data-level='2'] {
  font-size: 1.3em;
}
.follow-item.kind-heading[data-level='3'] {
  font-size: 1.15em;
}
.follow-item.kind-heading[data-level='4'] {
  font-size: 1.05em;
}
.follow-item.kind-listItem {
  padding-left: calc(6px + var(--level) * 14px);
}
.follow-item.kind-listItem::before {
  content: '\2022';
  display: inline-block;
  width: 14px;
  margin-left: -14px;
  color: var(--editorColor40);
}
.follow-item.kind-quote {
  border-left: 3px solid var(--editorColor10);
  border-radius: 0 4px 4px 0;
  padding-left: 10px;
}
.follow-item.kind-tableRow {
  font-size: 13px;
  border-bottom: 1px solid var(--tableBorderColor);
  border-radius: 0;
  margin-bottom: 4px;
}
@media (prefers-reduced-motion: reduce) {
  .follow-item {
    transition: none;
  }
}
</style>

<style>
.translate-source-outline {
  position: fixed;
  z-index: 4;
  pointer-events: none;
  border-radius: 4px;
  background: var(--themeColor10);
  box-shadow: 0 0 0 1px var(--themeColor40);
}
</style>
