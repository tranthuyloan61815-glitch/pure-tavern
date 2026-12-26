import { useState, type ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type { TavernWritingSceneType, TavernWritingSkill } from '@deepseek-ai/dsh-tavern-asset-library/types'
import { tavernApi } from '../api.ts'
import type { TAVERN_UI_NS } from '../locales.ts'
import css from '../tavern-ui.module.css'

export interface WritingSkillsSectionProps {
  readonly skills: readonly TavernWritingSkill[]
  readonly activeScenario?: { readonly workspaceId: string; readonly title: string } | undefined
  readonly t: TranslateNS<typeof TAVERN_UI_NS>
  readonly onReload: () => Promise<void>
  readonly onStatus: (msg: string) => void
  readonly onError: (msg: string) => void
}

/** The scene types in the order the filter chips and form select render them. */
const SCENE_TYPES: readonly TavernWritingSceneType[] = [
  'dialogue', 'combat', 'mystery', 'romance', 'atmosphere', 'crisis', 'custom',
]

/** The scene filter values, including the unfiltered `all` option. */
type SceneFilter = 'all' | TavernWritingSceneType

/** Editable fields held by the inline create/edit form. */
interface SkillForm {
  readonly name: string
  readonly sceneType: TavernWritingSceneType
  readonly priority: string
  readonly description: string
  readonly triggers: string
  readonly instructions: string
  readonly scenarioId: string
}

/** An empty form for creating a new writing skill. */
function emptySkillForm(): SkillForm {
  return {
    name: '',
    sceneType: 'dialogue',
    priority: '50',
    description: '',
    triggers: '',
    instructions: '',
    scenarioId: '',
  }
}

/** Fill the inline form from a stored writing skill. */
function skillToForm(skill: TavernWritingSkill): SkillForm {
  return {
    name: skill.name,
    sceneType: skill.sceneType,
    priority: String(skill.priority),
    description: skill.description,
    triggers: skill.triggers.join(', '),
    instructions: skill.instructions,
    scenarioId: skill.scenarioId ?? '',
  }
}

/** Resolve the localized label for a scene type. */
function sceneLabel(t: TranslateNS<typeof TAVERN_UI_NS>, sceneType: TavernWritingSceneType): string {
  switch (sceneType) {
    case 'dialogue': return t('skills.sceneDialogue')
    case 'combat': return t('skills.sceneCombat')
    case 'mystery': return t('skills.sceneMystery')
    case 'romance': return t('skills.sceneRomance')
    case 'atmosphere': return t('skills.sceneAtmosphere')
    case 'crisis': return t('skills.sceneCrisis')
    case 'custom': return t('skills.sceneCustom')
  }
}

/** 分场景写作技巧列表与内联创建/编辑表单。 */
export function WritingSkillsSection({
  skills, activeScenario, t, onReload, onStatus, onError,
}: WritingSkillsSectionProps): ReactNode {
  const [filter, setFilter] = useState<SceneFilter>('all')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [form, setForm] = useState<SkillForm>(emptySkillForm)
  const [busy, setBusy] = useState(false)

  const setField = <K extends keyof SkillForm>(field: K, value: SkillForm[K]) => {
    setForm(prev => ({ ...prev, [field]: value }))
  }

  const closeForm = () => {
    setEditingId(null)
    setCreating(false)
    setForm(emptySkillForm())
  }

  const openCreate = () => {
    setEditingId(null)
    setCreating(true)
    setForm(emptySkillForm())
  }

  const openEdit = (skill: TavernWritingSkill) => {
    setCreating(false)
    setEditingId(skill.id)
    setForm(skillToForm(skill))
  }

  const runMutation = async (operation: () => Promise<void>) => {
    setBusy(true)
    try {
      await operation()
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const handleSave = async () => {
    const name = form.name.trim()
    const instructions = form.instructions.trim()
    if (!name || !instructions) return
    const parsedPriority = Number(form.priority.trim())
    const priority = Number.isFinite(parsedPriority) ? parsedPriority : 0
    const triggers = form.triggers.split(',').map(s => s.trim()).filter(Boolean)
    const editingSkill = editingId !== null ? skills.find(skill => skill.id === editingId) : undefined
    await runMutation(async () => {
      await tavernApi.upsertWritingSkill({
        ...(editingId !== null ? { id: editingId } : {}),
        ...(editingSkill?.isBuiltin === true ? { isBuiltin: true } : {}),
        name,
        sceneType: form.sceneType,
        priority,
        description: form.description.trim(),
        triggers,
        instructions,
        ...(form.scenarioId !== '' ? { scenarioId: form.scenarioId } : editingSkill?.scenarioId ? { scenarioId: null } : {}),
      })
      onStatus(t('skills.saved'))
      closeForm()
      await onReload()
    })
  }

  const handleToggle = async (skill: TavernWritingSkill, next: boolean) => {
    await runMutation(async () => {
      await tavernApi.upsertWritingSkill({ ...skill, enabled: next })
      await onReload()
    })
  }

  const handleDelete = async (skill: TavernWritingSkill) => {
    await runMutation(async () => {
      await tavernApi.deleteWritingSkill(skill.id)
      onStatus(t('skills.deleted'))
      await onReload()
    })
  }

  const visibleSkills = filter === 'all' ? skills : skills.filter(skill => skill.sceneType === filter)
  const showForm = creating || editingId !== null

  return (
    <div className={css.section}>
      <div className={css.controlRow}>
        <div>
          <div className={css.panelHeaderTitle}>{t('skills.title')}</div>
          <div className={css.controlLabel}>{t('skills.subtitle')}</div>
        </div>
        <button type="button" className={`${css.btn} ${css.btnPrimary}`} disabled={busy} onClick={openCreate}>
          {t('skills.addNew')}
        </button>
      </div>

      <div className={css.pillList}>
        <button
          type="button"
          className={css.pillBtn}
          data-selected={filter === 'all' ? 'true' : undefined}
          onClick={() => { setFilter('all') }}
        >
          {t('skills.filterAll')}
        </button>
        {SCENE_TYPES.map(sceneType => (
          <button
            key={sceneType}
            type="button"
            className={css.pillBtn}
            data-selected={filter === sceneType ? 'true' : undefined}
            onClick={() => { setFilter(sceneType) }}
          >
            {sceneLabel(t, sceneType)}
          </button>
        ))}
      </div>

      {showForm && (
        <div className={css.subSection}>
          <div className={css.fieldGroup}>
            <label className={css.fieldLabel} htmlFor="tavern-skill-name">{t('skills.name')}</label>
            <input
              id="tavern-skill-name"
              type="text"
              className={css.input}
              aria-label={t('skills.name')}
              value={form.name}
              onChange={(e) => { setField('name', e.target.value) }}
            />
          </div>
          <div className={css.row}>
            <div className={css.fieldGroup}>
              <label className={css.fieldLabel} htmlFor="tavern-skill-scene">{t('skills.sceneType')}</label>
              <select
                id="tavern-skill-scene"
                className={css.select}
                aria-label={t('skills.sceneType')}
                value={form.sceneType}
                onChange={(e) => { setField('sceneType', e.target.value as TavernWritingSceneType) }}
              >
                {SCENE_TYPES.map(sceneType => (
                  <option key={sceneType} value={sceneType}>{sceneLabel(t, sceneType)}</option>
                ))}
              </select>
            </div>
            <div className={css.fieldGroup}>
              <label className={css.fieldLabel} htmlFor="tavern-skill-priority">{t('skills.priority')}</label>
              <input
                id="tavern-skill-priority"
                type="number"
                className={css.input}
                aria-label={t('skills.priority')}
                value={form.priority}
                onChange={(e) => { setField('priority', e.target.value) }}
              />
            </div>
          </div>
          <div className={css.fieldGroup}>
            <label className={css.fieldLabel} htmlFor="tavern-skill-description">{t('skills.description')}</label>
            <input
              id="tavern-skill-description"
              type="text"
              className={css.input}
              aria-label={t('skills.description')}
              value={form.description}
              onChange={(e) => { setField('description', e.target.value) }}
            />
          </div>
          <div className={css.fieldGroup}>
            <label className={css.fieldLabel} htmlFor="tavern-skill-triggers">{t('skills.triggers')}</label>
            <input
              id="tavern-skill-triggers"
              type="text"
              className={css.input}
              aria-label={t('skills.triggers')}
              value={form.triggers}
              onChange={(e) => { setField('triggers', e.target.value) }}
            />
          </div>
          {activeScenario !== undefined && (
            <div className={css.fieldGroup}>
              <label className={css.fieldLabel} htmlFor="tavern-skill-scope">{t('skills.scopeLabel')}</label>
              <select
                id="tavern-skill-scope"
                className={css.select}
                aria-label={t('skills.scopeLabel')}
                value={form.scenarioId}
                onChange={(e) => { setField('scenarioId', e.target.value) }}
              >
                <option value="">{t('skills.scopeGlobal')}</option>
                <option value={activeScenario.workspaceId}>
                  {t('skills.scopeScenario', { name: activeScenario.title })}
                </option>
              </select>
            </div>
          )}
          <div className={css.fieldGroup}>
            <label className={css.fieldLabel} htmlFor="tavern-skill-instructions">{t('skills.instructions')}</label>
            <textarea
              id="tavern-skill-instructions"
              className={css.textarea}
              aria-label={t('skills.instructions')}
              value={form.instructions}
              onChange={(e) => { setField('instructions', e.target.value) }}
            />
          </div>
          <div className={css.row}>
            <button type="button" className={`${css.btn} ${css.btnPrimary}`} disabled={busy} onClick={() => { void handleSave() }}>
              {t('skills.save')}
            </button>
            <button type="button" className={css.btn} disabled={busy} onClick={closeForm}>
              {t('skills.cancel')}
            </button>
          </div>
        </div>
      )}

      <div className={css.cardGrid}>
        {visibleSkills.length === 0 && <div className={css.controlLabel}>{t('skills.empty')}</div>}
        {visibleSkills.map(skill => (
          <div key={skill.id} className={css.cardRow}>
            <label className={css.toggleRow}>
              <input
                type="checkbox"
                checked={skill.enabled}
                disabled={busy}
                aria-label={skill.name}
                onChange={(e) => { void handleToggle(skill, e.target.checked) }}
              />
            </label>
            <div className={css.cardInfo}>
              <div className={css.row}>
                <span className={css.cardName}>{skill.name}</span>
                {skill.isBuiltin === true && <span className={css.scenarioTag}>{t('skills.builtinBadge')}</span>}
                {skill.scenarioId !== undefined && skill.scenarioId !== '' && (
                  <span className={css.scenarioTag}>{t('skills.scenarioBadge')}</span>
                )}
                <span className={css.scenarioTag}>{sceneLabel(t, skill.sceneType)}</span>
                <span className={css.controlLabel}>{skill.priority}</span>
              </div>
              <div className={css.cardPreview}>{skill.description}</div>
              {skill.triggers.length > 0 && (
                <div className={css.pillList}>
                  {skill.triggers.map(trigger => (
                    <span key={trigger} className={css.scenarioTag}>{trigger}</span>
                  ))}
                </div>
              )}
            </div>
            <div className={css.row}>
              <button type="button" className={css.btn} disabled={busy} onClick={() => { openEdit(skill) }}>
                {t('cards.edit')}
              </button>
              <button
                type="button"
                className={`${css.btn} ${css.btnDanger}`}
                disabled={busy}
                onClick={() => { void handleDelete(skill) }}
              >
                {skill.isBuiltin === true ? t('skills.resetBuiltin') : t('cards.delete')}
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
