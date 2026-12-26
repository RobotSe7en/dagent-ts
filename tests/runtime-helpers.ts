import type { RunEvent, RunHandle, ToolCall } from "../src/index.js";
export async function drain(handle: RunHandle) {
	const events: RunEvent[] = [];
	for await (const event of handle.events) events.push(event);
	return events;
}
export function call(id: string, name: string, args: unknown = {}): ToolCall {
	return { id, name, argumentsJson: JSON.stringify(args) };
}
