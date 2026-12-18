<template>
  <div
    class="editor-with-tabs"
    :style="{ 'max-width': `calc(100vw - ${effectiveSideBarWidth}px)`, '--editor-min-width': `${MIN_EDITOR_WIDTH}px` }"
  >
    <tabs v-show="showTabBar" />
    <div class="container">
      <document-outline />
      <div class="document-body">
        <editor
          :markdown="markdown"
          :cursor="cursor"
          :text-direction="textDirection"
          :platform="platform"
        />
        <source-code
          v-if="sourceCode"
          :markdown="markdown"
          :muya-index-cursor="muyaIndexCursor"
          :text-direction="textDirection"
        />
        <button
          v-if="currentFile"
          class="plain-button translate-toggle"
          :class="{ 'is-open': translatePanelVisible }"
          type="button"
          :title="t('menu.view.toggleTranslationPanel')"
          :aria-label="t('menu.view.toggleTranslationPanel')"
          :aria-pressed="translatePanelVisible"
          @mousedown.prevent
          @click="toggleTranslatePanel"
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.6"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="M4 5h8M8 3v2m2.5 0c-.8 3.6-3.2 6.3-6.5 7.5M6 8.5c1 1.6 2.6 2.9 4.5 3.6" />
            <path d="m12.5 20 3.5-9 3.5 9m-5.8-3h4.6" />
          </svg>
        </button>
      </div>
      <transition name="translate-slide">
        <translate-panel v-if="showTranslatePanel" />
      </transition>
    </div>
    <tab-notifications />
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useEditorStore } from '@/store/editor'
import { useLayoutStore } from '@/store/layout'
import { usePreferencesStore } from '@/store/preferences'
import { MIN_EDITOR_WIDTH } from '@/util/editorLayout'
import { storeToRefs } from 'pinia'
import DocumentOutline from './outline.vue'
import Tabs from './tabs.vue'
import Editor from './editor.vue'
import SourceCode from './sourceCode.vue'
import TabNotifications from './notifications.vue'
import TranslatePanel from '../translatePanel/index.vue'

defineProps<{
  markdown: string
  // Tab cursor payloads cross the store boundary as unknown.
  cursor: unknown
  muyaIndexCursor?: unknown
  sourceCode: boolean
  showTabBar: boolean
  textDirection: string
  platform: string
}>()

const { t } = useI18n()
const preferencesStore = usePreferencesStore()
const { effectiveSideBarWidth } = storeToRefs(useLayoutStore())
const { translatePanelVisible } = storeToRefs(preferencesStore)
const { currentFile } = storeToRefs(useEditorStore())
const showTranslatePanel = computed(() => translatePanelVisible.value && !!currentFile.value)

const toggleTranslatePanel = (): void => {
  preferencesStore.SET_SINGLE_PREFERENCE({
    type: 'translatePanelVisible',
    value: !translatePanelVisible.value
  })
}
</script>

<style scoped>
.editor-with-tabs {
  position: relative;
  height: 100%;
  flex: 1;
  min-width: 0;
  container-type: inline-size;
  display: flex;
  flex-direction: column;

  overflow: hidden;
  background: var(--editorBgColor);
  & > .container {
    display: flex;
    position: relative;
    min-height: 0;
    flex: 1;
    overflow-x: auto;
    overflow-y: hidden;
  }
}
.document-body {
  position: relative;
  flex: 1;
  min-width: var(--editor-min-width);
  container-type: inline-size;
  height: 100%;
  overflow: hidden;
}
.container:has(.is-resizing) {
  cursor: col-resize;
  user-select: none;
}
.translate-toggle {
  position: absolute;
  top: 10px;
  right: 14px;
  z-index: 6;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border-radius: 6px;
  color: var(--sideBarColor);
  opacity: 0.55;
  cursor: pointer;
  transition: opacity 0.15s ease, background-color 0.15s ease, color 0.15s ease;
  & svg {
    width: 18px;
    height: 18px;
  }
  &:hover,
  &:focus-visible {
    opacity: 1;
    background: var(--itemBgColor, rgba(127, 127, 127, 0.12));
  }
  &.is-open {
    opacity: 1;
    color: var(--themeColor);
  }
}
/* Animating flex-basis lets the editor column shrink and grow with the panel. */
.translate-slide-enter-active,
.translate-slide-leave-active {
  overflow: hidden;
  transition:
    flex-basis 0.22s ease,
    width 0.22s ease,
    opacity 0.18s ease;
}
.translate-slide-enter-from,
.translate-slide-leave-to {
  flex-basis: 0 !important;
  width: 0 !important;
  opacity: 0;
}
</style>
