import { createLogger, getDb } from "@3roads/shared";
import { sameAnswer, settleLimited } from "./generate-orchestrator.js";
import { runLlmChatSimple } from "./llm-chat.js";
import { parseJson, str } from "./map-generator.js";
import { tidyAnswerBraces } from "./question-store.js";

// Picture packs: the model names the items in a category ("Impressionist paintings") with their
// Wikipedia article, and each card's image is that article's lead image, since model-written
// image URLs are usually dead or wrong.

const log = createLogger("api:learn-picture");

export const MAX_PICTURE_CARDS = 100;
const MAX_PARALLEL_LOOKUPS = 4;
const SUMMARY_URL = "https://en.wikipedia.org/api/rest_v1/page/summary/";

export interface PictureGenerationParams {
	packId: string;
	topic: string;
	count: number;
	model?: string;
	userId: string;
}

interface ItemInput {
	answer?: unknown;
	hint?: unknown;
	detail?: unknown;
	wikipedia?: unknown;
}

const SYSTEM_PROMPT =
	"You are a quiz bowl coach building picture drills. You only state facts you are sure of. Output only valid JSON.";

/** The lead image of an English Wikipedia article, or null if it has none. */
async function wikipediaImage(title: string): Promise<string | null> {
	const res = await fetch(SUMMARY_URL + encodeURIComponent(title.replace(/ /g, "_")), {
		headers: { "User-Agent": "3roads-learn/1.0", Accept: "application/json" },
	});
	if (res.status === 404) return null;
	if (!res.ok) throw new Error(`wikipedia ${res.status}`);
	const page = (await res.json()) as {
		type?: string;
		originalimage?: { source: string; width: number };
		thumbnail?: { source: string };
	};
	if (page.type === "disambiguation") return null;
	// Originals can be huge scans; the thumbnail is fine unless it's tiny
	const thumb = page.thumbnail?.source;
	if (thumb) return thumb.replace(/\/(\d+)px-/, "/1024px-");
	return page.originalimage?.source ?? null;
}

async function listItems(
	params: PictureGenerationParams,
	onCost: (usd: number) => void,
): Promise<ItemInput[]> {
	const { topic, count, model, userId } = params;
	const prompt = `A student is drilling "${topic}" from pictures: they see an image of each item and must name it.
List ${count} items in this category, the most important for quiz bowl first. Only pick items whose English Wikipedia article's main image shows the item itself (a painting's article shows the painting; a building's shows the building).

For each item:
- "answer": its name in quiz bowl brace format: wrap the part the student MUST say in {curly braces}, add alternatives in square brackets, e.g. "The {Starry Night}", "{Water Lilies} [accept {Nymphéas}]", "{Hagia Sophia}".
- "hint": a short clue that does NOT contain the answer, e.g. the artist and year ("Van Gogh, 1889").
- "detail": a few words shown after answering (where it is, a memorable fact), or "".
- "wikipedia": the exact title of its English Wikipedia article.
Never invent an item.
Output ONLY {"items": [{"answer": "...", "hint": "...", "detail": "...", "wikipedia": "..."}, ...]}.`;
	const raw = await runLlmChatSimple({
		prompt,
		systemPrompt: SYSTEM_PROMPT,
		model,
		userId,
		onCost,
	});
	const { items } = parseJson<{ items?: ItemInput[] }>(raw);
	return (items ?? []).slice(0, count);
}

export async function runPictureGeneration(params: PictureGenerationParams): Promise<void> {
	const { packId } = params;
	const db = getDb();
	let cost: number | null = null;
	const onCost = (usd: number) => {
		cost = (cost ?? 0) + usd;
	};

	try {
		const items: { answer: string; input: ItemInput }[] = [];
		for (const input of await listItems(params, onCost)) {
			const answer = tidyAnswerBraces(str(input.answer));
			if (answer && !items.some((i) => sameAnswer(i.answer, answer))) items.push({ answer, input });
		}
		log.info(`[${packId}] listed ${items.length} items`);

		const jobs = items.map(({ answer, input }) => async () => {
			const title =
				str(input.wikipedia) || answer.replace(/\s*\[[^\]]*\]/g, "").replace(/[{}]/g, "");
			const imageUrl = await wikipediaImage(title);
			if (!imageUrl) throw new Error(`no image for "${title}"`);
			await db.learnCard.create({
				data: {
					packId,
					prompt: str(input.hint) || "?",
					answer,
					detail: str(input.detail) || null,
					imageUrl,
				},
			});
		});
		const results = await settleLimited(jobs, MAX_PARALLEL_LOOKUPS);
		const failed = results.filter((r) => r.status === "rejected").length;
		if (failed > 0) log.warn(`[${packId}] ${failed} items had no usable image`);
		const saved = results.length - failed;
		if (saved === 0) throw new Error("no images found for any item");
		await db.learnPack.update({
			where: { id: packId },
			data: { status: "complete", cost, error: failed > 0 ? `${failed} items had no image` : null },
		});
		log.info(`[${packId}] complete — ${saved} pictures`);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		log.error(`[${packId}] picture generation failed: ${msg}`);
		await db.learnPack
			.update({ where: { id: packId }, data: { status: "error", error: msg, cost } })
			.catch(() => {});
	}
}
