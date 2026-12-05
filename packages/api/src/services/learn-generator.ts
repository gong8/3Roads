import { createLogger, getDb } from "@3roads/shared";
import { chunk, sameAnswer, settleLimited, shuffle } from "./generate-orchestrator.js";
import { runLlmChatSimple } from "./llm-chat.js";
import { parseJson } from "./llm-json.js";
import { tidyAnswerBraces } from "./question-store.js";

// Learn packets: hundreds of short "prompt -> answer" cards (painting -> artist, battle -> war)
// for drilling a topic. Generation runs in two phases: choose the answers that cover the topic,
// then write each answer's cards, a few answers per LLM call in parallel.

const log = createLogger("api:learn");

export const MAX_ANSWERS = 40;
export const MAX_CARDS_PER_ANSWER = 30;
/** Answers whose cards one LLM call writes. */
const ANSWERS_PER_CALL = 3;
const MAX_PARALLEL_CALLS = 6;

export interface LearnGenerationParams {
	packId: string;
	topic: string;
	promptKind: string;
	answerKind: string;
	answerCount: number;
	/** Cards per answer; with varyCards, the most any one answer gets */
	cardsPerAnswer: number;
	/** Give important answers more cards and minor ones fewer, up to cardsPerAnswer */
	varyCards?: boolean;
	/** With varyCards: about how many cards the whole pack should have; the planner picks the answers */
	totalCards?: number;
	/** Don't avoid the user's earlier cards: this pack may repeat them */
	allowRepeats?: boolean;
	model?: string;
	userId: string;
}

/** A card from one of the user's earlier packs, which a new pack must not repeat. */
interface PriorCard {
	prompt: string;
	answer: string;
	/** From a pack with the same answer kind ("artist"), so its answers tell the planner what is covered */
	sameKind: boolean;
}

/** Lowercase letters and digits only: "The Starry Night!" and "the starry night" compare equal. */
const textKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
/** "Artists" and "artist" are the same kind */
const kindKey = (s: string) => textKey(s).replace(/s$/, "");

/**
 * All of the user's earlier cards. Topics are free text ("Visual Art", "paintings"), so they are not
 * matched: cards are excluded per answer instead, which only ever touches the answers being written.
 */
async function priorCards(params: LearnGenerationParams): Promise<PriorCard[]> {
	if (params.allowRepeats) return [];
	const packs = await getDb().learnPack.findMany({
		where: { ownerId: params.userId, id: { not: params.packId } },
		select: { answerKind: true, cards: { select: { prompt: true, answer: true } } },
	});
	return packs.flatMap((p) =>
		p.cards.map((c) => ({ ...c, sameKind: kindKey(p.answerKind) === kindKey(params.answerKind) })),
	);
}

const SYSTEM_PROMPT =
	"You are a quiz bowl coach building flashcard drills. You only state facts you are sure of. Output only valid JSON.";

const ANSWER_FORMAT = `Answer lines use quiz bowl brace format: wrap the part a player MUST say in {curly braces}; the rest is optional. Brace the name people actually use: "Vincent van {Gogh}", "Claude {Monet}", "{Napoleonic Wars}", "{Thirty Years' War}", "{Rembrandt} van Rijn". Add common alternatives in square brackets, braced too: "{Hundred Years' War} [accept {Edwardian War}]".`;

/** An answer chosen for the pack, and the most cards to write for it. */
interface PlannedAnswer {
	answer: string;
	cards: number;
}

/** fewest cards a varied answer gets */
const MIN_VARIED_CARDS = 2;

