// Wikipedia image lookups, used wherever a card or tossup needs a picture of a named thing,
// since model-written image URLs are usually dead or wrong.

const SUMMARY_URL = "https://en.wikipedia.org/api/rest_v1/page/summary/";
const SEARCH_URL = "https://en.wikipedia.org/w/api.php";
const HEADERS = { "User-Agent": "3roads/1.0", Accept: "application/json" };
const IMAGE_WIDTH = 1024;

/**
 * The lead image of an English Wikipedia article, `width` px wide, or null if it has none.
 * Throws on HTTP errors.
 */
export async function wikipediaImage(title: string, width = IMAGE_WIDTH): Promise<string | null> {
	const res = await fetch(SUMMARY_URL + encodeURIComponent(title.replace(/ /g, "_")), {
		headers: HEADERS,
	});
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
	const res = await fetch(`${SEARCH_URL}?${params}`, { headers: HEADERS });
	if (!res.ok) throw new Error(`wikipedia search ${res.status}`);
	const data = (await res.json()) as {
		query?: { pages?: { title: string; index: number; thumbnail?: { source: string } }[] };
	};
	const hit = (data.query?.pages ?? [])
		.filter((p) => p.thumbnail)
		.sort((a, b) => a.index - b.index)[0];
	return hit?.thumbnail ? { title: hit.title, imageUrl: hit.thumbnail.source } : null;
}
