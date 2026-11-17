import { createLogger, getDb } from "@3roads/shared";
import { addInfiniteCost, canWriteMore, stopInfinite, topUpInfinite } from "./infinite.js";
import { judgeAnswer } from "./judge.js";
import { playerUserId } from "./socket-users.js";
import { generateTTS, storeAudio } from "./tts.js";
import type { GameRoom, GameSyncEvt, Player, ServerMessage, TossupReading } from "./types.js";

const log = createLogger("api:game:engine");

// -- Word timing helpers --

/**
 * Compute per-word delays — each word gets the same fixed duration.
 * totalDurationMs is kept for TTS sync (where audio drives timing), but
 * for non-TTS reading we just use msPerWord directly per word.
 */
function computeWordDelays(words: string[], totalDurationMs: number): number[] {
	const perWord = totalDurationMs / words.length;
	return words.map(() => perWord);
}

/** Per-word delays for a passage, using its pregenerated TTS timing when available. */
function delaysFor(room: GameRoom, ttsKey: string, words: string[]): number[] {
	const cached = room.settings.ttsEnabled ? room.ttsCache.get(ttsKey) : undefined;
	if (!cached) return computeWordDelays(words, room.settings.msPerWord * words.length);
	if (cached.wordDelays && cached.wordDelays.length === words.length) return cached.wordDelays;
	return computeWordDelays(words, cached.durationMs);
}

// -- Broadcast helpers --

export function broadcast(room: GameRoom, msg: ServerMessage): void {
	const data = JSON.stringify(msg);
	for (const player of room.players.values()) {
		try {
			if (player.ws.readyState === player.ws.OPEN) {
				player.ws.send(data);
			}
		} catch {
			// ignore send errors
		}
	}
}

export function sendTo(player: Player, msg: ServerMessage): void {
	try {
		if (player.ws.readyState === player.ws.OPEN) {
			player.ws.send(JSON.stringify(msg));
		}
	} catch {
		// ignore
	}
}

export function broadcastPlayerList(room: GameRoom): void {
	broadcast(room, {
		type: "player_list",
		players: Array.from(room.players.values()).map((p) => ({
			id: p.id,
			name: p.name,
			score: p.score,
			bonusScore: p.bonusScore,
			powers: p.powers,
			tens: p.tens,
			negs: p.negs,
			isModerator: p.isModerator,
			team: p.team,
		})),
	});
}

// -- Game sync for mid-game joiners --

export function buildGameSync(room: GameRoom): GameSyncEvt {
	const tr = room.tossupReading;
	const br = room.bonusReading;

	let tossup: GameSyncEvt["tossup"] = null;
	if (tr) {
		const tossupData = room.tossups[tr.tossupIndex];
		const isPowerZone =
			tr.powerMarkWordIndex != null && tr.revealedCount <= tr.powerMarkWordIndex + 1;
		tossup = {
			questionNumber: room.currentQuestionIndex + 1,
			totalQuestions: room.infinite ? 0 : room.tossups.length,
			category: tossupData.category,
			subcategory: tossupData.subcategory,
			words: tr.words.slice(0, tr.revealedCount),
			isPowerZone,
			currentBuzzes: [],
			imageUrl: tossupData.imageUrl,
		};
	}

	let bonus: GameSyncEvt["bonus"] = null;
	if (br) {
		const bonusData = room.bonuses[br.bonusIndex];
		const controllingPlayer = room.players.get(br.controllingPlayerId);

		// Collect words revealed so far
		const words: string[] = [];
		if (br.inLeadin) {
			const leadinWords = br.leadin.split(/\s+/);
			words.push(...leadinWords.slice(0, br.leadinRevealedCount));
		} else if (br.currentPart < br.parts.length) {
			const partWords = br.parts[br.currentPart].text.split(/\s+/);
			words.push(...partWords.slice(0, br.partRevealedCount));
		}

		// Build part results for completed parts
		const partResults: GameSyncEvt["bonus"] extends null
			? never
			: NonNullable<GameSyncEvt["bonus"]>["partResults"] = [];
		for (let i = 0; i < br.currentPart; i++) {
			const correct = br.partScores[i] === true;
			partResults.push({
				partNumber: i + 1,
				correct,
				answer: br.parts[i].answer,
				submittedAnswer: "",
				points: correct ? br.parts[i].value : 0,
				partText: br.parts[i].text,
			});
		}

		// Determine current part info (null if in leadin)
		let currentPart: { partNumber: number; value: number } | null = null;
		if (!br.inLeadin && br.currentPart < br.parts.length) {
			currentPart = { partNumber: br.currentPart + 1, value: br.parts[br.currentPart].value };
		}

		bonus = {
			leadin: bonusData.leadin,
			controllingPlayerName: controllingPlayer?.name ?? "unknown",
			controllingTeam: br.controllingTeam,
			category: bonusData.category,
			subcategory: bonusData.subcategory,
			words,
			currentPart,
			partResults,
			totalPoints: null,
			maxBonusPoints: br.parts.reduce((sum, p) => sum + p.value, 0),
		};
	}

	// Determine buzzed player
	let buzzedPlayer: GameSyncEvt["buzzedPlayer"] = null;
	if (tr?.buzzedPlayerId) {
		const p = room.players.get(tr.buzzedPlayerId);
		if (p) buzzedPlayer = { id: p.id, name: p.name };
	}

	// Determine await answer state
	let awaitAnswer: GameSyncEvt["awaitAnswer"] = null;
	if (
		room.phase === "awaiting_answer" &&
		tr?.buzzedPlayerId &&
		room.answerTimerStartedAt &&
		room.answerTimerDuration
	) {
		const elapsed = Date.now() - room.answerTimerStartedAt;
		const remaining = Math.max(0, room.answerTimerDuration - elapsed);
		const p = room.players.get(tr.buzzedPlayerId);
		if (p) {
			awaitAnswer = { playerId: p.id, playerName: p.name, timeMs: remaining };
		}
	}

	let awaitBonusAnswer: GameSyncEvt["awaitBonusAnswer"] = null;
	if (
		room.phase === "bonus_answering" &&
		br &&
		room.answerTimerStartedAt &&
		room.answerTimerDuration
	) {
		const elapsed = Date.now() - room.answerTimerStartedAt;
		const remaining = Math.max(0, room.answerTimerDuration - elapsed);
		awaitBonusAnswer = { controllingPlayerId: br.controllingPlayerId, timeMs: remaining };
	}

	// Negged player IDs
	const neggedPlayerIds = tr ? [...tr.incorrectBuzzers] : [];

	return {
		type: "game_sync",
		tossup,
		bonus,
		buzzedPlayer,
		awaitAnswer,
		awaitBonusAnswer,
		neggedPlayerIds,
	};
}

