// One online table. Holds the seats, runs the engine, answers for bots, times human decisions, and sends
// every connection only what its seat may see. Transport-agnostic: a Conn is anything with send(), and the
// clock is injected, so the whole room runs in tests without sockets or real time.

import { Bot, HeistGame, viewFor, type Ask, type BotLevel, type RuleOptions, type Frame, type GameEvent, type GameState } from "@heist/engine";
import { randomInt } from "node:crypto";
import type { ErrorCode, RoomInfo, SeatInfo, SeenFrame, ServerMsg } from "./protocol";
import { sanitizeAnswer } from "./sanitize";
import { cringeBotNames, type Badge } from "@heist/profile";
import { deadWeight } from "./deadweight";
import type { GameRecord, GameStore, StoredAnswer } from "./store";

export interface Conn {
  id: string;
  userId: string;
  name: string;
  send(msg: ServerMsg): void;
}

export interface Clock {
  now(): number;
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export const realClock: Clock = {
  now: () => Date.now(),
  set: (fn, ms) => {
    const h = setTimeout(fn, ms);
    h.unref?.();
    return h;
  },
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export interface GameOverReport {
  roomId: string;
  gameId: string;
  stakes: number;
  seats: { seat: number; userId: string | null; bot: boolean; name: string }[];
  /** who takes the pot: the table's winners who were still there, else the best-placed seat still there */
  winners: number[];
  /** who won the game on the table, including anyone who wasn't there at the end */
  tableWinners: number[];
  /** players who weren't there at the end (left, dropped, or on autopilot): they lose their buy-in */
  abandoned: number[];
  reason: "footholds" | "last_call";
  /** which game of this room (matches the `game` on gameOver) */
  game: number;
  players: number;
  /** every event of the game, for career stats */
  events: GameEvent[];
  /** how the bot seats played (for the skill rating) */
  botLevel: BotLevel;
  ranked: boolean;
  /** each seat's finish, higher is better: the table's winners, then Footholds, then banked cash */
  scores: number[];
}

export interface RoomDeps {
  store: GameStore;
  clock: Clock;
  /** hook for the chips economy (workstream 5): settle buy-ins and payouts here */
  onGameOver?: (r: GameOverReport) => void;
  /** called whenever the room's public summary changes (lobby lists, matchmaking) */
  onChange?: (room: Room) => void;
  log?: (msg: string, extra?: object) => void;
  /** level, prestige and look of a signed-in player, shown on their seat */
  badge?: (userId: string) => Badge | undefined;
  /**
   * something a player may want a phone alert for: their decision is up, or someone sat down at their
   * table. The server decides whether they're away enough to need one.
   */
  alert?: (userId: string, a: { kind: "turn" | "joined"; room: Room; name?: string }) => void;
  /** a disconnected player's decisions wait this long before a bot answers (ms) */
  graceMs?: number;
  /** a disconnected player's lobby seat is held this long (ms) */
  lobbyHoldMs?: number;
}

export interface RoomConfig {
  id: string;
  code: string;
  players: number;
  stakes: number;
  isPrivate: boolean;
  turnSeconds: number;
  rules: RuleOptions;
  botLevel: BotLevel;
  /** a ranked table: people only, one game, rank points by finishing place */
  ranked?: boolean;
  /** TV Mode: the table is on a big screen and the phones are the players' hands */
  tv?: boolean;
}

interface Seat {
  kind: "open" | "human" | "bot";
  userId: string | null;
  name: string;
  autopilot: boolean;
  timeouts: number;
  bot: Bot | null;
  holdTimer: unknown;
  /** left this game on purpose: the seat plays dead weight to the end and can't be taken back */
  left: boolean;
}

/** Frames kept for clients that reconnect and resume (older ones get a full sync instead). */
const FRAME_BUFFER = 150;
/** Two missed decisions in a row and a bot keeps playing the seat until the player is back. */
const TIMEOUTS_TO_AUTOPILOT = 2;
/** Rough time the table spends animating a frame, so a player's clock starts after they've seen the play. */
const PLAYBACK_MS: Partial<Record<GameEvent["t"], number>> = {
  reveal: 1700, result: 1800, tricks: 2500, lastCall: 1800, doubleCross: 1600, hacked: 1600, bustResult: 1400, fixerFixer: 1400,
  stuck: 1300, flip: 1300, wildcard: 1300, forged: 1300, deal: 1300,
};
const PLAYBACK_DEFAULT_MS = 700;
/** Asked only of a player holding the card, so who is deciding would give the card away. */
const SECRET_ASKS = new Set<Ask["kind"]>(["doubleCross", "backup"]);
/** one drink per player every few seconds */
const DRINK_GAP_MS = 3_000;
const PLAYBACK_CAP_MS = 30_000;

export class Room {
  readonly id: string;
  readonly code: string;
  players: number;
  readonly stakes: number;
  readonly isPrivate: boolean;
  readonly tv: boolean;
  readonly rules: RuleOptions;
  botLevel: BotLevel;
  readonly ranked: boolean;
  turnMs: number;
  hostId: string | null = null;
  status: "lobby" | "playing" | "over" = "lobby";
  seats: Seat[];
  games = 0;
  /** last time anyone was connected (epoch ms); the manager closes rooms idle too long */
  idleSince: number;

  private deps: Required<Pick<RoomDeps, "graceMs" | "lobbyHoldMs">> & RoomDeps;
  private conns = new Map<string, { conn: Conn; spectator: boolean }>();
  private game: HeistGame | null = null;
  private gameId = "";
  private recent: Frame[] = [];
  private frameCount = 0;
  private log: string[] = [];
  private askId = 0;
  private deadline = 0;
  private timer: unknown = null;
  private playbackMs = 0;
  /**
   * Boss and Mark pick showdown cards at the same time: while the Boss picks, the Mark is asked too
   * (askId is minus the Boss's). Their card is held here and played the moment the engine asks them.
   */
  private early: { seat: number; ask: Ask; askId: number; cardId: number | null } | null = null;
  /** the current decision was given the short clock because its player wasn't connected */
  private askShort = false;
  private chatTimes = new Map<string, number[]>();
  private drinkTimes = new Map<string, number>();
  /** this game's events, for career stats when it ends */
  private events: GameEvent[] = [];

  constructor(cfg: RoomConfig, deps: RoomDeps) {
    this.id = cfg.id;
    this.code = cfg.code;
    this.players = cfg.players;
    this.stakes = cfg.stakes;
    this.isPrivate = cfg.isPrivate;
    this.tv = !!cfg.tv;
    this.rules = cfg.rules;
    this.botLevel = cfg.botLevel;
    this.ranked = !!cfg.ranked;
    this.turnMs = cfg.turnSeconds * 1000;
    this.deps = { ...deps, graceMs: deps.graceMs ?? 20_000, lobbyHoldMs: deps.lobbyHoldMs ?? 60_000 };
    this.seats = Array.from({ length: cfg.players }, () => blankSeat());
    this.idleSince = deps.clock.now();
  }

  // ------------------------------------------------------------------ public summary

  info(): RoomInfo {
    return {
      id: this.id,
      code: this.code,
      status: this.status,
      players: this.players,
      stakes: this.stakes,
      isPrivate: this.isPrivate,
      tv: this.tv,
      hostId: this.hostId,
      seats: this.seats.map((s, seat): SeatInfo => ({
        seat,
        kind: s.kind,
        name: s.name,
        userId: s.userId,
        connected: s.userId !== null && this.isConnected(s.userId),
        autopilot: s.autopilot,
        badge: s.kind === "human" && s.userId ? (this.deps.badge?.(s.userId) ?? null) : null,
      })),
      spectators: [...this.conns.values()].filter((c) => c.spectator).length,
      turnSeconds: this.turnMs / 1000,
      rules: this.rules,
      botLevel: this.botLevel,
      ranked: this.ranked,
      games: this.games,
    };
  }

  openSeats() {
    return this.status === "lobby" ? this.seats.filter((s) => s.kind === "open").length : 0;
  }

  get connections() {
    return this.conns.size;
  }

  seatOf(userId: string): number | null {
    const i = this.seats.findIndex((s) => s.kind === "human" && s.userId === userId && !s.left);
    return i < 0 ? null : i;
  }

  /** A player's own screen is here. A watch-only screen signed in as them (a TV, say) doesn't count. */
  private isConnected(userId: string) {
    for (const c of this.conns.values()) if (!c.spectator && c.conn.userId === userId) return true;
    return false;
  }

  // ------------------------------------------------------------------ membership

  /** A player changed their name: their seat shows it, unless a game is being played with the old one. */
  renamed(userId: string, name: string) {
    const seat = this.seatOf(userId);
    if (seat === null || this.status === "playing") return;
    this.seats[seat].name = name;
    this.changed();
  }

  /** Add a connection. Seats the user if they had a seat, or takes an open one in the lobby; otherwise spectates. */
  join(conn: Conn, opts: { spectate?: boolean; since?: number } = {}): ErrorCode | null {
    // watch only means watch only, even for a browser signed in as a seated player: it sees no hand
    let seat = opts.spectate ? null : this.seatOf(conn.userId);
    if (seat === null && !opts.spectate && this.status === "lobby") {
      seat = this.seats.findIndex((s) => s.kind === "open");
      if (seat < 0) return "room_full";
      Object.assign(this.seats[seat], { kind: "human", userId: conn.userId, name: conn.name, autopilot: false, timeouts: 0 });
      for (const o of this.seats) if (o.kind === "human" && o.userId && o.userId !== conn.userId) this.deps.alert?.(o.userId, { kind: "joined", room: this, name: conn.name });
    }
    if (seat !== null) {
      const s = this.seats[seat];
      if (s.holdTimer !== null) this.deps.clock.clear(s.holdTimer);
      s.holdTimer = null;
      // coming back takes the seat back from the bot
      s.autopilot = false;
      s.timeouts = 0;
      if (this.status === "lobby") s.name = conn.name;
    }
    if (!this.hostId && seat !== null) this.hostId = conn.userId;
    this.conns.set(conn.id, { conn, spectator: seat === null });
    this.changed();
    this.catchUp(conn, opts.since);
    if (seat !== null && this.askShort && this.game?.pending?.seat === seat && this.status === "playing") {
      // their decision was on the short clock for a dropped connection: back to a full one
      this.issueAsk();
    }
    return null;
  }

  /** A spectator takes a seat between games: an open one, or a bot's chair from the last game. */
  sit(connId: string): ErrorCode | null {
    const c = this.conns.get(connId);
    if (!c) return "bad_message";
    if (this.status === "playing") return "bad_state";
    if (this.seatOf(c.conn.userId) !== null) return null;
    let seat = this.seats.findIndex((s) => s.kind === "open");
    if (seat < 0 && this.status === "over") seat = this.seats.findIndex((s) => s.kind === "bot");
    if (seat < 0) return "room_full";
    Object.assign(this.seats[seat], { kind: "human", userId: c.conn.userId, name: c.conn.name, autopilot: false, timeouts: 0, bot: null });
    c.spectator = false;
    if (!this.hostId) this.hostId = c.conn.userId;
    this.changed();
    return null;
  }

  /** The player chose to go: in the lobby the seat opens up; mid-game a bot plays it from here. */
  leave(connId: string) {
    const c = this.conns.get(connId);
    if (!c) return;
    this.conns.delete(connId);
    const seat = c.spectator ? null : this.seatOf(c.conn.userId);
    if (seat !== null && !this.isConnected(c.conn.userId)) {
      if (this.status === "playing") {
        this.seats[seat].left = true;
        this.setAutopilot(seat, true);
      } else this.freeSeat(seat);
    }
    this.afterDisconnect();
  }

  /** The socket dropped. The seat is held: in the lobby for a while, mid-game with a short clock. */
  disconnect(connId: string) {
    const c = this.conns.get(connId);
    if (!c) return;
    this.conns.delete(connId);
    const seat = c.spectator ? null : this.seatOf(c.conn.userId);
    if (seat !== null && !this.isConnected(c.conn.userId)) {
      if (this.status !== "playing") {
        const s = this.seats[seat];
        s.holdTimer = this.deps.clock.set(() => {
          s.holdTimer = null;
          if (s.userId && !this.isConnected(s.userId) && this.status !== "playing") {
            this.freeSeat(seat);
            this.changed();
          }
        }, this.deps.lobbyHoldMs);
      } else if (this.game?.pending?.seat === seat && this.deadline - this.deps.clock.now() > this.deps.graceMs) {
        this.issueAsk(); // shorten their clock to the reconnect grace
      }
    }
    this.afterDisconnect();
  }

  private afterDisconnect() {
    if (!this.conns.size) this.idleSince = this.deps.clock.now();
    this.changed();
  }

  private freeSeat(seat: number) {
    const s = this.seats[seat];
    const uid = s.userId;
    if (s.holdTimer !== null) this.deps.clock.clear(s.holdTimer);
    this.seats[seat] = blankSeat();
    if (uid && uid === this.hostId) {
      const next = this.seats.find((x) => x.kind === "human" && x.userId && this.isConnected(x.userId));
      this.hostId = next?.userId ?? null;
    }
  }

  // ------------------------------------------------------------------ game lifecycle

  /** Host changes the table before a deal: seats (lobby only, never fewer than the people sitting), turn clock, bot skill. */
  configure(userId: string, o: { players?: unknown; turnSeconds?: unknown; botLevel?: unknown }): ErrorCode | null {
    if (userId !== this.hostId) return "not_host";
    if (this.ranked || this.status === "playing") return "bad_state";
    if (o.players !== undefined) {
      const n = o.players;
      if (typeof n !== "number" || !Number.isInteger(n) || n < 3 || n > 6 || this.status !== "lobby") return "bad_message";
      const people = this.seats.filter((x) => x.kind !== "open");
      if (people.length > n) return "room_full";
      if (n !== this.players) {
        // keep everyone in their chair when it still exists; anyone past the end moves to an open one
        const next = Array.from({ length: n }, (_, i) => (this.seats[i] && this.seats[i].kind !== "open" ? this.seats[i] : blankSeat()));
        for (const x of this.seats.slice(n)) if (x.kind !== "open") next[next.findIndex((y) => y.kind === "open")] = x;
        this.seats = next;
        this.players = n;
      }
    }
    if (o.turnSeconds !== undefined) {
      const t = o.turnSeconds;
      if (typeof t !== "number" || !Number.isFinite(t)) return "bad_message";
      this.turnMs = Math.round(Math.min(120, Math.max(10, t))) * 1000;
    }
    if (o.botLevel !== undefined) {
      if (o.botLevel !== "easy" && o.botLevel !== "normal" && o.botLevel !== "hard") return "bad_message";
      this.botLevel = o.botLevel;
    }
    this.changed();
    return null;
  }

  /** Host starts the game (or a rematch). Empty seats get bots. */
  start(userId: string | null, seed = randomInt(2 ** 31)): ErrorCode | null {
    if (userId !== null && userId !== this.hostId) return "not_host";
    if (this.status === "playing") return "bad_state";
    // a ranked table plays one game: rematches between the same six would let friends trade rank
    if (this.ranked && this.games > 0) return "bad_state";
    const taken = new Set<string>();
    for (const s of this.seats) {
      if (s.kind === "human" && (s.left || (this.status === "over" && s.userId && !this.isConnected(s.userId)))) {
        // left after the last game: a bot takes the chair for the rematch
        Object.assign(s, { kind: "open", userId: null, left: false });
      }
      if (s.kind !== "open") taken.add(s.name);
    }
    const names = cringeBotNames(this.seats.filter((s) => s.kind === "open").length, undefined, new Set([...taken].map((n) => n.toLowerCase())));
    for (const s of this.seats) if (s.kind === "open") Object.assign(s, { kind: "bot", name: names.shift() ?? "Bot", autopilot: false });
    if (!this.seats.some((s) => s.kind === "human")) return "bad_state";
    this.games++;
    this.gameId = `${this.id}-${this.games}`;
    this.deps.store.started({
      gameId: this.gameId,
      roomId: this.id,
      code: this.code,
      game: this.games,
      seed,
      seats: this.seats.map((s) => ({ name: s.name, bot: s.kind === "bot", userId: s.userId })),
      stakes: this.stakes,
      isPrivate: this.isPrivate,
      hostId: this.hostId,
      turnSeconds: this.turnMs / 1000,
      rules: this.rules,
      botLevel: this.botLevel,
      ...(this.ranked ? { ranked: true } : {}),
      at: this.deps.clock.now(),
    });
    this.begin(seed);
    this.deps.log?.("game started", { room: this.code, game: this.gameId });
    this.advance();
    return null;
  }

  private begin(seed: number, replay: StoredAnswer[] = []) {
    this.game = new HeistGame({ seed, rules: this.rules, seats: this.seats.map((s) => ({ name: s.name, bot: s.kind === "bot" })) });
    for (const [i, s] of this.seats.entries()) {
      // a bot standing in for a person plays at normal strength, whatever the table's fill level
      s.bot = new Bot(seed + 7919 * (i + 1), { level: s.kind === "bot" ? this.botLevel : "normal" });
      s.timeouts = 0;
    }
    for (const r of replay) this.game.answer(r.seat, r.a);
    this.recent = [];
    this.events = [];
    this.frameCount = 0;
    this.log = [];
    this.status = "playing";
    this.changed();
    this.record(this.game.drainFrames(), replay.length > 0);
  }

  /** Rebuild a table the server was running when it stopped. Players reconnect with their tokens. */
  static restore(rec: GameRecord, deps: RoomDeps): Room {
    const st = rec.start;
    const room = new Room({ id: st.roomId, code: st.code, players: st.seats.length, stakes: st.stakes, isPrivate: st.isPrivate, turnSeconds: st.turnSeconds, rules: st.rules ?? { bribes: false, placeCrew: false, openDeals: false }, botLevel: st.botLevel ?? "normal", ranked: st.ranked }, deps);
    room.seats = st.seats.map((s) => ({ ...blankSeat(), kind: s.bot ? "bot" : "human", name: s.name, userId: s.userId }));
    room.hostId = st.hostId;
    room.games = st.game;
    room.gameId = st.gameId;
    room.begin(st.seed, rec.answers);
    room.advance();
    return room;
  }

  /** Keep frames for catch-up and send them to everyone (silent while rebuilding). */
  private record(frames: Frame[], silent = false) {
    if (!frames.length) return;
    const first = this.frameCount;
    this.frameCount += frames.length;
    this.recent.push(...frames);
    if (this.recent.length > FRAME_BUFFER) this.recent.splice(0, this.recent.length - FRAME_BUFFER);
    for (const f of frames) {
      this.events.push(f.ev);
      this.log.push(f.msg);
      this.playbackMs += PLAYBACK_MS[f.ev.t] ?? PLAYBACK_DEFAULT_MS;
    }
    if (this.log.length > 60) this.log.splice(0, this.log.length - 60);
    if (silent) return;
    const bySeat = new Map<number, ServerMsg>();
    for (const { conn, spectator } of this.conns.values()) {
      const seat = spectator ? -1 : (this.seatOf(conn.userId) ?? -1);
      let msg = bySeat.get(seat);
      if (!msg) {
        msg = { t: "frames", game: this.games, frames: frames.map((f, k) => seen(f, first + k, seat)) };
        bySeat.set(seat, msg);
      }
      conn.send(msg);
    }
  }

  /** Run the game forward: bots and autopilot seats answer at once; stop at a human decision or the end. */
  private advance() {
    const g = this.game;
    if (!g || this.status !== "playing") return;
    this.clearTimer();
    for (let steps = 0; steps < 100_000; steps++) {
      const p = g.pending;
      if (!p) return this.finish();
      const s = this.seats[p.seat];
      // the Mark already picked their showdown card while the Boss was picking
      const e = this.early;
      this.early = null;
      if (e && e.cardId !== null && e.seat === p.seat && p.kind === "showdown" && s.kind === "human" && !s.autopilot) {
        try {
          g.answer(p.seat, { kind: "showdown", cardId: e.cardId });
          this.deps.store.answered(this.gameId, { seat: p.seat, a: { kind: "showdown", cardId: e.cardId }, by: "player" });
          s.timeouts = 0;
          this.record(g.drainFrames());
          continue;
        } catch {
          /* the hand changed after all: ask them the usual way */
        }
      }
      if (s.kind === "human" && !s.autopilot) return this.issueAsk();
      if (!this.botAnswers(p, s.kind === "bot" ? "bot" : "autopilot")) return;
    }
  }

  private botAnswers(p: Ask, by: StoredAnswer["by"]): boolean {
    const g = this.game!;
    const s = this.seats[p.seat];
    try {
      // a person's seat with nobody playing it gets no help: see deadweight.ts
      const a = s.kind === "human" ? deadWeight(p, g.s) : s.bot!.answer(g, p);
      g.answer(p.seat, a);
      this.deps.store.answered(this.gameId, { seat: p.seat, a, by });
    } catch (e) {
      // an engine or bot bug: stop the table rather than send a broken game
      this.deps.log?.("bot failed", { room: this.code, ask: p, err: String(e) });
      this.clearTimer();
      this.status = "over";
      this.deps.store.ended(this.gameId, { winners: [], reason: "aborted", at: this.deps.clock.now() });
      this.broadcast({ t: "error", code: "bad_state", msg: "The table hit a problem and stopped. Sorry!" });
      this.changed();
      return false;
    }
    this.record(g.drainFrames());
    return true;
  }

  /** Ask the human whose decision it is, with a clock that starts after the table has animated. */
  private issueAsk() {
    const g = this.game;
    const p = g?.pending;
    if (!g || !p) return;
    this.clearTimer();
    const s = this.seats[p.seat];
    const now = this.deps.clock.now();
    const here = s.userId !== null && this.isConnected(s.userId);
    const think = here ? this.turnMs : Math.min(this.turnMs, this.deps.graceMs);
    this.askShort = !here;
    const wait = Math.min(this.playbackMs, PLAYBACK_CAP_MS) + think;
    this.playbackMs = 0;
    this.askId++;
    this.deadline = now + wait;
    const id = this.askId;
    this.timer = this.deps.clock.set(() => this.timedOut(id), wait);
    this.sendAsk(p);
    if (s.userId) this.deps.alert?.(s.userId, { kind: "turn", room: this });
    this.askEarly(p);
  }

  /** While the Boss (or a busting Boss) picks a showdown card, let the other side pick theirs too. */
  private askEarly(p: Ask) {
    const g = this.game;
    if (!g || p.kind !== "showdown" || (p.as !== "boss" && p.as !== "bust")) return;
    const m = g.s.job?.mark;
    if (m === undefined || m === null || m === p.seat) return;
    const s = this.seats[m];
    // no Score or Fixer in hand: the engine has them discard and draw first, so they can't pick yet
    if (s.kind !== "human" || s.autopilot || !s.userId || !this.isConnected(s.userId) || !g.s.players[m].hand.some((c) => c.kind === "S" || c.kind === "F")) return;
    const ask: Ask = { kind: "showdown", seat: m, as: p.as === "boss" ? "mark" : "rival" };
    // a re-sent Boss ask (they reconnected) keeps the card the Mark already picked
    const kept = this.early?.seat === m ? this.early.cardId : null;
    this.early = { seat: m, ask, askId: -this.askId, cardId: kept };
    if (kept !== null) return;
    for (const { conn, spectator } of this.conns.values()) if (!spectator && conn.userId === s.userId) conn.send({ t: "ask", askId: -this.askId, ask, deadline: this.deadline });
  }

  private sendAsk(p: Ask) {
    const s = this.seats[p.seat];
    for (const { conn, spectator } of this.conns.values()) {
      const theirs = !spectator && conn.userId === s.userId;
      if (theirs) conn.send({ t: "ask", askId: this.askId, ask: p, deadline: this.deadline });
      // only the player knows they hold a Double-Cross or a Backup: nobody else hears whose decision it is
      if (theirs || !SECRET_ASKS.has(p.kind)) conn.send({ t: "waiting", seat: p.seat, kind: p.kind, deadline: this.deadline });
    }
  }

  private timedOut(id: number) {
    this.timer = null;
    const p = this.game?.pending;
    if (!p || id !== this.askId || this.status !== "playing") return;
    const s = this.seats[p.seat];
    s.timeouts++;
    if (s.timeouts >= TIMEOUTS_TO_AUTOPILOT) s.autopilot = true;
    this.broadcast({ t: "timeout", seat: p.seat, autopilot: s.autopilot });
    if (s.autopilot) this.changed();
    if (this.botAnswers(p, "autopilot")) this.advance();
  }

  private finish() {
    const g = this.game!;
    this.clearTimer();
    this.status = "over";
    const winners = g.s.winners ?? [];
    const reason = g.s.endReason ?? "last_call";
    // anyone not at the table when it ends abandoned it, however the game went
    const abandoned = this.seats.flatMap((s, seat) => (s.kind === "human" && (s.left || s.autopilot || !s.userId || !this.isConnected(s.userId)) ? [seat] : []));
    const paid = payees(g.s, winners, abandoned);
    this.deps.store.ended(this.gameId, { winners, reason, at: this.deps.clock.now() });
    this.lastOver = { t: "gameOver", game: this.games, winners, paid, abandoned, reason, stakes: this.stakes };
    this.broadcast(this.lastOver);
    this.deps.onGameOver?.({
      roomId: this.id,
      gameId: this.gameId,
      stakes: this.stakes,
      seats: this.seats.map((s, seat) => ({ seat, userId: s.userId, bot: s.kind === "bot", name: g.s.players[seat]?.name ?? s.name })),
      winners: paid,
      tableWinners: winners,
      abandoned,
      reason,
      game: this.games,
      players: this.players,
      events: this.events,
      botLevel: this.botLevel,
      ranked: this.ranked,
      scores: this.seats.map((_, seat) => (winners.includes(seat) ? 1e9 : 0) + g.footholds(seat) * 1000 + g.cash(seat)),
    });
    for (const s of this.seats) s.autopilot = false;
    this.changed();
  }

  // ------------------------------------------------------------------ player input

  answer(connId: string, askId: unknown, raw: unknown): ErrorCode | null {
    const c = this.conns.get(connId);
    const g = this.game;
    if (!c || c.spectator || !g || this.status !== "playing") return "bad_state";
    const p = g.pending;
    const seat = this.seatOf(c.conn.userId);
    const e = this.early;
    if (e && askId === e.askId && seat === e.seat && askId === -this.askId) {
      // the Mark's showdown card, picked while the Boss is still picking: kept until the engine asks
      const a = sanitizeAnswer(e.ask, raw);
      if (!a || a.kind !== "showdown" || !g.s.players[seat].hand.some((x) => x.id === a.cardId && (x.kind === "S" || x.kind === "F"))) return "bad_message";
      e.cardId = a.cardId;
      return null;
    }
    if (!p || seat === null || p.seat !== seat || this.seats[seat].autopilot) return "not_your_turn";
    if (askId !== this.askId) return "stale_ask";
    const a = sanitizeAnswer(p, raw);
    if (!a) return "bad_message";
    try {
      g.answer(seat, a);
    } catch {
      return "illegal";
    }
    this.deps.store.answered(this.gameId, { seat, a, by: "player" });
    this.seats[seat].timeouts = 0;
    this.record(g.drainFrames());
    this.advance();
    return null;
  }

  /** A player hands their seat to a bot (or takes it back). */
  autopilot(connId: string, on: boolean): ErrorCode | null {
    const c = this.conns.get(connId);
    const seat = c ? this.seatOf(c.conn.userId) : null;
    if (seat === null || this.status !== "playing") return "bad_state";
    this.setAutopilot(seat, on);
    return null;
  }

  private setAutopilot(seat: number, on: boolean) {
    const s = this.seats[seat];
    if (s.autopilot === on) return;
    s.autopilot = on;
    s.timeouts = 0;
    this.changed();
    if (this.game?.pending?.seat === seat) {
      if (on) this.advance();
      else this.issueAsk();
    }
  }

  chat(connId: string, text: unknown): ErrorCode | null {
    const c = this.conns.get(connId);
    if (!c || typeof text !== "string") return "bad_message";
    const clean = text.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 200);
    if (!clean) return null;
    if (!this.spend(c.conn.userId)) return "rate_limited";
    const now = this.deps.clock.now();
    const seat = c.spectator ? null : this.seatOf(c.conn.userId);
    this.broadcast({ t: "chat", seat, name: c.conn.name, text: clean, at: now });
    return null;
  }

  /**
   * Who a drink from this connection goes to: one seat, or every other seat for a round (`to` null).
   * Seated players only, one drink every few seconds. The caller charges for it, then calls sendDrink.
   */
  drinkTargets(connId: string, to: unknown): { from: number; to: number[] } | ErrorCode {
    const c = this.conns.get(connId);
    const from = c && !c.spectator ? this.seatOf(c.conn.userId) : null;
    if (from === null || this.status === "lobby") return "bad_state";
    const now = this.deps.clock.now();
    if (now - (this.drinkTimes.get(c!.conn.userId) ?? -Infinity) < DRINK_GAP_MS) return "rate_limited";
    let targets: number[];
    if (to === null) targets = this.seats.map((_, i) => i).filter((i) => i !== from);
    else if (typeof to === "number" && Number.isInteger(to) && to >= 0 && to < this.seats.length && to !== from && this.seats[to].kind !== "open") targets = [to];
    else return "bad_message";
    return { from, to: targets };
  }

  sendDrink(connId: string, from: number, to: number[], id: string) {
    const c = this.conns.get(connId);
    if (!c) return;
    const at = this.deps.clock.now();
    this.drinkTimes.set(c.conn.userId, at);
    this.broadcast({ t: "drink", from, to, id, name: c.conn.name, at });
  }

  /** The person whose decision the table is waiting on right now (null when it's a bot's, or no game is on). */
  waitingOn(): string | null {
    const p = this.game?.pending;
    if (!p || this.status !== "playing" || this.timer === null) return null;
    const s = this.seats[p.seat];
    return s.kind === "human" && !s.autopilot ? s.userId : null;
  }

  /** The user id sitting at a seat (humans only). */
  userAt(seat: number): string | null {
    const s = this.seats[seat];
    return s?.kind === "human" ? s.userId : null;
  }

  /** Send everyone fresh room info (badges changed after a game settled). */
  touch() {
    this.changed();
  }

  /** Room-wide talk limit per user: 5 lines or drinks in 10 seconds. */
  private spend(userId: string): boolean {
    const now = this.deps.clock.now();
    const recent = (this.chatTimes.get(userId) ?? []).filter((t) => now - t < 10_000);
    if (recent.length >= 5) return false;
    recent.push(now);
    this.chatTimes.set(userId, recent);
    return true;
  }

  // ------------------------------------------------------------------ sending

  /** the result of the last game, for anyone who comes back to the table after it ended */
  private lastOver: Extract<ServerMsg, { t: "gameOver" }> | null = null;

  private catchUp(conn: Conn, since: number | undefined) {
    const c = this.conns.get(conn.id);
    conn.send({ t: "room", room: this.info(), you: { seat: c && !c.spectator ? this.seatOf(conn.userId) : null } });
    const g = this.game;
    if (!g || !c) return;
    const seat = c.spectator ? -1 : (this.seatOf(conn.userId) ?? -1);
    const oldest = this.frameCount - this.recent.length;
    if (typeof since === "number" && Number.isInteger(since) && since >= oldest && since <= this.frameCount) {
      const fs = this.recent.slice(since - oldest);
      if (fs.length) conn.send({ t: "frames", game: this.games, frames: fs.map((f, k) => seen(f, since + k, seat)) });
    } else {
      conn.send({ t: "sync", game: this.games, state: viewFor(g.s, seat), frame: this.frameCount, log: [...this.log] });
    }
    const p = g.pending;
    if (p && this.status === "playing" && this.timer !== null) {
      if (seat === p.seat && !this.seats[seat].autopilot) conn.send({ t: "ask", askId: this.askId, ask: p, deadline: this.deadline });
      // only the player knows they hold a Double-Cross or a Backup: nobody else hears whose decision it is
      else if (!SECRET_ASKS.has(p.kind)) conn.send({ t: "waiting", seat: p.seat, kind: p.kind, deadline: this.deadline });
    }
    if (this.status === "over" && this.lastOver?.game === this.games) conn.send(this.lastOver);
  }

  private broadcast(msg: ServerMsg) {
    for (const { conn } of this.conns.values()) conn.send(msg);
  }

  /** Seat changes: everyone gets the new room info (each with their own seat). */
  private changed() {
    const room = this.info();
    for (const { conn, spectator } of this.conns.values()) conn.send({ t: "room", room, you: { seat: spectator ? null : this.seatOf(conn.userId) } });
    this.deps.onChange?.(this);
  }

  private clearTimer() {
    if (this.timer !== null) this.deps.clock.clear(this.timer);
    this.timer = null;
  }

  /** Stop timers (room closing or server shutting down). */
  close() {
    this.clearTimer();
    for (const s of this.seats) if (s.holdTimer !== null) this.deps.clock.clear(s.holdTimer);
    this.broadcast({ t: "left" });
    this.conns.clear();
  }
}

function blankSeat(): Seat {
  return { kind: "open", userId: null, name: "", autopilot: false, timeouts: 0, bot: null, holdTimer: null, left: false };
}

function seen(f: Frame, i: number, seat: number): SeenFrame {
  return { i, ev: f.ev, msg: f.msg, state: frameView(f.state, seat) };
}

const HIDDEN = { kind: "S", score: 0, cash: 0, color: -1 } as const;

/** The same view as the engine's viewFor, for a frame snapshot that is never changed again: it shares
 * everything public with the snapshot instead of deep-copying it, which was most of the server's CPU.
 * Only ever serialised, never mutated. Tested against viewFor on every frame of whole games. */
export function frameView(st: GameState, seat: number): GameState {
  const players = st.players.map((p) => (p.seat === seat ? p : { ...p, hand: p.hand.map((_, k) => ({ ...HIDDEN, id: -1000 - p.seat * 100 - k })) }));
  let job = st.job;
  if (job && !job.revealed) {
    const hideB = job.boss !== seat && job.bossCard;
    const hideM = job.mark !== seat && job.markCard;
    if (hideB || hideM) job = { ...job, bossCard: hideB ? { ...HIDDEN, id: -1 } : job.bossCard, markCard: hideM ? { ...HIDDEN, id: -2 } : job.markCard };
  }
  return { ...st, deck: [], players, job };
}

/** Who takes the pot: the winners who were still at the table; if none were, the best-placed seats that were
 * (Footholds, then banked cash, as at Last Call). */
export function payees(s: GameState, winners: number[], abandoned: number[]): number[] {
  const here = winners.filter((w) => !abandoned.includes(w));
  if (here.length || !winners.length) return here;
  const footholds = (p: number) => s.players.reduce((k, q) => k + (q.seat === p ? 0 : q.hideouts.filter((h) => h[p] > 0).length), 0);
  const cash = (p: number) => s.players[p].bank.reduce((a, c) => a + c.cash, 0);
  const rest = s.players.map((p) => p.seat).filter((p) => !abandoned.includes(p));
  if (!rest.length) return [];
  const key = (p: number) => footholds(p) * 1000 + cash(p);
  const best = Math.max(...rest.map(key));
  return rest.filter((p) => key(p) === best);
}
