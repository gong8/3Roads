import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { AnswerText } from "../components/AnswerText";
import { DupeTag } from "../components/DupeTag";
import { LearntStamp } from "../components/LearntStamp";
import { MapView } from "../components/MapView";
import { type StreakEvent, StreakOutline, tierIndex } from "../components/StreakOutline";
import {
	deleteCard,
	isLearnt,
	judgeCard,
	type LearnCard,
	RECENT_RESULTS,
	recordCardResult,
	rightCount,
	useKindDrill,
	useLearnPack,
	type Verdict,
} from "../hooks/useLearn";
import { progressColor } from "../lib/format";

function shuffle<T>(items: T[]): T[] {
	const a = [...items];
	for (let i = a.length - 1; i > 0; i--) {
		const j = Math.floor(Math.random() * (i + 1));
		[a[i], a[j]] = [a[j], a[i]];
	}
	return a;
}

/** The answer without markup, for grouping cards: "Vincent van {Gogh}" → "Vincent van Gogh". */
const plain = (answer: string) =>
	answer
		.replace(/\s*\[[^\]]*\]/g, "")
		.replace(/[{}]/g, "")
		.trim();

/** Whether one more right answer turns these results into a learnt card. */
const becomesLearnt = (recent: string) =>
	!isLearnt(recent) && isLearnt(`${recent}1`.slice(-RECENT_RESULTS));

const DEFAULT_POOL_SIZE = 20;
const DEFAULT_TIMES_NEEDED = 2;

/** A card in the working pool, with how many times in a row it's been answered right. */
interface PoolCard {
	card: LearnCard;
	streak: number;
}

/**
 * The drill: a pool of cards is cycled at random; a card leaves once answered right
 * `timesNeeded` times in a row (a miss resets it), and the next unseen card takes its place.
 */
interface Session {
	pool: PoolCard[];
	/** Unseen cards, waiting for a slot in the pool */
	queue: LearnCard[];
	current: PoolCard | null;
	learned: number;
	total: number;
	attempts: number;
	right: number;
	/** Cards missed at least once, with the last wrong answer, for the end screen */
	missed: Map<string, { card: LearnCard; given: string }>;
}

/** Pick the next card, avoiding the one just shown when there's any other choice. */
function pickNext(pool: PoolCard[], lastId?: string): PoolCard | null {
	if (pool.length === 0) return null;
	const others = pool.filter((p) => p.card.id !== lastId);
	const choices = others.length > 0 ? others : pool;
	return choices[Math.floor(Math.random() * choices.length)];
}

function newSession(cards: LearnCard[], poolSize: number): Session {
	const deck = shuffle(cards);
	const pool = deck.slice(0, poolSize).map((card) => ({ card, streak: 0 }));
	return {
		pool,
		queue: deck.slice(poolSize),
		current: pickNext(pool),
		learned: 0,
		total: cards.length,
		attempts: 0,
		right: 0,
		missed: new Map(),
	};
}

/** Score the current card, retire it if it's learned, and refill the pool from the queue. */
/** Take a deleted card out of the drill and move on to another. */
function removeCard(s: Session, cardId: string): Session {
	const pool = s.pool.filter((p) => p.card.id !== cardId);
	const queue = s.queue.filter((c) => c.id !== cardId);
	// Keep the pool full, as retiring a learned card does
	const refill = pool.length < s.pool.length && queue.length > 0;
	const nextPool = refill ? [...pool, { card: queue[0], streak: 0 }] : pool;
	const missed = new Map(s.missed);
	missed.delete(cardId);
	return {
		...s,
		pool: nextPool,
		queue: refill ? queue.slice(1) : queue,
		total: s.total - 1,
		missed,
		current: pickNext(nextPool, cardId),
	};
}

