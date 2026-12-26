import {
	type ConversationState,
	DagentError,
	type ImagePart,
	type Message,
	type TokenUsage,
	throwIfAborted,
} from "../protocol/index.js";
import type { ToolDefinition } from "../provider/index.js";
import { head, tail } from "./preview.js";

export interface CompactionInput {
	readonly systemPrompt?: string;
	readonly conversation: ConversationState;
	readonly usage?: TokenUsage;
	readonly tools?: readonly ToolDefinition[];
	readonly signal?: AbortSignal;
	readonly tokenCounter?: (input: CompactionInput) => Promise<number>;
}
export interface CompactionOutput {
	readonly conversation: ConversationState;
	readonly compactedMessageCount: number;
}
export interface Compactor {
	maybeCompact(input: CompactionInput): Promise<CompactionOutput>;
}
export interface CacheAwareCompactorOptions {
	readonly maxContextTokens: number;
	readonly highWaterRatio?: number;
	readonly lowWaterRatio?: number;
	readonly reserveOutputTokens?: number;
	readonly minRecentMessages?: number;
	readonly toolPreviewChars?: number;
	readonly summarize?: (input: {
		readonly existingSummary?: string;
		readonly messages: readonly Message[];
		readonly signal?: AbortSignal;
	}) => Promise<string>;
}

export function estimateImageTokens(part: ImagePart, fallbackTokens = 1024) {
	const { width, height } = part;
	return width && height && width > 0 && height > 0
		? Math.max(85, Math.ceil(width / 28) * Math.ceil(height / 28) + 64)
		: fallbackTokens;
}
function textTokens(text = "") {
	let units = 0;
	for (const char of text) units += char.charCodeAt(0) < 128 ? 1 : 4;
	return Math.ceil(units / 4);
}
function schemaTokens(value: unknown): number {
	if (typeof value === "string") return textTokens(value);
	if (!value || typeof value !== "object") return 1;
	let count = 1;
	for (const [key, child] of Object.entries(value))
		count += textTokens(key) + schemaTokens(child) + 1;
	return count;
}
function messageTokens(message: Message) {
	let count = 4;
	for (const part of message.content) {
		if (part.type === "image") count += estimateImageTokens(part);
		else count += textTokens(part.text);
	}
	if (message.role === "assistant") {
		for (const call of message.toolCalls ?? [])
			count += 4 + textTokens(call.name) + textTokens(call.argumentsJson);
	}
	if (message.role === "tool") count += textTokens(message.toolName);
	return count;
}
function fixedTokens({ systemPrompt, tools }: CompactionInput) {
	let count = textTokens(systemPrompt);
	for (const tool of tools ?? [])
		count +=
			textTokens(tool.name) +
			textTokens(tool.description) +
			schemaTokens(tool.parameters);
	return count;
}
export function estimateContextTokens(input: CompactionInput) {
	let count = fixedTokens(input) + textTokens(input.conversation.summary);
	for (const message of input.conversation.messages)
		count += messageTokens(message);
	return count;
}

function groupEnds(messages: readonly Message[], recent: number) {
	const ends: number[] = [];
	for (let i = 0; i < messages.length; ) {
		const first = messages[i++];
		if (first?.role === "assistant" && first.toolCalls?.length)
			while (messages[i]?.role === "tool") i++;
		if (i > messages.length - recent) break;
		ends.push(i);
	}
	return ends;
}
function shortenTools(
	messages: readonly Message[],
	end: number,
	limit: number,
) {
	let updated: Message[] | undefined;
	let count = 0;
	for (let i = 0; i < end; i++) {
		const message = messages[i];
		if (
			message?.role !== "tool" ||
			!message.content.some((p) => p.type === "text" && p.text.length > limit)
		)
			continue;
		const content = message.content.map((part) => {
			if (part.type !== "text" || part.text.length <= limit) return part;
			const hint = limit > 16 ? "… [truncated]" : "…";
			return { ...part, text: head(part.text, limit - hint.length) + hint };
		});
		updated ??= messages.slice();
		updated[i] = { ...message, content };
		count++;
	}
	return { updated, count };
}
function shortSummary(
	existingSummary: string | undefined,
	messages: readonly Message[],
	end: number,
	limit: number,
) {
	let summary = "";
	for (let i = end - 1; i >= 0 && summary.length < limit; i--) {
		const message = messages[i];
		if (!message) continue;
		let preview = "";
		for (const part of message.content) {
			if (part.type === "reasoning" && part.encrypted) continue;
			preview += head(
				part.type === "image" ? "[image]" : part.text,
				160 - preview.length,
			);
			if (preview.length >= 160) break;
		}
		if (preview)
			summary = `${message.role}: ${preview}${summary ? "\n" : ""}${summary}`;
	}
	if (existingSummary && summary.length < limit)
		summary = `${existingSummary}${summary ? "\n" : ""}${summary}`;
	return tail(summary, limit);
}

