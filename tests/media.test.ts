import { expect, it, vi } from "vitest";
import {
	createMediaService,
	DEFAULT_IMAGE_POLICY,
	InMemoryMediaService,
	inspectImage,
	MAX_CHECKPOINT_MEDIA_BYTES,
	MAX_SINGLE_MEDIA_BLOB_BYTES,
	normalizeImage,
	type SharpLoader,
} from "../src/index.js";

function png(width = 32, height = 17) {
	const bytes = Buffer.alloc(24);
	bytes.write("89504e470d0a1a0a0000000d49484452", "hex");
	bytes.writeUInt32BE(width, 16);
	bytes.writeUInt32BE(height, 20);
	return bytes;
}
function webp(chunk: string, body: string) {
	const bytes = Buffer.concat([
		Buffer.from(`RIFF....WEBP${chunk}....`, "ascii"),
		Buffer.from(body, "hex"),
	]);
	bytes.writeUInt32LE(bytes.length - 8, 4);
	bytes.writeUInt32LE(bytes.length - 20, 16);
	return bytes;
}
const gif = Buffer.from("47494638396120001100000000", "hex");
const mediaError = { code: "MEDIA_ERROR" };

it("reads header fields from slices of PNG, GIF, JPEG and WebP containers", () => {
	const offset = Buffer.concat([Buffer.alloc(7), png(512, 300)]).subarray(7);
	expect(inspectImage(offset)).toEqual({
		mimeType: "image/png",
		width: 512,
		height: 300,
	});
	for (const version of ["87a", "89a"]) {
		const bytes = Buffer.from(gif);
		bytes.write(version, 3);
		expect(inspectImage(bytes)).toEqual({
			mimeType: "image/gif",
			width: 32,
			height: 17,
		});
	}
	for (const sof of ["c0", "c2", "cf"]) {
		const jpeg = Buffer.from(
			`ffd8ffe000040000ffe10008457869660000ffc40002ffd1ffff${sof}000b080011002001011100`,
			"hex",
		);
		expect(inspectImage(jpeg)).toEqual({
			mimeType: "image/jpeg",
			width: 32,
			height: 17,
		});
	}
	for (const bytes of [
		webp("VP8 ", "0000009d012a20401180"),
		webp("VP8L", "2f1f000400"),
		webp("VP8X", "000000001f0000100000"),
	])
		expect(inspectImage(bytes)).toEqual({
			mimeType: "image/webp",
			width: 32,
			height: 17,
		});
	expect(inspectImage(webp("VP8X", "00000000000001000002"))).toMatchObject({
		width: 65537,
		height: 131073,
	});
});

