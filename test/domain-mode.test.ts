import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createDomainModeExtension, defaultDomainRoots } from "../extensions/domain-mode.ts";
import { loadDomainCatalog, stripFrontmatter } from "../src/catalog.ts";

const fixtureDomainsRoot = fileURLToPath(new URL("fixture-domains", import.meta.url));

type Entry = {
	type: string;
	customType?: string;
	data?: { domain: string | null; baselineTools?: string[]; version?: 1; generation?: number };
};
type Handler = (event: any, ctx: any) => any;

const baselineTools = ["read", "bash", "edit", "write", "grep", "find", "ls"];
const fixtureTools = ["dev_fixture", "write_fixture", "deferred_fixture", "hidden_fixture"];
const orchestrationTools = ["subagent", "ask_user_question", "todo"];

function temporaryDirectory(t: test.TestContext, prefix: string): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	return root;
}

function writeDomain(root: string, name: string, allow: string[] = ["read"]): string {
	const domain = path.join(root, name);
	fs.mkdirSync(domain, { recursive: true });
	fs.writeFileSync(
		path.join(domain, "domain.json"),
		JSON.stringify({ name, description: `${name} fixture`, tools: { allow, deny: [] } }),
	);
	return path.join(domain, "domain.json");
}

function runtime(
	entries: Entry[] = [],
	options: {
		activeTools?: string[];
		availableTools?: string[];
		domainRoots?: string[];
		backgroundRuns?: Array<{ id: string; state: string; children?: unknown[] }>;
		backgroundError?: boolean;
		cancelNewSession?: boolean;
		projectDomains?: boolean;
		trusted?: boolean;
		interactive?: boolean;
		selectChoice?: string;
		cwd?: string;
	} = {},
) {
	const commands = new Map<string, (args: string, ctx: ExtensionCommandContext) => Promise<void>>();
	const handlers = new Map<string, Handler>();
	const emitted: Array<{ name: string; definition: { model?: string; tools?: string[] } }> = [];
	const notifications: string[] = [];
	const selections: Array<{ title: string; options: string[] }> = [];
	const eventListeners = new Map<string, Handler>();
	const replacement: { entries: Entry[]; messages: Array<Record<string, unknown>> } = { entries: [], messages: [] };
	const backgroundRuns = [...(options.backgroundRuns ?? [])];
	const availableTools = [...(options.availableTools ?? [...baselineTools, ...fixtureTools, ...orchestrationTools])];
	let activeTools = [...(options.activeTools ?? baselineTools)];
	let disposed = 0;
	let reloads = 0;
	let newSessions = 0;
	const pi = {
		registerCommand(name: string, options: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }) {
			commands.set(name, options.handler);
		},
		on(name: string, handler: Handler) {
			handlers.set(name, handler);
		},
		appendEntry(customType: string, data: Entry["data"]) {
			entries.push({ type: "custom", customType, data });
		},
		getActiveTools() {
			return [...activeTools];
		},
		getAllTools() {
			return availableTools.map((name) => ({
				name,
				exposure: name === "hidden_fixture" ? "hidden" : name === "deferred_fixture" ? "deferred" : "direct",
			}));
		},
		getCommands() {
			return availableTools.includes("subagent") ? [{ name: "subagents-stop" }] : [];
		},
		setActiveTools(names: string[]) {
			activeTools = names.filter((name) => availableTools.includes(name) && name !== "hidden_fixture");
		},
		events: {
			on(name: string, handler: Handler) {
				eventListeners.set(name, handler);
				return () => eventListeners.delete(name);
			},
			emit(eventName: string, request: any) {
				if (eventName === "subagents:rpc:v1:request") {
					const reply = options.backgroundError
						? { success: false, error: { message: "fixture status failure" } }
						: {
								success: true,
								data: {
									asyncSnapshot: {
										runs: [...backgroundRuns],
										omitted: { runs: 0, children: 0, byteLimitExceeded: false },
									},
								},
							};
					queueMicrotask(() => eventListeners.get(`subagents:rpc:v1:reply:${request.requestId}`)?.(reply, {}));
					return;
				}
				emitted.push({ name: request.name, definition: request.definition });
				request.result = {
					ok: true,
					registration: {
						dispose() {
							disposed++;
						},
					},
				};
			},
		},
	} as unknown as ExtensionAPI;
	createDomainModeExtension(pi, {
		domainRoots: options.domainRoots ?? [fixtureDomainsRoot],
		projectDomains: options.projectDomains,
	});
	const ctx = {
		hasUI: options.interactive ?? false,
		cwd: options.cwd ?? process.cwd(),
		isProjectTrusted: () => options.trusted ?? true,
		ui: {
			notify(message: string) {
				notifications.push(message);
			},
			async select(title: string, selectOptions: string[]) {
				selections.push({ title, options: [...selectOptions] });
				return options.selectChoice && selectOptions.includes(options.selectChoice) ? options.selectChoice : undefined;
			},
			setStatus() {},
		},
		sessionManager: {
			getEntries: () => entries,
		},
		isIdle: () => true,
		reload: async () => {
			reloads++;
		},
		newSession: async (sessionOptions: any) => {
			if (options.cancelNewSession) return { cancelled: true };
			newSessions++;
			const sessionManager = {
				appendCustomEntry(customType: string, data: Entry["data"]) {
					replacement.entries.push({ type: "custom", customType, data });
				},
				appendCustomMessageEntry(customType: string, content: string, display: boolean, details: unknown) {
					replacement.messages.push({ customType, content, display, details });
				},
			};
			await sessionOptions.setup?.(sessionManager);
			await sessionOptions.withSession?.(ctx);
			return { cancelled: false };
		},
	} as unknown as ExtensionCommandContext;
	return {
		entries,
		emitted,
		notifications,
		selections,
		replacement,
		get newSessions() {
			return newSessions;
		},
		setBackgroundRuns(runs: Array<{ id: string; state: string; children?: unknown[] }>) {
			backgroundRuns.splice(0, backgroundRuns.length, ...runs);
		},
		get activeTools() {
			return [...activeTools];
		},
		get disposed() {
			return disposed;
		},
		get reloads() {
			return reloads;
		},
		removeTool(name: string) {
			const index = availableTools.indexOf(name);
			if (index !== -1) availableTools.splice(index, 1);
		},
		addTool(name: string) {
			if (!availableTools.includes(name)) availableTools.push(name);
		},
		async start(event: { reason?: string; previousSessionFile?: string } = {}) {
			await handlers.get("session_start")?.(event, ctx);
		},
		async resources() {
			return handlers.get("resources_discover")?.({}, ctx);
		},
		async inject(event: { systemPromptOptions: { sections: Record<string, string> } }) {
			await handlers.get("before_agent_start")?.(event, ctx as ExtensionContext);
		},
		async toolCall(name: string, parentToolCallId?: string) {
			return handlers.get("tool_call")?.({ toolName: name, parentToolCallId }, ctx);
		},
		async mcpChange() {
			await handlers.get("mcp_servers_change")?.({}, ctx);
		},
		async shutdown() {
			await handlers.get("session_shutdown")?.({}, ctx);
		},
		async domain(args: string) {
			await commands.get("domain")?.(args, ctx);
		},
		async registerDomain(manifestPath: string) {
			eventListeners.get("pi-domain:catalog-register:v1")?.({ version: 1, manifestPath }, {});
		},
	};
}

