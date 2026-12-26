/**
 * Authenticated, SSRF-proof, body-bounded HTTP API routes for Pure Tavern assets,
 * MVU variable inspection/manual overrides, slash commands, and background AI tools.
 *
 * Security invariants enforced on every endpoint:
 * 1. Requires valid DSH trusted connection AND `peer.principal.kind === 'owner'`.
 * 2. Caps inbound payloads at `MAX_TAVERN_BODY_BYTES` (15 MiB) returning HTTP 413 cleanly.
 * 3. Rejects arbitrary external `llmConfig` / `baseUrl` / `endpoint` SSRF targets on AI endpoints;
 *    all model invocations route exclusively through `ctx.llm.stream` using DSH defaults.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/http-routes
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { TavernAssetStore } from '@deepseek-ai/dsh-tavern-asset-library'
import type { TavernBackgroundRunner } from './background-runner.ts'
import type { ResolvedConfig } from './config.ts'
import { handleActionRoutes } from './routes/actions.ts'
import { handleAssetRoutes } from './routes/assets.ts'
import { handleScenarioRoutes } from './routes/scenarios.ts'
import { handleSessionRoutes } from './routes/sessions.ts'
import {
  BadPathError,
  MAX_TAVERN_BODY_BYTES,
  pathSegments,
  requireOwner,
  sendJson,
  type TavernRouteContext,
  type TavernSubRouteHandler,
} from './routes/shared.ts'

export { MAX_TAVERN_BODY_BYTES }

const SUB_ROUTERS: readonly TavernSubRouteHandler[] = [
  handleScenarioRoutes,
  handleAssetRoutes,
  handleSessionRoutes,
  handleActionRoutes,
]

/**
 * Mount authenticated `/api/tavern/*` HTTP routes onto `ctx.webServer`.
 * Returns the route disposer.
 */
export function registerTavernHttpRoutes(
  ctx: Context,
  assetStore: TavernAssetStore,
  config: ResolvedConfig,
  backgroundRunner?: TavernBackgroundRunner,
): () => void {
  return ctx.webServer.register({
    kind: 'prefix',
    path: '/api/tavern',
    handler: async (req, res) => {
      if (!requireOwner(ctx, req, res)) return
      // `node:http` always sets both, so the fallbacks cover a non-server socket.
      /* v8 ignore start -- an incoming request always carries a method and a url */
      const method = req.method ?? 'GET'
      const url = new URL(req.url ?? '/api/tavern', 'http://localhost')
      /* v8 ignore stop */
      let segs: string[]
      try {
        segs = pathSegments(url.pathname)
      } catch (error: unknown) {
        // `pathSegments` throws only the `BadPathError` it raises itself.
        /* v8 ignore start -- the path reader raises only its own error */
        if (error instanceof BadPathError) {
          sendJson(res, 400, { code: 'BAD_REQUEST', error: error.message })
          return
        }
        throw error
        /* v8 ignore stop */
      }

      try {
        // GET /api/tavern/health
        if (method === 'GET' && segs.length === 1 && segs[0] === 'health') {
          sendJson(res, 200, { ok: true, mode: 'pure-tavern-native' })
          return
        }

        const route: TavernRouteContext = {
          ctx,
          assetStore,
          config,
          backgroundRunner,
          req,
          res,
          method,
          url,
          segs,
        }
        for (const handle of SUB_ROUTERS) {
          if (await handle(route)) return
        }

        sendJson(res, 404, { code: 'NOT_FOUND', error: `Unknown tavern route: ${method} ${url.pathname}` })
      } catch (error: unknown) {
        // A handler fault reaches here as an `Error`; a non-Error throw would
        // have to come from a rejected value outside the route body.
        /* v8 ignore next -- a route fault is always an Error */
        const message = error instanceof Error ? error.message : String(error)
        ctx.logger.warn(`tavern-http error: ${message}`)
        sendJson(res, message.startsWith('NO_DEFAULT_MODEL') ? 400 : 500, { code: 'TAVERN_ERROR', error: message })
      }
    },
  })
}
