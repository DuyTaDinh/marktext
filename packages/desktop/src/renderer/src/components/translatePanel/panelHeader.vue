<template>
  <header class="translate-header">
    <div class="header-row">
      <span
        class="translate-title"
        :title="t('translatePanel.title')"
      >{{ t('translatePanel.title') }}</span>
      <icon-tooltip
        :content="t('translatePanel.close')"
        placement="left"
      >
        <button
          class="plain-button header-icon"
          type="button"
          :aria-label="t('translatePanel.close')"
          @click="close"
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.6"
            aria-hidden="true"
          >
            <path d="m6 6 12 12M18 6 6 18" />
          </svg>
        </button>
      </icon-tooltip>
    </div>
    <div class="header-row toggles">
      <div
        class="segmented"
        role="group"
        :aria-label="t('translatePanel.modeLabel')"
      >
        <button
          v-for="option in modeOptions"
          :key="option.value"
          class="plain-button segment"
          :class="{ active: mode === option.value }"
          type="button"
          :aria-pressed="mode === option.value"
          @click="setPreference('translateMode', option.value)"
        >
          {{ option.label }}
        </button>
      </div>
      <div
        class="segmented"
        role="group"
        :aria-label="t('translatePanel.engineLabel')"
      >
        <button
          v-for="option in engineOptions"
          :key="option.value"
          class="plain-button segment"
          :class="{ active: engine === option.value }"
          type="button"
          :aria-pressed="engine === option.value"
          @click="setPreference('translateEngine', option.value)"
        >
          {{ option.label }}
        </button>
      </div>
    </div>
    <div
      v-if="engine === 'local' && localStatusText"
      class="engine-status"
      :class="{ ready: localReady }"
      role="status"
    >
      <span
        class="status-dot"
        aria-hidden="true"
      />
      <span class="status-text">{{ localStatusText }}</span>
    </div>
    <div class="header-row languages">
      <select
        class="language-select"
        :value="sourceLanguage"
        :aria-label="t('translatePanel.sourceLanguage')"
        :title="t('translatePanel.sourceLanguage')"
        @change="setPreference('translateSourceLanguage', selectValue($event))"
      >
        <option
          v-for="[code, name] in sourceOptions"
          :key="code"
          :value="code"
        >
          {{ name }}
        </option>
      </select>
      <icon-tooltip :content="t('translatePanel.swapLanguages')">
        <span class="swap-anchor">
          <button
            class="plain-button header-icon"
            type="button"
            :aria-label="t('translatePanel.swapLanguages')"
            :disabled="sourceLanguage === 'auto'"
            @click="swapLanguages"
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.6"
              aria-hidden="true"
            >
              <path d="M4 8h15m-4-4 4 4-4 4M20 16H5m4-4-4 4 4 4" />
            </svg>
          </button>
        </span>
      </icon-tooltip>
      <select
        class="language-select"
        :value="targetLanguage"
        :aria-label="t('translatePanel.targetLanguage')"
        :title="t('translatePanel.targetLanguage')"
        @change="setPreference('translateTargetLanguage', selectValue($event))"
      >
        <option
          v-for="[code, name] in targetOptions"
          :key="code"
          :value="code"
        >
          {{ name }}
        </option>
      </select>
    </div>
  </header>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { storeToRefs } from 'pinia'
import { useI18n } from 'vue-i18n'
import { TRANSLATE_LANGUAGES } from '@shared/types/translate'
import { usePreferencesStore } from '@/store/preferences'
import { useTranslateStore } from '@/store/translate'
import IconTooltip from '@/components/iconTooltip/index.vue'

const { t } = useI18n()
const preferencesStore = usePreferencesStore()
const translateStore = useTranslateStore()
const {
  translateMode: mode,
  translateEngine: engine,
  translateSourceLanguage,
  translateTargetLanguage,
  translateLocalModel
} = storeToRefs(preferencesStore)
const { localStatus } = storeToRefs(translateStore)

