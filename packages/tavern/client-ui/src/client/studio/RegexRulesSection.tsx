import { useDeferredValue, useMemo, useState, type ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import {
  TAVERN_PROMPT_PLACEMENT,
  TAVERN_REGEX_PLACEMENT,
  type TavernRegexRule,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import { applyTavernRegex, hasCatastrophicBacktracking } from '@deepseek-ai/dsh-tavern-domain-engine/regex-engine'
import { tavernApi } from '../api.ts'
import type { TAVERN_UI_NS } from '../locales.ts'
import css from '../tavern-ui.module.css'
import { togglePlacement } from './world-entry-utils.ts'

/** Props for the global regex rules CRUD and live sandbox section. */
export interface RegexRulesSectionProps {
  readonly regexRules: readonly TavernRegexRule[]
  readonly busy: boolean
  readonly onBusyChange: (busy: boolean) => void
  readonly onReload: () => Promise<void>
  readonly onStatus: (msg: string) => void
  readonly onError: (msg: string) => void
  readonly t: TranslateNS<typeof TAVERN_UI_NS>
}

/**
 * 全局正则脚本增删改与浏览器端内置实时预览沙盒区块。
 * @param props - 正则规则列表、共享忙碌状态及刷新/提示回调。
 * @returns 正则规则编辑与测试区节点。
 */
export function RegexRulesSection({
  regexRules,
  busy,
  onBusyChange,
  onReload,
  onStatus,
  onError,
  t,
}: RegexRulesSectionProps): ReactNode {
  const [ruleName, setRuleName] = useState('')
  const [findRegex, setFindRegex] = useState('')
  const [replaceString, setReplaceString] = useState('')
  // The placement numbers the form edits; numbers it does not show stay on the rule.
  const [rulePlacement, setRulePlacement] = useState<number[]>([
    TAVERN_REGEX_PLACEMENT.USER_INPUT,
    TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
  ])
  const [ruleDisabled, setRuleDisabled] = useState(false)
  const [ruleMarkdownOnly, setRuleMarkdownOnly] = useState(false)
  const [rulePromptOnly, setRulePromptOnly] = useState(false)
  const [ruleRunOnEdit, setRuleRunOnEdit] = useState(true)
  const [editingRuleId, setEditingRuleId] = useState<string | null>(null)
  const [testInput, setTestInput] = useState('')
  const deferredTestInput = useDeferredValue(testInput)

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

  const saveRegexRule = async () => {
    if (!findRegex.trim()) return
    onBusyChange(true)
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
      onBusyChange(false)
    }
  }

  const deleteRegexRule = (rule: TavernRegexRule) => {
    void tavernApi.deleteRegexRule(rule.id)
      .then(() => onReload())
      .catch((e: unknown) => { onError(e instanceof Error ? e.message : String(e)) })
  }

  return (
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
            onChange={(e) => {
              setRulePlacement(prev => togglePlacement(prev, TAVERN_REGEX_PLACEMENT.USER_INPUT, e.target.checked))
            }}
          />
          {t('regex.placementUserInput')}
        </label>
        <label>
          <input
            type="checkbox"
            aria-label={t('regex.placementAiOutput')}
            checked={rulePlacement.includes(TAVERN_REGEX_PLACEMENT.AI_OUTPUT)}
            onChange={(e) => {
              setRulePlacement(prev => togglePlacement(prev, TAVERN_REGEX_PLACEMENT.AI_OUTPUT, e.target.checked))
            }}
          />
          {t('regex.placementAiOutput')}
        </label>
        <label>
          <input
            type="checkbox"
            aria-label={t('regex.placementPrompt')}
            checked={rulePlacement.includes(TAVERN_PROMPT_PLACEMENT)}
            onChange={(e) => {
              setRulePlacement(prev => togglePlacement(prev, TAVERN_PROMPT_PLACEMENT, e.target.checked))
            }}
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
        <button
          type="button"
          className={`${css.btn} ${css.btnPrimary}`}
          disabled={busy}
          onClick={() => { void saveRegexRule() }}
        >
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
  )
}
