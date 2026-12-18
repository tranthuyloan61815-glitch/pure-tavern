/**
 * The model-directory bridge that lists the routes a session may assign to
 * background settlement: flattening provider groups, falling back to ids when
 * a display name is missing, and degrading to an empty list when the optional
 * directory is absent or fails.
 */
import { describe, expect, it } from 'vitest'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { listBackgroundModelRoutes } from '../src/client/index.ts'

const sessionId = 'sess-bg' as SessionId

/** A context carrying only the model-directory service the helper reads. */
function ctxWith(modelDirectories: unknown): ClientContext {
  return { get: (name: string) => (name === 'modelDirectories' ? modelDirectories : undefined) } as never
}

describe('listBackgroundModelRoutes', () => {
  it('flattens provider groups into labelled provider/model options', async () => {
    const dir = {
      directoryFor: (sid: string) => {
        expect(sid).toBe(sessionId)
        return {
          load: () => Promise.resolve({
            groups: [
              {
                id: 'deepseek', name: 'DeepSeek',
                models: [{ id: 'chat', name: 'DeepSeek Chat' }, { id: 'reasoner', name: 'DeepSeek Reasoner' }],
              },
              { id: 'local', name: 'Local', models: [{ id: 'llama' }] },
            ],
          }),
        }
      },
    }
    const routes = await listBackgroundModelRoutes(ctxWith(dir), sessionId)
    expect(routes).toEqual([
      { provider: 'deepseek', model: 'chat', label: 'DeepSeek / DeepSeek Chat' },
      { provider: 'deepseek', model: 'reasoner', label: 'DeepSeek / DeepSeek Reasoner' },
      { provider: 'local', model: 'llama', label: 'Local / llama' },
    ])
  })

  it('falls back to the ids when a provider or model has no display name', async () => {
    const dir = {
      directoryFor: () => ({
        load: () => Promise.resolve({
          groups: [{ id: 'bare', models: [{ id: 'm1' }] }],
        }),
      }),
    }
    const routes = await listBackgroundModelRoutes(ctxWith(dir), sessionId)
    expect(routes).toEqual([{ provider: 'bare', model: 'm1', label: 'bare / m1' }])
  })

  it('returns an empty list when the model directory service is absent', async () => {
    expect(await listBackgroundModelRoutes(ctxWith(undefined), sessionId)).toEqual([])
  })

  it('returns an empty list when loading the directory rejects', async () => {
    const dir = {
      directoryFor: () => ({ load: () => Promise.reject(new Error('directory unavailable')) }),
    }
    expect(await listBackgroundModelRoutes(ctxWith(dir), sessionId)).toEqual([])
  })
})
