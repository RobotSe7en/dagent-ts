import type { ConversationState, TokenUsage } from "../protocol/index.js";
import type { ToolDefinition } from "../provider/index.js";
export interface CompactionInput {
	readonly systemPrompt?: string;
	readonly conversation: ConversationState;
	readonly usage?: TokenUsage;
	readonly tools?: readonly ToolDefinition[];
	readonly signal?: AbortSignal;
}
export interface CompactionOutput {
	readonly conversation: ConversationState;
	readonly compactedMessageCount: number;
}
export interface Compactor {
	maybeCompact(input: CompactionInput): Promise<CompactionOutput>;
}