// -- Word splitting and power mark --

function charIndexToWordIndex(text: string, charIndex: number): number {
	// Walk actual word positions so multi-space separators do not throw off the count.
	const wordRe = /\S+/g;
	let match: RegExpExecArray | null;
	let wordIdx = 0;
	while ((match = wordRe.exec(text)) !== null) {
		if (charIndex < match.index + match[0].length) return wordIdx;
		wordIdx++;
	}
	return Math.max(0, wordIdx - 1);
}

// -- Shuffle --

function shuffle<T>(arr: T[]): T[] {
	const a = [...arr];
	for (let i = a.length - 1; i > 0; i--) {
		const j = Math.floor(Math.random() * (i + 1));
		[a[i], a[j]] = [a[j], a[i]];
	}
	return a;
}

// -- Game flow --

export async function pregenerateTTS(room: GameRoom): Promise<void> {
	if (!room.settings.ttsEnabled) return;

	const abort = new AbortController();
	room.ttsAbort = abort;

	try {
		log.info(`Room ${room.code} — pregenerating TTS audio...`);
		const texts: { key: string; text: string }[] = [];
		for (const t of room.tossups) {
			texts.push({ key: `tossup:${t.id}`, text: t.question });
		}
		for (const b of room.bonuses) {
			texts.push({ key: `bonus-leadin:${b.id}`, text: b.leadin });
			for (const p of b.parts) {
				texts.push({ key: `bonus-part:${b.id}:${p.partNum}`, text: p.text });
			}
		}

		broadcast(room, { type: "tts_progress", current: 0, total: texts.length });
		const startTime = Date.now();
		let completed = 0;
		let failed = 0;
		await Promise.all(
			texts.map(async ({ key, text }) => {
				if (abort.signal.aborted) return;
				try {
					const words = text.split(/\s+/);
					const { audio, durationMs, wordDelays } = await generateTTS(text, words);
					if (abort.signal.aborted) return;
					const audioId = storeAudio(audio);
					room.ttsCache.set(key, { audioId, durationMs, wordDelays });
				} catch (err) {
					if (abort.signal.aborted) return;
					failed++;
					log.warn(
						`Room ${room.code} — TTS failed for "${key}": ${err instanceof Error ? err.message : err}`,
					);
				}
				completed++;
				const elapsed = Date.now() - startTime;
				const avgMs = elapsed / completed;
				const etaMs = Math.round(avgMs * (texts.length - completed));
				broadcast(room, { type: "tts_progress", current: completed, total: texts.length, etaMs });
			}),
		);
		if (!abort.signal.aborted) {
			log.info(
				`Room ${room.code} — TTS pregeneration complete (${texts.length - failed}/${texts.length} clips)`,
			);
		}
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		log.warn(`Room ${room.code} — TTS pregeneration failed, disabling: ${msg}`);
		broadcast(room, { type: "error", message: `TTS unavailable: ${msg}` });
		room.settings.ttsEnabled = false;
	}
}

export function startGame(room: GameRoom): void {
	// Infinite rooms play questions in the order they're written, which keeps appending simple
	if (!room.infinite) {
		room.tossups = shuffle(room.tossups);
		room.bonuses = shuffle(room.bonuses);
	}
	room.currentQuestionIndex = 0;

	// Reset scores
	for (const p of room.players.values()) {
		p.score = 0;
		p.powers = 0;
		p.tens = 0;
		p.negs = 0;
	}

	log.info(
		`Room ${room.code} — game started, ${room.tossups.length} tossups, ${room.bonuses.length} bonuses`,
	);
	broadcastPlayerList(room);
	startTossup(room);
}

