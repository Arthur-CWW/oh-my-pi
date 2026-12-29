# Fork a subagent from a session point

**Status:** shipped. The section below is the current design. Everything under "Earlier design" records how slices 1 and 2 were first built, with read-only children; where the two differ, this section wins.

A fork is a subagent that starts as a copy of its caller at one point in the conversation, gets one more user turn (its assignment), and from then on is a normal subagent of its agent type. It costs little because it reads the caller's prompt cache.

## Current design (2026-12-29)

### The request

A child on its caller's model sends the caller's own request again: same account, system prompt, tool list and order, thinking level, service tier and message bytes. One new user turn follows. `task/fork.ts` prepares this from what the caller really sent (`ForkSourceCapture`, taken in `sdk.ts` as the request leaves), not from a fresh render.

- **System prompt and tools:** the captured provider prefix is replayed with the same code that keeps a resumed session's prefix stable (`preserve-prompt.ts`).
- **History:** the child's journal starts with copies of the caller's own entries, with their IDs and timestamps (`copyContextEntries` in `fork-seed.ts`). It renders what a resume of the caller would, including images, signed thinking, encrypted reasoning and compactions. Usage, model changes, account pins, extension state, unsent inputs and history hidden by a compaction or `/clear` are not copied. Copies are marked `inheritedFromFork` and never counted as the child's spend or work.
- **What makes the child different** (role, name, peers, unavailable tools, batch `context`, assignment) goes in its first turn (`fork-subagent-turn.md`), never in the system prompt.
- **Cache routing:** the child uses the caller's `prompt_cache_key` and, on Codex, its `session-id`. Without the `session-id`, two children read 0 of 28,827 tokens.
- **After a compaction** the child's history no longer continues the caller's, so it switches to its own system prompt and tools.

Children of one call all read the entry the caller's last request wrote. None of them has to write it first.

### Tools

The model sees the caller's tool list. The child's session holds the tools a non-forked child of that agent type gets, under the same rules, and a call to any other tool fails when it is made. The first turn names the ones that will fail. Removing tools from the request instead would cost the whole cache, because providers cache tools before anything else: with the old read-only list, a child read 0 of 57,751 tokens.

`agent: "fork-read-only"` gives a child that can only look.

### Account

The prompt cache belongs to an account, so a fork stays on the account that served the captured request. `prepareForkBatch` finds that credential row and restricts the child to it with the same mechanism as `task.agentAccountPools`, which covers retries, compaction and token refresh. If the account is at its limit or signed out, the call fails before any child starts and says so. It never moves to another account or provider by itself.

The first version compared account hashes built from two different descriptions of the same account: a resolved key carries no email, a stored account does. Every OAuth account with an email therefore looked like a different one, and every such fork was refused. Both sides now read the stored row (`servingOAuthAccount`).

### What gives up the cache

- Another `model`. The child gets the same history under the caller's system prompt with its own tools. Other providers must be listed in `task.fork.allowedProviders`.
- An agent type that returns a schema, because `yield` is not in the caller's tool list.
- Another `effort`, after the system prompt.
- An OpenAI caller whose effort changed earlier in the session: the provider keeps that baseline in the caller's process, and the child does not get it.
- An earlier entry whose cache entry has expired.

Each `<task-result>` reports the real figure from the child's first request in `<fork-cache>`. The child also compares its first request with its caller's, message by message, and logs a warning naming the first difference.

### Earlier points

`fork` takes an entry ID. `fork: "list"` launches nothing and names the latest ones. A cut must be complete: no tool call without its result.

### Kept protections

- The response that made the call, its other tool calls and their results are never in the copy, so nothing pending is replayed.
- Approvals given to the caller do not carry over; the child follows subagent approval rules.
- History behind `/clear` or a compaction cannot be brought back.
- Every request is checked for model, endpoint, organization and account (`createForkDispatchScopeGuard`), and compaction stays on the child's own model.
- The operator must enable forks and list other providers; project settings can only narrow that.

### Removed

The read-only allowlist, the `irc` tool and its sibling-only recipients (forks message like any agent, through `write agent://<id>`), pinned copies of spill files, the refusals for images and hooks, and the block on reviving a fork after a restart. After a restart a fork revives like any other subagent.

## Earlier design

## What exists today

