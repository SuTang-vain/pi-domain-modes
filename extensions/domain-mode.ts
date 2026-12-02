import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadDomainCatalog, loadDomainPack, type DomainAgent, type DomainCatalog, type DomainPack } from "../src/catalog.ts";

const STATE_TYPE = "pi-domain-mode";
const DOMAIN_REGISTRATION_EVENT = "pi-domain:catalog-register:v1";
const HANDOFF_TYPE = "pi-domain-handoff";
const STATE_VERSION = 1;
const REGISTER_AGENT_EVENT = "pi-subagents:runtime-agent-register:v1";
const SUBAGENT_RPC_REQUEST = "subagents:rpc:v1:request";

interface DomainState {
	version?: typeof STATE_VERSION;
	domain: string | null;
	generation?: number;
	baselineTools?: string[];
}

interface Registration {
	dispose(): void;
}

interface RegistrationRequest {
	version: 1;
	name: string;
	definition: Omit<DomainAgent, "name">;
	result?: { ok: true; registration: Registration } | { ok: false; error: Error };
}

export interface DomainModeOptions {
	domainRoots: string[];
	essentialTools?: string[];
	projectDomains?: boolean;
}

function normalizeState(state: DomainState | undefined): Required<Pick<DomainState, "version" | "domain" | "generation">> & Pick<DomainState, "baselineTools"> | undefined {
	if (!state || (state.domain !== null && typeof state.domain !== "string")) return undefined;
	if (state.version !== undefined && state.version !== STATE_VERSION) return undefined;
	return {
		version: STATE_VERSION,
		domain: state.domain,
		generation: Number.isSafeInteger(state.generation) && (state.generation ?? -1) >= 0 ? state.generation! : 0,
		baselineTools: Array.isArray(state.baselineTools)
			? state.baselineTools.filter((name): name is string => typeof name === "string")
			: undefined,
	};
}

function latestState(entries: Array<{ type: string; customType?: string; data?: DomainState }>): ReturnType<typeof normalizeState> {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry.type === "custom" && entry.customType === STATE_TYPE) {
			const state = normalizeState(entry.data);
			if (state) return state;
		}
	}
	return undefined;
}

function savedState(ctx: ExtensionContext): ReturnType<typeof normalizeState> {
	const entries = ctx.sessionManager.getEntries() as Array<{ type: string; customType?: string; data?: DomainState }>;
	return latestState(entries);
}

