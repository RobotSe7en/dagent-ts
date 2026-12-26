import {
	type AssistantMessage,
	DagentError,
	extractAssistantText,
	throwIfAborted,
} from "../protocol/index.js";
import type { AgentLoop, LoopContext, LoopOutcome } from "./context.js";

export class ReactLoop implements AgentLoop {
	async run(ctx: LoopContext): Promise<LoopOutcome> {
		while (ctx.pendingBatch || ctx.turns < ctx.maxTurns) {
			throwIfAborted(ctx.signal);
			const pending = ctx.pendingBatch;
			let message: AssistantMessage;
			if (pending) {
				message = pending.assistantMessage;
			} else {
				await ctx.drainSteering();
				message = await ctx.callModel();
			}
			if (!message.toolCalls?.length) {
				ctx.conversation = {
					...ctx.conversation,
					messages: [...ctx.conversation.messages, message],
				};
				const count = await ctx.drainSteering({ closeIfEmpty: true });
				await ctx.commitTurn();
				if (!count)
					return { status: "completed", text: extractAssistantText(message) };
				continue;
			}

			const batch = pending
				? await ctx.resumePendingBatch()
				: await ctx.executeToolCalls(message);
			if (batch.status === "paused") return batch;
			ctx.conversation = {
				...ctx.conversation,
				messages: [...ctx.conversation.messages, message, ...batch.results],
			};
			await ctx.drainSteering();
			await ctx.commitTurn();
		}
		throw new DagentError("INVALID_STATE", "Maximum turns exceeded", {
			details: { maxTurns: ctx.maxTurns, turns: ctx.turns },
		});
	}
}