export async function startTossup(room: GameRoom): Promise<void> {
	if (room.currentQuestionIndex >= room.tossups.length) {
		if (canWriteMore(room)) {
			// Infinite mode caught up with the writer: wait, and the batch starts the tossup when it lands
			room.phase = "waiting_for_questions";
			room.lastActivity = Date.now();
			broadcast(room, { type: "phase_change", phase: "waiting_for_questions" });
			topUpInfinite(room);
			return;
		}
		endGame(room);
		return;
	}

	const tossup = room.tossups[room.currentQuestionIndex];
	const words = tossup.question.split(/\s+/);
	let powerMarkWordIndex: number | null = null;
	for (let i = 0; i < words.length; i++) {
		if (words[i].includes("(*)")) {
			powerMarkWordIndex = i;
			break;
		}
	}
	if (powerMarkWordIndex === null && tossup.powerMarkIndex != null) {
		powerMarkWordIndex = charIndexToWordIndex(tossup.question, tossup.powerMarkIndex);
	}

	// Look up pregenerated TTS audio
	let audioUrl: string | undefined;
	let wordDelays: number[];
	if (room.settings.ttsEnabled) {
		const cached = room.ttsCache.get(`tossup:${tossup.id}`);
		if (cached) {
			audioUrl = `/audio/${cached.audioId}`;
			if (cached.wordDelays && cached.wordDelays.length === words.length) {
				wordDelays = cached.wordDelays;
			} else {
				wordDelays = computeWordDelays(words, cached.durationMs);
			}
		} else {
			wordDelays = computeWordDelays(words, room.settings.msPerWord * words.length);
		}
	} else {
		wordDelays = computeWordDelays(words, room.settings.msPerWord * words.length);
	}

	room.tossupMisses = [];
	room.tossupReading = {
		tossupIndex: room.currentQuestionIndex,
		words,
		wordDelays,
		revealedCount: 0,
		powerMarkWordIndex,
		answer: tossup.answer,
		intervalHandle: null,
		buzzedPlayerId: null,
		buzzWordIndex: null,
		incorrectBuzzers: new Set(),
		isPicture: !!tossup.imageUrl,
		promptCount: 0,
	};

	room.phase = "reading_tossup";
	room.lastActivity = Date.now();

	broadcast(room, { type: "phase_change", phase: "reading_tossup" });
	broadcast(room, {
		type: "tossup_start",
		questionNumber: room.currentQuestionIndex + 1,
		totalQuestions: room.infinite ? 0 : room.tossups.length,
		category: tossup.category,
		subcategory: tossup.subcategory,
		audioUrl,
		imageUrl: tossup.imageUrl,
	});
	// Keep a few questions written ahead of this one
	topUpInfinite(room);

	const startWordReveals = () => {
		// First word immediately so it syncs with audio start
		revealNextWord(room);
		// Chain setTimeout for remaining words with per-word weighted delays
		const scheduleNext = (index: number) => {
			if (index >= words.length) return;
			room.tossupReading!.intervalHandle = setTimeout(() => {
				revealNextWord(room);
				scheduleNext(index + 1);
			}, wordDelays[index]);
		};
		scheduleNext(1); // word 0 already revealed
	};

	if (audioUrl) {
		// TTS enabled — wait for client to signal audio is actually playing
		waitForAudioReady(room, startWordReveals);
	} else {
		startWordReveals();
	}
}

const AUDIO_READY_TIMEOUT_MS = 3000;

function waitForAudioReady(room: GameRoom, callback: () => void): void {
	room.pendingAudioReady = callback;
	room.audioReadyTimeout = setTimeout(() => {
		if (room.pendingAudioReady) {
			log.warn(`Room ${room.code} — audio_ready timeout, starting word reveals anyway`);
			const fn = room.pendingAudioReady;
			room.pendingAudioReady = null;
			room.audioReadyTimeout = null;
			fn();
		}
	}, AUDIO_READY_TIMEOUT_MS);
}

function cancelPendingAudioReady(room: GameRoom): void {
	if (room.audioReadyTimeout) {
		clearTimeout(room.audioReadyTimeout);
		room.audioReadyTimeout = null;
	}
	room.pendingAudioReady = null;
}

export function handleAudioReady(room: GameRoom): void {
	if (room.pendingAudioReady) {
		if (room.audioReadyTimeout) {
			clearTimeout(room.audioReadyTimeout);
			room.audioReadyTimeout = null;
		}
		const fn = room.pendingAudioReady;
		room.pendingAudioReady = null;
		fn();
	}
}

function revealNextWord(room: GameRoom): void {
	const tr = room.tossupReading;
	if (!tr || room.phase !== "reading_tossup") return;

	if (tr.revealedCount >= tr.words.length) {
		// All words revealed, wait a moment then mark dead
		if (tr.intervalHandle) {
			clearTimeout(tr.intervalHandle);
			tr.intervalHandle = null;
		}
		const deadWindowMs = tr.isPicture ? 5000 : 1000;
		if (tr.isPicture) {
			broadcast(room, { type: "picture_buzz_window", timeMs: deadWindowMs });
		}
		setTimeout(() => {
			if (room.phase === "reading_tossup" && room.tossupReading === tr) {
				tossupDead(room);
			}
		}, deadWindowMs);
		return;
	}

	const wordIndex = tr.revealedCount;
	const word = tr.words[wordIndex];
	const isPowerZone = tr.powerMarkWordIndex != null && wordIndex <= tr.powerMarkWordIndex;

	broadcast(room, {
		type: "word_reveal",
		wordIndex,
		word,
		isPowerZone,
	});

	tr.revealedCount++;
}

export function handleBuzz(room: GameRoom, playerId: string): void {
	const tr = room.tossupReading;
	if (!tr) return;
	if (room.phase !== "reading_tossup") return;

	const player = room.players.get(playerId);
	if (!player) return;

	if (tr.incorrectBuzzers.has(playerId)) {
		sendTo(player, { type: "error", message: "You already buzzed incorrectly on this tossup" });
		return;
	}

	// Stop word reveal (or cancel pending start)
	cancelPendingAudioReady(room);
	if (tr.intervalHandle) {
		clearTimeout(tr.intervalHandle);
		tr.intervalHandle = null;
	}

	tr.buzzedPlayerId = playerId;
	tr.buzzWordIndex = tr.revealedCount;
	tr.promptCount = 0;

	broadcast(room, { type: "player_buzzed", playerId, playerName: player.name });
	openTossupAnswering(room, tr, player);
}

