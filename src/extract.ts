/**
 * Spawns the Lute extractor (single-process or LPT-balanced parallel workers
 * populating a content-addressed IR cache) and validates its JSON output.
 */
import { execFile, type ExecFileException } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import picomatch from "picomatch";
import { compareCodePoints, toPosix } from "./config";
import { parseDocModel, type DocModel } from "./docmodel";
import { resolveLute, type Lute } from "./lute";

export function packageRoot(): string {
	const here = dirname(fileURLToPath(import.meta.url));
	const candidates = [join(here, ".."), join(here, "../..")];
	for (const candidate of candidates) {
		if (existsSync(join(candidate, "package.json"))) return candidate;
	}
	throw new Error(
		`could not locate the luaudocs package root (looked at ${candidates.join(", ")})`,
	);
}

function extractorEntry(): string {
	const entry = join(packageRoot(), "extractor", "main.luau");
	if (!existsSync(entry)) {
		throw new Error(`could not locate the packaged extractor (looked at ${entry})`);
	}
	return entry;
}

export interface ExtractRequest {
	root: string;
	entries: string[];
	entryNames?: Record<string, string>;
	include?: string[];
	exclude?: string[];
	projectFile?: string;
	aliases?: Record<string, { url?: string }>;
	includePrivate?: boolean;
	reportUndocumented?: boolean;
	cacheDir?: string;
	pretty?: boolean;
	timeoutMs?: number;
}

const MAX_BUFFER = 1024 * 1024 * 256;
const OVERRUN_HINT = "narrow the entry points, or exclude generated files from them";
const PARALLEL_THRESHOLD = 8;
const MAX_WORKERS = 8;

interface SpawnOutcome {
	error: ExecFileException | null;
	stdout: string;
	stderr: string;
}

function spawnLute(lute: Lute, args: string[], timeout: number): Promise<SpawnOutcome> {
	return new Promise((done) => {
		execFile(lute.command, args, { timeout, maxBuffer: MAX_BUFFER }, (err, out, errOut) =>
			done({ error: err, stdout: out.replace(/\r?\n$/, ""), stderr: errOut }),
		);
	});
}

function formatSpawnError(outcome: SpawnOutcome, timeout: number, hint: string): Error {
	const { error, stdout, stderr } = outcome;
	if (!error) return new Error("unknown extractor failure");
	if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
		return new Error(
			`extractor failed: doc model exceeded the 256 MB output limit; ${OVERRUN_HINT}`,
		);
	}
	if (error.killed && timeout > 0) {
		return new Error(`extractor timed out after ${timeout / 1000}s; ${OVERRUN_HINT}`);
	}
	if (error.signal) {
		return new Error(`extractor was killed by ${error.signal} (out of memory?)`);
	}
	if (typeof error.code === "number") {
		const combined = [stderr.trim(), stdout.trim()].filter(Boolean).join("\n");
		if (error.code === 2 && combined !== "") {
			return new Error(combined.replace(/^error:\s*/, ""));
		}
		const detail = combined.slice(0, 2000);
		return new Error(
			detail === ""
				? `extractor failed (exit ${error.code})`
				: `extractor failed (exit ${error.code})\n${detail}`,
		);
	}
	return new Error(hint);
}

interface DiscoveredFile {
	rel: string;
	path: string;
	hash: string;
	irOut: string;
	size: number;
	isSource: boolean;
}

const EXTRACTOR_DIRS = ["extractor", "extractor/core", "extractor/model", "extractor/generated"];
let cachedExtractorStamp: string | undefined;

function extractorFingerprint(): string {
	if (cachedExtractorStamp !== undefined) return cachedExtractorStamp;
	const root = packageRoot();
	const parts: string[] = [];
	for (const relDir of EXTRACTOR_DIRS) {
		const absDir = join(root, relDir);
		if (!existsSync(absDir)) continue;
		for (const entry of readdirSync(absDir, { withFileTypes: true })) {
			if (!entry.isFile() || !entry.name.endsWith(".luau")) continue;
			const st = statSync(join(absDir, entry.name), { throwIfNoEntry: false });
			if (st) parts.push(`${relDir}/${entry.name}:${st.size}:${Math.floor(st.mtimeMs)}`);
		}
	}
	parts.sort(compareCodePoints);
	cachedExtractorStamp = createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 16);
	return cachedExtractorStamp;
}

