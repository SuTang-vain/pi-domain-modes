import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

export interface DomainToolPolicy {
	allow: string[];
	deny: string[];
}

export interface DomainAgentOverrides {
	description: string;
	tools?: string[];
	model?: string;
	thinking?: string | false;
	defaultAsync?: boolean;
	defaultContext?: "fresh" | "fork";
	inheritProjectContext?: boolean;
	inheritGlobalContext?: boolean;
	inheritSkills?: boolean;
	acceptanceRole?: "read-only" | "writer";
	allowNestedSubagents?: boolean;
	skillPath?: string[];
}

interface DomainAgentSpec {
	name: string;
	prompt: string;
	definition: DomainAgentOverrides;
}

interface DomainManifest {
	name: string;
	description: string;
	skills?: string[];
	prompts?: string[];
	instructions?: string;
	tools?: DomainToolPolicy;
	agents?: DomainAgentSpec[];
}

export interface DomainAgent extends DomainAgentOverrides {
	name: string;
	systemPrompt: string;
}

export interface DomainPack {
	name: string;
	description: string;
	root: string;
	skillPaths: string[];
	promptPaths: string[];
	instructions: string;
	tools: DomainToolPolicy;
	agents: DomainAgent[];
}

export interface DomainCatalog {
	domains: ReadonlyMap<string, DomainPack>;
	diagnostics: string[];
}

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(value: unknown, field: string): string {
	if (typeof value !== "string" || value.trim() === "") throw new Error(`${field} must be a non-empty string`);
	return value;
}

function stringArray(value: unknown, field: string): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || entry.trim() === "")) {
		throw new Error(`${field} must be an array of non-empty strings`);
	}
	return value as string[];
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "boolean") throw new Error(`${field} must be a boolean`);
	return value;
}

function resourcePath(root: string, value: string): string {
	const path = resolve(root, value);
	if (!existsSync(path)) throw new Error(`resource does not exist: ${path}`);
	return path;
}

export function stripFrontmatter(text: string): string {
	return text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");
}

function agentOverrides(root: string, value: unknown): DomainAgentOverrides {
	if (!isRecord(value)) throw new Error("agent definition must be an object");
	const definition: DomainAgentOverrides = {
		description: requiredString(value.description, "agent description"),
	};
	if (value.tools !== undefined) definition.tools = stringArray(value.tools, "agent tools");
	if (value.model !== undefined) definition.model = requiredString(value.model, "agent model");
	if (typeof value.thinking === "string" || value.thinking === false) definition.thinking = value.thinking;
	if (value.thinking !== undefined && typeof value.thinking !== "string" && value.thinking !== false) {
		throw new Error("agent thinking must be a string or false");
	}
	definition.defaultAsync = optionalBoolean(value.defaultAsync, "agent defaultAsync");
	definition.inheritProjectContext = optionalBoolean(value.inheritProjectContext, "agent inheritProjectContext");
	definition.inheritGlobalContext = optionalBoolean(value.inheritGlobalContext, "agent inheritGlobalContext");
	definition.inheritSkills = optionalBoolean(value.inheritSkills, "agent inheritSkills");
	definition.allowNestedSubagents = optionalBoolean(value.allowNestedSubagents, "agent allowNestedSubagents");
	if (value.defaultContext !== undefined) {
		if (value.defaultContext !== "fresh" && value.defaultContext !== "fork") {
			throw new Error("agent defaultContext must be fresh or fork");
		}
		definition.defaultContext = value.defaultContext;
	}
	if (value.acceptanceRole !== undefined) {
		if (value.acceptanceRole !== "read-only" && value.acceptanceRole !== "writer") {
			throw new Error("agent acceptanceRole must be read-only or writer");
		}
		definition.acceptanceRole = value.acceptanceRole;
	}
	if (value.skillPath !== undefined) {
		definition.skillPath = stringArray(value.skillPath, "agent skillPath").map((path) => resourcePath(root, path));
	}
	return definition;
}

function loadAgent(root: string, value: unknown): DomainAgent {
	if (!isRecord(value)) throw new Error("agent must be an object");
	const name = requiredString(value.name, "agent name");
	if (!NAME.test(name)) throw new Error(`invalid agent name: ${name}`);
	const promptPath = resourcePath(root, requiredString(value.prompt, `agent ${name} prompt`));
	const definition = agentOverrides(root, value.definition);
	const systemPrompt = stripFrontmatter(readFileSync(promptPath, "utf8")).trim();
	if (!systemPrompt) throw new Error(`agent ${name} prompt is empty`);
	return { name, ...definition, systemPrompt };
}

export function loadDomainPack(manifestPath: string): DomainPack {
	const root = dirname(manifestPath);
	const parsed: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
	if (!isRecord(parsed)) throw new Error("domain manifest must be an object");
	const manifest = parsed as unknown as DomainManifest;
	const name = requiredString(manifest.name, "domain name");
	if (!NAME.test(name)) throw new Error(`invalid domain name: ${name}`);
	const description = requiredString(manifest.description, "domain description");
	const skillPaths = stringArray(manifest.skills, "domain skills").map((path) => resourcePath(root, path));
	const promptPaths = stringArray(manifest.prompts, "domain prompts").map((path) => resourcePath(root, path));
	const instructionsPath = manifest.instructions
		? resourcePath(root, requiredString(manifest.instructions, "domain instructions"))
		: undefined;
	const instructions = instructionsPath ? readFileSync(instructionsPath, "utf8").trim() : "";
	if (!isRecord(manifest.tools)) throw new Error("domain tools must be an object");
	if (manifest.tools.allow === undefined) throw new Error("domain tools.allow is required");
	const tools = {
		allow: stringArray(manifest.tools.allow, "domain tools.allow"),
		deny: stringArray(manifest.tools.deny, "domain tools.deny"),
	};
	const agents = (manifest.agents ?? []).map((agent) => loadAgent(root, agent));
	const names = new Set<string>();
	for (const agent of agents) {
		if (names.has(agent.name)) throw new Error(`duplicate agent name: ${agent.name}`);
		names.add(agent.name);
	}
	return { name, description, root, skillPaths, promptPaths, instructions, tools, agents };
}

export function loadDomainCatalog(roots: string[]): DomainCatalog {
	const domains = new Map<string, DomainPack>();
	const diagnostics: string[] = [];
	for (const root of roots) {
		if (!existsSync(root)) {
			diagnostics.push(`Domain root does not exist: ${root}`);
			continue;
		}
		const entries = readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			const manifestPath = resolve(root, entry.name, "domain.json");
			if (!existsSync(manifestPath)) continue;
			try {
				const pack = loadDomainPack(manifestPath);
				if (domains.has(pack.name)) {
					diagnostics.push(`Duplicate domain ${pack.name} ignored: ${manifestPath}`);
					continue;
				}
				domains.set(pack.name, pack);
			} catch (error) {
				diagnostics.push(`${manifestPath}: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
	}
	return { domains, diagnostics };
}
