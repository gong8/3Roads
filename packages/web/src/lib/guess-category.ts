import type { LearnCategory } from "../hooks/useLearn";

// A first guess at a new pack's category from what the user typed, so the picker is usually
// right already. Only a guess: the user can always pick another.

/** Keyword patterns for the built-ins, checked in order; the first that matches wins. */
const RULES: [RegExp, string][] = [
	[/\bpoe(m|t|try|tic)s?\b|\bsonnets?\b|\bodes?\b|\bverse\b|\bstanza/, "Poetry"],
	[/\bmyth|\bgods?\b|\bgoddess|\blegend|\bnorse\b|\bolympian|\bdeit(y|ies)\b/, "Mythology"],
	[/philosoph|\bethics\b|\bmetaphysic|\bepistemolog/, "Philosophy"],
	[
		/\bcompos(er|ition)|\bsymphon|\bopera|\bmusic|\bconcerto|\bsonata|\bsong|\bballet score|\balbum/,
		"Auditory Fine Arts",
	],
	[
		/\bpaint|\bartwork|\bart work|\bartists?\b|\bsculpt|\bvisual art|\bimpressionis|\brenaissance art|\bmuseum/,
		"Visual Fine Arts",
	],
	[
		/\barchitect|\bfilm|\bmovie|\bdirector|\bdance|\bballet|\btheat(re|er)|\bplaywright|\bphotograph/,
		"Other Fine Arts",
	],
	[
		/\bcells?\b|\bgenes?\b|\bgenetic|\borganism|\banatom|\bspecies|\bbiolog|\benzyme|\bprotein|\bdisease|\banimals?\b|\bplants?\b|\bbones?\b/,
		"Biology",
	],
	[/\bchemi|\belements?\b|\bcompounds?\b|\bmolecul|\breactions?\b|\bacids?\b/, "Chemistry"],
	[
		/\bphysic|\bparticle|\bforces?\b|\bquantum|\brelativity|\bthermodynamic|\bastronom|\bplanet/,
		"Physics",
	],
	[/\bmath|\btheorem|\bequation|\bgeometr|\balgebra|\bcalculus|\bnumber theory/, "Maths"],
	[/\bcomput|\balgorithm|\bprogramm|\bsoftware|\bcoding\b/, "Computer Science"],
	[
		/\brivers?\b|\bcapitals?\b|\bcountr(y|ies)\b|\bcit(y|ies)\b|\bislands?\b|\blakes?\b|\bmountains?\b|\bseas?\b|\bdeserts?\b|\bregions?\b|\bprovinces?\b|\bgeograph/,
		"Geography",
	],
];

const HISTORY =
	/\bwars?\b|\bbattles?\b|\bmonarchs?\b|\bkings?\b|\bqueens?\b|\bempires?\b|\bdynast|\bhistor|\brevolution|\btreat(y|ies)\b|\bpresidents?\b|\bprime ministers?\b|\bpopes?\b/;
const LITERATURE =
	/\bnovels?\b|\bbooks?\b|\bauthors?\b|\bwriters?\b|\bliterat|\bfiction|\bcharacters?\b|\bplays?\b/;
const BRITISH =
	/\bbritish\b|\bbritain\b|\benglish\b|\bengland\b|\buk\b|\bscottish\b|\bwelsh\b|\birish\b|\bvictorian\b|\btudor/;
const AMERICAN = /\bamerican?\b|\bus\b|\busa\b|\bunited states\b/;
const EUROPEAN =
	/\beurop|\bfrench\b|\bfrance\b|\bgerman|\bital|\bspanish\b|\bspain\b|\brussia|\bnapoleon|\broman\b|\bgreek\b/;

function guessName(text: string, mode: string): string | null {
	if (mode === "map") return "Geography";
	for (const [pattern, name] of RULES) if (pattern.test(text)) return name;
	const region = BRITISH.test(text) ? "British" : AMERICAN.test(text) ? "American" : null;
	if (HISTORY.test(text))
		return region
			? `${region} History`
			: EUROPEAN.test(text)
				? "European History"
				: "World History";
	if (LITERATURE.test(text)) return region ? `${region} Literature` : "World Literature";
	return mode === "picture" ? "Visual Fine Arts" : null;
}

/** The id of the likeliest category, or null when nothing fits. */
export function guessCategory(
	categories: LearnCategory[],
	fields: { topic: string; promptKind?: string; answerKind?: string; mode: string },
): string | null {
	const text = [fields.topic, fields.promptKind, fields.answerKind].join(" ").toLowerCase();
	// The user's own categories first: one named in the topic is the strongest signal
	const own = categories.find((c) => c.mine && text.includes(c.name.toLowerCase()));
	if (own) return own.id;
	const name = guessName(text, fields.mode);
	return categories.find((c) => c.name === name)?.id ?? null;
}
