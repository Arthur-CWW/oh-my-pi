import * as fs from "node:fs/promises";
import path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils";
import type { TaskDetachSource } from "../extensibility/extensions/types";
import { isMainThread } from "../thread/identity";
import { type RpcCodec, rpcSync } from "../thread/rpc";
import type { SessionHeader } from "../session/session-entries";
import type { SessionManager } from "../session/session-manager";
import type { ExecutorOptions } from "./executor";
import { ISOLATION_OWNER_FILE } from "./isolation-ownership";

// The type prevents accidental mixing; only the private WeakMaps confer authority.
declare const authorityBrand: unique symbol;
export interface TaskFactoryAuthority {
	readonly [authorityBrand]: true;
}

interface ManagerBinding {
	manager: SessionManager;
	sessionId: string;
	sessionFile: string;
	cwd: string;
	header: SessionHeader;
}

interface FactoryFacts {
	parentSessionFile: string;
	childSessionFile: string;
	parentSource: { root: SourceBinding } | { task: FactoryFacts } | { remote: () => boolean };
	childIdentity?: { sessionId: string; cwd: string };
	owner?: object;
	currentBinding?: SourceBinding;
}

interface SourceBinding extends ManagerBinding {
	kind: "root" | "child";
	facts?: FactoryFacts;
	nativeCurrent?: () => boolean;
}

interface OptionsBinding {
	authority: TaskFactoryAuthority;
	cwd: unknown;
	sessionManager: unknown;
}

const factoryFacts = new WeakMap<object, FactoryFacts>();
const sourceBindings = new WeakMap<object, SourceBinding>();
const optionsBindings = new WeakMap<object, OptionsBinding>();
const sourceReads = new WeakMap<object, { authority: TaskFactoryAuthority; isCurrent: () => boolean }>();
type RemoteSourceMint = (
	parentSessionFile: string,
	childSessionFile: string,
	lifetime: "caller-retained" | undefined,
) => TaskFactoryAuthority | undefined;
const remoteSourceReads = new WeakMap<object, RemoteSourceMint>();
const ancestryChecks = new WeakMap<SessionManager, { binding: ManagerBinding; healthy: Promise<boolean> }>();

function newAuthority(): TaskFactoryAuthority {
	return Object.freeze(Object.create(null)) as TaskFactoryAuthority;
}

function captureManager(manager: SessionManager): ManagerBinding | undefined {
	const sessionFile = manager.getSessionFile();
	const header = manager.getHeader();
	if (!sessionFile || !header) return undefined;
	return { manager, sessionId: manager.getSessionId(), sessionFile, cwd: manager.getCwd(), header };
}

function matchesManager(binding: ManagerBinding, manager: SessionManager): boolean {
	return (
		binding.manager === manager &&
		binding.sessionId === manager.getSessionId() &&
		binding.sessionFile === manager.getSessionFile() &&
		binding.cwd === manager.getCwd() &&
		binding.header === manager.getHeader()
	);
}

function permitsMetadata(binding: SourceBinding): boolean {
	const { manager, kind } = binding;
	if (!matchesManager(binding, manager)) return false;
	const header = manager.getHeader();
	const init = manager.getSessionInit();
	if (!header || init?.isolated === true) return false;
	if (kind === "child") {
		return binding.facts !== undefined && header.parentSession === binding.facts.parentSessionFile;
	}
	// An ordinary root request snapshot is not a task contract. Recheck on every
	// read: authorization must not outlive a later task/isolated ancestry change.
	return (
		header.parentSession === undefined &&
		(!init || (init.task === "" && init.agent === undefined && init.isolated === undefined && !!init.promptSnapshot))
	);
}

async function inspectAncestry(cwd: string): Promise<boolean> {
	try {
		let directory = await fs.realpath(cwd);
		for (;;) {
			try {
				await fs.lstat(path.join(directory, ISOLATION_OWNER_FILE));
				return false;
			} catch (error) {
				if (!isEnoent(error)) return false;
			}
			const parent = path.dirname(directory);
			if (parent === directory) return true;
			directory = parent;
		}
	} catch {
		return false;
	}
}

function healthyConstructionAncestry(binding: ManagerBinding): Promise<boolean> {
	const cached = ancestryChecks.get(binding.manager);
	if (cached && matchesManager(cached.binding, binding.manager)) return cached.healthy;
	const healthy = inspectAncestry(binding.cwd);
	ancestryChecks.set(binding.manager, { binding, healthy });
	return healthy;
}

function optionsMatch(options: object, manager: SessionManager): boolean {
	const candidate = options as { cwd?: unknown; sessionManager?: unknown };
	return (
		(candidate.cwd === undefined || candidate.cwd === manager.getCwd()) &&
		(candidate.sessionManager === undefined || candidate.sessionManager === manager)
	);
}

function bindOptions(options: object, authority: TaskFactoryAuthority): void {
	const candidate = options as { cwd?: unknown; sessionManager?: unknown };
	optionsBindings.set(options, { authority, cwd: candidate.cwd, sessionManager: candidate.sessionManager });
}

