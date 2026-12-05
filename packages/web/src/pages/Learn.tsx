import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { DupeTag } from "../components/DupeTag";
import { ANY_KIND, KindSelect } from "../components/KindSelect";
import { ModelSelect, useModelChoice } from "../components/ModelSelect";
import {
	kindAndDescendants,
	type LearnCategory,
	type LearnPack,
	RECENT_RESULTS,
	useCreateLearnCategory,
	useCreateLearnPack,
	useDeleteLearnPack,
	useLearnCategories,
	useLearnKinds,
	useLearnPacks,
	useUpdateLearnPack,
} from "../hooks/useLearn";
import { formatCost, progressColor } from "../lib/format";
import { guessCategory } from "../lib/guess-category";

const NEW_CATEGORY = "__new";

/** A category picker whose last option makes a new category (only the user sees it). */
function CategorySelect({
	categories,
	value,
	onChange,
	className,
	placeholder,
}: {
	categories: LearnCategory[];
	value: string;
	onChange: (id: string) => void;
	className?: string;
	placeholder?: string;
}) {
	const create = useCreateLearnCategory();
	const choose = (id: string) => {
		if (id !== NEW_CATEGORY) return onChange(id);
		const name = prompt("New category name")?.trim();
		if (name) create.mutate(name, { onSuccess: (c) => onChange(c.id) });
	};
	return (
		<select value={value} onChange={(e) => choose(e.target.value)} className={className}>
			{placeholder !== undefined && <option value="">{placeholder}</option>}
			{categories.map((c) => (
				<option key={c.id} value={c.id}>
					{c.name}
				</option>
			))}
			<option value={NEW_CATEGORY}>+ new category…</option>
		</select>
	);
}

/** Match MAX_ANSWERS and MAX_CARDS_PER_ANSWER on the server. */
const MAX_ANSWERS = 40;
const MAX_CARDS_PER_ANSWER = 30;
/** Match MAX_MAP_CARDS and MAX_PICTURE_CARDS on the server. */
const MAX_MAP_CARDS = 100;

/** What map and picture packs always show; never chosen by hand */
const FIXED_PROMPT_KINDS = ["map-location", "image"];

const clamp = (s: string, max: number) => Math.min(max, Math.max(1, parseInt(s, 10) || 1));

