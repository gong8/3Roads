import { createLogger, getDb } from "@3roads/shared";
import type { WebSocket } from "ws";
import { createInfiniteState, stopInfinite } from "./infinite.js";
import { socketUsers } from "./socket-users.js";
import { deleteAudio } from "./tts.js";
import type {
	BonusData,
	CreateRoomMsg,
	ExternalPacket,
	GameMode,
	GameRoom,
	InfiniteState,
	Player,
	TossupData,
} from "./types.js";

const log = createLogger("api:game:rooms");

export const activeRooms = new Map<string, GameRoom>();

// Track disconnected players for reconnection grace period
const disconnectedPlayers = new Map<
	string,
	{ roomCode: string; player: Player; timeout: ReturnType<typeof setTimeout> }
>();

function generateRoomCode(): string {
	const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ";
	for (let attempt = 0; attempt < 100; attempt++) {
		let code = "";
		for (let i = 0; i < 4; i++) {
			code += chars[Math.floor(Math.random() * chars.length)];
		}
		if (!activeRooms.has(code)) return code;
	}
	throw new Error("Failed to generate unique room code");
}

interface DbTossup {
	id: string;
	question: string;
	answer: string;
	powerMarkIndex: number | null;
	imageUrl: string | null;
	category: string;
	subcategory: string;
	difficulty: string;
}

interface DbBonus {
	id: string;
	leadin: string;
	category: string;
	subcategory: string;
	difficulty: string;
	parts: { partNum: number; text: string; answer: string; value: number }[];
}

export function toTossupData(t: DbTossup): TossupData {
	return {
		id: t.id,
		question: t.question,
		answer: t.answer,
		powerMarkIndex: t.powerMarkIndex,
		imageUrl: t.imageUrl ?? undefined,
		category: t.category,
		subcategory: t.subcategory,
		difficulty: t.difficulty,
	};
}

export function toBonusData(b: DbBonus): BonusData {
	return {
		id: b.id,
		leadin: b.leadin,
		category: b.category,
		subcategory: b.subcategory,
		difficulty: b.difficulty,
		parts: b.parts.map((p) => ({
			partNum: p.partNum,
			text: p.text,
			answer: p.answer,
			value: p.value,
		})),
	};
}

function generatePlayerId(): string {
	return Math.random().toString(36).slice(2, 10);
}

export async function createRoom(
	questionSetId: string | undefined,
	playerName: string,
	mode: GameMode,
	ws: WebSocket,
	ttsEnabled = false,
	includeBonuses?: boolean,
	strictness?: number,
	msPerWord?: number,
	externalPacket?: ExternalPacket,
	infiniteOptions?: CreateRoomMsg["infinite"],
	aiJudge = false,
): Promise<{ room: GameRoom; playerId: string }> {
	let tossups: TossupData[];
	let bonuses: BonusData[];
	let setName: string;
	let resolvedSetId: string;
	let infinite: InfiniteState | null = null;

	if (infiniteOptions) {
		// Questions arrive once the game is under way; the room starts empty
		infinite = await createInfiniteState(
			socketUsers.get(ws),
			infiniteOptions,
			includeBonuses !== false,
		);
		tossups = [];
		bonuses = [];
		setName = `${infinite.theme} (infinite)`;
		resolvedSetId = infinite.setId;
	} else if (externalPacket) {
		// Use pre-fetched external packet (e.g. from QB Reader) — no DB lookup needed
		tossups = externalPacket.tossups;
		bonuses = includeBonuses === false ? [] : externalPacket.bonuses;
		setName = externalPacket.name;
		resolvedSetId = `external:${externalPacket.name}`;
	} else {
		if (!questionSetId) throw new Error("questionSetId or externalPacket required");
		const db = getDb();
		// Only sets the creator can see: the public pool plus their own private ones.
		const userId = socketUsers.get(ws);
		const set = await db.questionSet.findFirst({
			where: {
				id: questionSetId,
				OR: [{ isPrivate: false }, ...(userId ? [{ ownerId: userId }] : [])],
			},
			include: {
				tossups: { orderBy: { createdAt: "asc" } },
				bonuses: {
					orderBy: { createdAt: "asc" },
					include: { parts: { orderBy: { partNum: "asc" } } },
				},
			},
		});

		if (!set) throw new Error("Question set not found");
		if (set.status === "generating") throw new Error("That set is still being generated");
		if (set.tossups.length === 0) throw new Error("Question set has no tossups");

		tossups = set.tossups.map(toTossupData);
		bonuses = (includeBonuses === false ? [] : set.bonuses).map(toBonusData);

		setName = set.name;
		resolvedSetId = questionSetId;
	}

	if (tossups.length === 0 && !infinite) throw new Error("Packet has no tossups");

	const code = generateRoomCode();
	const playerId = generatePlayerId();

	const player: Player = {
		id: playerId,
		name: playerName,
		ws,
		score: 0,
		bonusScore: 0,
		powers: 0,
		tens: 0,
		negs: 0,
		isModerator: true,
		team: mode === "teams" ? "a" : undefined,
	};

	const room: GameRoom = {
		code,
		questionSetId: resolvedSetId,
		questionSetName: setName,
		mode,
		players: new Map([[playerId, player]]),
		phase: "lobby",
		tossups,
		bonuses,
		currentQuestionIndex: 0,
		tossupReading: null,
		bonusReading: null,
		settings: {
			msPerWord: msPerWord ?? 222,
			answerTimeMs: 8000,
			bonusAnswerTimeMs: 10000,
			strictness: strictness ?? 7,
			aiJudge: aiJudge === true,
			// Audio is pregenerated for the whole set up front, which infinite rooms don't have
			ttsEnabled: ttsEnabled && !infinite,
		},
		lastActivity: Date.now(),
		answerTimer: null,
		answerTimerStartedAt: null,
		answerTimerDuration: null,
		pausedPhase: null,
		answerTimerRemaining: null,
		ttsCache: new Map(),
		pendingAudioReady: null,
		audioReadyTimeout: null,
		ttsAbort: null,
		infinite,
		tossupMisses: [],
	};

	activeRooms.set(code, room);
	log.info(
		`Room ${code} created by "${playerName}" — set="${setName}" mode=${mode} tossups=${tossups.length} bonuses=${bonuses.length}`,
	);

	return { room, playerId };
}

