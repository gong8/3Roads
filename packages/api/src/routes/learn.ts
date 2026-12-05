import { createLogger, getDb } from "@3roads/shared";
import { Hono } from "hono";
import { judgeAnswer } from "../game/judge.js";
import { MAX_CATEGORY_NAME_LENGTH, visibleCategories } from "../services/learn-categories.js";
import {
	MAX_ANSWERS,
	MAX_CARDS_PER_ANSWER,
	runLearnGeneration,
} from "../services/learn-generator.js";
import {
	ALL_KINDS,
	isKind,
	kindAndDescendants,
	kindId,
	kindName,
} from "../services/learn-kinds.js";
import { canUseModel, defaultModelFor, modelUnavailableMessage } from "../services/llm-chat.js";
import { MAX_MAP_CARDS, runMapGeneration } from "../services/map-generator.js";
import { MAX_PICTURE_CARDS, runPictureGeneration } from "../services/picture-generator.js";
import { currentUser } from "../services/user-auth.js";
import { visibleTo } from "./sets.js";

const log = createLogger("api:routes:learn");

export const learnRoutes = new Hono();

const MAX_TOPIC_LENGTH = 80;

/** Results kept per card */
const RECENT_RESULTS = 3;

/** Cards in creation order, each with this user's stats on it (at most one row) */
const cardsWithStats = (userId: string) => ({
	orderBy: { createdAt: "asc" as const },
	include: { stats: { where: { userId }, select: { recent: true } } },
});

const clampInt = (value: unknown, fallback: number, max: number) =>
	Math.min(max, Math.max(1, Math.floor(Number(value) || fallback)));

/** The category id if this user may file a pack under it, else null. */
async function usableCategoryId(userId: string, id: unknown): Promise<string | null> {
	if (typeof id !== "string" || !id) return null;
	const category = await getDb().learnCategory.findFirst({
		where: { id, ...visibleCategories(userId) },
		select: { id: true },
	});
	return category?.id ?? null;
}

// Registered before "/:id" so "categories" isn't taken for a pack id
learnRoutes.get("/categories", async (c) => {
	const user = currentUser(c);
	const categories = await getDb().learnCategory.findMany({
		where: visibleCategories(user.id),
		orderBy: [{ position: "asc" }, { createdAt: "asc" }],
		select: { id: true, name: true, ownerId: true },
	});
	return c.json(categories.map(({ ownerId, ...rest }) => ({ ...rest, mine: ownerId === user.id })));
});

learnRoutes.post("/categories", async (c) => {
	const user = currentUser(c);
	const { name: raw } = await c.req.json<{ name?: string }>();
	const name = raw?.trim().replace(/\s+/g, " ").slice(0, MAX_CATEGORY_NAME_LENGTH);
	if (!name) return c.json({ error: "name is required" }, 400);
	const db = getDb();
	// Reuse a category of the same name rather than make a near-duplicate
	const existing = (await db.learnCategory.findMany({ where: visibleCategories(user.id) })).find(
		(cat) => cat.name.toLowerCase() === name.toLowerCase(),
	);
	const category =
		existing ?? (await db.learnCategory.create({ data: { name, ownerId: user.id } }));
	return c.json({ id: category.id, name: category.name, mine: category.ownerId === user.id });
});

learnRoutes.get("/kinds", (c) =>
	c.json(ALL_KINDS.map(({ id, name, parentId }) => ({ id, name, parentId }))),
);

/**
 * A drill across packs: every finished card whose answer (or, with ?side=prompt, whose prompt) is
 * this kind or one under it, shaped like a pack. Each card carries its own pack's mode and labels,
 * since map, picture and text cards can mix.
 */
const ANY_KIND = "any";

