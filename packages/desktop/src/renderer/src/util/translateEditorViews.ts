// Lets the translation panel reach the mounted editors without a component
// reference: editor.vue registers Muya's scroll container and sourceCode.vue
// registers CodeMirror. Source mode overlays the WYSIWYG editor, so while a
// source view is registered it is the one the panel follows.

import { shallowRef } from 'vue'
import type CodeMirror from 'codemirror'

export interface RenderedTranslateView {
  /** Muya's scroll container (`.mu-editor`); translatable blocks live under its `.mu-container`. */
  container: HTMLElement
}

export interface SourceTranslateView {
  editor: CodeMirror.Editor
  /** `.source-code`: CodeMirror renders full height, so this element scrolls. */
  container: HTMLElement
}

export const renderedTranslateView = shallowRef<RenderedTranslateView | null>(null)
export const sourceTranslateView = shallowRef<SourceTranslateView | null>(null)

/** Returns a release function that only clears the registration if it is still this view. */
export const registerRenderedTranslateView = (view: RenderedTranslateView): (() => void) => {
  renderedTranslateView.value = view
  return () => {
    if (renderedTranslateView.value === view) renderedTranslateView.value = null
  }
}

/** Returns a release function that only clears the registration if it is still this view. */
export const registerSourceTranslateView = (view: SourceTranslateView): (() => void) => {
  sourceTranslateView.value = view
  return () => {
    if (sourceTranslateView.value === view) sourceTranslateView.value = null
  }
}
