/**
 * Bootstrap-only worker selectors dispatched by the shared CLI entrypoint.
 *
 * Keep these strings independent of each worker's protocol module: the CLI must
 * recognize a worker before importing protocol/runtime graphs whose top-level
 * evaluation is unnecessary in an ordinary interactive process.
 */
/** Background self-update selector shared by the CLI dispatcher and `cli/auto-update.ts`. */
export const AUTO_UPDATE_WORKER_ARG = "__omp_worker_auto_update";
/** Computer-worker selector shared by the CLI dispatcher and worker launcher. */
export const COMPUTER_WORKER_ARG = "__omp_worker_computer";
/** Mac-local SSH stdio computer helper; never starts a listener. */
export const COMPUTER_REMOTE_ARG = "__omp_worker_computer_remote";
/** GUI-lineage private Unix socket computer satellite. */
export const COMPUTER_SERVE_ARG = "__omp_worker_computer_serve";
/** Parent-death watchdog thread selector shared by the CLI dispatcher and `startParentWatchdog`. */
export const PARENT_WATCHDOG_WORKER_ARG = "__omp_worker_parent_watchdog";
/** Subagent host worker selector shared by the CLI dispatcher and `SubagentWorker`. */
export const SUBAGENT_WORKER_ARG = "__omp_worker_subagent";
/** Activity-worker selector shared by the CLI dispatcher and worker launcher. */
export const STATS_ACTIVITY_WORKER_ARG = "__omp_worker_stats_activity";
/** Distress journal-flush thread; durable disk work never runs on the control thread. */
export const PERSISTENCE_FLUSH_WORKER_ARG = "__omp_worker_persistence_flush";
/** Antigravity CLI conversation-store thread; must equal pi-ai's `AGY_CONVERSATION_STORE_WORKER_ARG`. */
export const AGY_CONVERSATION_STORE_WORKER_ARG = "__omp_worker_agy_conversation_store";
/** Transcript-index worker selector shared by the CLI dispatcher and `transcript-index-client.ts`. */
export const TRANSCRIPT_INDEX_WORKER_ARG = "__omp_worker_transcript_index";
