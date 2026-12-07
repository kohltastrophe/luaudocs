/**
 * Owns the pinned Lute binary: platform asset table, per-user cache directory,
 * checksum verification, atomic installation, and single-entry zip unpacking.
 */
import { createHash, randomUUID } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import pc from "picocolors";
import { errorMessage } from "./config";

export const LUTE_VERSION = "1.0.0";

const ASSETS: Record<string, { zip: string; sha256: string }> = {
	"linux-x64": {
		zip: "lute-linux-x86_64.zip",
		sha256: "de7a6dab06b21df572c49257ec24a4cf1ecd54fb854de856aa377a1188255c95",
	},
	"linux-arm64": {
		zip: "lute-linux-aarch64.zip",
		sha256: "78638a2013f38e365b31272b60853eb74dc0e0e425a71d806c4930ebd004b318",
	},
	"darwin-arm64": {
		zip: "lute-macos-aarch64.zip",
		sha256: "6d120b5d2804e62ab2453565e755d022bd6902307cabcd0fedb4cdcbd4251e84",
	},
	"win32-x64": {
		zip: "lute-windows-x86_64.zip",
		sha256: "4f5de7cb1844d0df4e5796ad08d485ce7b6c35f7ba8d54046c7e7a12e7c28d92",
	},
};

export interface Lute {
	command: string;
	hint: string;
}

const OVERRIDE = "LUAUDOCS_LUTE";
const inFlightInstalls = new Map<string, Promise<string>>();

export function cacheHome(): string {
	if (process.platform === "win32") {
		return process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
	}
	if (process.platform === "darwin") return join(homedir(), "Library", "Caches");
	return process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
}

const installDir = () => join(cacheHome(), "luaudocs", "lute", LUTE_VERSION);
const binaryName = () => (process.platform === "win32" ? "lute.exe" : "lute");

export async function resolveLute(): Promise<Lute> {
	const override = process.env[OVERRIDE];
	if (override) {
		if (!existsSync(override)) {
			throw new Error(`${OVERRIDE} is set to ${override}, which does not exist`);
		}
		if (statSync(override).isDirectory()) {
			throw new Error(
				`${OVERRIDE} is set to ${override}, which is a directory (point it at the lute binary)`,
			);
		}
		return {
			command: override,
			hint: `could not run the Lute ${OVERRIDE} points at (${override}).`,
		};
	}

	const asset = ASSETS[`${process.platform}-${process.arch}`];
	if (asset === undefined) {
		return {
			command: "lute",
			hint: [
				"could not run `lute`.",
				`luaudocs installs Lute ${LUTE_VERSION} itself, but there is no prebuilt binary for ${process.platform}-${process.arch}.`,
				"Build Lute from source (https://github.com/luau-lang/lute), then put it on your PATH",
				`or point ${OVERRIDE} at it.`,
			].join("\n"),
		};
	}

	const binary = join(installDir(), binaryName());
	if (!existsSync(binary)) await install(asset);
	return {
		command: binary,
		hint: [
			`could not run the Lute luaudocs installed (${binary}).`,
			"Delete that directory to force a fresh download, or point",
			`${OVERRIDE} at a Lute of your own.`,
		].join("\n"),
	};
}

function install(asset: { zip: string; sha256: string }): Promise<string> {
	const target = installDir();
	let pending = inFlightInstalls.get(target);
	if (pending === undefined) {
		pending = performInstall(asset, target).finally(() => inFlightInstalls.delete(target));
		inFlightInstalls.set(target, pending);
	}
	return pending;
}

async function performInstall(
	asset: { zip: string; sha256: string },
	target: string,
): Promise<string> {
	const url = `https://github.com/luau-lang/lute/releases/download/v${LUTE_VERSION}/${asset.zip}`;
	console.error(pc.cyan(`installing Lute ${LUTE_VERSION} (${asset.zip}) into ${target}`));
	let zip: Buffer;
	try {
		const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
		if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
		zip = Buffer.from(await response.arrayBuffer());
	} catch (error) {
		throw new Error(
			[
				`could not download Lute ${LUTE_VERSION} from ${url}`,
				`  ${errorMessage(error)}`,
				`If this machine has no network access, install Lute yourself and point ${OVERRIDE} at it.`,
			].join("\n"),
		);
	}
	verifyChecksum(zip, asset);

	const binaryFile = binaryName();
	const staging = `${target}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
	rmSync(staging, { recursive: true, force: true });
	mkdirSync(staging, { recursive: true });
	try {
		const staged = join(staging, binaryFile);
		writeFileSync(staged, unzipSingleFile(zip));
		chmodSync(staged, 0o755);
		commitInstall(staging, target, binaryFile);
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
	return join(target, binaryFile);
}

/** Atomically renames `staging` to `target`, converging cleanly under concurrent installs. */
export function commitInstall(staging: string, target: string, binaryFile: string): void {
	const binary = join(target, binaryFile);
	try {
		renameSync(staging, target);
		return;
	} catch (error) {
		if (existsSync(binary)) return;
		if (!existsSync(target)) throw error;
	}
	const dead = `${target}.dead.${randomUUID().slice(0, 8)}`;
	let movedAside = false;
	try {
		renameSync(target, dead);
		movedAside = true;
	} catch (error) {
		if (existsSync(binary)) return;
		if (existsSync(target)) throw error;
	}
	try {
		renameSync(staging, target);
	} catch (error) {
		if (!existsSync(binary)) throw error;
	} finally {
		if (movedAside) rmSync(dead, { recursive: true, force: true });
	}
}

export function verifyChecksum(zip: Buffer, asset: { zip: string; sha256: string }): void {
	const digest = createHash("sha256").update(zip).digest("hex");
	if (digest !== asset.sha256) {
		throw new Error(
			`checksum mismatch for ${asset.zip}: expected ${asset.sha256}, got ${digest}`,
		);
	}
}

const EOCD_MAGIC = Buffer.from([0x50, 0x4b, 0x05, 0x06]);

/** Extracts the single binary entry from a Lute release `.zip` archive with full bounds checks. */
export function unzipSingleFile(zip: Buffer): Buffer {
	const eocd = zip.lastIndexOf(EOCD_MAGIC);
	if (eocd === -1 || eocd + 22 > zip.length) throw new Error("not a zip archive");
	const entries = zip.readUInt16LE(eocd + 10);
	if (entries !== 1) throw new Error(`expected 1 file in the Lute archive, found ${entries}`);

	const central = zip.readUInt32LE(eocd + 16);
	if (central + 46 > zip.length || zip.readUInt32LE(central) !== 0x02014b50) {
		throw new Error("corrupt zip central directory header");
	}
	const method = zip.readUInt16LE(central + 10);
	const compressedSize = zip.readUInt32LE(central + 20);
	const uncompressedSize = zip.readUInt32LE(central + 24);
	const local = zip.readUInt32LE(central + 42);
	if (local + 30 > zip.length || zip.readUInt32LE(local) !== 0x04034b50) {
		throw new Error("corrupt zip local file header");
	}
	const dataStart = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
	if (dataStart > zip.length || dataStart + compressedSize > zip.length) {
		throw new Error("corrupt zip entry payload bounds");
	}
	if (method !== 0 && method !== 8) {
		throw new Error(`unsupported zip compression method ${method}`);
	}
	const body = zip.subarray(dataStart, dataStart + compressedSize);
	const file = method === 0 ? body : inflateRawSync(body);
	if (file.length !== uncompressedSize) {
		throw new Error(
			`Lute archive unpacked to ${file.length} bytes, expected ${uncompressedSize}`,
		);
	}
	return file;
}
