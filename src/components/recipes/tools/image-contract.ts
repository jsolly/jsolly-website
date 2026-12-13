// The recipe illustration contract: descriptive alt text and disclosure, a
// local responsive WebP family, and stored pixels that match each declared
// width. Pure: the caller supplies the bytes of each asset.
import type { RecipeImage } from "../types.ts";

/** The recipe fields the contract reads; the image may be absent or partial. */
export interface ImageSubject {
	readonly title: string;
	readonly ingredients: readonly { readonly name: string }[];
	readonly image?: Partial<RecipeImage> | undefined;
}

export interface Dimensions {
	readonly width: number;
	readonly height: number;
}

export interface ImageAssets {
	/** The bytes at a site path such as `/recipes/media/salmon-960.webp`; throws when none exist. */
	read(sitePath: string): Uint8Array;
	/**
	 * Dimensions already measured, by site path. Share one across recipes that
	 * share images, so each file is decoded once.
	 */
	readonly measured?: Map<string, Dimensions>;
}

function requireValid(condition: boolean, message: string): asserts condition {
	if (!condition) throw new Error(message);
}
function requireEqual<Value>(actual: Value, expected: Value, message: string) {
	requireValid(Object.is(actual, expected), message);
}
function requireDimensions(
	actual: Dimensions,
	expected: Dimensions,
	message: string,
) {
	requireValid(
		actual.width === expected.width && actual.height === expected.height,
		message,
	);
}
function requireWidths(
	actual: readonly number[],
	expected: readonly number[],
	message: string,
) {
	requireValid(
		actual.length === expected.length &&
			actual.every((width, index) => width === expected[index]),
		message,
	);
}

/** A local path, whitespace and a width descriptor. */
const SRCSET_CANDIDATE = /^(?<path>\S+)\s+(?<width>\d+)w$/u;
const IMAGE_CAPTION =
	/^AI-generated illustration; appearance and portions are approximate\.(?:\s.+)?$/u;
const IMAGE_PATH = /^\/recipes\/media\/[a-z0-9]+(?:-[a-z0-9]+)*-960\.webp$/u;
const DETAIL_SUFFIX = "-960.webp";

const SUPPORTED_STYLES: ReadonlySet<string> = new Set(["warm-overhead-v1"]);
/** Each responsive width and its 4:3 height. */
const SIZES: ReadonlyMap<number, number> = new Map([
	[480, 360],
	[960, 720],
	[1440, 1080],
]);
const GENERIC_WORDS: ReadonlySet<string> = new Set(
	"a an and ai all as at basic boneless by cooked count cup cups delicious dish easy food for fresh from generated image illustration in into large lb meal medium of on or ounce ounces oz photo photograph picture plated recipe served serving skinless small some tablespoon tablespoons tasty teaspoon teaspoons the to warm with keto low carb minute minutes".split(
		" ",
	),
);
/** Distinctive singular food words, without accents, three letters or longer. */
const words = (value: string): ReadonlySet<string> =>
	new Set(
		(
			value
				.normalize("NFKD")
				.replace(/\p{M}/gu, "")
				.toLowerCase()
				.match(/[a-z]{3,}/gu) ?? []
		)
			.map((word) => (word.endsWith("s") ? word.slice(0, -1) : word))
			.filter((word) => !GENERIC_WORDS.has(word)),
	);

const ascii = (bytes: Uint8Array, start: number, end: number) =>
	String.fromCharCode(...bytes.subarray(start, end));

