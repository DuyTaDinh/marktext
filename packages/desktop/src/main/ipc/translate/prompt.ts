import { TRANSLATE_LANGUAGES } from '@shared/types/translate'

const MAX_COMPLETION_TOKENS = 2048

/**
 * The prompt the local model was fine-tuned on. Its wording, punctuation and
 * blank line are part of the training format; changing them degrades output.
 *
 * @param target Language code; unknown codes are passed through as the name.
 */
export const buildTranslatePrompt = (text: string, target: string): string => {
  const targetName = TRANSLATE_LANGUAGES[target] ?? target
  return `Translate the following text into ${targetName}. Note that you should only output the translated result without any additional explanation:\n\n${text}`
}

/**
 * Generation budget for one segment. A character rarely costs more than one
 * token, so twice the input length leaves room for expansion while still
 * stopping a model that loops instead of ending.
 */
export const maxTokensFor = (text: string): number =>
  Math.min(MAX_COMPLETION_TOKENS, 64 + text.length * 2)
