import type {
	AssistantMessage,
	ConversationState,
	RunEvent,
	TokenUsage,
	ToolResultMessage,
} from "../protocol/index.js";
export type LoopOutcome = {
	readonly status: "completed";
	readonly text: string;
};
export interface LoopContext {
	readonly runId: string;
	readonly signal: AbortSignal;
	conversation: ConversationState;
	readonly usage: TokenUsage;
	callModel(): Promise<AssistantMessage>;
	executeToolCalls(
		assistantMessage: AssistantMessage,
	): Promise<readonly ToolResultMessage[]>;
	emit(event: RunEvent): Promise<void>;
}
export interface AgentLoop {
	run(ctx: LoopContext): Promise<LoopOutcome>;
}
