// @vitest-environment jsdom
/** The inline writing-skills section: rendering, scene filters, toggles, and CRUD actions. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { TavernWritingSceneType, TavernWritingSkill } from '@deepseek-ai/dsh-tavern-asset-library/types'
import { WritingSkillsSection } from '../src/client/studio/WritingSkillsSection.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const t = makeTranslate(zh)

/** One stored writing skill with the fields the section reads. */
function skill(overrides: Partial<TavernWritingSkill> & Pick<TavernWritingSkill, 'id' | 'name'>): TavernWritingSkill {
  return {
    sceneType: 'dialogue',
    description: '默认简述',
    triggers: [],
    instructions: '默认写作指导',
    priority: 50,
    enabled: true,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  }
}

/** Render the section with recording callbacks. */
function renderSection(
  skills: readonly TavernWritingSkill[],
  activeScenario?: { readonly workspaceId: string; readonly title: string },
) {
  const onReload = vi.fn(() => Promise.resolve())
  const onStatus = vi.fn()
  const onError = vi.fn()
  const view = render(
    <WritingSkillsSection
      skills={skills}
      activeScenario={activeScenario}
      t={t}
      onReload={onReload}
      onStatus={onStatus}
      onError={onError}
    />,
  )
  return { ...view, onReload, onStatus, onError }
}

