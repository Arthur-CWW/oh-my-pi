import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

// Run the real resolver in a fresh process so its profile and HOME cannot be
// affected by another test importing pi-utils or modifying the directory globals.
test.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
	"adopts only usable MCP OAuth from the pinned database's own legacy profile, once",
	async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ai-mcp-oauth-adoption-"));
		try {
			const child = Bun.spawn(
				[
					process.execPath,
					"--no-install",
					"--no-env-file",
					"--eval",
					String.raw`
import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { getAgentDbPath, sameProfileLegacyAgentDb, setProfile } from "@oh-my-pi/pi-utils/dirs";

const home = process.env.HOME;
const xdg = path.join(process.env.XDG_DATA_HOME, "omp");
const legacy = path.join(home, ".omp", "agent", "agent.db");
const target = path.join(xdg, "agent.db");
const namedLegacy = path.join(home, ".omp", "profiles", "work", "agent", "agent.db");
const namedTarget = path.join(xdg, "profiles", "work", "agent.db");
const id = (name, profile = "default") => "mcp_oauth:profile:" + profile + ":https://mcp.example.test/" + name;
const copied = id("adopted?project_ref=abc");
const noRefresh = "mcp_oauth:profile:default:http://localhost:9876/sse";
const oauth = {
	access: "legacy-bearer",
	refresh: "legacy-refresh",
	expires: Date.now() + 3_600_000,
	tokenUrl: "https://issuer.example.test/token",
	authorizationUrl: "https://issuer.example.test/authorize",
	clientId: "fixture-client",
	clientSecret: "fixture-client-secret",
	resource: "https://mcp.example.test/",
	scope: "read write",
};
const newer = { ...oauth, access: "new-bearer" };

async function withStore(dbPath, run) {
	const store = await SqliteAuthCredentialStore.open(dbPath);
	try { await run(store); } finally { store.close(); }
}

// Both databases existed before the location was pinned. Seed the target first
// so it can have an existing slot and tombstone before the donor is available.
await withStore(target, async store => {
	await store.saveOAuth(id("newer"), newer);
	await store.saveOAuth(id("target-disabled"), newer);
	await store.deleteAuthCredentials(id("target-disabled"), "target tombstone");
});
await withStore(namedTarget, () => {});
await withStore(legacy, async store => {
	await store.saveOAuth(copied, { ...oauth, unrelated: { opaque: "not MCP refresh material" } });
	await store.saveOAuth(noRefresh, { ...oauth, refresh: "" });
	for (const name of ["newer", "target-disabled", "donor-disabled", "donor-blocked", "malformed"]) {
		await store.saveOAuth(id(name), oauth);
	}
	await store.saveOAuth(id("expired"), { ...oauth, expires: Date.now() - 1 });
	await store.saveOAuth(id("bad-client"), { ...oauth, clientId: {} });
	await store.saveOAuth(id("work", "work"), { ...oauth, access: "wrong-profile-bearer" });
	await store.saveOAuth("mcp_oauth:https://mcp.example.test/unstamped", oauth);
	await store.saveOAuth("mcp_oauth:profile:default:ftp://mcp.example.test/", oauth);
	await store.saveApiKey("openai", "unrelated-api-key");
	await store.saveApiKey(id("not-oauth"), "unrelated-mcp-api-key");
	store.setCache("unrelated-setting", "local-only", Math.floor(oauth.expires / 1000));
});
{
	using db = new Database(legacy);
	const put = db.prepare("INSERT INTO auth_credentials (provider, credential_type, data, disabled_cause) " +
		"VALUES (?, 'oauth', ?, ?)");
	const data = JSON.stringify(oauth);
	put.run(id("donor-disabled"), data, "latest donor tombstone");
	const { lastInsertRowid: blockedId } = put.run(id("donor-blocked"), data, null);
	db.run("INSERT INTO auth_credential_blocks VALUES (?, ?, '', ?, 0)", [blockedId, id("donor-blocked") + ":oauth", oauth.expires]);
	put.run(id("malformed"), "not JSON", null);
	put.run(id("wrong-type"), JSON.stringify({ ...oauth, type: "api_key" }), null);
}
await withStore(namedLegacy, async store => {
	await store.saveOAuth(id("work", "work"), oauth);
	await store.saveOAuth(copied, { ...oauth, access: "wrong-profile-bearer" });
});
const originalDonor = await readFile(legacy);

assert.equal(getAgentDbPath(), target);
assert.deepEqual(sameProfileLegacyAgentDb(target), { path: legacy, profile: "default" });
assert.equal(sameProfileLegacyAgentDb(legacy), undefined);
await withStore(legacy, store => assert.equal(store.getOAuth(copied)?.access, oauth.access));
const alternate = getAgentDbPath(path.join(home, "alternate"));
assert.equal(sameProfileLegacyAgentDb(alternate), undefined);
await withStore(alternate, store => assert.deepEqual(store.listAuthCredentials(), []));

await withStore(undefined, async store => {
	assert.deepEqual(store.getOAuth(copied), oauth);
	assert.equal(store.getOAuth(noRefresh)?.refresh, "");
	assert.deepEqual(store.getOAuth(id("newer")), newer);
	assert.deepEqual(store.listAuthCredentials().map(row => row.provider).sort(), [copied, id("newer"), noRefresh].sort());
	const disabled = await store.listDisabledCredentials();
	assert.deepEqual(disabled.map(row => [row.provider, row.cause]), [[id("target-disabled"), "target tombstone"]]);
	assert.equal(store.getCache("unrelated-setting"), null);
});
assert.deepEqual(await readFile(legacy), originalDonor);
{
	using db = new Database(target);
	db.run("DELETE FROM auth_credentials WHERE provider = ?", [copied]);
}
await withStore(undefined, store => assert.equal(store.getOAuth(copied), null));

setProfile("work");
assert.equal(getAgentDbPath(), namedTarget);
await withStore(undefined, store => {
	assert.deepEqual(store.listAuthCredentials().map(row => row.provider), [id("work", "work")]);
	assert.deepEqual(store.getOAuth(id("work", "work")), oauth);
});
`,
				],
				{
					cwd: import.meta.dir,
					env: {
						HOME: root,
						PATH: process.env.PATH ?? "",
						XDG_DATA_HOME: path.join(root, "data"),
						XDG_STATE_HOME: path.join(root, "state"),
						XDG_CACHE_HOME: path.join(root, "cache"),
					},
					stdout: "ignore",
					stderr: "pipe",
				},
			);
			const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
			expect(exitCode, stderr).toBe(0);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	},
);
