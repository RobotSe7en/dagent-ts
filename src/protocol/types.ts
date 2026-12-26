import type { DagentError } from "./errors.js";
export interface TextPart {
	readonly type: "text";
	readonly text: string;
}
export interface ImagePart {
	readonly type: "image";
	readonly mediaId: string;
	readonly mimeType: string;
	readonly width?: number;
	readonly height?: number;
	readonly byteSize?: number;
	readonly sha256?: string;
}
export interface ToolCall {
	readonly id: string;
	readonly name: string;
	readonly argumentsJson: string;
}
export interface ReasoningBlock {
	readonly type: "reasoning";
	readonly text: string;
	readonly encrypted?: boolean;
	readonly id?: string;
	readonly encryptedContent?: string;
}
export interface UserMessage {
	readonly role: "user";
	readonly content: readonly (TextPart | ImagePart)[];
}
export interface AssistantMessage {
	readonly role: "assistant";
	readonly content: readonly (TextPart | ReasoningBlock)[];
	readonly toolCalls?: readonly ToolCall[];
}
export interface ToolResultMessage {
	readonly role: "tool";
	readonly toolCallId: string;
	readonly toolName: string;
	readonly content: readonly (TextPart | ImagePart)[];
	readonly isError?: boolean;
	readonly cursor?: ResultCursor;
}
export interface ConversationState {
	readonly messages: readonly Message[];
	readonly summary?: string;
}
export interface MediaBlob {
	readonly mediaId: string;
	readonly mimeType: string;
	readonly dataBase64: string;
	readonly width?: number;
	readonly height?: number;
}
export interface ResultCursor {
	readonly offset: number;
	readonly limit: number;
}
export interface TokenUsage {
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly totalTokens: number;
	readonly cachedInputTokens?: number;
	readonly cacheCreationInputTokens?: number;
	readonly reasoningTokens?: number;
}
export interface ApprovalRequest {
	readonly id: string;
	readonly toolCallId: string;
	readonly toolName: string;
	readonly argumentsJson: string;
	readonly reason?: string;
}
export interface PendingBatchState {
	readonly turn: number;
	readonly assistantMessage: AssistantMessage;
	readonly completedResults: readonly ToolResultMessage[];
	readonly pendingInterrupts: readonly InterruptRequest[];
}
export interface RunCheckpoint {
	readonly schemaVersion: 1;
	readonly runId: string;
	readonly turn: number;
	readonly conversation: ConversationState;
	readonly usage: TokenUsage;
	readonly pendingBatch?: PendingBatchState;
	readonly mediaBlobs?: readonly MediaBlob[];
}
export interface ChangeBatch {
	readonly runId: string;
	readonly turn: number;
	readonly appendedMessages: readonly Message[];
	readonly compactedMessageCount?: number;
	readonly summary?: string;
	readonly usageDelta?: TokenUsage;
	readonly checkpoint?: RunCheckpoint;
}
export interface MediaService {
	register(data: Uint8Array, mimeType?: string): Promise<ImagePart>;
	getBytes(
		mediaId: string,
	): Promise<
		{ readonly data: Uint8Array; readonly mimeType: string } | undefined
	>;
	toDataUrl(mediaId: string): Promise<string>;
	has(mediaId: string): boolean;
	exportBlobs?(
		mediaIds: readonly string[],
		maxTotalBytes?: number,
	): Promise<readonly MediaBlob[]>;
	importBlobs?(blobs: readonly MediaBlob[]): Promise<void>;
	clear?(): void;
}
export type UiPrompt =
	| {
			readonly id: string;
			readonly kind: "confirm";
			readonly title: string;
			readonly message: string;
			readonly defaultValue?: boolean;
	  }
	| {
			readonly id: string;
			readonly kind: "text";
			readonly title: string;
			readonly message: string;
			readonly defaultValue?: string;
			readonly placeholder?: string;
	  }
	| {
			readonly id: string;
			readonly kind: "select";
			readonly title: string;
			readonly message: string;
			readonly options: readonly {
				readonly value: string;
				readonly label: string;
				readonly description?: string;
			}[];
			readonly multiple?: boolean;
	  };