function permitsBinding(binding: SourceBinding): boolean {
	return (
		permitsMetadata(binding) &&
		(binding.nativeCurrent === undefined || binding.nativeCurrent()) &&
		(binding.kind === "root" || (binding.facts !== undefined && hasLiveParent(binding.facts)))
	);
}

function validBinding(authority: unknown, manager: SessionManager): SourceBinding | undefined {
	if (typeof authority !== "object" || authority === null) return undefined;
	const binding = sourceBindings.get(authority);
	return binding?.manager === manager && permitsBinding(binding) ? binding : undefined;
}

function hasLiveParent(facts: FactoryFacts): boolean {
	try {
		if ("remote" in facts.parentSource) return facts.parentSource.remote() === true;
		const binding = "root" in facts.parentSource ? facts.parentSource.root : facts.parentSource.task.currentBinding;
		return (
			binding !== undefined &&
			binding.sessionFile === facts.parentSessionFile &&
			binding.nativeCurrent?.() === true &&
			permitsBinding(binding)
		);
	} catch {
		return false;
	}
}

function matchesFactoryChild(facts: FactoryFacts, binding: ManagerBinding): boolean {
	return (
		binding.sessionFile === facts.childSessionFile &&
		(facts.childIdentity === undefined ||
			(binding.sessionId === facts.childIdentity.sessionId && binding.cwd === facts.childIdentity.cwd))
	);
}

/** Trusted ordinary non-ACP CLI roots alone call this construction boundary. */
export async function authorizeCliTaskWorkspace(options: object, manager: SessionManager): Promise<void> {
	optionsBindings.delete(options);
	const captured = captureManager(manager);
	if (!captured || !optionsMatch(options, manager)) return;
	const binding: SourceBinding = { ...captured, kind: "root" };
	if (!permitsMetadata(binding) || !(await healthyConstructionAncestry(binding))) return;
	if (!permitsMetadata(binding) || !optionsMatch(options, manager)) return;
	const authority = newAuthority();
	sourceBindings.set(authority, binding);
	bindOptions(options, authority);
}

/** RAM-only observation of an exact authorized construction object. */
export function getTaskWorkspaceLifetime(options: object, manager: SessionManager): "caller-retained" | undefined {
	return getTaskWorkspaceLifetimeFromAuthority(getTaskSourceAuthority(options, manager), manager);
}

/** Native retained-workspace observation; no options reconstruction or filesystem work. */
export function getTaskWorkspaceLifetimeFromAuthority(
	authority: unknown,
	manager: SessionManager,
): "caller-retained" | undefined {
	return validBinding(authority, manager)?.kind === "root" ? "caller-retained" : undefined;
}

/** Capture the original lease fact and live authenticated parent, never SDK scalars. */
export function createTaskFactoryAuthority(
	options: Partial<ExecutorOptions>,
	childSessionFile: string | null,
): TaskFactoryAuthority | undefined {
	if (
		options.persistArtifacts !== true ||
		!options.sessionFile ||
		!childSessionFile ||
		options.worktree !== undefined ||
		options.keepAlive === false ||
		!options.getParentTaskDetachSource
	)
		return undefined;
	try {
		const source = options.getParentTaskDetachSource();
		if (!source || source.sessionFile !== options.sessionFile) return undefined;
		const remote = remoteSourceReads.get(source);
		if (remote) return remote(options.sessionFile, childSessionFile, options.getParentTaskWorkspaceLifetime?.());
		return mintTaskFactoryAuthority(
			source,
			options.sessionFile,
			childSessionFile,
			options.getParentTaskWorkspaceLifetime?.(),
		);
	} catch {
		return undefined;
	}
}

/** Fresh spawn and cold revival share this exact native-read minting boundary. */
function mintTaskFactoryAuthority(
	source: TaskDetachSource,
	parentSessionFile: string,
	childSessionFile: string,
	workspaceLifetime: "caller-retained" | undefined,
): TaskFactoryAuthority | undefined {
	try {
		const read = sourceReads.get(source);
		if (!read?.isCurrent() || source.sessionFile !== parentSessionFile) return undefined;
		const binding = sourceBindings.get(read.authority);
		if (!binding || !binding.nativeCurrent?.() || !permitsBinding(binding)) return undefined;
		if (
			binding.kind === "child"
				? source.kind !== "stable-persisted" || !binding.facts
				: workspaceLifetime !== "caller-retained"
		)
			return undefined;
		const facts: FactoryFacts = {
			parentSessionFile,
			childSessionFile,
			parentSource: binding.kind === "root" ? { root: binding } : { task: binding.facts! },
		};
		if (!hasLiveParent(facts)) return undefined;
		const authority = newAuthority();
		factoryFacts.set(authority, facts);
		return authority;
	} catch {
		return undefined;
	}
}

/**
 * Only native authenticated reads cross as minting capabilities. Plain serialized
 * source shapes never match this codec; main rechecks the original read on mint.
 */
