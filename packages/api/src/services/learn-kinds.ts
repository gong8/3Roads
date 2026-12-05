import { getDb } from "@3roads/shared";

// The fixed vocabulary for what a learn card shows and what the player names ("painting" → "artist").
// Kinds form a tree: each has at most one parent, and a filter or drill on a kind includes
// everything under it ("artwork" covers paintings and sculptures). Packs use the most specific
// kind that fits all their cards. Every name must be unique: one kind per idea, no synonyms.

type Tree = { [name: string]: Tree };

const KINDS: Tree = {
	person: {
		artist: { sculptor: {}, architect: {}, photographer: {} },
		author: { poet: {}, novelist: {}, playwright: {}, essayist: {} },
		musician: { composer: {}, performer: {}, conductor: {} },
		ruler: { monarch: {}, president: {}, "prime minister": {}, pope: {} },
		scientist: {
			physicist: {},
			chemist: {},
			biologist: {},
			mathematician: {},
			"computer scientist": {},
			astronomer: {},
		},
		philosopher: {},
		"military leader": {},
		explorer: {},
		"religious figure": {},
		"historical figure": {},
		"film director": {},
		"fictional character": {},
		"mythological figure": { deity: {}, "mythological hero": {}, "mythological creature": {} },
	},
	work: {
		artwork: { painting: {}, sculpture: {}, building: {} },
		"literary work": { poem: {}, novel: {}, play: {}, "short story": {}, essay: {} },
		"musical work": { symphony: {}, opera: {}, concerto: {}, ballet: {}, song: {} },
		"philosophical work": {},
		"religious text": {},
		film: {},
		"scientific work": {},
	},
	object: {
		currency: {},
		"award or medal": {},
		"musical instrument": {},
		vehicle: {},
		weapon: {},
		artefact: {},
	},
	"text excerpt": { quote: {}, "opening line": {} },
	event: {
		war: {},
		battle: {},
		treaty: {},
		revolution: {},
		rebellion: {},
		"political event": {},
		disaster: {},
		discovery: {},
		invention: {},
	},
	place: {
		country: {},
		city: {},
		region: {},
		continent: {},
		river: {},
		lake: {},
		"sea or ocean": {},
		"mountain or range": {},
		island: {},
		desert: {},
		landmark: {},
		empire: {},
	},
	group: {
		dynasty: {},
		"political party": {},
		organisation: {},
		"ethnic group": {},
		"art or literary movement": {},
		religion: {},
	},
	concept: {
		"scientific law": {},
		theorem: {},
		equation: {},
		"unit of measure": {},
		"chemical element": {},
		"chemical compound": {},
		"subatomic particle": {},
		"chemical reaction": {},
		"organ or body part": {},
		disease: {},
		species: {},
		algorithm: {},
		"programming language": {},
		"philosophical idea": {},
		"political idea": {},
		language: {},
		"musical term": {},
	},
	date: {},
	// What map and picture packs show
	"map location": {},
	image: {},
};

/** "prime minister" → "prime-minister" */
export const kindId = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-");

function flatten(
	tree: Tree,
	parentId: string | null,
	out: { id: string; name: string; parentId: string | null; position: number }[],
) {
	for (const [name, children] of Object.entries(tree)) {
		const id = kindId(name);
		if (out.some((k) => k.id === id)) throw new Error(`duplicate learn kind "${name}"`);
		out.push({ id, name, parentId, position: out.length });
		flatten(children, id, out);
	}
	return out;
}

/** Every kind, parents before children, in display order (depth-first). */
export const ALL_KINDS = flatten(KINDS, null, []);

/** Create or update the kinds; one unused before is kept rather than break a pack that points at it. */
export async function ensureKinds(): Promise<void> {
	const db = getDb();
	// Parents first, so each child's parent exists when it is written
	for (const k of ALL_KINDS) {
		await db.learnKind.upsert({ where: { id: k.id }, create: k, update: k });
	}
}

/** The kind and every kind under it. */
export function kindAndDescendants(id: string): string[] {
	const ids = [id];
	for (let i = 0; i < ids.length; i++) {
		for (const k of ALL_KINDS) if (k.parentId === ids[i]) ids.push(k.id);
	}
	return ids;
}

export const isKind = (id: unknown): id is string =>
	typeof id === "string" && ALL_KINDS.some((k) => k.id === id);
export const kindName = (id: string) => ALL_KINDS.find((k) => k.id === id)?.name ?? id;
