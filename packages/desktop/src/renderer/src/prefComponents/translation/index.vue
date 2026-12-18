<template>
  <div class="pref-translation">
    <h4 v-if="!embedded">
      {{ t('preferences.categories.translation') }}
    </h4>
    <compound>
      <template #head>
        <h6 class="title">
          {{ t('preferences.translation.title') }}
        </h6>
      </template>
      <template #children>
        <cur-select
          id="setting-translateEngine"
          :description="preferenceLabel('translateEngine')"
          :notes="engineNote"
          :value="translateEngine"
          :options="engineOptions"
          :on-change="(value) => setPreference('translateEngine', value)"
        />
        <cur-select
          id="setting-translateMode"
          :description="preferenceLabel('translateMode')"
          :value="translateMode"
          :options="modeOptions"
          :on-change="(value) => setPreference('translateMode', value)"
        />
        <cur-select
          id="setting-translateSourceLanguage"
          :description="preferenceLabel('translateSourceLanguage')"
          :value="translateSourceLanguage"
          :options="languageOptions(true)"
          :on-change="(value) => setPreference('translateSourceLanguage', value)"
        />
        <cur-select
          id="setting-translateTargetLanguage"
          :description="preferenceLabel('translateTargetLanguage')"
          :value="translateTargetLanguage"
          :options="languageOptions(false)"
          :on-change="(value) => setPreference('translateTargetLanguage', value)"
        />
        <bool
          id="setting-translatePrefetch"
          :description="preferenceLabel('translatePrefetch')"
          :notes="preferenceNotes('translatePrefetch')"
          :bool="translatePrefetch"
          :on-change="(value) => setPreference('translatePrefetch', value)"
        />
      </template>
    </compound>
    <compound>
      <template #head>
        <h6 class="title">
          {{ t('preferences.translation.localEngine') }}
        </h6>
      </template>
      <template #children>
        <text-box
          id="setting-translateLocalEndpoint"
          :description="preferenceLabel('translateLocalEndpoint')"
          :input="translateLocalEndpoint"
          :on-change="(value) => setPreference('translateLocalEndpoint', value.trim())"
        />
        <text-box
          id="setting-translateLocalModel"
          :description="preferenceLabel('translateLocalModel')"
          :input="translateLocalModel"
          :on-change="(value) => setPreference('translateLocalModel', value.trim())"
        />
        <range
          id="setting-translateLocalConcurrency"
          :description="preferenceLabel('translateLocalConcurrency')"
          :notes="preferenceNotes('translateLocalConcurrency')"
          :value="translateLocalConcurrency"
          :min="1"
          :max="8"
          :step="1"
          :on-change="(value) => setPreference('translateLocalConcurrency', value)"
        />
        <setting-note>
          {{ t('preferences.translation.setupHelp') }}
        </setting-note>
      </template>
    </compound>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { storeToRefs } from 'pinia'
import { useI18n } from 'vue-i18n'
import { usePreferencesStore } from '@/store/preferences'
import { TRANSLATE_LANGUAGES } from '@shared/types/translate'
import { preferenceLabel, preferenceNotes } from '../registry'
import Compound from '../common/compound/index.vue'
import CurSelect from '../common/select/index.vue'
import Bool from '../common/bool/index.vue'
import Range from '../common/range/index.vue'
import TextBox from '../common/textBox/index.vue'
import SettingNote from '../common/settingNote.vue'

defineProps<{ embedded?: boolean }>()

const { t } = useI18n()
const preferenceStore = usePreferencesStore()
const {
  translateEngine,
  translateMode,
  translateSourceLanguage,
  translateTargetLanguage,
  translateLocalEndpoint,
  translateLocalModel,
  translateLocalConcurrency,
  translatePrefetch
} = storeToRefs(preferenceStore)

const engineOptions = computed(() => [
  { label: t('translatePanel.engineLocal'), value: 'local' },
  { label: t('translatePanel.engineGoogle'), value: 'google' }
])
const modeOptions = computed(() => [
  { label: t('translatePanel.modeSelection'), value: 'selection' },
  { label: t('translatePanel.modeFollow'), value: 'follow' }
])
const engineNote = computed(() => translateEngine.value === 'google' ? preferenceNotes('translateEngine') : '')

const languageOptions = (includeAuto: boolean) => Object.entries(TRANSLATE_LANGUAGES)
  .filter(([code]) => includeAuto || code !== 'auto')
  .map(([code, name]) => ({ label: name, value: code }))

const setPreference = (type: string, value: unknown): void => {
  preferenceStore.SET_SINGLE_PREFERENCE({ type, value })
}
</script>