test("default discovery derives agent, user, and environment roots without package paths", (t) => {
	const home = temporaryDirectory(t, "domain-home-");
	const agentDir = path.join(home, "configured-agent");
	fs.mkdirSync(path.join(agentDir, "domains"), { recursive: true });
	const envRoot = path.join(home, "environment-domains");
	assert.deepEqual(
		defaultDomainRoots({ PI_CODING_AGENT_DIR: agentDir, PI_DOMAIN_PATH: ["", envRoot].join(path.delimiter) }, home),
		[agentDir, path.join(agentDir, "domains"), envRoot],
	);
	assert.deepEqual(defaultDomainRoots({}, home), [path.join(home, ".pi", "agent")]);
	assert.ok(defaultDomainRoots({}, home).every((root) => !root.includes("extensions")));
});

test("catalog parses local resources and reports invalid or duplicate domains", (t) => {
	const catalog = loadDomainCatalog([fixtureDomainsRoot]);
	assert.deepEqual(catalog.diagnostics, []);
	const development = catalog.domains.get("fixture-development");
	assert.equal(development?.skillPaths.length, 1);
	assert.equal(development?.promptPaths.length, 1);
	assert.deepEqual(development?.agents.map((agent) => agent.name), ["fixture-agent"]);
	assert.equal(development?.agents[0].systemPrompt, "You are the fixture runtime agent.");

	const root = temporaryDirectory(t, "domain-catalog-");
	writeDomain(root, "duplicate");
	fs.mkdirSync(path.join(root, "invalid"), { recursive: true });
	fs.writeFileSync(path.join(root, "invalid", "domain.json"), JSON.stringify({ name: "Invalid" }));
	const duplicateRoot = path.join(temporaryDirectory(t, "domain-duplicate-"), "catalog");
	writeDomain(duplicateRoot, "duplicate");
	const result = loadDomainCatalog([root, duplicateRoot, path.join(root, "absent")]);
	assert.equal(result.domains.size, 1);
	assert.match(result.diagnostics.join("\n"), /Duplicate domain duplicate ignored/);
	assert.match(result.diagnostics.join("\n"), /invalid domain name: Invalid/);
	assert.match(result.diagnostics.join("\n"), /Domain root does not exist/);
	assert.equal(stripFrontmatter("---\nname: example\n---\nBody\n---\nkept\n"), "Body\n---\nkept\n");
	assert.equal(stripFrontmatter("Body only"), "Body only");
});