function NewPackForm() {
	const [mode, setMode] = useState<"cards" | "map" | "picture">("cards");
	const [countStr, setCountStr] = useState("20");
	const count = clamp(countStr, MAX_MAP_CARDS);
	const [topic, setTopic] = useState("");
	const [promptKindId, setPromptKindId] = useState("");
	const [answerKindId, setAnswerKindId] = useState("");
	const { data: kinds = [] } = useLearnKinds();
	const kindName = (id: string) => kinds.find((k) => k.id === id)?.name ?? "";
	const [answerCountStr, setAnswerCountStr] = useState("20");
	const [cardsPerAnswerStr, setCardsPerAnswerStr] = useState("15");
	const [allowRepeats, setAllowRepeats] = useState(false);
	/** Important answers get more cards, minor ones fewer; "cards each" becomes the most any gets */
	const [varyCards, setVaryCards] = useState(true);
	const [totalCardsStr, setTotalCardsStr] = useState("150");
	const totalCards = clamp(totalCardsStr, MAX_ANSWERS * MAX_CARDS_PER_ANSWER);
	const answerCount = clamp(answerCountStr, MAX_ANSWERS);
	const cardsPerAnswer = clamp(cardsPerAnswerStr, MAX_CARDS_PER_ANSWER);
	const modelChoice = useModelChoice();
	const create = useCreateLearnPack();
	const { data: categories = [] } = useLearnCategories();
	/** The category the user picked; until they pick one, the guess from what they've typed is used */
	const [pickedCategory, setPickedCategory] = useState<string | null>(null);
	const categoryId =
		pickedCategory ??
		guessCategory(categories, {
			topic,
			promptKind: kindName(promptKindId),
			answerKind: kindName(answerKindId),
			mode,
		}) ??
		"";

	const isMap = mode === "map";
	const isPicture = mode === "picture";
	/** Map and picture packs just take a topic and a count */
	const simple = isMap || isPicture;
	const ready =
		topic.trim() &&
		answerKindId &&
		(simple || promptKindId) &&
		categoryId &&
		modelChoice.model &&
		!modelChoice.needsChatGPT;

	const submit = (e: React.FormEvent) => {
		e.preventDefault();
		if (!ready) return;
		const body = simple
			? { mode, topic: topic.trim(), count, model: modelChoice.model, categoryId, answerKindId }
			: {
					mode,
					topic: topic.trim(),
					promptKindId,
					answerKindId,
					answerCount,
					cardsPerAnswer,
					varyCards: varyCards || undefined,
					totalCards: varyCards ? totalCards : undefined,
					model: modelChoice.model,
					categoryId,
					allowRepeats: allowRepeats || undefined,
				};
		create.mutate(body, {
			onSuccess: () => {
				setTopic("");
				setPickedCategory(null);
			},
		});
	};

	const input = "border border-black px-2 py-1 font-mono";
	return (
		<form onSubmit={submit} className="mb-8">
			<div className="mb-3 flex gap-3">
				{(["cards", "map", "picture"] as const).map((m) => (
					<button
						key={m}
						type="button"
						onClick={() => setMode(m)}
						className={mode === m ? "font-bold underline" : "text-gray-500 hover:text-black"}
					>
						{m}
					</button>
				))}
			</div>
			<div className="mb-3">
				<label className="block mb-1">topic</label>
				<input
					value={topic}
					onChange={(e) => setTopic(e.target.value)}
					maxLength={80}
					className={`${input} w-full`}
					placeholder={
						isMap
							? "e.g. Second largest city in country, African lakes, Capitals of Europe"
							: isPicture
								? "e.g. Impressionist paintings, Gothic cathedrals, Renaissance sculptures"
								: "e.g. European paintings, Napoleonic Wars, Romantic composers"
					}
				/>
			</div>
			{simple ? (
				<div className="mb-3 flex flex-wrap gap-3 items-end">
					<div>
						<label className="block mb-1">you name a</label>
						<KindSelect
							kinds={kinds}
							value={answerKindId}
							onChange={setAnswerKindId}
							placeholder="choose…"
							exclude={FIXED_PROMPT_KINDS}
							className={input}
						/>
					</div>
					<div>
						<label className="block mb-1">
							{isMap ? "places" : "pictures"}{" "}
							<span className="text-gray-400">(1–{MAX_MAP_CARDS})</span>
						</label>
						<input
							type="number"
							value={countStr}
							min={1}
							max={MAX_MAP_CARDS}
							onChange={(e) => setCountStr(e.target.value)}
							onBlur={() => setCountStr(String(count))}
							className={`${input} w-20`}
						/>
					</div>
				</div>
			) : (
				<>
					<div className="mb-3 flex flex-wrap gap-3 items-end">
						<div>
							<label className="block mb-1">you're shown a</label>
							<KindSelect
								kinds={kinds}
								value={promptKindId}
								onChange={setPromptKindId}
								placeholder="choose…"
								exclude={FIXED_PROMPT_KINDS}
								className={input}
							/>
						</div>
						<span className="pb-1">→</span>
						<div>
							<label className="block mb-1">you name its</label>
							<KindSelect
								kinds={kinds}
								value={answerKindId}
								onChange={setAnswerKindId}
								placeholder="choose…"
								exclude={FIXED_PROMPT_KINDS}
								className={input}
							/>
						</div>
					</div>
					{varyCards && (
						<div className="mb-3">
							<label className="block mb-1">
								cards{" "}
								<span className="text-gray-400">(about; split between answers by importance)</span>
							</label>
							<input
								type="number"
								value={totalCardsStr}
								min={1}
								max={MAX_ANSWERS * MAX_CARDS_PER_ANSWER}
								onChange={(e) => setTotalCardsStr(e.target.value)}
								onBlur={() => setTotalCardsStr(String(totalCards))}
								className={`${input} w-24`}
							/>
						</div>
					)}
					{!varyCards && (
						<div className="mb-3 flex flex-wrap gap-3 items-end">
							<div>
								<label className="block mb-1">
									answers <span className="text-gray-400">(1–{MAX_ANSWERS})</span>
								</label>
								<input
									type="number"
									value={answerCountStr}
									min={1}
									max={MAX_ANSWERS}
									onChange={(e) => setAnswerCountStr(e.target.value)}
									onBlur={() => setAnswerCountStr(String(answerCount))}
									className={`${input} w-20`}
								/>
							</div>
							<span className="pb-1">×</span>
							<div>
								<label className="block mb-1">
									cards each <span className="text-gray-400">(up to {MAX_CARDS_PER_ANSWER})</span>
								</label>
								<input
									type="number"
									value={cardsPerAnswerStr}
									min={1}
									max={MAX_CARDS_PER_ANSWER}
									onChange={(e) => setCardsPerAnswerStr(e.target.value)}
									onBlur={() => setCardsPerAnswerStr(String(cardsPerAnswer))}
									className={`${input} w-20`}
								/>
							</div>
							<span className="pb-1 text-gray-600">≈ {answerCount * cardsPerAnswer} cards</span>
						</div>
					)}
					<div className="mb-2">
						<label className="text-sm flex items-center gap-2">
							<input
								type="checkbox"
								checked={varyCards}
								onChange={(e) => setVaryCards(e.target.checked)}
							/>
							vary cards by importance
							<span className="text-gray-400">
								(major answers get the most, minor ones just a few)
							</span>
						</label>
					</div>
					<div className="mb-3">
						<label className="text-sm flex items-center gap-2">
							<input
								type="checkbox"
								checked={allowRepeats}
								onChange={(e) => setAllowRepeats(e.target.checked)}
							/>
							allow repeated cards
							<span className="text-gray-400">
								(may repeat cards from your earlier packs; marked <DupeTag />)
							</span>
						</label>
					</div>
				</>
			)}
			<div className="mb-3">
				<label className="block mb-1">category</label>
				<CategorySelect
					categories={categories}
					value={categoryId}
					onChange={setPickedCategory}
					className={input}
					placeholder="choose a category"
				/>
			</div>
			<div className="mb-3">
				<label className="block mb-1">model</label>
				<ModelSelect choice={modelChoice} disabled={create.isPending} />
			</div>
			<button
				type="submit"
				disabled={!ready || create.isPending}
				className="border border-black px-3 py-1 disabled:text-gray-400 disabled:border-gray-400"
			>
				{create.isPending ? "starting..." : "generate pack"}
			</button>
			{create.error && <p className="text-red-600 mt-2">error: {create.error.message}</p>}
		</form>
	);
}