export type RunOutcome =
	| {
			readonly status: "completed";
			readonly runId: string;
			readonly text: string;
			readonly conversation: ConversationState;
			readonly usage: TokenUsage;
			readonly turns: number;
	  }
	| {
			readonly status: "paused";
			readonly runId: string;
			readonly interrupts: readonly InterruptRequest[];
			readonly checkpoint: RunCheckpoint;
	  }
	| {
			readonly status: "aborted";
			readonly runId: string;
			readonly conversation: ConversationState;
			readonly usage: TokenUsage;
			readonly turns: number;
			readonly reason?: string;
	  }
	| {
			readonly status: "failed";
			readonly runId: string;
			readonly error: DagentError;
			readonly conversation?: ConversationState;
			readonly usage: TokenUsage;
			readonly turns: number;
	  };

export type Message = UserMessage | AssistantMessage | ToolResultMessage;
export type UiAnswer = { readonly cancelled?: boolean } & (
	| { readonly kind: "confirm"; readonly value: boolean }
	| { readonly kind: "text"; readonly value: string }
	| { readonly kind: "select"; readonly value: string | readonly string[] }
);
export type InterruptRequest =
	| { readonly kind: "approval"; readonly approval: ApprovalRequest }
	| {
			readonly kind: "ui";
			readonly toolCallId: string;
			readonly toolName: string;
			readonly prompt: UiPrompt;
	  };
export type InterruptResolution =
	| {
			readonly kind: "approval";
			readonly id: string;
			readonly approved: boolean;
			readonly reason?: string;
	  }
	| { readonly kind: "ui"; readonly id: string; readonly answer: UiAnswer };

interface EventBase {
	readonly runId: string;
	readonly timestamp: number;
}
interface TurnEvent extends EventBase {
	readonly turn: number;
}
interface ToolEvent extends TurnEvent {
	readonly toolCallId: string;
	readonly toolName: string;
}
type TerminalEvent<S extends RunOutcome["status"]> = EventBase & {
	readonly type: `run.${S}`;
	readonly outcome: Extract<RunOutcome, { status: S }>;
};
export type RunEvent =
	| (EventBase & { readonly type: "run.started" })
	| (TurnEvent & { readonly type: "turn.started" })
	| (TurnEvent & { readonly type: "model.delta"; readonly delta: string })
	| (TurnEvent & {
			readonly type: "model.reasoning_delta";
			readonly delta: string;
	  })
	| (TurnEvent & {
			readonly type: "turn.completed";
			readonly finishReason: string;
			readonly usage?: TokenUsage;
	  })
	| (ToolEvent & { readonly type: "tool.started" })
	| (ToolEvent & {
			readonly type: "tool.completed";
			readonly isError: boolean;
			readonly durationMs: number;
	  })
	| (TurnEvent & {
			readonly type: "context.compacted";
			readonly compactedMessageCount: number;
	  })
	| (TurnEvent & { readonly type: "steering.drained"; readonly count: number })
	| (TurnEvent & {
			readonly type: "interrupt.requested";
			readonly interrupts: readonly InterruptRequest[];
	  })
	| TerminalEvent<"completed">
	| TerminalEvent<"failed">
	| TerminalEvent<"paused">
	| TerminalEvent<"aborted">;

export const EMPTY_TOKEN_USAGE: TokenUsage = Object.freeze({
	inputTokens: 0,
	outputTokens: 0,
	totalTokens: 0,
});
export function addTokenUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
	const optional: Partial<
		Record<
			"cachedInputTokens" | "cacheCreationInputTokens" | "reasoningTokens",
			number
		>
	> = {};
	for (const key of [
		"cachedInputTokens",
		"cacheCreationInputTokens",
		"reasoningTokens",
	] as const) {
		if (a[key] !== undefined || b[key] !== undefined)
			optional[key] = (a[key] ?? 0) + (b[key] ?? 0);
	}
	return {
		inputTokens: a.inputTokens + b.inputTokens,
		outputTokens: a.outputTokens + b.outputTokens,
		totalTokens: a.totalTokens + b.totalTokens,
		...optional,
	};
}
export function extractAssistantText(message: AssistantMessage): string {
	return message.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("");
}
