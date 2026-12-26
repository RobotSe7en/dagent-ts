import { z } from "zod";
import {
	DEFAULT_MAX_READ_BYTES,
	DEFAULT_READ_LIMIT,
} from "../environment/index.js";
import { DagentError, MAX_SINGLE_MEDIA_BLOB_BYTES } from "../protocol/index.js";
import { defineTool, type Tool, type ToolResultOutput } from "./types.js";

function output(text: string, isError = false): ToolResultOutput {
	return { content: [{ type: "text", text }], isError };
}
const path = z.string().min(1);
const positive = z.number().int().min(1);
const maxResults = positive.optional();
export function createWorkspaceTools({
	readOnly = false,
	allowExec = true,
}: {
	readOnly?: boolean;
	allowExec?: boolean;
} = {}): readonly Tool[] {
	const tools: Tool[] = [
		defineTool({
			name: "read_file",
			description: "Read text starting at a 1-based line offset.",
			parallelSafe: true,
			schema: z.object({
				path,
				offset: positive.optional(),
				limit: positive.optional(),
			}),
			async execute(
				{ path, offset, limit = DEFAULT_READ_LIMIT },
				{ env, signal },
			) {
				const { content, ...metadata } = await env.readFile(path, {
					offset,
					limit,
					signal,
				});
				return {
					...output(content),
					metadata,
					...(metadata.truncated && metadata.nextOffset !== undefined
						? { cursor: { offset: metadata.nextOffset, limit } }
						: {}),
				};
			},
		}),
		defineTool({
			name: "glob",
			description: "List matching workspace paths.",
			parallelSafe: true,
			schema: z.object({
				pattern: z.string().min(1),
				cwd: path.optional(),
				maxResults,
			}),
			async execute({ pattern, ...options }, { env, signal }) {
				return output(
					JSON.stringify(await env.glob(pattern, { ...options, signal })),
				);
			},
		}),
		defineTool({
			name: "grep",
			description: "Find matching lines in files.",
			parallelSafe: true,
			schema: z.object({
				query: z.string().min(1),
				path: path.optional(),
				glob: z.string().optional(),
				isRegex: z.boolean().optional(),
				caseSensitive: z.boolean().optional(),
				maxResults,
			}),
			async execute({ query, ...options }, { env, signal }) {
				return output(
					JSON.stringify(await env.grep(query, { ...options, signal })),
				);
			},
		}),
		defineTool({
			name: "read_image",
			description: "Load an image from the workspace.",
			parallelSafe: true,
			schema: z.object({ path }),
			async execute({ path }, { env, signal, media }) {
				if (!media)
					throw new DagentError("MEDIA_ERROR", "Media service required");
				const { data } = await env.readFileBytes(path, {
					maxBytes: MAX_SINGLE_MEDIA_BLOB_BYTES,
					signal,
				});
				const image = await media.register(data);
				const size =
					image.width && image.height ? `, ${image.width}x${image.height}` : "";
				return {
					content: [
						{
							type: "text",
							text: `Image loaded from ${path} (${image.mimeType}${size})`,
						},
						image,
					],
				};
			},
		}),
	];
	if (readOnly) return tools;
	tools.push(
		defineTool({
			name: "write_file",
			description: "Create or replace a UTF-8 file.",
			parallelSafe: false,
			needsApproval: false,
			schema: z.object({ path, content: z.string() }),
			async execute({ path, content }, { env, signal }) {
				return output(
					JSON.stringify(await env.writeFile(path, content, { signal })),
				);
			},
		}),
		defineTool({
			name: "edit_file",
			description:
				"Replace an exact string if the expected match count agrees.",
			parallelSafe: false,
			schema: z.object({
				path,
				oldText: z.string().min(1),
				newText: z.string(),
				expectedReplacements: positive.default(1),
			}),
			async execute(
				{ path, oldText, newText, expectedReplacements },
				{ env, signal },
			) {
				const { data } = await env.readFileBytes(path, {
					maxBytes: DEFAULT_MAX_READ_BYTES,
					signal,
				});
				if (data.includes(0)) return output("Cannot edit a binary file", true);
				let content: string;
				try {
					content = new TextDecoder("utf-8", {
						fatal: true,
						ignoreBOM: true,
					}).decode(data);
				} catch {
					return output("Invalid UTF-8 file", true);
				}
				let count = 0;
				for (
					let i = content.indexOf(oldText);
					i >= 0;
					i = content.indexOf(oldText, i + oldText.length)
				)
					count++;
				if (count !== expectedReplacements)
					return output(
						`Expected ${expectedReplacements} matches, found ${count}`,
						true,
					);
				const result = await env.writeFile(
					path,
					content.replaceAll(oldText, () => newText),
					{ signal },
				);
				return output(JSON.stringify({ ...result, replacements: count }));
			},
		}),
	);
	if (allowExec)
		tools.push(
			defineTool({
				name: "exec",
				description: "Execute a workspace shell command.",
				parallelSafe: false,
				schema: z.object({
					command: z.string().min(1),
					cwd: path.optional(),
					timeoutMs: positive.optional(),
					maxOutputBytes: positive.optional(),
				}),
				async execute({ command, ...options }, { env, signal }) {
					const result = await env.exec(command, { ...options, signal });
					return output(
						JSON.stringify(result),
						result.exitCode !== 0 || result.timedOut,
					);
				},
			}),
		);
	return tools;
}
