import type { ModelStreamEvent } from "./types.js";

type Delta = Extract<
	ModelStreamEvent,
	{ type: "text_delta" | "reasoning_delta" }
>;
export class ThinkTagParser {
	private pending = "";
	private thinking = false;
	private event(delta: string): Delta {
		return { type: this.thinking ? "reasoning_delta" : "text_delta", delta };
	}
	push(chunk: string): Delta[] {
		const events: Delta[] = [];
		let rest = this.pending + chunk;
		while (rest) {
			const tag = this.thinking ? "</think>" : "<think>";
			const index = rest.indexOf(tag);
			if (index >= 0) {
				if (index) events.push(this.event(rest.slice(0, index)));
				this.thinking = !this.thinking;
				rest = rest.slice(index + tag.length);
				continue;
			}
			let buffered = Math.min(tag.length - 1, rest.length);
			while (buffered && !rest.endsWith(tag.slice(0, buffered))) buffered--;
			const end = rest.length - buffered;
			if (end) events.push(this.event(rest.slice(0, end)));
			rest = rest.slice(end);
			break;
		}
		this.pending = rest;
		return events;
	}
	flush(): Delta[] {
		const tail = this.pending;
		this.pending = "";
		return tail ? [this.event(tail)] : [];
	}
}
