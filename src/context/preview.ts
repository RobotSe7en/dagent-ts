/** Adjust a UTF-16 cut inward when it falls between surrogate halves. */
export function head(text: string, length: number) {
	if (length <= 0) return "";
	if (length >= text.length) return text;
	const unit = text.charCodeAt(length - 1);
	return text.slice(0, unit >= 0xd800 && unit <= 0xdbff ? length - 1 : length);
}
export function tail(text: string, length: number) {
	if (length <= 0) return "";
	if (length >= text.length) return text;
	const start = text.length - length;
	const unit = text.charCodeAt(start);
	return text.slice(unit >= 0xdc00 && unit <= 0xdfff ? start + 1 : start);
}
