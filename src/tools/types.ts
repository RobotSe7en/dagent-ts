import { z } from "zod";
import type { ExecutionEnvironment } from "../environment/index.js";
import {
	DagentError,
	type ImagePart,
	type MediaService,
	type ResultCursor,
	type TextPart,
	type UiAnswer,
	type UiPrompt,
} from "../protocol/index.js";

export const TOOL_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
export function assertValidToolName(name: string) {
	if (typeof name !== "string" || !TOOL_NAME_PATTERN.test(name))
		throw new DagentError("INVALID_ARGUMENT", "Invalid tool name");
}
export type BivariantCallback<TInput, TResult> = {
	bivarianceHack(input: TInput): TResult;
}["bivarianceHack"];
export interface UiChannel {
	prompt(request: UiPrompt, signal?: AbortSignal): Promise<UiAnswer>;
}
export interface ToolExecutionContext {
	readonly env: ExecutionEnvironment;
	readonly signal: AbortSignal;
	readonly toolCallId: string;
	readonly media?: MediaService;
	readonly ui?: UiChannel;
}
export interface ToolResultOutput {
	readonly content: readonly (TextPart | ImagePart)[];
	readonly isError?: boolean;
	readonly metadata?: Readonly<Record<string, unknown>>;
	readonly cursor?: ResultCursor;
}
/** Declarative UI calls can suspend before execution and finish from an answer alone. */
export interface ToolUiSpec<TInput = unknown> {
	readonly buildPrompt: BivariantCallback<
		{ readonly input: TInput; readonly id: string },
		UiPrompt
	>;
	readonly formatAnswer: (
		prompt: UiPrompt,
		answer: UiAnswer,
	) => ToolResultOutput;
}
export interface Tool<TInput = unknown> {
	readonly name: string;
	readonly description: string;
	readonly inputSchema: Readonly<Record<string, unknown>>;
	readonly parallelSafe: boolean;
	readonly needsApproval?: boolean | BivariantCallback<TInput, boolean>;
	readonly uiSpec?: ToolUiSpec<TInput>;
	parseArgs(rawJson: string): TInput;
	execute(input: TInput, ctx: ToolExecutionContext): Promise<ToolResultOutput>;
}
export interface ToolProvider {
	readonly id: string;
	loadTools(): Promise<readonly Tool[]>;
	dispose?(): Promise<void>;
}
export interface ToolSpec<T>
	extends Pick<
		Tool<T>,
		"name" | "description" | "execute" | "needsApproval" | "uiSpec"
	> {
	readonly schema: z.ZodType<T>;
	readonly parallelSafe?: boolean;
}
export function defineTool<T>(spec: ToolSpec<T>): Tool<T> {
	assertValidToolName(spec.name);
	const { $schema, ...inputSchema } = z.toJSONSchema(spec.schema, {
		io: "input",
		target: "draft-07",
		unrepresentable: "any",
	});
	if (inputSchema.type !== "object")
		throw new DagentError(
			"INVALID_ARGUMENT",
			"Tool schema must describe an object",
		);
	return {
		name: spec.name,
		description: spec.description,
		inputSchema,
		parallelSafe: spec.parallelSafe ?? false,
		needsApproval: spec.needsApproval,
		uiSpec: spec.uiSpec,
		execute: spec.execute,
		parseArgs(rawJson) {
			try {
				const parsed = spec.schema.safeParse(JSON.parse(rawJson));
				if (!parsed.success) throw parsed.error;
				return parsed.data;
			} catch (cause) {
				throw new DagentError(
					"INVALID_ARGUMENT",
					`Invalid arguments for ${spec.name}`,
					{ cause },
				);
			}
		},
	};
}
