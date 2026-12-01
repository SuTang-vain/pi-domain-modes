import type { ExtensionAPI, ExtensionCommandContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

function session(ctx: ExtensionCommandContext): SessionManager {
	return ctx.sessionManager as unknown as SessionManager;
}

export default function toolPolicyFixture(pi: ExtensionAPI): void {
	for (const name of ["dev_fixture", "write_fixture"]) {
		pi.registerTool({
			name,
			label: name,
			defaultActive: false,
			description: `Test-only ${name} tool`,
			parameters: Type.Object({}),
			async execute() {
				return { content: [{ type: "text", text: name }], details: {} };
			},
		});
	}
	pi.registerTool({
		name: "deferred_fixture",
		label: "deferred_fixture",
		defaultActive: false,
		exposure: "deferred",
		description: "Test-only deferred tool",
		parameters: Type.Object({}),
		async execute() {
			return { content: [{ type: "text", text: "deferred_fixture" }], details: {} };
		},
	});
	pi.registerCommand("fixture-tools", {
		description: "Report the real Pi active tool set",
		handler: async (_args, ctx) => {
			ctx.ui.notify(`Active fixture tools: ${pi.getActiveTools().sort().join(", ") || "none"}`, "info");
			ctx.ui.notify(`Fixture registry: ${pi.getAllTools().map((tool) => tool.name).sort().join(", ") || "none"}`, "info");
		},
	});
	pi.registerCommand("fixture-reload", {
		description: "Reload resources after generating a domain",
		handler: async (_args, ctx) => {
			await ctx.reload();
		},
	});
	pi.registerCommand("fixture-seed", {
		description: "Add model-visible old-domain context without a model run",
		handler: async (args, ctx) => {
			session(ctx).appendCustomMessageEntry("fixture-old-context", args, true);
		},
	});
	pi.on("session_start", (event, ctx) => {
		ctx.ui.notify(`Fixture session: ${event.reason}`, "info");
	});
}
