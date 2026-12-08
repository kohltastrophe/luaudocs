#!/usr/bin/env node
/**
 * luaudocs CLI: init / build / dev / llms.
 * Exit codes: 0 success, 1 build/validation failure, 2 usage/environment error.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import pc from "picocolors";
import pkg from "../package.json";
import { createContext, ensureVitepress, runBuild, spawnVitepress, unshallowGit } from "./build";
import { formatDocModel } from "./docmodel";
import { runDev } from "./dev";
import { initProject } from "./init";
import { LOCAL_LLMS_FILE, runLocalLlms } from "./llms";
import { renderProject } from "./render";

const HELP = `luaudocs: documentation site generator for Luau

Usage:
  luaudocs init [dir] [--force] [--from-moonwave] [--title <t>] [--description <d>]
      Create luaudocs.toml and starter site pages (--from-moonwave migrates a Moonwave site)
  luaudocs build [dir] [--emit-only] [--strict] [--url <url>] [--model <file>]
      Build the static documentation site (--emit-only skips VitePress; --strict fails
      on warnings; --url overrides [docs] url; --model exports the JSON doc model)
  luaudocs check [dir] [--url <url>] [--no-llms] [--out <file>]
      Verify extraction with zero warnings and check llms.txt freshness in a single pass
  luaudocs dev [dir] [-- <vitepress args>]
      Watch your files and serve a live-reloading preview
  luaudocs llms [dir] [--out <file>] [--check]
      Write llms.txt at the repo root for coding agents (--out picks another path;
      --check fails if the file is missing or out of date)
  luaudocs --version | --help
`;

const HELP_OPT = { help: { type: "boolean", short: "h" } } as const;

function usage(message: string): never {
	console.error(pc.red(`error: ${message}`));
	console.error(HELP);
	process.exit(2);
}

function dirArg(positionals: string[]): string {
	if (positionals.length > 1) usage(`unexpected argument: ${positionals[1]}`);
	return resolve(positionals[0] ?? ".");
}

async function runBuildCmd(args: string[]): Promise<void> {
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		options: {
			...HELP_OPT,
			"emit-only": { type: "boolean" },
			strict: { type: "boolean" },
			url: { type: "string" },
			model: { type: "string" },
		},
	});
	if (values.help) return void console.log(HELP);
	const context = createContext(dirArg(positionals), { url: values.url });
	const { result, model, counts, summary } = await runBuild(context);
	if (values.model !== undefined) {
		const target = resolve(values.model);
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, formatDocModel(model));
		console.log(`${pc.green("wrote")} ${values.model}`);
	}
	console.log(
		`${pc.green("emitted")} ${result.pages.size} pages (${summary.written} written, ${summary.deleted} deleted, ${summary.unchanged} unchanged)`,
	);
	const reason =
		counts.errors > 0
			? `${counts.errors} extraction error(s)`
			: values.strict && counts.warnings > 0
				? `${counts.warnings} warning(s) with --strict`
				: undefined;
	if (reason !== undefined) {
		console.error(pc.red(`${reason}; VitePress build skipped`));
		process.exitCode = 1;
		return;
	}
	if (!values["emit-only"]) {
		await Promise.all([ensureVitepress(context.docsDir), unshallowGit(context.root)]);
		try {
			await spawnVitepress(context.docsDir, "build").done;
		} catch (error) {
			console.error(pc.red(`error: ${(error as Error).message}`));
			process.exitCode = 1;
		}
	}
}

async function runCheckCmd(args: string[]): Promise<void> {
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		options: {
			...HELP_OPT,
			url: { type: "string" },
			out: { type: "string" },
			"no-llms": { type: "boolean" },
		},
	});
	if (values.help) return void console.log(HELP);
	const context = createContext(dirArg(positionals), { url: values.url });
	const { model, result, counts } = await renderProject(context);
	const reason =
		counts.errors > 0
			? `${counts.errors} extraction error(s)`
			: counts.warnings > 0
				? `${counts.warnings} warning(s)`
				: undefined;
	if (reason !== undefined) {
		console.error(pc.red(`check failed: ${reason}`));
		process.exitCode = 1;
		return;
	}
	if (values["no-llms"]) {
		console.log(`${pc.green("ok")} ${result.pages.size} pages, 0 warnings`);
		return;
	}
	const target =
		values.out === undefined ? join(context.root, LOCAL_LLMS_FILE) : resolve(values.out);
	const shown = relative(process.cwd(), target) || target;
	const outcome = await runLocalLlms(context, {
		target,
		check: true,
		rendered: { model, result },
	});
	if (outcome.status === "missing" || outcome.status === "stale") {
		console.error(
			pc.red(
				`${shown} is ${outcome.status === "missing" ? "missing" : "out of date"}; run \`luaudocs llms\` to update it`,
			),
		);
		process.exitCode = 1;
		return;
	}
	if (outcome.status === "failed") {
		console.error(pc.red(`${outcome.errors} extraction error(s); ${shown} check failed`));
		process.exitCode = 1;
		return;
	}
	console.log(`${pc.green("ok")} ${result.pages.size} pages, 0 warnings, ${shown} up to date`);
}

async function runLlmsCmd(args: string[]): Promise<void> {
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		options: { ...HELP_OPT, out: { type: "string" }, check: { type: "boolean" } },
	});
	if (values.help) return void console.log(HELP);
	const context = createContext(dirArg(positionals));
	const target =
		values.out === undefined ? join(context.root, LOCAL_LLMS_FILE) : resolve(values.out);
	const shown = relative(process.cwd(), target) || target;
	const outcome = await runLocalLlms(context, { target, check: values.check });
	if (outcome.status === "failed") {
		console.error(pc.red(`${outcome.errors} extraction error(s); ${shown} left as it is`));
		process.exitCode = 1;
	} else if (outcome.status === "missing" || outcome.status === "stale") {
		console.error(
			pc.red(
				`${shown} is ${outcome.status === "missing" ? "missing" : "out of date"}; run the same command without --check to write it`,
			),
		);
		process.exitCode = 1;
	} else if (outcome.status === "written") {
		console.log(`${pc.green("wrote")} ${shown}`);
	} else {
		console.log(`${values.check ? pc.green("up to date") : pc.dim("unchanged")} ${shown}`);
	}
}

async function runInitCmd(args: string[]): Promise<void> {
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		options: {
			...HELP_OPT,
			force: { type: "boolean" },
			"from-moonwave": { type: "boolean" },
			title: { type: "string" },
			description: { type: "string" },
		},
	});
	if (values.help) return void console.log(HELP);
	await initProject({
		targetDir: dirArg(positionals),
		force: values.force,
		title: values.title,
		description: values.description,
		fromMoonwave: values["from-moonwave"],
	});
}

async function runDevCmd(args: string[], passthrough: string[]): Promise<void> {
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		options: HELP_OPT,
	});
	if (values.help) return void console.log(HELP);
	await runDev({ startDir: dirArg(positionals), vitepressArgs: passthrough });
}

async function main(): Promise<void> {
	const rawArgs = process.argv.slice(2);
	if (rawArgs.length === 0) return void console.log(HELP);
	const top = parseArgs({
		args: rawArgs,
		strict: false,
		allowPositionals: true,
		tokens: true,
		options: {
			...HELP_OPT,
			version: { type: "boolean", short: "v" },
			title: { type: "string" },
			description: { type: "string" },
			url: { type: "string" },
			model: { type: "string" },
			out: { type: "string" },
		},
	});
	const terminator = top.tokens.find((t) => t.kind === "option-terminator");
	const firstPos = top.tokens.find(
		(t): t is Extract<(typeof top.tokens)[number], { kind: "positional" }> =>
			t.kind === "positional" && (terminator === undefined || t.index < terminator.index),
	);
	if (firstPos === undefined) {
		if (terminator !== undefined) usage("missing command before `--`");
		const { values } = parseArgs({
			args: rawArgs,
			options: { ...HELP_OPT, version: { type: "boolean", short: "v" } },
		});
		console.log(values.version && !values.help ? pkg.version : HELP);
		return;
	}

	const command = firstPos.value;
	const end = terminator === undefined ? rawArgs.length : terminator.index;
	const rest = [...rawArgs.slice(0, firstPos.index), ...rawArgs.slice(firstPos.index + 1, end)];
	const passthrough = terminator === undefined ? [] : rawArgs.slice(terminator.index + 1);
	if (passthrough.length > 0 && command !== "dev") {
		usage(`${command} takes no arguments after \`--\`: ${passthrough.join(" ")}`);
	}
	if (command === "init") await runInitCmd(rest);
	else if (command === "build") await runBuildCmd(rest);
	else if (command === "check") await runCheckCmd(rest);
	else if (command === "llms") await runLlmsCmd(rest);
	else if (command === "dev") await runDevCmd(rest, passthrough);
	else usage(`unknown command: ${command}`);
}

main().catch((error: unknown) => {
	console.error(pc.red(`error: ${error instanceof Error ? error.message : String(error)}`));
	process.exit(2);
});
