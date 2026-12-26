import {
	DagentError,
	type InterruptResolution,
	type PendingBatchState,
	parseInterruptResolution,
	type ToolCall,
	type UiAnswer,
	type UiPrompt,
	validateUiAnswer,
} from "../protocol/index.js";
import type { Tool, ToolUiSpec } from "../tools/index.js";

export interface ApprovalDecision {
	readonly requiresApproval: boolean;
	readonly reason?: string;
}
export interface ApprovalPolicy {
	/** Return true to require approval. The parsed input is shared with the tool. */
	evaluate(context: {
		readonly tool: Tool;
		readonly input: unknown;
		readonly toolCall: ToolCall;
		readonly runId: string;
		readonly turn: number;
		readonly signal: AbortSignal;
	}): boolean | ApprovalDecision | Promise<boolean | ApprovalDecision>;
}

type Decision =
	| Extract<InterruptResolution, { kind: "approval" }>
	| {
			readonly kind: "ui";
			readonly prompt: UiPrompt;
			readonly answer: UiAnswer;
			readonly spec: ToolUiSpec;
	  };

export interface BatchResume {
	readonly batch: PendingBatchState;
	readonly decisions: ReadonlyMap<string, Decision>;
}

/** Match external request IDs once, before exposing any decision to the dispatcher. */
export function prepareResume(
	batch: PendingBatchState | undefined,
	resolutions: readonly InterruptResolution[] | undefined,
	tools: ReadonlyMap<string, Tool>,
): BatchResume | undefined {
	if (!batch && resolutions === undefined) return;
	if (
		!batch ||
		!Array.isArray(resolutions) ||
		resolutions.length !== batch.pendingInterrupts.length
	)
		throw new DagentError(
			"INVALID_ARGUMENT",
			"Expected one resolution per interrupt",
		);

	const byId = new Map<string, InterruptResolution>();
	for (const raw of resolutions) {
		const resolution = parseInterruptResolution(raw);
		if (byId.has(resolution.id))
			throw new DagentError(
				"INVALID_ARGUMENT",
				"Duplicate interrupt resolution",
			);
		byId.set(resolution.id, resolution);
	}
	const decisions = new Map<string, Decision>();
	for (const request of batch.pendingInterrupts) {
		const ref = request.kind === "approval" ? request.approval : request;
		const tool = tools.get(ref.toolName);
		if (!tool)
			throw new DagentError(
				"TOOL_NOT_FOUND",
				`Unavailable tool ${ref.toolName}`,
			);
		const resolution = byId.get(
			request.kind === "approval" ? request.approval.id : request.prompt.id,
		);
		if (request.kind === "approval" && resolution?.kind === "approval") {
			decisions.set(ref.toolCallId, resolution);
		} else if (
			request.kind === "ui" &&
			resolution?.kind === "ui" &&
			tool.uiSpec
		) {
			decisions.set(ref.toolCallId, {
				kind: "ui",
				spec: tool.uiSpec,
				prompt: request.prompt,
				answer: validateUiAnswer(request.prompt, resolution.answer),
			});
		} else {
			throw new DagentError(
				"INVALID_ARGUMENT",
				"Mismatched interrupt resolution",
			);
		}
	}
	return { batch, decisions };
}
