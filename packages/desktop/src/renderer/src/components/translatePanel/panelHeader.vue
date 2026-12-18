<template>
  <header class="translate-header">
    <div class="header-row primary">
      <div class="language-pair">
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
              class="plain-button icon-button swap"
              type="button"
              :aria-label="t('translatePanel.swapLanguages')"
              :disabled="sourceLanguage === 'auto'"
              @click="swapLanguages"
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.8"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <path d="M5 12h14m-5-5 5 5-5 5" />
              </svg>
            </button>
          </span>
        </icon-tooltip>
        <select
          class="language-select target"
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
      <div
        class="segmented icon-segmented"
        role="group"
        :aria-label="t('translatePanel.modeLabel')"
      >
        <icon-tooltip
          v-for="option in modeOptions"
          :key="option.value"
          :content="option.label"
        >
          <button
            class="plain-button segment"
            :class="{ active: mode === option.value }"
            type="button"
            :aria-label="option.label"
            :aria-pressed="mode === option.value"
            @click="setPreference('translateMode', option.value)"
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.7"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path :d="option.icon" />
            </svg>
          </button>
        </icon-tooltip>
      </div>
      <icon-tooltip
        :content="t('translatePanel.close')"
        placement="left"
      >
        <button
          class="plain-button icon-button"
          type="button"
          :aria-label="t('translatePanel.close')"
          @click="close"
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
            stroke-linecap="round"
            aria-hidden="true"
          >
            <path d="m7 7 10 10M17 7 7 17" />
          </svg>
        </button>
      </icon-tooltip>
    </div>

    <div class="header-row meta">
      <div
        class="engine-switch"
        role="group"
        :aria-label="t('translatePanel.engineLabel')"
      >
        <button
          v-for="option in engineOptions"
          :key="option.value"
          class="plain-button engine-option"
          :class="{ active: engine === option.value }"
          type="button"
          :aria-pressed="engine === option.value"
          @click="setPreference('translateEngine', option.value)"
        >
          <span
            v-if="option.value === 'local' && engine === 'local'"
            class="status-dot"
            :class="statusTone"
            :title="localStatusText"
            aria-hidden="true"
          />
          {{ option.label }}
        </button>
      </div>
      <span
        v-if="engine === 'local' && metaText"
        class="meta-text"
        :class="{ warn: statusTone === 'down' }"
        role="status"
        :title="localStatusText"
      >{{ metaText }}</span>
      <button
        v-if="canStartLocal"
        class="plain-button start-engine"
        type="button"
        :disabled="startingLocalEngine"
        @click="translateStore.startLocalEngine()"
      >
        {{ t('translatePanel.startEngine') }}
      </button>
      <div
        v-if="showProgress"
        class="progress"
      >
        <span
          class="progress-count"
          :title="progressLabel"
        >{{ followProgress.done }}/{{ followProgress.total }}</span>
        <icon-tooltip
          :content="pauseLabel"
          placement="left"
        >
          <button
            class="plain-button icon-button small"
            type="button"
            :aria-label="pauseLabel"
            :aria-pressed="prefetchPaused"
            @click="translateStore.setPrefetchPaused(!prefetchPaused)"
          >
            <svg
              viewBox="0 0 24 24"
              fill="currentColor"
              aria-hidden="true"
            >
              <path
                v-if="prefetchPaused"
                d="M8 5.5v13l10.5-6.5z"
              />
              <path
                v-else
                d="M7.5 5h3v14h-3zM13.5 5h3v14h-3z"
              />
            </svg>
          </button>
        </icon-tooltip>
      </div>
    </div>

    <div
      v-if="showProgress"
      class="progress-track"
      :class="{ complete: progressRatio >= 1, paused: prefetchPaused }"
      role="progressbar"
      :aria-label="progressLabel"
      :aria-valuenow="followProgress.done"
      :aria-valuemax="followProgress.total"
    >
      <span
        class="progress-fill"
        :style="{ transform: `scaleX(${progressRatio})` }"
      />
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
  translateLocalModel,
  translatePrefetch
} = storeToRefs(preferencesStore)
const { localStatus, startingLocalEngine, followProgress, prefetchPaused } = storeToRefs(translateStore)
const canStartLocal = computed(
  () =>
    engine.value === 'local' &&
    !startingLocalEngine.value &&
    localStatus.value?.available === false &&
    localStatus.value.canStart === true
)

