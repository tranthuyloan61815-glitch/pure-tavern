/** `tavernClientUi` namespace dictionaries (re-exported from per-locale modules). */
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import { de } from './locales/de.ts'
import { en } from './locales/en.ts'
import { es } from './locales/es.ts'
import { fr } from './locales/fr.ts'
import { ja } from './locales/ja.ts'
import { pt } from './locales/pt.ts'
import { ru } from './locales/ru.ts'
import { zh, type TavernUiKey } from './locales/zh.ts'

/** Dictionary namespace owned by Pure Tavern browser UI. */
export const TAVERN_UI_NS = 'tavernClientUi'

export type { TavernUiKey }
export { de, en, es, fr, ja, pt, ru, zh }

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Pure Tavern 浏览器端文案键空间。 */
    tavernClientUi: TavernUiKey
  }
}
