import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { loadSessionFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { type JournalPersistenceReceipt, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorageIdentity } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";

// All transcript bodies below come from real SessionManager user-message APIs.
// No providers, replacement methods, fake clocks, or filesystem stubs are used.
describe("native journal persistence evidence", () => {
	let root: TempDir;
	let cwd: string;
	let originalAgentDir: string;
	let originalAgentDirEnv: string | undefined;
	const managers: SessionManager[] = [];

	beforeEach(() => {
		originalAgentDir = getAgentDir();
		originalAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
		root = TempDir.createSync("@pi-journal-receipt-");
		cwd = path.join(root.path(), "project");
		fs.mkdirSync(cwd);
		setAgentDir(path.join(root.path(), "agent"));
	});

	afterEach(async () => {
		// A real failed publication can leave a deliberate error latch. Closing
		// every manager is still required before deleting its temporary files.
		await Promise.allSettled(managers.splice(0).map(manager => manager.close()));
		closeSessionIndex();
		setAgentDir(originalAgentDir);
		if (originalAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = originalAgentDirEnv;
		await root.remove();
	});

	function createManager(): SessionManager {
		const manager = SessionManager.create(cwd, path.join(root.path(), "sessions"), new FileSessionStorage());
		managers.push(manager);
		return manager;
	}

	function sessionFile(manager: SessionManager): string {
		const file = manager.getSessionFile();
		if (!file) throw new Error("Expected file-backed session");
		return file;
	}

	function diskIdentity(file: string): SessionStorageIdentity {
		const stat = fs.statSync(file);
		return { stamp: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`, size: stat.size };
	}

	function appendUser(manager: SessionManager, text: string): string {
		return manager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
	}

	async function persistedManager(): Promise<SessionManager> {
		const manager = createManager();
		appendUser(manager, "Persisted user checkpoint");
		await manager.ensureOnDisk();
		return manager;
	}

	async function nextTurn(): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
	}

	it("does not flush an unmaterialized user body merely to obtain evidence", async () => {
		const manager = createManager();
		appendUser(manager, "Not yet published");
		const file = sessionFile(manager);
		expect(fs.existsSync(file)).toBe(false);
		expect(await manager.awaitJournalPersistence()).toBeUndefined();
		expect(fs.existsSync(file)).toBe(false);
	});

	it("attests actual full publication, append and title bytes without rewriting on reads", async () => {
		const manager = await persistedManager();
		const file = sessionFile(manager);
		const published = await manager.awaitJournalPersistence();
		expect(published).toEqual({ stamp: diskIdentity(file).stamp });
		const beforeAppend = fs.statSync(file);

		appendUser(manager, "A completed native append");
		const appended = await manager.awaitJournalPersistence();
		expect(appended).toEqual({ stamp: diskIdentity(file).stamp });
		expect(appended?.stamp).not.toBe(published?.stamp);
		expect(fs.statSync(file).ino).toBe(beforeAppend.ino);
		expect(fs.statSync(file).size).toBeGreaterThan(beforeAppend.size);

		expect(await manager.setSessionName("Receipt-backed user title", "user")).toBe(true);
		const titled = await manager.awaitJournalPersistence();
		expect(titled).toEqual({ stamp: diskIdentity(file).stamp });
		expect(titled?.stamp).not.toBe(appended?.stamp);
		const loaded = await loadSessionFile(file);
		expect(loaded.entries.find(entry => entry.type === "session")?.title).toBe("Receipt-backed user title");

		const bytes = fs.readFileSync(file);
		const identity = diskIdentity(file);
		for (let i = 0; i < 3; i++) expect(await manager.awaitJournalPersistence()).toEqual(titled);
		expect(fs.readFileSync(file)).toEqual(bytes);
		expect(diskIdentity(file)).toEqual(identity);
	});

	it("attests a synchronous branch publication before any asynchronous flush can repair it", async () => {
		const manager = createManager();
		const leaf = appendUser(manager, "Synchronous publication checkpoint");
		// flushSync intentionally leaves a fresh user-only session unmaterialized.
		// Explicit branch creation forces the real synchronous full-publication path.
		const branchedFile = manager.createBranchedSession(leaf);
		expect(branchedFile).toBe(sessionFile(manager));
		const identity = diskIdentity(sessionFile(manager));
		expect(await manager.awaitJournalPersistence()).toEqual({ stamp: identity.stamp });
		const loaded = await loadSessionFile(sessionFile(manager));
		expect(
			loaded.entries.some(
				entry =>
					entry.type === "message" &&
					entry.message.role === "user" &&
					entry.message.content === "Synchronous publication checkpoint",
			),
		).toBe(true);
	});

	it("withholds staged body evidence until a real atomic batch has published", async () => {
		const manager = await persistedManager();
		let stagedReceipt: Promise<JournalPersistenceReceipt | undefined> | undefined;
		await manager.appendEntriesAtomically(() => {
			appendUser(manager, "Atomically staged user message");
			stagedReceipt = manager.awaitJournalPersistence();
		});
		if (!stagedReceipt) throw new Error("Atomic append callback did not execute");
		expect(await stagedReceipt).toBeUndefined();
		expect(await manager.awaitJournalPersistence()).toEqual({ stamp: diskIdentity(sessionFile(manager)).stamp });
		const loaded = await loadSessionFile(sessionFile(manager));
		expect(
			loaded.entries.some(
				entry =>
					entry.type === "message" &&
					entry.message.role === "user" &&
					entry.message.content === "Atomically staged user message",
			),
		).toBe(true);
	});

	it("rejects an old leaf receipt after branching until a new append commits the selected branch", async () => {
		const manager = await persistedManager();
		const ancestor = appendUser(manager, "Branch ancestor");
		appendUser(manager, "Abandoned descendant");
		const file = sessionFile(manager);
		const bytes = fs.readFileSync(file);
		const previous = await manager.awaitJournalPersistence();
		expect(previous).toBeDefined();
		manager.branch(ancestor);
		expect(await manager.awaitJournalPersistence()).toBeUndefined();
		expect(fs.readFileSync(file)).toEqual(bytes);
		appendUser(manager, "Selected branch descendant");
		expect(await manager.awaitJournalPersistence()).toEqual({ stamp: diskIdentity(file).stamp });
	});

	it("does not reuse another path or session's receipt while switching loaded and new journals", async () => {
		const first = await persistedManager();
		const second = await persistedManager();
		appendUser(second, "A distinct second journal body");
		const firstFile = sessionFile(first);
		const secondFile = sessionFile(second);
		const firstIdentity = diskIdentity(firstFile);
		const secondIdentity = diskIdentity(secondFile);
		expect(firstIdentity.stamp).not.toBe(secondIdentity.stamp);
		await first.setSessionFile(secondFile);
		expect(await first.awaitJournalPersistence()).toEqual({ stamp: secondIdentity.stamp });
		await first.newSession();
		expect(sessionFile(first)).not.toBe(firstFile);
		expect(sessionFile(first)).not.toBe(secondFile);
		const newReceipt = await first.awaitJournalPersistence();
		expect(newReceipt).toEqual({ stamp: diskIdentity(sessionFile(first)).stamp });
		expect(newReceipt?.stamp).not.toBe(firstIdentity.stamp);
		expect(newReceipt?.stamp).not.toBe(secondIdentity.stamp);
	});

	it("withholds evidence once the manager releases retained session state", async () => {
		const manager = await persistedManager();
		expect(await manager.awaitJournalPersistence()).toBeDefined();
		manager.releaseRetainedEntries();
		expect(await manager.awaitJournalPersistence()).toBeUndefined();
	});

	it("accepts a validated loaded baseline without announcing someone else's bytes as our commit", async () => {
		const writer = await persistedManager();
		const file = sessionFile(writer);
		const bytes = fs.readFileSync(file);
		const identity = diskIdentity(file);
		const loaded = await loadSessionFile(file, new FileSessionStorage(), { throwIfMissing: true });
		expect(loaded.sourceIdentity).toEqual(identity);
		const reader = createManager();
		let notifications = 0;
		const unsubscribe = reader.onJournalCommitted(() => {
			notifications++;
		});
		try {
			await reader.setSessionFile(file);
			expect(await reader.awaitJournalPersistence()).toEqual({ stamp: identity.stamp });
			await nextTurn();
			expect(notifications).toBe(0);
			expect(fs.readFileSync(file)).toEqual(bytes);
			expect(diskIdentity(file)).toEqual(identity);
		} finally {
			unsubscribe();
		}
		const opened = await SessionManager.open(file, path.dirname(file), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		managers.push(opened);
		expect(await opened.awaitJournalPersistence()).toEqual({ stamp: identity.stamp });
	});

	it("refuses trusted loaded evidence for malformed bytes even when valid entries survive", async () => {
		const writer = await persistedManager();
		const file = sessionFile(writer);
		fs.appendFileSync(file, "{invalid JSON record\n");
		const loaded = await loadSessionFile(file);
		expect(loaded.malformedRecords).toBeGreaterThan(0);
		expect(loaded.sourceIdentity).toBeUndefined();
		const reader = await SessionManager.open(file, path.dirname(file), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		managers.push(reader);
		expect(await reader.awaitJournalPersistence()).toBeUndefined();
	});

	it("keeps notifications outside the writer tail so listeners can await their own persistence barrier", async () => {
		const manager = await persistedManager();
		await nextTurn();
		const delivered = Promise.withResolvers<{ stamp: string } | undefined>();
		const unsubscribe = manager.onJournalCommitted(async () => {
			delivered.resolve(await manager.awaitJournalPersistence());
		});
		try {
			appendUser(manager, "Listener may await native disk tail");
			expect(await delivered.promise).toEqual({ stamp: diskIdentity(sessionFile(manager)).stamp });
		} finally {
			unsubscribe();
		}
	});

	it("isolates async listener rejection and does not await blocked listeners before the next real write", async () => {
		const manager = await persistedManager();
		await nextTurn();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let healthyNotifications = 0;
		const unsubscribeRejected = manager.onJournalCommitted(async () => {
			await manager.awaitJournalPersistence();
			throw new Error("Deliberately rejected journal observer");
		});
		const unsubscribeBlocked = manager.onJournalCommitted(async () => {
			entered.resolve();
			await release.promise;
		});
		const unsubscribeHealthy = manager.onJournalCommitted(() => {
			healthyNotifications++;
		});
		try {
			appendUser(manager, "First observed write");
			await entered.promise;
			appendUser(manager, "Write while earlier listener is unresolved");
			expect(await manager.awaitJournalPersistence()).toEqual({ stamp: diskIdentity(sessionFile(manager)).stamp });
			await nextTurn();
			// Bun also fails this test on an unhandled rejection; catching it in
			// the test would hide the production isolation regression.
			expect(healthyNotifications).toBeGreaterThanOrEqual(2);
		} finally {
			unsubscribeRejected();
			unsubscribeBlocked();
			unsubscribeHealthy();
			release.resolve();
			await nextTurn();
		}
	});

	it("unregisters queued and future commit delivery without disabling other listeners", async () => {
		const manager = await persistedManager();
		await nextTurn();
		let removedCalls = 0;
		let activeCalls = 0;
		const remove = manager.onJournalCommitted(() => {
			removedCalls++;
		});
		const removeActive = manager.onJournalCommitted(() => {
			activeCalls++;
		});
		try {
			appendUser(manager, "Commit queued before unregister");
			remove();
			remove();
			await nextTurn();
			appendUser(manager, "Commit after unregister");
			await nextTurn();
			expect(removedCalls).toBe(0);
			expect(activeCalls).toBe(2);
		} finally {
			remove();
			removeActive();
		}
	});

	it("never issues a storage commit when a real rename cannot replace a directory", async () => {
		const manager = await persistedManager();
		const storage = new FileSessionStorage();
		const target = path.join(root.path(), "blocked-publication.jsonl");
		fs.mkdirSync(target);
		const commits: SessionStorageIdentity[] = [];
		await expect(
			storage.writeTextAtomic(target, fs.readFileSync(sessionFile(manager), "utf8"), {
				onCommit: identity => {
					commits.push(identity);
				},
			}),
		).rejects.toThrow();
		expect(commits).toEqual([]);
		expect(fs.statSync(target).isDirectory()).toBe(true);
	});

	it("fails closed when real publication and authoritative recovery are both blocked", async () => {
		const manager = await persistedManager();
		await nextTurn();
		const sessionDir = path.dirname(sessionFile(manager));
		const backup = `${sessionDir}.saved`;
		let commits = 0;
		const unsubscribe = manager.onJournalCommitted(() => {
			commits++;
		});
		try {
			const operation = manager.appendEntriesAtomically(() => {
				appendUser(manager, "Cannot publish this staged message");
				// A directory at only the leaf is recoverable: native conflict handling
				// moves to a sibling. Block the shared parent so that both the intended
				// publication and every legitimate sibling recovery hit real ENOTDIR.
				fs.renameSync(sessionDir, backup);
				fs.writeFileSync(sessionDir, "Publication parent is a regular file");
			});
			await expect(operation).rejects.toThrow();
			expect(await manager.awaitJournalPersistence()).toBeUndefined();
			await nextTurn();
			expect(commits).toBe(0);
		} finally {
			unsubscribe();
			if (fs.existsSync(backup)) {
				fs.unlinkSync(sessionDir);
				fs.renameSync(backup, sessionDir);
			}
		}
	});

	it("refuses append evidence inherited from a same-size foreign journal body", async () => {
		const manager = await persistedManager();
		const file = sessionFile(manager);
		const body = fs.readFileSync(file, "utf8");
		// A real filesystem replacement changes only an API-created user message,
		// preserving byte length and this session's header/entry identities.
		const foreignBody = body.replace("Persisted user checkpoint", "Different user checkpoint");
		expect(foreignBody).not.toBe(body);
		expect(Buffer.byteLength(foreignBody)).toBe(Buffer.byteLength(body));
		const oldIdentity = diskIdentity(file);
		await new FileSessionStorage().writeTextAtomic(file, foreignBody);
		expect(fs.statSync(file).size).toBe(oldIdentity.size);
		appendUser(manager, "Append cannot prove the inherited foreign prefix");
		expect(await manager.awaitJournalPersistence()).toBeUndefined();
		expect(fs.readFileSync(file, "utf8")).toContain("Different user checkpoint");
		await manager.appendEntriesAtomically(() => {
			appendUser(manager, "Full publication restores the actual manager body");
		});
		expect(await manager.awaitJournalPersistence()).toEqual({ stamp: diskIdentity(sessionFile(manager)).stamp });
		expect(fs.readFileSync(sessionFile(manager), "utf8")).toContain("Persisted user checkpoint");
		expect(fs.readFileSync(sessionFile(manager), "utf8")).not.toContain("Different user checkpoint");
	});

	it("refuses title evidence inherited from a same-size foreign journal body", async () => {
		const manager = await persistedManager();
		const file = sessionFile(manager);
		const body = fs.readFileSync(file, "utf8");
		const foreignBody = body.replace("Persisted user checkpoint", "Different user checkpoint");
		expect(foreignBody).not.toBe(body);
		expect(Buffer.byteLength(foreignBody)).toBe(Buffer.byteLength(body));
		await new FileSessionStorage().writeTextAtomic(file, foreignBody);
		expect(await manager.setSessionName("Title cannot prove inherited user bytes", "user")).toBe(true);
		expect(await manager.awaitJournalPersistence()).toBeUndefined();
		expect(fs.readFileSync(file, "utf8")).toContain("Different user checkpoint");
	});

	it("does not issue a storage title receipt for an inherited same-size foreign prefix", async () => {
		const manager = await persistedManager();
		const body = fs.readFileSync(sessionFile(manager), "utf8");
		const foreignBody = body.replace("Persisted user checkpoint", "Different user checkpoint");
		expect(foreignBody).not.toBe(body);
		expect(Buffer.byteLength(foreignBody)).toBe(Buffer.byteLength(body));
		const storage = new FileSessionStorage();
		const target = path.join(root.path(), "foreign-title.jsonl");
		storage.writeTextSync(target, body);
		const trusted = diskIdentity(target);
		await storage.writeTextAtomic(target, foreignBody);
		const commits: SessionStorageIdentity[] = [];
		await storage.updateSessionTitle(
			target,
			{
				title: "Actual user title write",
				source: "user",
				updatedAt: new Date().toISOString(),
			},
			identity => {
				commits.push(identity);
			},
			trusted.stamp,
		);
		expect(commits).toEqual([]);
		expect(fs.readFileSync(target, "utf8")).toContain("Different user checkpoint");
		const loaded = await loadSessionFile(target);
		expect(loaded.entries.find(entry => entry.type === "session")?.title).toBe("Actual user title write");
	});

	it("only the winning concurrent atomic publisher receives commit evidence", async () => {
		const manager = await persistedManager();
		const source = sessionFile(manager);
		const baseline = fs.readFileSync(source, "utf8");
		appendUser(manager, "First candidate publication");
		const firstBody = fs.readFileSync(source, "utf8");
		appendUser(manager, "Second candidate publication with another entry");
		const secondBody = fs.readFileSync(source, "utf8");
		const storage = new FileSessionStorage();
		const target = path.join(root.path(), "contested.jsonl");
		storage.writeTextSync(target, baseline);
		const expectedSize = fs.statSync(target).size;
		const commits: Array<{ body: string; identity: SessionStorageIdentity }> = [];
		const outcomes = await Promise.allSettled(
			[firstBody, secondBody].map(body =>
				storage.writeTextAtomic(target, body, {
					expectedSize,
					onCommit: identity => {
						commits.push({ body, identity });
					},
				}),
			),
		);
		expect(outcomes.filter(result => result.status === "fulfilled")).toHaveLength(1);
		expect(outcomes.filter(result => result.status === "rejected")).toHaveLength(1);
		expect(commits).toHaveLength(1);
		expect(commits[0]?.identity).toEqual(diskIdentity(target));
		expect(fs.readFileSync(target, "utf8")).toBe(commits[0]?.body);
	});

	it("withholds partial-write evidence after replacement until a full publication restores prefix proof", async () => {
		const manager = await persistedManager();
		const body = fs.readFileSync(sessionFile(manager), "utf8");
		const foreignBody = body.replace("Persisted user checkpoint", "Different user checkpoint");
		expect(foreignBody).not.toBe(body);
		expect(Buffer.byteLength(foreignBody)).toBe(Buffer.byteLength(body));
		const storage = new FileSessionStorage();
		const target = path.join(root.path(), "replaced.jsonl");
		storage.writeTextSync(target, body);
		const writer = storage.openWriter(target);
		try {
			const previousIdentity = diskIdentity(target);
			const previousInode = fs.statSync(target).ino;
			await storage.writeTextAtomic(target, foreignBody);
			expect(fs.statSync(target).ino).not.toBe(previousInode);
			const entryId = appendUser(manager, "Append after actual atomic replacement");
			const loaded = await loadSessionFile(sessionFile(manager));
			const entry = loaded.entries.find(item => "id" in item && item.id === entryId);
			if (!entry) throw new Error("Expected native appended entry in the source transcript");
			const commits: SessionStorageIdentity[] = [];
			const line = `${JSON.stringify(entry)}\n`;
			await writer.append(
				line,
				identity => {
					commits.push(identity);
				},
				previousIdentity.stamp,
			);
			expect(commits).toEqual([]);
			expect(fs.readFileSync(target, "utf8")).toContain("Different user checkpoint");
			const publications: SessionStorageIdentity[] = [];
			await storage.writeTextAtomic(target, body, {
				onCommit: identity => {
					publications.push(identity);
				},
			});
			expect(publications).toEqual([diskIdentity(target)]);
			await writer.append(
				line,
				identity => {
					commits.push(identity);
				},
				publications[0]?.stamp,
			);
			expect(commits).toEqual([diskIdentity(target)]);
			const reloaded = await loadSessionFile(target);
			expect(reloaded.entries.some(item => "id" in item && item.id === entryId)).toBe(true);
		} finally {
			await writer.close();
		}
	});
});