const sourceLanguage = computed(() => translateSourceLanguage.value || 'auto')
const targetLanguage = computed(() => translateTargetLanguage.value || 'vi')

const modeOptions = computed(() => [
  {
    value: 'selection',
    label: t('translatePanel.modeSelection'),
    // Text cursor over a highlighted line.
    icon: 'M4 7h9M4 12h6M4 17h9M17 5v14M15 5h4M15 19h4'
  },
  {
    value: 'follow',
    label: t('translatePanel.modeFollow'),
    // Lines of text with a downward arrow: translation follows scrolling.
    icon: 'M4 6h9M4 11h9M4 16h6M18 5v13m-3-3 3 3 3-3'
  }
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

const statusTone = computed<'ready' | 'busy' | 'down' | 'unknown'>(() => {
  if (startingLocalEngine.value) return 'busy'
  const status = localStatus.value
  if (!status) return 'unknown'
  return status.available && status.modelReady !== false ? 'ready' : 'down'
})
const localStatusText = computed(() => {
  const status = localStatus.value
  if (startingLocalEngine.value) return t('translatePanel.startingEngine')
  if (!status) return ''
  if (!status.available) return t('translatePanel.engineStatusOffline')
  if (status.modelReady === false) {
    return t('translatePanel.errorModelMissing', { model: translateLocalModel.value })
  }
  return t('translatePanel.engineStatusReady', { model: translateLocalModel.value })
})
// Ready shows only the model name; any other state spells out what is wrong.
const metaText = computed(() =>
  statusTone.value === 'ready' ? translateLocalModel.value : localStatusText.value
)

const showProgress = computed(
  () => mode.value === 'follow' && translatePrefetch.value && followProgress.value.total > 0
)
const progressRatio = computed(() => {
  const { done, total } = followProgress.value
  return total > 0 ? Math.min(1, done / total) : 0
})
const progressLabel = computed(() =>
  t('translatePanel.progress', { done: followProgress.value.done, total: followProgress.value.total })
)
const pauseLabel = computed(() =>
  t(prefetchPaused.value ? 'translatePanel.resumePrefetch' : 'translatePanel.pausePrefetch')
)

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
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 6px 8px 6px 10px;
  border-bottom: 1px solid var(--itemBgColor);
  font-size: 12px;
  user-select: none;
}
.header-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.header-row.primary {
  height: 30px;
}
.header-row.meta {
  height: 22px;
  padding-left: 2px;
  color: var(--sideBarColor);
  font-size: 11.5px;
}

/* Language pair: reads as a sentence ("English → Vietnamese"), not a form. */
.language-pair {
  display: flex;
  flex: 1;
  align-items: center;
  gap: 2px;
  min-width: 0;
}
.language-select {
  field-sizing: content;
  min-width: 0;
  max-width: 45%;
  height: 26px;
  padding: 0 18px 0 6px;
  border: 0;
  border-radius: 5px;
  background: transparent
    url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23888' stroke-width='2.4' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m7 10 5 5 5-5'/%3E%3C/svg%3E")
    no-repeat right 4px center / 10px;
  appearance: none;
  color: var(--sideBarColor);
  font: inherit;
  font-size: 12.5px;
  text-overflow: ellipsis;
  cursor: pointer;
  transition: background-color 0.12s ease, color 0.12s ease;
}
.language-select.target {
  color: var(--sideBarTitleColor);
  font-weight: 600;
}
.language-select:hover {
  background-color: var(--sideBarItemHoverBgColor);
  color: var(--sideBarTitleColor);
}
.language-select:focus-visible {
  outline: 1px solid var(--focusColor, var(--themeColor));
  outline-offset: -1px;
}
.language-select option {
  background: var(--floatBgColor);
  color: var(--editorColor);
  font-weight: normal;
}
.swap-anchor {
  display: inline-flex;
}

.icon-button {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border-radius: 5px;
  color: var(--sideBarIconColor);
  transition: background-color 0.12s ease, color 0.12s ease;
}
.icon-button:hover:not(:disabled) {
  background: var(--sideBarItemHoverBgColor);
  color: var(--sideBarTitleColor);
}
.icon-button:disabled {
  cursor: default;
}
.icon-button svg {
  width: 15px;
  height: 15px;
}
.icon-button.swap {
  width: 22px;
}
.icon-button.swap svg {
  width: 13px;
  height: 13px;
}
.icon-button.small {
  width: 20px;
  height: 20px;
}
.icon-button.small svg {
  width: 10px;
  height: 10px;
}

.segmented {
  display: inline-flex;
  flex: none;
  gap: 1px;
  padding: 2px;
  border-radius: 6px;
  background: var(--inputBgColor);
}
.segment {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 22px;
  padding: 0;
  border-radius: 4px;
  color: var(--sideBarIconColor);
  transition: background-color 0.12s ease, color 0.12s ease;
}
.segment svg {
  width: 15px;
  height: 15px;
}
.segment:hover:not(.active) {
  color: var(--sideBarTitleColor);
}
.segment.active {
  background: var(--editorBgColor);
  color: var(--themeColor);
  box-shadow: 0 1px 2px rgb(0 0 0 / 18%);
}

.engine-switch {
  display: inline-flex;
  flex: none;
  align-items: center;
}
.engine-option {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 20px;
  padding: 0 6px;
  border-radius: 4px;
  color: var(--sideBarColor);
  opacity: 0.7;
  transition: opacity 0.12s ease, background-color 0.12s ease;
}
.engine-option:hover {
  opacity: 1;
  background: var(--sideBarItemHoverBgColor);
}
.engine-option.active {
  color: var(--sideBarTitleColor);
  font-weight: 600;
  opacity: 1;
}
.status-dot {
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--sideBarColor);
}
.status-dot.ready {
  background: #3fb27f;
  box-shadow: 0 0 0 2px rgb(63 178 127 / 18%);
}
.status-dot.down {
  background: var(--deleteColor);
}
.status-dot.busy {
  background: #e0a23a;
  animation: status-pulse 1s ease-in-out infinite;
}
@keyframes status-pulse {
  50% {
    opacity: 0.3;
  }
}

