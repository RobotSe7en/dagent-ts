import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { DagentError } from "../protocol/index.js";

export function toPosixRelative(rootReal: string, targetReal: string) {
	return path.relative(rootReal, targetReal).split(path.sep).join("/");
}
export function isPathInside(rootReal: string, candidateReal: string) {
	const rel = path.relative(rootReal, candidateReal);
	return (
		rel === "" ||
		(rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
	);
}
export async function canonicalizeSafePath(
	rootReal: string,
	targetInput: string,
	{ allowMissing }: { allowMissing: boolean },
) {
	if (targetInput.includes("\0"))
		throw new DagentError("BOUNDARY_VIOLATION", "Invalid path");
	const target = path.resolve(rootReal, targetInput);
	if (!isPathInside(rootReal, target))
		throw new DagentError("BOUNDARY_VIOLATION", "Path outside workspace");
	let candidate = target;
	while (true) {
		try {
			await lstat(candidate);
		} catch (cause) {
			const code = (cause as NodeJS.ErrnoException).code;
			const parent = path.dirname(candidate);
			if (code === "ENOENT" && allowMissing && candidate !== parent) {
				candidate = parent;
				continue;
			}
			throw new DagentError(
				code === "ENOENT" || code === "ENOTDIR"
					? "INVALID_ARGUMENT"
					: "BOUNDARY_VIOLATION",
				"Cannot access workspace path",
				{ cause },
			);
		}
		// A failed resolution here can be a dangling link. Never climb past it.
		const resolved = await realpath(candidate).catch((cause) => {
			throw new DagentError(
				"BOUNDARY_VIOLATION",
				"Unresolvable workspace path",
				{ cause },
			);
		});
		if (!isPathInside(rootReal, resolved))
			throw new DagentError("BOUNDARY_VIOLATION", "Path outside workspace");
		return path.join(resolved, path.relative(candidate, target));
	}
}
const dangerous = [
	/\brm\s+(?:-[^\s]+\s+)*["']*\/+\**["']*(?:\s|$|[;&|])/i,
	/\b(?:mkfs(?:\.\w+)?|shutdown|reboot|halt|poweroff)\b/i,
	/\bdd\b[^;&|\n]*\bof\s*=\s*["']*\/dev\//i,
	/:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&/,
	/\b(?:LD_PRELOAD|DYLD_INSERT_LIBRARIES)\s*=/,
];
export function assertCommandAllowed(
	command: string,
	blockedPatterns: readonly RegExp[] = [],
) {
	if (!command.trim() || command.includes("\0"))
		throw new DagentError("INVALID_ARGUMENT", "Empty or invalid command");
	if (
		dangerous.some((p) => p.test(command)) ||
		blockedPatterns.some((pattern) => {
			pattern.lastIndex = 0;
			return pattern.test(command);
		})
	)
		throw new DagentError("PERMISSION_DENIED", "Command blocked");
}
export function sanitizeEnv(
	baseEnv: NodeJS.ProcessEnv,
	overrides?: Readonly<Record<string, string>>,
) {
	const safe = Object.entries(baseEnv).filter(
		([key]) =>
			!/key|secret|token|password|passwd|credential|auth|cookie|private/i.test(
				key,
			),
	);
	return { ...Object.fromEntries(safe), ...overrides };
}
