<template>
  <aside
    ref="panelRef"
    class="translate-panel"
    :class="{ 'is-resizing': resizing }"
    :style="{ '--translate-panel-width': `${width}px` }"
    :aria-label="t('translatePanel.title')"
  >
    <div
      class="translate-resizer"
      role="separator"
      tabindex="0"
      :aria-label="t('translatePanel.resize')"
      aria-orientation="vertical"
      :aria-valuemin="MIN_WIDTH"
      :aria-valuemax="maximumWidth"
      :aria-valuenow="width"
      @pointerdown.prevent="startResize"
      @pointermove="resize"
      @pointerup="finishResize"
      @pointercancel="finishResize"
      @lostpointercapture="finishResize"
      @keydown="resizeWithKeyboard"
    />
    <panel-header />
    <selection-view
      v-if="translateMode === 'selection'"
      class="translate-body"
    />
    <follow-view
      v-else
      class="translate-body"
    />
  </aside>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { storeToRefs } from 'pinia'
import { useI18n } from 'vue-i18n'
import { useLayoutStore } from '@/store/layout'
import { usePreferencesStore } from '@/store/preferences'
import { useTranslateStore } from '@/store/translate'
import { MIN_EDITOR_WIDTH } from '@/util/editorLayout'
import PanelHeader from './panelHeader.vue'
import SelectionView from './selectionView.vue'
import FollowView from './followView.vue'

const MIN_WIDTH = 240
const MAX_WIDTH = 720
const KEYBOARD_STEP = 10
// Re-check an unavailable local engine this often while the panel is open, in ms.
const STATUS_RETRY_MS = 30000
// Keyboard resizing persists once the keys stop, in ms.
const PERSIST_DELAY_MS = 400

const { t } = useI18n()
const preferencesStore = usePreferencesStore()
const layoutStore = useLayoutStore()
const translateStore = useTranslateStore()
const {
  translateMode,
  translateEngine,
  translateLocalModel,
  translateLocalEndpoint,
  translatePanelWidth
} = storeToRefs(preferencesStore)
const { showToc, outlineWidth } = storeToRefs(layoutStore)

const panelRef = ref<HTMLElement | null>(null)
const containerWidth = ref(window.innerWidth)
// Width while dragging; preferences are written once when the drag ends.
const draftWidth = ref<number | null>(null)
const resizing = ref(false)
let dragStart: { x: number; width: number } | undefined
let observer: ResizeObserver | undefined
let statusTimer: ReturnType<typeof setInterval> | undefined
let persistTimer: ReturnType<typeof setTimeout> | undefined

// Leaves the editor its minimum width next to a docked outline.
const maximumWidth = computed(() => {
  const outline = showToc.value ? outlineWidth.value : 0
  return Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, containerWidth.value - MIN_EDITOR_WIDTH - outline))
})
const clampWidth = (value: number): number => Math.round(Math.max(MIN_WIDTH, Math.min(maximumWidth.value, value)))
const width = computed(() => clampWidth(draftWidth.value ?? (translatePanelWidth.value || MIN_WIDTH)))

const persistWidth = (): void => {
  clearTimeout(persistTimer)
  if (draftWidth.value === null) return
  const value = draftWidth.value
  draftWidth.value = null
  if (value !== translatePanelWidth.value) {
    preferencesStore.SET_SINGLE_PREFERENCE({ type: 'translatePanelWidth', value })
  }
}