test("no domain resources or agents are contributed by default", async () => {
	const session = runtime();
	await session.start();
	const resources = await session.resources();
	assert.deepEqual(resources.skillPaths, []);
	assert.deepEqual(resources.promptPaths, []);
	assert.equal(session.emitted.length, 0);
	assert.equal(await session.toolCall("bash"), undefined);
});

test("project domains load only from a trusted project catalog", async (t) => {
	const cwd = temporaryDirectory(t, "project-domain-");
	writeDomain(path.join(cwd, ".pi", "domains"), "project-notes");
	const untrusted = runtime([], { projectDomains: true, trusted: false, cwd });
	await untrusted.start();
	await untrusted.resources();
	await untrusted.domain("project-notes");
	assert.equal(untrusted.entries.length, 0);
	assert.match(untrusted.notifications.at(-1) ?? "", /Unknown domain/);

	const trusted = runtime([], { projectDomains: true, trusted: true, cwd });
	await trusted.start();
	await trusted.resources();
	await trusted.domain("project-notes");
	assert.equal(trusted.entries.at(-1)?.data?.domain, "project-notes");
});

test("tool policies isolate domains, block stale calls, and restore the exact baseline", async () => {
	const availableTools = [...baselineTools, ...fixtureTools, "custom_baseline"];
	const initialTools = ["read", "bash", "custom_baseline"];
	const first = runtime([], { activeTools: initialTools, availableTools });
	await first.domain("fixture-development");
	assert.deepEqual(first.entries.at(-1)?.data?.baselineTools, initialTools);

	const development = runtime(first.entries, { activeTools: first.activeTools, availableTools: [...availableTools] });
	await development.start();
	await development.resources();
	assert.deepEqual(development.activeTools, ["deferred_fixture", "dev_fixture", "read"]);
	assert.equal(await development.toolCall("dev_fixture"), undefined);
	assert.equal(await development.toolCall("deferred_fixture"), undefined);
	assert.equal((await development.toolCall("write_fixture"))?.block, true);
	assert.equal((await development.toolCall("bash"))?.block, true);

	await development.domain("fixture-writing");
	const writing = runtime(development.entries, {
		activeTools: development.activeTools,
		availableTools: [...availableTools],
	});
	await writing.start();
	await writing.resources();
	assert.deepEqual(writing.activeTools, ["read", "write_fixture"]);
	assert.equal(await writing.toolCall("write_fixture"), undefined);
	assert.equal((await writing.toolCall("dev_fixture"))?.block, true);
	assert.equal((await writing.toolCall("deferred_fixture"))?.block, true);
	assert.equal((await writing.toolCall("dev_fixture", "parent/1"))?.block, true);

	await writing.domain("off");
	assert.deepEqual(writing.activeTools, [...initialTools].sort());
	assert.equal(writing.entries.at(-1)?.data?.domain, null);
});

test("subagent_launch approval follows subagent permission without becoming active", async () => {
	const session = runtime();
	await session.domain("fixture-delegation");
	await session.resources();
	assert.ok(session.activeTools.includes("subagent"));
	assert.ok(!session.activeTools.includes("subagent_launch"));
	assert.equal(await session.toolCall("subagent_launch"), undefined);

	await session.domain("fixture-writing");
	await session.resources();
	assert.ok(!session.activeTools.includes("subagent"));
	assert.equal((await session.toolCall("subagent_launch"))?.block, true);
});