export function joinRoom(
	roomCode: string,
	playerName: string,
	ws: WebSocket,
): { room: GameRoom; playerId: string } {
	const room = activeRooms.get(roomCode);
	if (!room) throw new Error("Room not found");
	const playerId = generatePlayerId();
	const player: Player = {
		id: playerId,
		name: playerName,
		ws,
		score: 0,
		bonusScore: 0,
		powers: 0,
		tens: 0,
		negs: 0,
		isModerator: false,
		team: room.mode === "teams" ? "b" : undefined,
	};

	room.players.set(playerId, player);
	room.lastActivity = Date.now();
	log.info(`Room ${roomCode} — "${playerName}" joined (${playerId}), ${room.players.size} players`);

	return { room, playerId };
}

export function reconnectPlayer(
	roomCode: string,
	playerName: string,
	ws: WebSocket,
): { room: GameRoom; playerId: string } | null {
	// Check disconnected players first
	for (const [key, disc] of disconnectedPlayers) {
		// Same name is not enough: only the same account gets its seat (score, moderator
		// rights, and whose plan judges its answers) back.
		if (
			disc.roomCode === roomCode &&
			disc.player.name === playerName &&
			socketUsers.get(disc.player.ws) === socketUsers.get(ws)
		) {
			clearTimeout(disc.timeout);
			disconnectedPlayers.delete(key);
			const room = activeRooms.get(roomCode);
			if (!room) return null;
			disc.player.ws = ws;
			room.players.set(disc.player.id, disc.player);
			room.lastActivity = Date.now();
			log.info(
				`Room ${roomCode} — "${playerName}" reconnected (grace period) as ${disc.player.id}`,
			);
			return { room, playerId: disc.player.id };
		}
	}
	return null;
}

export function removePlayer(roomCode: string, playerId: string): void {
	const room = activeRooms.get(roomCode);
	if (!room) return;

	const player = room.players.get(playerId);
	if (!player) return;

	room.players.delete(playerId);
	room.lastActivity = Date.now();

	log.info(`Room ${roomCode} — "${player.name}" removed, ${room.players.size} remaining`);

	if (room.players.size === 0) {
		cleanupRoom(roomCode);
		return;
	}

	// Promote new host if needed
	if (player.isModerator) {
		const next = room.players.values().next().value;
		if (next) {
			next.isModerator = true;
			log.info(`Room ${roomCode} — "${next.name}" promoted to moderator`);
		}
	}
}

export function disconnectPlayer(roomCode: string, playerId: string): Player | null {
	const room = activeRooms.get(roomCode);
	if (!room) return null;

	const player = room.players.get(playerId);
	if (!player) return null;

	room.players.delete(playerId);

	// Grace period for reconnection
	const key = `${roomCode}:${playerId}`;
	const timeout = setTimeout(
		() => {
			disconnectedPlayers.delete(key);
			// If the player never came back, do full removal
			const r = activeRooms.get(roomCode);
			if (r && r.players.size === 0) {
				cleanupRoom(roomCode);
			} else if (r && player.isModerator) {
				const next = r.players.values().next().value;
				if (next) {
					next.isModerator = true;
					log.info(
						`Room ${roomCode} — "${next.name}" promoted to moderator (after disconnect timeout)`,
					);
				}
			}
		},
		24 * 60 * 60_000,
	);

	disconnectedPlayers.set(key, { roomCode, player, timeout });
	log.info(`Room ${roomCode} — "${player.name}" disconnected, 24h grace period`);
	return player;
}

function cleanupRoom(roomCode: string): void {
	const room = activeRooms.get(roomCode);
	if (!room) return;

	if (room.tossupReading?.intervalHandle) {
		clearTimeout(room.tossupReading.intervalHandle);
	}
	if (room.answerTimer) {
		clearTimeout(room.answerTimer);
	}
	if (room.ttsAbort) {
		room.ttsAbort.abort();
		room.ttsAbort = null;
	}
	for (const { audioId } of room.ttsCache.values()) deleteAudio(audioId);
	void stopInfinite(room);

	activeRooms.delete(roomCode);
	log.info(`Room ${roomCode} cleaned up`);
}

// Periodic cleanup
setInterval(() => {
	const now = Date.now();
	for (const [code, room] of activeRooms) {
		const idle = now - room.lastActivity;
		// Don't clean up rooms that have disconnected players waiting to reconnect
		const hasDisconnected = [...disconnectedPlayers.values()].some((d) => d.roomCode === code);
		if (hasDisconnected) continue;
		if (
			room.players.size === 0 ||
			(room.phase === "game_over" && idle > 5 * 60_000) ||
			idle > 30 * 60_000
		) {
			cleanupRoom(code);
		}
	}
}, 60_000).unref(); // the server keeps the process alive, not this sweep