const sourceLanguage = computed(() => translateSourceLanguage.value || 'auto')
const targetLanguage = computed(() => translateTargetLanguage.value || 'vi')

const modeOptions = computed(() => [
  { value: 'selection', label: t('translatePanel.modeSelection') },
  { value: 'follow', label: t('translatePanel.modeFollow') }
])
const engineOptions = computed(() => [
  { value: 'local', label: t('translatePanel.engineLocal') },
  { value: 'google', label: t('translatePanel.engineGoogle') }
])

// A code saved by another build may be missing from the list; keep it selectable.
const languageEntries = (current: string, includeAuto: boolean): [string, string][] => {
  const entries = Object.entries(TRANSLATE_LANGUAGES).filter(([code]) => includeAuto || code !== 'auto')
  return entries.some(([code]) => code === current) ? entries : [...entries, [current, current]]
}
const sourceOptions = computed(() => languageEntries(sourceLanguage.value, true))
const targetOptions = computed(() => languageEntries(targetLanguage.value, false))

const localReady = computed(
  () => localStatus.value?.available === true && localStatus.value.modelReady !== false
)
const localStatusText = computed(() => {
  const status = localStatus.value
  if (!status) return ''
  if (!status.available) return t('translatePanel.engineStatusOffline')
  if (status.modelReady === false) {
    return t('translatePanel.errorModelMissing', { model: translateLocalModel.value })
  }
  return t('translatePanel.engineStatusReady', { model: translateLocalModel.value })
})

const setPreference = (type: string, value: string | boolean): void => {
  preferencesStore.SET_SINGLE_PREFERENCE({ type, value })
}
const selectValue = (event: Event): string => (event.target as HTMLSelectElement).value

const swapLanguages = (): void => {
  const source = sourceLanguage.value
  if (source === 'auto') return
  setPreference('translateSourceLanguage', targetLanguage.value)
  setPreference('translateTargetLanguage', source)
}

const close = (): void => {
  setPreference('translatePanelVisible', false)
}
</script>

<style scoped>
.translate-header {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 8px 12px 10px;
  border-bottom: 1px solid var(--itemBgColor);
  font-size: 12px;
}
.header-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.translate-title {
  flex: 1;
  min-width: 0;
  font-size: 13px;
  color: var(--sideBarTitleColor);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.header-icon {
  flex: none;
  width: 26px;
  height: 26px;
  border-radius: 4px;
  color: var(--sideBarIconColor);
}
.header-icon:hover:not(:disabled) {
  background: var(--sideBarItemHoverBgColor);
}
.header-icon:disabled {
  opacity: 0.4;
  cursor: default;
}
.header-icon svg {
  width: 16px;
  height: 16px;
}
.swap-anchor {
  display: inline-flex;
}
.toggles {
  flex-wrap: wrap;
}
.segmented {
  display: inline-flex;
  padding: 2px;
  border-radius: 6px;
  background: var(--inputBgColor);
}
.segment {
  height: 22px;
  padding: 0 8px;
  border-radius: 4px;
  color: var(--sideBarColor);
  white-space: nowrap;
}
.segment:hover:not(.active) {
  color: var(--sideBarTitleColor);
}
.segment.active {
  background: var(--editorBgColor);
  color: var(--sideBarTitleColor);
  box-shadow: 0 1px 2px rgb(0 0 0 / 12%);
}
.engine-status {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  color: var(--sideBarColor);
}
.status-dot {
  flex: none;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--deleteColor);
}
.engine-status.ready .status-dot {
  background: var(--themeColor);
}
.status-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.language-select {
  flex: 1;
  min-width: 0;
  height: 26px;
  padding: 0 6px;
  border: 1px solid transparent;
  border-radius: 4px;
  background: var(--inputBgColor);
  color: var(--editorColor);
  font: inherit;
  cursor: pointer;
}
.language-select:focus-visible {
  outline: none;
  border-color: var(--focusColor);
}
.language-select option {
  background: var(--floatBgColor);
  color: var(--editorColor);
}
</style>
