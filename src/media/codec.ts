import { DagentError, MAX_SINGLE_MEDIA_BLOB_BYTES } from "../protocol/index.js";

export type ImageMimeType =
	"image/png" | "image/jpeg" | "image/webp" | "image/gif";
export interface ImageMetadata {
	readonly mimeType: ImageMimeType;
	readonly width: number;
	readonly height: number;
}
export interface ImagePolicy {
	readonly maxInputBytes: number;
	readonly maxDimension: number;
	readonly maxOutputBytes?: number;
	readonly targetMimeType?: Exclude<ImageMimeType, "image/gif">;
	readonly quality?: number;
}
export const DEFAULT_IMAGE_POLICY: ImagePolicy = {
	maxInputBytes: MAX_SINGLE_MEDIA_BLOB_BYTES,
	maxDimension: 2048,
};

interface ImageProcessor {
	resize(
		width: number,
		height: number,
		options: { fit: "inside"; withoutEnlargement: true },
	): ImageProcessor;
	toFormat(
		format: "jpeg" | "png" | "webp",
		options?: { quality?: number },
	): ImageProcessor;
	toBuffer(): Promise<Uint8Array>;
}
export type SharpLoader = () => Promise<(data: Uint8Array) => ImageProcessor>;
const loadDefault: SharpLoader = async () => (await import("sharp")).default;

function metadata(
	mimeType: ImageMimeType,
	width: number,
	height: number,
): ImageMetadata {
	if (!width || !height)
		throw new DagentError("MEDIA_ERROR", "Invalid image dimensions");
	return { mimeType, width, height };
}

function jpeg(view: DataView): ImageMetadata {
	let i = 2;
	while (i < view.byteLength && view.getUint8(i) === 0xff) {
		while (i < view.byteLength && view.getUint8(i) === 0xff) i++;
		if (i === view.byteLength) break;
		const marker = view.getUint8(i++);
		if (marker === 0xda || marker === 0xd9 || !marker) break;
		if (marker === 1 || (marker >= 0xd0 && marker <= 0xd8)) continue;
		if (i + 2 > view.byteLength) break;
		const length = view.getUint16(i);
		if (length < 2 || i + length > view.byteLength) break;
		if (
			marker >= 0xc0 &&
			marker <= 0xcf &&
			marker !== 0xc4 &&
			marker !== 0xc8 &&
			marker !== 0xcc
		) {
			if (length < 8) break;
			return metadata(
				"image/jpeg",
				view.getUint16(i + 5),
				view.getUint16(i + 3),
			);
		}
		i += length;
	}
	throw new DagentError("MEDIA_ERROR", "Invalid JPEG frame header");
}

/** Read only the container header, without decoding pixel data. */
export function inspectImage(data: Uint8Array): ImageMetadata {
	const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
	const length = data.byteLength;
	if (
		length >= 24 &&
		view.getUint32(0) === 0x89504e47 &&
		view.getUint32(4) === 0x0d0a1a0a &&
		view.getUint32(8) === 13 &&
		view.getUint32(12) === 0x49484452
	)
		return metadata("image/png", view.getUint32(16), view.getUint32(20));
	if (
		length >= 10 &&
		view.getUint32(0) === 0x47494638 &&
		(data[4] === 0x37 || data[4] === 0x39) &&
		data[5] === 0x61
	)
		return metadata(
			"image/gif",
			view.getUint16(6, true),
			view.getUint16(8, true),
		);
	if (length >= 2 && view.getUint16(0) === 0xffd8) return jpeg(view);
	if (
		length >= 25 &&
		view.getUint32(0) === 0x52494646 &&
		view.getUint32(8) === 0x57454250
	) {
		const chunk = view.getUint32(12);
		// VP8L packs two 14-bit dimensions after its signature.
		if (chunk === 0x5650384c && data[20] === 0x2f) {
			const bits = view.getUint32(21, true);
			return metadata(
				"image/webp",
				1 + (bits & 0x3fff),
				1 + ((bits >>> 14) & 0x3fff),
			);
		}
		if (length >= 30 && chunk === 0x56503858) {
			// VP8X stores two little-endian 24-bit canvas dimensions minus one.
			return metadata(
				"image/webp",
				1 + (view.getUint32(24, true) & 0xffffff),
				1 + (view.getUint32(26, true) >>> 8),
			);
		}
		if (
			length >= 30 &&
			chunk === 0x56503820 &&
			view.getUint16(23) === 0x9d01 &&
			data[25] === 0x2a
		)
			return metadata(
				"image/webp",
				view.getUint16(26, true) & 0x3fff,
				view.getUint16(28, true) & 0x3fff,
			);
	}
	throw new DagentError("MEDIA_ERROR", "Unsupported or malformed image header");
}

export async function normalizeImage(
	data: Uint8Array,
	policy: ImagePolicy = DEFAULT_IMAGE_POLICY,
	expectedMimeType?: string,
	loadSharp: SharpLoader = loadDefault,
): Promise<ImageMetadata & { readonly data: Uint8Array }> {
	const {
		maxInputBytes,
		maxDimension,
		maxOutputBytes,
		targetMimeType,
		quality,
	} = policy;
	if (!data.byteLength || data.byteLength > maxInputBytes)
		throw new DagentError("MEDIA_ERROR", "Invalid image input size");
	const info = inspectImage(data);
	if (expectedMimeType !== undefined && expectedMimeType !== info.mimeType)
		throw new DagentError("MEDIA_ERROR", "Image MIME type mismatch");
	const resize = info.width > maxDimension || info.height > maxDimension;
	if (
		!resize &&
		(!targetMimeType || targetMimeType === info.mimeType) &&
		(maxOutputBytes === undefined || data.byteLength <= maxOutputBytes)
	)
		return { ...info, data };
	let sharp: Awaited<ReturnType<SharpLoader>>;
	try {
		sharp = await loadSharp();
	} catch (cause) {
		throw new DagentError(
			"MEDIA_ERROR",
			"Image transformation requires sharp. Install sharp to enable it.",
			{ cause },
		);
	}
	const target =
		targetMimeType ??
		(info.mimeType === "image/gif" ? "image/png" : info.mimeType);
	const format =
		target === "image/jpeg" ? "jpeg" : target === "image/webp" ? "webp" : "png";
	let output: Uint8Array;
	try {
		let image = sharp(data);
		if (resize)
			image = image.resize(maxDimension, maxDimension, {
				fit: "inside",
				withoutEnlargement: true,
			});
		output = await image
			.toFormat(format, quality === undefined ? undefined : { quality })
			.toBuffer();
	} catch (cause) {
		throw new DagentError("MEDIA_ERROR", "Image transformation failed", {
			cause,
		});
	}
	const result = inspectImage(output);
	if (
		result.mimeType !== target ||
		result.width > maxDimension ||
		result.height > maxDimension ||
		(maxOutputBytes !== undefined && output.byteLength > maxOutputBytes)
	)
		throw new DagentError(
			"MEDIA_ERROR",
			"Processed image violates output policy",
		);
	return { ...result, data: output };
}
