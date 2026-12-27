import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  TavernCastMember,
  TavernMemoryEntry,
  TavernScriptRecord,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import { tavernApi } from '../api.ts'
import type { TAVERN_UI_NS } from '../locales.ts'
import css from '../tavern-ui.module.css'

export interface StoryCastTabProps {
  readonly sessionId: SessionId
  readonly scripts: readonly TavernScriptRecord[]
  readonly memories: readonly TavernMemoryEntry[]
  readonly cast: readonly TavernCastMember[]
  readonly t: TranslateNS<typeof TAVERN_UI_NS>
  readonly onReload: () => Promise<void>
  readonly onStatus: (msg: string) => void
  readonly onError: (msg: string) => void
  readonly focusScriptId?: string | undefined
  readonly onQuoteResource?: ((refText: string) => void) | undefined
}

/** The memory kinds the server accepts. */
type MemoryKind = 'note' | 'summary' | 'pinned'

/** The editable cast fields, in the order the form renders them. */
type CastField =
  | 'name' | 'aliases' | 'roleSummary' | 'motivation' | 'personality'
  | 'appearance' | 'outfit' | 'speechStyle' | 'relationships'
  | 'relationshipStage' | 'mood' | 'location' | 'condition'

/** An empty cast form. */
function emptyCastForm(): Record<CastField, string> {
  return {
    name: '', aliases: '', roleSummary: '', motivation: '', personality: '',
    appearance: '', outfit: '', speechStyle: '', relationships: '',
    relationshipStage: '', mood: '', location: '', condition: '',
  }
}

