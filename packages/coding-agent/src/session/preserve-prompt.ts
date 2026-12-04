import * as os from "node:os";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { validateAgentToolArguments } from "@oh-my-pi/pi-agent-core";
import type { Context, Tool } from "@oh-my-pi/pi-ai";
import { toolWireSchema } from "@oh-my-pi/pi-ai";
import { isDeepStrictEqual } from "node:util";
import type { Dialect } from "@oh-my-pi/pi-ai/dialect";
import type { DateCwdReminderSnapshot } from "./date-cwd-reminder";
import type { PromptSnapshotSource } from "./prompt-prefix-replay";
import { isRecord as record } from "@oh-my-pi/pi-utils";

/** Only prompt-bearing fields: credentials, request IDs and sampling options are never persisted. */
export interface ProviderPromptPrefix {
	api: string;
	fields: Record<string, unknown>;
	configFields?: Record<string, unknown>;
	messagePrefix?: unknown[];
}

const PREFIX_FIELDS = [
	"system",
	"tools",
	"instructions",
	"systemInstruction",
	"system_instruction",
	"toolConfig",
	"tool_config",
] as const;

function promptFields(value: Record<string, unknown>): Record<string, unknown> {
	const fields: Record<string, unknown> = {};
	for (const key of PREFIX_FIELDS) if (Object.hasOwn(value, key)) fields[key] = value[key];
	return fields;
}

/** Capture after before_provider_request hooks, including provider-rendered descriptions and ordering. */
export function captureProviderPromptPrefix(payload: unknown, api: string): ProviderPromptPrefix | undefined {
	if (!record(payload)) return undefined;
	const prefix: ProviderPromptPrefix = { api, fields: promptFields(payload) };
	if (record(payload.config)) prefix.configFields = promptFields(payload.config);
	if (Array.isArray(payload.messages)) {
		prefix.messagePrefix = [];
		for (const message of payload.messages) {
			if (!record(message) || (message.role !== "system" && message.role !== "developer")) break;
			prefix.messagePrefix.push(message);
		}
	}
	if (
		Object.keys(prefix.fields).length === 0 &&
		Object.keys(prefix.configFields ?? {}).length === 0 &&
		!Array.isArray(payload.messages) &&
		!Array.isArray(payload.input) &&
		!Array.isArray(payload.contents)
	)
		return undefined;
	return JSON.parse(JSON.stringify(prefix));
}

/** Reapply only the saved prompt, after destination hooks, leaving history and live request options alone. */
export function applyProviderPromptPrefix(payload: unknown, prefix: ProviderPromptPrefix, api: string): unknown {
	if (!record(payload) || prefix.api !== api) {
		throw new Error(`Cannot preserve prompt across incompatible provider request formats (${prefix.api} -> ${api})`);
	}
	const result = { ...payload };
	for (const key of PREFIX_FIELDS) delete result[key];
	Object.assign(result, structuredClone(prefix.fields));
	if (prefix.configFields || record(payload.config)) {
		const config = record(payload.config) ? { ...payload.config } : {};
		for (const key of PREFIX_FIELDS) delete config[key];
		result.config = { ...config, ...structuredClone(prefix.configFields ?? {}) };
	}
	if (prefix.messagePrefix && Array.isArray(payload.messages)) {
		let index = 0;
		while (index < payload.messages.length) {
			const message: unknown = payload.messages[index];
			if (!record(message) || (message.role !== "system" && message.role !== "developer")) break;
			index++;
		}
		if (index !== 0 || prefix.messagePrefix.length !== 0) {
			result.messages = [...structuredClone(prefix.messagePrefix), ...payload.messages.slice(index)];
		}
	}
	return result;
}

