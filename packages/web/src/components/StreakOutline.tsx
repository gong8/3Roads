import { type CSSProperties, type ReactNode, useEffect, useRef } from "react";

/** Streak tiers, lowest first: each colours the answer box's outline, and reaching one sets off a burst. */
const STREAK_TIERS = [
	{ min: 0, width: 1, color: "var(--color-black)" },
	{ min: 2, width: 2, color: "oklch(0.85 0.15 95)" },
	{ min: 4, width: 2, color: "oklch(0.78 0.16 80)" },
	{ min: 6, width: 2, color: "oklch(0.72 0.2 50)" },
	{ min: 8, width: 3, color: "oklch(0.68 0.22 35)" },
	{ min: 11, width: 3, color: "oklch(0.65 0.24 20)" },
	{ min: 14, width: 3, color: "oklch(0.65 0.24 350)" },
	{ min: 17, width: 3, color: "oklch(0.62 0.25 310)" },
	{ min: 21, width: 3, color: "oklch(0.62 0.2 260)" },
	/** Legendary: the outline cycles through the rainbow */
	{ min: 25, width: 3, color: "oklch(0.65 0.24 20)" },
] as const;
const LEGENDARY = STREAK_TIERS.length - 1;

export function tierIndex(streak: number): number {
	let i = 0;
	STREAK_TIERS.forEach((t, j) => {
		if (streak >= t.min) i = j;
	});
	return i;
}

/** What just happened, for the one-shot animations; `id` changes each time so they replay. */
export type StreakEvent =
	| { id: number; kind: "hit"; tierUp: boolean }
	| { id: number; kind: "miss"; lost: number };

const BURST_PARTICLES = 18;

function Burst({ seed, color }: { seed: number; color: string }) {
	return (
		<span className="pointer-events-none absolute right-4 top-1/2" aria-hidden>
			{Array.from({ length: BURST_PARTICLES }, (_, i) => {
				const angle = (i / BURST_PARTICLES) * Math.PI * 2 + seed;
				const dist = 30 + ((i * 37 + seed * 13) % 34);
				const style = {
					"--dx": `${Math.cos(angle) * dist}px`,
					"--dy": `${Math.sin(angle) * dist}px`,
					background: i % 3 === 0 ? "oklch(0.9 0.15 95)" : color,
					animationDelay: `${(i % 4) * 25}ms`,
				} as CSSProperties;
				return (
					<span
						// biome-ignore lint/suspicious/noArrayIndexKey: a fixed set of particles, never reordered
						key={`${seed}-${i}`}
						className="streak-anim-burst absolute block h-1.5 w-1.5 -ml-[3px] -mt-[3px] rounded-full"
						style={style}
					/>
				);
			})}
		</span>
	);
}

const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Wraps the answer box: its outline thickens and changes colour as the streak of right answers
 * grows, pulses on each right answer, bursts on reaching a new tier and shakes when a streak breaks.
 */
export function StreakOutline({
	streak,
	event,
	children,
}: {
	streak: number;
	event: StreakEvent | null;
	children: ReactNode;
}) {
	const tier = tierIndex(streak);
	const { width, color } = STREAK_TIERS[tier];
	const wrapRef = useRef<HTMLDivElement>(null);
	const ringRef = useRef<HTMLDivElement>(null);

	// Animated with the Web Animations API so the input underneath is never remounted (and keeps focus)
	useEffect(() => {
		if (!event || reducedMotion()) return;
		const ring = ringRef.current;
		const wrap = wrapRef.current;
		if (event.kind === "hit") {
			const spread = event.tierUp ? 14 : 7;
			ring?.animate(
				[{ boxShadow: `0 0 0 0 ${color}` }, { boxShadow: `0 0 0 ${spread}px transparent` }],
				{ duration: event.tierUp ? 700 : 450, easing: "ease-out" },
			);
			if (event.tierUp)
				wrap?.animate(
					[{ transform: "scale(1)" }, { transform: "scale(1.025)" }, { transform: "scale(1)" }],
					{ duration: 350, easing: "cubic-bezier(0.3, 1.6, 0.5, 1)" },
				);
		} else if (event.lost >= 3) {
			wrap?.animate(
				[0, -7, 7, -5, 5, -2, 0].map((x) => ({ transform: `translateX(${x}px)` })),
				{ duration: 450, easing: "ease-in-out" },
			);
			ring?.animate(
				[
					{ borderColor: "var(--color-red-600)", boxShadow: "0 0 0 3px var(--color-red-200)" },
					{ borderColor: "var(--color-black)", boxShadow: "0 0 0 0 transparent" },
				],
				{ duration: 900, easing: "ease-out" },
			);
		}
	}, [event]); // eslint-disable-line react-hooks/exhaustive-deps

	const glow =
		tier >= 2
			? `0 0 ${tier >= 5 ? 12 : 6}px color-mix(in oklch, ${color} 55%, transparent)`
			: "none";
	const hit = event?.kind === "hit" ? event : null;

	return (
		<div ref={wrapRef} className="relative">
			{children}
			<div
				ref={ringRef}
				aria-hidden
				className={`pointer-events-none absolute inset-0 transition-[border-color,border-width] duration-300 ${
					tier >= 7 ? "streak-anim-ring-pulse" : ""
				} ${tier === LEGENDARY ? "streak-anim-hue" : ""}`}
				style={
					{
						border: `${width}px solid ${color}`,
						boxShadow: glow,
						"--streak-color": color,
					} as CSSProperties
				}
			/>
			{hit?.tierUp && <Burst key={hit.id} seed={hit.id} color={color} />}
			{streak >= 2 && (
				<span className="pointer-events-none absolute inset-y-0 right-2 flex items-center">
					<span
						key={hit ? hit.id : "n"}
						className={`inline-block text-sm font-bold tabular-nums ${hit ? "streak-anim-pop" : ""} ${
							tier === LEGENDARY ? "streak-anim-hue" : ""
						}`}
						style={{ color }}
					>
						{streak}
					</span>
				</span>
			)}
		</div>
	);
}
