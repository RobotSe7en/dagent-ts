import type { ToolDefinition } from "../provider/index.js";
import type {
	CompactionInput,
	CompactionOutput,
	Compactor,
} from "./compactor.js";
export interface PrepareContextInput extends Omit<CompactionInput, "tools"> {
	readonly tools?: readonly ToolDefinition[];
	readonly compactor?: Compactor;
}
export type PrepareContextOutput = CompactionOutput;
export async function prepareContext({
	compactor,
	...input
}: PrepareContextInput): Promise<PrepareContextOutput> {
	return compactor
		? compactor.maybeCompact(input)
		: { conversation: input.conversation, compactedMessageCount: 0 };
}
