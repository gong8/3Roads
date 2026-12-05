import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiDelete, apiGet, apiPatch, apiPost } from "../lib/api";

export interface LearnPack {
	id: string;
	name: string;
	topic: string;
	promptKind: string;
	answerKind: string;
	mode: "cards" | "map" | "picture";
	status: "generating" | "complete" | "error";
	error: string | null;
	cost: number | null;
	isPrivate: boolean;
	/** Made with repeats allowed: its cards may repeat earlier packs' */
	allowRepeats?: boolean;
	createdAt: string;
	mine: boolean;
	categoryId: string | null;
	promptKindId: string | null;
	answerKindId: string | null;
	cardCount?: number;
	/** Right answers among this user's last three results on each card, summed over the pack */
	recentRight?: number;
	/** Cards this user has learnt (last three right) */
	learntCount?: number;
	cards?: LearnCard[];
}

/** A kind of thing a card shows or names, from a fixed tree ("painting" under "artwork"). */
export interface LearnKind {
	id: string;
	name: string;
	parentId: string | null;
}

/** The kind and every kind under it. */
export function kindAndDescendants(kinds: LearnKind[], id: string): Set<string> {
	const ids = new Set([id]);
	for (const k of kinds) if (k.parentId && ids.has(k.parentId)) ids.add(k.id);
	return ids;
}

export interface LearnCategory {
	id: string;
	name: string;
	/** A category this user made, rather than a built-in */
	mine: boolean;
}

export interface LearnCard {
	id: string;
	prompt: string;
	answer: string;
	detail: string | null;
	lat: number | null;
	lng: number | null;
	zoom: number | null;
	bounds: string | null;
	imageUrl: string | null;
	/** Cross-pack drills: the card's own pack's mode and labels, since cards from several packs mix */
	mode?: LearnPack["mode"];
	topic?: string;
	promptKind?: string;
	answerKind?: string;
	/** This user's last (up to) three results, oldest first: "1" right, "0" wrong */
	recent?: string;
	/** Cross-pack drills: whether the card's pack is this user's, so they may delete it */
	mine?: boolean;
}

export type Verdict = "correct" | "incorrect" | "prompt";

export function useLearnPacks() {
	return useQuery({
		queryKey: ["learn"],
		queryFn: () => apiGet<LearnPack[]>("/learn"),
		// Keep card counts moving while a pack is being written
		refetchInterval: (query) =>
			query.state.data?.some((p) => p.status === "generating") ? 3000 : false,
	});
}

export function useLearnPack(id: string) {
	return useQuery({
		queryKey: ["learn", id],
		queryFn: () => apiGet<LearnPack>(`/learn/${id}`),
		enabled: !!id,
		refetchInterval: (query) => (query.state.data?.status === "generating" ? 3000 : false),
	});
}

export function useCreateLearnPack() {
	const qc = useQueryClient();
	return useMutation({
		mutationFn: (body: {
			topic: string;
			model: string;
			mode?: "cards" | "map" | "picture";
			promptKind?: string;
			answerKind?: string;
			answerCount?: number;
			cardsPerAnswer?: number;
			/** Important answers get more cards, up to cardsPerAnswer */
			varyCards?: boolean;
			/** With varyCards: about how many cards in all */
			totalCards?: number;
			/** Map and picture packs: how many cards */
			count?: number;
			categoryId: string;
			promptKindId?: string;
			answerKindId: string;
			allowRepeats?: boolean;
		}) => apiPost<LearnPack>("/learn", body),
		onSuccess: () => qc.invalidateQueries({ queryKey: ["learn"] }),
	});
}

export function useLearnKinds() {
	return useQuery({
		queryKey: ["learn-kinds"],
		queryFn: () => apiGet<LearnKind[]>("/learn/kinds"),
		staleTime: Number.POSITIVE_INFINITY,
	});
}

/** Every card whose answer (or prompt) is this kind or under it, across packs, shaped like a pack. */
export function useKindDrill(kindId: string, side: "answer" | "prompt") {
	return useQuery({
		queryKey: ["learn", "kind", kindId, side],
		queryFn: () => apiGet<LearnPack>(`/learn/kinds/${kindId}/drill?side=${side}`),
		enabled: !!kindId,
	});
}

export function useLearnCategories() {
	return useQuery({
		queryKey: ["learn-categories"],
		queryFn: () => apiGet<LearnCategory[]>("/learn/categories"),
	});
}

export function useCreateLearnCategory() {
	const qc = useQueryClient();
	return useMutation({
		mutationFn: (name: string) => apiPost<LearnCategory>("/learn/categories", { name }),
		onSuccess: () => qc.invalidateQueries({ queryKey: ["learn-categories"] }),
	});
}

export function useUpdateLearnPack() {
	const qc = useQueryClient();
	return useMutation({
		mutationFn: ({
			id,
			...data
		}: {
			id: string;
			isPrivate?: boolean;
			name?: string;
			categoryId?: string;
		}) => apiPatch(`/learn/${id}`, data),
		onSuccess: () => qc.invalidateQueries({ queryKey: ["learn"] }),
	});
}

export function useDeleteLearnPack() {
	const qc = useQueryClient();
	return useMutation({
		mutationFn: (id: string) => apiDelete(`/learn/${id}`),
		onSuccess: () => qc.invalidateQueries({ queryKey: ["learn"] }),
	});
}

/** A card's last three results, oldest first, all right: "111". */
export const isLearnt = (recent: string | undefined) => recent === "111";

/** Results kept per card, so a pack's best possible score is this times its card count. */
export const RECENT_RESULTS = 3;

/** Right answers among a card's recent results. */
export const rightCount = (recent: string | undefined) =>
	[...(recent ?? "")].filter((r) => r === "1").length;

/** Record a drill result; replaceLast swaps the latest instead (for "i was right"). */
export function recordCardResult(
	cardId: string,
	correct: boolean,
	replaceLast = false,
): Promise<{ recent: string }> {
	return apiPost(`/learn/cards/${cardId}/result`, { correct, replaceLast });
}

export function deleteCard(cardId: string): Promise<unknown> {
	return apiDelete(`/learn/cards/${cardId}`);
}

export function judgeCard(cardId: string, answer: string): Promise<{ verdict: Verdict }> {
	return apiPost(`/learn/cards/${cardId}/judge`, { answer });
}
