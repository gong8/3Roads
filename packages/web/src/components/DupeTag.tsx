/** Marks a set made with repeated answers allowed. */
export function DupeTag({ className = "" }: { className?: string }) {
	return (
		<span
			className={`inline-block border border-amber-600 text-amber-700 text-xs font-normal px-1 leading-tight ${className}`}
			title="made with repeated answers allowed: an answer may appear more than once"
		>
			dupe
		</span>
	);
}
