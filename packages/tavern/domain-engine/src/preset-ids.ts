/**
 * Agent Preset identity shared by the domain engine and the scenario-creator tools.
 *
 * Kept in its own module so neither the plugin entry nor a tool module has to
 * export it: a plugin entry exports only what the Loader loads, and both
 * consumers import this file directly.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/preset-ids
 */

/**
 * Agent Preset id for the scenario-authoring mode.
 *
 * A session running this preset skips roleplay card binding, prompt override, and
 * MVU settlement, and instead keeps the authoring persona and asset tools.
 */
export const SCENARIO_CREATOR_PRESET_ID = 'scenario-creator'

/** Agent Preset id for ordinary roleplay sessions. */
export const ROLEPLAY_AGENT_PRESET_ID = 'standard'
