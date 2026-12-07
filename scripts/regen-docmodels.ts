/**
 * Regenerates or checks (`--check`) checked-in doc-model fixtures (`test/fixtures/docmodel-*.json`).
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { extractorJson } from "../src/extract";

const captures = [
	{ project: "sample-project", capture: "docmodel-sample.json" },
	{ project: "tags-project", capture: "docmodel-tags.json" },
];
const fixtures = fileURLToPath(new URL("../test/fixtures/", import.meta.url));
const check = process.argv.includes("--check");
let stale = 0;

const outputs = await Promise.all(
	captures.map(async ({ project }) => {
		try {
			return await extractorJson({
				root: join(fixtures, project),
				entries: ["src/init.luau"],
				pretty: true,
				timeoutMs: 0,
			});
		} catch (error) {
			console.error(`${project}: ${(error as Error).message}`);
			process.exit(1);
		}
	}),
);

for (const [index, { capture }] of captures.entries()) {
	const path = join(fixtures, capture);
	const next = `${outputs[index]!.replaceAll("\r\n", "\n")}\n`;
	if (!check) {
		writeFileSync(path, next);
		console.log(`wrote test/fixtures/${capture}`);
		continue;
	}
	if (!existsSync(path)) {
		console.error(`test/fixtures/${capture} is missing; run \`bun run regen:docmodels\``);
		stale += 1;
		continue;
	}
	const current = readFileSync(path, "utf8").replaceAll("\r\n", "\n");
	if (current !== next) {
		const a = current.split("\n");
		const b = next.split("\n");
		let at = 0;
		while (at < a.length && at < b.length && a[at] === b[at]) at += 1;
		console.error(`test/fixtures/${capture} is stale; run \`bun run regen:docmodels\``);
		console.error(`  first difference at line ${at + 1}:`);
		console.error(`    checked in: ${JSON.stringify(a[at] ?? "<end of file>")}`);
		console.error(`    extractor:  ${JSON.stringify(b[at] ?? "<end of file>")}`);
		stale += 1;
	}
}

if (stale > 0) process.exit(1);
