import { expect, it } from "vitest";
import { z } from "zod";
import {
	addTokenUsage,
	aggregateErrors,
	DagentError,
	EMPTY_TOKEN_USAGE,
	isDagentError,
	MAX_SINGLE_MEDIA_BLOB_BYTES,
	MediaBlobSchema,
	parseConversationState,
	parseInterruptResolution,
	parseRunCheckpoint,
	ResultCursorSchema,
	toDagentError,
} from "../src/index.js";

it("preserves error identity and optional causes", () => {
	const e = new DagentError("INVALID_STATE", "invalid");
	expect(Object.hasOwn(e, "cause")).toBe(false);
	expect(toDagentError(e)).toBe(e);
	expect(isDagentError(e)).toBe(true);
	expect(isDagentError(new Error())).toBe(false);
	expect(toDagentError(new DOMException("cancel", "AbortError"))).toMatchObject(
		{ code: "ABORTED", message: "cancel" },
	);
	const timeout = new DOMException("", "TimeoutError");
	expect(toDagentError(timeout)).toMatchObject({
		code: "TIMEOUT",
		message: "Operation timed out",
		retryable: true,
		cause: timeout,
	});
	expect(aggregateErrors([], "empty")).toBeUndefined();
	expect(aggregateErrors([e], "one")).toBe(e);
	expect(aggregateErrors(["bad"], "one", "TOOL_EXECUTION")).toMatchObject({
		code: "TOOL_EXECUTION",
	});
	const both = aggregateErrors([e, 1], "many");
	expect(both).toBeInstanceOf(AggregateError);
	expect(both).toMatchObject({ errors: [e, expect.any(DagentError)] });
});
it("adds only reported token metrics", () => {
	const a = {
		inputTokens: 2,
		outputTokens: 1,
		totalTokens: 3,
		cachedInputTokens: 1,
	};
	expect(addTokenUsage(a, { ...a, reasoningTokens: 0 })).toStrictEqual({
		inputTokens: 4,
		outputTokens: 2,
		totalTokens: 6,
		cachedInputTokens: 2,
		reasoningTokens: 0,
	});
	expect(addTokenUsage(EMPTY_TOKEN_USAGE, EMPTY_TOKEN_USAGE)).toStrictEqual(
		EMPTY_TOKEN_USAGE,
	);
});
const call = { id: "a", name: "read", argumentsJson: "{}" };
const calls = [call, { ...call, id: "b" }];
const result = {
	role: "tool",
	toolName: "read",
	toolCallId: "a",
	content: [],
	cursor: { offset: 0, limit: 1 },
};
const approval = {
	kind: "approval",
	approval: { ...result, id: "approve", toolCallId: "b", argumentsJson: "{}" },
};
const ui = {
	kind: "ui",
	toolCallId: "b",
	toolName: "read",
	prompt: { id: "prompt", kind: "text", title: "Title", message: "Question" },
};
const batch = {
	turn: 1,
	assistantMessage: { role: "assistant", content: [], toolCalls: calls },
	completedResults: [result],
	pendingInterrupts: [approval],
};
const checkpoint = {
	runId: "r",
	schemaVersion: 1,
	turn: 1,
	conversation: { messages: [result] },
	usage: EMPTY_TOKEN_USAGE,
	pendingBatch: batch,
};
it("validates cursors, resolutions and nested inputs with a Zod cause", () => {
	expect(ResultCursorSchema.parse(result.cursor)).toEqual(result.cursor);
	expect(() =>
		parseConversationState({
			messages: [{ ...result, cursor: { limit: 0, offset: 0 } }],
		}),
	).toThrow(
		expect.objectContaining({
			code: "INVALID_ARGUMENT",
			cause: expect.any(z.ZodError),
		}),
	);
	expect(
		parseInterruptResolution({
			kind: "approval",
			id: "approve",
			approved: false,
		}),
	).toHaveProperty("approved", false);
	expect(() => parseInterruptResolution({ kind: "ui", answer: {} })).toThrow(
		DagentError,
	);
	expect(() => parseRunCheckpoint({ ...checkpoint, schemaVersion: 2 })).toThrow(
		DagentError,
	);
});
it("validates unique disjoint batch references", () => {
	expect(parseRunCheckpoint(checkpoint).pendingBatch?.turn).toBe(1);
	expect(
		parseRunCheckpoint({
			...checkpoint,
			pendingBatch: { ...batch, pendingInterrupts: [ui] },
		}),
	).toBeDefined();
	for (const patch of [
		...[[], [call, call]].map((toolCalls) => ({
			assistantMessage: { ...batch.assistantMessage, toolCalls },
		})),
		{ completedResults: [result, result] },
		{ completedResults: [{ ...result, toolName: "wrong" }] },
		{ completedResults: [{ ...result, toolCallId: "c" }] },
		...[
			[approval, approval],
			[ui, ui],
			[ui, approval],
			[{ ...ui, toolName: "wrong" }],
			[{ ...approval, approval: { ...approval.approval, toolName: "wrong" } }],
			[{ ...ui, toolCallId: "a" }],
			[{ ...ui, toolCallId: "c" }],
		].map((pendingInterrupts) => ({ pendingInterrupts })),
	])
		expect(() =>
			parseRunCheckpoint({
				...checkpoint,
				pendingBatch: { ...batch, ...patch },
			}),
		).toThrow(DagentError);
});
it("checks base64 syntax and decoded per-item and aggregate quotas", () => {
	const blob = { mediaId: "i", mimeType: "image/png", dataBase64: "AA==" };
	for (const dataBase64 of ["", "AAA", "AAA!", "A===", "AAAAA", "AA=A"])
		expect(MediaBlobSchema.safeParse({ ...blob, dataBase64 }).success).toBe(
			false,
		);
	const full = {
		...blob,
		dataBase64: `${"A".repeat(Math.floor(MAX_SINGLE_MEDIA_BLOB_BYTES / 3) * 4)}AA==`,
	};
	expect(
		parseRunCheckpoint({ ...checkpoint, mediaBlobs: [full, full] }).mediaBlobs,
	).toHaveLength(2);
	expect(() =>
		parseRunCheckpoint({ ...checkpoint, mediaBlobs: [full, full, blob] }),
	).toThrow(DagentError);
	expect(
		MediaBlobSchema.safeParse({
			...full,
			dataBase64: full.dataBase64.replace(/==$/, "AA"),
		}).success,
	).toBe(false);
});

it("checks pending turn, nonempty requests, unique request IDs and select options", () => {
	const duplicateId = {
		...ui,
		toolCallId: "a",
		prompt: { ...ui.prompt, id: approval.approval.id },
	};
	for (const patch of [
		{ turn: 2 },
		{ turn: 0, pendingBatch: { ...batch, turn: 0 } },
		{ pendingBatch: { ...batch, pendingInterrupts: [] } },
		{
			pendingBatch: {
				...batch,
				completedResults: [],
				pendingInterrupts: [duplicateId, approval],
			},
		},
	]) {
		expect(() => parseRunCheckpoint({ ...checkpoint, ...patch })).toThrow(
			expect.objectContaining({ code: "INVALID_ARGUMENT" }),
		);
	}
	const item = { label: "A", value: "a" };
	for (const options of [
		[],
		[item, item],
		[{ ...item, label: "" }],
		[{ ...item, value: "" }],
	]) {
		const select = { ...ui, prompt: { ...ui.prompt, kind: "select", options } };
		expect(() =>
			parseRunCheckpoint({
				...checkpoint,
				pendingBatch: { ...batch, pendingInterrupts: [select] },
			}),
		).toThrow(DagentError);
	}
});
