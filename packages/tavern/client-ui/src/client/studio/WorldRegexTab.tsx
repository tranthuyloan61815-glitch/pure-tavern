import { useMemo, useState, type ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import {
  TAVERN_REGEX_PLACEMENT,
  type TavernRegexRule,
  type TavernWorldInfoBook,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import { applyTavernRegex } from '@deepseek-ai/dsh-tavern-domain-engine/regex-engine'
import { tavernApi } from '../api.ts'
import type { TAVERN_UI_NS } from '../locales.ts'
import css from '../tavern-ui.module.css'

export interface WorldRegexTabProps {
  readonly worldBooks: readonly TavernWorldInfoBook[]
  readonly regexRules: readonly TavernRegexRule[]
  readonly t: TranslateNS<typeof TAVERN_UI_NS>
  readonly onReload: () => Promise<void>
  readonly onStatus: (msg: string) => void
  readonly onError: (msg: string) => void
}

/** 全局世界书词条编辑器与浏览器端内置 Regex 实时沙盒测试页签。 */
export function WorldRegexTab({
  worldBooks, regexRules, t, onReload, onStatus, onError,
}: WorldRegexTabProps): ReactNode {
  const [bookName, setBookName] = useState(t('studio.worldBookDefaultName'))
  const [keysText, setKeysText] = useState('')
  const [entryContent, setEntryContent] = useState('')

  const [ruleName, setRuleName] = useState('')
  const [findRegex, setFindRegex] = useState('')
  const [replaceString, setReplaceString] = useState('')
  const [testInput, setTestInput] = useState('')
  const [busy, setBusy] = useState(false)

  const regexPreview = useMemo(
    () => (testInput
      ? applyTavernRegex({
        text: testInput,
        rules: regexRules,
        placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
        markdownOnly: true,
      })
      : ''),
    [regexRules, testInput],
  )

  const saveWorldEntry = async () => {
    if (!entryContent.trim()) return
    setBusy(true)
    try {
      const existing = worldBooks.find(b => b.name === bookName.trim())
      const keys = keysText.split(',').map(s => s.trim()).filter(Boolean)
      const nextEntries = [
        ...(existing?.entries ?? []),
        {
          id: `wi-${Date.now()}`,
          comment: keys[0] ?? t('studio.worldEntryDefaultComment'),
          keys,
          secondaryKeys: [],
          content: entryContent,
          enabled: true,
          constant: keys.length === 0,
          selective: false,
          selectiveLogic: 0 as const,
          order: 100,
          depth: 4,
          position: 'before_char' as const,
          role: 'system' as const,
          probability: 100,
        },
      ]
      await tavernApi.upsertWorldBook({
        ...(existing !== undefined ? { id: existing.id } : {}),
        name: bookName.trim() || t('studio.worldBookDefaultName'),
        // Appending to an existing book must not switch it on: the global
        // enabled flag decides whether its entries enter every prompt.
        enabled: existing?.enabled ?? true,
        entries: nextEntries,
      })
      setKeysText('')
      setEntryContent('')
      onStatus(t('studio.worldSaved'))
      await onReload()
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const saveRegexRule = async () => {
    if (!findRegex.trim()) return
    setBusy(true)
    try {
      await tavernApi.upsertRegexRule({
        scriptName: ruleName.trim() || t('studio.regexRuleDefaultName'),
        findRegex: findRegex.trim(),
        replaceString,
        trimStrings: [],
        placement: [1, 2],
        disabled: false,
        markdownOnly: false,
        promptOnly: false,
        runOnEdit: true,
      })
      setRuleName('')
      setFindRegex('')
      setReplaceString('')
      onStatus(t('studio.regexSaved'))
      await onReload()
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const toggleWorldBook = async (book: TavernWorldInfoBook) => {
    setBusy(true)
    try {
      // Only the flag is sent; the store keeps the existing entries.
      await tavernApi.upsertWorldBook({ id: book.id, name: book.name, enabled: !book.enabled })
      await onReload()
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <div className={css.section}>
        <div className={css.sectionTitle}>{t('world.addBook')}</div>
        <input
          type="text"
          className={css.input}
          value={bookName}
          onChange={(e) => { setBookName(e.target.value) }}
          aria-label={t('world.bookName')}
          placeholder={t('world.bookName')}
        />
        <input
          type="text"
          className={css.input}
          value={keysText}
          onChange={(e) => { setKeysText(e.target.value) }}
          aria-label={t('world.keys')}
          placeholder={t('world.keys')}
        />
        <textarea
          className={css.textarea}
          value={entryContent}
          onChange={(e) => { setEntryContent(e.target.value) }}
          aria-label={t('world.content')}
          placeholder={t('world.content')}
        />
        <button type="button" className={`${css.btn} ${css.btnPrimary}`} disabled={busy} onClick={() => { void saveWorldEntry() }}>
          {t('world.addEntry')}
        </button>
        {worldBooks.map(book => (
          <div key={book.id} className={css.cardRow}>
            <input
              type="checkbox"
              checked={book.enabled}
              disabled={busy}
              aria-label={t('world.enabled')}
              onChange={() => { void toggleWorldBook(book) }}
            />
            <div className={css.cardInfo}>
              <div className={css.cardName}>{book.name}</div>
              <div className={css.cardPreview}>{t('world.entriesCount', { count: book.entries.length })}</div>
            </div>
            <button
              type="button"
              className={`${css.btn} ${css.btnDanger}`}
              aria-label={t('status.remove')}
              onClick={() => {
                void tavernApi.deleteWorldBook(book.id)
                  .then(() => onReload())
                  .catch((e: unknown) => { onError(e instanceof Error ? e.message : String(e)) })
              }}
            >
              {t('common.removeGlyph')}
            </button>
          </div>
        ))}
      </div>

      <div className={css.section}>
        <div className={css.sectionTitle}>{t('regex.title')}</div>
        <input
          type="text"
          className={css.input}
          value={ruleName}
          onChange={(e) => { setRuleName(e.target.value) }}
          aria-label={t('regex.name')}
          placeholder={t('regex.name')}
        />
        <input
          type="text"
          className={css.input}
          value={findRegex}
          onChange={(e) => { setFindRegex(e.target.value) }}
          aria-label={t('regex.find')}
          placeholder={t('regex.find')}
        />
        <input
          type="text"
          className={css.input}
          value={replaceString}
          onChange={(e) => { setReplaceString(e.target.value) }}
          aria-label={t('regex.replace')}
          placeholder={t('regex.replace')}
        />
        <button type="button" className={`${css.btn} ${css.btnPrimary}`} disabled={busy} onClick={() => { void saveRegexRule() }}>
          {t('regex.addRule')}
        </button>
        <input
          type="text"
          className={css.input}
          value={testInput}
          onChange={(e) => { setTestInput(e.target.value) }}
          aria-label={t('regex.testInput')}
          placeholder={t('regex.testInput')}
        />
        {testInput !== '' && <div className={css.statusLine}>{t('regex.preview', { text: regexPreview })}</div>}
        {regexRules.map(rule => (
          <div key={rule.id} className={css.cardRow}>
            <div className={css.cardInfo}>
              <div className={css.cardName}>{rule.scriptName}</div>
              <div className={css.cardPreview}>{rule.findRegex} → {rule.replaceString}</div>
            </div>
            <button
              type="button"
              className={`${css.btn} ${css.btnDanger}`}
              aria-label={t('status.remove')}
              onClick={() => {
                void tavernApi.deleteRegexRule(rule.id)
                  .then(() => onReload())
                  .catch((e: unknown) => { onError(e instanceof Error ? e.message : String(e)) })
              }}
            >
              {t('common.removeGlyph')}
            </button>
          </div>
        ))}
      </div>
    </>
  )
}