/** Answer time stretched for long answers: 250ms per character beyond 10, up to 8s more. */
function answerTimeFor(baseMs: number, answer: string): number {
	const typed = answer
		.replace(/\s*\[[^\]]*\]/g, "")
		.replace(/[{}]/g, "")
		.trim();
	return baseMs + Math.min(8000, Math.max(0, typed.length - 10) * 250);
}

/** Give the buzzed player an answer window — after a buzz, or again after a prompt. */
function openTossupAnswering(room: GameRoom, tr: TossupReading, player: Player): void {
	room.phase = "awaiting_answer";
	room.lastActivity = Date.now();
	const timeMs = answerTimeFor(
		room.settings.answerTimeMs,
		room.tossups[room.currentQuestionIndex]?.answer ?? "",
	);

	broadcast(room, { type: "phase_change", phase: "awaiting_answer" });
	broadcast(room, {
		type: "await_answer",
		playerId: player.id,
		playerName: player.name,
		timeMs,
	});

	// Answer timeout with 1s grace period for client auto-submit
	room.answerTimerDuration = timeMs + 1000;
	room.answerTimerStartedAt = Date.now();
	room.answerTimer = setTimeout(() => {
		if (room.phase === "awaiting_answer" && tr.buzzedPlayerId === player.id) {
			handleAnswer(room, player.id, "");
		}
	}, room.answerTimerDuration);
}

/** Infinite rooms show everything they spend, so their OpenRouter judging counts too. */
function judgeCostTracker(room: GameRoom): ((usd: number) => void) | undefined {
	return room.infinite ? (usd) => addInfiniteCost(room, usd) : undefined;
}

/** Prompts allowed per buzz (or bonus part) before a promptable answer counts as wrong. */
const MAX_PROMPTS = 2;

export async function handleAnswer(
	room: GameRoom,
	playerId: string,
	answer: string,
): Promise<void> {
	const tr = room.tossupReading;
	if (!tr || tr.buzzedPlayerId !== playerId) return;
	if (room.phase !== "awaiting_answer") return;

	if (room.answerTimer) {
		clearTimeout(room.answerTimer);
		room.answerTimer = null;
	}

	const player = room.players.get(playerId);
	if (!player) {
		// Buzzer disconnected before answering — drop the buzz so the tossup doesn't hang
		tr.incorrectBuzzers.add(playerId);
		tr.buzzedPlayerId = null;
		tr.buzzWordIndex = null;
		continueAfterMiss(room, tr);
		return;
	}

	room.phase = "judging";
	broadcast(room, { type: "phase_change", phase: "judging" });

	const tossup = room.tossups[room.currentQuestionIndex];
	const bonusIndex = room.currentQuestionIndex;
	const questionText = tr.words.slice(0, tr.revealedCount).join(" ");

	const { verdict } = await judgeAnswer(
		answer,
		tossup.answer,
		questionText,
		room.settings,
		playerUserId(room, playerId),
		judgeCostTracker(room),
	);

	// Guard: if game state moved on during async judging (e.g. skip/end), bail out
	if (room.tossupReading !== tr) return;

	room.lastActivity = Date.now();

	if (verdict === "prompt" && tr.promptCount < MAX_PROMPTS) {
		tr.promptCount++;
		broadcast(room, {
			type: "answer_prompt",
			playerId,
			playerName: player.name,
			answer,
			isBonus: false,
		});
		openTossupAnswering(room, tr, player);
		return;
	}

	if (verdict === "correct") {
		// buzzWordIndex = revealedCount at buzz time (already past the last revealed word).
		// powerMarkWordIndex is the index of the (*) word. A buzz is a power if it happened
		// before OR during the (*) reveal window, i.e. buzzWordIndex <= powerMarkWordIndex + 1.
		const inPowerZone =
			tr.powerMarkWordIndex != null &&
			tr.buzzWordIndex != null &&
			tr.buzzWordIndex <= tr.powerMarkWordIndex + 1;
		const points = inPowerZone ? 15 : 10;

		player.score += points;
		if (inPowerZone) player.powers++;
		else player.tens++;

		broadcast(room, {
			type: "answer_result",
			playerId,
			playerName: player.name,
			answer,
			correctAnswer: tr.answer,
			correct: true,
			points,
			buzzWordIndex: tr.buzzWordIndex!,
			words: tr.words,
		});

		broadcastPlayerList(room);

		// Brief pause to show correct answer before moving to bonus
		await new Promise((r) => setTimeout(r, 800));

		// Guard: if game state moved on during the pause, bail out
		if (room.tossupReading !== tr) return;

		// Move to bonus if available
		if (bonusIndex < room.bonuses.length) {
			startBonus(room, playerId, bonusIndex);
		} else {
			advanceToNextQuestion(room);
		}
	} else {
		// No neg if the question was already fully read when the player buzzed
		const buzzedAfterFullRead = tr.buzzWordIndex != null && tr.buzzWordIndex >= tr.words.length;
		const points = buzzedAfterFullRead ? 0 : -5;
		if (!buzzedAfterFullRead) {
			player.score -= 5;
			player.negs++;
		}
		const buzzWordIndex = tr.buzzWordIndex ?? tr.revealedCount;
		room.tossupMisses.push({
			playerId,
			penalty: points,
			inPowerZone:
				tr.powerMarkWordIndex != null &&
				tr.buzzWordIndex != null &&
				tr.buzzWordIndex <= tr.powerMarkWordIndex + 1,
			overridden: false,
		});
		tr.incorrectBuzzers.add(playerId);
		tr.buzzedPlayerId = null;
		tr.buzzWordIndex = null;

		broadcast(room, {
			type: "answer_result",
			playerId,
			playerName: player.name,
			answer,
			correct: false,
			points,
			buzzWordIndex,
		});

		broadcastPlayerList(room);
		continueAfterMiss(room, tr);
	}
}

