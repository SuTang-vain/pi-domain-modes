import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../scripts/create-domain.mjs", import.meta.url));

function run(args, options = {}) {
	return spawnSync(process.execPath, [SCRIPT, ...args], {
		encoding: "utf8",
		cwd: options.cwd,
		env: { ...process.env, ...(options.agentDir ? { PI_CODING_AGENT_DIR: options.agentDir } : {}) },
	});
}

function fixture(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "create-domain-test-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	return root;
}

test("read-only generation writes a valid domain into the configured user catalog", async (t) => {
	const root = fixture(t);
	const agentDir = path.join(root, "agent");
	const result = run(["research", "--description", "Read and summarize sources"], { agentDir });
	assert.equal(result.status, 0, result.stderr);
	const destination = path.join(agentDir, "domains", "research");
	const manifest = JSON.parse(fs.readFileSync(path.join(destination, "domain.json"), "utf8"));
	assert.deepEqual(manifest, {
		name: "research",
		description: "Read and summarize sources",
		skills: ["./skills"],
		instructions: "./instructions.md",
		tools: { allow: ["read", "grep", "find", "ls"], deny: ["bash"] },
	});
	const { loadDomainPack } = await import("../src/catalog.ts");
	assert.equal(loadDomainPack(path.join(destination, "domain.json")).name, "research");
	assert.match(fs.readFileSync(path.join(destination, "skills", "research-workflow", "SKILL.md"), "utf8"), /name: research-workflow/);
	assert.match(result.stdout, /Activate with \/domain research/);
});

test("local-authoring and custom profiles honor explicit tool overrides", (t) => {
	const root = fixture(t);
	const authoring = run([
		"client-documents",
		"--description",
		"Draft local documents",
		"--profile",
		"local-authoring",
		"--deny",
		"bash,subagent",
		"--root",
		root,
	]);
	assert.equal(authoring.status, 0, authoring.stderr);
	let manifest = JSON.parse(fs.readFileSync(path.join(root, "client-documents", "domain.json"), "utf8"));
	assert.deepEqual(manifest.tools.allow, ["read", "grep", "find", "ls", "write", "edit"]);
	assert.deepEqual(manifest.tools.deny, ["bash", "subagent"]);

	const custom = run([
		"catalog",
		"--description",
		"Inspect a remote catalog",
		"--profile",
		"custom",
		"--allow",
		"read,web_search",
		"--deny",
		"",
		"--root",
		root,
	]);
	assert.equal(custom.status, 0, custom.stderr);
	manifest = JSON.parse(fs.readFileSync(path.join(root, "catalog", "domain.json"), "utf8"));
	assert.deepEqual(manifest.tools, { allow: ["read", "web_search"], deny: [] });
});

test("project output uses .pi/domains without activation", (t) => {
	const root = fixture(t);
	const result = run(["notes", "--description", "Maintain project notes", "--project"], { cwd: root });
	assert.equal(result.status, 0, result.stderr);
	assert.ok(fs.existsSync(path.join(root, ".pi", "domains", "notes", "domain.json")));
	assert.match(result.stdout, /Activate with \/domain notes/);
});

test("existing domains are preserved unless force updates only managed files", (t) => {
	const root = fixture(t);
	const args = ["research", "--description", "Original objective", "--root", root];
	assert.equal(run(args).status, 0);
	const destination = path.join(root, "research");
	const instructions = path.join(destination, "instructions.md");
	fs.appendFileSync(instructions, "Custom operator rule\n");
	fs.writeFileSync(path.join(destination, "notes.txt"), "preserve me");
	const before = fs.readFileSync(instructions, "utf8");
	const refused = run(args);
	assert.equal(refused.status, 1);
	assert.match(refused.stderr, /already exists/);
	assert.equal(fs.readFileSync(instructions, "utf8"), before);

	const updated = run(["research", "--description", "Updated objective", "--root", root, "--force"]);
	assert.equal(updated.status, 0, updated.stderr);
	assert.match(fs.readFileSync(instructions, "utf8"), /Updated objective/);
	assert.doesNotMatch(fs.readFileSync(instructions, "utf8"), /Custom operator rule/);
	assert.equal(fs.readFileSync(path.join(destination, "notes.txt"), "utf8"), "preserve me");
});

test("invalid names, missing descriptions, and incomplete custom profiles fail without output", (t) => {
	const root = fixture(t);
	for (const args of [
		["Research", "--description", "Bad name", "--root", root],
		["research", "--root", root],
		["research", "--description", "Missing custom tools", "--profile", "custom", "--root", root],
	]) {
		const result = run(args);
		assert.equal(result.status, 1);
		assert.equal(fs.existsSync(path.join(root, "research")), false);
		assert.equal(fs.existsSync(path.join(root, "Research")), false);
	}
});
