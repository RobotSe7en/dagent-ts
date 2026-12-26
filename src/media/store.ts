import { createHash } from "node:crypto";
import {
	DagentError,
	type ImagePart,
	MAX_CHECKPOINT_MEDIA_BYTES,
	MAX_SINGLE_MEDIA_BLOB_BYTES,
	type MediaBlob,
	type MediaService,
} from "../protocol/index.js";
import {
	DEFAULT_IMAGE_POLICY,
	type ImageMetadata,
	type ImagePolicy,
	inspectImage,
	normalizeImage,
	type SharpLoader,
} from "./codec.js";

export interface InMemoryMediaServiceOptions {
	readonly maxTotalBytes?: number;
	readonly maxEntries?: number;
	readonly imagePolicy?: Partial<ImagePolicy>;
	readonly loadSharp?: SharpLoader;
}
interface Entry extends ImageMetadata {
	readonly data: Uint8Array;
}
function digest(data: Uint8Array) {
	return createHash("sha256").update(data).digest("hex");
}
function base64(data: Uint8Array) {
	return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString(
		"base64",
	);
}

export class InMemoryMediaService implements MediaService {
	private readonly entries = new Map<string, Entry>();
	private bytes = 0;
	private readonly maxTotalBytes: number;
	private readonly maxEntries: number;
	private readonly policy: ImagePolicy;
	private readonly loadSharp?: SharpLoader;

	constructor(options: InMemoryMediaServiceOptions = {}) {
		this.maxTotalBytes = options.maxTotalBytes ?? 64 * 1024 * 1024;
		this.maxEntries = options.maxEntries ?? 256;
		this.policy = { ...DEFAULT_IMAGE_POLICY, ...options.imagePolicy };
		this.loadSharp = options.loadSharp;
		const { maxInputBytes, maxDimension, maxOutputBytes, quality } =
			this.policy;
		if (
			[
				this.maxEntries,
				this.maxTotalBytes,
				maxInputBytes,
				maxDimension,
				maxOutputBytes ?? 1,
				quality ?? 1,
			].some((n) => !Number.isSafeInteger(n) || n < 1) ||
			(quality !== undefined && quality > 100)
		)
			throw new DagentError(
				"INVALID_ARGUMENT",
				"Invalid media capacity or image policy",
			);
	}

	private touch(id: string) {
		const entry = this.entries.get(id);
		if (entry) {
			this.entries.delete(id);
			this.entries.set(id, entry);
		}
		return entry;
	}
	private put(id: string, entry: Entry) {
		if (this.touch(id)) return;
		const size = entry.data.byteLength;
		if (size > this.maxTotalBytes)
			throw new DagentError("MEDIA_ERROR", "Image exceeds media capacity");
		while (
			this.entries.size >= this.maxEntries ||
			this.bytes + size > this.maxTotalBytes
		) {
			const oldest = this.entries.entries().next().value;
			if (!oldest) break;
			this.entries.delete(oldest[0]);
			this.bytes -= oldest[1].data.byteLength;
		}
		this.entries.set(id, { ...entry, data: new Uint8Array(entry.data) });
		this.bytes += size;
	}
	async register(data: Uint8Array, mimeType?: string): Promise<ImagePart> {
		const image = await normalizeImage(
			data,
			this.policy,
			mimeType,
			this.loadSharp,
		);
		const mediaId = digest(image.data);
		this.put(mediaId, image);
		return {
			type: "image",
			mediaId,
			sha256: mediaId,
			byteSize: image.data.byteLength,
			mimeType: image.mimeType,
			width: image.width,
			height: image.height,
		};
	}
	async getBytes(mediaId: string) {
		const entry = this.touch(mediaId);
		return (
			entry && { data: new Uint8Array(entry.data), mimeType: entry.mimeType }
		);
	}
	async toDataUrl(mediaId: string) {
		const entry = this.touch(mediaId);
		if (!entry) throw new DagentError("MEDIA_ERROR", "Missing image");
		return `data:${entry.mimeType};base64,${base64(entry.data)}`;
	}
	has(mediaId: string) {
		return this.entries.has(mediaId);
	}
	async exportBlobs(
		mediaIds: readonly string[],
		maxTotalBytes = MAX_CHECKPOINT_MEDIA_BYTES,
	): Promise<readonly MediaBlob[]> {
		if (
			!Number.isSafeInteger(maxTotalBytes) ||
			maxTotalBytes < 1 ||
			maxTotalBytes > MAX_CHECKPOINT_MEDIA_BYTES
		)
			throw new DagentError(
				"INVALID_ARGUMENT",
				"Invalid checkpoint media quota",
			);
		const blobs: MediaBlob[] = [];
		let bytes = 0;
		for (const mediaId of new Set(mediaIds)) {
			const entry = this.entries.get(mediaId);
			if (!entry)
				throw new DagentError("MEDIA_ERROR", "Missing checkpoint image");
			const { data, ...info } = entry;
			bytes += data.byteLength;
			if (
				data.byteLength > MAX_SINGLE_MEDIA_BLOB_BYTES ||
				bytes > maxTotalBytes
			)
				throw new DagentError("MEDIA_ERROR", "Checkpoint media quota exceeded");
			blobs.push({ mediaId, ...info, dataBase64: base64(data) });
		}
		return blobs;
	}
	async importBlobs(blobs: readonly MediaBlob[]) {
		const incoming = new Map<string, Entry>();
		let bytes = 0;
		for (const blob of blobs) {
			const data = Buffer.from(blob.dataBase64, "base64");
			const info = inspectImage(data);
			if (
				info.mimeType !== blob.mimeType ||
				(blob.width !== undefined && info.width !== blob.width) ||
				(blob.height !== undefined && info.height !== blob.height) ||
				digest(data) !== blob.mediaId
			)
				throw new DagentError("MEDIA_ERROR", "Invalid checkpoint image");
			if (incoming.has(blob.mediaId)) continue;
			bytes += data.byteLength;
			if (
				data.byteLength > MAX_SINGLE_MEDIA_BLOB_BYTES ||
				bytes > MAX_CHECKPOINT_MEDIA_BYTES ||
				bytes > this.maxTotalBytes ||
				incoming.size >= this.maxEntries
			)
				throw new DagentError(
					"MEDIA_ERROR",
					"Checkpoint images exceed media capacity",
				);
			incoming.set(blob.mediaId, { ...info, data });
		}
		// Only start evicting old entries once the entire incoming set fits.
		for (const [id, entry] of incoming) this.put(id, entry);
	}
	clear() {
		this.entries.clear();
		this.bytes = 0;
	}
}
export function createMediaService(options?: InMemoryMediaServiceOptions) {
	return new InMemoryMediaService(options);
}
