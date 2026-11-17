// Helpers for reading JSON out of model replies, which may wrap it in prose or markdown fences.

/** The first {...} object in a reply. */
export function parseJson<T>(raw: string): T {
	const match = raw.match(/\{[\s\S]*\}/);
	if (!match) throw new Error("no JSON object in response");
	return JSON.parse(match[0]) as T;
}

/** The first [...] array in a reply. */
export function parseJsonArray<T>(raw: string): T[] {
	const match = raw.match(/\[[\s\S]*\]/);
	if (!match) throw new Error("no JSON array in response");
	const parsed = JSON.parse(match[0]);
	if (!Array.isArray(parsed)) throw new Error("not a JSON array");
	return parsed as T[];
}

/** A model-supplied field as a finite number, or NaN. */
export const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : Number.NaN);
/** A model-supplied field as a trimmed string, or "". */
export const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