export class CacheAwareCompactor implements Compactor {
	private readonly high: number;
	private readonly low: number;
	private readonly recent: number;
	private readonly preview: number;
	private readonly summarize?: CacheAwareCompactorOptions["summarize"];

	constructor({
		maxContextTokens,
		highWaterRatio = 0.85,
		lowWaterRatio = 0.6,
		reserveOutputTokens = Math.min(4096, Math.floor(maxContextTokens * 0.15)),
		minRecentMessages = 6,
		toolPreviewChars = 512,
		summarize,
	}: CacheAwareCompactorOptions) {
		if (
			[maxContextTokens, minRecentMessages, toolPreviewChars].some(
				(n) => !Number.isSafeInteger(n) || n < 1,
			) ||
			!Number.isSafeInteger(reserveOutputTokens) ||
			reserveOutputTokens < 0 ||
			reserveOutputTokens >= maxContextTokens ||
			!(
				0 < lowWaterRatio &&
				lowWaterRatio < highWaterRatio &&
				highWaterRatio <= 1
			)
		)
			throw new DagentError("INVALID_ARGUMENT", "Invalid compaction options");
		const budget = maxContextTokens - reserveOutputTokens;
		this.high = budget * highWaterRatio;
		this.low = budget * lowWaterRatio;
		this.recent = minRecentMessages;
		this.preview = toolPreviewChars;
		this.summarize = summarize;
	}

	async maybeCompact(input: CompactionInput): Promise<CompactionOutput> {
		const { conversation, tokenCounter, signal } = input;
		const { messages, summary: existingSummary } = conversation;
		const unchanged = { conversation, compactedMessageCount: 0 };
		throwIfAborted(signal);
		const current = tokenCounter
			? await tokenCounter(input)
			: estimateContextTokens(input);
		throwIfAborted(signal);
		if (current <= this.high) return unchanged;
		const ends = groupEnds(messages, this.recent);
		const last = ends.at(-1);
		if (!last) return unchanged;

		const { updated, count } = shortenTools(messages, last, this.preview);
		if (updated) {
			const candidate = {
				...input,
				conversation: { ...conversation, messages: updated },
			};
			const candidateTokens = tokenCounter
				? await tokenCounter(candidate)
				: estimateContextTokens(candidate);
			throwIfAborted(signal);
			if (candidateTokens <= this.low) {
				return {
					conversation: candidate.conversation,
					compactedMessageCount: count,
				};
			}
		}
		// Choose a boundary locally. Never send one token-count request per group.
		let cut = 0;
		let group = 0;
		function advance(excess: number) {
			while (group < ends.length && (cut === 0 || excess > 0)) {
				const end = ends[group++];
				if (end === undefined) break;
				while (cut < end) {
					const message = messages[cut++];
					if (message) excess -= messageTokens(message);
				}
			}
		}
		advance((tokenCounter ? estimateContextTokens(input) : current) - this.low);
		// Bound the built-in summary by the space left after the protected tail.
		let summaryLimit = 2048;
		if (!this.summarize) {
			let protectedTokens = fixedTokens(input);
			for (let i = last; i < messages.length; i++) {
				const message = messages[i];
				if (message) protectedTokens += messageTokens(message);
			}
			summaryLimit = Math.min(
				summaryLimit,
				Math.max(0, Math.floor(this.low - protectedTokens)),
			);
		}
		const archive = async (): Promise<ConversationState> => {
			throwIfAborted(signal);
			const summary = this.summarize
				? await this.summarize({
						existingSummary,
						messages: messages.slice(0, cut),
						signal,
					})
				: shortSummary(existingSummary, messages, cut, summaryLimit);
			throwIfAborted(signal);
			return { messages: messages.slice(cut), ...(summary && { summary }) };
		};
		let archived = await archive();
		const candidate = { ...input, conversation: archived };
		const tokens = tokenCounter
			? await tokenCounter(candidate)
			: estimateContextTokens(candidate);
		throwIfAborted(signal);
		if (tokens > this.low && cut < last) {
			advance(tokens - this.low);
			archived = await archive();
		}
		return { conversation: archived, compactedMessageCount: cut };
	}
}