test("unknown and hidden required tools fail before selection changes", async () => {
	for (const domain of ["fixture-missing", "fixture-hidden"]) {
		const session = runtime();
		await session.domain(domain);
		assert.equal(session.reloads, 0);
		assert.equal(session.entries.length, 0);
		assert.deepEqual(session.activeTools, baselineTools);
		assert.match(session.notifications.at(-1) ?? "", /Required tools unavailable/);
	}
});

test("tool registry changes fail closed and recover through policy reapplication", async () => {
	const first = runtime();
	await first.domain("fixture-development");
	const restored = runtime(first.entries, {
		availableTools: [...baselineTools, ...fixtureTools, ...orchestrationTools].filter((name) => name !== "read"),
	});
	await restored.start();
	const resources = await restored.resources();
	assert.deepEqual(resources, { skillPaths: [], promptPaths: [] });
	assert.deepEqual(restored.activeTools, []);
	assert.equal((await restored.toolCall("dev_fixture"))?.block, true);

	restored.addTool("read");
	await restored.mcpChange();
	assert.deepEqual(restored.activeTools, ["deferred_fixture", "dev_fixture", "read"]);
	assert.equal(await restored.toolCall("dev_fixture"), undefined);

	restored.removeTool("dev_fixture");
	await restored.mcpChange();
	assert.deepEqual(restored.activeTools, []);
	assert.equal((await restored.toolCall("read"))?.block, true);
});

test("versioned state increments generations and restores resources, instructions, and agents", async () => {
	const first = runtime();
	await first.domain("fixture-development");
	assert.deepEqual(first.entries.at(-1)?.data, {
		version: 1,
		domain: "fixture-development",
		generation: 1,
		baselineTools,
	});
	const second = runtime(first.entries);
	await second.start({ reason: "resume" });
	const resources = await second.resources();
	assert.equal(resources.skillPaths.length, 1);
	assert.equal(resources.promptPaths.length, 1);
	assert.deepEqual(second.emitted.map((agent) => agent.name), ["fixture-agent"]);
	const event = { systemPromptOptions: { sections: {} as Record<string, string> } };
	await second.inject(event);
	assert.match(event.systemPromptOptions.sections.task_domain, /Active task domain: fixture-development/);
	assert.match(event.systemPromptOptions.sections.task_domain, /fixture development workflow/);
	await second.domain("fixture-writing");
	assert.equal(second.entries.at(-1)?.data?.generation, 2);
	await second.domain("off");
	assert.equal(second.entries.at(-1)?.data?.generation, 3);
	await second.shutdown();
	assert.equal(second.disposed, 1);
});

test("fresh switching seeds only state and explicit handoff into the replacement", async () => {
	const session = runtime();
	await session.domain("fixture-development");
	await session.domain("fixture-writing --fresh --handoff Use only this writing brief");
	assert.equal(session.newSessions, 1);
	assert.equal(session.reloads, 1);
	assert.equal(session.replacement.entries.length, 1);
	assert.deepEqual(session.replacement.entries[0].data, {
		version: 1,
		domain: "fixture-writing",
		generation: 2,
	});
	assert.equal(session.replacement.messages.length, 1);
	const handoff = session.replacement.messages[0];
	assert.match(String(handoff.content), /From: fixture-development/);
	assert.match(String(handoff.content), /To: fixture-writing/);
	assert.match(String(handoff.content), /Use only this writing brief/);

	const fresh = runtime(session.replacement.entries);
	await fresh.start({ reason: "new" });
	await fresh.resources();
	assert.deepEqual(fresh.activeTools, ["read", "write_fixture"]);
	await fresh.domain("fixture-development --fresh");
	assert.equal(fresh.replacement.entries.at(-1)?.data?.generation, 3);
	assert.equal(fresh.replacement.messages.length, 0);
});

test("invalid fresh arguments and cancellation leave the session unchanged", async () => {
	for (const args of ["fixture-writing --handoff text", "off --fresh", "fixture-writing --fresh extra", "fixture-writing --handoff"]) {
		const session = runtime();
		await session.domain(args);
		assert.equal(session.newSessions, 0);
		assert.equal(session.reloads, 0);
		assert.equal(session.entries.length, 0);
	}
	const cancelled = runtime([], { cancelNewSession: true });
	await cancelled.domain("fixture-writing --fresh");
	assert.equal(cancelled.newSessions, 0);
	assert.equal(cancelled.entries.length, 0);
	assert.match(cancelled.notifications.at(-1) ?? "", /cancelled/);
});

