import { expect, test } from "bun:test";
import { Settings } from "../../src/config/settings";
import type { ToolSession } from "../../src/tools";
import { createBrowserPrelude } from "../../src/tools/browser";

function browserHost() {
	const session: ToolSession = {
		cwd: import.meta.dir,
		hasUI: false,
		settings: Settings.isolated({ "browser.enabled": true }),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
	};
	return { prelude: createBrowserPrelude(session), context: { session, toolCallId: "object-app-refusal" } };
}

test("describes a successful browser inventory call", async () => {
	const { prelude, context } = browserHost();
	const parameters = { action: "tabs" };
	const result = await prelude.invoke(parameters, context);
	expect(prelude.status?.(parameters, result)).toBe("tabs");
});

for (const key of ["cdp_url", "cdpUrl"]) {
	test(`refuses object app and gives the exact CDP call (${key})`, async () => {
		const { prelude, context } = browserHost();
		const endpoint = "https://cdp.example.test:9443/endpoint?lease=a%2Fb";
		await expect(
			prelude.invoke(
				{
					action: "open",
					name: "leased",
					url: "about:blank",
					target: "chosen",
					app: { [key]: endpoint, target: "do-not-override" },
				},
				context,
			),
		).rejects.toThrow(
			'Use this corrected CDP URL call instead: await browser.open({"name":"leased","url":"about:blank","target":"chosen","app":"https://cdp.example.test:9443/endpoint?lease=a%2Fb"});',
		);
	});
}

test("gives the exact targets call and preserves an object selector's explicit target", async () => {
	const { prelude, context } = browserHost();
	await expect(
		prelude.invoke({ action: "targets", app: { cdp_url: "http://127.0.0.1:9222", target: "page-7" } }, context),
	).rejects.toThrow('await browser.targets({"app":"http://127.0.0.1:9222","target":"page-7"});');
});

test("does not silently discard an unrecognized object selector", async () => {
	const { prelude, context } = browserHost();
	for (const app of [{ cdp: "http://127.0.0.1:9222" }, { tern: false }, {}, []]) {
		await expect(prelude.invoke({ action: "open", app }, context)).rejects.toThrow(
			'browser app must be a string, not an object. Pass app as a string: for CDP, use await browser.open({ app: "http://HOST:PORT" });',
		);
	}
});