/** `retire` takes the card out whatever its streak: a review asks each card once, and a card that just became learnt leaves when learnt cards are skipped. */
function applyResult(
	s: Session,
	correct: boolean,
	given: string,
	timesNeeded: number,
	retire = false,
): Session {
	const cur = s.current;
	if (!cur) return s;
	const streak = correct ? cur.streak + 1 : 0;
	const missed = new Map(s.missed);
	if (!correct) missed.set(cur.card.id, { card: cur.card, given });
	let pool = s.pool.map((p) => (p.card.id === cur.card.id ? { ...p, streak } : p));
	let queue = s.queue;
	let learned = s.learned;
	if (streak >= timesNeeded || retire) {
		pool = pool.filter((p) => p.card.id !== cur.card.id);
		learned++;
		if (queue.length > 0) {
			pool = [...pool, { card: queue[0], streak: 0 }];
			queue = queue.slice(1);
		}
	}
	return {
		...s,
		pool,
		queue,
		learned,
		missed,
		current: { ...cur, streak },
		attempts: s.attempts + 1,
		right: s.right + (correct ? 1 : 0),
	};
}

/** Every card in the pack, grouped by answer, for reading through before (or instead of) drilling. */
/** The last three results, oldest first, as marks: "●○●"; blank slots for attempts not made yet */
function RecentMarks({ recent }: { recent: string }) {
	if (!recent) return null;
	return (
		<span
			className={`ml-2 font-mono text-xs ${isLearnt(recent) ? "text-green-700" : "text-gray-400"}`}
			title={isLearnt(recent) ? "learnt: last 3 right" : "last results, oldest first"}
		>
			{[...recent].map((r) => (r === "1" ? "●" : "○")).join("")}
		</span>
	);
}

function CardList({
	cards,
	recentOf,
}: {
	cards: LearnCard[];
	recentOf: (card: LearnCard) => string;
}) {
	const groups = useMemo(() => {
		const map = new Map<string, LearnCard[]>();
		for (const c of cards) map.set(c.answer, [...(map.get(c.answer) ?? []), c]);
		return [...map.entries()].sort((a, b) => plain(a[0]).localeCompare(plain(b[0])));
	}, [cards]);
	return (
		<div className="mt-2">
			{groups.map(([answer, group]) => (
				<div key={answer} className="mb-3">
					<div className="font-bold">
						<AnswerText answer={answer} />{" "}
						<span className="font-normal text-gray-500">({group.length})</span>
					</div>
					<ul className="ml-4">
						{group.map((c) => (
							<li key={c.id}>
								{c.prompt}
								{c.detail && <span className="text-gray-500"> — {c.detail}</span>}
								<RecentMarks recent={recentOf(c)} />
							</li>
						))}
					</ul>
				</div>
			))}
		</div>
	);
}

