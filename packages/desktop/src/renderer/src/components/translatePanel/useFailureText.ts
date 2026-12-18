import { useI18n } from 'vue-i18n'
import { TRANSLATE_MAX_SEGMENT_CHARS } from '@shared/types/translate'
import { usePreferencesStore } from '@/store/preferences'
import type { TranslateFailure } from '@/store/translate'

/** Returns a formatter from a translation failure to a localized, user-facing sentence. */
export const useFailureText = (): ((failure: TranslateFailure) => string) => {
  const { t } = useI18n()
  const preferences = usePreferencesStore()
  return (failure) => {
    switch (failure.code) {
      case 'engine-unavailable':
        // The endpoint sentence only fits the local engine; Google reports its own reason.
        return failure.engine === 'local'
          ? t('translatePanel.errorEngineUnavailable', { endpoint: preferences.translateLocalEndpoint })
          : t('translatePanel.errorHttp', { message: failure.message })
      case 'model-missing':
        return t('translatePanel.errorModelMissing', { model: preferences.translateLocalModel })
      case 'timeout':
        return t('translatePanel.errorTimeout')
      case 'http':
        return t('translatePanel.errorHttp', { message: failure.message })
      case 'parse':
        return t('translatePanel.errorParse')
      case 'too-long':
        return t('translatePanel.errorTooLong', { max: TRANSLATE_MAX_SEGMENT_CHARS })
    }
  }
}
