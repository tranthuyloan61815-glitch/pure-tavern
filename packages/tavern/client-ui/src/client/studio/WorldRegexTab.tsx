import { useDeferredValue, useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import {
  TAVERN_PROMPT_PLACEMENT,
  TAVERN_REGEX_PLACEMENT,
  type TavernRegexRule,
  type TavernWorldInfoBook,
  type TavernWorldInfoEntry,
  type TavernWorldInfoPosition,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import { applyTavernRegex, hasCatastrophicBacktracking } from '@deepseek-ai/dsh-tavern-domain-engine/regex-engine'
import { tavernApi } from '../api.ts'
import type { TAVERN_UI_NS } from '../locales.ts'
import css from '../tavern-ui.module.css'
import {
  POSITIONS,
  buildEntry,
  downloadJsonFile,
  emptyEntryForm,
  entryToForm,
  parseImportedWorldEntries,
  togglePlacement,
  type WorldEntryForm,
} from './world-entry-utils.ts'

export { normalizeImportedPosition, parseImportedWorldEntries } from './world-entry-utils.ts'

export interface WorldRegexTabProps {
  readonly worldBooks: readonly TavernWorldInfoBook[]
  readonly regexRules: readonly TavernRegexRule[]
  readonly t: TranslateNS<typeof TAVERN_UI_NS>
  readonly onReload: () => Promise<void>
  readonly onStatus: (msg: string) => void
  readonly onError: (msg: string) => void
  readonly focusWorldBookId?: string | undefined
  readonly onQuoteResource?: ((refText: string) => void) | undefined
}

/** 全局世界书词条编辑器（含 JSON 导入导出与宽屏模式）与浏览器端内置 Regex 实时沙盒测试页签。 */
export function WorldRegexTab({
  worldBooks, regexRules, t, onReload, onStatus, onError, focusWorldBookId, onQuoteResource,
}: WorldRegexTabProps): ReactNode {
  const worldImportRef = useRef<HTMLInputElement | null>(null)
  const [bookName, setBookName] = useState(t('studio.worldBookDefaultName'))
  const [expandedBook, setExpandedBook] = useState<string | null>(null)
  const [entryForm, setEntryForm] = useState<WorldEntryForm>(() => emptyEntryForm())
  const [editingEntry, setEditingEntry] = useState<{ bookId: string; entryId: string } | null>(null)
  const [wideEditor, setWideEditor] = useState(false)
  const [entryFilter, setEntryFilter] = useState('')
  const deferredEntryFilter = useDeferredValue(entryFilter)

  const [ruleName, setRuleName] = useState('')
  const [findRegex, setFindRegex] = useState('')
  const [replaceString, setReplaceString] = useState('')
  // The placement numbers the form edits; numbers it does not show stay on the rule.
  const [rulePlacement, setRulePlacement] = useState<number[]>([TAVERN_REGEX_PLACEMENT.USER_INPUT, TAVERN_REGEX_PLACEMENT.AI_OUTPUT])
  const [ruleDisabled, setRuleDisabled] = useState(false)
  const [ruleMarkdownOnly, setRuleMarkdownOnly] = useState(false)
  const [rulePromptOnly, setRulePromptOnly] = useState(false)
  const [ruleRunOnEdit, setRuleRunOnEdit] = useState(true)
  const [editingRuleId, setEditingRuleId] = useState<string | null>(null)
  const [testInput, setTestInput] = useState('')
  const deferredTestInput = useDeferredValue(testInput)
  const [busy, setBusy] = useState(false)

  const regexPreview = useMemo(
    () => (deferredTestInput
      ? applyTavernRegex({
        text: deferredTestInput,
        rules: regexRules,
        placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
        markdownOnly: true,
      })
      : ''),
    [regexRules, deferredTestInput],
  )

  const regexHasBacktrackingRisk = useMemo(() => {
    const trimmed = findRegex.trim()
    if (!trimmed) return false
    const last = trimmed.startsWith('/') ? trimmed.lastIndexOf('/') : -1
    const pat = last > 0 ? trimmed.slice(1, last) : trimmed
    return hasCatastrophicBacktracking(pat)
  }, [findRegex])

  useEffect(() => {
    if (focusWorldBookId !== undefined && focusWorldBookId !== '') {
      setExpandedBook(focusWorldBookId)
    }
  }, [focusWorldBookId])

  useEffect(() => {
    if (!wideEditor) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setWideEditor(false)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => { document.removeEventListener('keydown', onKeyDown) }
  }, [wideEditor])

  const setEntryField = <K extends keyof WorldEntryForm>(field: K, value: WorldEntryForm[K]) => {
    setEntryForm(prev => ({ ...prev, [field]: value }))
  }

  const resetEntryForm = () => {
    setEntryForm(emptyEntryForm())
    setBookName(t('studio.worldBookDefaultName'))
    setEditingEntry(null)
    setWideEditor(false)
  }

  const startEditEntry = (book: TavernWorldInfoBook, entry: TavernWorldInfoEntry) => {
    setEditingEntry({ bookId: book.id, entryId: entry.id })
    setBookName(book.name)
    setEntryForm(entryToForm(entry))
    setExpandedBook(book.id)
  }

  /** Persist a whole book's entries while keeping its id, name and enabled flag. */
  const persistEntries = async (book: TavernWorldInfoBook, entries: readonly TavernWorldInfoEntry[], message: string) => {
    await tavernApi.upsertWorldBook({ id: book.id, name: book.name, enabled: book.enabled, entries })
    onStatus(message)
    await onReload()
  }

  const batchSetEntriesEnabled = async (book: TavernWorldInfoBook, enabled: boolean) => {
    setBusy(true)
    try {
      await persistEntries(
        book,
        book.entries.map(e => ({ ...e, enabled })),
        t('studio.worldSaved'),
      )
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const filteredEntriesByBook = useMemo(() => {
    const needle = deferredEntryFilter.trim().toLowerCase()
    if (needle === '') return null
    return new Map(worldBooks.map(book => [book.id, book.entries.filter(entry =>
      entry.comment.toLowerCase().includes(needle)
      || entry.keys.some(k => k.toLowerCase().includes(needle))
      || entry.secondaryKeys.some(k => k.toLowerCase().includes(needle))
      || entry.content.toLowerCase().includes(needle))]))
  }, [worldBooks, deferredEntryFilter])

  const handleSaveEntry = async () => {
    if (editingEntry !== null) {
      const book = worldBooks.find(b => b.id === editingEntry.bookId)
      const stored = book?.entries.find(e => e.id === editingEntry.entryId)
      if (book === undefined || stored === undefined) return
      if (!entryForm.content.trim()) return
      setBusy(true)
      try {
        const next = buildEntry(entryForm, stored, t('studio.worldEntryDefaultComment'))
        const entries = book.entries.map(e => (e.id === stored.id ? next : e))
        await persistEntries(book, entries, t('studio.worldSaved'))
        resetEntryForm()
      } catch (error: unknown) {
        onError(error instanceof Error ? error.message : String(error))
      } finally {
        setBusy(false)
      }
      return
    }
    if (!entryForm.content.trim()) return
    setBusy(true)
    try {
      const existing = worldBooks.find(b => b.name === bookName.trim())
      const next = buildEntry(entryForm, undefined, t('studio.worldEntryDefaultComment'))
      const nextEntries = [...(existing?.entries ?? []), next]
      await tavernApi.upsertWorldBook({
        ...(existing !== undefined ? { id: existing.id } : {}),
        name: bookName.trim() || t('studio.worldBookDefaultName'),
        // Appending to an existing book must not switch it on: the global
        // enabled flag decides whether its entries enter every prompt.
        enabled: existing?.enabled ?? true,
        entries: nextEntries,
      })
      setEntryForm(emptyEntryForm())
      setWideEditor(false)
      onStatus(t('studio.worldSaved'))
      await onReload()
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const handleImportWorldJson = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (file === undefined) return
    setBusy(true)
    try {
      const raw = JSON.parse(await file.text()) as Record<string, unknown>
      const importedName = typeof raw['name'] === 'string' && raw['name'].trim() !== ''
        ? raw['name'].trim()
        : file.name.replace(/\.json$/iu, '')
      const entries = parseImportedWorldEntries(raw, t('studio.worldEntryDefaultComment'))
      const slugOf = (value: string): string => value.trim().toLowerCase().replace(/\s+/g, '-')
      const conflicting = worldBooks.find(b =>
        b.name.trim().toLowerCase() === importedName.toLowerCase() || slugOf(b.name) === slugOf(importedName))
      let targetId: string | undefined
      let finalName = importedName
      let explicitNewId: string | undefined
      if (conflicting !== undefined) {
        const overwrite = window.confirm(t('world.importOverwriteConfirm', { name: conflicting.name }))
        if (overwrite) {
          targetId = conflicting.id
          finalName = conflicting.name
        } else {
          // Declining overwrite keeps the existing book untouched by saving under a fresh name.
          const existingNames = new Set(worldBooks.map(b => b.name.trim().toLowerCase()))
          for (let n = 2; ; n += 1) {
            const candidate = `${importedName} (${String(n)})`
            if (!existingNames.has(candidate.toLowerCase())) {
              finalName = candidate
              break
            }
          }
          explicitNewId = `wi-import-${Date.now().toString(36)}`
        }
      }
      const saved = await tavernApi.upsertWorldBook({
        ...(targetId !== undefined ? { id: targetId } : {}),
        ...(explicitNewId !== undefined ? { id: explicitNewId } : {}),
        name: finalName,
        enabled: raw['enabled'] !== false,
        entries,
      })
      onStatus(t('world.imported', { name: saved.name }))
      await onReload()
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const handleExportWorldBook = (book: TavernWorldInfoBook) => {
    const safeName = book.name.replace(/[^a-zA-Z0-9_\u4e00-\u9fff-]/gu, '_') || 'worldbook'
    downloadJsonFile(`${safeName}.worldbook.json`, book)
    onStatus(t('world.exported'))
  }

  const deleteEntry = async (book: TavernWorldInfoBook, entryId: string) => {
    setBusy(true)
    try {
      await persistEntries(book, book.entries.filter(e => e.id !== entryId), t('studio.worldEntryDeleted'))
      if (editingEntry?.entryId === entryId) resetEntryForm()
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
        ...(editingRuleId !== null ? { id: editingRuleId } : {}),
        scriptName: ruleName.trim() || t('studio.regexRuleDefaultName'),
        findRegex: findRegex.trim(),
        replaceString,
        trimStrings: [],
        placement: rulePlacement.length > 0 ? [...rulePlacement] : [1, 2],
        disabled: ruleDisabled,
        markdownOnly: ruleMarkdownOnly,
        promptOnly: rulePromptOnly,
        runOnEdit: ruleRunOnEdit,
      })
      resetRuleForm()
      onStatus(t('studio.regexSaved'))
      await onReload()
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const resetRuleForm = () => {
    setEditingRuleId(null)
    setRuleName('')
    setFindRegex('')
    setReplaceString('')
    setRulePlacement([TAVERN_REGEX_PLACEMENT.USER_INPUT, TAVERN_REGEX_PLACEMENT.AI_OUTPUT])
    setRuleDisabled(false)
    setRuleMarkdownOnly(false)
    setRulePromptOnly(false)
    setRuleRunOnEdit(true)
  }

  const startEditRule = (rule: TavernRegexRule) => {
    setEditingRuleId(rule.id)
    setRuleName(rule.scriptName)
    setFindRegex(rule.findRegex)
    setReplaceString(rule.replaceString)
    setRulePlacement([...rule.placement])
    setRuleDisabled(rule.disabled)
    setRuleMarkdownOnly(rule.markdownOnly)
    setRulePromptOnly(rule.promptOnly)
    setRuleRunOnEdit(rule.runOnEdit)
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

  const deleteWorldBook = (book: TavernWorldInfoBook) => {
    void tavernApi.deleteWorldBook(book.id)
      .then(() => onReload())
      .catch((e: unknown) => { onError(e instanceof Error ? e.message : String(e)) })
  }

  const deleteRegexRule = (rule: TavernRegexRule) => {
    void tavernApi.deleteRegexRule(rule.id)
      .then(() => onReload())
      .catch((e: unknown) => { onError(e instanceof Error ? e.message : String(e)) })
  }

  const renderWorldEntryFormFields = (): ReactNode => (
    <>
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
        value={entryForm.comment}
        onChange={(e) => { setEntryField('comment', e.target.value) }}
        aria-label={t('world.comment')}
        placeholder={t('world.comment')}
      />
      <input
        type="text"
        className={css.input}
        value={entryForm.keys}
        onChange={(e) => { setEntryField('keys', e.target.value) }}
        aria-label={t('world.keys')}
        placeholder={t('world.keys')}
      />
      <input
        type="text"
        className={css.input}
        value={entryForm.secondaryKeys}
        onChange={(e) => { setEntryField('secondaryKeys', e.target.value) }}
        aria-label={t('world.secondaryKeys')}
        placeholder={t('world.secondaryKeys')}
      />
      <textarea
        className={css.textarea}
        value={entryForm.content}
        onChange={(e) => { setEntryField('content', e.target.value) }}
        aria-label={t('world.content')}
        placeholder={t('world.content')}
      />
      <div className={css.row}>
        <label>
          <input
            type="checkbox"
            aria-label={t('world.entryEnabled')}
            checked={entryForm.enabled}
            onChange={(e) => { setEntryField('enabled', e.target.checked) }}
          />
          {t('world.entryEnabled')}
        </label>
        <label>
          <input
            type="checkbox"
            aria-label={t('world.entryConstant')}
            checked={entryForm.constant ?? entryForm.keys.trim() === ''}
            onChange={(e) => { setEntryField('constant', e.target.checked) }}
          />
          {t('world.entryConstant')}
        </label>
        <label>
          <input
            type="checkbox"
            aria-label={t('world.entrySelective')}
            checked={entryForm.selective}
            onChange={(e) => { setEntryField('selective', e.target.checked) }}
          />
          {t('world.entrySelective')}
        </label>
      </div>
      <div className={css.row}>
        <label>
          {t('world.entryOrder')}
          <input
            type="text"
            aria-label={t('world.entryOrder')}
            className={css.input}
            value={entryForm.order}
            onChange={(e) => { setEntryField('order', e.target.value) }}
          />
        </label>
        <label>
          {t('world.entryDepth')}
          <input
            type="text"
            aria-label={t('world.entryDepth')}
            className={css.input}
            value={entryForm.depth}
            onChange={(e) => { setEntryField('depth', e.target.value) }}
          />
        </label>
        <label>
          {t('world.entryProbability')}
          <input
            type="text"
            aria-label={t('world.entryProbability')}
            className={css.input}
            value={entryForm.probability}
            onChange={(e) => { setEntryField('probability', e.target.value) }}
          />
        </label>
        <label>
          {t('world.entryPosition')}
          <select
            className={css.input}
            value={String(entryForm.position)}
            aria-label={t('world.entryPosition')}
            onChange={(e) => { setEntryField('position', e.target.value as TavernWorldInfoPosition) }}
          >
            {POSITIONS.map(p => <option key={p} value={p}>{p}</option>)}
          </select>
        </label>
        <label>
          {t('world.entryRole')}
          <select
            className={css.input}
            value={entryForm.role}
            aria-label={t('world.entryRole')}
            onChange={(e) => {
              setEntryField('role', e.target.value === 'user' ? 'user' : e.target.value === 'assistant' ? 'assistant' : 'system')
            }}
          >
            <option value="system">{t('world.roleSystem')}</option>
            <option value="user">{t('world.roleUser')}</option>
            <option value="assistant">{t('world.roleAssistant')}</option>
          </select>
        </label>
      </div>
      <div className={css.row}>
        <label>
          <input
            type="checkbox"
            aria-label={t('world.entryCaseSensitive')}
            checked={entryForm.caseSensitive}
            onChange={(e) => { setEntryField('caseSensitive', e.target.checked) }}
          />
          {t('world.entryCaseSensitive')}
        </label>
        <label>
          <input
            type="checkbox"
            aria-label={t('world.entryMatchWholeWords')}
            checked={entryForm.matchWholeWords}
            onChange={(e) => { setEntryField('matchWholeWords', e.target.checked) }}
          />
          {t('world.entryMatchWholeWords')}
        </label>
        <label>
          <input
            type="checkbox"
            aria-label={t('world.entryPreventRecursion')}
            checked={entryForm.preventRecursion}
            onChange={(e) => { setEntryField('preventRecursion', e.target.checked) }}
          />
          {t('world.entryPreventRecursion')}
        </label>
        <label>
          <input
            type="checkbox"
            aria-label={t('world.entryExcludeRecursion')}
            checked={entryForm.excludeRecursion}
            onChange={(e) => { setEntryField('excludeRecursion', e.target.checked) }}
          />
          {t('world.entryExcludeRecursion')}
        </label>
      </div>
    </>
  )

  return (
    <>
      <input
        ref={worldImportRef}
        type="file"
        accept=".json,application/json"
        className={css.hiddenInput}
        onChange={(e) => { void handleImportWorldJson(e) }}
      />
      {wideEditor && (
        <div className={css.wideBackdrop} role="dialog" aria-modal="true" aria-label={t('world.addBook')}>
          <div className={css.wideModal}>
            <div className={css.wideModalHeader}>
              <div className={css.wideModalTitle}>{t('world.addBook')}</div>
              <button type="button" className={css.btn} onClick={() => { setWideEditor(false) }}>
                {t('common.close')}
              </button>
            </div>
            <div className={css.wideModalBody}>
              <div className={css.section}>
                {renderWorldEntryFormFields()}
              </div>
            </div>
            <div className={css.wideModalFooter}>
              <button type="button" className={css.btn} onClick={() => { setWideEditor(false) }}>
                {t('common.close')}
              </button>
              <button type="button" className={`${css.btn} ${css.btnPrimary}`} disabled={busy} onClick={() => { void handleSaveEntry() }}>
                {editingEntry !== null ? t('world.updateEntry') : t('world.addEntry')}
              </button>
            </div>
          </div>
        </div>
      )}
      <div className={css.section}>
        <div className={css.row}>
          <div className={css.sectionTitle}>{t('world.addBook')}</div>
          <button type="button" className={css.btn} disabled={busy} onClick={() => { setWideEditor(true) }}>
            {t('world.wideEdit')}
          </button>
          <button type="button" className={css.btn} disabled={busy} onClick={() => { worldImportRef.current?.click() }}>
            {t('world.importJson')}
          </button>
        </div>
        {!wideEditor && renderWorldEntryFormFields()}
        <div className={css.row}>
          <button type="button" className={`${css.btn} ${css.btnPrimary}`} disabled={busy} onClick={() => { void handleSaveEntry() }}>
            {editingEntry !== null ? t('world.updateEntry') : t('world.addEntry')}
          </button>
          {editingEntry !== null && (
            <button type="button" className={css.btn} disabled={busy} onClick={resetEntryForm}>
              {t('world.cancelEdit')}
            </button>
          )}
        </div>
      </div>

      <div className={css.section}>
        {worldBooks.map(book => (
          <div key={book.id} className={css.section}>
            <div className={css.cardRow}>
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
                className={css.btn}
                disabled={busy}
                onClick={() => { setExpandedBook(prev => (prev === book.id ? null : book.id)) }}
              >
                {expandedBook === book.id ? t('world.collapse') : t('world.expandEntries')}
              </button>
              {onQuoteResource !== undefined && (
                <button
                  type="button"
                  className={css.btn}
                  disabled={busy}
                  onClick={() => {
                    onQuoteResource(`@worldbook("${book.name}", id=${book.id})`)
                    onStatus(t('studio.quotedSuccess'))
                  }}
                >
                  {t('studio.quoteInChat')}
                </button>
              )}
              <button
                type="button"
                className={css.btn}
                disabled={busy}
                onClick={() => { handleExportWorldBook(book) }}
              >
                {t('world.exportJson')}
              </button>
              <button
                type="button"
                className={`${css.btn} ${css.btnDanger}`}
                aria-label={t('status.remove')}
                onClick={() => { deleteWorldBook(book) }}
              >
                {t('common.removeGlyph')}
              </button>
            </div>
            {expandedBook === book.id && (
              <>
                <input
                  type="text"
                  className={css.input}
                  value={entryFilter}
                  onChange={(e) => { setEntryFilter(e.target.value) }}
                  aria-label={t('world.filterEntriesPlaceholder')}
                  placeholder={t('world.filterEntriesPlaceholder')}
                />
                {book.entries.length > 0 && (
                  <div className={css.row}>
                    <button type="button" className={css.btn} disabled={busy} onClick={() => { void batchSetEntriesEnabled(book, true) }}>
                      {t('world.batchEnableAll')}
                    </button>
                    <button type="button" className={css.btn} disabled={busy} onClick={() => { void batchSetEntriesEnabled(book, false) }}>
                      {t('world.batchDisableAll')}
                    </button>
                  </div>
                )}
                {(filteredEntriesByBook?.get(book.id) ?? book.entries).map(entry => (
                  <div key={entry.id} className={css.cardRow}>
                    <div className={css.cardInfo}>
                      <div className={css.cardName}>{entry.comment}</div>
                      <div className={css.cardPreview}>{entry.content}</div>
                    </div>
                    <button type="button" className={css.btn} disabled={busy} onClick={() => { startEditEntry(book, entry) }}>
                      {t('world.editEntry')}
                    </button>
                    <button
                      type="button"
                      className={`${css.btn} ${css.btnDanger}`}
                      disabled={busy}
                      onClick={() => { void deleteEntry(book, entry.id) }}
                    >
                      {t('world.deleteEntry')}
                    </button>
                  </div>
                ))}
              </>
            )}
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
        {regexHasBacktrackingRisk && <div className={css.errorLine} role="alert">{t('regex.redosWarning')}</div>}
        <input
          type="text"
          className={css.input}
          value={replaceString}
          onChange={(e) => { setReplaceString(e.target.value) }}
          aria-label={t('regex.replace')}
          placeholder={t('regex.replace')}
        />
        <div className={css.row}>
          <label>
            <input
              type="checkbox"
              aria-label={t('regex.placementUserInput')}
              checked={rulePlacement.includes(TAVERN_REGEX_PLACEMENT.USER_INPUT)}
              onChange={(e) => { setRulePlacement(prev => togglePlacement(prev, TAVERN_REGEX_PLACEMENT.USER_INPUT, e.target.checked)) }}
            />
            {t('regex.placementUserInput')}
          </label>
          <label>
            <input
              type="checkbox"
              aria-label={t('regex.placementAiOutput')}
              checked={rulePlacement.includes(TAVERN_REGEX_PLACEMENT.AI_OUTPUT)}
              onChange={(e) => { setRulePlacement(prev => togglePlacement(prev, TAVERN_REGEX_PLACEMENT.AI_OUTPUT, e.target.checked)) }}
            />
            {t('regex.placementAiOutput')}
          </label>
          <label>
            <input
              type="checkbox"
              aria-label={t('regex.placementPrompt')}
              checked={rulePlacement.includes(TAVERN_PROMPT_PLACEMENT)}
              onChange={(e) => { setRulePlacement(prev => togglePlacement(prev, TAVERN_PROMPT_PLACEMENT, e.target.checked)) }}
            />
            {t('regex.placementPrompt')}
          </label>
        </div>
        <div className={css.row}>
          <label>
            <input
              type="checkbox"
              aria-label={t('regex.markdownOnly')}
              checked={ruleMarkdownOnly}
              onChange={(e) => { setRuleMarkdownOnly(e.target.checked) }}
            />
            {t('regex.markdownOnly')}
          </label>
          <label>
            <input
              type="checkbox"
              aria-label={t('regex.promptOnly')}
              checked={rulePromptOnly}
              onChange={(e) => { setRulePromptOnly(e.target.checked) }}
            />
            {t('regex.promptOnly')}
          </label>
          <label>
            <input
              type="checkbox"
              aria-label={t('regex.runOnEdit')}
              checked={ruleRunOnEdit}
              onChange={(e) => { setRuleRunOnEdit(e.target.checked) }}
            />
            {t('regex.runOnEdit')}
          </label>
          <label>
            <input
              type="checkbox"
              aria-label={t('regex.disabled')}
              checked={ruleDisabled}
              onChange={(e) => { setRuleDisabled(e.target.checked) }}
            />
            {t('regex.disabled')}
          </label>
        </div>
        <div className={css.row}>
          <button type="button" className={`${css.btn} ${css.btnPrimary}`} disabled={busy} onClick={() => { void saveRegexRule() }}>
            {editingRuleId !== null ? t('regex.updateRule') : t('regex.addRule')}
          </button>
          {editingRuleId !== null && (
            <button type="button" className={css.btn} disabled={busy} onClick={resetRuleForm}>
              {t('regex.cancelEdit')}
            </button>
          )}
        </div>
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
            <button type="button" className={css.btn} disabled={busy} onClick={() => { startEditRule(rule) }}>
              {t('regex.editRule')}
            </button>
            <button
              type="button"
              className={`${css.btn} ${css.btnDanger}`}
              aria-label={t('status.remove')}
              onClick={() => { deleteRegexRule(rule) }}
            >
              {t('common.removeGlyph')}
            </button>
          </div>
        ))}
      </div>
    </>
  )
}
