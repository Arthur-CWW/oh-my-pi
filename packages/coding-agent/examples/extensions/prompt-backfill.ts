/**
 * Passive Anthropic source-baseline capture for an older OMP binary.
 * Run only on a NEW transcript copy; see docs/session.md. Registers no tools and changes no prompts.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import { toolWireSchema, type Tool } from "@oh-my-pi/pi-ai";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import type { PromptSnapshot } from "../../src/session/preserve-prompt";

export default function (pi: ExtensionAPI): void {
	const output = process.env.OMP_PROMPT_BACKFILL_OUTPUT;
	const marker = process.env.OMP_PROMPT_BACKFILL_MARKER;
	const selectedModel = process.env.OMP_PROMPT_BACKFILL_MODEL;
	const cacheFlagIndex = process.argv.indexOf("--prompt-cache-key");
	const cacheKey =
		cacheFlagIndex >= 0
			? process.argv[cacheFlagIndex + 1]
			: process.argv.find(arg => arg.startsWith("--prompt-cache-key="))?.slice("--prompt-cache-key=".length);
	if (!output || !marker || !selectedModel || !cacheKey || cacheKey.startsWith("--")) {
		throw new Error(
			"prompt-backfill requires OMP_PROMPT_BACKFILL_OUTPUT, OMP_PROMPT_BACKFILL_MARKER, OMP_PROMPT_BACKFILL_MODEL=provider/model and an explicit --prompt-cache-key",
		);
	}
	let armed = false;
	let captured = false;
	let typedSystemPrompt: string[] = [];
	pi.on("before_agent_start", (event, ctx) => {
		armed =
			!captured &&
			ctx.agent.kind === "main" &&
			event.prompt.includes(marker) &&
			ctx.model !== undefined &&
			`${ctx.model.provider}/${ctx.model.id}` === selectedModel;
		if (armed) {
			const blocks: unknown = event.systemPrompt;
			if (typeof blocks === "string") typedSystemPrompt = [blocks];
			else if (Array.isArray(blocks) && blocks.every(block => typeof block === "string"))
				typedSystemPrompt = [...blocks];
			else throw new Error("Source runtime did not expose typed system prompt blocks");
		}
	});
	pi.on("before_provider_request", async (event, ctx) => {
		if (
			!armed ||
			captured ||
			ctx.agent.kind !== "main" ||
			!ctx.model ||
			`${ctx.model.provider}/${ctx.model.id}` !== selectedModel
		)
			return;
		if (ctx.model.api !== "anthropic-messages")
			throw new Error("prompt-backfill only captures verified Anthropic Messages payloads");
		const payload = event.payload;
		if (
			!payload ||
			typeof payload !== "object" ||
			!("messages" in payload) ||
			!Array.isArray(payload.messages) ||
			!("tools" in payload) ||
			!Array.isArray(payload.tools) ||
			payload.tools.length === 0 ||
			!("system" in payload) ||
			!Array.isArray(payload.system)
		)
			return;
		const lastUser = payload.messages.findLast(
			message => message && typeof message === "object" && message.role === "user",
		);
		if (!lastUser || !JSON.stringify(lastUser.content).includes(marker)) return;
		const activeToolNames = pi.getActiveTools();
		const allTools = pi.getAllTools();
		const toolSchemas: Tool[] = payload.tools.map((value: unknown) => {
			if (
				!value ||
				typeof value !== "object" ||
				!("name" in value) ||
				typeof value.name !== "string" ||
				!("input_schema" in value) ||
				!value.input_schema ||
				typeof value.input_schema !== "object"
			) {
				throw new Error(
					"Cannot backfill a native/unknown Anthropic tool definition without a verified generic schema",
				);
			}
			const registered = allTools.find(tool => tool.name === value.name);
			if (!registered || !activeToolNames.includes(registered.name))
				throw new Error(`Unmatched source wire tool ${value.name}; refusing inferred tool identity`);
			return {
				name: registered.name,
				description: "description" in value && typeof value.description === "string" ? value.description : "",
				parameters: JSON.parse(JSON.stringify(value.input_schema)),
			};
		});
		if (toolSchemas.length !== activeToolNames.length)
			throw new Error("Source active tools and actual wire roster differ; refusing inferred schemas");
		const executionToolSchemas = allTools.map(tool => ({
			name: tool.name,
			description: tool.description,
			parameters: JSON.parse(JSON.stringify(toolWireSchema(tool))),
		}));
		const now = new Date();
		const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
		let reminderEnvironment: PromptSnapshot["reminderEnvironment"];
		let initialReminder: string | undefined;
		for (const message of payload.messages) {
			if (!message || typeof message !== "object" || message.role !== "user") continue;
			const text =
				typeof message.content === "string"
					? message.content
					: Array.isArray(message.content)
						? message.content
								.flatMap((part: unknown) =>
									part &&
									typeof part === "object" &&
									"type" in part &&
									part.type === "text" &&
									"text" in part &&
									typeof part.text === "string"
										? [part.text]
										: [],
								)
								.join("\n")
						: "";
			const match =
				/<system-reminder>\r?\nToday: (\d{4}-\d{2}-\d{2}); current working directory: '([^\n]*)'\.[\s\S]*?<\/system-reminder>/.exec(
					text,
				);
			if (match) {
				reminderEnvironment = { date: match[1]!, cwd: match[2]! };
				initialReminder = match[0];
			}
			break;
		}
		const snapshot: PromptSnapshot = {
			systemPrompt: typedSystemPrompt,
			toolSchemas,
			executionToolSchemas,
			activeToolNames,
			environment: {
				host: process.env.OMP_HOST || os.hostname(),
				platform: os.platform(),
				arch: os.arch(),
				cwd: ctx.cwd,
				date,
			},
			environmentPrompt: typedSystemPrompt,
			reminderEnvironment,
			initialReminder,
			promptCacheKey: cacheKey,
			dateCwdReminders: initialReminder ? undefined : { injections: [], controls: [] },
			providerPrefix: {
				api: ctx.model.api,
				fields: { system: payload.system, tools: payload.tools },
				messagePrefix: [],
			},
		};
		// Exclusive creation rejects existing files/symlinks; private content never reaches stdout or a tool result.
		const file = await fs.open(output, "wx", 0o600);
		try {
			await file.writeFile(`${JSON.stringify(snapshot)}\n`);
		} finally {
			await file.close();
		}
		captured = true;
		armed = false;
		pi.logger.debug("Saved private source prompt snapshot", { output });
	});
}
