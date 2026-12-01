import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { loadDomainPack } from "../src/catalog.ts";

const consumerRoot = process.env.PI_PSTACK_ROOT;

test("optional installed consumer domain remains loadable", { skip: consumerRoot ? false : "PI_PSTACK_ROOT is not set" }, () => {
	assert.ok(consumerRoot);
	assert.ok(fs.statSync(path.join(consumerRoot, "package.json")).isFile());
	const pack = loadDomainPack(path.join(consumerRoot, "domain.json"));
	assert.equal(pack.name, "software-development");
	assert.ok(pack.skillPaths.length > 0);
});