/** After a missed buzz: kill the tossup if nobody can still buzz, otherwise keep reading. */
function continueAfterMiss(room: GameRoom, tr: TossupReading): void {
	const allNegged = Array.from(room.players.values()).every((p) => tr.incorrectBuzzers.has(p.id));
	if (allNegged) {
		tossupDead(room);
	} else {
		resumeTossup(room);
	}
}

function resumeTossup(room: GameRoom): void {
	const tr = room.tossupReading;
	if (!tr) return;

	room.phase = "reading_tossup";
	broadcast(room, { type: "phase_change", phase: "reading_tossup" });

	if (tr.revealedCount >= tr.words.length) {
		// All words already revealed — give brief window, then dead
		const deadWindowMs = tr.isPicture ? 5000 : 1000;
		if (tr.isPicture) {
			broadcast(room, { type: "picture_buzz_window", timeMs: deadWindowMs });
		}
		setTimeout(() => {
			if (room.phase === "reading_tossup" && room.tossupReading === tr) {
				tossupDead(room);
			}
		}, deadWindowMs);
		return;
	}

	// Resume with weighted delays from where we left off
	const scheduleNext = (index: number) => {
		if (index >= tr.words.length) return;
		tr.intervalHandle = setTimeout(() => {
			revealNextWord(room);
			scheduleNext(index + 1);
		}, tr.wordDelays[index]);
	};
	scheduleNext(tr.revealedCount);
}

function tossupDead(room: GameRoom): void {
	const tr = room.tossupReading;
	if (!tr) return;

	cancelPendingAudioReady(room);
	if (tr.intervalHandle) {
		clearTimeout(tr.intervalHandle);
		tr.intervalHandle = null;
	}

	broadcast(room, { type: "tossup_dead", answer: tr.answer, words: tr.words });
	advanceToNextQuestion(room);
}

async function startBonus(
	room: GameRoom,
	controllingPlayerId: string,
	bonusIndex: number,
): Promise<void> {
	const bonus = room.bonuses[bonusIndex];
	if (!bonus) {
		advanceToNextQuestion(room);
		return;
	}
	log.info(`startBonus — bonusIndex=${bonusIndex} id=${bonus.id} parts=${bonus.parts.length}`);

	const controllingPlayer = room.players.get(controllingPlayerId);
	if (!controllingPlayer) {
		advanceToNextQuestion(room);
		return;
	}

	room.bonusReading = {
		bonusIndex,
		leadin: bonus.leadin,
		parts: bonus.parts.map((p) => ({ text: p.text, answer: p.answer, value: p.value })),
		currentPart: 0,
		controllingPlayerId,
		controllingTeam: controllingPlayer.team,
		partScores: bonus.parts.map(() => null),
		intervalHandle: null,
		inLeadin: true,
		leadinRevealedCount: 0,
		partRevealedCount: 0,
		promptCount: 0,
	};

	room.phase = "reading_bonus";
	room.lastActivity = Date.now();

	// Look up pregenerated TTS audio for leadin
	let audioUrl: string | undefined;
	if (room.settings.ttsEnabled) {
		const cached = room.ttsCache.get(`bonus-leadin:${bonus.id}`);
		if (cached) {
			audioUrl = `/audio/${cached.audioId}`;
		}
	}

	broadcast(room, { type: "phase_change", phase: "reading_bonus" });
	broadcast(room, {
		type: "bonus_start",
		leadin: bonus.leadin,
		controllingPlayerName: controllingPlayer.name,
		controllingTeam: controllingPlayer.team,
		category: bonus.category,
		subcategory: bonus.subcategory,
		audioUrl,
	});

	// Reveal leadin word-by-word, then start first part
	const leadinWords = bonus.leadin.split(/\s+/);
	let leadinDelays: number[];
	let leadinTotalMs = room.settings.msPerWord * leadinWords.length;
	if (room.settings.ttsEnabled) {
		const cachedLeadin = room.ttsCache.get(`bonus-leadin:${bonus.id}`);
		if (cachedLeadin) {
			leadinTotalMs = cachedLeadin.durationMs;
			if (cachedLeadin.wordDelays && cachedLeadin.wordDelays.length === leadinWords.length) {
				leadinDelays = cachedLeadin.wordDelays;
			} else {
				leadinDelays = computeWordDelays(leadinWords, leadinTotalMs);
			}
		} else {
			leadinDelays = computeWordDelays(leadinWords, leadinTotalMs);
		}
	} else {
		leadinDelays = computeWordDelays(leadinWords, leadinTotalMs);
	}

	const br = room.bonusReading;

	const startLeadinReveals = (fromIndex = 0) => {
		if (leadinWords.length > 0 && fromIndex === 0) {
			broadcast(room, { type: "bonus_word_reveal", word: leadinWords[0] });
			br.leadinRevealedCount = 1;
		}
		const scheduleNext = (i: number) => {
			if (i >= leadinWords.length) {
				br.intervalHandle = null;
				br.inLeadin = false;
				// Brief pause after leadin finishes before first part
				const avgDelay = leadinTotalMs / leadinWords.length;
				const leadinPause = room.settings.ttsEnabled ? Math.max(avgDelay, 500) : 1000;
				// Tracked so pause/skip/end can cancel it
				br.intervalHandle = setTimeout(() => {
					br.intervalHandle = null;
					sendBonusPart(room);
				}, leadinPause);
				return;
			}
			br.intervalHandle = setTimeout(() => {
				broadcast(room, { type: "bonus_word_reveal", word: leadinWords[i] });
				br.leadinRevealedCount = i + 1;
				scheduleNext(i + 1);
			}, leadinDelays[i]);
		};
		scheduleNext(fromIndex === 0 ? 1 : fromIndex);
	};

	if (audioUrl) {
		waitForAudioReady(room, startLeadinReveals);
	} else {
		startLeadinReveals();
	}
}