const UNCATEGORISED = "none";

/** One drill over every card, from any pack, whose answer (or prompt) is a kind or one under it. */
function TrainByKind({ packs }: { packs: LearnPack[] }) {
	const { data: kinds = [] } = useLearnKinds();
	const navigate = useNavigate();
	const [kind, setKind] = useState("");
	const [side, setSide] = useState<"answer" | "prompt">("answer");
	const [unlearntOnly, setUnlearntOnly] = useState(false);
	const kindSet = kind && kind !== ANY_KIND ? kindAndDescendants(kinds, kind) : null;
	const cards = packs
		.filter((p) => {
			if (p.status !== "complete" || !kind) return false;
			if (kind === ANY_KIND) return true;
			const id = side === "answer" ? p.answerKindId : p.promptKindId;
			return !!kindSet && !!id && kindSet.has(id);
		})
		.reduce((n, p) => n + (p.cardCount ?? 0) - (unlearntOnly ? (p.learntCount ?? 0) : 0), 0);
	const select = "border border-black px-1 font-mono";
	const allUnlearnt = packs
		.filter((p) => p.status === "complete")
		.reduce((n, p) => n + (p.cardCount ?? 0) - (p.learntCount ?? 0), 0);
	const allLearnt = packs
		.filter((p) => p.status === "complete")
		.reduce((n, p) => n + (p.learntCount ?? 0), 0);
	return (
		<div className="border-t border-black pt-4 mb-6">
			<button
				type="button"
				disabled={allUnlearnt === 0}
				onClick={() => navigate(`/learn/kind/${ANY_KIND}/answer?unlearnt=1`)}
				className="mb-3 border-2 border-black px-4 py-2 font-bold hover:bg-black hover:text-white disabled:text-gray-400 disabled:border-gray-400 disabled:hover:bg-transparent"
			>
				{allUnlearnt > 0
					? `practise everything unlearnt (${allUnlearnt} cards)`
					: "everything learnt!"}
			</button>
			{allLearnt > 0 && (
				<button
					type="button"
					onClick={() => navigate(`/learn/kind/${ANY_KIND}/answer?review=1`)}
					className="mb-3 ml-2 border border-black px-4 py-2 hover:bg-black hover:text-white"
					title="answer every learnt card once: right keeps it learnt, wrong puts it back"
				>
					review everything learnt ({allLearnt} cards)
				</button>
			)}
			<form
				onSubmit={(e) => {
					e.preventDefault();
					if (cards > 0)
						navigate(`/learn/kind/${kind}/${side}${unlearntOnly ? "?unlearnt=1" : ""}`);
				}}
				className="flex flex-wrap items-center gap-2"
			>
				<span className="font-bold">train every card where the</span>
				<select
					value={side}
					onChange={(e) => setSide(e.target.value as typeof side)}
					className={select}
				>
					<option value="answer">answer</option>
					<option value="prompt">prompt</option>
				</select>
				<span>is a</span>
				<KindSelect
					kinds={kinds}
					value={kind}
					onChange={setKind}
					placeholder="choose…"
					anyLabel="anything"
					className={select}
				/>
				<label className="flex items-center gap-1 text-gray-600">
					<input
						type="checkbox"
						checked={unlearntOnly}
						onChange={(e) => setUnlearntOnly(e.target.checked)}
					/>
					only ones I haven't learnt
				</label>
				<button
					type="submit"
					disabled={cards === 0}
					className="border border-black px-3 py-1 disabled:text-gray-400 disabled:border-gray-400"
				>
					{kind ? (cards > 0 ? `start (${cards} cards)` : "no cards") : "start"}
				</button>
			</form>
		</div>
	);
}

