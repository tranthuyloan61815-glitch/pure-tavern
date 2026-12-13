import { useState, type ReactNode } from 'react'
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
}

/** 长篇剧本分块游标、剧情记忆摘要（含 Host AI 辅助）与 NPC 档案页签。 */
export function StoryCastTab({
  sessionId, scripts, memories, cast, t, onReload, onStatus, onError,
}: StoryCastTabProps): ReactNode {
  const [scriptTitle, setScriptTitle] = useState('')
  const [scriptText, setScriptText] = useState('')
  const [memoryTitle, setMemoryTitle] = useState('')
  const [memoryContent, setMemoryContent] = useState('')
  const [castName, setCastName] = useState('')
  const [castRole, setCastRole] = useState('')
  const [castStyle, setCastStyle] = useState('')
  const [busy, setBusy] = useState(false)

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

  const handleSaveMemory = async () => {
    if (!memoryContent.trim()) return
    setBusy(true)
    try {
      await tavernApi.upsertMemory(sessionId, {
        kind: 'note',
        title: memoryTitle.trim() || t('story.defaultMemoryTitle'),
        content: memoryContent,
        pinned: true,
      })
      setMemoryTitle('')
      setMemoryContent('')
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
        setCastRole(out)
      }
      onStatus(t('studio.aiAssistDone'))
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const handleSaveCast = async () => {
    if (!castName.trim()) return
    setBusy(true)
    try {
      await tavernApi.upsertCast(sessionId, {
        name: castName.trim(),
        roleSummary: castRole,
        speechStyle: castStyle,
      })
      setCastName('')
      setCastRole('')
      setCastStyle('')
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
                  onClick={() => {
                    void tavernApi.updateScriptCursor(sc.id, sc.cursorIndex - 1)
                      .then(() => onReload())
                      .catch((e: unknown) => { onError(e instanceof Error ? e.message : String(e)) })
                  }}
                >
                  {t('story.prevChunk')}
                </button>
                <button
                  type="button"
                  className={css.btn}
                  disabled={busy || sc.cursorIndex + 1 >= sc.chunkCount}
                  onClick={() => {
                    void tavernApi.updateScriptCursor(sc.id, sc.cursorIndex + 1)
                      .then(() => onReload())
                      .catch((e: unknown) => { onError(e instanceof Error ? e.message : String(e)) })
                  }}
                >
                  {t('story.nextChunk')}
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
          <button type="button" className={`${css.btn} ${css.btnPrimary}`} disabled={busy} onClick={() => { void handleSaveMemory() }}>
            {t('story.addMemory')}
          </button>
          <button
            type="button"
            className={css.btn}
            disabled={busy || !memoryContent.trim()}
            onClick={() => { void handleAiAssist('summarize', memoryContent) }}
          >
            {t('story.aiSummarize')}
          </button>
        </div>
        {memories.map(mem => (
          <div key={mem.id} className={css.cardRow}>
            <div className={css.cardInfo}>
              <div className={css.cardName}>{mem.title}</div>
              <div className={css.cardPreview}>{mem.content}</div>
            </div>
            <button
              type="button"
              className={`${css.btn} ${css.btnDanger}`}
              aria-label={t('status.remove')}
              onClick={() => {
                void tavernApi.deleteMemory(sessionId, mem.id)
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
        <div className={css.sectionTitle}>{t('story.castTitle')}</div>
        <input
          type="text"
          className={css.input}
          value={castName}
          onChange={(e) => { setCastName(e.target.value) }}
          aria-label={t('story.castName')}
          placeholder={t('story.castName')}
        />
        <input
          type="text"
          className={css.input}
          value={castRole}
          onChange={(e) => { setCastRole(e.target.value) }}
          aria-label={t('story.castRole')}
          placeholder={t('story.castRole')}
        />
        <input
          type="text"
          className={css.input}
          value={castStyle}
          onChange={(e) => { setCastStyle(e.target.value) }}
          aria-label={t('story.castStyle')}
          placeholder={t('story.castStyle')}
        />
        <div className={css.row}>
          <button type="button" className={`${css.btn} ${css.btnPrimary}`} disabled={busy} onClick={() => { void handleSaveCast() }}>
            {t('story.addCast')}
          </button>
          <button
            type="button"
            className={css.btn}
            disabled={busy || !(castRole || castName).trim()}
            onClick={() => { void handleAiAssist('cast', `${castName}\n${castRole}`) }}
          >
            {t('story.aiExtractCast')}
          </button>
        </div>
        {cast.map(member => (
          <div key={member.id} className={css.cardRow}>
            <div className={css.cardInfo}>
              <div className={css.cardName}>{member.name}</div>
              <div className={css.cardPreview}>{member.roleSummary || member.speechStyle}</div>
            </div>
          </div>
        ))}
      </div>
    </>
  )
}
