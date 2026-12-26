import type { ReadableStream } from "node:stream/web";
import { throwIfAborted } from "../protocol/index.js";

export async function* parseSSE(
	stream: ReadableStream<Uint8Array>,
	signal?: AbortSignal,
): AsyncGenerator<string> {
	const reader = stream.getReader();
	const decoder = new TextDecoder("utf-8", { fatal: false });
	const cancel = () => {
		void reader.cancel().catch(() => undefined);
	};
	signal?.addEventListener("abort", cancel, { once: true });
	let line = "";
	let afterCR = false;
	let data: string[] = [];
	function accept(value: string) {
		if (value === "") {
			if (data.length === 0) return;
			const event = data.join("\n");
			data = [];
			return event;
		}
		if (value === "data" || value.startsWith("data:"))
			data.push(value.slice(5).replace(/^ /, ""));
	}
	try {
		while (true) {
			throwIfAborted(signal);
			const { done, value } = await reader.read();
			throwIfAborted(signal);
			const decoded = done
				? `${decoder.decode()}\n\n`
				: decoder.decode(value, { stream: true });
			for (const char of decoded) {
				const skip = afterCR && char === "\n";
				afterCR = char === "\r";
				if (skip) continue;
				if (char !== "\r" && char !== "\n") {
					line += char;
					continue;
				}
				const payload = accept(line);
				line = "";
				if (payload === undefined) continue;
				if (payload.trim() === "[DONE]") return;
				yield payload;
				throwIfAborted(signal);
			}
			if (done) break;
		}
	} finally {
		signal?.removeEventListener("abort", cancel);
		try {
			await reader.cancel().catch(() => undefined);
		} finally {
			reader.releaseLock();
		}
	}
}
