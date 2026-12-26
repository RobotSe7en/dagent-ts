import { expect, it, vi } from "vitest";
import {
	assembleSystemPrompt,
	DEFAULT_SYSTEM_PROMPT,
	prepareContext,
} from "../src/index.js";

it("assembles the requested base, sections and length", () => {
	expect(assembleSystemPrompt()).toBe(DEFAULT_SYSTEM_PROMPT);
	expect(assembleSystemPrompt({ useDefaultBase: false })).toBe("");
	expect(assembleSystemPrompt({ basePrompt: "A", useDefaultBase: true })).toBe(
		`${DEFAULT_SYSTEM_PROMPT}\n\nA`,
	);
	expect(
		assembleSystemPrompt({
			basePrompt: "A",
			sections: [undefined, "   ", " BCD "],
			maxLength: 4,
		}),
	).toBe("A\n\nB");
	for (const maxLength of [0, -1, 1.5, NaN])
		expect(() => assembleSystemPrompt({ maxLength })).toThrow(
			expect.objectContaining({ code: "INVALID_ARGUMENT" }),
		);
});
it("preserves the original state or passes full input to a compactor", async () => {
	const conversation = { messages: [] };
	const input = { conversation, systemPrompt: "base", tools: [] };
	expect((await prepareContext(input)).conversation).toBe(conversation);
	const result = {
		conversation: { messages: [], summary: "new" },
		compactedMessageCount: 3,
	};
	const maybeCompact = vi.fn(async () => result);
	expect(await prepareContext({ ...input, compactor: { maybeCompact } })).toBe(
		result,
	);
	expect(maybeCompact).toHaveBeenCalledWith(input);
});
