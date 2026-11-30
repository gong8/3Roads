// Wikipedia image lookups, used wherever a card or tossup needs a picture of a named thing,
// since model-written image URLs are usually dead or wrong.

const SUMMARY_URL = "https://en.wikipedia.org/api/rest_v1/page/summary/";
const SEARCH_URL = "https://en.wikipedia.org/w/api.php";
const HEADERS = { "User-Agent": "3roads/1.0", Accept: "application/json" };
/**
 * Wikimedia only serves thumbnails at its standard widths (HTTP 400 for others, e.g. 640 or 1024),
 * so every width asked for must be one of these.
 */
export const THUMB_WIDTHS = [250, 330, 500, 960, 1280] as const;
export type ThumbWidth = (typeof THUMB_WIDTHS)[number];
const IMAGE_WIDTH: ThumbWidth = 960;
/** Wikipedia rate-limits bursts (429); a pack's lookups wait and retry rather than lose the card */
const MAX_TRIES = 5;
const BASE_DELAY_MS = 1000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** fetch, retrying 429s and 5xx with backoff (honouring Retry-After when given). */
async function fetchWithRetry(url: string): Promise<Response> {
	for (let attempt = 1; ; attempt++) {
		const res = await fetch(url, { headers: HEADERS });
		const retryable = res.status === 429 || res.status >= 500;
		if (!retryable || attempt >= MAX_TRIES) return res;
		const retryAfter = Number(res.headers.get("retry-after"));
		await sleep(
			Number.isFinite(retryAfter) && retryAfter > 0
				? retryAfter * 1000
				: BASE_DELAY_MS * 2 ** (attempt - 1),
		);
	}
}

/**
 * The lead image of an English Wikipedia article, `width` px wide, or null if it has none.
 * Throws on HTTP errors.
 */
export async function wikipediaImage(
	title: string,
	width: ThumbWidth = IMAGE_WIDTH,
): Promise<string | null> {
	const res = await fetchWithRetry(SUMMARY_URL + encodeURIComponent(title.replace(/ /g, "_")));
	if (res.status === 404) return null;
	if (!res.ok) throw new Error(`wikipedia ${res.status}`);
	const page = (await res.json()) as {
		type?: string;
		originalimage?: { source: string };
		thumbnail?: { source: string };
	};
	if (page.type === "disambiguation") return null;
	// Originals can be huge scans; the thumbnail is fine unless it's tiny
	const thumb = page.thumbnail?.source;
	if (thumb) return thumb.replace(/\/(\d+)px-/, `/${width}px-`);
	return page.originalimage?.source ?? null;
}

/**
 * The lead image of the best Wikipedia search hit that has one, for when an exact title misses.
 * Only the top few hits are considered, so an unrelated namesake deep in the results can't win.
 */
export async function searchImage(
	query: string,
): Promise<{ title: string; imageUrl: string } | null> {
	const params = new URLSearchParams({
		action: "query",
		generator: "search",
		gsrsearch: query,
		gsrlimit: "3",
		prop: "pageimages",
		piprop: "thumbnail",
		pithumbsize: String(IMAGE_WIDTH),
		format: "json",
		formatversion: "2",
	});
	const res = await fetchWithRetry(`${SEARCH_URL}?${params}`);
	if (!res.ok) throw new Error(`wikipedia search ${res.status}`);
	const data = (await res.json()) as {
		query?: { pages?: { title: string; index: number; thumbnail?: { source: string } }[] };
	};
	const hit = (data.query?.pages ?? [])
		.filter((p) => p.thumbnail)
		.sort((a, b) => a.index - b.index)[0];
	return hit?.thumbnail ? { title: hit.title, imageUrl: hit.thumbnail.source } : null;
}
