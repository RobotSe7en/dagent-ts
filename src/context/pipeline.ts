import {
	type ConversationState,
	DagentError,
	type Message,
	type ToolResultMessage,
	throwIfAborted,
} from "../protocol/index.js";
import type {
	CompactionInput,
	CompactionOutput,
	Compactor,
} from "./compactor.js";
import { head, tail } from "./preview.js";

export interface PrepareContextInput extends CompactionInput {
	readonly compactor?: Compactor;
	readonly maxToolResultChars?: number;
	readonly storeArtifact?: (
		name: string,
		content: string,
		options?: { readonly signal?: AbortSignal },
	) => Promise<string>;
}
export type PrepareContextOutput = CompactionOutput;

function preview(text: string, path: string, limit: number) {
	let hint = `\n[output truncated (${text.length} chars); full output saved to ${path}; read with read_file]\n`;
	if (hint.length + 4 > limit) hint = `\n[truncated; read_file: ${path}]\n`;
	const available = limit - hint.length;
	if (available < 0)
		throw new DagentError(
			"INVALID_STATE",
			"Artifact path exceeds preview limit",
		);
	return (
		head(text, Math.ceil(available / 2)) +
		hint +
		tail(text, Math.floor(available / 2))
	);
}

async function spill(
	conversation: ConversationState,
	limit: number,
	store: NonNullable<PrepareContextInput["storeArtifact"]>,
	signal?: AbortSignal,
) {
	let messages: Message[] | undefined;
	for (const [index, message] of conversation.messages.entries()) {
		if (message.role !== "tool") continue;
		let content: ToolResultMessage["content"][number][] | undefined;
		for (const [i, part] of message.content.entries()) {
			if (part.type !== "text" || part.text.length <= limit) continue;
			throwIfAborted(signal);
			const path = await store(`tool-${crypto.randomUUID()}.txt`, part.text, {
				signal,
			});
			throwIfAborted(signal);
			content ??= message.content.slice();
			content[i] = { type: "text", text: preview(part.text, path, limit) };
		}
		if (content) {
			messages ??= conversation.messages.slice();
			messages[index] = { ...message, content };
		}
	}
	return messages ? { ...conversation, messages } : conversation;
}

export async function prepareContext({
	compactor,
	storeArtifact,
	maxToolResultChars = 32000,
	...input
}: PrepareContextInput): Promise<PrepareContextOutput> {
	if (!Number.isSafeInteger(maxToolResultChars) || maxToolResultChars < 128)
		throw new DagentError("INVALID_ARGUMENT", "Invalid maxToolResultChars");
	const conversation = storeArtifact
		? await spill(
				input.conversation,
				maxToolResultChars,
				storeArtifact,
				input.signal,
			)
		: input.conversation;
	return compactor
		? compactor.maybeCompact(
				conversation === input.conversation
					? input
					: { ...input, conversation },
			)
		: { conversation, compactedMessageCount: 0 };
}
