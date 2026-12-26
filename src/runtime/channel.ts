import { DagentError } from "../protocol/index.js";
export class AsyncChannel<T> implements AsyncIterable<T> {
	private readonly queue: T[] = [];
	private readonly capacity: number;
	private readonly onConsumerClose?: () => void;
	private readonly readers = new Set<() => void>();
	private readonly writers = new Set<() => void>();
	private closed = false;
	private consumed = false;
	private returned = false;
	constructor(capacity = 256, onConsumerClose?: () => void) {
		if (!Number.isSafeInteger(capacity) || capacity <= 0)
			throw new DagentError("INVALID_ARGUMENT", "Invalid channel capacity");
		this.capacity = capacity;
		this.onConsumerClose = onConsumerClose;
	}
	get isClosed(): boolean {
		return this.closed;
	}
	private wake(waiters: Set<() => void>) {
		for (const resolve of waiters) resolve();
		waiters.clear();
	}
	async send(item: T, signal?: AbortSignal): Promise<boolean> {
		while (!this.closed && !signal?.aborted) {
			if (this.queue.length < this.capacity) {
				this.queue.push(item);
				this.wake(this.readers);
				return true;
			}
			const { promise, resolve: wake } = Promise.withResolvers<void>();
			const resolve = () => wake();
			this.writers.add(resolve);
			signal?.addEventListener("abort", resolve, { once: true });
			try {
				await promise;
			} finally {
				this.writers.delete(resolve);
				signal?.removeEventListener("abort", resolve);
			}
		}
		return false;
	}
	/** Append outstanding completions and the terminal event without waiting for capacity. */
	closeWith(terminalEvent: T, pendingEvents: readonly T[] = []) {
		if (this.closed) return;
		for (const event of pendingEvents) this.queue.push(event);
		this.queue.push(terminalEvent);
		this.close();
	}
	close() {
		this.closed = true;
		this.wake(this.writers);
		this.wake(this.readers);
	}
	[Symbol.asyncIterator](): AsyncIterator<T> {
		if (this.consumed)
			throw new DagentError("INVALID_STATE", "Channel already consumed");
		this.consumed = true;
		const stop = () => {
			if (this.returned) return;
			this.returned = true;
			this.queue.length = 0;
			this.close();
			this.onConsumerClose?.();
		};
		return {
			next: async () => {
				while (!this.queue.length && !this.closed)
					await new Promise<void>((resolve) => this.readers.add(resolve));
				if (!this.queue.length) return { done: true, value: undefined };
				const value = this.queue.shift() as T;
				this.wake(this.writers);
				return { done: false, value };
			},
			return: async () => {
				stop();
				return { done: true, value: undefined };
			},
			throw: async (error) => {
				stop();
				throw error;
			},
		};
	}
}
