import { z } from "zod";
import { DagentError } from "../protocol/index.js";
import {
	defineTool,
	type ToolProvider,
	type ToolResultOutput,
} from "../tools/index.js";
import { compareNames, type SkillStore } from "./types.js";

function text(text: string, isError = false): ToolResultOutput {
	return { content: [{ type: "text", text }], isError };
}

export function createSkillToolProvider(
	store: SkillStore,
	options: { readonly id?: string } = {},
): ToolProvider {
	const id = options.id ?? "skills";
	if (!id.trim())
		throw new DagentError("INVALID_ARGUMENT", "Invalid skill provider ID");
	return {
		id,
		async loadTools() {
			return [
				defineTool({
					name: "skill_list",
					description: "List available skills and their descriptions.",
					parallelSafe: true,
					schema: z.strictObject({}),
					async execute(_, { signal }) {
						const summaries = await store.list(signal);
						return text(JSON.stringify(summaries.toSorted(compareNames)));
					},
				}),
				defineTool({
					name: "skill_view",
					description:
						"Read a skill and list its resources, or read one relative resourcePath.",
					parallelSafe: true,
					schema: z.strictObject({
						name: z.string().min(1),
						resourcePath: z.string().min(1).optional(),
					}),
					async execute({ name, resourcePath }, { signal }) {
						if (resourcePath !== undefined) {
							if (!store.readResource)
								return text("Skill resources are unavailable", true);
							const resource = await store.readResource(
								name,
								resourcePath,
								signal,
							);
							return resource === undefined
								? text("Skill resource not found", true)
								: text(resource);
						}
						const document = await store.get(name, signal);
						if (!document) return text("Skill not found", true);
						const { resources, content } = document;
						return text(
							resources?.length
								? `${content}\n\nResources:\n${resources.join("\n")}`
								: content,
						);
					},
				}),
			];
		},
	};
}