learnRoutes.get("/kinds/:kindId/drill", async (c) => {
	const user = currentUser(c);
	const kind = c.req.param("kindId");
	// "any" trains every card the user can see, whatever its kind
	const any = kind === ANY_KIND;
	if (!any && !isKind(kind)) return c.json({ error: "Unknown kind" }, 404);
	const side = c.req.query("side") === "prompt" ? "prompt" : "answer";
	const packs = await getDb().learnPack.findMany({
		where: {
			...visibleTo(user.id),
			status: "complete",
			...(any
				? {}
				: {
						[side === "prompt" ? "promptKindId" : "answerKindId"]: { in: kindAndDescendants(kind) },
					}),
		},
		include: { cards: cardsWithStats(user.id) },
	});
	const name = any ? "anything" : kindName(kind);
	return c.json({
		id: `kind-${kind}-${side}`,
		name: any
			? "every card"
			: side === "answer"
				? `every card naming a ${name}`
				: `every card showing a ${name}`,
		topic: name,
		promptKind: side === "prompt" ? name : "card",
		answerKind: side === "answer" ? name : "answer",
		mode: "cards",
		status: "complete",
		mine: false,
		cards: packs.flatMap((p) =>
			p.cards.map(({ stats, ...card }) => ({
				...card,
				recent: stats[0]?.recent ?? "",
				mode: p.mode,
				topic: p.topic,
				promptKind: p.promptKind,
				answerKind: p.answerKind,
				mine: p.ownerId === user.id,
			})),
		),
	});
});

// Packs this user can see: the public pool plus their own private ones
learnRoutes.get("/", async (c) => {
	const user = currentUser(c);
	const packs = await getDb().learnPack.findMany({
		where: visibleTo(user.id),
		orderBy: { createdAt: "desc" },
		include: { _count: { select: { cards: true } }, category: true },
	});
	// Right answers among each card's recent results, summed per pack, for its progress score
	// and the cards learnt (all of the last three right)
	const recentRight = new Map<string, number>();
	const learnt = new Map<string, number>();
	for (const stat of await getDb().learnCardStat.findMany({
		where: { userId: user.id },
		select: { recent: true, card: { select: { packId: true } } },
	})) {
		const { packId } = stat.card;
		const right = [...stat.recent].filter((r) => r === "1").length;
		recentRight.set(packId, (recentRight.get(packId) ?? 0) + right);
		if (right === RECENT_RESULTS) learnt.set(packId, (learnt.get(packId) ?? 0) + 1);
	}
	return c.json(
		packs.map(({ _count, ownerId, category, ...rest }) => ({
			...rest,
			// Another user's own category means nothing to this user, so the pack shows uncategorised
			categoryId:
				category && (category.ownerId === null || category.ownerId === user.id)
					? category.id
					: null,
			mine: ownerId === user.id,
			cardCount: _count.cards,
			recentRight: recentRight.get(rest.id) ?? 0,
			learntCount: learnt.get(rest.id) ?? 0,
		})),
	);
});

learnRoutes.get("/:id", async (c) => {
	const user = currentUser(c);
	const pack = await getDb().learnPack.findFirst({
		where: { id: c.req.param("id"), ...visibleTo(user.id) },
		include: { cards: cardsWithStats(user.id) },
	});
	if (!pack) return c.json({ error: "Pack not found" }, 404);
	const { ownerId, cards, ...rest } = pack;
	return c.json({
		...rest,
		mine: ownerId === user.id,
		cards: cards.map(({ stats, ...card }) => ({ ...card, recent: stats[0]?.recent ?? "" })),
	});
});