const startResize = (event: PointerEvent): void => {
  if (event.button !== 0 || !event.isPrimary) return
  dragStart = { x: event.clientX, width: width.value }
  resizing.value = true
  ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
}
// The panel is docked on the right, so dragging left widens it.
const resize = (event: PointerEvent): void => {
  if (!dragStart) return
  draftWidth.value = clampWidth(dragStart.width + dragStart.x - event.clientX)
}
const finishResize = (): void => {
  if (!dragStart) return
  dragStart = undefined
  resizing.value = false
  persistWidth()
}
const resizeWithKeyboard = (event: KeyboardEvent): void => {
  let next: number
  if (event.key === 'ArrowLeft') next = width.value + KEYBOARD_STEP
  else if (event.key === 'ArrowRight') next = width.value - KEYBOARD_STEP
  else if (event.key === 'Home') next = MIN_WIDTH
  else if (event.key === 'End') next = maximumWidth.value
  else return
  event.preventDefault()
  draftWidth.value = clampWidth(next)
  clearTimeout(persistTimer)
  persistTimer = setTimeout(persistWidth, PERSIST_DELAY_MS)
}

const refreshLocalStatus = (): void => {
  if (translateEngine.value === 'local') void translateStore.refreshLocalStatus()
}
watch([translateEngine, translateLocalModel, translateLocalEndpoint], refreshLocalStatus)

onMounted(() => {
  refreshLocalStatus()
  statusTimer = setInterval(() => {
    const status = translateStore.localStatus
    if (status && (!status.available || status.modelReady === false)) refreshLocalStatus()
  }, STATUS_RETRY_MS)
  const container = panelRef.value?.parentElement
  if (!container) return
  containerWidth.value = container.clientWidth
  observer = new ResizeObserver(() => {
    containerWidth.value = container.clientWidth
  })
  observer.observe(container)
})

onBeforeUnmount(() => {
  observer?.disconnect()
  clearInterval(statusTimer)
  persistWidth()
})
</script>

<style scoped>
.translate-panel {
  position: relative;
  order: 2;
  display: flex;
  flex-direction: column;
  flex: 0 0 var(--translate-panel-width);
  width: var(--translate-panel-width);
  height: 100%;
  min-height: 0;
  box-sizing: border-box;
  border-left: 1px solid var(--itemBgColor);
  background: var(--editorBgColor);
  color: var(--sideBarColor);
}
.translate-body {
  flex: 1;
  min-height: 0;
}
.translate-resizer {
  position: absolute;
  inset: 0 auto 0 0;
  z-index: 2;
  box-sizing: border-box;
  width: 3px;
  cursor: col-resize;
  touch-action: none;
  -webkit-app-region: no-drag;
}
.translate-resizer:hover,
.translate-resizer:focus-visible,
.is-resizing .translate-resizer {
  border-left: 2px solid var(--iconColor);
}
</style>

<style>
/* Shared by the selection and follow views. */
.translate-panel .panel-hint {
  margin: 16px 0;
  color: var(--editorColor50);
  font-size: 13px;
  line-height: 1.5;
}
.translate-panel .panel-note {
  margin: 6px 0 0;
  color: var(--editorColor50);
  font-size: 12px;
}
.translate-panel .panel-error {
  padding: 8px 10px;
  border-left: 3px solid var(--deleteColor);
  border-radius: 0 6px 6px 0;
  background: var(--inputBgColor);
  color: var(--editorColor);
  font-size: 12px;
  line-height: 1.5;
}
.translate-panel .panel-error p {
  margin: 0;
  overflow-wrap: anywhere;
}
.translate-panel .panel-button {
  height: 24px;
  padding: 0 10px;
  border: var(--buttonBorder);
  border-radius: 4px;
  background: var(--buttonBgColor);
  color: var(--buttonFontColor);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.translate-panel .panel-button:hover {
  background: var(--buttonBgColorHover);
  color: var(--buttonFontColorHover);
}
.translate-panel .panel-button:focus-visible {
  outline: 2px solid var(--sideBarTitleColor);
  outline-offset: 1px;
}
.translate-panel .panel-button.primary {
  border: var(--buttonPrimaryBorder);
  background: var(--buttonPrimaryBgColor);
  color: var(--buttonPrimaryFontColor);
}
.translate-panel .panel-button.primary:hover {
  background: var(--buttonPrimaryBgColorHover);
  color: var(--buttonPrimaryFontColorHover);
}
</style>
