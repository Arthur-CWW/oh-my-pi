import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { remoteBrowserEndpoint, remoteRelayPort } from "@oh-my-pi/pi-coding-agent/tools/browser/remote";

// Privacy invariants: configuration selects one SSH alias and one Mac loopback
// port; it must never introduce SSH options/commands or forward an arbitrary
// network destination or authenticated URL. No SSH or Mac access in this suite.
describe("browser remote endpoint privacy boundaries", () => {
	it("rejects option, command and URL mutations of an SSH alias before a process can start", () => {
		const aliases = ["arthur-macbook-pro", "mac.local", "agent_mac"];
		for (const alias of aliases) {
			const mutations = [
				`-${alias}`,
				`${alias} -oProxyCommand=sh`,
				`${alias};id`,
				`${alias}\nid`,
				`user@${alias}`,
				`ssh://${alias}`,
				`${alias}:22`,
				`${alias}/path`,
				`${alias}\u0000`,
				` ${alias}`,
				`${alias}\t`,
			];
			for (const host of mutations) expect(() => remoteBrowserEndpoint(host, 9222)).toThrow();
		}
	});

	it("rejects malformed ports so CDP forwarding cannot escape its numeric port boundary", () => {
		for (const port of [-Infinity, -1, 0, 0.5, 9222.5, 65536, Infinity, NaN]) {
			expect(() => remoteBrowserEndpoint("arthur-macbook-pro", port)).toThrow();
		}
	});

	it("rejects non-loopback, credentialed and non-origin relay URLs rather than broadening SSH access", () => {
		for (const origin of ["localhost", "127.0.0.1", "[::1]"]) {
			for (const url of [
				`https://${origin}:9224`,
				`ws://${origin}:9224`,
				`http://user@${origin}:9224`,
				`http://user:password@${origin}:9224`,
				`http://${origin}:9224/private`,
				`http://${origin}:9224/?token=secret`,
				`http://${origin}:9224/#private`,
			])
				expect(() => remoteRelayPort(url)).toThrow();
		}
		for (const host of [
			"example.com",
			"arthur-macbook-pro",
			"192.168.1.2",
			"0.0.0.0",
			"127.0.0.2",
			"localhost.example.com",
		]) {
			expect(() => remoteRelayPort(`http://${host}:9224`)).toThrow();
		}
	});
});

// Real prelude, real SSH: an `.invalid` alias cannot resolve, so any open that
// gets past the target guard fails at the tunnel with the remote host named.
describe("remote browser.open target guard", () => {
	const host = "omp-remote-guard.invalid";
	function remoteSession(relay: boolean): ToolSession {
		return {
			cwd: process.cwd(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated({
				"browser.enabled": true,
				"browser.webkit": false,
				"browser.remoteHost": host,
				"browser.relay": relay,
			}),
		};
	}
	async function openError(session: ToolSession, parameters: Record<string, unknown>): Promise<string> {
		const prelude = createBrowserPrelude(session);
		const name = `remote-guard-${crypto.randomUUID()}`;
		const error = await prelude
			.invoke({ action: "open", name, timeout: 20, ...parameters }, { session, toolCallId: name })
			.then(
				() => undefined,
				(failure: unknown) => failure,
			);
		expect(error).toBeInstanceOf(Error);
		return (error as Error).message;
	}
	let savedRelayEnv: string | undefined;
	beforeEach(() => {
		savedRelayEnv = process.env.PI_BROWSER_RELAY;
		delete process.env.PI_BROWSER_RELAY;
	});
	afterEach(() => {
		if (savedRelayEnv === undefined) delete process.env.PI_BROWSER_RELAY;
		else process.env.PI_BROWSER_RELAY = savedRelayEnv;
	});

	it("refuses a bare remote relay open before any SSH tunnel or tab attachment", async () => {
		const message = await openError(remoteSession(true), {});
		expect(message).toContain("Remote relay opens require an explicit target");
		expect(message).not.toContain("SSH host");
	});

	it("lets an explicit relay target and the managed remote browser proceed to the tunnel", async () => {
		const targeted = await openError(remoteSession(true), { target: "Example Domain" });
		expect(targeted).toContain(`Cannot connect to browser on SSH host ${host}`);
		const managed = await openError(remoteSession(false), {});
		expect(managed).toContain(`Cannot connect to browser on SSH host ${host}`);
		expect(managed).not.toContain("explicit target");
		// The SSH child is polled, so an unresolvable host surfaces after ~10 s per open.
	}, 60_000);
});
