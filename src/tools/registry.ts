import { aggregateErrors, DagentError } from "../protocol/index.js";
import { assertValidToolName, type Tool, type ToolProvider } from "./types.js";

export class ToolRegistry {
	private readonly tools = new Map<string, Tool>();
	private readonly providers = new Map<string, ToolProvider>();
	private readonly loadedProviders = new Set<ToolProvider>();
	private readonly dynamicNames = new Set<string>();
	private loading?: Promise<void>;
	register(tool: Tool) {
		this.registerMany([tool]);
	}
	registerMany(tools: readonly Tool[]) {
		const pending = new Set<string>();
		for (const tool of tools) {
			assertValidToolName(tool.name);
			if (this.tools.has(tool.name) || pending.has(tool.name))
				throw new DagentError(
					"INVALID_ARGUMENT",
					`Duplicate tool ${tool.name}`,
				);
			pending.add(tool.name);
		}
		for (const tool of tools) this.tools.set(tool.name, tool);
	}
	registerProvider(provider: ToolProvider) {
		if (this.providers.has(provider.id))
			throw new DagentError(
				"INVALID_ARGUMENT",
				`Duplicate provider ${provider.id}`,
			);
		this.providers.set(provider.id, provider);
	}
	ensureProvidersLoaded(): Promise<void> {
		this.loading ??= Promise.resolve().then(async () => {
			try {
				const batch: Tool[] = [];
				const loaded: ToolProvider[] = [];
				for (const provider of this.providers.values()) {
					if (this.loadedProviders.has(provider)) continue;
					batch.push(...(await provider.loadTools()));
					loaded.push(provider);
				}
				this.registerMany(batch);
				for (const tool of batch) this.dynamicNames.add(tool.name);
				for (const provider of loaded) this.loadedProviders.add(provider);
			} finally {
				this.loading = undefined;
			}
		});
		return this.loading;
	}
	has(name: string) {
		return this.tools.has(name);
	}
	get(name: string) {
		return this.tools.get(name);
	}
	list(allowedNames?: ReadonlySet<string>) {
		return [...this.tools.values()]
			.filter((t) => !allowedNames || allowedNames.has(t.name))
			.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	}
	listDefinitions(allowedNames?: ReadonlySet<string>) {
		return this.list(allowedNames).map(
			({ name, description, inputSchema }) => ({
				name,
				description,
				parameters: inputSchema,
			}),
		);
	}
	snapshot(allowedNames?: ReadonlySet<string>): ReadonlyMap<string, Tool> {
		for (const name of allowedNames ?? [])
			if (!this.has(name))
				throw new DagentError("TOOL_NOT_FOUND", `Unknown tool ${name}`);
		return new Map(this.list(allowedNames).map((tool) => [tool.name, tool]));
	}
	async dispose() {
		const errors: unknown[] = [];
		if (this.loading)
			try {
				await this.loading;
			} catch (error) {
				errors.push(error);
			}
		for (const name of this.dynamicNames) this.tools.delete(name);
		this.dynamicNames.clear();
		this.loadedProviders.clear();
		const providers = [...this.providers.values()];
		this.providers.clear();
		for (const provider of providers) {
			try {
				await provider.dispose?.();
			} catch (error) {
				errors.push(error);
			}
		}
		const failure = aggregateErrors(
			errors,
			"Tool provider cleanup failed",
			"TOOL_EXECUTION",
		);
		if (failure) throw failure;
	}
}
