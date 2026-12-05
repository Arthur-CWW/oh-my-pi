import { describe, expect, it } from "bun:test";
import { Settings } from "../src/config/settings";
import { createToolCommandHandler, toolCommandNames } from "../src/exec/tool-command-host";
import { parseToolArgs, renderToolHelp } from "../src/exec/tool-cli";
import { LspTool } from "../src/lsp/tool";
import { lspSchema } from "../src/lsp/types";
import type { ToolSession } from "../src/tools";
import { enabledToolCommandNames, type ToolCommandState } from "../src/tools/tool-commands";

const parse = (schema: unknown, argv: string[]) => parseToolArgs(schema, argv, { cwd: "/", stdin: "" });

// Effect Schema.Number's JSON wire domain includes finite numbers and encoded non-finite strings.
const numberWireSchema = { anyOf: [{ type: "number" }, { type: "string", enum: ["NaN", "Infinity", "-Infinity"] }] };

describe("native tool command surface", () => {
	it("registers legal active and mounted canonical names, not disabled, reserved, invalid or stale names", () => {
		const active = new Set(["note", "lsp", "github", "ast_grep", "oracle_ask", "bash", "echo", "a/b"]);
		const state = {
			tools: new Map([...active, "library", "mcp__linear_create_issue", "disabled"].map(name => [name, undefined])),
			mountedNames: new Set(["library", "mcp__linear_create_issue", "missing"]),
			isActive: (name: string) => active.has(name),
		};
		expect(enabledToolCommandNames(state)).toEqual([
			"note",
			"lsp",
			"github",
			"ast_grep",
			"oracle_ask",
			"library",
			"mcp__linear_create_issue",
		]);
		active.delete("note");
		state.mountedNames.delete("library");
		expect(enabledToolCommandNames(state)).not.toContain("note");
		expect(enabledToolCommandNames(state)).not.toContain("library");
	});

	it("serves a real active top-level tool's schema through bash and revokes stale handlers with the transport", async () => {
		const active = new Set(["bash", "lsp"]);
		const session: ToolSession = {
			cwd: "/",
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated({}),
			isToolActive: name => active.has(name),
		};
		const tool = new LspTool(session);
		const state: ToolCommandState = {
			tools: new Map([[tool.name, tool]]),
			mountedNames: new Set(),
			builtInNames: new Set([tool.name]),
			isActive: name => active.has(name),
		};
		session.toolCommands = state;
		const handler = createToolCommandHandler({ session, toolCallId: "surface-help" });
		const request = { name: "lsp", argv: ["--help"], cwd: "/", stdin: "" };
		expect(toolCommandNames(session)).toContain("lsp");
		const help = await handler(request);
		expect(help.exitCode).toBe(0);
		expect(help.stdout).toContain("--action");
		active.delete("lsp");
		expect((await handler(request)).exitCode).toBe(1);
		active.add("lsp");
		active.delete("bash");
		expect(toolCommandNames(session)).toEqual([]);
		expect((await handler(request)).exitCode).toBe(1);
	});
});

describe("schema union command coercion", () => {
	for (const combinator of ["anyOf", "oneOf"]) {
		it(`keeps an open numeric ${combinator} from becoming the enum of its exceptional arm`, async () => {
			const schema = { type: "object", properties: { limit: { [combinator]: numberWireSchema.anyOf } } };
			expect(await parse(schema, ["--limit", "3"])).toEqual({ limit: 3 });
			expect(await parse(schema, ["--limit", "1.5"])).toEqual({ limit: 1.5 });
			expect(await parse(schema, ["--limit", "Infinity"])).toEqual({ limit: "Infinity" });
			expect(renderToolHelp({ name: "numeric", schema })).not.toContain("{NaN|Infinity|-Infinity}");
		});

		it(`preserves true finite ${combinator} enums and rejects values outside their domain`, async () => {
			const schema = { type: "object", properties: { choice: { [combinator]: [{ const: 1 }, { enum: [3, 5] }] } } };
			expect(await parse(schema, ["--choice", "3"])).toEqual({ choice: 3 });
			await expect(parse(schema, ["--choice", "2"])).rejects.toThrow("expected an enum member");
			expect(renderToolHelp({ name: "finite", schema })).toContain("{1|3|5}");
		});
	}

	it("does not inherit enum or scalar restrictions from an arm beside an unconstrained arm", async () => {
		const schema = { type: "object", properties: { value: { anyOf: [{ type: "number", enum: [1] }, {}] } } };
		expect(await parse(schema, ["--value", "arbitrary"])).toEqual({ value: "arbitrary" });
	});

	it("retains real LSP action validation while binding numeric line and timeout flags", async () => {
		const schema = lspSchema.toJsonSchema();
		expect(await parse(schema, ["definition", "--line", "3", "--timeout", "10"])).toEqual({
			action: "definition",
			line: 3,
			timeout: 10,
		});
		await expect(parse(schema, ["not-an-action"])).rejects.toThrow("expected an enum member");
	});
});

describe("schema-derived subcommand help", () => {
	const definition = {
		name: "tagged",
		schema: {
			$ref: "#/$defs/command",
			$defs: {
				command: {
					oneOf: [
						{
							type: "object",
							properties: { action: { const: "find", type: "string" }, query: { type: "string" } },
							required: ["action", "query"],
						},
						{
							type: "object",
							properties: { action: { const: "remove", type: "string" }, id: { type: "string" } },
							required: ["action", "id"],
						},
					],
				},
			},
		},
	};

	it("selects the tagged branch through local refs without requiring or executing its arguments", () => {
		const help = renderToolHelp(definition, "find");
		expect(help).toContain("tagged find <query>");
		expect(help).toContain("--query");
		expect(help).not.toContain("--id");
		expect(help).not.toContain("--action");
		// Selecting help must not mutate the original schema used on the next invocation.
		expect(renderToolHelp(definition)).toContain("--action");
	});

	it("rejects unknown tags and finite positional enums that are not tagged unions", () => {
		expect(() => renderToolHelp(definition, "unknown")).toThrow("unknown help subcommand");
		expect(() => renderToolHelp({ name: "lsp", schema: lspSchema.toJsonSchema() }, "definition")).toThrow(
			"subcommand help requires a tagged schema union",
		);
	});

	it("does not present an ambiguous branch as operation-specific help", () => {
		const branch = definition.schema.$defs.command.oneOf[0]!;
		const ambiguous = {
			name: "ambiguous",
			schema: { anyOf: [branch, { ...branch, description: "overlapping tag" }] },
		};
		expect(() => renderToolHelp(ambiguous, "find")).toThrow("ambiguous help subcommand");
	});
});
