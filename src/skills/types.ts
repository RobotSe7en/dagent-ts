export const SKILL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export interface SkillSummary {
	readonly name: string;
	readonly description: string;
	readonly metadata?: Readonly<Record<string, string>>;
}
export interface SkillDocument extends SkillSummary {
	readonly content: string;
	readonly resources?: readonly string[];
}
export interface SkillStore {
	list(signal?: AbortSignal): Promise<readonly SkillSummary[]>;
	get(name: string, signal?: AbortSignal): Promise<SkillDocument | undefined>;
	/** Return undefined for a missing skill or resource. Invalid paths reject. */
	readResource?(
		name: string,
		resourcePath: string,
		signal?: AbortSignal,
	): Promise<string | undefined>;
}

export function compareNames(a: SkillSummary, b: SkillSummary) {
	return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}