/** The answers that cover the topic, most important first. */
async function planAnswers(
	params: LearnGenerationParams,
	prior: PriorCard[],
	onCost: (usd: number) => void,
): Promise<PlannedAnswer[]> {
	const {
		topic,
		promptKind,
		answerKind,
		answerCount,
		cardsPerAnswer,
		varyCards,
		totalCards,
		model,
		userId,
	} = params;
	const byTotal = varyCards && totalCards !== undefined;
	// How many cards each earlier answer already has, so the planner can favour fresh ground
	const covered = new Map<string, number>();
	for (const card of prior.filter((c) => c.sameKind))
		covered.set(card.answer, (covered.get(card.answer) ?? 0) + 1);
	const coveredNote =
		covered.size > 0
			? `\nThe student has already drilled these ${answerKind} answers (card counts in parentheses): ${[...covered].map(([a, n]) => `${a} (${n})`).join("; ")}.
Favour ${answerKind} answers not on that list. Include one from the list only if it still has several notable ${promptKind} examples beyond those already drilled, and copy its answer line exactly as given.`
			: "";
	const prompt = `A student is drilling "${topic}": they are shown a ${promptKind} and must name its ${answerKind}.
${
	byTotal
		? `The pack should have about ${totalCards} cards in all. List the ${answerKind} answers that matter most, as many as that needs (at most ${answerCount})`
		: `List the ${answerCount + 5} ${answerKind} answers that matter most`
} for quiz bowl in this topic, most important first: the ones with many well-known ${promptKind} examples that come up in questions. Each must have at least several notable ${promptKind} examples.${coveredNote}
${ANSWER_FORMAT}
${
	varyCards
		? `For each answer also give "cards": how many ${promptKind} cards it deserves, from ${Math.min(MIN_VARIED_CARDS, cardsPerAnswer)} to ${cardsPerAnswer}. Scale it by how often quiz bowl asks about this ${answerKind} and how many of its ${promptKind}s come up: give the most important answers the full ${cardsPerAnswer}, minor ones only a few, and never more than it has well-known examples.
${
	byTotal
		? `The "cards" numbers must add up to about ${totalCards}.
`
		: ""
}Output ONLY {"answers": [{"answer": "...", "cards": 0}, ...]}.`
		: `Output ONLY {"answers": ["...", ...]}.`
}`;
	const raw = await runLlmChatSimple({
		prompt,
		systemPrompt: SYSTEM_PROMPT,
		model,
		userId,
		onCost,
	});
	const { answers } = parseJson<{ answers?: unknown[] }>(raw);
	const picked: PlannedAnswer[] = [];
	let planned = 0;
	for (const item of answers ?? []) {
		if (picked.length >= answerCount) break;
		if (byTotal && planned >= totalCards) break;
		// Varied plans give {answer, cards}; a plain string (or a missing count) gets the full count
		const a = typeof item === "object" && item ? (item as { answer?: unknown }).answer : item;
		const n = typeof item === "object" && item ? (item as { cards?: unknown }).cards : undefined;
		if (typeof a !== "string" || !a.trim()) continue;
		if (picked.some((p) => sameAnswer(p.answer, a))) continue;
		const cards =
			varyCards && typeof n === "number" && Number.isFinite(n)
				? Math.max(1, Math.min(cardsPerAnswer, Math.round(n)))
				: cardsPerAnswer;
		// A total caps the last answer's share so the pack doesn't overshoot it
		const kept = byTotal ? Math.min(cards, totalCards - planned) : cards;
		planned += kept;
		picked.push({ answer: tidyAnswerBraces(a.trim()), cards: kept });
	}
	if (picked.length === 0) throw new Error("planning returned no answers");
	return picked;
}

interface CardInput {
	prompt?: unknown;
	answer?: unknown;
	detail?: unknown;
}

/** Write and save the cards for a few answers. */
async function writeCards(
	params: LearnGenerationParams,
	planned: PlannedAnswer[],
	prior: PriorCard[],
	onCost: (usd: number) => void,
): Promise<number> {
	const { packId, topic, promptKind, answerKind, model, userId } = params;
	const answers = planned.map((p) => p.answer);
	const listed = planned.map(({ answer: a, cards }, i) => {
		const done = [...new Set(prior.filter((c) => sameAnswer(c.answer, a)).map((c) => c.prompt))];
		return `${i + 1}. ${a} (up to ${cards} cards)${done.length > 0 ? `\n   Already drilled, do NOT repeat: ${done.join("; ")}` : ""}`;
	});
	const prompt = `Topic: "${topic}". Each flashcard shows a ${promptKind}; the student names its ${answerKind}.
For EACH of these ${answerKind} answers, write NEW cards, up to the number given, one per distinct notable ${promptKind}:
${listed.join("\n")}

Rules:
- "prompt" is just the ${promptKind}'s usual name as quiz bowl would say it (e.g. "The Starry Night", "Battle of Austerlitz"). It must NOT contain or hint at the ${answerKind}'s name.
- "answer" is the answer line exactly as listed above.
- "detail" is one short sentence shown after answering that helps the student remember WHY this ${promptKind} belongs to this ${answerKind}: the year or period, plus the trait that ties them (a style, a movement, a signature technique, a famous circumstance), e.g. "1889, painted from his asylum window at Saint-Rémy in swirling impasto". It must not just restate the ${answerKind}'s name. Use "" only if you are unsure of the facts.
- Order each answer's cards from most to least famous; include the important ones quiz bowl actually asks about. Fewer cards is fine when an answer has fewer real examples. Never invent a ${promptKind}.
- No ${promptKind} may appear twice.
Output ONLY {"cards": [{"prompt": "...", "answer": "...", "detail": "..."}, ...]}.`;
	const raw = await runLlmChatSimple({
		prompt,
		systemPrompt: SYSTEM_PROMPT,
		model,
		userId,
		onCost,
	});
	const { cards } = parseJson<{ cards?: CardInput[] }>(raw);

	// Same prompt with a different kind of answer is a different card ("Hamlet" -> author vs composer)
	const drilled = new Set(
		prior
			.filter((c) => c.sameKind || answers.some((a) => sameAnswer(a, c.answer)))
			.map((c) => textKey(c.prompt)),
	);
	const rows: { packId: string; prompt: string; answer: string; detail: string | null }[] = [];
	for (const c of cards ?? []) {
		if (typeof c.prompt !== "string" || typeof c.answer !== "string") continue;
		const cardPrompt = c.prompt.trim();
		// The model sometimes repeats an earlier card despite being told not to
		if (drilled.has(textKey(cardPrompt))) continue;
		// Keep the planned answer line so every card of one answer is judged the same way
		const answer =
			answers.find((a) => sameAnswer(a, c.answer as string)) ?? tidyAnswerBraces(c.answer.trim());
		if (!cardPrompt || !answer) continue;
		rows.push({
			packId,
			prompt: cardPrompt,
			answer,
			detail: typeof c.detail === "string" && c.detail.trim() ? c.detail.trim() : null,
		});
	}
	if (rows.length === 0) {
		// After earlier packs, these answers may simply have no new examples left
		if (prior.length > 0) return 0;
		throw new Error(`no cards written for ${answers.join(", ")}`);
	}
	await getDb().learnCard.createMany({ data: rows });
	return rows.length;
}

