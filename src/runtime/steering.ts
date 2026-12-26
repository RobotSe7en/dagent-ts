import {
	DagentError,
	parseConversationState,
	type UserMessage,
} from "../protocol/index.js";

export type UserInput = string | UserMessage["content"];

export function userMessage(input: UserInput): UserMessage {
	if (typeof input === "string") {
		if (input.trim())
			return { role: "user", content: [{ type: "text", text: input }] };
	} else {
		const [message] = parseConversationState({
			messages: [{ role: "user", content: input }],
		}).messages;
		if (
			message?.role === "user" &&
			message.content.some((part) => part.type === "image" || part.text.trim())
		)
			return message;
	}
	throw new DagentError("INVALID_ARGUMENT", "Empty user message");
}

export class SteeringQueue {
	private messages: UserMessage[] = [];
	private closed = false;
	private readonly capacity: number;
	private readonly signal: AbortSignal;

	constructor(signal: AbortSignal, capacity = 64) {
		if (!Number.isSafeInteger(capacity) || capacity < 1)
			throw new DagentError("INVALID_ARGUMENT", "Invalid steering queue size");
		this.capacity = capacity;
		this.signal = signal;
	}
	enqueue(input: UserInput) {
		if (
			this.closed ||
			this.signal.aborted ||
			this.messages.length >= this.capacity
		)
			throw new DagentError("INVALID_STATE", "Steering queue closed or full");
		this.messages.push(userMessage(input));
	}
	drain() {
		const messages = this.messages;
		this.messages = [];
		return messages;
	}
	drainAndCloseIfEmpty() {
		if (!this.messages.length) this.close();
		return this.drain();
	}
	close() {
		this.closed = true;
		this.messages = [];
	}
}