async function sendBonusPart(room: GameRoom): Promise<void> {
	const br = room.bonusReading;
	if (!br || br.currentPart >= br.parts.length) {
		completeBonus(room);
		return;
	}

	const part = br.parts[br.currentPart];
	const partWords = part.text.split(/\s+/);

	// Look up pregenerated TTS audio for bonus part
	let audioUrl: string | undefined;
	if (room.settings.ttsEnabled) {
		const bonus = room.bonuses[br.bonusIndex];
		const partNum = bonus.parts[br.currentPart]?.partNum ?? br.currentPart + 1;
		const cached = room.ttsCache.get(`bonus-part:${bonus.id}:${partNum}`);
		if (cached) {
			audioUrl = `/audio/${cached.audioId}`;
		}
	}

	room.phase = "reading_bonus";
	broadcast(room, { type: "phase_change", phase: "reading_bonus" });
	broadcast(room, {
		type: "bonus_part",
		partNumber: br.currentPart + 1,
		totalWords: partWords.length,
		value: part.value,
		audioUrl,
	});

	// Compute word timing from TTS cache when available
	let partDelays: number[];
	if (room.settings.ttsEnabled) {
		const bonus = room.bonuses[br.bonusIndex];
		const partNum = bonus.parts[br.currentPart]?.partNum ?? br.currentPart + 1;
		const cachedPart = room.ttsCache.get(`bonus-part:${bonus.id}:${partNum}`);
		if (cachedPart) {
			if (cachedPart.wordDelays && cachedPart.wordDelays.length === partWords.length) {
				partDelays = cachedPart.wordDelays;
			} else {
				partDelays = computeWordDelays(partWords, cachedPart.durationMs);
			}
		} else {
			partDelays = computeWordDelays(partWords, room.settings.msPerWord * partWords.length);
		}
	} else {
		partDelays = computeWordDelays(partWords, room.settings.msPerWord * partWords.length);
	}

	br.partRevealedCount = 0;

	const startPartReveals = (fromIndex = 0) => {
		if (partWords.length > 0 && fromIndex === 0) {
			broadcast(room, { type: "bonus_word_reveal", word: partWords[0] });
			br.partRevealedCount = 1;
		}
		const scheduleNext = (i: number) => {
			if (i >= partWords.length) {
				br.intervalHandle = null;
				openBonusAnswering(room, br);
				return;
			}
			br.intervalHandle = setTimeout(() => {
				broadcast(room, { type: "bonus_word_reveal", word: partWords[i] });
				br.partRevealedCount = i + 1;
				scheduleNext(i + 1);
			}, partDelays[i]);
		};
		scheduleNext(fromIndex === 0 ? 1 : fromIndex);
	};

	if (audioUrl) {
		waitForAudioReady(room, startPartReveals);
	} else {
		startPartReveals();
	}
}

function openBonusAnswering(room: GameRoom, br: NonNullable<GameRoom["bonusReading"]>): void {
	room.phase = "bonus_answering";
	const answer = room.bonuses[br.bonusIndex]?.parts[br.currentPart]?.answer ?? "";
	const timeMs = answerTimeFor(room.settings.bonusAnswerTimeMs, answer);
	broadcast(room, { type: "phase_change", phase: "bonus_answering" });
	broadcast(room, {
		type: "await_bonus_answer",
		controllingPlayerId: br.controllingPlayerId,
		timeMs,
	});

	room.answerTimerDuration = timeMs + 1000;
	room.answerTimerStartedAt = Date.now();
	room.answerTimer = setTimeout(() => {
		if (room.phase === "bonus_answering" && room.bonusReading === br) {
			handleBonusAnswer(room, "");
		}
	}, room.answerTimerDuration);
}

export function handleBonusBuzz(room: GameRoom, playerId: string): void {
	const br = room.bonusReading;
	if (!br) return;
	if (room.phase !== "reading_bonus") return;

	// Only allow controlling player (or teammate in team mode) to buzz
	const player = room.players.get(playerId);
	if (!player) return;

	if (room.mode === "ffa") {
		if (br.controllingPlayerId !== playerId) return;
	} else {
		const controlling = room.players.get(br.controllingPlayerId);
		if (controlling?.team !== player.team) return;
	}

	// Stop word reveal
	if (br.intervalHandle) {
		clearTimeout(br.intervalHandle);
		br.intervalHandle = null;
	}

	// Transition to bonus answering
	room.lastActivity = Date.now();
	openBonusAnswering(room, br);
}

