import { getDb } from "@3roads/shared";

// Categories learn packs are filed under. The built-ins are the main quiz bowl subjects and are
// shared by everyone; users can add their own, which only they see.

export const MAX_CATEGORY_NAME_LENGTH = 40;

const BUILTIN_NAMES = [
	"Biology",
	"Chemistry",
	"Physics",
	"Maths",
	"Computer Science",
	"British Literature",
	"American Literature",
	"World Literature",
	"Poetry",
	"British History",
	"American History",
	"European History",
	"World History",
	"Geography",
	"Mythology",
	"Philosophy",
	"Visual Fine Arts",
	"Auditory Fine Arts",
	"Other Fine Arts",
];

/** Stable id for a built-in, so it can be referred to before and after seeding: "builtin-british-history" */
export const builtinId = (name: string) => `builtin-${name.toLowerCase().replace(/\s+/g, "-")}`;

/** Create any missing built-ins and keep their names and order current. */
export async function ensureBuiltinCategories(): Promise<void> {
	const db = getDb();
	await db.$transaction(
		BUILTIN_NAMES.map((name, position) =>
			db.learnCategory.upsert({
				where: { id: builtinId(name) },
				create: { id: builtinId(name), name, position },
				update: { name, position },
			}),
		),
	);
}

/** Categories a user can file packs under: the built-ins, then their own. */
export const visibleCategories = (userId: string) => ({
	OR: [{ ownerId: null }, { ownerId: userId }],
});