/** JSON-only snapshot of the effective request prefix, never executable authority. */
export interface PromptSnapshot {
	systemPrompt: string[];
	toolSchemas?: Tool[];
	executionToolSchemas: Tool[];
	activeToolNames?: string[];
	environment: { host: string; platform: string; arch: string; cwd: string; date: string };
	promptCacheKey?: string;
	/** First reminder attached to copied history; later environment truth belongs at its tail. */
	reminderEnvironment?: { cwd: string; date: string };
	/** Literal actual first-user prelude captured by an older runtime without injector state. */
	initialReminder?: string;
	/** Rendered discovery surface, used only to explain changes at the history tail. */
	environmentPrompt: string[];
	providerPrefix?: ProviderPromptPrefix;
	dateCwdReminders?: DateCwdReminderSnapshot;
	evalPreludeNames?: string[];
	inbandToolSchemas?: Tool[];
	dialect?: Dialect;
	/**
	 * Newest compaction entry on the branch when this prefix was captured. A
	 * later compaction rewrites the conversation, so the recorded prefix is no
	 * longer what the provider holds and a resumed process re-renders instead
	 * of replaying it.
	 */
	compactionThroughEntryId?: string;
	/** Instruction files, rules and skills the rendered prompt carried, by identity hash. */
	sourceHashes?: PromptSnapshotSource[];
}

export function promptEnvironment(cwd: string, date: string): PromptSnapshot["environment"] {
	return { host: process.env.OMP_HOST || os.hostname(), platform: os.platform(), arch: os.arch(), cwd, date };
}

export function snapshotTools(tools: readonly Tool[]): Tool[] {
	return JSON.parse(
		JSON.stringify(
			tools.map(tool => {
				const { name, description, strict, deferLoading, customFormat, customWireName, native, examples } = tool;
				return {
					name,
					description,
					parameters: toolWireSchema(tool),
					strict,
					deferLoading,
					customFormat,
					customWireName,
					native,
					examples,
				};
			}),
		),
	);
}

/** Descriptions are documentation; parameter contracts and tool formats are execution authority. */
export function compatibleTool(source: Tool, destination: Tool): boolean {
	return (
		isDeepStrictEqual(source.parameters, JSON.parse(JSON.stringify(toolWireSchema(destination)))) &&
		(source.customFormat === undefined || isDeepStrictEqual(source.customFormat, destination.customFormat)) &&
		(source.customWireName === undefined || source.customWireName === destination.customWireName) &&
		isDeepStrictEqual(source.native, destination.native)
	);
}

export function unavailableToolAfterMove(name: string): Error {
	return new Error(
		`${name} not available on ${process.env.OMP_HOST || os.hostname()} after move (missing or incompatible execution schema)`,
	);
}

/** Mounted/eval dispatch must obey the same source execution contract as native calls. */
export function assertPreservedExecutionTool(snapshot: PromptSnapshot, name: string, tool: Tool | undefined): void {
	const source = snapshot.executionToolSchemas.find(schema => schema.name === name);
	if (source && (!tool || !compatibleTool(source, tool))) throw unavailableToolAfterMove(name);
}
/** A missing/incompatible implementation is an actual failing tool, never a no-op. */
export function preservedExecutionTools(
	snapshot: PromptSnapshot,
	resolve: (name: string) => AgentTool | undefined,
): AgentTool[] {
	const activeNames = snapshot.activeToolNames ? new Set(snapshot.activeToolNames) : undefined;
	return snapshot.executionToolSchemas
		.filter(schema => !activeNames || activeNames.has(schema.name))
		.map(schema => {
			const destination = resolve(schema.name);
			const compatible = destination !== undefined && compatibleTool(schema, destination);
			const wrapper: AgentTool = {
				...destination,
				...schema,
				parameters: schema.parameters,
				label: destination?.label ?? schema.name,
				execute: async (toolCallId, args, signal, onUpdate, context) => {
					const target = resolve(schema.name);
					if (!target || (target === destination ? !compatible : !compatibleTool(schema, target))) {
						throw unavailableToolAfterMove(schema.name);
					}
					const validated = validateAgentToolArguments(target, {
						type: "toolCall",
						id: toolCallId,
						name: schema.name,
						arguments: args as Record<string, unknown>,
					});
					return target.execute(toolCallId, validated, signal, onUpdate, context);
				},
			};
			return wrapper;
		});
}

export function preservedRequestPrefix(context: Context, snapshot: PromptSnapshot): Context {
	return { ...context, systemPrompt: snapshot.systemPrompt, tools: snapshot.toolSchemas };
}