/** Inspect the stored WebP canvas rather than trusting filename or JSON dimensions. */
export function webpDimensions(bytes: Uint8Array): Dimensions {
	requireValid(bytes.length >= 20, "Truncated WebP");
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	requireEqual(
		ascii(bytes, 0, 4),
		"RIFF",
		"Asset is not a WebP RIFF container",
	);
	requireEqual(ascii(bytes, 8, 12), "WEBP", "Asset is not WebP");
	requireEqual(
		view.getUint32(4, true) + 8,
		bytes.length,
		"WebP RIFF length does not match file",
	);
	const uint24 = (offset: number) =>
		view.getUint16(offset, true) + view.getUint8(offset + 2) * 0x10000;
	let canvas: Dimensions | undefined;
	let pixels: Dimensions | undefined;
	for (let offset = 12; offset < bytes.length; ) {
		requireValid(offset + 8 <= bytes.length, "Truncated WebP chunk header");
		const kind = ascii(bytes, offset, offset + 4);
		const length = view.getUint32(offset + 4, true);
		const start = offset + 8;
		const next = start + length + (length % 2);
		requireValid(next <= bytes.length, "Truncated WebP chunk");
		if (kind === "VP8X") {
			requireEqual(length, 10, "Invalid WebP extended header");
			requireEqual(
				view.getUint8(start) & 2,
				0,
				"Recipe illustrations must be static",
			);
			canvas = { width: uint24(start + 4) + 1, height: uint24(start + 7) + 1 };
		} else if (kind === "VP8 ") {
			requireValid(length >= 10, "Truncated WebP lossy frame");
			requireEqual(
				view.getUint16(start + 3, false) * 0x100 + view.getUint8(start + 5),
				0x9d012a,
				"Invalid WebP lossy frame",
			);
			pixels = {
				width: view.getUint16(start + 6, true) & 0x3fff,
				height: view.getUint16(start + 8, true) & 0x3fff,
			};
		} else if (kind === "VP8L") {
			requireValid(length >= 5, "Truncated WebP lossless frame");
			requireEqual(view.getUint8(start), 0x2f, "Invalid WebP lossless frame");
			const bits = view.getUint32(start + 1, true);
			pixels = {
				width: (bits & 0x3fff) + 1,
				height: ((bits >>> 14) & 0x3fff) + 1,
			};
		} else {
			requireValid(
				kind !== "ANIM" && kind !== "ANMF",
				"Recipe illustrations must be static",
			);
		}
		offset = next;
	}
	requireValid(
		pixels !== undefined && pixels.width > 0 && pixels.height > 0,
		"WebP has no image frame",
	);
	if (canvas)
		requireDimensions(
			canvas,
			pixels,
			"WebP canvas and frame dimensions disagree",
		);
	return canvas ?? pixels;
}

interface Candidate {
	readonly path: string;
	readonly width: number;
}

function candidates(srcset: string | undefined, label: string): Candidate[] {
	requireValid(typeof srcset === "string", `${label} is required`);
	return srcset.split(",").map((candidate) => {
		const groups = SRCSET_CANDIDATE.exec(candidate.trim())?.groups;
		requireValid(
			groups !== undefined,
			`${label} must use explicit width descriptors`,
		);
		const { path, width } = groups;
		requireValid(
			path !== undefined && width !== undefined,
			`${label} must use explicit width descriptors`,
		);
		return { path, width: Number(width) };
	});
}

/** Throws the first broken rule of the illustration contract for `recipe`. */
export function validateRecipeImage(
	recipe: ImageSubject,
	assets: ImageAssets,
): void {
	const { image } = recipe;
	requireValid(image !== undefined, "Missing recipe image");
	requireValid(
		image.styleVersion !== undefined &&
			SUPPORTED_STYLES.has(image.styleVersion),
		"Unsupported or missing image.styleVersion",
	);
	requireEqual(image.width, 960, "Detail width must be 960");
	requireEqual(image.height, 720, "Detail height must be 720");
	requireValid(
		typeof image.alt === "string",
		"Descriptive image.alt is required",
	);
	requireValid(
		image.alt.trim().length >= 20,
		"Image alt text must describe the dish",
	);
	const subjects = words(
		[recipe.title, ...recipe.ingredients.map(({ name }) => name)].join(" "),
	);
	const matches = [...words(image.alt)].filter((word) => subjects.has(word));
	requireValid(
		matches.length >= 2,
		"Image alt text must name defining foods from this recipe",
	);
	requireValid(
		IMAGE_CAPTION.test(image.caption ?? ""),
		"Image caption must disclose AI illustration and approximate portions",
	);
	const { src } = image;
	requireValid(
		src !== undefined && IMAGE_PATH.test(src),
		"Detail src must be a local 960 WebP",
	);
	const stem = src.slice(0, -DETAIL_SUFFIX.length);
	requireEqual(
		image.cardSrc,
		`${stem}-480.webp`,
		"Card src must use the matching 480 WebP",
	);
	const card = candidates(image.cardSrcset, "cardSrcset");
	const detail = candidates(image.detailSrcset, "detailSrcset");
	requireWidths(
		card.map(({ width }) => width),
		[480, 960],
		"Card srcset must contain 480w and 960w once, in order",
	);
	requireWidths(
		detail.map(({ width }) => width),
		[480, 960, 1440],
		"Detail srcset must contain 480w, 960w and 1440w once, in order",
	);
	const measured = assets.measured ?? new Map<string, Dimensions>();
	for (const { path, width } of [...card, ...detail]) {
		requireEqual(
			path,
			`${stem}-${width}.webp`,
			"Srcset path must match its local image family and width descriptor",
		);
		const dimensions = measured.get(path) ?? webpDimensions(assets.read(path));
		measured.set(path, dimensions);
		const height = SIZES.get(width);
		requireValid(
			height !== undefined,
			`${path} has no supported responsive size`,
		);
		requireDimensions(
			dimensions,
			{ width, height },
			`${path} pixels must match its 4:3 responsive size`,
		);
	}
}
