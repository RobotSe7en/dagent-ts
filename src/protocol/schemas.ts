import { z } from "zod";
import { DagentError } from "./errors.js";
import type {
	ConversationState,
	InterruptResolution,
	RunCheckpoint,
} from "./types.js";

export const MAX_SINGLE_MEDIA_BLOB_BYTES = 10 * 1024 * 1024;
export const MAX_CHECKPOINT_MEDIA_BYTES = 20 * 1024 * 1024;
const id = z.string().min(1);
const count = z.number().int().nonnegative();
const positive = z.number().int().positive();
export const ResultCursorSchema = z.object({ offset: count, limit: positive });
function size(data: string) {
	return (
		(data.length / 4) * 3 -
		(data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0)
	);
}
const media = {
	mediaId: id,
	mimeType: id,
	width: positive.optional(),
	height: positive.optional(),
};
export const MediaBlobSchema = z.object({
	...media,
	dataBase64: z
		.string()
		.refine(
			(s) =>
				s.length >= 4 &&
				s.length % 4 === 0 &&
				size(s) <= MAX_SINGLE_MEDIA_BLOB_BYTES &&
				/^[A-Za-z0-9+/]+={0,2}$/.test(s),
			"Invalid or oversized base64 media",
		),
});
const text = z.object({ type: z.literal("text"), text: z.string() });
const parts = z.array(
	z.discriminatedUnion("type", [
		text,
		z.object({
			...media,
			type: z.literal("image"),
			byteSize: count.optional(),
			sha256: id.optional(),
		}),
	]),
);
const assistant = z.object({
	role: z.literal("assistant"),
	content: z.array(
		z.discriminatedUnion("type", [
			text,
			z.object({
				type: z.literal("reasoning"),
				text: z.string(),
				encrypted: z.boolean().optional(),
			}),
		]),
	),
	toolCalls: z
		.array(z.object({ id, name: id, argumentsJson: z.string() }))
		.optional(),
});
const toolRef = { toolCallId: id, toolName: id };
const tool = z.object({
	role: z.literal("tool"),
	...toolRef,
	content: parts,
	isError: z.boolean().optional(),
	cursor: ResultCursorSchema.optional(),
});
export const ConversationStateSchema = z.object({
	messages: z.array(
		z.discriminatedUnion("role", [
			z.object({ role: z.literal("user"), content: parts }),
			assistant,
			tool,
		]),
	),
	summary: z.string().optional(),
});

const prompt = { id, title: z.string(), message: z.string() };
const uiPrompt = z.discriminatedUnion("kind", [
	z.object({
		...prompt,
		kind: z.literal("confirm"),
		defaultValue: z.boolean().optional(),
	}),
	z.object({
		...prompt,
		kind: z.literal("text"),
		defaultValue: z.string().optional(),
		placeholder: z.string().optional(),
	}),
	z.object({
		...prompt,
		kind: z.literal("select"),
		options: z.array(
			z.object({
				value: z.string(),
				label: z.string(),
				description: z.string().optional(),
			}),
		),
		multiple: z.boolean().optional(),
	}),
]);
const interrupt = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("approval"),
		approval: z.object({
			id,
			...toolRef,
			argumentsJson: z.string(),
			reason: z.string().optional(),
		}),
	}),
	z.object({ kind: z.literal("ui"), ...toolRef, prompt: uiPrompt }),
]);
const cancelled = z.boolean().optional();
export const InterruptResolutionSchema = z.discriminatedUnion("kind", [
	z.object({
		id,
		kind: z.literal("approval"),
		approved: z.boolean(),
		reason: z.string().optional(),
	}),
	z.object({
		id,
		kind: z.literal("ui"),
		answer: z.discriminatedUnion("kind", [
			z.object({ kind: z.literal("confirm"), value: z.boolean(), cancelled }),
			z.object({ kind: z.literal("text"), value: z.string(), cancelled }),
			z.object({
				kind: z.literal("select"),
				value: z.union([z.string(), z.array(z.string())]),
				cancelled,
			}),
		]),
	}),
]);
const pendingBatch = z
	.object({
		turn: count,
		assistantMessage: assistant,
		completedResults: z.array(tool),
		pendingInterrupts: z.array(interrupt),
	})
	.superRefine((batch, ctx) => {
		const calls = batch.assistantMessage.toolCalls ?? [];
		const remaining = new Map(calls.map((c) => [c.id, c.name]));
		if (!calls.length || remaining.size !== calls.length)
			ctx.addIssue({
				code: "custom",
				message: "Expected nonempty, unique tool calls",
			});
		for (const result of batch.completedResults) {
			if (remaining.get(result.toolCallId) !== result.toolName)
				ctx.addIssue({
					code: "custom",
					message: "Mismatched or duplicate tool result",
				});
			remaining.delete(result.toolCallId);
		}
		for (const request of batch.pendingInterrupts) {
			const ref = request.kind === "approval" ? request.approval : request;
			if (remaining.get(ref.toolCallId) !== ref.toolName)
				ctx.addIssue({
					code: "custom",
					message: "Mismatched, completed or duplicate interrupt target",
				});
			remaining.delete(ref.toolCallId);
		}
	});
export const RunCheckpointSchema = z
	.object({
		schemaVersion: z.literal(1),
		runId: id,
		turn: count,
		conversation: ConversationStateSchema,
		usage: z.object({
			inputTokens: count,
			outputTokens: count,
			totalTokens: count,
			cachedInputTokens: count.optional(),
			cacheCreationInputTokens: count.optional(),
			reasoningTokens: count.optional(),
		}),
		pendingBatch: pendingBatch.optional(),
		mediaBlobs: z.array(MediaBlobSchema).optional(),
	})
	.superRefine((checkpoint, ctx) => {
		if (
			(checkpoint.mediaBlobs ?? []).reduce(
				(n, b) => n + size(b.dataBase64),
				0,
			) > MAX_CHECKPOINT_MEDIA_BYTES
		)
			ctx.addIssue({
				code: "custom",
				message: "Checkpoint media quota exceeded",
			});
	});
function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
	const result = schema.safeParse(raw);
	if (!result.success)
		throw new DagentError("INVALID_ARGUMENT", "Invalid protocol data", {
			cause: result.error,
		});
	return result.data;
}
export function parseConversationState(raw: unknown): ConversationState {
	return parse(ConversationStateSchema, raw);
}
export function parseInterruptResolution(raw: unknown): InterruptResolution {
	return parse(InterruptResolutionSchema, raw);
}
export function parseRunCheckpoint(raw: unknown): RunCheckpoint {
	return parse(RunCheckpointSchema, raw);
}
