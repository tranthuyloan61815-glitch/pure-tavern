import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type { TavernScriptRecord } from '@deepseek-ai/dsh-tavern-asset-library/types'
import { tavernApi } from '../api.ts'
import type { TAVERN_UI_NS } from '../locales.ts'
import css from '../tavern-ui.module.css'

interface StoryScriptsSectionProps {
  readonly sessionId?: string | undefined
  readonly scripts: readonly TavernScriptRecord[]
  readonly focusScriptId?: string | undefined
  readonly t: TranslateNS<typeof TAVERN_UI_NS>
  readonly busy: boolean
  readonly onBusyChange: (busy: boolean) => void
  readonly onSettle: (work: Promise<unknown>) => void
  readonly onReload: () => Promise<void>
  readonly onStatus: (msg: string) => void
  readonly onError: (msg: string) => void
  readonly onQuoteResource?: ((refText: string) => void) | undefined
}

/**
 * 剧本导入、分幕编辑与游标导航。每次聚焦新剧本时打开分幕编辑器，刷新列表时保留未保存的草稿。
 * @param props 剧本列表、聚焦目标及与记忆和演员表共用的操作回调。
 * @returns 剧本区域及当前打开的分幕编辑器。
 */
export function StoryScriptsSection({
  sessionId, scripts, focusScriptId, t, busy, onBusyChange, onSettle, onReload, onStatus, onError, onQuoteResource,
}: StoryScriptsSectionProps): ReactNode {
  const [scriptTitle, setScriptTitle] = useState('')
  const [scriptText, setScriptText] = useState('')
  const [scriptDrafts, setScriptDrafts] = useState<Record<string, string | undefined>>({})
  const [inspectScript, setInspectScript] = useState<TavernScriptRecord | null>(null)
  const [chunkDrafts, setChunkDrafts] = useState<Array<{ index: number; title: string; text: string }>>([])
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

  const setCursor = (scriptId: string, cursorIndex: number) => {
    onSettle(sessionId
      ? tavernApi.setSessionScriptCursor(sessionId, scriptId, cursorIndex)
      : tavernApi.updateScriptCursor(scriptId, cursorIndex))
  }

  const saveScriptChunks = async () => {
    if (inspectScript === null) return
    onBusyChange(true)
    try {
      await tavernApi.updateScriptChunks(inspectScript.id, chunkDrafts)
      setInspectScript(null)
      onStatus(t('story.chunksSaved'))
      await onReload()
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      onBusyChange(false)
    }
  }

  const handleImportScript = async () => {
    if (!scriptText.trim()) return
    onBusyChange(true)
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
      onBusyChange(false)
    }
  }

  const handleRenameScript = async (sc: TavernScriptRecord) => {
    const title = (scriptDrafts[sc.id] ?? sc.title).trim()
    if (!title) return
    onBusyChange(true)
    try {
      await tavernApi.renameScript(sc.id, title)
      setScriptDrafts(prev => ({ ...prev, [sc.id]: undefined }))
      onStatus(t('studio.scriptRenamed'))
      await onReload()
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      onBusyChange(false)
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
                        onClick={() => { setCursor(inspectScript.id, idx) }}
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
                  onClick={() => { setCursor(sc.id, sc.cursorIndex - 1) }}
                >
                  {t('story.prevChunk')}
                </button>
                <button
                  type="button"
                  className={css.btn}
                  disabled={busy || sc.cursorIndex + 1 >= sc.chunkCount}
                  onClick={() => { setCursor(sc.id, sc.cursorIndex + 1) }}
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
                <button
                  type="button"
                  className={`${css.btn} ${css.btnDanger}`}
                  disabled={busy}
                  onClick={() => { onSettle(tavernApi.deleteScript(sc.id)) }}
                >
                  {t('story.deleteScript')}
                </button>
              </div>
              {chunk !== undefined && <div className={css.cardPreview}>{chunk.title}: {chunk.text.slice(0, 140)}</div>}
            </div>
          )
        })}
      </div>
    </>
  )
}