function inheritedState(sessionFile: string): ReturnType<typeof normalizeState> {
	try {
		const entries = readFileSync(sessionFile, "utf8")
			.split(/\r?\n/)
			.filter((line) => line.trim())
			.map((line) => JSON.parse(line) as { type: string; customType?: string; data?: DomainState });
		return latestState(entries);
	} catch {
		return undefined;
	}
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function unique(names: string[]): string[] {
	return [...new Set(names)];
}

function sameToolSet(left: string[], right: string[]): boolean {
	return unique(left).sort().join("\0") === unique(right).sort().join("\0");
}

interface SwitchArguments {
	next?: string;
	fresh: boolean;
	handoff?: string;
	error?: string;
}

function parseSwitchArguments(raw: string): SwitchArguments {
	let args = raw.trim();
	let handoff: string | undefined;
	const handoffIndex = args.indexOf("--handoff");
	if (handoffIndex !== -1) {
		handoff = args.slice(handoffIndex + "--handoff".length).trim();
		args = args.slice(0, handoffIndex).trim();
		if (!handoff) return { fresh: false, error: "--handoff requires non-empty text." };
	}
	const tokens = args.split(/\s+/).filter(Boolean);
	const fresh = tokens.includes("--fresh");
	const names = tokens.filter((token) => token !== "--fresh");
	if (names.length !== 1 || names[0].startsWith("--")) {
		return { fresh, error: "Usage: /domain <name> [--fresh] [--handoff <text>] or /domain off." };
	}
	const next = names[0] === "off" ? undefined : names[0];
	if (fresh && !next) return { fresh, error: "--fresh requires a named domain; /domain off is always a soft switch." };
	if (handoff && !fresh) return { fresh, error: "--handoff is valid only with --fresh." };
	return { next, fresh, handoff };
}

export function createDomainModeExtension(pi: ExtensionAPI, options: DomainModeOptions): void {
	const catalog: DomainCatalog = loadDomainCatalog(options.domainRoots);
	const domains = new Map(catalog.domains);
	const essentialTools = unique(options.essentialTools ?? []);
	let activeDomain: string | undefined;
	let baselineTools: string[] | undefined;
	let generation = 0;
	let toolPolicyFailure: string | undefined;
	let registrations: Registration[] = [];
	let registeredNames: string[] = [];
	let discoveryCompleted = false;
	const discoveredProjectRoots = new Set<string>();
	const diagnostics = [...catalog.diagnostics];

	function activePack(): DomainPack | undefined {
		return activeDomain ? domains.get(activeDomain) : undefined;
	}

	function registerDomain(manifestPath: string): void {
		try {
			const pack = loadDomainPack(manifestPath);
			const existing = domains.get(pack.name);
			if (existing && existing.root !== pack.root) {
				diagnostics.push(`Duplicate domain ${pack.name} ignored: ${manifestPath}`);
				return;
			}
			domains.set(pack.name, pack);
		} catch (error) {
			diagnostics.push(`${manifestPath}: ${errorMessage(error)}`);
		}
	}

	function discoverProjectDomains(ctx: ExtensionContext): void {
		if (!options.projectDomains || !ctx.isProjectTrusted()) return;
		const root = join(ctx.cwd, ".pi", "domains");
		if (discoveredProjectRoots.has(root) || !existsSync(root)) return;
		discoveredProjectRoots.add(root);
		const project = loadDomainCatalog([root]);
		diagnostics.push(...project.diagnostics);
		for (const [name, pack] of project.domains) {
			const existing = domains.get(name);
			if (existing && existing.root !== pack.root) {
				diagnostics.push(`Duplicate domain ${name} ignored: ${join(pack.root, "domain.json")}`);
			} else {
				domains.set(name, pack);
			}
		}
	}

	pi.events.on(DOMAIN_REGISTRATION_EVENT, (request: any) => {
		if (typeof request?.manifestPath !== "string" || !request.manifestPath.trim()) {
			diagnostics.push("Domain registration requires a non-empty manifestPath.");
			return;
		}
		registerDomain(request.manifestPath);
	});

	function updateStatus(ctx: ExtensionContext): void {
		ctx.ui.setStatus("domain-mode", activeDomain ? `domain: ${activeDomain}` : undefined);
	}

	function restore(event: { reason: string; previousSessionFile?: string }, ctx: ExtensionContext): void {
		const local = savedState(ctx);
		let saved = local;
		let inherited: ReturnType<typeof normalizeState>;
		if (event.reason === "fork" && event.previousSessionFile) {
			inherited = inheritedState(event.previousSessionFile);
			saved = inherited ?? local;
		}
		const requested = saved?.domain ?? undefined;
		if (requested && !domains.has(requested)) {
			diagnostics.push(`Saved domain is unavailable: ${requested}`);
		}
		activeDomain = requested && domains.has(requested) ? requested : undefined;
		baselineTools = saved?.baselineTools ? unique(saved.baselineTools) : undefined;
		generation = saved?.generation ?? 0;
		if (activeDomain && !baselineTools) baselineTools = pi.getActiveTools();
		toolPolicyFailure = undefined;
		if (inherited && (inherited.domain !== local?.domain || inherited.generation !== local.generation)) {
			pi.appendEntry(STATE_TYPE, {
				version: STATE_VERSION,
				domain: inherited.domain,
				generation: inherited.generation,
				baselineTools,
			} satisfies DomainState);
		}
		updateStatus(ctx);
	}

	function requiredTools(pack: DomainPack): string[] {
		const denied = new Set(pack.tools.deny);
		return unique([...essentialTools, ...pack.tools.allow]).filter((name) => !denied.has(name));
	}

	function effectiveTools(pack: DomainPack): string[] {
		return requiredTools(pack).sort();
	}

	function missingRequiredTools(pack: DomainPack): string[] {
		const available = new Map(pi.getAllTools().map((tool) => [tool.name, tool]));
		return requiredTools(pack).filter((name) => {
			const tool = available.get(name);
			return !tool || tool.exposure === "hidden";
		});
	}

	function activateTools(names: string[]): void {
		if (!sameToolSet(pi.getActiveTools(), names)) pi.setActiveTools(unique(names).sort());
	}

	function applyToolPolicy(ctx?: ExtensionContext): boolean {
		const pack = activePack();
		if (!pack) {
			toolPolicyFailure = undefined;
			return true;
		}
		const missing = missingRequiredTools(pack);
		if (missing.length > 0) {
			const message = `${pack.name}: required tools unavailable: ${missing.join(", ")}`;
			const shouldNotify = toolPolicyFailure !== message;
			toolPolicyFailure = message;
			pi.setActiveTools([]);
			if (shouldNotify && ctx) ctx.ui.notify(message, "error");
			return false;
		}
		toolPolicyFailure = undefined;
		activateTools(effectiveTools(pack));
		return true;
	}

	function registerAgents(ctx: ExtensionContext): void {
		if (discoveryCompleted) return;
		discoveryCompleted = true;
		const before = diagnostics.length;
		for (const agent of activePack()?.agents ?? []) {
			const { name, ...definition } = agent;
			const request: RegistrationRequest = { version: 1, name, definition };
			try {
				pi.events.emit(REGISTER_AGENT_EVENT, request);
				if (!request.result) {
					diagnostics.push(`${name}: pi-subagents is not installed or not ready`);
				} else if (!request.result.ok) {
					diagnostics.push(`${name}: ${errorMessage(request.result.error)}`);
				} else {
					registrations.push(request.result.registration);
					registeredNames.push(name);
				}
			} catch (error) {
				diagnostics.push(`${name}: ${errorMessage(error)}`);
			}
		}
		if (diagnostics.length > before) {
			ctx.ui.notify(`Domain agent registration issues:\n${diagnostics.slice(before).join("\n")}`, "warning");
		}
	}

	function disposeAgents(): void {
		for (const registration of registrations.reverse()) registration.dispose();
		registrations = [];
		registeredNames = [];
	}

	function listText(): string {
		const names = [...domains.keys()].sort();
		const lines = names.map((name) => {
			const marker = name === activeDomain ? "*" : " ";
			return `${marker} ${name} — ${domains.get(name)?.description}`;
		});
		return [`Active domain: ${activeDomain ?? "none"}`, ...lines, "Use /domain <name>, /domain off, or /domain status."].join("\n");
	}

	function statusText(): string {
		const pack = activePack();
		const allowed = toolPolicyFailure ? "none (tool policy failure)" : pack ? effectiveTools(pack).join(", ") || "none" : "domain policy inactive";
		const allDiagnostics = [...diagnostics, ...(toolPolicyFailure ? [toolPolicyFailure] : [])];
		return [
			`Active domain: ${activeDomain ?? "none"}`,
			`State version: ${STATE_VERSION}`,
			`Generation: ${generation}`,
			`Skill roots: ${pack?.skillPaths.length ?? 0}`,
			`Prompt roots: ${pack?.promptPaths.length ?? 0}`,
			`Allowed tools: ${allowed}`,
			`Denied tools: ${pack?.tools.deny.join(", ") || "none"}`,
			`Registered agents: ${registeredNames.length > 0 ? registeredNames.join(", ") : "none"}`,
			`Diagnostics: ${allDiagnostics.length > 0 ? allDiagnostics.join(" | ") : "none"}`,
		].join("\n");
	}

	function notifyStatus(ctx: ExtensionCommandContext): void {
		ctx.ui.notify(statusText(), diagnostics.length > 0 || toolPolicyFailure ? "warning" : "info");
	}

	async function backgroundWorkClear(): Promise<{ clear: boolean; reason?: string }> {
		const subagentsAvailable =
			pi.getAllTools().some((tool) => tool.name === "subagent") ||
			pi.getCommands().some((command) => command.name === "subagents-stop");
		if (!subagentsAvailable) return { clear: true };
		const requestId = randomUUID();
		return new Promise((resolve) => {
			let settled = false;
			const finish = (result: { clear: boolean; reason?: string }) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				unsubscribe();
				resolve(result);
			};
			const timer = setTimeout(() => {
				finish({ clear: false, reason: "pi-subagents did not answer the background-work check." });
			}, 2_000);
			const unsubscribe = pi.events.on(`subagents:rpc:v1:reply:${requestId}`, (reply: any) => {
				if (!reply?.success) {
					finish({ clear: false, reason: reply?.error?.message ?? "The background-work check failed." });
					return;
				}
				const snapshot = reply.data?.asyncSnapshot;
				if (!snapshot || !Array.isArray(snapshot.runs)) {
					finish({ clear: false, reason: "The background-work check returned no reliable snapshot." });
					return;
				}
				const active = (nodes: any[]): boolean =>
					nodes.some(
						(node) => node.state === "queued" || node.state === "running" || active(node.children ?? []),
					);
				const omitted = snapshot.omitted ?? {};
				if (active(snapshot.runs) || omitted.runs > 0 || omitted.children > 0 || omitted.byteLimitExceeded) {
					finish({ clear: false, reason: "Background subagents are queued or running." });
				} else {
					finish({ clear: true });
				}
			});
			try {
				pi.events.emit(SUBAGENT_RPC_REQUEST, { version: 1, requestId, method: "status", params: {} });
			} catch (error) {
				finish({ clear: false, reason: errorMessage(error) });
			}
		});
	}

	async function ensureNoBackgroundWork(ctx: ExtensionCommandContext): Promise<boolean> {
		const result = await backgroundWorkClear();
		if (result.clear) return true;
		ctx.ui.notify(
			`Domain switching is blocked. ${result.reason ?? "Background work could not be verified."} Wait for current-session subagents to settle or stop them with /subagents-stop, then retry.`,
			"warning",
		);
		return false;
	}

	async function switchDomain(next: string | undefined, ctx: ExtensionCommandContext): Promise<void> {
		if (!ctx.isIdle()) {
			ctx.ui.notify("Wait for the current agent run to finish before switching domains.", "warning");
			return;
		}
		const pack = next ? domains.get(next) : undefined;
		if (next && !pack) {
			ctx.ui.notify(`Unknown domain: ${next}\n\n${listText()}`, "error");
			return;
		}
		if (pack) {
			const missing = missingRequiredTools(pack);
			if (missing.length > 0) {
				ctx.ui.notify(`Cannot activate ${pack.name}. Required tools unavailable: ${missing.join(", ")}`, "error");
				return;
			}
		}
		if (!(await ensureNoBackgroundWork(ctx))) return;
		if (pack) {
			if (!activeDomain) baselineTools = pi.getActiveTools();
			if (!baselineTools) baselineTools = pi.getActiveTools();
			activeDomain = next;
			toolPolicyFailure = undefined;
			generation += 1;
			pi.appendEntry(STATE_TYPE, {
				version: STATE_VERSION,
				domain: next ?? null,
				generation,
				baselineTools,
			} satisfies DomainState);
		} else {
			if (baselineTools) pi.setActiveTools([...baselineTools].sort());
			activeDomain = undefined;
			baselineTools = undefined;
			toolPolicyFailure = undefined;
			generation += 1;
			pi.appendEntry(STATE_TYPE, { version: STATE_VERSION, domain: null, generation } satisfies DomainState);
		}
		updateStatus(ctx);
		ctx.ui.notify(`Reloading task domain: ${next ?? "none"}`, "info");
		await ctx.reload();
	}

	async function freshDomain(next: string, handoff: string | undefined, ctx: ExtensionCommandContext): Promise<void> {
		if (!ctx.isIdle()) {
			ctx.ui.notify("Wait for the current agent run to finish before switching domains.", "warning");
			return;
		}
		const pack = domains.get(next);
		if (!pack) {
			ctx.ui.notify(`Unknown domain: ${next}\n\n${listText()}`, "error");
			return;
		}
		const missing = missingRequiredTools(pack);
		if (missing.length > 0) {
			ctx.ui.notify(`Cannot activate ${pack.name}. Required tools unavailable: ${missing.join(", ")}`, "error");
			return;
		}
		if (!(await ensureNoBackgroundWork(ctx))) return;
		const fromDomain = activeDomain ?? "none";
		const nextGeneration = generation + 1;
		const result = await ctx.newSession({
			setup: async (sessionManager) => {
				sessionManager.appendCustomEntry(STATE_TYPE, {
					version: STATE_VERSION,
					domain: next,
					generation: nextGeneration,
				} satisfies DomainState);
				if (handoff) {
					sessionManager.appendCustomMessageEntry(
						HANDOFF_TYPE,
						`Task-domain handoff\nFrom: ${fromDomain}\nTo: ${next}\n\n${handoff}`,
						true,
						{ fromDomain, toDomain: next },
					);
				}
			},
			withSession: async (replacement) => {
				replacement.ui.notify(`Started a fresh session with task domain: ${next}`, "info");
			},
		});
		if (result.cancelled) ctx.ui.notify("Fresh domain switch was cancelled; the original session is unchanged.", "warning");
	}

	pi.on("session_start", (event, ctx) => {
		restore(event, ctx);
	});

	pi.on("resources_discover", (_event, ctx) => {
		discoverProjectDomains(ctx);
		restore(_event, ctx);
		if (!applyToolPolicy(ctx)) return { skillPaths: [], promptPaths: [] };
		registerAgents(ctx);
		const pack = activePack();
		return {
			skillPaths: pack?.skillPaths ?? [],
			promptPaths: pack?.promptPaths ?? [],
		};
	});

	pi.on("mcp_servers_change", () => {
		applyToolPolicy();
	});

	pi.on("before_agent_start", (event) => {
		const pack = activePack();
		if (pack && applyToolPolicy()) {
			event.systemPromptOptions.sections["task_domain"] = `Active task domain: ${pack.name}\n\n${pack.instructions}`;
		} else {
			delete event.systemPromptOptions.sections["task_domain"];
		}
	});

	pi.on("tool_call", (event) => {
		const pack = activePack();
		if (!pack) return undefined;
		if (!applyToolPolicy()) return { block: true, reason: toolPolicyFailure ?? "The domain tool policy is unavailable." };
		const allowed = effectiveTools(pack);
		const isSubagentApproval = event.toolName === "subagent_launch" && allowed.includes("subagent");
		if (!allowed.includes(event.toolName) && !isSubagentApproval) {
			return { block: true, reason: `Task domain ${pack.name} does not allow tool ${event.toolName}.` };
		}
		return undefined;
	});

	pi.on("session_shutdown", () => {
		disposeAgents();
	});

	pi.registerCommand("domain", {
		description: "List, activate, inspect, or disable task-domain packages",
		handler: async (rawArgs, ctx) => {
			const args = rawArgs.trim();
			if (args === "list") {
				ctx.ui.notify(listText(), "info");
				return;
			}
			if (args === "status") {
				notifyStatus(ctx);
				return;
			}
			if (args === "") {
				if (!ctx.hasUI) {
					ctx.ui.notify(listText(), "info");
					return;
				}
				const current = activeDomain && domains.has(activeDomain) ? activeDomain : undefined;
				const names = [...domains.keys()].sort();
				const choices = current ? [current, ...names.filter((name) => name !== current), "off"] : ["off", ...names];
				const choice = await ctx.ui.select(`Task domain (current: ${activeDomain ?? "off"})`, choices);
				if (!choice) return;
				const next = choice === "off" ? undefined : choice;
				if (next === activeDomain) {
					notifyStatus(ctx);
					return;
				}
				await switchDomain(next, ctx);
				return;
			}
			const parsed = parseSwitchArguments(args);
			if (parsed.error) {
				ctx.ui.notify(parsed.error, "error");
				return;
			}
			if (parsed.fresh && parsed.next) {
				await freshDomain(parsed.next, parsed.handoff, ctx);
				return;
			}
			await switchDomain(parsed.next, ctx);
		},
	});
}

export function defaultDomainRoots(env: NodeJS.ProcessEnv = process.env, home = homedir()): string[] {
	const agentDir = env.PI_CODING_AGENT_DIR || join(home, ".pi", "agent");
	const userDomains = join(agentDir, "domains");
	const roots = [agentDir];
	if (existsSync(userDomains)) roots.push(userDomains);
	for (const root of (env.PI_DOMAIN_PATH ?? "").split(delimiter)) {
		if (root.trim()) roots.push(resolve(root));
	}
	return roots;
}

export default function domainModeExtension(pi: ExtensionAPI): void {
	createDomainModeExtension(pi, { domainRoots: defaultDomainRoots(), projectDomains: true });
}
