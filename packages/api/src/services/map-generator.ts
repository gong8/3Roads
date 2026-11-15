import { createLogger, getDb } from "@3roads/shared";
import { sameAnswer } from "./generate-orchestrator.js";
import { runLlmChatSimple } from "./llm-chat.js";
import { tidyAnswerBraces } from "./question-store.js";

// Map packs: the model names the places in a category ("second largest city in each country"),
// then each is geocoded, since model-written coordinates are often off by hundreds of km.

const log = createLogger("api:learn-map");

export const MAX_MAP_CARDS = 100;
/** Nominatim's usage policy: at most one request per second, with an identifying User-Agent */
const GEOCODE_GAP_MS = 1100;
const GEOCODE_URL = "https://nominatim.openstreetmap.org/search";
/** A geocoder hit further than this from the model's estimate is likely a namesake (Paris, Texas) */
const MAX_DRIFT_KM = 400;

export interface MapGenerationParams {
	packId: string;
	topic: string;
	count: number;
	model?: string;
	userId: string;
}

interface PlaceInput {
	answer?: unknown;
	hint?: unknown;
	detail?: unknown;
	query?: unknown;
	lat?: unknown;
	lng?: unknown;
	zoom?: unknown;
	frame?: unknown;
}

/**
 * The area to show around a place as JSON [south, west, north, east], always containing the point,
 * or null if the model's frame is unusable (then the card's zoom is used).
 */
function frameBounds(frame: unknown, lat: number, lng: number): string | null {
	if (!Array.isArray(frame) || frame.length !== 4) return null;
	let [south, west, north, east] = frame.map(num);
	if (![south, west, north, east].every(Number.isFinite)) return null;
	if (south > north) [south, north] = [north, south];
	if (south < -85 || north > 85 || west < -180 || east > 180) return null;
	// A frame that crosses the antimeridian (west > east, e.g. Russia, Fiji) is left as is; Leaflet
	// can't fit it, so the map falls back to zoom
	if (west > east) return null;
	south = Math.min(south, lat);
	north = Math.max(north, lat);
	west = Math.min(west, lng);
	east = Math.max(east, lng);
	return JSON.stringify([south, west, north, east].map((v) => Math.round(v * 1000) / 1000));
}

const SYSTEM_PROMPT =
	"You are a geography quiz coach. You only state facts you are sure of. Output only valid JSON.";

export function parseJson<T>(raw: string): T {
	const match = raw.match(/\{[\s\S]*\}/);
	if (!match) throw new Error("no JSON in response");
	return JSON.parse(match[0]) as T;
}

export const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : Number.NaN);
export const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

