import type { DesktopRuntimeDescriptor } from '../../src/runtime-tree.ts'

/** 校验桌面运行时内的酒馆包和浏览器资源，不执行浏览器入口。 */
export function checkTavernRuntimePayload(
  root: string,
  descriptor: Pick<DesktopRuntimeDescriptor, 'sharedPackages'>,
): Promise<{
  readonly tavern: true
  readonly tavernPackages: number
  readonly tavernLocales: number
  readonly tavernClientCss: number
}>