it("rejects malformed headers and zero dimensions without leaking DataView errors", () => {
	for (const bytes of [
		Buffer.alloc(0),
		png(0),
		png(1, 0),
		png().subarray(0, 23),
		gif.subarray(0, 9),
		webp("VP8 ", "00000000000020001100"),
		webp("VP8L", "001f000400"),
		webp("VP8X", "01"),
		...[
			"ffd8ff",
			"ffd8ffe00000",
			"ffd8ffe0ffff",
			"ffd8ffc00002",
			"ffd8ffda0002",
			"ffd8ffcc0002ffd9",
		].map((hex) => Buffer.from(hex, "hex")),
	]) {
		expect(() => inspectImage(bytes)).toThrow(
			expect.objectContaining(mediaError),
		);
	}
});
it("passes original bytes through, checks input before loading sharp and explains missing peer", async () => {
	const load = vi.fn(async () => {
		throw new Error("not installed");
	});
	const data = png();
	const policy = { maxInputBytes: 24, maxDimension: 32 };
	expect((await normalizeImage(data, policy, "image/png", load)).data).toBe(
		data,
	);
	await expect(
		normalizeImage(data, policy, "image/jpeg", load),
	).rejects.toMatchObject(mediaError);
	await expect(
		normalizeImage(Buffer.alloc(0), policy, undefined, load),
	).rejects.toMatchObject(mediaError);
	await expect(
		normalizeImage(data, { ...policy, maxInputBytes: 23 }, undefined, load),
	).rejects.toMatchObject(mediaError);
	expect(load).not.toHaveBeenCalled();
	await expect(
		normalizeImage(data, { ...policy, maxDimension: 31 }, undefined, load),
	).rejects.toMatchObject({
		...mediaError,
		message: expect.stringMatching(/install sharp/i),
		cause: expect.any(Error),
	});
	expect(load).toHaveBeenCalledOnce();
});
it("fits oversized images inside bounds, converts GIF, and checks the encoded result", async () => {
	const processor = {
		resize: vi.fn(() => processor),
		toFormat: vi.fn(() => processor),
		toBuffer: vi.fn(async () => png(16, 9)),
	};
	const load: SharpLoader = async () => () => processor;
	const policy = { ...DEFAULT_IMAGE_POLICY, maxDimension: 16, quality: 78 };
	const image = await normalizeImage(gif, policy, undefined, load);
	expect(image).toMatchObject({ mimeType: "image/png", width: 16, height: 9 });
	expect(processor.resize).toHaveBeenCalledWith(16, 16, {
		fit: "inside",
		withoutEnlargement: true,
	});
	expect(processor.toFormat).toHaveBeenCalledWith("png", { quality: 78 });
	const id = await createMediaService().register(png(16, 9));
	expect(
		(
			await createMediaService({
				loadSharp: load,
				imagePolicy: policy,
			}).register(gif)
		).mediaId,
	).toBe(id.mediaId);
	await expect(
		normalizeImage(
			png(),
			{ ...DEFAULT_IMAGE_POLICY, maxOutputBytes: 23 },
			undefined,
			load,
		),
	).rejects.toMatchObject(mediaError);
	await normalizeImage(
		gif,
		{ ...DEFAULT_IMAGE_POLICY, targetMimeType: "image/png" },
		undefined,
		load,
	);
	expect(processor.toBuffer).toHaveBeenCalledTimes(4);
	processor.toBuffer.mockResolvedValueOnce(png(100, 100));
	await expect(
		normalizeImage(gif, policy, undefined, load),
	).rejects.toMatchObject(mediaError);
});
it("validates capacities and image limits", () => {
	for (const options of [
		{ maxTotalBytes: 0 },
		{ maxEntries: 1.5 },
		{ imagePolicy: { quality: 101 } },
		{ imagePolicy: { quality: 0 } },
		{ imagePolicy: { maxDimension: NaN } },
		{ imagePolicy: { maxInputBytes: -1 } },
		{ imagePolicy: { maxOutputBytes: Infinity } },
	])
		expect(() => createMediaService(options)).toThrow(
			expect.objectContaining({ code: "INVALID_ARGUMENT" }),
		);
});
it("isolates Node Buffer inputs and all getBytes outputs; deduplicates by normalized bytes", async () => {
	const store = new InMemoryMediaService({ maxTotalBytes: 48 });
	const data = png();
	const part = await store.register(data);
	expect(part).toEqual({
		type: "image",
		mediaId: expect.stringMatching(/^[a-f0-9]{64}$/),
		sha256: part.mediaId,
		byteSize: 24,
		width: 32,
		height: 17,
		mimeType: "image/png",
	});
	data.fill(0);
	const read = await store.getBytes(part.mediaId);
	expect(read?.data).toEqual(new Uint8Array(png()));
	read?.data.fill(0);
	expect(await store.toDataUrl(part.mediaId)).toBe(
		`data:image/png;base64,${png().toString("base64")}`,
	);
	expect(await store.register(png())).toEqual(part);
	await store.register(png(33));
	expect(store.has(part.mediaId)).toBe(true);
	store.clear();
	expect(await store.getBytes(part.mediaId)).toBeUndefined();
	await expect(store.toDataUrl(part.mediaId)).rejects.toMatchObject(mediaError);
});
it.each([{ maxEntries: 2 }, { maxTotalBytes: 48 }])(
	"evicts least recently used images under %o",
	async (options) => {
		const store = createMediaService(options);
		const a = await store.register(png(1));
		const b = await store.register(png(2));
		await store.getBytes(a.mediaId);
		expect(store.has(b.mediaId)).toBe(true);
		const c = await store.register(png(3));
		expect(store.has(b.mediaId)).toBe(false);
		await store.toDataUrl(a.mediaId);
		await store.register(png(4));
		expect(store.has(c.mediaId)).toBe(false);
		expect(store.has(a.mediaId)).toBe(true);
	},
);
it("keeps the cache intact on oversize writes and enforces raw checkpoint quotas", async () => {
	const store = createMediaService({ maxTotalBytes: 48 });
	const a = await store.register(png(1)),
		b = await store.register(png(2));
	await expect(
		store.register(Buffer.concat([png(), Buffer.alloc(25)])),
	).rejects.toMatchObject(mediaError);
	const ids = [b.mediaId, a.mediaId, b.mediaId];
	expect((await store.exportBlobs(ids, 48)).map((x) => x.mediaId)).toEqual(
		ids.slice(0, 2),
	);
	await expect(store.exportBlobs(ids, 47)).rejects.toMatchObject(mediaError);
	await expect(store.exportBlobs(["missing"])).rejects.toMatchObject(
		mediaError,
	);
	for (const limit of [0, 1.5, MAX_CHECKPOINT_MEDIA_BYTES + 1])
		await expect(store.exportBlobs(ids, limit)).rejects.toMatchObject({
			code: "INVALID_ARGUMENT",
		});
	const big = createMediaService({
		imagePolicy: { maxInputBytes: MAX_SINGLE_MEDIA_BLOB_BYTES + 1 },
	});
	const huge = await big.register(
		Buffer.concat([png(), Buffer.alloc(MAX_SINGLE_MEDIA_BLOB_BYTES - 23)]),
	);
	await expect(big.exportBlobs([huge.mediaId])).rejects.toMatchObject(
		mediaError,
	);
});
it("validates every blob and the whole distinct set before changing the LRU", async () => {
	const src = createMediaService();
	const a = await src.register(png(1)),
		b = await src.register(png(2));
	const blobs = await src.exportBlobs([a.mediaId, b.mediaId]);
	const [first, last] = blobs;
	if (!first || !last) throw new Error("Missing fixture");
	for (const options of [{ maxEntries: 1 }, { maxTotalBytes: 47 }]) {
		const dest = createMediaService(options);
		const keep = await dest.register(gif);
		await expect(dest.importBlobs(blobs)).rejects.toMatchObject(mediaError);
		expect(dest.has(keep.mediaId)).toBe(true);
		expect(dest.has(a.mediaId)).toBe(false);
		await dest.importBlobs([first, first]);
		expect(dest.has(a.mediaId)).toBe(true);
	}
	const dest = createMediaService({ maxEntries: 2 });
	for (const patch of [
		{ mediaId: first.mediaId },
		{ width: 8 },
		{ height: 99 },
		{ mimeType: "image/gif" },
		{ dataBase64: "bad" },
	]) {
		await expect(
			dest.importBlobs([first, { ...last, ...patch }]),
		).rejects.toMatchObject(mediaError);
		expect(dest.has(a.mediaId)).toBe(false);
	}
	await dest.importBlobs(blobs);
	expect(await dest.exportBlobs([a.mediaId, b.mediaId])).toEqual(blobs);
});
