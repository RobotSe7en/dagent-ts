import {
	DagentError,
	extractAssistantText,
	throwIfAborted,
} from "../protocol/index.js";
import type { AgentLoop, LoopContext, LoopOutcome } from "./context.js";
export class ReactLoop implements AgentLoop {
	private readonly maxTurns: number;
	constructor(maxTurns = 20) {
		if (!Number.isSafeInteger(maxTurns) || maxTurns < 1)
			throw new DagentError("INVALID_ARGUMENT", "Invalid maxTurns");
		this.maxTurns = maxTurns;
	}
	async run(ctx: LoopContext): Promise<LoopOutcome> {
		const { maxTurns } = this;
		for (let turn = 1; turn <= maxTurns; turn++) {
			throwIfAborted(ctx.signal);
			const message = await ctx.callModel();
			ctx.conversation = {
				...ctx.conversation,
				messages: [...ctx.conversation.messages, message],
			};
			if (!message.toolCalls?.length)
				return { status: "completed", text: extractAssistantText(message) };
			const results = await ctx.executeToolCalls(message);
			ctx.conversation = {
				...ctx.conversation,
				messages: [...ctx.conversation.messages, ...results],
			};
		}
		throw new DagentError("INVALID_STATE", "Maximum turns exceeded", {
			details: { maxTurns, turns: maxTurns },
		});
	}
}