/** 长篇剧本分块游标、剧情记忆摘要（含 Host AI 辅助）与 NPC 档案页签。 */
export function StoryCastTab({
  sessionId, scripts, memories, cast, t, onReload, onStatus, onError, focusScriptId, onQuoteResource,
}: StoryCastTabProps): ReactNode {
  const [scriptTitle, setScriptTitle] = useState('')
  const [scriptText, setScriptText] = useState('')
  const [scriptDrafts, setScriptDrafts] = useState<Record<string, string | undefined>>({})
  const [inspectScript, setInspectScript] = useState<TavernScriptRecord | null>(null)
  const [chunkDrafts, setChunkDrafts] = useState<Array<{ index: number; title: string; text: string }>>([])
  const [memoryTitle, setMemoryTitle] = useState('')
  const [memoryContent, setMemoryContent] = useState('')
  const [memoryKind, setMemoryKind] = useState<MemoryKind>('note')
  const [memoryPinned, setMemoryPinned] = useState(true)
  const [editingMemoryId, setEditingMemoryId] = useState<string | null>(null)
  const [castForm, setCastForm] = useState<Record<CastField, string>>(emptyCastForm)
  const [castPresentInScene, setCastPresentInScene] = useState<boolean | undefined>(undefined)
  const [editingCastId, setEditingCastId] = useState<string | null>(null)
  const [milestoneDrafts, setMilestoneDrafts] = useState<Record<string, string | undefined>>({})
  const [secretDrafts, setSecretDrafts] = useState<Record<string, string | undefined>>({})
  const [expandedMemoryIds, setExpandedMemoryIds] = useState<Set<string>>(() => new Set())
  const [busy, setBusy] = useState(false)
  const lastFocusedScriptRef = useRef<string | undefined>(undefined)

  useEffect(() => {
    if (focusScriptId === undefined || focusScriptId === '' || focusScriptId === lastFocusedScriptRef.current) return
    const target = scripts.find(s => s.id === focusScriptId)
    if (target === undefined) return
    lastFocusedScriptRef.current = focusScriptId
    openScriptChunks(target)
  }, [focusScriptId, scripts])

  useEffect(() => {
    if (inspectScript === null) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setInspectScript(null)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => { document.removeEventListener('keydown', onKeyDown) }
  }, [inspectScript])

  const openScriptChunks = (sc: TavernScriptRecord) => {
    setInspectScript(sc)
    setChunkDrafts(sc.chunks.map(c => ({ index: c.index, title: c.title, text: c.text })))
  }

  const saveScriptChunks = async () => {
    if (inspectScript === null) return
    setBusy(true)
    try {
      await tavernApi.updateScriptChunks(inspectScript.id, chunkDrafts)
      setInspectScript(null)
      onStatus(t('story.chunksSaved'))
      await onReload()
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const setCastField = (field: CastField, value: string) => {
    setCastForm(prev => ({ ...prev, [field]: value }))
  }

  const resetCastForm = () => {
    setCastForm(emptyCastForm())
    setCastPresentInScene(undefined)
    setEditingCastId(null)
  }

  const startEditCast = (member: TavernCastMember) => {
    setEditingCastId(member.id)
    setCastPresentInScene(member.presentInScene)
    setCastForm({
      name: member.name,
      aliases: member.aliases.join(', '),
      roleSummary: member.roleSummary,
      motivation: member.motivation,
      personality: member.personality,
      appearance: member.appearance,
      outfit: member.outfit,
      speechStyle: member.speechStyle,
      relationships: member.relationships,
      relationshipStage: member.relationshipStage ?? '',
      mood: member.currentState?.mood ?? '',
      location: member.currentState?.location ?? '',
      condition: member.currentState?.condition ?? '',
    })
  }

  const resetMemoryForm = () => {
    setMemoryTitle('')
    setMemoryContent('')
    setMemoryKind('note')
    setMemoryPinned(true)
    setEditingMemoryId(null)
  }

  const handleImportScript = async () => {
    if (!scriptText.trim()) return
    setBusy(true)
    try {
      await tavernApi.importScript({
        title: scriptTitle.trim() || t('story.untitledScript'),
        rawText: scriptText,
      })
      setScriptTitle('')
      setScriptText('')
      onStatus(t('studio.scriptChunked'))
      await onReload()
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const handleRenameScript = async (sc: TavernScriptRecord) => {
    const title = (scriptDrafts[sc.id] ?? sc.title).trim()
    if (!title) return
    setBusy(true)
    try {
      await tavernApi.renameScript(sc.id, title)
      setScriptDrafts(prev => ({ ...prev, [sc.id]: undefined }))
      onStatus(t('studio.scriptRenamed'))
      await onReload()
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  /** Run a one-shot mutation, then reload; a failure goes to `onError`. */
  const handleSettle = (work: Promise<unknown>) => {
    void work.then(() => onReload())
      .catch((e: unknown) => { onError(e instanceof Error ? e.message : String(e)) })
  }

  /** Run a draft-backed cast patch, clearing the draft only after the server accepts it. */
  const handleCastDraftPatch = async (work: Promise<unknown>, onSuccess: () => void) => {
    setBusy(true)
    try {
      await work
      onSuccess()
      await onReload()
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const handleSaveMemory = async () => {
    if (!memoryContent.trim()) return
    setBusy(true)
    try {
      await tavernApi.upsertMemory(sessionId, {
        ...(editingMemoryId !== null ? { id: editingMemoryId } : {}),
        kind: memoryKind,
        title: memoryTitle.trim() || t('story.defaultMemoryTitle'),
        content: memoryContent,
        pinned: memoryPinned,
      })
      resetMemoryForm()
      onStatus(t('studio.memorySaved'))
      await onReload()
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const handleAiAssist = async (task: 'summarize' | 'cast', sourceText: string) => {
    // Both callers sit behind a button disabled on the same expression, so a
    // click can only arrive with non-blank text.
    /* v8 ignore next -- both trigger buttons disable on a blank source */
    if (!sourceText.trim()) return
    setBusy(true)
    try {
      const out = await tavernApi.runAiAssist(task, sourceText)
      if (task === 'summarize') {
        setMemoryTitle(prev => prev || t('studio.aiSummaryTitle'))
        setMemoryContent(out)
      } else {
        setCastForm(prev => ({ ...prev, roleSummary: out }))
      }
      onStatus(t('studio.aiAssistDone'))
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const handleSummarizeChapter = async () => {
    setBusy(true)
    try {
      const result = await tavernApi.summarizeChapter(sessionId, true)
      if (result.memory !== null) {
        onStatus(t('story.summarizeChapterDone', {
          start: String(result.memory.floorStart ?? 1),
          end: String(result.memory.floorEnd ?? result.totalFloors),
        }))
        await onReload()
      } else {
        onStatus(t('story.summarizeChapterNone'))
      }
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const handleExportStory = async (format: 'markdown' | 'txt') => {
    setBusy(true)
    try {
      const exported = await tavernApi.exportStory(sessionId, format)
      const text = exported.content ?? exported.markdown
      const mime = format === 'txt' ? 'text/plain;charset=utf-8' : 'text/markdown;charset=utf-8'
      const blob = new Blob([text], { type: mime })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = exported.filename
      link.click()
      URL.revokeObjectURL(url)
      onStatus(t('story.exportDone', {
        filename: exported.filename,
        floors: String(exported.floorCount ?? 0),
      }))
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const handleSaveCast = async () => {
    if (!castForm.name.trim()) return
    setBusy(true)
    try {
      const currentState = {
        ...(castForm.mood.trim() ? { mood: castForm.mood.trim() } : {}),
        ...(castForm.location.trim() ? { location: castForm.location.trim() } : {}),
        ...(castForm.condition.trim() ? { condition: castForm.condition.trim() } : {}),
      }
      await tavernApi.upsertCast(sessionId, {
        ...(editingCastId !== null ? { id: editingCastId } : {}),
        name: castForm.name.trim(),
        aliases: castForm.aliases.split(',').map(s => s.trim()).filter(Boolean),
        roleSummary: castForm.roleSummary,
        motivation: castForm.motivation,
        personality: castForm.personality,
        appearance: castForm.appearance,
        outfit: castForm.outfit,
        speechStyle: castForm.speechStyle,
        relationships: castForm.relationships,
        ...(castPresentInScene !== undefined ? { presentInScene: castPresentInScene } : {}),
        ...(castForm.relationshipStage.trim() ? { relationshipStage: castForm.relationshipStage.trim() } : {}),
        ...(Object.keys(currentState).length > 0 ? { currentState } : {}),
      })
      resetCastForm()
      onStatus(t('studio.castSaved'))
      await onReload()
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      {inspectScript !== null && (
        <div className={css.wideBackdrop} role="dialog" aria-modal="true" aria-label={inspectScript.title}>
          <div className={css.wideModal}>
            <div className={css.wideModalHeader}>
              <div className={css.wideModalTitle}>{inspectScript.title} ({chunkDrafts.length})</div>
              <button type="button" className={css.btn} onClick={() => { setInspectScript(null) }}>
                {t('common.close')}
              </button>
            </div>
            <div className={css.wideModalBody}>
              <div className={css.section}>
                {chunkDrafts.map((chunk, idx) => (
                  <div key={chunk.index} className={css.promptBlockCard}>
                    <div className={css.promptBlockHeader}>
                      <strong>#{idx + 1}</strong>
                      <input
                        type="text"
                        className={`${css.input} ${css.inputGrow}`}
                        value={chunk.title}
                        placeholder={t('story.chunkTitlePlaceholder')}
                        onChange={(e) => {
                          const title = e.target.value
                          setChunkDrafts(prev => prev.map((c, i) => (i === idx ? { ...c, title } : c)))
                        }}
                      />
                      <button
                        type="button"
                        className={css.btn}
                        disabled={busy}
                        onClick={() => { handleSettle(tavernApi.updateScriptCursor(inspectScript.id, idx)) }}
                      >
                        {t('story.jumpToChunk')}
                      </button>
                    </div>
                    <textarea
                      className={css.textarea}
                      value={chunk.text}
                      onChange={(e) => {
                        const text = e.target.value
                        setChunkDrafts(prev => prev.map((c, i) => (i === idx ? { ...c, text } : c)))
                      }}
                    />
                  </div>
                ))}
              </div>
            </div>
            <div className={css.wideModalFooter}>
              <button type="button" className={css.btn} disabled={busy} onClick={() => { setInspectScript(null) }}>
                {t('common.close')}
              </button>
              <button type="button" className={`${css.btn} ${css.btnPrimary}`} disabled={busy} onClick={() => { void saveScriptChunks() }}>
                {t('common.save')}
              </button>
            </div>
          </div>
        </div>
      )}
      <div className={css.section}>
        <div className={css.sectionTitle}>{t('story.scriptsTitle')}</div>
        <input
          type="text"
          className={css.input}
          value={scriptTitle}
          onChange={(e) => { setScriptTitle(e.target.value) }}
          aria-label={t('story.scriptTitle')}
          placeholder={t('story.scriptTitle')}
        />
        <textarea
          className={css.textarea}
          value={scriptText}
          onChange={(e) => { setScriptText(e.target.value) }}
          aria-label={t('story.scriptText')}
          placeholder={t('story.scriptText')}
        />
        <button type="button" className={`${css.btn} ${css.btnPrimary}`} disabled={busy} onClick={() => { void handleImportScript() }}>
          {t('story.importScript')}
        </button>
        {scripts.map((sc) => {
          const chunk = sc.chunks[sc.cursorIndex]
          return (
            <div key={sc.id} className={css.section}>
              <div className={css.row}>
                <strong>{sc.title}</strong>
                <span>{sc.cursorIndex + 1} / {sc.chunkCount}</span>
                <button
                  type="button"
                  className={css.btn}
                  disabled={busy || sc.cursorIndex <= 0}
                  onClick={() => { handleSettle(tavernApi.updateScriptCursor(sc.id, sc.cursorIndex - 1)) }}
                >
                  {t('story.prevChunk')}
                </button>
                <button
                  type="button"
                  className={css.btn}
                  disabled={busy || sc.cursorIndex + 1 >= sc.chunkCount}
                  onClick={() => { handleSettle(tavernApi.updateScriptCursor(sc.id, sc.cursorIndex + 1)) }}
                >
                  {t('story.nextChunk')}
                </button>
                <button
                  type="button"
                  className={css.btn}
                  disabled={busy}
                  onClick={() => { openScriptChunks(sc) }}
                >
                  {t('story.viewChunks')}
                </button>
                {onQuoteResource !== undefined && (
                  <button
                    type="button"
                    className={css.btn}
                    disabled={busy}
                    onClick={() => {
                      onQuoteResource(`@script("${sc.title}", id=${sc.id})`)
                      onStatus(t('studio.quotedSuccess'))
                    }}
                  >
                    {t('studio.quoteInChat')}
                  </button>
                )}
              </div>
              <div className={css.row}>
                <input
                  type="text"
                  className={css.input}
                  value={scriptDrafts[sc.id] ?? sc.title}
                  onChange={(e) => { setScriptDrafts(prev => ({ ...prev, [sc.id]: e.target.value })) }}
                  aria-label={t('story.renameScriptTitle')}
                />
                <button type="button" className={css.btn} disabled={busy} onClick={() => { void handleRenameScript(sc) }}>
                  {t('story.saveTitle')}
                </button>
                <button type="button" className={`${css.btn} ${css.btnDanger}`} disabled={busy} onClick={() => { handleSettle(tavernApi.deleteScript(sc.id)) }}>
                  {t('story.deleteScript')}
                </button>
              </div>
              {chunk !== undefined && <div className={css.cardPreview}>{chunk.title}: {chunk.text.slice(0, 140)}</div>}
            </div>
          )
        })}
      </div>

      <div className={css.section}>
        <div className={css.sectionTitle}>{t('story.memoriesTitle')}</div>
        <input
          type="text"
          className={css.input}
          value={memoryTitle}
          onChange={(e) => { setMemoryTitle(e.target.value) }}
          aria-label={t('story.memoryTitle')}
          placeholder={t('story.memoryTitle')}
        />
        <textarea
          className={css.textarea}
          value={memoryContent}
          onChange={(e) => { setMemoryContent(e.target.value) }}
          aria-label={t('story.memoryContent')}
          placeholder={t('story.memoryContent')}
        />
        <div className={css.row}>
          <label>
            {t('story.memoryKind')}
            <select
              className={css.input}
              value={memoryKind}
              aria-label={t('story.memoryKind')}
              onChange={(e) => { setMemoryKind(e.target.value as MemoryKind) }}
            >
              <option value="note">{t('story.memoryKindNote')}</option>
              <option value="summary">{t('story.memoryKindSummary')}</option>
              <option value="pinned">{t('story.memoryKindPinned')}</option>
            </select>
          </label>
          <label>
            <input
              type="checkbox"
              checked={memoryPinned}
              aria-label={t('story.memoryPinned')}
              onChange={(e) => { setMemoryPinned(e.target.checked) }}
            />
            {t('story.memoryPinned')}
          </label>
        </div>
        <div className={css.row}>
          <button type="button" className={`${css.btn} ${css.btnPrimary}`} disabled={busy} onClick={() => { void handleSaveMemory() }}>
            {t('story.addMemory')}
          </button>
          {editingMemoryId !== null && (
            <button type="button" className={css.btn} disabled={busy} onClick={resetMemoryForm}>
              {t('story.cancelEdit')}
            </button>
          )}
          <button
            type="button"
            className={css.btn}
            disabled={busy || !memoryContent.trim()}
            onClick={() => { void handleAiAssist('summarize', memoryContent) }}
          >
            {t('story.aiSummarize')}
          </button>
          <button
            type="button"
            className={css.btn}
            disabled={busy}
            onClick={() => { void handleSummarizeChapter() }}
          >
            {t('story.summarizeChapterNow')}
          </button>
          <button
            type="button"
            className={css.btn}
            disabled={busy}
            onClick={() => { void handleExportStory('markdown') }}
          >
            {t('story.exportMarkdown')}
          </button>
          <button
            type="button"
            className={css.btn}
            disabled={busy}
            onClick={() => { void handleExportStory('txt') }}
          >
            {t('story.exportTxt')}
          </button>
        </div>
        {memories.map((mem) => {
          const expanded = expandedMemoryIds.has(mem.id)
          const long = mem.content.length > 180
          return (
            <div key={mem.id} className={css.cardRow}>
              <div className={css.cardInfo}>
                <div className={css.cardName}>{mem.title}</div>
                {mem.kind === 'summary' && mem.floorStart !== undefined && mem.floorEnd !== undefined && (
                  <span
                    className={css.pillBtn}
                    data-testid="chapter-floor-badge"
                    data-start={mem.floorStart}
                    data-end={mem.floorEnd}
                  >
                    {t('story.chapterFloorRange', { start: mem.floorStart, end: mem.floorEnd })}
                  </span>
                )}
                <div className={css.cardPreview}>
                  {long && !expanded ? `${mem.content.slice(0, 180)}…` : mem.content}
                  {long && (
                    <button
                      type="button"
                      className={css.btn}
                      onClick={() => {
                        setExpandedMemoryIds((prev) => {
                          const next = new Set(prev)
                          if (next.has(mem.id)) next.delete(mem.id)
                          else next.add(mem.id)
                          return next
                        })
                      }}
                    >
                      {expanded ? t('story.collapseMemory') : t('story.expandMemory')}
                    </button>
                  )}
                </div>
              </div>
              <button
                type="button"
                className={css.btn}
                disabled={busy}
                onClick={() => {
                  setEditingMemoryId(mem.id)
                  setMemoryTitle(mem.title)
                  setMemoryContent(mem.content)
                  setMemoryKind(mem.kind)
                  setMemoryPinned(mem.pinned)
                }}
              >
                {t('story.edit')}
              </button>
              <button
                type="button"
                className={`${css.btn} ${css.btnDanger}`}
                aria-label={t('status.remove')}
                onClick={() => { handleSettle(tavernApi.deleteMemory(sessionId, mem.id)) }}
              >
                {t('common.removeGlyph')}
              </button>
            </div>
          )
        })}
      </div>

      <div className={css.section}>
        <div className={css.sectionTitle}>{t('story.castTitle')}</div>
        <input
          type="text"
          className={css.input}
          value={castForm.name}
          onChange={(e) => { setCastField('name', e.target.value) }}
          aria-label={t('story.castName')}
          placeholder={t('story.castName')}
        />
        <input
          type="text"
          className={css.input}
          value={castForm.aliases}
          onChange={(e) => { setCastField('aliases', e.target.value) }}
          aria-label={t('story.castAliases')}
          placeholder={t('story.castAliases')}
        />
        <input
          type="text"
          className={css.input}
          value={castForm.roleSummary}
          onChange={(e) => { setCastField('roleSummary', e.target.value) }}
          aria-label={t('story.castRole')}
          placeholder={t('story.castRole')}
        />
        <input
          type="text"
          className={css.input}
          value={castForm.motivation}
          onChange={(e) => { setCastField('motivation', e.target.value) }}
          aria-label={t('story.castMotivation')}
          placeholder={t('story.castMotivation')}
        />
        <input
          type="text"
          className={css.input}
          value={castForm.personality}
          onChange={(e) => { setCastField('personality', e.target.value) }}
          aria-label={t('story.castPersonality')}
          placeholder={t('story.castPersonality')}
        />
        <input
          type="text"
          className={css.input}
          value={castForm.appearance}
          onChange={(e) => { setCastField('appearance', e.target.value) }}
          aria-label={t('story.castAppearance')}
          placeholder={t('story.castAppearance')}
        />
        <input
          type="text"
          className={css.input}
          value={castForm.outfit}
          onChange={(e) => { setCastField('outfit', e.target.value) }}
          aria-label={t('story.castOutfit')}
          placeholder={t('story.castOutfit')}
        />
        <input
          type="text"
          className={css.input}
          value={castForm.speechStyle}
          onChange={(e) => { setCastField('speechStyle', e.target.value) }}
          aria-label={t('story.castStyle')}
          placeholder={t('story.castStyle')}
        />
        <input
          type="text"
          className={css.input}
          value={castForm.relationships}
          onChange={(e) => { setCastField('relationships', e.target.value) }}
          aria-label={t('story.castRelationships')}
          placeholder={t('story.castRelationships')}
        />
        <div className={css.row}>
          <input
            type="text"
            className={`${css.input} ${css.inputGrow}`}
            value={castForm.relationshipStage}
            onChange={(e) => { setCastField('relationshipStage', e.target.value) }}
            aria-label={t('story.castStage')}
            placeholder={t('story.castStage')}
          />
          <label className={css.row}>
            <input
              type="checkbox"
              checked={castPresentInScene === true}
              onChange={(e) => { setCastPresentInScene(e.target.checked) }}
            />
            <span>{t('story.castPresent')}</span>
          </label>
        </div>
        <div className={css.row}>
          <input
            type="text"
            className={`${css.input} ${css.inputGrow}`}
            value={castForm.mood}
            onChange={(e) => { setCastField('mood', e.target.value) }}
            aria-label={t('story.castMood')}
            placeholder={t('story.castMood')}
          />
          <input
            type="text"
            className={`${css.input} ${css.inputGrow}`}
            value={castForm.location}
            onChange={(e) => { setCastField('location', e.target.value) }}
            aria-label={t('story.castLocation')}
            placeholder={t('story.castLocation')}
          />
          <input
            type="text"
            className={`${css.input} ${css.inputGrow}`}
            value={castForm.condition}
            onChange={(e) => { setCastField('condition', e.target.value) }}
            aria-label={t('story.castCondition')}
            placeholder={t('story.castCondition')}
          />
        </div>
        <div className={css.row}>
          <button type="button" className={`${css.btn} ${css.btnPrimary}`} disabled={busy} onClick={() => { void handleSaveCast() }}>
            {t('story.addCast')}
          </button>
          {editingCastId !== null && (
            <button type="button" className={css.btn} disabled={busy} onClick={resetCastForm}>
              {t('story.cancelEdit')}
            </button>
          )}
          <button
            type="button"
            className={css.btn}
            disabled={busy || !(castForm.roleSummary || castForm.name).trim()}
            onClick={() => { void handleAiAssist('cast', `${castForm.name}\n${castForm.roleSummary}`) }}
          >
            {t('story.aiExtractCast')}
          </button>
        </div>
        {cast.map(member => (
          <div key={member.id} className={css.promptBlockCard}>
            <div className={css.cardRow}>
              <div className={css.cardInfo}>
                <div className={css.cardName}>
                  {member.name}
                  {member.relationshipStage ? ` · ${member.relationshipStage}` : ''}
                </div>
                <div className={css.cardPreview}>
                  {[
                    member.roleSummary || member.speechStyle,
                    member.currentState?.mood,
                    member.currentState?.location,
                    member.currentState?.condition,
                  ].filter(Boolean).join(' · ')}
                </div>
              </div>
              <button
                type="button"
                className={css.btn}
                disabled={busy}
                onClick={() => {
                  handleSettle(tavernApi.patchCast(sessionId, member.id, { presentInScene: member.presentInScene !== true }))
                }}
              >
                {member.presentInScene === true ? t('story.castPresent') : t('story.castOffScene')}
              </button>
              <button type="button" className={css.btn} disabled={busy} onClick={() => { startEditCast(member) }}>
                {t('story.edit')}
              </button>
              <button
                type="button"
                className={`${css.btn} ${css.btnDanger}`}
                aria-label={t('status.remove')}
                disabled={busy}
                onClick={() => { handleSettle(tavernApi.deleteCast(sessionId, member.id)) }}
              >
                {t('common.removeGlyph')}
              </button>
            </div>
            {(member.secrets ?? []).length > 0 && (
              <div className={css.row} style={{ flexWrap: 'wrap' }}>
                {(member.secrets ?? []).map(secret => (
                  <button
                    key={secret.id}
                    type="button"
                    className={css.dockPill}
                    disabled={busy}
                    onClick={() => {
                      handleSettle(tavernApi.patchCast(sessionId, member.id, {
                        upsertSecrets: [{ id: secret.id, text: secret.text, revealed: !secret.revealed }],
                      }))
                    }}
                  >
                    {secret.revealed ? t('story.castSecretRevealed') : t('story.castSecretHidden')}: {secret.text}
                  </button>
                ))}
              </div>
            )}
            {(member.milestones ?? []).length > 0 && (
              <div className={css.cardPreview}>
                {(member.milestones ?? []).slice(-3).map(ms => (
                  <div key={ms.id}>• {ms.summary}</div>
                ))}
              </div>
            )}
            <div className={css.row}>
              <input
                type="text"
                className={`${css.input} ${css.inputGrow}`}
                value={milestoneDrafts[member.id] ?? ''}
                onChange={(e) => { setMilestoneDrafts(prev => ({ ...prev, [member.id]: e.target.value })) }}
                placeholder={t('story.castMilestonePlaceholder')}
              />
              <button
                type="button"
                className={css.btn}
                disabled={busy || !(milestoneDrafts[member.id] ?? '').trim()}
                onClick={() => {
                  const summary = (milestoneDrafts[member.id] ?? '').trim()
                  void handleCastDraftPatch(
                    tavernApi.patchCast(sessionId, member.id, { addMilestones: [{ summary }] }),
                    () => { setMilestoneDrafts(prev => ({ ...prev, [member.id]: '' })) },
                  )
                }}
              >
                {t('story.castAddMilestone')}
              </button>
            </div>
            <div className={css.row}>
              <input
                type="text"
                className={`${css.input} ${css.inputGrow}`}
                value={secretDrafts[member.id] ?? ''}
                onChange={(e) => { setSecretDrafts(prev => ({ ...prev, [member.id]: e.target.value })) }}
                placeholder={t('story.castSecretPlaceholder')}
              />
              <button
                type="button"
                className={css.btn}
                disabled={busy || !(secretDrafts[member.id] ?? '').trim()}
                onClick={() => {
                  const text = (secretDrafts[member.id] ?? '').trim()
                  void handleCastDraftPatch(
                    tavernApi.patchCast(sessionId, member.id, { upsertSecrets: [{ text, revealed: false }] }),
                    () => { setSecretDrafts(prev => ({ ...prev, [member.id]: '' })) },
                  )
                }}
              >
                {t('story.castAddSecret')}
              </button>
            </div>
          </div>
        ))}
      </div>
    </>
  )
}