export const taskSourceReadCodec: RpcCodec<TaskDetachSource> = {
	kind: "task-source-read",
	is: (value): value is TaskDetachSource =>
		isMainThread() && typeof value === "object" && value !== null && sourceReads.has(value),
	encode: source => ({
		source: { ...source },
		mint: rpcSync((parentSessionFile: string, childSessionFile: string, lifetime: "caller-retained" | undefined) =>
			mintTaskFactoryAuthority(source, parentSessionFile, childSessionFile, lifetime),
		),
	}),
	decode: data => {
		if (isMainThread() || typeof data !== "object" || data === null) throw new Error("Invalid task source bridge");
		const { source, mint } = data as { source: TaskDetachSource; mint: RemoteSourceMint };
		if (!source || typeof mint !== "function") throw new Error("Invalid task source bridge");
		remoteSourceReads.set(source, mint);
		return source;
	},
};

/** The worker checks local journal/ancestry; only main can keep its parent lease live. */
export const taskFactoryAuthorityCodec: RpcCodec<TaskFactoryAuthority> = {
	kind: "task-factory-authority",
	is: (value): value is TaskFactoryAuthority =>
		isMainThread() && typeof value === "object" && value !== null && factoryFacts.has(value),
	encode: authority => {
		const facts = factoryFacts.get(authority)!;
		return {
			parentSessionFile: facts.parentSessionFile,
			childSessionFile: facts.childSessionFile,
			isCurrent: rpcSync(() => hasLiveParent(facts)),
		};
	},
	decode: data => {
		if (isMainThread() || typeof data !== "object" || data === null) throw new Error("Invalid task authority bridge");
		const wire = data as { parentSessionFile: string; childSessionFile: string; isCurrent: () => boolean };
		if (
			typeof wire.parentSessionFile !== "string" ||
			typeof wire.childSessionFile !== "string" ||
			typeof wire.isCurrent !== "function"
		)
			throw new Error("Invalid task authority bridge");
		const authority = newAuthority();
		factoryFacts.set(authority, {
			parentSessionFile: wire.parentSessionFile,
			childSessionFile: wire.childSessionFile,
			parentSource: { remote: wire.isCurrent },
		});
		return authority;
	},
};

/** Warm rebuilds reuse lease facts but receive a fresh exact-manager source token. */
export async function bindTaskFactoryAuthority(
	options: object,
	authority: TaskFactoryAuthority | undefined,
	manager: SessionManager,
): Promise<void> {
	optionsBindings.delete(options);
	const facts = authority && factoryFacts.get(authority);
	const captured = captureManager(manager);
	if (!facts || !captured || !matchesFactoryChild(facts, captured) || !optionsMatch(options, manager)) return;
	const binding: SourceBinding = { ...captured, kind: "child", facts };
	if (!permitsMetadata(binding) || !hasLiveParent(facts) || !(await healthyConstructionAncestry(binding))) return;
	if (
		!matchesFactoryChild(facts, captured) ||
		!permitsMetadata(binding) ||
		!hasLiveParent(facts) ||
		!optionsMatch(options, manager)
	)
		return;
	facts.childIdentity ??= { sessionId: captured.sessionId, cwd: captured.cwd };
	const boundAuthority = newAuthority();
	sourceBindings.set(boundAuthority, binding);
	bindOptions(options, boundAuthority);
}

export function getTaskSourceAuthority(options: object, manager: SessionManager): TaskFactoryAuthority | undefined {
	const bound = optionsBindings.get(options);
	const candidate = options as { cwd?: unknown; sessionManager?: unknown };
	if (
		!bound ||
		bound.cwd !== candidate.cwd ||
		bound.sessionManager !== candidate.sessionManager ||
		!optionsMatch(options, manager) ||
		!validBinding(bound.authority, manager)
	)
		return undefined;
	return bound.authority;
}

/** Roots authenticate parent reads but never classify themselves as persisted tasks. */
export function isTaskSourceAuthority(authority: unknown, manager: SessionManager): boolean {
	return validBinding(authority, manager)?.kind === "child";
}

/** Register the exact native observation, not a caller-reconstructed positive shape. */
export function authenticateTaskSourceRead(
	source: object,
	authority: unknown,
	manager: SessionManager,
	isCurrent: () => boolean,
): void {
	sourceReads.delete(source);
	if (isCurrent() && validBinding(authority, manager)) {
		sourceReads.set(source, { authority: authority as TaskFactoryAuthority, isCurrent });
	}
}

/** Publish only the exact SDK attachment; factory identity, never a registry name, carries warm continuity. */
export function publishTaskSourceBinding(
	options: object,
	manager: SessionManager,
	source: object,
	owner: object,
	isCurrent: () => boolean,
): void {
	const authority = getTaskSourceAuthority(options, manager);
	const binding = authority && sourceBindings.get(authority);
	const read = sourceReads.get(source);
	if (!authority || !binding || read?.authority !== authority || !read.isCurrent() || !isCurrent()) return;
	if (binding.facts?.owner !== undefined && binding.facts.owner !== owner) {
		sourceBindings.delete(authority);
		optionsBindings.delete(options);
		return;
	}
	binding.nativeCurrent = () => read.isCurrent() && isCurrent();
	if (binding.facts) {
		binding.facts.owner = owner;
		binding.facts.currentBinding = binding;
	}
}
