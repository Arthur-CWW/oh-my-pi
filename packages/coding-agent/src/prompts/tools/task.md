{{#if asyncEnabled}}
{{#if batchEnabled}}
Spawn `tasks[]` concurrently; IDs return immediately.
{{else}}
Spawn one agent; ID returns immediately.
{{/if}}
{{#if hasBlockingAgents}}
BLOCKING agents return inline.
{{/if}}
{{else}}
{{#if batchEnabled}}
Run `tasks[]` synchronously.
{{else}}
Run one agent synchronously.
{{/if}}
{{/if}}
{{#if asyncEnabled}}
{{#ifAny structured hasStructuredAgents}}

# Results
{{#if structured}}`outputSchema`{{else}}STRUCTURED agents'{{/if}} parsed payload, even invalid: agent://<id> (field /<field>, nested /reports/0/data); invalid preview inline.
{{/ifAny}}

{{asyncGuidance}}
{{/if}}

# Inputs
- `agent`: most specific{{#if batchEnabled}}, inside each `tasks[]` item, NEVER at the top level{{/if}}.
  - Omit only for the default (`{{defaultAgent}}`); NEVER name it.
{{#if scoutAvailable}}
  - Read-only research MUST use `scout` only when files unknown.
{{/if}}
  - Prefer one agent to investigate + edit.
{{#if batchEnabled}}
- `context`: shared (`# Goal`, `# Contract` interfaces); NEVER repeat per task.{{#if forkEnabled}} Optional when `fork` is set.{{/if}}
{{/if}}
{{#if forkEnabled}}
- `fork`: children start as copies of you: same conversation, model and account, then `task` as their next turn. After that each is a normal subagent of its `agent` type, with that type's tools and limits.
  - `"here"` = up to this call. An earlier entry ID = up to there; `"list"` launches nothing and names them.
  - Fork when children need what you already know; it is cheap, since they read your prompt cache. Spawn normally when a brief is enough or an unbiased view matters.
  - They know everything you do: `task` says only what is theirs to do, and which files are theirs.
  - `agent: "fork-read-only"` for children that must not change anything.
  - Another `model`{{#if effortEnabled}} or `effort`{{/if}} gives up the cache; so does an agent type that returns a schema.
  - Results report how much of your prefix came from cache.
{{/if}}
{{#if steps}}
- `steps`: ordered stages for one agent; each is sent only after it finishes the previous one. Earlier stages' reports arrive as progress messages; the last stage's result is returned.
  - First step carries `# Target` files/non-goals{{#if batchEnabled}} beyond `context`{{/if}}.
  - Each step: one `# Change` stage.
  - Last step adds `# Acceptance` observable result.
  - Children start blank;{{#if ircEnabled}} parent IRC steers immediately;{{/if}} large payloads via local://<path>, NEVER inline.
  - Independent work → separate tasks.
{{else}}
- `task`: self-contained (`# Target` files/non-goals, `# Change` steps/APIs, `# Acceptance` observable result).
  - Children start blank{{#if forkEnabled}} unless forked{{/if}};{{#if ircEnabled}} parent IRC steers immediately;{{/if}} large payloads via local://<path>, NEVER inline.
{{/if}}
- `name`: CamelCase ≤32, auto-generated if omitted; address agent by name.{{#if structured}} `outputSchema` overrides agent/session schemas.{{/if}}
- `solutionSpace`: how open-ended the child's problem is: fix or design given, or which causes or designs remain open.
  - Volume of work does not widen it; NEVER mention sibling agents or coordination.
  - Examples: `one fix: rename, names given`; `one fix: slice end in paginate`; `single-flight cache load; races easy to miss`;
    `several retry API shapes; error classes to choose`; `deadlock cause open, no repro`
{{#if evalToolsEnabled}}
- `tools`: eval-defined, run in your kernel.
{{/if}}
{{#if effortEnabled}}
- `effort`: `"lo"`|`"med"`|`"hi"` by how open-ended the problem is.
{{/if}}
{{#if perCallModelEnabled}}
- `model`: one exact `provider/model-id[@upstream][:level]` string for this spawn only{{#if batchEnabled}}; per `tasks[]` item{{/if}}.
  - `@upstream` pins an aggregator route and is part of the model identity.
  - Only operator-approved models; no roles, arrays, globs or partial IDs.
  - Approved:
{{#each perCallModelAdvertisement.roles}}
    - {{#list patterns join=", "}}`{{this}}`{{/list}} ({{role}})
{{/each}}
{{#unless perCallModelAdvertisement.parentModelWithheld}}
    - your own current model
{{/unless}}
    - the selected bundled/user agent's own configured model
  - A listed glob approves matching exact IDs; write the exact ID, NEVER the glob.
{{#if perCallModelAdvertisement.allowlist.length}}
  - Allowlist: {{#list perCallModelAdvertisement.allowlist join=", "}}`{{this}}`{{/list}} (must also be approved).
{{/if}}
  - An agent's `task.agentModelOverrides` entry or user-chosen effort conflicts with `model`.
  - Omit unless needed.
  - Requested model unavailable → stop and report; NEVER substitute another.
  - Every request requires an approved model; retry fallback, context promotion and prewalk are off.
{{/if}}
{{#if structured}}
- `schemaMode`: default permissive warns after retries; strict fails.
{{/if}}
{{#if isolationEnabled}}
{{#if applyIsolatedChanges}}
- `isolated`: worktree; successful changes apply to parent.
{{else}}
- `isolated`: worktree; changes retained, not applied.
{{/if}}
{{/if}}

Shared edits need one integration owner; give each task its files{{#unless batchEnabled}} and interfaces{{/unless}}.
In a shared working tree, tasks skip build/lint/tests/formatters and the integration owner runs checks once afterward; isolated worktrees may run their own narrow check.

# Available Agents
{{#if spawningDisabled}}Agent spawning is currently disabled.
{{else}}{{#if hasModelMentions}}`m<N>` = user-tagged model (`<model agent="m<N>" name="…"/>`), not specialist; spawn only when user names it.
{{/if}}{{#list agents join=""}}- `{{name}}`{{#if readOnly}} (read-only, no edits){{/if}}{{#if blocking}} (BLOCKING; inline result){{/if}}{{#if structured}} (STRUCTURED; schema result){{/if}}: {{description}}
{{/list}}{{/if}}
