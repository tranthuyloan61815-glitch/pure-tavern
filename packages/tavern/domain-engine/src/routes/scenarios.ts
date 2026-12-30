/**
 * Pure Tavern `/api/tavern/scenarios/*` HTTP routes, backed by DSH workspaces.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/routes/scenarios
 */

import { dirname, join } from 'node:path'
import type {} from '@deepseek-ai/dsh-api-workspace-controller'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import {
  buildScenarioBundle,
  importScenarioBundleAssets,
  validateScenarioBundle,
} from '../scenario-bundle.ts'
import { asString, MAX_TAVERN_BUNDLE_BODY_BYTES, readBoundedJson, sendJson, type TavernRouteContext } from './shared.ts'

/**
 * Handle scenario CRUD requests under `/api/tavern/scenarios`.
 */
export async function handleScenarioRoutes(route: TavernRouteContext): Promise<boolean> {
  const { ctx, assetStore, req, res, method, url, segs } = route
  const seg1 = segs[1] ?? ''

  // ---- Pure Tavern Scenarios (绑定 DSH Workspace) ----
  if (segs[0] === 'scenarios') {
    const workspacesSvc = ctx.get('workspaceRegistry')
    const resolveTitleConflict = (title: string, excludeWorkspaceId?: string): boolean => {
      if (workspacesSvc === undefined) return false
      return workspacesSvc.list().some(w => w.id !== excludeWorkspaceId && w.title === title)
    }
    const resolveOptionalStringPatch = (body: Record<string, unknown>, key: string): string | null | undefined => {
      const raw = body[key]
      if (raw === null) return null
      if (typeof raw === 'string') return raw.trim() || null
      return undefined
    }
    const resolveIdListPatch = (body: Record<string, unknown>, key: string): readonly string[] | undefined => {
      const raw = body[key]
      return Array.isArray(raw) && raw.every((item): item is string => typeof item === 'string')
        ? raw.filter(Boolean)
        : undefined
    }
    // A field that is present but not the declared shape is rejected rather
    // than dropped: silently omitting it answered 200 while the stored value
    // stayed as it was. `null` on an optional string stays valid, because it
    // means "clear this".
    const rejectedScenarioFields = (body: Record<string, unknown>): readonly string[] => {
      const rejected: string[] = []
      for (const key of ['defaultCardId', 'defaultPresetId', 'scriptId', 'creatorSessionId']) {
        const raw = body[key]
        if (raw === undefined || raw === null || typeof raw === 'string') continue
        rejected.push(key)
      }
      for (const key of ['worldInfoIds', 'regexIds']) {
        const raw = body[key]
        if (raw === undefined) continue
        if (!Array.isArray(raw) || !raw.every((item): item is string => typeof item === 'string')) {
          rejected.push(key)
        }
      }
      return rejected
    }
    const rejectInvalidScenarioFields = (body: Record<string, unknown>): boolean => {
      const rejected = rejectedScenarioFields(body)
      if (rejected.length === 0) return false
      sendJson(res, 400, { code: 'BAD_REQUEST', error: `Invalid field(s): ${rejected.join(', ')}` })
      return true
    }

    if (method === 'GET' && segs.length === 1) {
      const all = await assetStore.listScenarios()
      const scenarios = []
      for (const item of all) {
        if (workspacesSvc !== undefined) {
          const liveWs = workspacesSvc.get(WorkspaceId(item.workspaceId))
          if (liveWs === undefined) {
            await assetStore.deleteScenario(item.workspaceId)
            continue
          }
          scenarios.push({ ...item, title: liveWs.title })
        } else {
          scenarios.push(item)
        }
      }
      sendJson(res, 200, { scenarios })
      return true
    }

    if (method === 'GET' && segs.length === 2) {
      const workspaceId = seg1
      const liveWs = workspacesSvc?.get(WorkspaceId(workspaceId))
      const existing = await assetStore.getScenario(workspaceId)
      if (existing !== null) {
        sendJson(res, 200, { scenario: { ...existing, title: liveWs?.title ?? existing.title } })
        return true
      }
      if (liveWs === undefined) {
        sendJson(res, 404, { code: 'SCENARIO_NOT_FOUND', error: '剧本不存在' })
        return true
      }
      const scenario = {
        workspaceId,
        title: liveWs.title,
        synopsis: '',
        directory: liveWs.path,
        worldInfoIds: [],
        regexIds: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }
      sendJson(res, 200, { scenario })
      return true
    }

    if (method === 'POST' && segs.length === 1) {
      const body = await readBoundedJson(req, res)
      if (body === null) return true
      if (rejectInvalidScenarioFields(body)) return true
      const title = asString(body['title']).trim()
      if (!title) {
        sendJson(res, 400, { code: 'BAD_REQUEST', error: '剧本名称不能为空' })
        return true
      }
      if (workspacesSvc === undefined) {
        sendJson(res, 503, { code: 'WORKSPACE_UNAVAILABLE', error: '工作区注册服务不可用' })
        return true
      }
      if (resolveTitleConflict(title)) {
        sendJson(res, 409, { code: 'SCENARIO_NAME_CONFLICT', error: `已存在名为“${title}”的剧本` })
        return true
      }
      const defaultCardId = resolveOptionalStringPatch(body, 'defaultCardId') ?? undefined
      const defaultPresetId = resolveOptionalStringPatch(body, 'defaultPresetId') ?? undefined
      let scriptId = resolveOptionalStringPatch(body, 'scriptId') ?? undefined
      const rawScriptText = asString(body['rawScriptText']).trim()
      if (rawScriptText !== '') {
        const imported = await assetStore.importScript({
          title: asString(body['scriptTitle']).trim() || `${title} 剧本正文`,
          rawText: rawScriptText,
          ...(defaultCardId !== undefined ? { boundCardId: defaultCardId } : {}),
        })
        scriptId = imported.id
      }
      const scenariosRoot = ctx.get('workspaceController')?.scenariosDirectory
        ?? join(dirname(assetStore.rootDir), 'scenarios')
      const directory = await assetStore.allocateScenarioDirectory(scenariosRoot, title)
      const workspace = await workspacesSvc.create(directory, title)
      const scenario = await assetStore.upsertScenario({
        workspaceId: workspace.id,
        title: workspace.title,
        synopsis: asString(body['synopsis']).trim(),
        directory: workspace.path,
        defaultCardId: defaultCardId ?? null,
        defaultPresetId: defaultPresetId ?? null,
        worldInfoIds: resolveIdListPatch(body, 'worldInfoIds') ?? [],
        regexIds: resolveIdListPatch(body, 'regexIds') ?? [],
        scriptId: scriptId ?? null,
        creatorSessionId: resolveOptionalStringPatch(body, 'creatorSessionId') ?? null,
      })
      sendJson(res, 201, {
        scenario,
        workspace: {
          workspaceId: workspace.id,
          path: workspace.path,
          title: workspace.title,
        },
      })
      return true
    }

    if (method === 'GET' && segs.length === 3 && segs[2] === 'export') {
      const workspaceId = seg1
      const liveWs = workspacesSvc?.get(WorkspaceId(workspaceId))
      const existing = await assetStore.getScenario(workspaceId)
      const scenario = existing !== null
        ? { ...existing, title: liveWs?.title ?? existing.title }
        : liveWs !== undefined
          ? {
            workspaceId,
            title: liveWs.title,
            synopsis: '',
            directory: liveWs.path,
            worldInfoIds: [],
            regexIds: [],
            createdAt: Date.now(),
            updatedAt: Date.now(),
          }
          : null
      if (scenario === null) {
        sendJson(res, 404, { code: 'SCENARIO_NOT_FOUND', error: '剧本不存在' })
        return true
      }
      const includeAvatar = url.searchParams.get('includeAvatar') !== '0'
      const bundle = await buildScenarioBundle(assetStore, scenario, { includeAvatar })
      const safeTitle = scenario.title.replace(/[\\/:*?"<>|]+/g, '_') || 'scenario'
      sendJson(res, 200, { filename: `${safeTitle}.tavern-scenario.json`, bundle })
      return true
    }

    if (method === 'POST' && segs.length === 2 && (seg1 === 'import' || seg1 === 'import-bundle')) {
      const body = await readBoundedJson(req, res, MAX_TAVERN_BUNDLE_BODY_BYTES)
      if (body === null) return true
      let bundle: ReturnType<typeof validateScenarioBundle>
      try {
        bundle = validateScenarioBundle(body)
      } catch (error: unknown) {
        sendJson(res, 400, {
          code: 'BAD_REQUEST',
          error: error instanceof Error ? error.message : String(error),
        })
        return true
      }
      if (workspacesSvc === undefined) {
        sendJson(res, 503, { code: 'WORKSPACE_UNAVAILABLE', error: '工作区注册服务不可用' })
        return true
      }
      let finalTitle = bundle.scenario.title
      if (resolveTitleConflict(finalTitle)) {
        let suffix = 2
        while (resolveTitleConflict(`${bundle.scenario.title} (${String(suffix)})`) && suffix < 100) {
          suffix += 1
        }
        finalTitle = `${bundle.scenario.title} (${String(suffix)})`
      }
      const scenariosRoot = ctx.get('workspaceController')?.scenariosDirectory
        ?? join(dirname(assetStore.rootDir), 'scenarios')
      const directory = await assetStore.allocateScenarioDirectory(scenariosRoot, finalTitle)
      const workspace = await workspacesSvc.create(directory, finalTitle)
      const imported = await importScenarioBundleAssets(assetStore, bundle, workspace.id)
      const scenario = await assetStore.upsertScenario({
        workspaceId: workspace.id,
        title: workspace.title,
        synopsis: bundle.scenario.synopsis,
        directory: workspace.path,
        defaultCardId: imported.defaultCardId ?? null,
        defaultPresetId: imported.defaultPresetId ?? null,
        worldInfoIds: imported.worldInfoIds,
        regexIds: imported.regexIds,
        scriptId: imported.scriptId ?? null,
      })
      sendJson(res, 201, {
        scenario,
        workspace: {
          workspaceId: workspace.id,
          path: workspace.path,
          title: workspace.title,
        },
        imported,
      })
      return true
    }

    if ((method === 'POST' || method === 'PATCH') && segs.length === 2) {
      const body = await readBoundedJson(req, res)
      if (body === null) return true
      if (rejectInvalidScenarioFields(body)) return true
      const workspaceId = seg1
      const liveWs = workspacesSvc?.get(WorkspaceId(workspaceId))
      const existing = await assetStore.getScenario(workspaceId)
      if (liveWs === undefined && existing === null) {
        sendJson(res, 404, { code: 'SCENARIO_NOT_FOUND', error: '剧本不存在' })
        return true
      }
      const proposedTitle = typeof body['title'] === 'string' ? body['title'].trim() : undefined
      if (proposedTitle !== undefined && proposedTitle === '') {
        sendJson(res, 400, { code: 'BAD_REQUEST', error: '剧本名称不能为空' })
        return true
      }
      if (proposedTitle !== undefined && resolveTitleConflict(proposedTitle, workspaceId)) {
        sendJson(res, 409, { code: 'SCENARIO_NAME_CONFLICT', error: `已存在名为“${proposedTitle}”的剧本` })
        return true
      }
      // The not-found answer above already rejected the case where neither
      // a live workspace nor a stored row exists.
      /* v8 ignore next 2 -- one of the two is always present here */
      let effectiveTitle = liveWs?.title ?? existing?.title ?? workspaceId
      // A workspace the registry does not hold cannot be renamed, so the
      // stored row's title is what a proposed title would replace.
      /* v8 ignore next -- a row without a live workspace has no title to keep */
      if (proposedTitle !== undefined && liveWs !== undefined && liveWs.title !== proposedTitle) {
        await liveWs.setTitle(proposedTitle)
        effectiveTitle = proposedTitle
      } else if (proposedTitle !== undefined) {
        effectiveTitle = proposedTitle
      }
      const defaultCardId = resolveOptionalStringPatch(body, 'defaultCardId')
      const defaultPresetId = resolveOptionalStringPatch(body, 'defaultPresetId')
      let scriptId = resolveOptionalStringPatch(body, 'scriptId')
      const rawScriptText = asString(body['rawScriptText']).trim()
      if (rawScriptText !== '') {
        const effectiveCard = defaultCardId === undefined ? existing?.defaultCardId : (defaultCardId ?? undefined)
        const imported = await assetStore.importScript({
          title: asString(body['scriptTitle']).trim() || `${effectiveTitle} 剧本正文`,
          rawText: rawScriptText,
          ...(effectiveCard !== undefined ? { boundCardId: effectiveCard } : {}),
        })
        scriptId = imported.id
      }
      const scenario = await assetStore.upsertScenario({
        workspaceId,
        title: effectiveTitle,
        ...(typeof body['synopsis'] === 'string' ? { synopsis: body['synopsis'].trim() } : {}),
        // A row written by hand can omit the directory, and a session no
        // workspace owns has no live path to fall back to.
        directory: liveWs?.path ?? existing?.directory ?? '',
        defaultCardId,
        defaultPresetId,
        worldInfoIds: resolveIdListPatch(body, 'worldInfoIds'),
        regexIds: resolveIdListPatch(body, 'regexIds'),
        scriptId,
      })
      sendJson(res, 200, { scenario })
      return true
    }

    if (method === 'DELETE' && segs.length === 2) {
      const removeWs = url.searchParams.get('deleteWorkspace') === '1'
      const deletedScenario = await assetStore.deleteScenario(seg1)
      let deletedWorkspace = false
      if (removeWs && workspacesSvc !== undefined) {
        deletedWorkspace = await workspacesSvc.delete(WorkspaceId(seg1))
      }
      sendJson(res, deletedScenario || deletedWorkspace ? 200 : 404, {
        deleted: deletedScenario || deletedWorkspace,
      })
      return true
    }
  }

  return false
}