learnRoutes.post("/", async (c) => {
	const user = currentUser(c);
	const body = await c.req.json<{
		topic?: string;
		promptKind?: string;
		answerKind?: string;
		answerCount?: number;
		cardsPerAnswer?: number;
		/** Card packs: important answers get more cards, up to cardsPerAnswer */
		varyCards?: boolean;
		/** With varyCards: about how many cards in all; answers and their counts are then planned */
		totalCards?: number;
		model?: string;
		mode?: string;
		count?: number;
		categoryId?: string;
		promptKindId?: string;
		answerKindId?: string;
		/** Card packs: may repeat cards from the user's earlier packs */
		allowRepeats?: boolean;
	}>();
	const topic = body.topic?.trim().slice(0, MAX_TOPIC_LENGTH);
	const categoryId = await usableCategoryId(user.id, body.categoryId);
	if (!categoryId) return c.json({ error: "choose a category" }, 400);
	const isMap = body.mode === "map";
	const isPicture = body.mode === "picture";
	// Map and picture packs always show a map point or an image; only what's named varies
	const promptKindId = isMap
		? kindId("map location")
		: isPicture
			? kindId("image")
			: body.promptKindId;
	const answerKindId = body.answerKindId;
	if (!isKind(promptKindId) || !isKind(answerKindId))
		return c.json({ error: "choose what's shown and what's named" }, 400);
	// The kind names go into the generation prompts; map and picture packs keep their fixed labels
	const promptKind = isMap ? "place" : isPicture ? "picture" : kindName(promptKindId);
	const answerKind = isMap || isPicture ? "name" : kindName(answerKindId);
	if (!topic) return c.json({ error: "topic is required" }, 400);

	const model = body.model || (await defaultModelFor(user.id));
	if (!model) return c.json({ error: modelUnavailableMessage() }, 400);
	if (!(await canUseModel(user.id, model)))
		return c.json({ error: modelUnavailableMessage(model) }, 400);

	if (isMap) {
		const count = clampInt(body.count, 20, MAX_MAP_CARDS);
		const pack = await getDb().learnPack.create({
			data: {
				name: topic,
				topic,
				promptKind,
				answerKind,
				mode: "map",
				ownerId: user.id,
				categoryId,
				promptKindId,
				answerKindId,
			},
		});
		log.info(`POST /learn — map pack ${pack.id} "${pack.name}" (${count}, ${model})`);
		void runMapGeneration({ packId: pack.id, topic, count, model, userId: user.id });
		return c.json(pack);
	}

	if (isPicture) {
		const count = clampInt(body.count, 20, MAX_PICTURE_CARDS);
		const pack = await getDb().learnPack.create({
			data: {
				name: topic,
				topic,
				promptKind,
				answerKind,
				mode: "picture",
				ownerId: user.id,
				categoryId,
				promptKindId,
				answerKindId,
			},
		});
		log.info(`POST /learn — picture pack ${pack.id} "${pack.name}" (${count}, ${model})`);
		void runPictureGeneration({ packId: pack.id, topic, count, model, userId: user.id });
		return c.json(pack);
	}

	const allowRepeats = body.allowRepeats === true;
	const varyCards = body.varyCards === true;
	// Varied packs take a total and let the planner choose how many answers and how many each
	const totalCards = varyCards
		? clampInt(body.totalCards, 150, MAX_ANSWERS * MAX_CARDS_PER_ANSWER)
		: undefined;
	const answerCount = varyCards ? MAX_ANSWERS : clampInt(body.answerCount, 20, MAX_ANSWERS);
	const cardsPerAnswer = varyCards
		? MAX_CARDS_PER_ANSWER
		: clampInt(body.cardsPerAnswer, 15, MAX_CARDS_PER_ANSWER);
	const pack = await getDb().learnPack.create({
		data: {
			name: topic,
			topic,
			promptKind,
			answerKind,
			allowRepeats,
			ownerId: user.id,
			categoryId,
			promptKindId,
			answerKindId,
		},
	});
	log.info(
		`POST /learn — pack ${pack.id} "${pack.name}" (${varyCards ? `~${totalCards} varied` : `${answerCount} × ${cardsPerAnswer}`}, ${model})`,
	);

	// Fire-and-forget: the pack's status says when it's done
	void runLearnGeneration({
		packId: pack.id,
		topic,
		promptKind,
		answerKind,
		answerCount,
		cardsPerAnswer,
		varyCards,
		totalCards,
		allowRepeats,
		model,
		userId: user.id,
	});
	return c.json(pack);
});

