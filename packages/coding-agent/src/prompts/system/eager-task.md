<system-reminder>
Task delegation enabled for this request.

First settle the approach: scope, top-level decomposition, and cross-slice contracts belong in main (per-slice design travels with each worker). Once settled, delegate independent slices that each need more than a handful of calls or would flood context to `{{toolRefs.task}}` subagents.{{#if taskBatch}} Batch independent slices into one parallel `{{toolRefs.task}}` call rather than serializing concurrent work.{{/if}}

Work alone: single-file edit under ~30 lines | direct answer requiring no code changes | command user explicitly asked you to run | direct ask/search (`oracle_ask`, `grok_ask`, `web_search`): call it yourself, never spawn just to ask | a single runnable or tightly coupled slice (one subagent for one slice is a lossy handoff, not parallelism).
</system-reminder>
