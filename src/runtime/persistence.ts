import {
	addTokenUsage,
	type ChangeBatch,
	type ConversationState,
	DagentError,
	EMPTY_TOKEN_USAGE,
	type RunCheckpoint,
	type TokenUsage,
	throwIfAborted,
	toDagentError,
} from "../protocol/index.js";

export interface PersistenceSink {
	commit(batch: ChangeBatch, signal: AbortSignal): Promise<void>;
}

/** Reserve each delta when queued, advance the confirmed state only on acknowledgement. */
export class SerialPersistence {
	private readonly sink: PersistenceSink;
	private tail = Promise.resolve();
	private offset: number;
	private summary?: string;
	private compacted = 0;
	private usageDelta?: TokenUsage;
	private clearPending: boolean;
	committedConversation: ConversationState;

	constructor(
		sink: PersistenceSink,
		baseline: ConversationState,
		resuming: boolean,
	) {
		this.sink = sink;
		this.committedConversation = baseline;
		this.offset = baseline.messages.length;
		this.summary = baseline.summary;
		this.clearPending = resuming;
	}
	get settled() {
		return this.tail;
	}
	recordUsage(usage: TokenUsage) {
		this.usageDelta = addTokenUsage(
			this.usageDelta ?? EMPTY_TOKEN_USAGE,
			usage,
		);
	}
	recordCompaction(count: number, removed: number) {
		this.compacted += count;
		// A compactor can also summarize in place without dropping any messages.
		this.offset = Math.max(0, this.offset - Math.max(0, removed));
	}
	commit(snapshot: RunCheckpoint, signal: AbortSignal) {
		const { runId, turn, conversation, pendingBatch } = snapshot;
		const { messages, summary } = conversation;
		const checkpoint = pendingBatch || this.clearPending || this.compacted > 0;
		const summaryChanged = summary !== this.summary;
		if (
			!checkpoint &&
			!this.usageDelta &&
			messages.length === this.offset &&
			!summaryChanged
		)
			return this.tail;
		const batch: ChangeBatch = {
			runId,
			turn,
			appendedMessages: messages.slice(this.offset),
			...(summaryChanged ? { summary } : {}),
			...(this.compacted ? { compactedMessageCount: this.compacted } : {}),
			...(this.usageDelta && { usageDelta: this.usageDelta }),
			...(checkpoint && { checkpoint: snapshot }),
		};
		this.offset = messages.length;
		this.summary = summary;
		this.compacted = 0;
		this.usageDelta = undefined;
		this.clearPending = false;
		// Rejection propagates to every queued and future commit without retrying.
		this.tail = this.tail.then(async () => {
			throwIfAborted(signal);
			try {
				await this.sink.commit(batch, signal);
				this.committedConversation = conversation;
			} catch (cause) {
				const error = toDagentError(cause);
				if (error.code === "PERSISTENCE_ERROR") throw error;
				if (
					signal.aborted &&
					(cause === signal.reason || error.code === "ABORTED")
				)
					throwIfAborted(signal);
				throw new DagentError(
					"PERSISTENCE_ERROR",
					"Persistence commit failed",
					{ cause },
				);
			}
		});
		return this.tail;
	}
}
