import type { LearnKind } from "../hooks/useLearn";

/** The "any kind" choice: trains every card, whatever its kind */
export const ANY_KIND = "any";

/** Kinds in tree order with their depth, for an indented list. */
function withDepth(kinds: LearnKind[]): { kind: LearnKind; depth: number }[] {
	const depth = new Map<string, number>();
	return kinds.map((kind) => {
		const d = kind.parentId ? (depth.get(kind.parentId) ?? 0) + 1 : 0;
		depth.set(kind.id, d);
		return { kind, depth: d };
	});
}

/** A picker over the fixed kind tree, indented so "painting" sits under "artwork". */
export function KindSelect({
	kinds,
	value,
	onChange,
	placeholder,
	className,
	exclude = [],
	anyLabel,
}: {
	kinds: LearnKind[];
	value: string;
	onChange: (id: string) => void;
	placeholder: string;
	className?: string;
	/** Kinds not offered here, e.g. "map location" when choosing what a text card shows */
	exclude?: string[];
	/** Label for an extra ANY_KIND option matching every card, e.g. "anything" */
	anyLabel?: string;
}) {
	return (
		<select value={value} onChange={(e) => onChange(e.target.value)} className={className}>
			<option value="">{placeholder}</option>
			{anyLabel && <option value={ANY_KIND}>{anyLabel}</option>}
			{withDepth(kinds)
				.filter(({ kind }) => !exclude.includes(kind.id))
				.map(({ kind, depth }) => (
					<option key={kind.id} value={kind.id}>
						{"   ".repeat(depth)}
						{kind.name}
					</option>
				))}
		</select>
	);
}
