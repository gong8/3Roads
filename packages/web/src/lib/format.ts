/** Format a USD amount to 3 decimals, enough to show sub-cent generation costs (e.g. $0.001). */
export function formatCost(usd: number): string {
	return `$${usd.toFixed(3)}`;
}

/**
 * Badge colours for a progress score (right answers out of the most possible):
 * red under a third, yellow under two thirds, else green.
 */
export function progressColor(score: number, max: number): string {
	const share = max > 0 ? score / max : 0;
	if (share >= 2 / 3) return "bg-green-100 text-green-800";
	if (share >= 1 / 3) return "bg-yellow-100 text-yellow-800";
	return "bg-red-100 text-red-800";
}
