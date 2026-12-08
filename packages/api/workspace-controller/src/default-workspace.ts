/**
 * Fixed first-use Workspace naming, shared by the Host that creates the
 * directory and by browser consumers that label the resulting row. A pure fold
 * with no imports, so client bundles inline it instead of requesting a
 * module-table row this package does not publish.
 * @module @deepseek-ai/dsh-api-workspace-controller/default-workspace
 */

/**
 * Leaf directory name of the first-use Workspace under
 * `<Documents>/deepseek-harness`. Language-neutral, so one installation keeps
 * one on-disk path across language switches. The registry derives the initial
 * title from this same segment, which is the title
 * {@link workspaceDisplayTitle} recognizes as automatic.
 */
export const DEFAULT_WORKSPACE_DIRECTORY = 'default-workspace'

/** 默认剧本在 `$DSH_HOME/scenarios/` 下使用的固定末段目录名。 */
export const DEFAULT_SCENARIO_DIRECTORY = 'default-scenario'

/**
 * 按读取端语言显示默认目录标题；其余用户命名的剧本/工作区保持原标题不变。
 * @param title - 持久化存储的标题。
 * @param localizedDefault - 当前语言下的默认标题文本。
 * @returns 界面展示标题。
 */
export function workspaceDisplayTitle(title: string, localizedDefault: string): string {
  return title === DEFAULT_WORKSPACE_DIRECTORY || title === DEFAULT_SCENARIO_DIRECTORY
    ? localizedDefault
    : title
}
