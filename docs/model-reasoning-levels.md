# Model reasoning levels

Cortex publishes `supportedReasoningEfforts` and a sanitized `reasoningEffortMap` for chat models through `sys_model_metadata` and `ReadColleagueSettings`. Concierge uses those fields for thinking controls, profile and assistant settings, and applet model discovery and generation. Stored effort names have no fixed four-value enum.

An explicit `metadata.supportedReasoningEfforts` list defines the available choices and their order, including new names without a code change. An empty list disables the control. Without a list, Cortex derives choices from the configured effort map outputs, `supportedThinkingLevels`, or token-budget map keys. Models with none of these keep the legacy `none`, `low`, `medium`, `high` choices. Model groups publish the union of their members’ choices; each selected member applies its own mapping at execution.

Explicit mappings take precedence. Otherwise, an exact supported value stays unchanged. A familiar level above the model’s range maps to the nearest supported lower level: `xhigh` and `max` become `high` on a model that tops out at `high`. When there is no lower supported level, use the model’s minimum. Unknown names require an exact configured level or alias; they are not assigned an invented rank.

For example, GPT-6 Sol and Luna expose `none`, `low`, `medium`, `high`, `xhigh`, and `max`. Astra omits `none`. A future configured name is displayed literally until a translated label is added. English and Arabic labels are supplied for the familiar levels.

Native provider REST passthrough keeps the caller’s provider fields unchanged. Compatibility mapping belongs to Cortex-managed model calls and Concierge interfaces. Reading metadata when saving profile settings adds no storage or network wait to inference dispatch.

Gemini 4 Neon is available as `gemini-4-neon-vision` in Cortex and `gemini-4-neon` through the REST compatibility APIs. It supports `low`, `medium`, `high`, and `xhigh`; saved `none` and `minimal` preferences map to `low`, and `max` maps to `xhigh`. Calls use the global Vertex endpoint with a shared 1,048,576-token context and a 65,536-token output ceiling. The adapter omits custom sampling parameters and explicit context caching. The REST alias defaults to a synchronous response and accepts `stream: true`. Adding Neon leaves Automatic and existing saved model selections unchanged.