function discoverProjectFiles(request: ExtractRequest): {
	all: DiscoveredFile[];
	uncached: DiscoveredFile[];
	projectHash: string;
} {
	const cacheDir = request.cacheDir;
	if (!cacheDir || !existsSync(request.root)) {
		return { all: [], uncached: [], projectHash: "" };
	}
	const rootAbs = resolve(request.root);
	const match =
		request.include !== undefined || request.exclude?.length
			? picomatch(request.include ?? ["**"], { ignore: request.exclude ?? [], dot: true })
			: undefined;
	const seen = new Set<string>();
	const all: DiscoveredFile[] = [];
	const uncached: DiscoveredFile[] = [];

	const addFile = (abs: string, isSource: boolean) => {
		const stat = statSync(abs, { throwIfNoEntry: false });
		if (!stat?.isFile()) return;
		const rel = toPosix(relative(rootAbs, abs));
		if (seen.has(rel)) return;
		seen.add(rel);
		const buf = readFileSync(abs);
		const hash = createHash("sha256").update(buf).digest("hex");
		const irOut = join(cacheDir, `${hash}.json`);
		const item: DiscoveredFile = {
			rel,
			path: abs,
			hash,
			irOut,
			size: buf.byteLength,
			isSource,
		};
		all.push(item);
		if (isSource && (!match || match(rel)) && !existsSync(irOut)) {
			uncached.push(item);
		}
	};

	const visit = (abs: string) => {
		const stat = statSync(abs, { throwIfNoEntry: false });
		if (!stat) return;
		if (stat.isDirectory()) {
			for (const entry of readdirSync(abs, { withFileTypes: true })) {
				if (entry.name === ".luaurc" || entry.name.endsWith(".project.json")) {
					addFile(join(abs, entry.name), false);
				} else if (!entry.name.startsWith(".")) {
					visit(join(abs, entry.name));
				}
			}
			return;
		}
		if (!stat.isFile()) return;
		if (/\.(?:server|client)\.luau?$/.test(abs)) return;
		if (/\.luau?$/.test(abs)) addFile(abs, true);
	};

	// Include root config files (.luaurc, default.project.json, explicit projectFile) in fingerprint.
	for (const cfg of [".luaurc", "default.project.json"]) {
		addFile(join(rootAbs, cfg), false);
	}
	if (request.projectFile) {
		addFile(resolve(rootAbs, request.projectFile), false);
	}
	for (const entry of request.entries) {
		visit(resolve(rootAbs, entry));
	}

	all.sort((a, b) => compareCodePoints(a.rel, b.rel));
	const h = createHash("sha256");
	h.update(extractorFingerprint());
	h.update("\0");
	h.update(
		JSON.stringify({
			entries: request.entries,
			entryNames: request.entryNames ?? null,
			include: request.include ?? null,
			exclude: request.exclude ?? null,
			projectFile: request.projectFile ?? null,
			aliases: request.aliases ?? null,
			includePrivate: Boolean(request.includePrivate),
			reportUndocumented: Boolean(request.reportUndocumented),
			pretty: Boolean(request.pretty),
		}),
	);
	for (const f of all) h.update(`\n${f.rel}\0${f.hash}`);
	return { all, uncached, projectHash: h.digest("hex") };
}