// Owner-only: rename, make private/public, or change category
learnRoutes.patch("/:id", async (c) => {
	const user = currentUser(c);
	const body = await c.req.json<{ name?: string; isPrivate?: boolean; categoryId?: string }>();
	const data: { name?: string; isPrivate?: boolean; categoryId?: string } = {};
	if (typeof body.name === "string" && body.name.trim()) data.name = body.name.trim().slice(0, 120);
	if (typeof body.isPrivate === "boolean") data.isPrivate = body.isPrivate;
	if (body.categoryId !== undefined) {
		const categoryId = await usableCategoryId(user.id, body.categoryId);
		if (!categoryId) return c.json({ error: "Unknown category" }, 400);
		data.categoryId = categoryId;
	}
	if (Object.keys(data).length === 0) return c.json({ error: "Nothing to update" }, 400);
	const { count } = await getDb().learnPack.updateMany({
		where: { id: c.req.param("id"), ownerId: user.id },
		data,
	});
	if (count === 0) return c.json({ error: "Pack not found or not yours" }, 404);
	return c.json({ ok: true });
});

learnRoutes.delete("/:id", async (c) => {
	const user = currentUser(c);
	const { count } = await getDb().learnPack.deleteMany({
		where: { id: c.req.param("id"), ownerId: user.id },
	});
	if (count === 0) return c.json({ error: "Pack not found or not yours" }, 404);
	return c.json({ ok: true });
});

// Judge one answer with the local matcher only: drills need instant, free verdicts
learnRoutes.post("/cards/:cardId/judge", async (c) => {
	const user = currentUser(c);
	const { answer } = await c.req.json<{ answer?: string }>();
	const card = await getDb().learnCard.findFirst({
		where: { id: c.req.param("cardId"), pack: visibleTo(user.id) },
	});
	if (!card) return c.json({ error: "Card not found" }, 404);
	const { verdict } = await judgeAnswer(String(answer ?? ""), card.answer, card.prompt, {
		strictness: 7,
		aiJudge: false,
	});
	return c.json({ verdict });
});

/**
 * Record a drill result on a card. `replaceLast` swaps the latest result instead of adding one,
 * for "i was right" after the judge marked an answer wrong.
 */
learnRoutes.post("/cards/:cardId/result", async (c) => {
	const user = currentUser(c);
	const { correct, replaceLast } = await c.req.json<{ correct?: boolean; replaceLast?: boolean }>();
	if (typeof correct !== "boolean") return c.json({ error: "correct is required" }, 400);
	const cardId = c.req.param("cardId");
	const db = getDb();
	const card = await db.learnCard.findFirst({
		where: { id: cardId, pack: visibleTo(user.id) },
		select: { id: true },
	});
	if (!card) return c.json({ error: "Card not found" }, 404);
	const key = { userId_cardId: { userId: user.id, cardId } };
	const previous = (await db.learnCardStat.findUnique({ where: key }))?.recent ?? "";
	const kept = replaceLast ? previous.slice(0, -1) : previous;
	const recent = `${kept}${correct ? "1" : "0"}`.slice(-RECENT_RESULTS);
	await db.learnCardStat.upsert({
		where: key,
		create: { userId: user.id, cardId, recent },
		update: { recent },
	});
	return c.json({ recent });
});

// Owner-only: drop one card (e.g. one too trivial to drill); its stats go with it
learnRoutes.delete("/cards/:cardId", async (c) => {
	const user = currentUser(c);
	const { count } = await getDb().learnCard.deleteMany({
		where: { id: c.req.param("cardId"), pack: { ownerId: user.id } },
	});
	if (count === 0) return c.json({ error: "Card not found or not yours" }, 404);
	return c.json({ ok: true });
});