/** Drop cards whose prompt repeats an earlier card's, which parallel calls can produce. */
async function removeDuplicateCards(packId: string): Promise<void> {
	const db = getDb();
	const cards = await db.learnCard.findMany({ where: { packId }, orderBy: { createdAt: "asc" } });
	const seen = new Set<string>();
	const duplicates: string[] = [];
	for (const card of cards) {
		const key = textKey(card.prompt);
		if (seen.has(key)) duplicates.push(card.id);
		else seen.add(key);
	}
	if (duplicates.length > 0) await db.learnCard.deleteMany({ where: { id: { in: duplicates } } });
}

/** Rounds of extra answers a sized pack may add when its first answers run short of examples. */
const TOP_UP_ROUNDS = 3;
/** Shortfalls smaller than this aren't worth another round */
const MIN_TOP_UP = 3;

/** Plan answers, then write their cards in parallel batches; failed batches come back as errors. */
async function planAndWrite(
	params: LearnGenerationParams,
	prior: PriorCard[],
	onCost: (usd: number) => void,
): Promise<{ jobs: unknown[]; errors: string[] }> {
	const answers = await planAnswers(params, prior, onCost);
	log.info(
		`[${params.packId}] planned ${answers.length} answers: ${answers.map((a) => `${a.answer} (${a.cards})`).join("; ")}`,
	);
	// Shuffled so a slow or failed call doesn't always cost the same end of the list
	const jobs = chunk(shuffle(answers), ANSWERS_PER_CALL).map(
		(group) => () => writeCards(params, group, prior, onCost),
	);
	const results = await settleLimited(jobs, MAX_PARALLEL_CALLS);
	const errors = results.flatMap((r) =>
		r.status === "rejected" ? [String(r.reason?.message ?? r.reason)] : [],
	);
	return { jobs, errors };
}

export async function runLearnGeneration(params: LearnGenerationParams): Promise<void> {
	const { packId } = params;
	const db = getDb();
	let cost: number | null = null;
	const onCost = (usd: number) => {
		cost = (cost ?? 0) + usd;
	};

	try {
		const prior = await priorCards(params);
		if (prior.length > 0)
			log.info(
				`[${packId}] checking against ${prior.length} earlier cards across ${new Set(prior.map((c) => c.answer)).size} answers`,
			);
		const { jobs, errors } = await planAndWrite(params, prior, onCost);
		await removeDuplicateCards(packId);
		// Answers often have fewer real examples than planned: top a sized pack up with more answers
		if (params.varyCards && params.totalCards !== undefined) {
			const target = params.totalCards;
			for (let round = 0; round < TOP_UP_ROUNDS; round++) {
				const have = await db.learnCard.findMany({
					where: { packId },
					select: { prompt: true, answer: true },
				});
				const short = target - have.length;
				if (short < Math.max(MIN_TOP_UP, Math.ceil(target * 0.1))) break;
				log.info(`[${packId}] ${have.length}/${target} cards, topping up ${short}`);
				// This pack's cards count as already drilled, so the planner looks for fresh answers
				const soFar = [...prior, ...have.map((c) => ({ ...c, sameKind: true }))];
				// A failed top-up keeps the cards already written rather than failing the pack
				const more = await planAndWrite({ ...params, totalCards: short }, soFar, onCost).catch(
					(err) => {
						log.warn(`[${packId}] top-up failed: ${err instanceof Error ? err.message : err}`);
						return null;
					},
				);
				if (!more) break;
				await removeDuplicateCards(packId);
				jobs.push(...more.jobs);
				errors.push(...more.errors);
				if ((await db.learnCard.count({ where: { packId } })) === have.length) break;
			}
		}
		const count = await db.learnCard.count({ where: { packId } });
		if (count === 0) throw new Error(errors[0] ?? "no cards written");
		if (errors.length > 0)
			log.warn(`[${packId}] ${errors.length} batch(es) failed: ${errors.join("; ")}`);
		await db.learnPack.update({
			where: { id: packId },
			data: {
				status: "complete",
				cost,
				error: errors.length > 0 ? `${errors.length} of ${jobs.length} batches failed` : null,
			},
		});
		log.info(
			`[${packId}] complete — ${count} cards${cost != null ? `, $${(cost as number).toFixed(4)}` : ""}`,
		);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		log.error(`[${packId}] generation failed: ${msg}`);
		await db.learnPack
			.update({ where: { id: packId }, data: { status: "error", error: msg, cost } })
			.catch(() => {});
	}
}