test("active or unverifiable background work blocks switches until clear", async () => {
	const session = runtime([], { backgroundRuns: [{ id: "run-1", state: "running", children: [] }] });
	await session.domain("fixture-development");
	assert.equal(session.reloads, 0);
	assert.equal(session.entries.length, 0);
	await session.domain("fixture-writing --fresh");
	assert.equal(session.newSessions, 0);
	assert.match(session.notifications.at(-1) ?? "", /Background subagents are queued or running/);

	session.setBackgroundRuns([]);
	await session.domain("fixture-development");
	assert.equal(session.reloads, 1);
	const failedProbe = runtime([], { backgroundError: true });
	await failedProbe.domain("fixture-writing");
	assert.equal(failedProbe.reloads, 0);
	assert.equal(failedProbe.entries.length, 0);
	assert.match(failedProbe.notifications.at(-1) ?? "", /fixture status failure/);
});

test("fork inherits the latest session-global domain while a new session starts clear", async (t) => {
	const dir = temporaryDirectory(t, "pi-domain-state-");
	const previousSessionFile = path.join(dir, "previous.jsonl");
	const entries = [
		{ type: "custom", customType: "pi-domain-mode", data: { version: 1, domain: "fixture-development", generation: 5 } },
		{ type: "custom", customType: "pi-domain-mode", data: { version: 1, domain: "fixture-writing", generation: 7 } },
	];
	fs.writeFileSync(previousSessionFile, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
	const fork = runtime(
		[{ type: "custom", customType: "pi-domain-mode", data: { version: 1, domain: "fixture-development", generation: 2 } }],
	);
	await fork.start({ reason: "fork", previousSessionFile });
	assert.equal(fork.entries.at(-1)?.data?.domain, "fixture-writing");
	assert.equal(fork.entries.at(-1)?.data?.generation, 7);

	const fresh = runtime();
	await fresh.start({ reason: "new", previousSessionFile });
	await fresh.domain("status");
	assert.match(fresh.notifications.at(-1) ?? "", /Active domain: none/);
});

test("runtime registration adds a local package once and survives session reload", async (t) => {
	const root = temporaryDirectory(t, "domain-registration-");
	const manifestPath = writeDomain(root, "registered", ["read", "dev_fixture"]);
	const session = runtime();
	await session.start();
	await session.registerDomain(manifestPath);
	await session.registerDomain(manifestPath);
	await session.domain("registered");

	const loaded = runtime(session.entries);
	await loaded.start();
	await loaded.registerDomain(manifestPath);
	const resources = await loaded.resources();
	assert.deepEqual(loaded.activeTools, ["dev_fixture", "read"]);
	assert.deepEqual(resources, { skillPaths: [], promptPaths: [] });
	await loaded.domain("status");
	assert.doesNotMatch(loaded.notifications.at(-1) ?? "", /Duplicate domain registered/);
});

test("interactive selector presents and inspects the current domain without changing state", async () => {
	const off = runtime([], { interactive: true });
	await off.domain("");
	assert.equal(off.selections[0]?.title, "Task domain (current: off)");
	assert.equal(off.selections[0]?.options[0], "off");
	assert.equal(off.entries.length, 0);

	const active = runtime([], { interactive: true });
	await active.domain("fixture-development");
	await active.domain("");
	assert.equal(active.selections[0]?.title, "Task domain (current: fixture-development)");
	assert.equal(active.selections[0]?.options[0], "fixture-development");
	assert.equal(active.selections[0]?.options.at(-1), "off");
	assert.equal(active.entries.at(-1)?.data?.domain, "fixture-development");
	assert.equal(active.entries.at(-1)?.data?.generation, 1);
	assert.equal(active.reloads, 1);

	const inspect = runtime([], { interactive: true, selectChoice: "fixture-development" });
	await inspect.domain("fixture-development");
	await inspect.domain("");
	assert.equal(inspect.entries.at(-1)?.data?.generation, 1);
	assert.equal(inspect.reloads, 1);
	assert.match(inspect.notifications.at(-1) ?? "", /Active domain: fixture-development/);
	assert.match(inspect.notifications.at(-1) ?? "", /Skill roots:/);
});

test("unknown domains leave the session unchanged and status exposes diagnostics", async () => {
	const session = runtime();
	await session.domain("missing-domain");
	assert.equal(session.reloads, 0);
	assert.equal(session.entries.length, 0);
	assert.match(session.notifications.at(-1) ?? "", /Unknown domain/);
	await session.domain("status");
	assert.match(session.notifications.at(-1) ?? "", /Diagnostics: none/);
});