/** Stub `fetch` with a response and return the recorded calls. */
function stubFetch(respond: () => Promise<Response>) {
  const fetchMock = vi.fn((_input: string | URL | Request, _init?: RequestInit) => respond())
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

/** Find a button by exact localized text. */
function buttonByText(container: HTMLElement, label: string): HTMLButtonElement {
  const found = Array.from(container.querySelectorAll('button')).find(b => b.textContent === label)
  if (found === undefined) throw new Error(`no button with label ${label}`)
  return found
}

/** Find the skill card containing the given name. */
function cardByName(container: HTMLElement, name: string): HTMLElement {
  const found = Array.from(container.querySelectorAll('[class*="cardRow"]'))
    .find(el => el.textContent?.includes(name))
  if (found === undefined) throw new Error(`no card containing ${name}`)
  return found as HTMLElement
}

/** Read the JSON body of a recorded fetch call. */
function bodyOf(call: readonly [string | URL | Request, (RequestInit | undefined)?]): Record<string, unknown> {
  return JSON.parse((call[1]?.body as string)) as Record<string, unknown>
}

const SAMPLE_SKILLS: readonly TavernWritingSkill[] = [
  skill({ id: 's1', name: '对白拉扯技巧', sceneType: 'dialogue', description: '短句交锋', triggers: ['对白', '沉默'], priority: 80 }),
  skill({ id: 's2', name: '悬疑推理技巧', sceneType: 'mystery', description: '埋线索', triggers: ['线索'], priority: 60, enabled: false }),
  skill({ id: 's3', name: '内置动作技巧', sceneType: 'combat', isBuiltin: true, description: '动作节奏', triggers: ['交锋'], priority: 90 }),
]

describe('WritingSkillsSection', () => {
  it('renders the header, scene chips, and all skills with their details', () => {
    const { container } = renderSection(SAMPLE_SKILLS)

    expect(container.textContent).toContain(zh['skills.title'])
    expect(container.textContent).toContain(zh['skills.subtitle'])
    for (const label of [
      zh['skills.filterAll'], zh['skills.sceneDialogue'], zh['skills.sceneCombat'],
      zh['skills.sceneMystery'], zh['skills.sceneRomance'], zh['skills.sceneAtmosphere'],
      zh['skills.sceneCrisis'], zh['skills.sceneCustom'], zh['skills.addNew'],
    ]) {
      expect(container.textContent).toContain(label)
    }
    for (const item of SAMPLE_SKILLS) {
      const card = cardByName(container, item.name)
      expect(card.textContent).toContain(item.description)
      expect(card.textContent).toContain(String(item.priority))
      for (const trigger of item.triggers) expect(card.textContent).toContain(trigger)
      expect(card.textContent).toContain(sceneLabel(item.sceneType))
      expect((card.querySelector('input[type="checkbox"]') as HTMLInputElement).checked).toBe(item.enabled)
    }
    expect(cardByName(container, '内置动作技巧').textContent).toContain(zh['skills.builtinBadge'])
    expect(cardByName(container, '内置动作技巧').textContent).toContain(zh['skills.resetBuiltin'])
    expect(cardByName(container, '对白拉扯技巧').textContent).not.toContain(zh['skills.builtinBadge'])
    expect(container.textContent).not.toContain(zh['skills.empty'])
  })

  it('shows the localized empty message when no skills match', () => {
    const { container } = renderSection([])
    expect(container.textContent).toContain(zh['skills.empty'])
  })

  it('filters the skill list by sceneType chip', () => {
    const { container } = renderSection(SAMPLE_SKILLS)

    fireEvent.click(buttonByText(container, zh['skills.sceneMystery']))
    expect(container.textContent).toContain('悬疑推理技巧')
    expect(container.textContent).not.toContain('对白拉扯技巧')
    expect(container.textContent).not.toContain('内置动作技巧')

    fireEvent.click(buttonByText(container, zh['skills.sceneCombat']))
    expect(container.textContent).toContain('内置动作技巧')
    expect(container.textContent).not.toContain('悬疑推理技巧')

    fireEvent.click(buttonByText(container, zh['skills.filterAll']))
    expect(container.textContent).toContain('对白拉扯技巧')
    expect(container.textContent).toContain('悬疑推理技巧')
    expect(container.textContent).toContain('内置动作技巧')
  })

  it('shows the empty message when a scene filter has no skills', () => {
    const { container } = renderSection([SAMPLE_SKILLS[0]!])
    fireEvent.click(buttonByText(container, zh['skills.sceneRomance']))
    expect(container.textContent).toContain(zh['skills.empty'])
    expect(container.textContent).not.toContain('对白拉扯技巧')
  })

  it('toggles enabled through upsertWritingSkill and reloads', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"skill":{}}', { status: 200 })))
    const { container, onReload, onStatus, onError } = renderSection(SAMPLE_SKILLS)

    const checkbox = cardByName(container, '对白拉扯技巧').querySelector('input[type="checkbox"]') as HTMLInputElement
    await act(async () => {
      fireEvent.click(checkbox)
      await Promise.resolve()
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]![0]).toBe('./api/tavern/writing-skills')
    expect(bodyOf(fetchMock.mock.calls[0]!)).toEqual(expect.objectContaining({ id: 's1', enabled: false }))
    expect(onReload).toHaveBeenCalledTimes(1)
    expect(onStatus).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
  })

  it('creates a new skill from the inline form and reloads', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"skill":{}}', { status: 200 })))
    const { container, onReload, onStatus, onError } = renderSection([])

    fireEvent.click(buttonByText(container, zh['skills.addNew']))
    const input = (label: string) => container.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement
    const select = container.querySelector(`select[aria-label="${zh['skills.sceneType']}"]`) as HTMLSelectElement
    const textarea = container.querySelector(`textarea[aria-label="${zh['skills.instructions']}"]`) as HTMLTextAreaElement

    fireEvent.change(input(zh['skills.name']), { target: { value: '  新技巧  ' } })
    fireEvent.change(select, { target: { value: 'romance' as TavernWritingSceneType } })
    fireEvent.change(input(zh['skills.priority']), { target: { value: '75' } })
    fireEvent.change(input(zh['skills.description']), { target: { value: '  情感递进  ' } })
    fireEvent.change(input(zh['skills.triggers']), { target: { value: ' 心动 , 拥抱 , ' } })
    fireEvent.change(textarea, { target: { value: '  多写眼神交流  ' } })

    await act(async () => {
      fireEvent.click(buttonByText(container, zh['skills.save']))
      await Promise.resolve()
    })

    expect(bodyOf(fetchMock.mock.calls[0]!)).toEqual({
      name: '新技巧',
      sceneType: 'romance',
      priority: 75,
      description: '情感递进',
      triggers: ['心动', '拥抱'],
      instructions: '多写眼神交流',
    })
    expect(onStatus).toHaveBeenCalledWith(zh['skills.saved'])
    expect(onReload).toHaveBeenCalledTimes(1)
    expect(onError).not.toHaveBeenCalled()
    expect(container.querySelector('textarea')).toBeNull()
  })

  it('edits an existing skill and preserves its id', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"skill":{}}', { status: 200 })))
    const { container, onReload, onStatus } = renderSection(SAMPLE_SKILLS)

    fireEvent.click(Array.from(cardByName(container, '悬疑推理技巧').querySelectorAll('button'))
      .find(b => b.textContent === zh['cards.edit'])!)
    const input = (label: string) => container.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement
    const textarea = container.querySelector(`textarea[aria-label="${zh['skills.instructions']}"]`) as HTMLTextAreaElement
    expect(input(zh['skills.name']).value).toBe('悬疑推理技巧')

    fireEvent.change(input(zh['skills.name']), { target: { value: '悬疑升级' } })
    fireEvent.change(textarea, { target: { value: '逐层揭开真相' } })

    await act(async () => {
      fireEvent.click(buttonByText(container, zh['skills.save']))
      await Promise.resolve()
    })

    expect(bodyOf(fetchMock.mock.calls[0]!)).toEqual(expect.objectContaining({
      id: 's2',
      name: '悬疑升级',
      instructions: '逐层揭开真相',
      sceneType: 'mystery',
      priority: 60,
      triggers: ['线索'],
    }))
    expect(onStatus).toHaveBeenCalledWith(zh['skills.saved'])
    expect(onReload).toHaveBeenCalledTimes(1)
  })

  it('cancels the inline form without calling the API', () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"skill":{}}', { status: 200 })))
    const { container } = renderSection([])

    fireEvent.click(buttonByText(container, zh['skills.addNew']))
    expect(container.querySelector('textarea')).not.toBeNull()
    fireEvent.click(buttonByText(container, zh['skills.cancel']))
    expect(container.querySelector('textarea')).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('deletes a user skill and reloads', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"deleted":true}', { status: 200 })))
    const { container, onReload, onStatus } = renderSection(SAMPLE_SKILLS)

    await act(async () => {
      fireEvent.click(Array.from(cardByName(container, '对白拉扯技巧').querySelectorAll('button'))
        .find(b => b.textContent === zh['cards.delete'])!)
      await Promise.resolve()
    })

    expect(fetchMock.mock.calls[0]![0]).toBe('./api/tavern/writing-skills/s1')
    expect(fetchMock.mock.calls[0]![1]?.method).toBe('DELETE')
    expect(onStatus).toHaveBeenCalledWith(zh['skills.deleted'])
    expect(onReload).toHaveBeenCalledTimes(1)
  })

  it('resets a builtin skill through deleteWritingSkill', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response('{"deleted":true}', { status: 200 })))
    const { container, onReload, onStatus } = renderSection(SAMPLE_SKILLS)

    await act(async () => {
      fireEvent.click(buttonByText(container, zh['skills.resetBuiltin']))
      await Promise.resolve()
    })

    expect(fetchMock.mock.calls[0]![0]).toBe('./api/tavern/writing-skills/s3')
    expect(fetchMock.mock.calls[0]![1]?.method).toBe('DELETE')
    expect(onStatus).toHaveBeenCalledWith(zh['skills.deleted'])
    expect(onReload).toHaveBeenCalledTimes(1)
  })

  it('reports API failures through onError', async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"写入失败"}', { status: 500 })))
    const { container, onError, onReload } = renderSection(SAMPLE_SKILLS)

    await act(async () => {
      fireEvent.click(Array.from(cardByName(container, '对白拉扯技巧').querySelectorAll('button'))
        .find(b => b.textContent === zh['cards.delete'])!)
      await Promise.resolve()
    })

    await waitFor(() => { expect(onError).toHaveBeenCalledWith('写入失败') })
    expect(onReload).not.toHaveBeenCalled()
  })

  it('supports scenario-scoped writing skill creation and renders scenario badge', async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response(JSON.stringify({ skill: SAMPLE_SKILLS[0] }), { status: 200 })))
    const scoped = skill({ id: 'sc-1', name: '雨夜专属技巧', scenarioId: 'ws-rain' })
    const { container } = renderSection([scoped], { workspaceId: 'ws-rain', title: '雨夜迷城' })

    expect(cardByName(container, '雨夜专属技巧').textContent).toContain(zh['skills.scenarioBadge'])

    fireEvent.click(buttonByText(container, zh['skills.addNew']))
    const scopeSelect = container.querySelector(`select[aria-label="${zh['skills.scopeLabel']}"]`) as HTMLSelectElement | null
    expect(scopeSelect).not.toBeNull()
    fireEvent.change(scopeSelect!, { target: { value: 'ws-rain' } })
    fireEvent.change(container.querySelector(`input[aria-label="${zh['skills.name']}"]`)!, { target: { value: '迷雾节奏' } })
    fireEvent.change(container.querySelector(`textarea[aria-label="${zh['skills.instructions']}"]`)!, { target: { value: '压低光线与声效。' } })
    await act(async () => {
      fireEvent.click(buttonByText(container, zh['skills.save']))
      await Promise.resolve()
    })

    const body = JSON.parse(fetchMock.mock.calls[0]![1]?.body as string) as { scenarioId?: string | null }
    expect(body.scenarioId).toBe('ws-rain')
  })
})

function sceneLabel(sceneType: TavernWritingSceneType): string {
  const key: Record<TavernWritingSceneType, keyof typeof zh> = {
    dialogue: 'skills.sceneDialogue',
    combat: 'skills.sceneCombat',
    mystery: 'skills.sceneMystery',
    romance: 'skills.sceneRomance',
    atmosphere: 'skills.sceneAtmosphere',
    crisis: 'skills.sceneCrisis',
    custom: 'skills.sceneCustom',
  }
  return zh[key[sceneType]]
}