export async function handleBonusAnswer(
	room: GameRoom,
	answer: string,
	/** Who typed the answer: their own plan pays for LLM judging. Defaults to the controlling player. */
	submitterId?: string,
): Promise<void> {
	const br = room.bonusReading;
	if (!br) return;
	if (room.phase !== "bonus_answering") return;

	if (room.answerTimer) {
		clearTimeout(room.answerTimer);
		room.answerTimer = null;
	}

	const part = br.parts[br.currentPart];
	room.phase = "judging";
	broadcast(room, { type: "phase_change", phase: "judging" });

	const { verdict } = await judgeAnswer(
		answer,
		part.answer,
		part.text,
		room.settings,
		playerUserId(room, submitterId ?? br.controllingPlayerId),
		judgeCostTracker(room),
	);

	// Guard: if game state moved on during async judging, bail out
	if (room.bonusReading !== br) return;

	room.lastActivity = Date.now();

	if (verdict === "prompt" && br.promptCount < MAX_PROMPTS) {
		br.promptCount++;
		const controlling = room.players.get(br.controllingPlayerId);
		broadcast(room, {
			type: "answer_prompt",
			playerId: br.controllingPlayerId,
			playerName: controlling?.name ?? "",
			answer,
			isBonus: true,
		});
		openBonusAnswering(room, br);
		return;
	}

	const correct = verdict === "correct";
	br.partScores[br.currentPart] = correct;

	const points = correct ? part.value : 0;

	// Award points to controlling player (or team)
	if (correct) {
		if (room.mode === "teams" && br.controllingTeam) {
			// In team mode, points go to the buzzer
			const buzzer = room.players.get(br.controllingPlayerId);
			if (buzzer) {
				buzzer.score += points;
				buzzer.bonusScore += points;
			}
		} else {
			const player = room.players.get(br.controllingPlayerId);
			if (player) {
				player.score += points;
				player.bonusScore += points;
			}
		}
	}

	broadcast(room, {
		type: "bonus_part_result",
		partNumber: br.currentPart + 1,
		correct,
		answer: part.answer,
		submittedAnswer: answer,
		points,
		partText: part.text,
	});

	broadcastPlayerList(room);

	br.currentPart++;
	br.partRevealedCount = 0;
	br.promptCount = 0;

	if (br.currentPart >= br.parts.length) {
		completeBonus(room);
	} else {
		setTimeout(() => {
			sendBonusPart(room);
		}, 800);
	}
}

function completeBonus(room: GameRoom): void {
	const br = room.bonusReading;
	if (!br) return;

	const totalBonusPoints = br.partScores.reduce((sum, correct, i) => {
		return sum + (correct ? br.parts[i].value : 0);
	}, 0);
	const maxBonusPoints = br.parts.reduce((sum, p) => sum + p.value, 0);

	broadcast(room, { type: "bonus_complete", totalBonusPoints, maxBonusPoints });
	advanceToNextQuestion(room);
}

function advanceToNextQuestion(room: GameRoom): void {
	if (room.bonusReading?.intervalHandle) {
		clearTimeout(room.bonusReading.intervalHandle);
	}
	room.currentQuestionIndex++;
	room.tossupReading = null;
	room.bonusReading = null;

	room.phase = "between_questions";
	room.lastActivity = Date.now();
	broadcast(room, { type: "phase_change", phase: "between_questions" });
	broadcastPlayerList(room);
}

export function pauseGame(room: GameRoom): void {
	// Not "judging": the in-flight judge call would advance the game underneath the pause
	const pauseablePhases = ["reading_tossup", "reading_bonus", "between_questions"];
	if (!pauseablePhases.includes(room.phase)) return;

	room.pausedPhase = room.phase;

	// Stop word reveal timers
	cancelPendingAudioReady(room);
	const tr = room.tossupReading;
	if (tr?.intervalHandle) {
		clearTimeout(tr.intervalHandle);
		tr.intervalHandle = null;
	}
	const br = room.bonusReading;
	if (br?.intervalHandle) {
		clearTimeout(br.intervalHandle);
		br.intervalHandle = null;
	}

	// Stop answer timer and record remaining time
	if (room.answerTimer && room.answerTimerStartedAt != null && room.answerTimerDuration != null) {
		clearTimeout(room.answerTimer);
		room.answerTimer = null;
		room.answerTimerRemaining = Math.max(
			0,
			room.answerTimerDuration - (Date.now() - room.answerTimerStartedAt),
		);
	}

	room.phase = "paused";
	room.lastActivity = Date.now();
	broadcast(room, { type: "phase_change", phase: "paused" });
	log.info(`Room ${room.code} — paused (was ${room.pausedPhase})`);
}

