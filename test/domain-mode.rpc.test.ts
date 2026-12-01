import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const fixturePackageRoot = fileURLToPath(new URL("fixtures/rpc-package", import.meta.url));
const fixtureExtensionPath = fileURLToPath(new URL("fixtures/rpc-package/tool-policy.ts", import.meta.url));
const generatorScript = fileURLToPath(new URL("../scripts/create-domain.mjs", import.meta.url));
const fixtureDomainsRoot = fileURLToPath(new URL("fixture-domains", import.meta.url));

type RpcRecord = {
	type?: string;
	id?: string;
	method?: string;
	message?: string;
	success?: boolean;
	data?: {
		entries?: Array<{ type: string; customType?: string; data?: { domain?: string | null; generation?: number } }>;
		[key: string]: unknown;
	};
	[key: string]: unknown;
};

type Pending = {
	resolve: (record: RpcRecord) => void;
	reject: (error: Error) => void;
	timer: NodeJS.Timeout;
};

interface TestLifecycle {
	after(handler: () => void): void;
}

interface StartOptions {
	tools?: boolean;
	skills?: boolean;
	persistSession?: boolean;
	fixturePackage?: boolean;
	domainPath?: string;
}

async function startPi(t: TestLifecycle, options: StartOptions = {}) {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-domain-mode-rpc-"));
	const agentDir = path.join(cwd, "agent");
	const home = path.join(cwd, "home");
	fs.mkdirSync(home, { recursive: true });
	const args = [
		"--mode",
		"rpc",
		"--offline",
		"--no-extensions",
		"--no-prompt-templates",
		"--no-themes",
		"--no-context-files",
		"--no-mcp",
		"-e",
		options.fixturePackage ? fixturePackageRoot : packageRoot,
	];
	if (options.persistSession) args.push("--session-dir", path.join(cwd, "sessions"));
	else args.push("--no-session");
	if (!options.skills) args.push("--no-skills");
	if (options.tools) {
		if (!options.fixturePackage) args.push("-e", fixtureExtensionPath);
	} else {
		args.push("--no-tools");
	}
	const env: NodeJS.ProcessEnv = {
		PATH: process.env.PATH,
		HOME: home,
		TMPDIR: process.env.TMPDIR,
		PI_CODING_AGENT_DIR: agentDir,
		PI_OFFLINE: "1",
		NO_COLOR: "1",
		...(options.domainPath ? { PI_DOMAIN_PATH: options.domainPath } : {}),
	};
	const child = spawn(process.env.PI_BIN ?? "pi", args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
	const records: RpcRecord[] = [];
	const pending = new Map<string, Pending>();
	let sequence = 0;
	let stdout = "";
	let stderr = "";
	let closing = false;
	let exited = false;
	child.stdout.setEncoding("utf8");
	child.stderr.setEncoding("utf8");

	const rejectPending = (error: Error) => {
		for (const request of pending.values()) {
			clearTimeout(request.timer);
			request.reject(error);
		}
		pending.clear();
	};
	child.stderr.on("data", (chunk: string) => {
		stderr += chunk;
	});
	child.on("error", (error) => rejectPending(error));
	child.on("exit", (code, signal) => {
		exited = true;
		if (!closing) rejectPending(new Error(`Pi exited before shutdown (code=${code}, signal=${signal}).\n${stderr}`));
	});
	child.stdout.on("data", (chunk: string) => {
		stdout += chunk;
		for (;;) {
			const end = stdout.indexOf("\n");
			if (end === -1) break;
			const line = stdout.slice(0, end).replace(/\r$/, "");
			stdout = stdout.slice(end + 1);
			if (!line.trim()) continue;
			let record: RpcRecord;
			try {
				record = JSON.parse(line) as RpcRecord;
			} catch (error) {
				rejectPending(new Error(`Pi emitted invalid JSONL: ${line}\n${String(error)}`));
				continue;
			}
			records.push(record);
			if (record.type === "response" && record.id) {
				const request = pending.get(record.id);
				if (request) {
					pending.delete(record.id);
					clearTimeout(request.timer);
					request.resolve(record);
				}
			}
		}
	});

	const close = async () => {
		if (exited) return;
		closing = true;
		const exit = once(child, "exit");
		child.stdin.end();
		const [code, signal] = (await exit) as [number | null, NodeJS.Signals | null];
		assert.equal(code, 0, `Pi shutdown failed (signal=${signal}).\n${stderr}`);
	};
	t.after(() => {
		closing = true;
		for (const request of pending.values()) clearTimeout(request.timer);
		pending.clear();
		if (!exited && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		fs.rmSync(cwd, { recursive: true, force: true });
	});

	const request = async (command: { type: string; [key: string]: unknown }): Promise<RpcRecord> => {
		const id = `domain-rpc-${++sequence}`;
		const response = new Promise<RpcRecord>((resolve, reject) => {
			const timer = setTimeout(() => {
				pending.delete(id);
				reject(new Error(`Timed out waiting for ${command.type}.\n${stderr}`));
			}, 10_000);
			pending.set(id, { resolve, reject, timer });
		});
		const canContinue = child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
		if (!canContinue) await once(child.stdin, "drain");
		return response;
	};
	const prompt = async (message: string) => {
		const response = await request({ type: "prompt", message });
		assert.equal(response.success, true, JSON.stringify(response));
		assert.equal((response.data as { disposition?: string } | undefined)?.disposition, "handled");
	};
	const notification = async (includes: string, occurrence = 0): Promise<RpcRecord> => {
		const deadline = Date.now() + 10_000;
		while (Date.now() < deadline) {
			const matches = records.filter(
				(record) => record.type === "extension_ui_request" && record.method === "notify" && record.message?.includes(includes),
			);
			if (matches[occurrence]) return matches[occurrence];
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		throw new Error(`Missing notification ${occurrence} containing ${JSON.stringify(includes)}.\n${JSON.stringify(records)}\n${stderr}`);
	};
	return { records, request, prompt, notification, close, agentDir, env, stderr: () => stderr };
}

test("real Pi loads the independent package path with no default domain or model run", { timeout: 30_000 }, async (t) => {
	const pi = await startPi(t);
	try {
		await pi.prompt("/domain list");
		const list = await pi.notification("Active domain: none");
		assert.doesNotMatch(list.message ?? "", /fixture-development/);
		await pi.prompt("/domain status");
		const status = await pi.notification("Skill roots: 0");
		assert.match(status.message ?? "", /Prompt roots: 0/);
		assert.match(status.message ?? "", /Allowed tools: domain policy inactive/);
		assert.match(status.message ?? "", /Registered agents: none/);
		assert.ok(!pi.records.some((record) => record.type === "agent_start"));
		await pi.close();
	} catch (error) {
		throw new Error(`${error instanceof Error ? error.message : String(error)}\nPi stderr:\n${pi.stderr()}`, { cause: error });
	}
});

test("real Pi generates, reloads, activates, and disables a custom domain with exact tools", { timeout: 45_000 }, async (t) => {
	const pi = await startPi(t, { tools: true, skills: true, persistSession: true });
	let toolNotices = 0;
	const activeTools = async () => {
		await pi.prompt("/fixture-tools");
		const notice = await pi.notification("Active fixture tools:", toolNotices++);
		return notice.message?.replace("Active fixture tools: ", "") ?? "";
	};
	try {
		await pi.notification("Fixture session: startup");
		await pi.prompt("/domain status");
		assert.match((await pi.notification("Active domain: none")).message ?? "", /Generation: 0/);
		const baseline = await activeTools();
		assert.match(baseline, /read/);
		assert.doesNotMatch(baseline, /dev_fixture|write_fixture|deferred_fixture/);

		const generated = spawnSync(process.execPath, [generatorScript, "research", "--description", "Read and summarize sources"], {
			encoding: "utf8",
			env: { ...pi.env, PI_CODING_AGENT_DIR: pi.agentDir },
		});
		assert.equal(generated.status, 0, generated.stderr);
		await pi.prompt("/fixture-reload");
		await pi.notification("Fixture session: reload", 0);
		await pi.prompt("/domain research");
		await pi.notification("Fixture session: reload", 1);
		assert.equal(await activeTools(), "find, grep, ls, read");
		const commands = await pi.request({ type: "get_commands" });
		assert.match(JSON.stringify(commands.data), /skill:research-workflow/);

		await pi.prompt("/domain off");
		await pi.notification("Fixture session: reload", 2);
		assert.equal(await activeTools(), baseline);
		const entries = await pi.request({ type: "get_entries" });
		const states = entries.data?.entries?.filter((entry) => entry.customType === "pi-domain-mode") ?? [];
		assert.equal(states.at(-1)?.data?.domain, null);
		assert.equal(states.at(-1)?.data?.generation, 2);
		assert.ok(!pi.records.some((record) => record.type === "agent_start"));
		await pi.close();
	} catch (error) {
		throw new Error(`${error instanceof Error ? error.message : String(error)}\nPi stderr:\n${pi.stderr()}`, { cause: error });
	}
});

test("real Pi registers domain and tool extensions from a small local fixture package", { timeout: 30_000 }, async (t) => {
	const pi = await startPi(t, { tools: true, fixturePackage: true, domainPath: fixtureDomainsRoot });
	try {
		await pi.notification("Fixture session: startup");
		await pi.prompt("/domain list");
		const list = await pi.notification("Active domain: none");
		assert.match(list.message ?? "", /fixture-development/);
		const commands = await pi.request({ type: "get_commands" });
		assert.equal(commands.success, true, JSON.stringify(commands));
		assert.match(JSON.stringify(commands.data), /fixture-tools/);
		assert.match(JSON.stringify(commands.data), /"domain"/);
		await pi.prompt("/fixture-tools");
		const registry = await pi.notification("Fixture registry:");
		assert.match(registry.message ?? "", /dev_fixture/);
		assert.match(registry.message ?? "", /write_fixture/);
		assert.ok(!pi.records.some((record) => record.type === "agent_start"));
		await pi.close();
	} catch (error) {
		throw new Error(`${error instanceof Error ? error.message : String(error)}\nPi stderr:\n${pi.stderr()}`, { cause: error });
	}
});
