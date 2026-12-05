import type { CSSProperties } from "react";

const SPARKS = 14;

/**
 * A gold "learnt" stamp that slams in with sparks, shown when the answer just given made the card
 * learnt (its last three results all right). `seed` changes each time so it replays.
 */
export function LearntStamp({ seed }: { seed: number }) {
	return (
		<span key={seed} className="relative ml-3 inline-block align-middle" aria-live="polite">
			<span className="learnt-anim-stamp inline-block rounded border-2 px-2 py-0.5 text-xs font-bold uppercase tracking-widest learnt-stamp">
				★ learnt
			</span>
			<span className="pointer-events-none absolute left-1/2 top-1/2" aria-hidden>
				{Array.from({ length: SPARKS }, (_, i) => {
					const angle = (i / SPARKS) * Math.PI * 2;
					const dist = 34 + (i % 3) * 12;
					const style = {
						"--dx": `${Math.cos(angle) * dist}px`,
						"--dy": `${Math.sin(angle) * dist * 0.6}px`,
						animationDelay: `${180 + (i % 4) * 30}ms`,
					} as CSSProperties;
					return (
						<span
							// biome-ignore lint/suspicious/noArrayIndexKey: a fixed set of sparks, never reordered
							key={i}
							className="learnt-anim-spark absolute block h-1.5 w-1.5 -ml-[3px] -mt-[3px] rounded-full"
							style={style}
						/>
					);
				})}
			</span>
		</span>
	);
}