export function LearnDrill() {
	// A pack's own drill (/learn/:id), or every card of a kind across packs (/learn/kind/:kindId/:side)
	const { id = "", kindId = "", side } = useParams();
	const packQuery = useLearnPack(kindId ? "" : id);
	const kindQuery = useKindDrill(kindId, side === "prompt" ? "prompt" : "answer");
	const { data: pack, isLoading, error } = kindId ? kindQuery : packQuery;
	const [poolSize, setPoolSize] = useState(DEFAULT_POOL_SIZE);
	const [timesNeeded, setTimesNeeded] = useState(DEFAULT_TIMES_NEEDED);
	const [session, setSession] = useState<Session | null>(null);
	const [input, setInput] = useState("");
	/** Set once the current card is judged; Enter then moves on */
	const [verdict, setVerdict] = useState<Verdict | null>(null);
	/** The answer just judged, so "i was right" can rescore it */
	const [lastGiven, setLastGiven] = useState("");
	const [prompted, setPrompted] = useState(false);
	const [judging, setJudging] = useState(false);
	const [showCards, setShowCards] = useState(false);
	/** Map packs: the hint (e.g. the country) is hidden until asked for */
	const [showHint, setShowHint] = useState(false);
	/** The session before the last result, so "i was right" can redo it as correct */
	const [beforeResult, setBeforeResult] = useState<Session | null>(null);
	/** After a miss on a text card, the answer's other cards (shuffled once, so their order isn't learned) */
	const [siblings, setSiblings] = useState<LearnCard[]>([]);
	const inputRef = useRef<HTMLInputElement>(null);
	/** Results recorded this visit, newer than the ones the pack loaded with */
	const [recentById, setRecentById] = useState<Record<string, string>>({});
	const recentOf = (card: LearnCard) => recentById[card.id] ?? card.recent ?? "";
	// Train links can ask for unlearnt cards only (?unlearnt=1)
	const [searchParams] = useSearchParams();
	const [skipLearnt, setSkipLearnt] = useState(searchParams.get("unlearnt") === "1");
	/** Review: every learnt card once; a miss puts it back among the unlearnt (?review=1) */
	const [review, setReview] = useState(searchParams.get("review") === "1");
	/** Cards deleted this visit; dropped locally so the drill carries on without reloading */
	const [deleted, setDeleted] = useState<Set<string>>(new Set());
	const queryClient = useQueryClient();
	/** Right answers in a row this visit */
	const [streak, setStreak] = useState(0);
	/** The streak before the last result, so "i was right" can carry it on */
	const [streakBefore, setStreakBefore] = useState(0);
	const [streakEvent, setStreakEvent] = useState<StreakEvent | null>(null);
	/** Set (to a fresh id) when the last answer made its card learnt, for the stamp animation */
	const [learntId, setLearntId] = useState<number | null>(null);
	/** The card's results before the last answer, so "i was right" can tell if it is now learnt */
	const [recentBefore, setRecentBefore] = useState("");

	/** Move the streak on from `from` after a result, and set off its animation. */
	const scoreStreak = (correct: boolean, from: number) => {
		const id = Date.now();
		if (!correct) {
			setStreak(0);
			setStreakEvent({ id, kind: "miss", lost: from });
			return;
		}
		const n = from + 1;
		setStreak(n);
		setStreakEvent({ id, kind: "hit", tierUp: tierIndex(n) > tierIndex(from) });
	};

	const saveResult = (cardId: string, correct: boolean, replaceLast = false) => {
		recordCardResult(cardId, correct, replaceLast)
			.then(({ recent }) => setRecentById((m) => ({ ...m, [cardId]: recent })))
			.catch(() => {});
	};

	const start = (cards: LearnCard[], skip = skipLearnt, asReview = false) => {
		setReview(asReview);
		const dealt = asReview
			? cards.filter((c) => isLearnt(recentOf(c)))
			: skip
				? cards.filter((c) => !isLearnt(recentOf(c)))
				: cards;
		setSession(newSession(dealt, poolSize));
		setInput("");
		setVerdict(null);
		setPrompted(false);
		setBeforeResult(null);
	};

	// Deal once the pack loads
	const cardCount = pack?.cards?.length ?? 0;
	useEffect(() => {
		if (pack?.cards?.length) start(pack.cards, skipLearnt, review);
	}, [cardCount]); // eslint-disable-line react-hooks/exhaustive-deps

	useEffect(() => {
		inputRef.current?.focus();
	}, [session?.current, verdict, prompted]);

	if (isLoading) return <p>loading...</p>;
	if (error || !pack)
		return (
			<p className="text-red-600">
				pack not found.{" "}
				<Link to="/learn" className="underline">
					back
				</Link>
			</p>
		);
	if (!pack.cards?.length) return <p>this pack has no cards yet.</p>;
	if (!session) return null;
	const cards = pack.cards.filter((c) => !deleted.has(c.id));

	const current = session.current;
	const done = session.pool.length === 0;

	const record = (correct: boolean, given: string) => {
		const card = session.current?.card;
		const prev = card ? recentOf(card) : "";
		const nowLearnt = correct && becomesLearnt(prev);
		setBeforeResult(session);
		// When skipping learnt cards, one that just became learnt leaves the drill
		setSession(
			applyResult(session, correct, given, timesNeeded, review || (nowLearnt && skipLearnt)),
		);
		setLastGiven(given);
		setVerdict(correct ? "correct" : "incorrect");
		setStreakBefore(streak);
		scoreStreak(correct, streak);
		setRecentBefore(prev);
		setLearntId(nowLearnt ? Date.now() : null);
		if (card) saveResult(card.id, correct);
		const cardMode = card?.mode ?? pack.mode;
		const textMode = cardMode !== "map" && cardMode !== "picture";
		setSiblings(
			!correct && textMode && card
				? shuffle(cards.filter((c) => c.id !== card.id && plain(c.answer) === plain(card.answer)))
				: [],
		);
	};

	const next = () => {
		setSession((s) => (s ? { ...s, current: pickNext(s.pool, s.current?.card.id) } : s));
		setInput("");
		setVerdict(null);
		setPrompted(false);
		setShowHint(false);
		setLearntId(null);
	};

	const submit = async (e: React.FormEvent) => {
		e.preventDefault();
		if (!current || judging) return;
		if (verdict) return next();
		const given = input.trim();
		if (!given) return record(false, ""); // Enter on an empty box reveals the answer
		setJudging(true);
		try {
			const { verdict: v } = await judgeCard(current.card.id, given);
			// One "more specific?" retry per card, then a prompt counts as a miss
			if (v === "prompt" && !prompted) {
				setPrompted(true);
				// Kept so "my answer was right" can accept it instead of retrying
				setLastGiven(given);
				setInput("");
			} else {
				record(v === "correct", given);
			}
		} catch {
			// A failed request (e.g. the server restarting) says nothing about the answer: keep it to resend
			alert("couldn't reach the server to judge that — press enter to try again");
		} finally {
			setJudging(false);
		}
	};

	/** Too trivial to drill: delete the card for good and move on. */
	const removeCurrent = async () => {
		if (!current || !confirm(`Delete the card "${current.card.prompt}"?`)) return;
		const id = current.card.id;
		try {
			await deleteCard(id);
		} catch (err) {
			alert(err instanceof Error ? err.message : "could not delete the card");
			return;
		}
		setDeleted((d) => new Set(d).add(id));
		setSession((s) => (s ? removeCard(s, id) : s));
		setInput("");
		setVerdict(null);
		setPrompted(false);
		setShowHint(false);
		setBeforeResult(null);
		// Just the pack list's counts; refetching this pack would redeal the drill
		queryClient.invalidateQueries({ queryKey: ["learn"], exact: true });
	};
	const canDelete = current ? (current.card.mine ?? pack.mine) : false;

	/** The judge was too strict: redo the last answer as right. */
	const overrule = () => {
		if (!beforeResult) return;
		// The snapshot predates this miss, so only the card's earlier misses stay on record
		const nowLearnt = becomesLearnt(recentBefore);
		setSession(
			applyResult(beforeResult, true, lastGiven, timesNeeded, review || (nowLearnt && skipLearnt)),
		);
		setBeforeResult(null);
		setVerdict("correct");
		scoreStreak(true, streakBefore);
		setLearntId(nowLearnt ? Date.now() : null);
		if (current) saveResult(current.card.id, true, true);
	};

	const missed = [...session.missed.values()];
	// Cards in a cross-pack drill carry their own pack's mode and labels
	const card = current?.card;
	const mode = card?.mode ?? pack.mode;
	const topic = card?.topic ?? pack.topic;
	const promptKind = card?.promptKind ?? pack.promptKind;
	const answerKind = card?.answerKind ?? pack.answerKind;
	const isMap = mode === "map";
	const isPicture = mode === "picture";
	/** Modes where the prompt text is only a hint behind the map or picture */
	const hinted = isMap || isPicture;
	const point =
		current && current.card.lat != null && current.card.lng != null ? current.card : null;
	const numberInput = "border border-black px-1 w-14 font-mono";

	return (
		<div>
			<div className="flex justify-between items-baseline mb-2 gap-4">
				<div>
					<Link to="/learn" className="text-gray-500 hover:text-black">
						← learn
					</Link>
					<h1 className="font-bold mt-1">
						{pack.name}
						{pack.allowRepeats && <DupeTag className="ml-2 align-middle" />}
					</h1>
				</div>
				<div className="text-right whitespace-nowrap">
					{review
						? `reviewing learnt cards: ${session.attempts}/${session.total} done`
						: `${session.learned}/${session.total} learned`}{" "}
					· {session.right}/{session.attempts} right
				</div>
			</div>
			<div className="h-1 bg-gray-200 mb-4">
				<div
					className="h-1 bg-black transition-all"
					style={{ width: `${(session.learned / Math.max(1, session.total)) * 100}%` }}
				/>
			</div>

			<div className="flex flex-col-reverse md:flex-row gap-6">
				<div className="flex-1 min-w-0">
					{done && !verdict ? (
						<div className="mb-6">
							{review ? (
								<p className="mb-3 font-bold">
									reviewed {session.total}: {session.right} still learnt,{" "}
									{session.total - session.right} back to unlearnt
								</p>
							) : (
								<p className="mb-3 font-bold">
									all {session.total} learned in {session.attempts} answers (
									{Math.round((session.right / Math.max(1, session.attempts)) * 100)}% right)
								</p>
							)}
							<div className="flex gap-2 mb-4">
								{missed.length > 0 && (
									<button
										type="button"
										onClick={() => start(missed.map((m) => m.card))}
										className="border border-black px-3 py-1"
									>
										drill the {missed.length} you missed
									</button>
								)}
								<button
									type="button"
									onClick={() => start(cards, skipLearnt, review)}
									className="border border-black px-3 py-1"
								>
									start over
								</button>
							</div>
							{missed.length > 0 && (
								<ul>
									{missed.map((m) => (
										<li key={m.card.id} className="mb-1">
											{m.card.prompt} → <AnswerText answer={m.card.answer} />
											{m.given && <span className="text-gray-500"> (you said "{m.given}")</span>}
										</li>
									))}
								</ul>
							)}
						</div>
					) : current ? (
						<form onSubmit={submit} className="mb-6">
							{isMap && point && (
								<MapView
									lat={point.lat!}
									lng={point.lng!}
									zoom={point.zoom ?? 6}
									bounds={point.bounds}
									revealed={!!verdict}
								/>
							)}
							{isPicture && current.card.imageUrl && (
								<img
									src={current.card.imageUrl}
									alt=""
									className="max-h-[55vh] max-w-full mx-auto mb-4 border border-black"
								/>
							)}
							<p className="text-gray-500 mb-1">
								{hinted ? `${topic}?` : `${promptKind} → ${answerKind}?`}
								<span className="ml-3">
									{"●".repeat(Math.min(current.streak, timesNeeded))}
									{"○".repeat(Math.max(0, timesNeeded - current.streak))}
								</span>
							</p>
							{hinted ? (
								<p className="mb-4 text-gray-600">
									{showHint || verdict ? (
										<>hint: {current.card.prompt}</>
									) : (
										<button
											type="button"
											onClick={() => setShowHint(true)}
											className="underline hover:text-black"
										>
											show hint
										</button>
									)}
								</p>
							) : (
								<p className="text-xl mb-4">{current.card.prompt}</p>
							)}
							<div className="mb-2">
								<StreakOutline streak={streak} event={streakEvent}>
									<input
										ref={inputRef}
										value={input}
										onChange={(e) => setInput(e.target.value)}
										readOnly={!!verdict || judging}
										className="border border-transparent px-2 py-1 pr-10 w-full font-mono block outline-none"
										placeholder={
											prompted
												? "more specific?"
												: isMap
													? "what's here? (enter to reveal)"
													: isPicture
														? "what is it? (enter to reveal)"
														: `the ${answerKind} (enter to reveal)`
										}
										autoComplete="off"
									/>
								</StreakOutline>
							</div>
							{prompted && !verdict && (
								<p className="text-gray-600">
									more specific? (you said "{lastGiven}"){" "}
									<button
										type="button"
										onClick={() => record(true, lastGiven)}
										className="underline text-gray-500 hover:text-black"
									>
										that was right
									</button>
								</p>
							)}
							{canDelete && (
								<button
									type="button"
									onClick={removeCurrent}
									className="text-xs text-gray-400 hover:text-red-600 underline"
									title="too trivial? remove this card from the pack for good"
								>
									delete card
								</button>
							)}
							{verdict && (
								<div className="mt-2">
									<p className={verdict === "correct" ? "text-green-700" : "text-red-600"}>
										{verdict === "correct" ? "correct" : "incorrect"}:{" "}
										<AnswerText answer={current.card.answer} />
										{current.card.detail && (
											<span className="text-gray-500"> — {current.card.detail}</span>
										)}
										{verdict === "correct" && learntId && <LearntStamp seed={learntId} />}
									</p>
									{verdict === "incorrect" && siblings.length > 0 && (
										<div className="mt-3 pl-3 border-l-2 border-gray-300 text-gray-700">
											<p className="mb-1 text-gray-500">other {promptKind}s:</p>
											<ul className="list-disc ml-5 space-y-1">
												{siblings.map((c) => (
													<li key={c.id}>
														{c.prompt}
														{c.detail && <span className="text-gray-500"> — {c.detail}</span>}
													</li>
												))}
											</ul>
										</div>
									)}
									<div className="flex gap-3 mt-2 text-gray-500">
										<button type="submit" className="border border-black px-3 py-1 text-black">
											next (enter)
										</button>
										{verdict === "incorrect" && beforeResult && (
											<button
												type="button"
												onClick={overrule}
												className="hover:text-black underline"
											>
												i was right
											</button>
										)}
									</div>
								</div>
							)}
						</form>
					) : null}

					<button
						type="button"
						onClick={() => setShowCards((s) => !s)}
						className="text-gray-500 hover:text-black"
					>
						{showCards ? "hide" : "view"} all {cards.length} cards
					</button>
					{showCards && <CardList cards={cards} recentOf={recentOf} />}
				</div>

				<aside className="md:w-44 shrink-0 flex flex-row flex-wrap md:flex-col gap-3 text-gray-600">
					<label className="flex items-center gap-1">
						cycle
						<input
							type="number"
							min={1}
							value={poolSize}
							onChange={(e) => setPoolSize(Math.max(1, parseInt(e.target.value, 10) || 1))}
							className={numberInput}
						/>
						at once
					</label>
					<label className="flex items-center gap-1 flex-wrap">
						remove after
						<input
							type="number"
							min={1}
							max={5}
							value={timesNeeded}
							onChange={(e) =>
								setTimesNeeded(Math.min(5, Math.max(1, parseInt(e.target.value, 10) || 1)))
							}
							className={numberInput}
						/>
						right in a row
					</label>
					<button
						type="button"
						onClick={() => start(cards)}
						className="underline hover:text-black text-left"
					>
						restart
					</button>
					<button
						type="button"
						onClick={() => start(cards, skipLearnt, !review)}
						className="underline hover:text-black text-left"
						title="answer every learnt card once: right keeps it learnt, wrong puts it back"
					>
						{review
							? "stop reviewing"
							: `review the ${cards.filter((c) => isLearnt(recentOf(c))).length} learnt`}
					</button>
					<label className="flex items-center gap-1">
						<input
							type="checkbox"
							checked={skipLearnt}
							onChange={(e) => {
								setSkipLearnt(e.target.checked);
								start(cards, e.target.checked);
							}}
						/>
						skip learnt cards
					</label>
					<p>
						{(() => {
							const learnt = cards.filter((c) => isLearnt(recentOf(c))).length;
							const right = cards.reduce((n, c) => n + rightCount(recentOf(c)), 0);
							const max = RECENT_RESULTS * cards.length;
							return (
								<>
									<span className={`px-1.5 ${progressColor(right, max)}`}>
										{Math.round((right / max) * 100)}% progress
									</span>
									<br />
									{learnt}/{cards.length} learnt
								</>
							);
						})()}
						<br />
						<span className="text-xs text-gray-400">learnt = last 3 right</span>
					</p>
					<p>
						{session.pool.length} in rotation
						<br />
						{session.queue.length} to come
					</p>
				</aside>
			</div>
		</div>
	);
}
