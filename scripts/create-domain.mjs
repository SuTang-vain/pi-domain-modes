#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PROFILES = {
	"read-only": {
		allow: ["read", "grep", "find", "ls"],
		deny: ["bash"],
	},
	"local-authoring": {
		allow: ["read", "grep", "find", "ls", "write", "edit"],
		deny: ["bash"],
	},
	engineering: {
		allow: ["read", "grep", "find", "ls", "write", "edit", "bash", "subagent", "todo", "ask_user_question"],
		deny: [],
	},
	custom: { allow: [], deny: [] },
};

function usage() {
	return `Usage:
  node scripts/create-domain.mjs <name> --description <text> [options]

Options:
  --profile <read-only|local-authoring|engineering|custom>  Default: read-only
  --allow <tool,tool>       Override the profile's allow list
  --deny <tool,tool>        Override the profile's deny list; an empty value clears it
  --root <directory>        Write under this domain catalog root
  --project                Write under .pi/domains in the current project
  --force                  Overwrite the generated manifest, instructions, and workflow skill
  --help                   Show this help

The default root is <PI_CODING_AGENT_DIR>/domains, or ~/.pi/agent/domains.`;
}

function parse(argv) {
	const options = { profile: "read-only", project: false, force: false };
	const positional = [];
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (arg === "--help") return { help: true };
		if (arg === "--project") {
			options.project = true;
			continue;
		}
		if (arg === "--force") {
			options.force = true;
			continue;
		}
		if (arg.startsWith("--")) {
			const key = arg.slice(2);
			if (!["description", "profile", "allow", "deny", "root"].includes(key)) {
				throw new Error(`Unknown option: ${arg}`);
			}
			const value = argv[++index];
			if (value === undefined) throw new Error(`${arg} requires a value.`);
			options[key] = value;
			continue;
		}
		positional.push(arg);
	}
	if (positional.length !== 1) throw new Error("Give exactly one domain name.");
	options.name = positional[0];
	return options;
}

function toolList(value, label) {
	if (value.trim() === "") return [];
	const tools = value.split(",").map((tool) => tool.trim());
	if (tools.some((tool) => !tool || /\s/.test(tool))) throw new Error(`${label} must be a comma-separated list of tool names.`);
	return [...new Set(tools)];
}

function title(name) {
	return name
		.split("-")
		.map((part) => part[0].toUpperCase() + part.slice(1))
		.join(" ");
}

async function main() {
	const options = parse(process.argv.slice(2));
	if (options.help) {
		console.log(usage());
		return;
	}
	const { name, description } = options;
	if (!NAME.test(name)) throw new Error("Domain names use lowercase letters, numbers, and single hyphens.");
	if (typeof description !== "string" || !description.trim()) throw new Error("--description requires non-empty text.");
	if (description.trim().length > 900) throw new Error("The description must be at most 900 characters.");
	if (!Object.hasOwn(PROFILES, options.profile)) throw new Error(`Unknown profile: ${options.profile}`);
	if (options.root && options.project) throw new Error("Use either --root or --project, not both.");
	if (options.profile === "custom" && options.allow === undefined) {
		throw new Error("The custom profile requires an explicit --allow list (an empty value is valid).");
	}
	const profile = PROFILES[options.profile];
	const allow = options.allow === undefined ? [...profile.allow] : toolList(options.allow, "--allow");
	const deny = options.deny === undefined ? [...profile.deny] : toolList(options.deny, "--deny");
	const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
	const root = options.root
		? path.resolve(options.root)
		: options.project
			? path.join(process.cwd(), ".pi", "domains")
			: path.join(agentDir, "domains");
	const destination = path.join(root, name);
	if (fs.existsSync(destination)) {
		if (!options.force) throw new Error(`${destination} already exists. Use --force to update its generated files.`);
		if (fs.lstatSync(destination).isSymbolicLink()) throw new Error("Refusing to update a symlinked domain directory.");
	}
	const skillName = `${name}-workflow`;
	const cleanDescription = description.trim();
	const manifest = {
		name,
		description: cleanDescription,
		skills: ["./skills"],
		instructions: "./instructions.md",
		tools: { allow, deny },
	};
	const instructions = `The ${name} domain is active. Route work through the ${skillName} skill.

Objective: ${cleanDescription}

Use only tools allowed by the active domain policy. Do not simulate unavailable sources or connectors.
Before an external write, send, deletion, or schedule change, confirm the exact target and content unless
the task explicitly authorized that action. Read the resulting artifact back when the surface permits it.
Report what changed and what remains unverified.
`;
	const skill = `---
name: ${skillName}
description: ${JSON.stringify(`${cleanDescription} Use for tasks in the ${name} domain.`)}
---

# ${title(name)} workflow

1. Identify the requested input and output.
2. Check that the required sources and tools are available. Name any missing capability instead of simulating it.
3. Produce the smallest useful artifact for this objective: ${cleanDescription}
4. Verify the actual result or read it back when the surface permits it.
5. Report what changed and what remains unverified.
6. Require explicit authorization for external writes, sends, scheduling, or deletion.
`;
	fs.mkdirSync(path.join(destination, "skills", skillName), { recursive: true });
	fs.writeFileSync(path.join(destination, "domain.json"), `${JSON.stringify(manifest, null, 2)}\n`);
	fs.writeFileSync(path.join(destination, "instructions.md"), instructions);
	fs.writeFileSync(path.join(destination, "skills", skillName, "SKILL.md"), skill);

	const { loadDomainPack } = await import("../src/catalog.ts");
	const pack = loadDomainPack(path.join(destination, "domain.json"));
	if (pack.name !== name || pack.skillPaths.length !== 1) throw new Error("Generated domain validation failed.");
	console.log(`Created ${destination}`);
	console.log(`Validated ${skillName} with tools allow=[${allow.join(", ")}] deny=[${deny.join(", ")}]`);
	console.log(`Activate with /domain ${name}`);
}

main().catch((error) => {
	console.error(`create-domain: ${error instanceof Error ? error.message : String(error)}`);
	process.exit(1);
});