export function resumeGame(room: GameRoom): void {
	if (room.phase !== "paused" || !room.pausedPhase) return;

	const resumePhase = room.pausedPhase;
	room.pausedPhase = null;
	room.lastActivity = Date.now();
	log.info(`Room ${room.code} — resumed to ${resumePhase}`);

	// resumeTossup also restarts the end-of-question buzz window, which a pause would
	// otherwise swallow and leave the tossup hanging
	if (resumePhase === "reading_tossup" && room.tossupReading) {
		resumeTossup(room);
		return;
	}

	room.phase = resumePhase;
	broadcast(room, { type: "phase_change", phase: resumePhase });

	const br = room.bonusReading;
	if (resumePhase !== "reading_bonus" || !br) return;

	if (br.inLeadin) {
		// Resume leadin word reveals from current position
		const leadinWords = br.leadin.split(/\s+/);
		const leadinDelays = delaysFor(
			room,
			`bonus-leadin:${room.bonuses[br.bonusIndex].id}`,
			leadinWords,
		);
		const scheduleNext = (i: number) => {
			if (i >= leadinWords.length) {
				br.inLeadin = false;
				br.intervalHandle = setTimeout(() => {
					br.intervalHandle = null;
					sendBonusPart(room);
				}, 1000);
				return;
			}
			br.intervalHandle = setTimeout(() => {
				broadcast(room, { type: "bonus_word_reveal", word: leadinWords[i] });
				br.leadinRevealedCount = i + 1;
				scheduleNext(i + 1);
			}, leadinDelays[i]);
		};
		scheduleNext(br.leadinRevealedCount);
		return;
	}

	if (br.partRevealedCount === 0) {
		// Paused between the leadin and the part (or before its first word): start the part fresh
		sendBonusPart(room);
		return;
	}

	// Resume part word reveals from current position (no bonus_part re-broadcast)
	const bonus = room.bonuses[br.bonusIndex];
	const partWords = br.parts[br.currentPart].text.split(/\s+/);
	const partNum = bonus.parts[br.currentPart]?.partNum ?? br.currentPart + 1;
	const partDelays = delaysFor(room, `bonus-part:${bonus.id}:${partNum}`, partWords);
	const scheduleNext = (i: number) => {
		if (i >= partWords.length) {
			br.intervalHandle = null;
			openBonusAnswering(room, br);
			return;
		}
		br.intervalHandle = setTimeout(() => {
			broadcast(room, { type: "bonus_word_reveal", word: partWords[i] });
			br.partRevealedCount = i + 1;
			scheduleNext(i + 1);
		}, partDelays[i]);
	};
	scheduleNext(br.partRevealedCount);
}

/**
 * Mark a wrong tossup answer correct after the tossup has ended: undo its neg and award the 10
 * (or 15) it would have earned. Anyone but the answerer may do it, or the answerer when alone.
 * Points only: the bonus that answer would have earned isn't replayed.
 */
export function overrideAnswer(room: GameRoom, byPlayerId: string, playerId: string): void {
	const by = room.players.get(byPlayerId);
	const player = room.players.get(playerId);
	if (!by || !player) return;
	if (byPlayerId === playerId && room.players.size > 1) return;
	// Only once the tossup is over (dead, answered, or into its bonus), so it can't change live play
	if (room.tossupReading && !room.bonusReading) return;
	const miss = room.tossupMisses.find((m) => m.playerId === playerId && !m.overridden);
	if (!miss) return;

	miss.overridden = true;
	if (miss.penalty < 0) {
		player.score -= miss.penalty;
		player.negs--;
	}
	const points = miss.inPowerZone ? 15 : 10;
	player.score += points;
	if (miss.inPowerZone) player.powers++;
	else player.tens++;

	log.info(`Room ${room.code} — ${by.name} marked ${player.name}'s answer correct (+${points})`);
	broadcast(room, {
		type: "answer_overridden",
		playerId,
		playerName: player.name,
		byName: by.name,
		points,
	});
	broadcastPlayerList(room);
}

export function skipQuestion(room: GameRoom): void {
	// Nothing to skip yet, and advancing would skip past a question that hasn't been written
	if (
		room.phase === "waiting_for_questions" ||
		room.phase === "lobby" ||
		room.phase === "game_over"
	)
		return;
	cancelPendingAudioReady(room);
	const tr = room.tossupReading;
	if (tr?.intervalHandle) {
		clearTimeout(tr.intervalHandle);
		tr.intervalHandle = null;
	}
	const br = room.bonusReading;
	if (br?.intervalHandle) {
		clearTimeout(br.intervalHandle);
		br.intervalHandle = null;
	}
	if (room.answerTimer) {
		clearTimeout(room.answerTimer);
		room.answerTimer = null;
	}

	if (room.tossupReading) {
		broadcast(room, {
			type: "tossup_dead",
			answer: room.tossupReading.answer,
			words: room.tossupReading.words,
		});
	}

	advanceToNextQuestion(room);
}

export function endGame(room: GameRoom): void {
	if (room.phase === "game_over") return; // already ended: don't record results twice
	cancelPendingAudioReady(room);
	if (room.tossupReading?.intervalHandle) {
		clearTimeout(room.tossupReading.intervalHandle);
	}
	if (room.bonusReading?.intervalHandle) {
		clearTimeout(room.bonusReading.intervalHandle);
	}
	if (room.answerTimer) {
		clearTimeout(room.answerTimer);
		room.answerTimer = null;
	}

	void stopInfinite(room);

	// Clearing these makes every pending timer and in-flight judge call bail out
	room.tossupReading = null;
	room.bonusReading = null;
	room.phase = "game_over";
	room.lastActivity = Date.now();

	const players = Array.from(room.players.values())
		.sort((a, b) => b.score - a.score)
		.map((p) => ({
			id: p.id,
			name: p.name,
			score: p.score,
			bonusScore: p.bonusScore,
			powers: p.powers,
			tens: p.tens,
			negs: p.negs,
			team: p.team,
		}));

	broadcast(room, { type: "phase_change", phase: "game_over" });
	broadcast(room, { type: "game_over", players });

	// History, just for fun: one row per connected player.
	const results = Array.from(room.players.values()).flatMap((p) => {
		const userId = playerUserId(room, p.id);
		return userId
			? [
					{
						userId,
						setName: room.questionSetName,
						score: p.score,
						powers: p.powers,
						tens: p.tens,
						negs: p.negs,
					},
				]
			: [];
	});
	if (results.length > 0) {
		getDb()
			.gameResult.createMany({ data: results })
			.catch((err) =>
				log.warn(`endGame — saving results failed: ${err instanceof Error ? err.message : err}`),
			);
	}
}

export function nextQuestion(room: GameRoom): void {
	if (room.phase !== "between_questions") return;
	// startTossup ends the game when the set is used up, or waits for an infinite room's writer
	startTossup(room);
}
