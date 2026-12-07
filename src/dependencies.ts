/**
 * Loads published doc models for `[source] aliases` entries that set `model`,
 * either from a local path or fetched by URL (capped at 32 MB and cached per user).
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { compareCodePoints, errorMessage, type LuauDocsConfig } from "./config";
import { parseDocModel, type DocModel } from "./docmodel";
import { cacheHome } from "./lute";

export interface LoadedDependency {
	alias: string;
	url: string;
	model: DocModel;
}

export interface LoadedDependencies {
	loaded: LoadedDependency[];
	warnings: string[];
}

const MAX_MODEL_BYTES = 32 * 1024 * 1024;
const fetched = new Map<string, Promise<DocModel>>();

export async function loadDependencies(
	config: LuauDocsConfig,
	root: string,
): Promise<LoadedDependencies> {
	const loaded: LoadedDependency[] = [];
	const warnings: string[] = [];
	const specs = Object.entries(config.source.aliases).sort(([a], [b]) => compareCodePoints(a, b));
	const outcomes = await Promise.all(
		specs.map(async ([alias, { url, model }]) => {
			if (model === undefined || url === undefined) return undefined;
			try {
				const loadedModel = /^https?:\/\//i.test(model)
					? await fetchCached(model)
					: parseDocModel(readFileSync(resolve(root, model), "utf8"));
				return { loaded: { alias, url, model: loadedModel } };
			} catch (error) {
				return {
					warning: `[source] aliases.${alias}: could not load its doc model from ${model} (${errorMessage(error)}); types reached through @${alias} link to their module pages under ${url} instead of their exact entries`,
				};
			}
		}),
	);
	for (const outcome of outcomes) {
		if (outcome?.loaded) loaded.push(outcome.loaded);
		else if (outcome?.warning) warnings.push(outcome.warning);
	}
	return { loaded, warnings };
}

function fetchCached(url: string): Promise<DocModel> {
	const existing = fetched.get(url);
	if (existing !== undefined) return existing;
	const pending = fetchModel(url).then(
		({ model, live }) => {
			if (!live) fetched.delete(url);
			return model;
		},
		(error) => {
			fetched.delete(url);
			throw error;
		},
	);
	fetched.set(url, pending);
	return pending;
}

async function readBoundedText(response: Response): Promise<string> {
	const contentLength = Number(response.headers.get("content-length"));
	if (Number.isFinite(contentLength) && contentLength > MAX_MODEL_BYTES) {
		throw new Error("doc model exceeded 32 MB size limit");
	}
	if (!response.body) {
		const text = await response.text();
		if (Buffer.byteLength(text) > MAX_MODEL_BYTES) {
			throw new Error("doc model exceeded 32 MB size limit");
		}
		return text;
	}
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > MAX_MODEL_BYTES) {
				await reader.cancel();
				throw new Error("doc model exceeded 32 MB size limit");
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	return Buffer.concat(chunks, total).toString("utf8");
}

async function fetchModel(url: string): Promise<{ model: DocModel; live: boolean }> {
	const dir = join(cacheHome(), "luaudocs", "models");
	const cacheFile = join(dir, `${createHash("sha256").update(url).digest("hex")}.json`);
	try {
		const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		const text = await readBoundedText(response);
		const model = parseDocModel(text);
		const tempFile = `${cacheFile}.${randomUUID().slice(0, 8)}.tmp`;
		try {
			mkdirSync(dir, { recursive: true });
			writeFileSync(tempFile, text);
			renameSync(tempFile, cacheFile);
		} catch {
			try {
				rmSync(tempFile, { force: true });
			} catch {
				// Best-effort cleanup on unwritable cache dirs.
			}
		}
		return { model, live: true };
	} catch (error) {
		if (existsSync(cacheFile)) {
			try {
				return { model: parseDocModel(readFileSync(cacheFile, "utf8")), live: false };
			} catch {
				try {
					rmSync(cacheFile, { force: true });
				} catch {
					// Ignore removal errors on read-only filesystems.
				}
			}
		}
		throw error;
	}
}