function distanceKm(aLat: number, aLng: number, bLat: number, bLng: number): number {
	const rad = Math.PI / 180;
	const dLat = (bLat - aLat) * rad;
	const dLng = (bLng - aLng) * rad;
	const h =
		Math.sin(dLat / 2) ** 2 + Math.cos(aLat * rad) * Math.cos(bLat * rad) * Math.sin(dLng / 2) ** 2;
	return 12742 * Math.asin(Math.sqrt(h));
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The geocoder's hit nearest the model's estimate, or null when none is close enough. */
async function geocode(
	query: string,
	estLat: number,
	estLng: number,
): Promise<{ lat: number; lng: number } | null> {
	const url = `${GEOCODE_URL}?format=json&limit=5&q=${encodeURIComponent(query)}`;
	const res = await fetch(url, {
		headers: { "User-Agent": "3roads-learn/1.0", "Accept-Language": "en" },
	});
	if (!res.ok) throw new Error(`geocoder ${res.status}`);
	const hits = (await res.json()) as { lat: string; lon: string }[];
	const points = hits
		.map((h) => ({ lat: Number(h.lat), lng: Number(h.lon) }))
		.filter((p) => Number.isFinite(p.lat));
	if (points.length === 0) return null;
	if (!Number.isFinite(estLat) || !Number.isFinite(estLng)) return points[0];
	const best = points.reduce((a, b) =>
		distanceKm(estLat, estLng, a.lat, a.lng) <= distanceKm(estLat, estLng, b.lat, b.lng) ? a : b,
	);
	return distanceKm(estLat, estLng, best.lat, best.lng) <= MAX_DRIFT_KM ? best : null;
}

async function listPlaces(
	params: MapGenerationParams,
	onCost: (usd: number) => void,
): Promise<PlaceInput[]> {
	const { topic, count, model, userId } = params;
	const prompt = `A student is learning geography on a map: the map flies to a place and they must name it.
The category is "${topic}". List ${count} places that fit it, the most important / best known first. If the category is per country or per region (e.g. "second largest city in country"), give one place per country or region and cover ${count} different ones.

For each place:
- "answer": its name in quiz bowl brace format: wrap the part the student MUST say in {curly braces}, add alternatives in square brackets, e.g. "{Marseille}", "{Mumbai} [accept {Bombay}]", "{Mount Kilimanjaro}".
- "hint": a short clue that does NOT contain the answer, e.g. the country or region ("France").
- "detail": a few words shown after answering (population, a memorable fact), or "".
- "query": a search string a geocoder will resolve to exactly this place, e.g. "Marseille, France".
- "lat", "lng": your best coordinates in decimal degrees.
- "frame": the area the map shows around it, as [south, west, north, east] in decimal degrees. Choose the area the category implies, so the student sees the place in context: for "UK cities" the whole UK; for "second largest city in country" that place's whole country; for "African lakes" the country around the lake; for "European capitals" the capital's country. Use the mainland only (no far overseas territories or remote islands). Make it a little larger than the area so its edges are visible.
- "zoom": a fallback web map zoom (2-12): 4 for a country, 6 for a region, 9 for a city.
Never invent a place; fewer places is fine if fewer truly fit.
Output ONLY {"places": [{"answer": "...", "hint": "...", "detail": "...", "query": "...", "lat": 0, "lng": 0, "frame": [0, 0, 0, 0], "zoom": 5}, ...]}.`;
	const raw = await runLlmChatSimple({
		prompt,
		systemPrompt: SYSTEM_PROMPT,
		model,
		userId,
		onCost,
	});
	const { places } = parseJson<{ places?: PlaceInput[] }>(raw);
	return (places ?? []).slice(0, count);
}

export async function runMapGeneration(params: MapGenerationParams): Promise<void> {
	const { packId } = params;
	const db = getDb();
	let cost: number | null = null;
	const onCost = (usd: number) => {
		cost = (cost ?? 0) + usd;
	};

	try {
		const places = await listPlaces(params, onCost);
		log.info(`[${packId}] listed ${places.length} places`);
		const saved: string[] = [];
		let skipped = 0;
		for (const [i, p] of places.entries()) {
			const answer = tidyAnswerBraces(str(p.answer));
			if (!answer || saved.some((a) => sameAnswer(a, answer))) continue;
			const estLat = num(p.lat);
			const estLng = num(p.lng);
			if (i > 0) await sleep(GEOCODE_GAP_MS);
			let point = await geocode(
				str(p.query) || answer.replace(/[{}[\]]/g, ""),
				estLat,
				estLng,
			).catch((err) => {
				log.warn(`[${packId}] geocoding "${answer}" failed: ${err.message}`);
				return null;
			});
			// No trustworthy hit: fall back to the model's estimate rather than lose the place
			if (!point && Number.isFinite(estLat) && Number.isFinite(estLng))
				point = { lat: estLat, lng: estLng };
			if (!point) {
				skipped++;
				continue;
			}
			const zoom = Math.round(num(p.zoom));
			await db.learnCard.create({
				data: {
					packId,
					prompt: str(p.hint) || "?",
					answer,
					detail: str(p.detail) || null,
					lat: point.lat,
					lng: point.lng,
					zoom: Number.isFinite(zoom) ? Math.min(14, Math.max(2, zoom)) : 5,
					bounds: frameBounds(p.frame, point.lat, point.lng),
				},
			});
			saved.push(answer);
		}
		if (saved.length === 0) throw new Error("no places could be placed on the map");
		await db.learnPack.update({
			where: { id: packId },
			data: {
				status: "complete",
				cost,
				error: skipped > 0 ? `${skipped} places could not be located` : null,
			},
		});
		log.info(`[${packId}] complete — ${saved.length} places`);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		log.error(`[${packId}] map generation failed: ${msg}`);
		await db.learnPack
			.update({ where: { id: packId }, data: { status: "error", error: msg, cost } })
			.catch(() => {});
	}
}