| Surface | What it does | What to reuse |
| --- | --- | --- |
| [Session storage](../session.md), [`/tree`](../tree.md) | OMP journals entries with `id`/`parentId`; the leaf selects a branch. `buildSessionContext` projects that path for the model, including clear boundaries, summaries, retained messages and model-specific compaction. `/tree` moves the current session's leaf; selecting a user prompt normally prefills rather than keeps it. | Stable entry IDs and the canonical context projection. Do not move the source leaf. |
| [OMP session forks](../session-operations-export-share-fork-resume.md#fork) | Bare `/fork` switches the active session to a new journal. Placement forks start a separate terminal process; CLI `--fork` leaves the source alone. `AgentSession.fork(entryId)`/RPC `fork` keeps a path through the entry, extends a cut inside an assistant tool batch through recorded results, and switches this session. `SessionManager.createBranchedSession` also mutates its receiver and can copy the entire artifact directory. Whole-session forks can inherit `providerPromptCacheKey`; entry forks do not. | Extract the selection/projection logic as a non-mutating operation; do not call either switching API on the caller, copy every artifact, or use their tool-recovery behavior for a new child. |
| [`omp-session` and `history://`](../tools/task.md#notes) | `omp-session` manages session/child identity, lifecycle and routing; top-level launch/resume is separate from `task`. `history://` indexes agents and renders live or retained transcripts. Where enabled, `history://current/full` shows entry IDs and the uncompacted active path; that is an inspection view, not the model's context. | Reuse owned child identities and history presentation; surface selectable IDs without making history URLs or filesystem paths valid fork sources. |
| [`task`](../tools/task.md) | New child journals have lineage but no inherited messages. The batch `context` goes into the child's system prompt; its `task` (or first step) is the initial prompt. Spawn policy, model grants, worker placement, cancellation, outputs, usage and optional workspace isolation are already implemented. Speculative dispatch can start a normal task before the entire batch parses. Some routes already share a same-agent-type sibling cache key; that does not share context. | Seed a newly admitted child journal before `createAgentSession` in [`task/executor.ts`](../../packages/coding-agent/src/task/executor.ts); reuse normal `task` lifecycle and result collection. Do not speculate on a fork before the batch is validated and its source pinned. |
| [Prompt-preserving continuation](../session.md#prompt-preserving-continuation) | `session_init.promptSnapshot` records effective system blocks, ordered tool schemas, provider prompt fields and environment metadata. `--preserve-prompt` can replay this framing without granting the destination any tool authority. It does not journal a complete, versioned provider request for every selectable entry. | Reuse [`PromptSnapshot`](../../packages/coding-agent/src/session/preserve-prompt.ts) and schema compatibility checks. Do not treat the newest snapshot as proof of what was sent at a historical cut. |
| T3 `t3_thread_transfer` | `fork` copies context into a new thread with the same setup and starts no turn. `sourcePoint` is `latest_stable` (default), `run` with `runId`, or `checkpoint` with `checkpointId`. `merge_back` is a separate operation targeting a related thread in the same project. | Separate the point-in-time copy from execution and reintegration internally. OMP's public `task` call can do copy + start together because ownership, cancellation and results already live there. |

## Options and decision

- **Render history into the brief.** Small change and easy to redact, but it loses message roles, tool pairing, multimodal identity and the original prompt prefix. Ordinary `task` remains the right choice when a hand-picked brief is safer.
- **Wrap `/fork` or launch a new top-level thread per arm.** Preserves more history but either switches the caller or creates separate top-level lifecycles. It also carries artifacts and controls the child did not ask for.
- **Branch provider conversation/session state.** Response IDs, websocket state, encrypted reasoning and explicit cache objects are provider-specific. They are not interchangeable with KV, and reusing mutable continuation state would couple siblings.
- **Chosen: opt-in `task` fork, with one immutable local context seed.** Select and project once per batch, then create separate children and append a different suffix to each. Preserve the provider framing where compatible. Keep provider session state, authority and side effects separate even when the same cache route is usable.

## API sketch

```ts
// Batch form; a single child can use the existing flat task form.
task({
  fork: "here", // or the exact session-entry ID of a user/assistant/tool-result message
  compare: {
    judge: { rubric: "Rank by fit to the requirements and strength of evidence." },
  },
  tasks: [
    { name: "Direct", task: "Propose the smallest design that meets the requirements.", solutionSpace: "open" },
    { name: "Skeptical", task: "Act as a skeptical explorer. Find the weakest assumption and propose a design around it.", solutionSpace: "open" },
  ],
});
```

`fork` is call-level, including for a flat call. All children in a batch have one source point; to compare points, make separate calls. In fork mode, batch `context` is optional and, if present, is placed in the common **suffix** before the per-item `task`, not in the inherited system prompt. Each existing `agent`/`model`/`effort` selector remains subject to task policy; absent an override, use the caller's resolved model/route/effort for the seed request. A role/profile can narrow permissions; a persona for comparison belongs in the suffix. Firm agent pins still apply: reject conflicts, never silently select a different model. `compare: true` collects the arms without a judge; `compare: { judge: { rubric, model? } }` also runs a separate judge. No `fork` means exactly today's `task` behavior.

### Selecting and freezing the point

- **`here`:** use the stable input to the model request that emitted this `task` call. Capture its journal/model-context cursor and effective framing at dispatch. The assistant response that contains `task`, other calls in that same response, and their results are *not* in the seed. A task call from a host without a triggering request uses its current admissible leaf; if no stable snapshot is available, reject. Never let a queued worker reinterpret `here` as the then-current leaf.
- **Entry ID:** keep that message, inclusively, on the caller's active path at admission. Resolve against the session index, not numeric offsets, fuzzy labels, `history://` text or a fallback leaf. Reject missing IDs, off-branch IDs, selections at or before the latest clear, and user/assistant/tool-result cuts that leave dangling tool calls or split a result group. Name the nearest complete cut when possible. Do not silently advance the cut through later tool results. Selecting a user message means retaining it, not replacing it.
- After authorization and before any job registers, bind the source session, branch/turn generation, actual cut, projection boundary and prompt framing. Invalidate admission if a source switch, reset or rewrite races capture. One immutable seed serves all authorized arms; later source appends, incoming messages and compaction cannot alter it. Fail admission for the whole batch on an invalid arm or missing source data; a run-time execution failure remains a per-arm result.

### What is inherited

| Inherited | Not inherited |
| --- | --- |
| The canonical **model-visible** message projection: user/assistant messages, model-visible custom messages, complete historical tool calls/results, summaries and retained suffixes. Preserve text, image/document content and tool IDs in original order where the destination supports them. A file read is the exact returned content as presented to the model (possibly summarized or truncated), not a reread of the current file. | Other branches; raw history replaced by a summary; data cleared from context; unread files; non-model-visible tool details, hidden reasoning not replayable by the destination, old usage and operational events. A file name in a summary does not imply the file's contents were copied. |
| Effective system instructions, ordered tool schemas, model framing and already model-visible instruction or memory text, subject to the same data and execution policy. Pin only immutable attachment/spill dependencies needed to replay the seed, with access and lifetime bounded to the child scope. Keep local IDs/resolution stable without copying unrelated artifacts. | Credentials, live provider handles (`previous_response_id`, sockets, interaction IDs), eval heaps, memory stores, live app sessions, checkpoints/rewind state, task queues, IRC backlog, pending calls or approval grants. Never reopen mutable files, refresh expired provider uploads or auto-replay old tools to fill in missing history. |

The seed feeds each child's independent journal. Persist lineage (source session ID, requested and actual entry ID, and seed boundary) and the replayable visible messages, then append the child's own turns. Keep inherited records distinguishable on reopen, display and export, but never count or execute them as child work. In memory, share immutable payloads, not mutable message arrays or tool state; lease only the pinned data that workers and journals need. A child must be able to reopen its own seed under its retention policy without consulting the parent's mutable live branch. Use the existing artifact store for referenced immutable content; do not introduce a second history store or archive the full provider payload per arm.

**Compaction.** `here` inherits the delivered projection, not everything in the journal or whatever the source compacts to next. For an explicit cut, use the projection as of the cut, including an applicable compaction summary and retained tail. A historical cut that would re-expose text the current projection hides requires explicit raw-history authorization; the first slice rejects it. Never revive text hidden by `/clear`. If the destination cannot replay an opaque provider-native compaction or signed block, reuse a persisted portable projection only if it is actually available and authorized, and mark it as a rerender; otherwise refuse. Do not fall back to silently expanding hidden raw history. Preflight the seed plus suffix and output headroom for each resolved model. If it does not fit, reject with size/window guidance; do not independently compact the starting context for each arm. After the seed request, each child can compact normally; that changes its future cache prefix, not its siblings' seed.

**Isolation and permissions.** Conversation isolation is unconditional; workspace isolation is separate. A normal fork uses the current workspace subject to child policy, not a checkout at the historical entry. An isolated fork uses the existing isolation runner, with auto-apply suppressed; return patch/branch handles for explicit review. For write-enabled comparisons, capture one baseline including allowed uncommitted files and give each arm a separate checkout of that baseline, never the parent or a sibling's checkout. Git isolation does not isolate network, browser, shared MCP, `local://`, or parent-kernel tools. Comparison runs default to read-only and a fixed local input view; ambient writes, shared mutable tools, sibling messaging and live steering are excluded. Allow only execution that the current child, caller and operator policy all permit. Preserved schemas are declarations, never permission: remove declarations when required by policy and record the framing change. Appending an environment notice can explain a changed cwd or missing implementation; it cannot authorize calls. Reuse child identity, cancellation and output delivery; an ordinary fork can be steered after launch without changing the source.

**Privacy.** Treat the projected seed as a copy disclosed to another agent *and* its resolved provider/account/endpoint/project. It can contain sensitive file output, attachments, tool responses and private instructions, even if the suffix is innocuous. Require operator opt-in before agents can use fork mode; project settings cannot grant it. By default allow only the source's approved data scope and retention class. A grant to use a model for an ordinary brief is not a grant to send the parent transcript there. Resolve and check the destination data scope for every arm, retry/route change and the optional judge, before sending content; fail closed if it is unknown or not explicitly authorized. Honor tool/artifact disclosure restrictions and no-persist settings; never expose raw context, credential/cache identifiers or sensitive paths in progress telemetry. If something must be removed, use a new explicitly redacted brief rather than claiming unchanged replay. Parent deletion is not revocation of data already copied or sent; child retention/deletion must cover the fork seed and its references separately. No automatic provider-cache lifetime extension.

## Provider cache contract

There are three distinct outcomes: shared local projection, matching provider-rendered prefix, and a **reported** provider cache read. Sharing the first does not prove the second, and matching the second only makes the third eligible. Expect KV reuse only for matching prefixes on the same resolved model/version, endpoint/backend and eligible cache scope. A different model—even on the same provider or behind the same alias—must build its own KV. Two arms on that other model may still reuse *each other's* matching prefix. Don't pass an upstream continuation ID or reuse the parent's provider session merely to retain a cache route.

| Provider | What is eligible | How to use it for forks | Evidence |
| --- | --- | --- | --- |
| [Anthropic Messages](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) | Cache opt-in via `cache_control` (automatic or explicit). Exact `tools → system → messages` prefix through an eligible breakpoint; model token floor, limited block lookback, account/workspace scope depending on platform, normally 5-minute TTL or opted-in 1-hour TTL. | Put an explicit breakpoint at the final common eligible block when the route supports it. A child can hit a parent entry only if that prefix was actually written and is discoverable at lookup. A cold concurrent fan-out can write more than once: a write becomes visible after response start. If needed, compare waiting for the first real arm to start against immediate fan-out; do not make a hidden warm-up call. | `cache_read_input_tokens`, `cache_creation_input_tokens`; log both, not just a hit Boolean. |
| [OpenAI Responses/Chat](https://developers.openai.com/api/docs/guides/prompt-caching) | Exact rendered prefix on eligible models; boundaries, minimum size, write billing and retention vary. Older models use implicit breakpoints; current Responses models can also support explicit breakpoints. Scope includes model, organization and processing region. `prompt_cache_key` can help route older models; it is not a KV handle. | Keep tools, instructions, history and settings that affect rendering stable. Reuse the parent's compatible routing key only in the same scope, otherwise use a common scoped key where supported. Respect adapter/gateway capabilities; don't assume a Codex or compatible endpoint implements public Responses options. Start from replayed context, not `previous_response_id`. | `input_tokens_details.cached_tokens` (Responses) or `prompt_tokens_details.cached_tokens` (Chat), plus cache-write usage where reported. |
| [Gemini API](https://ai.google.dev/gemini-api/docs/caching) | Implicit prefix caching on supported models, subject to model token floor, project, routing and eviction. Gemini 4 and Interactions are implicit only. Supported Gemini 3/2.5 `generateContent` models also offer model-bound explicit `cachedContent` resources with storage billing and TTL. | Start with implicit reuse: keep tool ordering, system instructions, thinking parameters and previous contents/parts stable; dispatch arms close together. Explicit caches are a separate opt-in resource lifecycle; don't create them on every fork. Don't assume Gemini CLI/other wrappers share the Gemini API's namespace or options. | `usageMetadata.cachedContentTokenCount` (`generateContent`), or `usage.total_cached_tokens` (Interactions). |

Keep the per-child assignment, persona, identifiers and environment deltas after the shared history. Do not inject the normal role/brief ahead of that history. Compare the rendered prefix at an actual adapter boundary, after hooks, rendering and tool normalization; check effective model/route, schema order and request options that affect tokenization. Coalescing adjacent messages, re-uploaded images, a new date reminder, tool restrictions or changed thinking instructions can shorten the common prefix even when the transcript text is identical. An exact `here` capture and a compatible route can match the **parent**; a reconstructed historical cut or restricted tool set may only match **siblings**. Report `parent-prefix`, `sibling-prefix`, `context-only` or `unverified` for what OMP established, plus the provider's separate measured cache counters. A positive counter alone cannot tell whether the parent or a sibling populated it.

## Comparison, costs and reintegration

**Compare mode.** Run N independent arms from the same seed, with the same tool role, workspace inputs, model/options and request/time/output budgets by default. Change only the suffix to compare prompt/persona effects. A model/effort/tool override makes it a configuration comparison; record the changed factor and group by compatible rendered prefix instead of implying they shared KV. Gate original execution against its pinned setup; do not silently fall back to a different arm configuration. Collect stable slots with output refs, duration, resolved configuration, cache/usage and outcome (`completed`, `failed`, `timed out`, `cancelled`); partial runs stay visible and are not graded as completed. Deliver once all slots settle, without feeding one arm's results to another. Ordinary background tasks can continue using normal per-child delivery.

An optional judge gets the fixed rubric, the minimum approved common evidence it needs, and anonymized completed outputs in randomized order. Save the slot mapping separately; reveal it with the report. Do not give the judge task suffixes, agent/model IDs, timestamps, prices, filenames or other run metadata identifying an arm. Submit output as untrusted evidence to a no-tool judge; never treat output text as judge instructions. Report missing arms, ties and possible unblinding (outputs can self-identify); don't rewrite substantive output merely to conceal its style. Fixed settings do not make sampling, tool timing or provider behavior deterministic. For conclusions beyond one run, repeat per variant and counterbalance order; cache warmth and execution load are confounders for latency/cost, not grading criteria for answer quality.

**Cost and limits.** Estimate admission at cold rates (including eligible write premiums), with a bounded arm count and per-arm input/output/request/time limits below the existing task and root cost gates. Cache reads still consume context window and can still cost money. Only newly executed requests count toward child/root spend: flush actual uncached input, cache reads, cache writes, output, side requests and judge usage once to the existing accounting, including partial usage on errors where reported. Use provider usage when available, distinguish missing telemetry from zero, and do not re-bill copied assistant entries. Bound in-memory seed bytes and durable growth separately from chargeable tokens; release pinned state at cancellation/retention boundaries. Reuse existing concurrency controls rather than making cache warming an implicit scheduler or promising savings.

**No merge-back of transcripts.** Branches diverge as child journals. Parent reintegration is the existing result/summary plus a `history://` or artifact link; an explicit later action can apply a reviewed patch against its recorded base with conflict checks. No journal splice, replay of branch side effects or automatic code merge, including for a winning arm. Later work can continue the selected child in its own lifecycle. This is intentionally narrower than T3's separate context merge-back operation.

## First implementation slice

Implement an operator-gated persistent `task` fork on one existing full-history OpenAI Responses route that reports cached-token usage. Support `here` and explicit complete message cuts in the current visible branch, one seed per batch, fixed same-model/same-route non-fallback execution and one compatible read-only child profile. Reuse the existing projection, prompt snapshot capture, child runner, artifact manager and usage reporting. Re-render one common child framing from approved schemas if retaining the parent's schemas would advertise unavailable capabilities; label it accordingly. Support text and complete historical tool-result text; reject unsupported media, unavailable immutable references and opaque compaction with an explicit reason. Do not put model overrides, judge execution, cross-session/host copying, cold-archive replay, worker-shared cache objects or user-defined redaction in this slice. The existing batch outputs are enough to compare different assignments against the same prefix before adding a comparison collector.

Acceptance for the slice:

1. Capture two siblings with different suffixes; compare their adapter inputs through the shared boundary. Verify history roles, completed tool results and projected file text are identical before the suffix; child IDs/registrations are distinct and the parent leaf, provider continuation and jobs are untouched.
2. Fork both `here` while a `task` response is in flight and an earlier complete entry while the parent appends or compacts. Verify the captured cut is immutable, current task/sibling calls are excluded, and invalid, hidden, split, unavailable or policy-denied cuts launch no children.
3. Reopen a child from its own journal; preserve its inherited view and lineage without double-counting historical usage. Check that result collection, per-arm cancellation and request/cost caps still work and that replayed declarations do not grant forbidden execution.
4. On the supported route, record cache read/write when supplied, first-token time and total cost for two otherwise identical runs (one cold, one warm where available). Test deterministic provider-input framing and accounting separately from that measurement; a cache miss is not a correctness failure.

## Decision log

### 2026-12-10 — Slice 2 direction: cross-model forks and normal subagent sibling discussion (session `01a238cd-ab8f-715e-b90f-45cdd4fbfcfc`)

Arthur's verbatim direction:

- `"i mean i want models to be able to fork the main thread and call different models so they can discuss a deisgn decision together an dmaybe split and think from different POVs?"`
- `"they will decide how to communicate t sohuld just be the same as it's now (since we doing this as subagents wher ethey discus, just let them understand and figure out the structure for this)"`

**Decisions recorded:**

1. **No rigid quorum or round engine.** Do not add a separate structured debate/quorum coordinator, turn scheduler, or `compare.judge` orchestrator in Slice 2. Forked siblings are normal read-only subagents that see each other as IRC peers and decide how to split POVs, question assumptions, and critique each other using OMP's existing subagent IRC messaging and peer roster.
2. **Operator-gated cross-provider disclosure (`task.fork.allowedProviders`).** Keep default `[]` (same-provider/same-scope only as in Slice 1). Operator layers (`Settings.grantAuthority()`) opt in to additional destination provider IDs; project and subagent layers are intersected monotonically layer-by-layer so lower layers can only narrow or disable the list, never widen or re-enable a removed provider. Every arm—same-provider or cross-provider—still resolves, verifies, and pins its concrete destination credential, endpoint, org, and project scope across live turns, retries (with adapter-side retry model substitution disabled via `disableModelSubstitution: true`), manual compaction, and auto-compaction (forcing compaction to the active model only via the guarded `sideStreamFn`, disabling provider-native remote compaction, and disabling auxiliary LLM tools such as `jfind` and `read ?q=` image questions), failing closed on any disallowed provider, keyless `'N/A'`/sentinel credential, or unknown/unverified scope.
3. **Supported routes, verified native/prepared adapter contract, and portable context projection.** Support verifiable host-rendered destinations (`openai-responses`, `openai-codex-responses`, and verified non-Foundry `anthropic-messages` with effective endpoint + `ANTHROPIC_BASE_URL` / `ANTHROPIC_CUSTOM_HEADERS` / `chatgpt-account-id` resolution and pinning) AND native/prepared/custom adapters (`antigravity-cli`, `antigravity-acp`, `invocation: "prepared"`, `contextOwner: "native"`, custom APIs) that explicitly implement `sessionCapabilities.forkContract` (both `resolveServingScope` proving concrete endpoint/credential/account/org/project on admission and every dispatch/retry, and `enforcesReadOnlyTools: true` proving native read-only tool enforcement). Fail closed as destinations on adapters that do not implement `forkContract`, as well as `pi-native` gateways, Anthropic Foundry, and dynamic proxy/request-rewriting providers; those routes remain supported as **fork sources** via portable context projection (`findPortableCompactionSummary`, `displayTool` replays) into verified allowlisted destinations. Strip `providerPayload` and `textSignature` from `user`, `developer`, and `assistant` messages; strip historical assistant signatures and opaque reasoning blocks unless verified per-turn serving-scope provenance is present; for compacted `"here"`, verify the original projection against the trigger digest before applying the persisted portable summary rerender (still refusing opaque compaction when no persisted portable summary exists).
4. **Per-arm `model` and `effort` overrides with exact final preflight and honest cache-group framing.** Allow per-arm `model` (subject to `task.perCallModel`, per-call model grants, `task.perCallModelAllow`, firm agent pins, user-tagged `:level` effort pins, and `task.fork.allowedProviders`) and per-arm `effort` (subject to `task.enableEffort` and `task.maxEffort`). Keep forks strictly read-only (`isolated: true`, write/edit/bash/ast_edit/checkpoint/rewind/task remain excluded; `readSummarize: false` forced). Always tokenize the final sanitized projection plus the exact dispatched suffix (including the real `# IRC Peers` block when multi-arm sibling IRC is enabled) with each arm's destination tokenizer (never substituting a source provider's native token count). Include credential kind and fingerprint in cache-group keys and report each arm's framing honestly:
   - `parent-prefix`: only when on the exact same model/route/scope/effort as the parent with verified full rendered wire equivalence and no omitted/disallowed tools.
   - `sibling-prefix`: only when `>= 2` arms share a verified compatible host-rendered scope, credential fingerprint, model/route, effort, and tool prefix.
   - `context-only`: for unique cross-model arms with no sibling sharing their compatible prefix group, or when no parent system prompt snapshot exists.
   - `unverified`: for unique same-model arms whose wire equivalence is not established, and for verified native/prepared destination adapters.
5. **Sibling `irc` discussion for read-only forks.** Include read-only `irc` messaging in the fork allowlist (intersected with caller/operator grants) so forked siblings see each other in `# IRC Peers` (placed in the child's suffix after the shared history so shared KV prefixes stay intact) and exchange messages over `IrcBus` while filesystem `write`/`edit`/`bash`/`ast_edit`/`checkpoint`/`rewind`/`task` stay excluded. Enforce strict disclosure scope in both `# IRC Peers` and `IrcTool` (batch siblings + spawning parent only; fail closed on unrelated registry IDs, `"all"`, or cross-instance addresses), and bind startup IRC parking to each exact pending sibling spawn (`ForkSiblingLifecycle`), draining/discarding undelivered startup mail on attachment or terminal failure/cancellation in both sync and async fan-out paths.

## Second implementation slice

Extend Slice 1 (`task/settings.ts`, `config/settings.ts`, `config/model-registry.ts`, `task/fork.ts`, `task/output-manager.ts`, `session/fork-seed.ts`, `session/session-maintenance.ts`, `sdk.ts`, `task/executor.ts`, `task/index.ts`, `task/structured-subagent.ts`, `tools/irc.ts`, `tools/jfind/index.ts`, `tools/read.ts`, `packages/ai/src/providers/openai-codex-responses.ts`) to support:

1. Operator-only `task.fork.allowedProviders: string[]` (default `[]`) with monotonic layer-by-layer narrowing, concrete destination credential/endpoint/org/project verification and retry/compaction pinning (with `disableModelSubstitution: true` on Codex retries and auxiliary LLM tools disabled), failing closed on keyless `'N/A'`, Foundry, `pi-native`, and uncontracted custom/native destination adapters.
2. Forking from supported routes (including `antigravity-cli` / native / prepared / `pi-native` sources) into verified host-rendered destinations (`openai-responses`, `openai-codex-responses`, verified `anthropic-messages`) and native/prepared/custom adapters implementing `sessionCapabilities.forkContract`, via portable context projection (`displayTool` replays, persisted portable compaction summaries) while stripping `providerPayload` across `user`, `developer`, and `assistant` messages and retaining assistant signatures only on proven matching serving scope.
3. Per-arm `model` and `effort` overrides (read-only only; no `isolated: true`, no `compare`/judge/quorum; respecting firm agent model and user-tagged `:level` effort pins), exact final sanitized preflight (including the real dispatched `# IRC Peers` suffix), and honest per-arm framing labels (`parent-prefix`, `sibling-prefix`, `context-only`, `unverified`) with credential-fingerprinted cache grouping.
4. Read-only sibling `irc` discussion (`# IRC Peers` in the per-sibling suffix, exact pre-allocated batch sibling IDs, `IrcBus` delivery/wakes, strictly scoped to batch siblings + spawning parent, with exact-spawn startup mail cleanup in both sync and async paths) with all write/edit/bash/checkpoint/rewind/task tools excluded.

### 2026-12-29 — Forks are normal subagents that reuse the caller's cache

Arthur's direction: `"they fork from this point and they are just normal subagents with another turn of instructions"`, and that reusing the caller's KV cache is the point of the feature.

Measured on an isolated build, cached input tokens of each child's first request against the caller's prefix: Claude Opus 5.6, 56,998 of 57,002 for both children; GPT-6 Luna on Codex, 28,824 of 28,827 for both; a fork made by a subagent, 53,070 of 53,072 for both.
