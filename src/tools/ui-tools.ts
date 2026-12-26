import { z } from "zod";
import {
	DagentError,
	UiSelectOptionsSchema,
	validateUiAnswer,
} from "../protocol/index.js";
import { defineTool, type Tool, type ToolUiSpec } from "./types.js";

function uiTool<T>(
	name: string,
	description: string,
	schema: z.ZodType<T>,
	buildPrompt: ToolUiSpec<T>["buildPrompt"],
): Tool<T> {
	const uiSpec: ToolUiSpec<T> = {
		buildPrompt,
		formatAnswer: (_, answer) => ({
			content: [{ type: "text", text: JSON.stringify(answer) }],
			isError: false,
		}),
	};
	return defineTool({
		name,
		description,
		schema,
		uiSpec,
		parallelSafe: false,
		async execute(input, { ui, signal }) {
			if (!ui) throw new DagentError("INVALID_STATE", "UI channel required");
			const prompt = buildPrompt({ input, id: crypto.randomUUID() });
			const answer = await ui.prompt(prompt, signal);
			return uiSpec.formatAnswer(prompt, validateUiAnswer(prompt, answer));
		},
	});
}

const fields = { title: z.string().min(1), message: z.string().min(1) };
export function createUiTools(): readonly Tool[] {
	return [
		uiTool(
			"ui_confirm",
			"Ask the user for confirmation.",
			z.object({ ...fields, defaultValue: z.boolean().optional() }),
			({ input, id }) => ({ ...input, id, kind: "confirm" }),
		),
		uiTool(
			"ui_text",
			"Ask the user to enter text.",
			z.object({
				...fields,
				defaultValue: z.string().optional(),
				placeholder: z.string().optional(),
			}),
			({ input, id }) => ({ ...input, id, kind: "text" }),
		),
		uiTool(
			"ui_select",
			"Ask the user to select one or more options.",
			z.object({
				...fields,
				options: UiSelectOptionsSchema,
				multiple: z.boolean().optional(),
			}),
			({ input, id }) => ({ ...input, id, kind: "select" }),
		),
	];
}