.meta-text {
  flex: 1;
  min-width: 0;
  padding-left: 4px;
  border-left: 1px solid var(--itemBgColor);
  opacity: 0.75;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.meta-text.warn {
  color: var(--deleteColor);
  opacity: 1;
}
.start-engine {
  flex: none;
  height: 20px;
  padding: 0 8px;
  border-radius: 10px;
  background: var(--themeColor);
  color: #fff;
  font-size: 11px;
  font-weight: 600;
}
.start-engine:hover {
  filter: brightness(1.1);
}
.progress {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 2px;
  margin-left: auto;
  font-variant-numeric: tabular-nums;
}
.progress-count {
  opacity: 0.75;
}

/* Hairline progress along the header's bottom border; fades out once done. */
.progress-track {
  position: absolute;
  right: 0;
  bottom: -1px;
  left: 0;
  height: 2px;
  overflow: hidden;
  transition: opacity 0.6s ease 0.4s;
}
.progress-track.complete {
  opacity: 0;
}
.progress-fill {
  display: block;
  height: 100%;
  background: var(--themeColor);
  transform-origin: left;
  transition: transform 0.3s ease;
}
.progress-track.paused .progress-fill {
  background: var(--sideBarColor);
}
@media (prefers-reduced-motion: reduce) {
  .status-dot.busy {
    animation: none;
  }
  .progress-fill,
  .progress-track {
    transition: none;
  }
}
</style>
