export type DagentErrorCode =
	| "INVALID_ARGUMENT"
	| "INVALID_STATE"
	| "BOUNDARY_VIOLATION"
	| "PERMISSION_DENIED"
	| "TOOL_NOT_FOUND"
	| "TOOL_EXECUTION"
	| "PROVIDER_HTTP"
	| "PROVIDER_STREAM"
	| "PROVIDER_RATE_LIMIT"
	| "MEDIA_ERROR"
	| "MCP_ERROR"
	| "SKILL_ERROR"
	| "PERSISTENCE_ERROR"
	| "TIMEOUT"
	| "ABORTED";

const brand = Symbol.for("dagent-ts.DagentError");
export class DagentError extends Error {
	readonly [brand] = true;
	readonly code: DagentErrorCode;
	readonly retryable: boolean;
	readonly details?: Readonly<Record<string, unknown>>;
	constructor(
		code: DagentErrorCode,
		message: string,
		options?: ErrorOptions & {
			retryable?: boolean;
			details?: Readonly<Record<string, unknown>>;
		},
	) {
		super(
			message,
			options?.cause !== undefined ? { cause: options.cause } : undefined,
		);
		this.name = "DagentError";
		this.code = code;
		this.retryable = options?.retryable ?? false;
		this.details = options?.details;
	}
}
export function isDagentError(err: unknown): err is DagentError {
	return (
		typeof err === "object" &&
		err !== null &&
		brand in err &&
		err[brand] === true &&
		"code" in err &&
		typeof err.code === "string" &&
		"message" in err &&
		typeof err.message === "string" &&
		"retryable" in err &&
		typeof err.retryable === "boolean"
	);
}
export function toDagentError(
	err: unknown,
	fallbackCode: DagentErrorCode = "INVALID_STATE",
): DagentError {
	if (isDagentError(err)) return err;
	const error =
		err instanceof Error ||
		(typeof err === "object" &&
			err !== null &&
			"name" in err &&
			"message" in err &&
			typeof err.message === "string")
			? err
			: undefined;
	const message =
		typeof error?.message === "string" ? error.message : String(err);
	if (error?.name === "AbortError")
		return new DagentError("ABORTED", message || "Operation aborted", {
			cause: err,
		});
	if (error?.name === "TimeoutError")
		return new DagentError("TIMEOUT", message || "Operation timed out", {
			cause: err,
			retryable: true,
		});
	return new DagentError(fallbackCode, message, { cause: err });
}
export function aggregateErrors(
	errors: readonly unknown[],
	message: string,
	fallbackCode?: DagentErrorCode,
): Error | undefined {
	const normalized = errors.map((e) =>
		e instanceof Error ? e : toDagentError(e, fallbackCode),
	);
	return normalized.length > 1
		? new AggregateError(normalized, message)
		: normalized[0];
}

export function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted)
		throw new DagentError("ABORTED", "Operation aborted", {
			cause: signal.reason,
		});
}
