function escapePattern(text: string) {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
// Match the same *, ** and ? subset as the in-memory environment.
export function globRegex(pattern: string) {
	let source = "";
	for (let i = 0; i < pattern.length; i++) {
		const char = pattern.charAt(i);
		if (char === "*" && pattern[i + 1] === "*") {
			i++;
			if (pattern[i + 1] === "/") {
				source += "(?:.*/)?";
				i++;
			} else source += ".*";
		} else if (char === "*") source += "[^/]*";
		else if (char === "?") source += "[^/]";
		else source += escapePattern(char);
	}
	return new RegExp(`^${source}$`);
}