/** Pre-populates per-file ModuleIRs in parallel using LPT size-balanced shards. */
async function populateIrCache(
	lute: Lute,
	entry: string,
	request: ExtractRequest,
	uncached: DiscoveredFile[],
	timeout: number,
): Promise<void> {
	if (uncached.length < PARALLEL_THRESHOLD || !request.cacheDir) return;

	const workerCount = Math.min(
		MAX_WORKERS,
		Math.max(1, availableParallelism()),
		Math.ceil(uncached.length / 2),
	);
	if (workerCount <= 1) return;

	// Longest Processing Time first: assign largest files to the least-loaded worker.
	uncached.sort((a, b) => b.size - a.size || compareCodePoints(a.path, b.path));
	const buckets = Array.from({ length: workerCount }, () => ({
		bytes: 0,
		files: [] as Array<{ path: string; hash: string; irOut: string }>,
	}));
	for (const file of uncached) {
		let best = buckets[0]!;
		for (const bucket of buckets) {
			if (bucket.bytes < best.bytes) best = bucket;
		}
		best.bytes += file.size;
		best.files.push({ path: file.path, hash: file.hash, irOut: file.irOut });
	}

	mkdirSync(request.cacheDir, { recursive: true });
	const runId = `${process.pid}-${randomUUID().slice(0, 8)}`;
	const manifestPaths: string[] = [];
	try {
		const active = buckets.filter((b) => b.files.length > 0);
		await Promise.all(
			active.map(async (bucket, idx) => {
				const manifestPath = join(request.cacheDir!, `.manifest-${runId}-${idx}.json`);
				manifestPaths.push(manifestPath);
				writeFileSync(
					manifestPath,
					JSON.stringify({
						root: resolve(request.root),
						cacheDir: request.cacheDir,
						projectFile: request.projectFile,
						entryNames: request.entryNames ?? {},
						aliases: request.aliases ?? {},
						files: bucket.files,
					}),
				);
				await spawnLute(
					lute,
					["run", entry, "--", "--worker-manifest", manifestPath],
					timeout,
				);
			}),
		);
	} finally {
		for (const manifestPath of manifestPaths) {
			try {
				rmSync(manifestPath, { force: true });
			} catch {
				// Best-effort cleanup of temp worker manifests.
			}
		}
	}
}

export async function extractorJson(request: ExtractRequest): Promise<string> {
	const entry = extractorEntry();
	const args = ["run", entry, "--", "--root", request.root];
	for (const e of request.entries) args.push("--entry", e);
	const entryNames = Object.entries(request.entryNames ?? {}).sort(([a], [b]) =>
		compareCodePoints(a, b),
	);
	for (const [entryPath, name] of entryNames) {
		args.push("--entry-name", `${entryPath}=${name}`);
	}
	for (const g of request.include ?? []) args.push("--include", g);
	for (const g of request.exclude ?? []) args.push("--exclude", g);
	if (request.projectFile) args.push("--project-file", request.projectFile);
	const aliases = Object.entries(request.aliases ?? {}).sort(([a], [b]) =>
		compareCodePoints(a, b),
	);
	for (const [name, { url }] of aliases) {
		args.push("--alias", url === undefined ? name : `${name}=${url}`);
	}
	if (request.includePrivate) args.push("--include-private");
	if (request.reportUndocumented) args.push("--report-undocumented");
	if (request.cacheDir) args.push("--cache-dir", request.cacheDir);
	if (request.pretty) args.push("--pretty");

	const timeout = request.timeoutMs ?? 300_000;
	const discovered = discoverProjectFiles(request);
	const modelCachePath =
		request.cacheDir && discovered.projectHash
			? join(request.cacheDir, `docmodel-${discovered.projectHash.slice(0, 24)}.json`)
			: undefined;
	if (modelCachePath && existsSync(modelCachePath)) {
		try {
			return readFileSync(modelCachePath, "utf8");
		} catch {
			// Cache read error: fall through to fresh extraction.
		}
	}

	const lute = await resolveLute();
	await populateIrCache(lute, entry, request, discovered.uncached, timeout);
	const outcome = await spawnLute(lute, args, timeout);
	if (outcome.error === null) {
		if (modelCachePath) {
			try {
				mkdirSync(request.cacheDir!, { recursive: true });
				writeFileSync(modelCachePath, outcome.stdout);
			} catch {
				// Best-effort project cache write.
			}
		}
		return outcome.stdout;
	}
	throw formatSpawnError(outcome, timeout, lute.hint);
}

export async function runExtractor(request: ExtractRequest): Promise<DocModel> {
	return parseDocModel(await extractorJson(request));
}