export function Learn() {
	const { data: packs = [], isLoading } = useLearnPacks();
	const { data: categories = [] } = useLearnCategories();
	const update = useUpdateLearnPack();
	const remove = useDeleteLearnPack();
	/** A category id, UNCATEGORISED, or null for all */
	const [filter, setFilter] = useState<string | null>(null);
	const [search, setSearch] = useState("");
	const { data: kinds = [] } = useLearnKinds();
	/** Only packs that show or name this kind (or one under it) */
	const [kindFilter, setKindFilter] = useState("");
	const [kindSide, setKindSide] = useState<"either" | "prompt" | "answer">("either");
	const kindSet = kindFilter ? kindAndDescendants(kinds, kindFilter) : null;
	const shows = (p: LearnPack) => !!kindSet && !!p.promptKindId && kindSet.has(p.promptKindId);
	const names = (p: LearnPack) => !!kindSet && !!p.answerKindId && kindSet.has(p.answerKindId);
	const kindMatch = (p: LearnPack) =>
		!kindSet ||
		(kindSide === "prompt" ? shows(p) : kindSide === "answer" ? names(p) : shows(p) || names(p));
	const kindOf = (id: string | null, fallback: string) =>
		kinds.find((k) => k.id === id)?.name ?? fallback;

	const known = new Set(categories.map((c) => c.id));
	const categoryOf = (p: LearnPack) =>
		p.categoryId && known.has(p.categoryId) ? p.categoryId : UNCATEGORISED;
	const nameOf = (id: string) => categories.find((c) => c.id === id)?.name ?? "uncategorised";
	/** Filter options: only categories that have packs, in the categories' order */
	const categoryOptions = [...categories.map((c) => c.id), UNCATEGORISED]
		.map((id) => ({ id, count: packs.filter((p) => categoryOf(p) === id).length }))
		.filter((c) => c.count > 0);
	const query = search.trim().toLowerCase();
	const shown = packs.filter(
		(p) =>
			(!filter || categoryOf(p) === filter) &&
			kindMatch(p) &&
			(!query || `${p.name} ${p.topic}`.toLowerCase().includes(query)),
	);

	return (
		<div>
			<NewPackForm />
			<TrainByKind packs={packs} />
			<div className="border-t border-black pt-4">
				{isLoading ? (
					<p>loading...</p>
				) : !packs.length ? (
					<p className="text-gray-500">no packs yet</p>
				) : (
					<>
						<input
							value={search}
							onChange={(e) => setSearch(e.target.value)}
							placeholder="search packs"
							className="border border-black px-2 py-1 font-mono w-full mb-2"
						/>
						<div className="flex flex-wrap items-center gap-2 mb-2 text-gray-600">
							<span>category</span>
							<select
								value={filter ?? ""}
								onChange={(e) => setFilter(e.target.value || null)}
								className="border border-gray-400 px-1"
							>
								<option value="">all ({packs.length})</option>
								{categoryOptions.map((c) => (
									<option key={c.id} value={c.id}>
										{nameOf(c.id)} ({c.count})
									</option>
								))}
							</select>
						</div>
						<div className="flex flex-wrap items-center gap-2 mb-3 text-gray-600">
							<span>packs that</span>
							<select
								value={kindSide}
								onChange={(e) => setKindSide(e.target.value as typeof kindSide)}
								className="border border-gray-400 px-1"
							>
								<option value="either">show or name</option>
								<option value="prompt">show</option>
								<option value="answer">name</option>
							</select>
							<KindSelect
								kinds={kinds}
								value={kindFilter}
								onChange={setKindFilter}
								placeholder="anything"
								className="border border-gray-400 px-1"
							/>
						</div>
						<p className="text-gray-500 text-xs mb-1">
							{shown.length} {shown.length === 1 ? "pack" : "packs"},{" "}
							{shown.reduce((n, p) => n + (p.cardCount ?? 0), 0)} cards
						</p>
						<table className="w-full text-left border-collapse">
							<thead>
								<tr className="border-b border-black">
									<th className="py-1 pr-4">pack</th>
									<th className="py-1 pr-4">form</th>
									<th className="py-1 pr-4">category</th>
									<th className="py-1 text-center px-4">cards</th>
									<th
										className="py-1 text-center px-4"
										title="right answers in each card's last 3 tries, out of 3 per card"
									>
										progress
									</th>
									<th className="py-1 text-right px-4">cost</th>
									<th className="py-1 w-16" />
								</tr>
							</thead>
							<tbody>
								{shown.map((p) => (
									<tr key={p.id} className="border-b border-gray-300">
										<td className="py-1 pr-4 break-words">
											{p.status === "complete" ? (
												<Link to={`/learn/${p.id}`} className="underline">
													{p.name}
												</Link>
											) : (
												p.name
											)}
											{p.allowRepeats && <DupeTag className="ml-2" />}
											{p.status === "generating" && (
												<span className="ml-2 text-xs text-gray-500 italic">generating…</span>
											)}
											{p.status === "error" && (
												<span className="ml-2 text-xs text-red-600">{p.error ?? "failed"}</span>
											)}
											{p.status === "complete" && p.error && (
												<span className="ml-2 text-xs text-gray-500">({p.error})</span>
											)}
										</td>
										<td className="py-1 pr-4 text-gray-600 whitespace-nowrap">
											{kindOf(p.promptKindId, p.promptKind)} →{" "}
											{kindOf(p.answerKindId, p.answerKind)}
										</td>
										<td className="py-1 pr-4 text-gray-600 whitespace-nowrap">
											{p.mine ? (
												<CategorySelect
													categories={categories}
													value={categoryOf(p) === UNCATEGORISED ? "" : categoryOf(p)}
													onChange={(categoryId) => update.mutate({ id: p.id, categoryId })}
													className="bg-transparent max-w-40"
													placeholder={categoryOf(p) === UNCATEGORISED ? "choose…" : undefined}
												/>
											) : (
												nameOf(categoryOf(p))
											)}
										</td>
										<td className="py-1 text-center px-4">{p.cardCount ?? 0}</td>
										<td className="py-1 text-center px-4">
											{p.cardCount ? (
												<span
													className={`px-1.5 text-xs ${progressColor(p.recentRight ?? 0, RECENT_RESULTS * p.cardCount)}`}
													title={`${p.recentRight ?? 0} right of the last ${RECENT_RESULTS} tries on ${p.cardCount} cards`}
												>
													{Math.round(
														((p.recentRight ?? 0) / (RECENT_RESULTS * p.cardCount)) * 100,
													)}
													%
												</span>
											) : (
												"—"
											)}
										</td>
										<td className="py-1 text-right px-4">
											{p.cost != null ? formatCost(p.cost) : "—"}
										</td>
										<td className="py-1 text-right whitespace-nowrap">
											{p.mine && (
												<button
													type="button"
													onClick={() => confirm(`Delete "${p.name}"?`) && remove.mutate(p.id)}
													className="text-xs text-gray-500 hover:text-black"
												>
													delete
												</button>
											)}
										</td>
									</tr>
								))}
							</tbody>
						</table>
						{shown.length === 0 && <p className="text-gray-500 mt-2">no packs match</p>}
					</>
				)}
			</div>
		</div>
	);
}
