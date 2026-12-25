// Play with friends: make a table and share its code, join one by code, or sit at an open public
// table. Once the host deals, the same Table as solo play runs, fed by the game server.
import { AnimatePresence, motion } from "motion/react";
import { Suspense, lazy, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Table } from "../table/Table";
import { Chips, CrewBadge } from "../table/pieces";
import { ALL_DRINKS, RANKED_LEVEL, RANKED_PLAYERS, levelInfo, rankedPublic } from "@heist/profile";
import { PlayerCard } from "../account/Profile";
import { InviteFriends, InviteToast } from "../account/Friends";
import { useAccount } from "../account/useAccount";
import { STAKES } from "../wallet";
import { inviteCode, session, type OnlineSession } from "./session";
import { onlineSource } from "./useOnlineTable";
import { dismissAlertsAsk, shouldAskForAlerts, turnOnAlerts, useAlertState } from "../alerts";
import { ARCADE_GAMES, type ArcadeGameId } from "../arcade/ArcadeHub";
import { shareUrl, useCrazyGamesPlay } from "../crazygames";
import { buzz } from "../haptics";
import { card as cardSound, click } from "../sound";
import "../arcade/arcade.css";
import "./online.css";

const Solitaire = lazy(() => import("../solitaire/Solitaire").then((m) => ({ default: m.Solitaire })));

export { inviteCode };

/** TV Mode tables give each decision 15 seconds (30 elsewhere), with the countdown on the TV. */
const TV_TURN_SECONDS = 15;

function useSession(sess: OnlineSession) {
  const [, force] = useState(0);
  useEffect(() => sess.subscribe(() => force((n) => n + 1)), [sess]);
  return sess;
}

function inviteLink(code: string) {
  // on CrazyGames, their invite link to the game on their portal (see crazygames.ts)
  return shareUrl(`/?table=${code}`);
}

export function OnlineLobby({
  name,
  chips,
  join,
  queueNow,
  onExit,
  onBuyIn,
  onWin,
  onEnd,
  onArcade,
  onOpenArcade,
}: {
  name: string;
  chips: number;
  /** a code to join straight away (from an invite link) */
  join?: string | null;
  /** Quick Play from the main lobby: get in line for this table straight away, and show just the line */
  queueNow?: { players: number; stakes: number } | null;
  onExit: () => void;
  onBuyIn: (stakes: number) => void;
  /** the table has played out to the end (won = chips won, 0 if not) */
  onWin: (won: number) => void;
  /** any game you sat in has finished, won or not (the account shows its rewards card) */
  onEnd?: () => void;
  /** switch to any solo arcade game while waiting in queue */
  onArcade?: (game?: ArcadeGameId) => void;
  /** open the full Arcade Hub modal */
  onOpenArcade?: () => void;
}) {
  const sess = useSession(useMemo(() => session(name), [name]));
  const room = sess.room;
  const [sol, setSol] = useState(false);
  const joined = useRef(false);
  useEffect(() => {
    if (join && !joined.current && sess.status === "online") {
      joined.current = true;
      sess.client.join(join);
      try {
        history.replaceState(null, "", location.pathname);
      } catch {
        /* ignore */
      }
    }
  }, [join, sess.status, sess]);

  // Quick Play: in line the moment the socket is up. While that line stands the screen shows only the
  // line (seats filling, the clock); cancelling it goes back to the main lobby.
  const [quick, setQuick] = useState(!!queueNow);
  const queued = useRef(false);
  useEffect(() => {
    if (!queueNow || queued.current || sess.status !== "online" || sess.room) return;
    queued.current = true;
    sess.syncAccount();
    sess.client.queue(queueNow.players, queueNow.stakes);
  }, [queueNow, sess.status, sess]);
  // turned down (not enough chips, say): the full online lobby shows why
  useEffect(() => {
    if (quick && queued.current && sess.error) setQuick(false);
  }, [quick, sess.error]);

  // out of line and back to the main lobby (not waiting for the server's word, or the lobby would think we're still in line)
  const backOut = () => {
    sess.queue = null;
    onExit();
  };

  // a buy-in for each game this player is dealt into
  const paid = useRef(0);
  const seated = room && sess.seat !== null;
  useEffect(() => {
    // (coming back to a game you were already dealt into starts from a sync: that buy-in was paid then)
    if (room && seated && room.status === "playing" && sess.feed.game > 0 && !sess.feed.base && paid.current !== sess.feed.game) {
      paid.current = sess.feed.game;
      onBuyIn(room.stakes);
    }
  }, [room, seated, sess.feed.game, onBuyIn]);

  const leave = () => {
    const r = sess.room;
    if (r?.status === "playing" && sess.seat !== null && !window.confirm("Leave this game? You'll lose your buy-in, and you can't come back to this game.")) return;
    forgetTable();
    sess.leave();
    // after a ranked game, back to the online lobby to queue again
    if (r?.ranked && r.status === "over") return;
    onExit();
  };

  // remember the table while you're dealt in, so you can get back to it after closing the app
  useEffect(() => {
    if (room && sess.seat !== null && room.status === "playing") rememberTable(room.code);
    else if (room?.status === "over") forgetTable();
  }, [room, sess.seat]);

  // CrazyGames: a dealt table (or Solitaire while queued) is gameplay; the lobby isn't
  const atTable = !!room && room.status !== "lobby" && sess.feed.game > 0;
  useCrazyGamesPlay(atTable || (sol && !room));

  if (atTable) {
    return <OnlineTable sess={sess} onExit={leave} onWin={onWin} onEnd={onEnd} />;
  }

  // Solitaire while waiting in the queue: the queue timer rides along on top, and the table takes over
  // the moment it's dealt (the return above)
  if (sol && !room)
    return (
      <Suspense fallback={<div className="loading">Opening the vault…</div>}>
        <Solitaire
          onExit={() => setSol(false)}
          banner={
            sess.queue ? (
              <QueueStrip
                sess={sess}
                onSwitchGame={(g) => {
                  setSol(false);
                  onArcade?.(g);
                }}
                activeGame="solitaire"
                onOpenArcade={onOpenArcade}
                inline
              />
            ) : (
              <div className="queue-strip">Not in the queue any more</div>
            )
          }
        />
      </Suspense>
    );

  return (
    <div className="lobby">
      {!room && (
        // the way out sits top-left, where every other screen keeps it (you stay in line: a bar on the
        // main lobby says so and brings you back)
        <button
          className="acct-back online-back"
          onClick={() => {
            click();
            buzz("tap");
            onExit();
          }}
          aria-label="Back to main lobby"
        >
          <span aria-hidden>←</span> Lobby
        </button>
      )}
      <motion.div className="lobby-card online-card" initial={{ y: 30, opacity: 0 }} animate={{ y: 0, opacity: 1 }}>
        {room ? (
          <RoomView sess={sess} onLeave={() => sess.leave()} />
        ) : quick && !sess.error ? (
          <div className="lobby-col queue-only">
            <div className="logo">HEIST</div>
            {sess.queue ? (
              <QueueCard sess={sess} onSolitaire={() => setSol(true)} onArcade={onArcade} onOpenArcade={onOpenArcade} onCancel={backOut} />
            ) : (
              <div className="queue-card" role="status">
                <div className="queue-title">Finding a table...</div>
                <div className="fine">{sess.status === "offline" ? "Can't reach the game server." : "Connecting..."}</div>
                <button
                  className="btn ghost"
                  onClick={() => {
                    sess.client.unqueue();
                    backOut();
                  }}
                  aria-label="Back to main lobby"
                >
                  Back
                </button>
              </div>
            )}
          </div>
        ) : (
          <Pick
            sess={sess}
            chips={chips}
            onSolitaire={() => setSol(true)}
            onArcade={onArcade}
            onOpenArcade={onOpenArcade}
          />
        )}
        {sess.error && (
          <div className="online-error" onClick={() => sess.clearError()}>
            {sess.error}
          </div>
        )}
      </motion.div>
      <InviteToast here={room?.code} />
    </div>
  );
}

const TABLE_KEY = "heist.table";
const TABLE_AT_KEY = "heist.table.at";
/** a table you were dealt into this long ago is surely over (the banner stops offering it) */
const TABLE_STALE_MS = 2 * 60 * 60_000;
function rememberTable(code: string) {
  try {
    localStorage.setItem(TABLE_KEY, code);
    localStorage.setItem(TABLE_AT_KEY, String(Date.now()));
  } catch {
    /* private mode */
  }
}
function forgetTable() {
  try {
    localStorage.removeItem(TABLE_KEY);
    localStorage.removeItem(TABLE_AT_KEY);
  } catch {
    /* ignore */
  }
}
function lastTable(): string | null {
  try {
    return localStorage.getItem(TABLE_KEY);
  } catch {
    return null;
  }
}

type Mode = "casual" | "ranked";
const MODE_KEY = "heist.mode";

function Pick({
  sess,
  chips,
  onSolitaire,
  onArcade,
  onOpenArcade,
}: {
  sess: OnlineSession;
  chips: number;
  onSolitaire: () => void;
  onArcade?: (game?: ArcadeGameId) => void;
  onOpenArcade?: () => void;
}) {
  const { me } = useAccount();
  // signed in or out since the socket opened: play as the account the app shows
  useEffect(() => sess.syncAccount(), [sess, me?.id]);
  const [mode, setModeState] = useState<Mode>(() => {
    try {
      return localStorage.getItem(MODE_KEY) === "ranked" ? "ranked" : "casual";
    } catch {
      return "casual";
    }
  });
  const setMode = (m: Mode) => {
    setModeState(m);
    try {
      localStorage.setItem(MODE_KEY, m);
    } catch {
      /* private mode */
    }
  };
  const level = me ? levelInfo(me.progress.xp).level : 1;
  const locked = !me || me.guest ? "Sign in to play Ranked." : level < RANKED_LEVEL ? `Ranked unlocks at level ${RANKED_LEVEL}. You're level ${level}.` : null;
  const ranked = mode === "ranked";
  const myRank = me ? rankedPublic(me.progress.ranked, Date.now()) : null;
  const [players, setPlayers] = useState(4);
  const [back, setBack] = useState(lastTable);
  const [stake, setStake] = useState(0);
  const [isPrivate, setPrivate] = useState(true);
  const [code, setCode] = useState("");
  useEffect(() => {
    if (sess.status !== "online") return;
    sess.client.list();
    const t = window.setInterval(() => sess.client.list(), 5000);
    return () => clearInterval(t);
  }, [sess, sess.status]);
  const buyIn = STAKES[stake].buyIn;
  const online = sess.status === "online";
  return (
    <>
      <div className="lobby-col">
        <div className="logo">HEIST</div>
        <div className="tagline">Casual, Ranked or with friends</div>
        <div className="wallet">
          <Chips amount={chips} />
          <span className="dim">play chips</span>
        </div>
        {back && (
          <button
            className="btn gold big"
            disabled={!online}
            onClick={() => {
              click();
              buzz("tap");
              sess.client.join(back);
              forgetTable();
              setBack(null);
            }}
            aria-label={`Return to your table ${back}`}
          >
            Back to your table ({back})
          </button>
        )}
        <div className="field">
          <span>Join a table</span>
          <div className="code-row">
            <input
              className="code-input"
              value={code}
              maxLength={5}
              placeholder="CODE"
              autoCapitalize="characters"
              onChange={(e) => setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ""))}
            />
            <button
              className="btn primary"
              disabled={!online || code.length !== 5}
              onClick={() => {
                click();
                buzz("tap");
                sess.client.join(code);
              }}
              aria-label="Join table"
            >
              Join
            </button>
          </div>
        </div>
        <div className="field">
          <span>Open tables</span>
          {sess.rooms.length ? (
            <div className="open-tables">
              {sess.rooms.map((r) => (
                <button
                  key={r.code}
                  className="open-table"
                  disabled={chips < r.stakes}
                  onClick={() => {
                    click();
                    buzz("tap");
                    sess.client.join(r.code);
                  }}
                  aria-label={`Join table ${r.code}, ${r.players} players, buy-in ${r.stakes.toLocaleString()}`}
                >
                  <b>{r.players} players</b>
                  <span>Buy-in {r.stakes.toLocaleString()}</span>
                  <span className="dim">
                    {r.open} seat{r.open > 1 ? "s" : ""} open
                  </span>
                </button>
              ))}
            </div>
          ) : (
            <div className="fine">{online ? "No open tables right now. Start one!" : sess.status === "connecting" ? "Connecting..." : "Offline"}</div>
          )}
        </div>
      </div>
      <div className="lobby-col">
        <div className="seg mode-seg" role="tablist" aria-label="Game mode">
          <button
            role="tab"
            aria-selected={!ranked}
            className={!ranked ? "on" : ""}
            onClick={() => {
              click();
              buzz("tap");
              setMode("casual");
            }}
          >
            Casual
          </button>
          <button
            role="tab"
            aria-selected={ranked}
            className={ranked ? "on" : ""}
            onClick={() => {
              click();
              buzz("tap");
              setMode("ranked");
            }}
          >
            Ranked{locked ? " 🔒" : ""}
          </button>
        </div>
        {ranked ? (
          <div className="ranked-head">
            {myRank && myRank.games ? (
              <>
                <b>{myRank.label}</b>
                <span>
                  {myRank.rp.toLocaleString()} RP · MMR {myRank.mmr.toLocaleString()}
                </span>
              </>
            ) : (
              <b>Unranked this season</b>
            )}
          </div>
        ) : (
          <div className="field">
            <span>Start a table</span>
            <div className="seg">
              {[3, 4, 5, 6].map((n) => (
                <button
                  key={n}
                  className={players === n ? "on" : ""}
                  onClick={() => {
                    click();
                    buzz("tap");
                    setPlayers(n);
                  }}
                  aria-label={`${n} players`}
                >
                  {n}
                </button>
              ))}
            </div>
          </div>
        )}
        <div className="stakes-grid">
          {STAKES.map((st, i) => (
            <button
              key={st.name}
              className={"stake" + (stake === i ? " on" : "")}
              disabled={chips < st.buyIn}
              onClick={() => {
                click();
                buzz("tap");
                setStake(i);
              }}
              aria-label={`${st.name} stake, buy-in ${st.buyIn.toLocaleString()}`}
            >
              <span className="stake-name">{st.name}</span>
              <span className="stake-buy">Buy-in {st.buyIn.toLocaleString()}</span>
            </button>
          ))}
        </div>
        {!ranked && (
          <div className="seg">
            <button
              className={isPrivate ? "on" : ""}
              onClick={() => {
                click();
                buzz("tap");
                setPrivate(true);
              }}
              aria-label="Friends only table"
            >
              Friends only
            </button>
            <button
              className={!isPrivate ? "on" : ""}
              onClick={() => {
                click();
                buzz("tap");
                setPrivate(false);
              }}
              aria-label="Open to anyone table"
            >
              Open to anyone
            </button>
          </div>
        )}
        {sess.queue ? (
          <QueueCard
            sess={sess}
            onSolitaire={onSolitaire}
            onArcade={onArcade}
            onOpenArcade={onOpenArcade}
          />
        ) : ranked ? (
          <div className="start-row">
            <button
              className="btn gold huge"
              disabled={!online || !!locked || chips < buyIn}
              onClick={() => {
                cardSound();
                buzz("tap");
                sess.client.queue(RANKED_PLAYERS, buyIn, true);
              }}
              aria-label="Play Ranked queue"
            >
              Play Ranked
            </button>
          </div>
        ) : (
          <div className="start-row">
            <button
              className="btn gold huge"
              disabled={!online || chips < buyIn}
              onClick={() => {
                cardSound();
                buzz("tap");
                sess.client.queue(players, buyIn);
              }}
              aria-label="Play now queue"
            >
              Play now
            </button>
            <button
              className="btn primary huge"
              disabled={!online || chips < buyIn}
              onClick={() => {
                cardSound();
                buzz("tap");
                sess.client.create({ players, stakes: buyIn, isPrivate });
              }}
              aria-label="Start a table"
            >
              Start a table
            </button>
            <button
              className="btn ghost huge"
              disabled={!online || chips < buyIn}
              onClick={() => {
                cardSound();
                buzz("tap");
                // a couch table: friends only, a quicker clock so the room isn't kept waiting
                sess.client.create({ players, stakes: buyIn, isPrivate: true, turnSeconds: TV_TURN_SECONDS, tv: true });
              }}
              aria-label="Play on a TV"
            >
              Play on a TV
            </button>
          </div>
        )}
        {ranked ? (
          <div className="fine">
            {locked ?? `${RANKED_PLAYERS} players, no bots, no coaching. Finish in the top half to climb. Chips are play money only.`}
          </div>
        ) : (
          <div className="fine">Play now seats you with other players looking for the same game. Bots sit down in the empty seats one by one while you wait, and the table deals within a minute. Chips are play money only.</div>
        )}
      </div>
    </>
  );
}

/** While you wait for a table, once: offer a phone alert for when it's your turn (never on first load). */
function AlertsAsk() {
  useAlertState();
  const [busy, setBusy] = useState(false);
  if (!shouldAskForAlerts()) return null;
  return (
    <div className="alerts-ask" role="note">
      <div>
        <b>Get a buzz on your turn?</b>
        <div className="fine">If you switch apps while you wait, we'll tell you when it's your move. Friends can invite you to their tables the same way.</div>
      </div>
      <div className="alerts-ask-btns">
        <button
          className="btn gold small"
          disabled={busy}
          onClick={async () => {
            click();
            buzz("tap");
            setBusy(true);
            await turnOnAlerts();
            setBusy(false);
          }}
          aria-label="Turn on turn alerts"
        >
          Turn on
        </button>
        <button
          className="btn ghost small"
          onClick={() => {
            click();
            buzz("tap");
            dismissAlertsAsk();
          }}
          aria-label="Dismiss turn alerts"
        >
          Not now
        </button>
      </div>
    </div>
  );
}

/** Seconds now, ticking once a second. */
function useSeconds() {
  return useSyncExternalStore(
    (cb) => {
      const t = window.setInterval(cb, 1000);
      return () => clearInterval(t);
    },
    () => Math.floor(Date.now() / 1000),
  );
}
const mmss = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

/** The queue, squeezed into one line: who's in, the timer, and a way out of line. With `onOpen` the line
 *  itself is a button back to the queue (on screens away from it). */
function QueueStrip({
  sess,
  onOpen,
  onSwitchGame,
  activeGame,
  onOpenArcade,
  inline,
}: {
  sess: OnlineSession;
  onOpen?: () => void;
  onSwitchGame?: (game: ArcadeGameId) => void;
  activeGame?: ArcadeGameId | null;
  onOpenArcade?: () => void;
  inline?: boolean;
}) {
  const q = sess.queue!;
  const now = useSeconds();
  const left = Math.max(0, Math.ceil(q.startsAt / 1000 - now));
  const waited = Math.max(0, now - Math.floor(sess.queuedSince / 1000));
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!switcherOpen) return;
    const onDocClick = (e: MouseEvent | TouchEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setSwitcherOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSwitcherOpen(false);
    };
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("touchstart", onDocClick);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("touchstart", onDocClick);
      window.removeEventListener("keydown", onKey);
    };
  }, [switcherOpen]);

  const currentGame = ARCADE_GAMES.find((g) => g.id === activeGame);
  const currentGameLabel = currentGame ? currentGame.title : "Arcade";

  const words = (
    <span className="queue-strip-words">
      {q.ranked ? "Ranked" : "Finding players"} · {seatedCount(q)}/{q.players} · <b>{mmss(waited)}</b>
      {!q.ranked && (left > 0 ? ` · bots in ${mmss(left)}` : " · dealing...")}
    </span>
  );
  return (
    <div className="queue-strip" role="status">
      <span className="queue-strip-dot" aria-hidden />
      {onOpen ? (
        <button
          className="queue-strip-go"
          onClick={() => {
            click();
            buzz("tap");
            onOpen();
          }}
          aria-label="You're in line for a table. Back to the queue"
        >
          {words}
          <span className="queue-strip-back">
            In line <span aria-hidden>›</span>
          </span>
        </button>
      ) : (
        words
      )}
      {(onSwitchGame || onOpenArcade) && (
        <div className="queue-switcher-wrapper" ref={menuRef}>
          <button
            type="button"
            className={`queue-switcher-toggle ${switcherOpen ? "active" : ""}`}
            onClick={(e) => {
              e.stopPropagation();
              click();
              buzz("tap");
              setSwitcherOpen((o) => !o);
            }}
            aria-label="Switch solo arcade game while in queue"
            aria-expanded={switcherOpen}
            title="Switch solo game"
          >
            <span aria-hidden>🕹️</span>
            <span>{currentGameLabel}</span>
            <span className="arrow" aria-hidden>{switcherOpen ? "▴" : "▾"}</span>
          </button>
          {switcherOpen && (
            <div
              className={`queue-switcher-menu ${inline ? "drop-down" : "drop-up"}`}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="queue-switcher-head">
                <div>
                  <div className="queue-switcher-head-title">ARCADE SWITCHER</div>
                  <div className="queue-switcher-head-sub">Switch games without losing queue spot</div>
                </div>
              </div>
              {ARCADE_GAMES.map((g) => {
                const isCurrent = activeGame === g.id;
                const c1 = g.art.cards[0];
                return (
                  <button
                    key={g.id}
                    type="button"
                    className={`queue-switcher-item ${isCurrent ? "active" : ""}`}
                    onClick={() => {
                      cardSound();
                      buzz("tap");
                      setSwitcherOpen(false);
                      onSwitchGame?.(g.id);
                    }}
                    aria-label={`Switch to ${g.title}`}
                  >
                    <span className={`queue-switcher-item-badge ${c1.red ? "red" : ""}`}>
                      {c1.isSymbol ? c1.rank : `${c1.rank}${c1.suit}`}
                    </span>
                    <span className="queue-switcher-item-text">
                      <span className="queue-switcher-item-title">{g.title}</span>
                      <span className="queue-switcher-item-sub">{g.subtitle}</span>
                    </span>
                    {isCurrent && <span className="queue-switcher-active-tag">Playing</span>}
                  </button>
                );
              })}
              {onOpenArcade && (
                <div className="queue-switcher-footer">
                  <button
                    type="button"
                    className="queue-switcher-hub-btn"
                    onClick={() => {
                      click();
                      buzz("tap");
                      setSwitcherOpen(false);
                      onOpenArcade();
                    }}
                    aria-label="Browse All in Arcade Hub"
                  >
                    <span>Browse All in Arcade Hub ⇗</span>
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
      <button
        className="queue-strip-x"
        onClick={() => {
          click();
          buzz("tap");
          sess.client.unqueue();
        }}
        aria-label="Leave the queue"
      >
        ✕
      </button>
    </div>
  );
}

/**
 * In line for a table but somewhere else in the app (the lobby, Solitaire): a bar that says so and
 * takes you back to the queue, and takes you to the table the moment it's dealt.
 */
export function QueueBar({
  name,
  onBack,
  onDone,
  inline,
  onSwitchGame,
  activeGame,
  onOpenArcade,
}: {
  name: string;
  /** back to the online lobby (it shows the queue, or the table once dealt) */
  onBack: () => void;
  /** out of line without a table (left the queue, or the server turned it down) */
  onDone: () => void;
  /** as a strip inside a screen's own layout (Solitaire's banner) instead of floating over it */
  inline?: boolean;
  /** switch directly to any solo arcade game while staying in line */
  onSwitchGame?: (game: ArcadeGameId) => void;
  /** active solo game id */
  activeGame?: ArcadeGameId | null;
  /** open the full Arcade Hub modal */
  onOpenArcade?: () => void;
}) {
  const sess = useSession(useMemo(() => session(name), [name]));
  const dealt = !!sess.room;
  const inLine = !!sess.queue;
  const go = useRef({ onBack, onDone });
  go.current = { onBack, onDone };
  useEffect(() => {
    if (dealt) go.current.onBack();
    else if (!inLine) go.current.onDone();
  }, [dealt, inLine]);
  if (!sess.queue) return null;
  const strip = (
    <QueueStrip
      sess={sess}
      onOpen={onBack}
      onSwitchGame={onSwitchGame}
      activeGame={activeGame}
      onOpenArcade={onOpenArcade}
      inline={inline}
    />
  );
  return inline ? strip : <div className="queue-float">{strip}</div>;
}

/** Out of the online lobby while dealt in at a table (the app closed or crashed mid-game): a bar like the
 *  queue bar, to sit back down. Your seat is held for the whole game; a bot plays it meanwhile. */
export function TableBar({ onBack }: { onBack: (code: string) => void }) {
  const [code, setCode] = useState(() => {
    const c = lastTable();
    if (!c) return null;
    try {
      const at = Number(localStorage.getItem(TABLE_AT_KEY));
      // older builds kept no time: offer those once more, then the next table keeps one
      if (at && Date.now() - at > TABLE_STALE_MS) {
        forgetTable();
        return null;
      }
    } catch {
      /* private mode */
    }
    return c;
  });
  if (!code) return null;
  return (
    <div className="queue-float">
      <div className="queue-strip" role="status">
        <span className="queue-strip-dot" aria-hidden />
        <button
          className="queue-strip-go"
          onClick={() => {
            click();
            buzz("tap");
            // sitting back down remembers it again; if the game is over, this stops the bar coming back
            forgetTable();
            setCode(null);
            onBack(code);
          }}
          aria-label={`Your table ${code} is still going. Back to the table`}
        >
          <span className="queue-strip-words">
            Your table <b>{code}</b> is still going
          </span>
          <span className="queue-strip-back">
            Back to table <span aria-hidden>›</span>
          </span>
        </button>
        {/* hides the bar for now; "Back to your table" in Play online still works */}
        <button className="queue-strip-x" aria-label="Hide" onClick={() => setCode(null)}>
          ✕
        </button>
      </div>
    </div>
  );
}

/** seats taken so far in a line: people in it plus the bots that have sat down */
function seatedCount(q: NonNullable<OnlineSession["queue"]>) {
  const people = Math.min(q.waiting, q.players);
  return people + Math.min(q.bots ?? 0, q.players - people);
}

/** Waiting in the quick queue: who's in line, and when bots fill the rest. */
function QueueCard({
  sess,
  onSolitaire,
  onArcade,
  onOpenArcade,
  onCancel,
}: {
  sess: OnlineSession;
  onSolitaire: () => void;
  onArcade?: (game?: ArcadeGameId) => void;
  onOpenArcade?: () => void;
  /** after leaving the line (Quick Play goes back to the main lobby) */
  onCancel?: () => void;
}) {
  const q = sess.queue!;
  const now = useSeconds();
  const left = Math.max(0, Math.ceil(q.startsAt / 1000 - now));
  const people = Math.min(q.waiting, q.players);
  const bots = Math.min(q.bots ?? 0, q.players - people);
  return (
    <div className="queue-card" role="status">
      <div className="queue-title">{q.ranked ? "Finding a ranked table..." : "Finding players..."}</div>
      <div className="queue-seats" aria-label={`${people + bots} of ${q.players} seats taken`}>
        {Array.from({ length: q.players }, (_, i) => {
          const kind = i === 0 ? "you" : i < people ? "player" : i < people + bots ? "bot" : "open";
          return (
            <span key={i} className={"queue-seat " + kind}>
              {kind === "you" ? "YOU" : kind === "player" ? "👤" : kind === "bot" ? "BOT" : ""}
            </span>
          );
        })}
      </div>
      <div>
        {people + bots} of {q.players} seated · Buy-in {q.stakes.toLocaleString()}
      </div>
      <div className="fine">
        {q.ranked ? "No bots in Ranked: the table deals when six are in line." : left > 0 ? `Real players take seats as they join. Bots fill the rest within ${mmss(left)}.` : "Dealing..."}
      </div>
      <button
        className="btn primary"
        onClick={() => {
          cardSound();
          buzz("tap");
          if (onArcade) onArcade("solitaire");
          else onSolitaire();
        }}
        aria-label="Play Solitaire while you wait"
      >
        Play Solitaire while you wait
      </button>
      {onOpenArcade && (
        <button
          className="btn ghost"
          onClick={() => {
            click();
            buzz("tap");
            onOpenArcade();
          }}
          aria-label="Browse Solo Arcade"
        >
          Browse Solo Arcade ({ARCADE_GAMES.length} Games)
        </button>
      )}
      <button
        className="btn ghost"
        onClick={() => {
          click();
          buzz("tap");
          sess.client.unqueue();
          onCancel?.();
        }}
        aria-label="Cancel queue"
      >
        Cancel
      </button>
      <AlertsAsk />
    </div>
  );
}

/** names a player gets without choosing one: guests start as "Ace" (or "Player" on the server) */
const STOCK_NAME = /^(Ace|Player|Guest\b.*)$/;
const ASKED_KEY = "heist.askedName";
function askedName() {
  try {
    return sessionStorage.getItem(ASKED_KEY) === "1";
  } catch {
    return false;
  }
}
function markAskedName() {
  try {
    sessionStorage.setItem(ASKED_KEY, "1");
  } catch {
    /* private mode: asked again next table, which is fine */
  }
}

/** The host's table settings before the deal: seats, turn clock and how the bots in empty chairs play. */
function TableSettings({ sess }: { sess: OnlineSession }) {
  const room = sess.room!;
  const seated = room.seats.filter((x) => x.kind !== "open").length;
  const pick = (o: Parameters<OnlineSession["client"]["configure"]>[0]) => {
    click();
    buzz("tap");
    sess.client.configure(o);
  };
  const seg = <T extends string | number>(label: string, opts: [T, string][], on: T, set: (v: T) => void, off?: (v: T) => boolean) => (
    <div className="field">
      <span>{label}</span>
      <div className="seg">
        {opts.map(([v, text]) => (
          <button key={String(v)} className={on === v ? "on" : ""} disabled={off?.(v)} onClick={() => on !== v && set(v)} aria-label={`${label}: ${text}`}>
            {text}
          </button>
        ))}
      </div>
    </div>
  );
  return (
    <div className="table-settings">
      {seg("Seats", [3, 4, 5, 6].map((n) => [n, String(n)] as [number, string]), room.players, (players) => pick({ players }), (n) => n < seated)}
      {seg("Turn clock", [[15, "15s"], [30, "30s"], [60, "60s"]] as [number, string][], room.turnSeconds, (turnSeconds) => pick({ turnSeconds }))}
      {seg("Bots", [["easy", "Easy"], ["normal", "Normal"], ["hard", "Hard"]] as ["easy" | "normal" | "hard", string][], room.botLevel, (botLevel) => pick({ botLevel }))}
    </div>
  );
}

function RoomView({ sess, onLeave }: { sess: OnlineSession; onLeave: () => void }) {
  const room = sess.room!;
  const host = room.hostId === sess.client.userId;
  const [copied, setCopied] = useState(false);
  const share = async () => {
    const url = inviteLink(room.code);
    try {
      if (navigator.share) await navigator.share({ title: "Heist", text: `Join my Heist table: ${room.code}`, url });
      else {
        await navigator.clipboard.writeText(url);
        setCopied(true);
        window.setTimeout(() => setCopied(false), 2000);
      }
    } catch {
      /* cancelled */
    }
  };
  const humans = room.seats.filter((s) => s.kind === "human").length;
  // tap your own seat to change your name; a stock name (an invited friend who's new here) is asked once
  const mine = sess.seat === null ? null : room.seats[sess.seat];
  // a TV table asks everyone who sits down for the name the room will see (QR joiners get an auto-name)
  const [editing, setEditing] = useState(() => !!mine && (STOCK_NAME.test(mine.name) || !!room.tv) && !askedName());
  const [draft, setDraft] = useState("");
  useEffect(() => {
    if (editing) markAskedName();
  }, [editing]);
  if (editing && !mine) setEditing(false);
  return (
    <>
      <div className="lobby-col">
        <div className="tagline">Table code</div>
        <div className="room-code">{room.code}</div>
        {/* friends get a notification that opens the app at this table; a texted link is for everyone else */}
        <InviteFriends code={room.code} seated={room.seats.map((s) => s.userId)} onText={share} />
        <button
          className="btn gold big"
          onClick={() => {
            click();
            buzz("tap");
            void share();
          }}
          aria-label="Text an invite link"
        >
          {copied ? "Link copied" : "Text an invite link"}
        </button>
        <div className="fine">
          {room.players} players · Buy-in {room.stakes.toLocaleString()} · {room.isPrivate ? "Friends only" : "Open to anyone"}
        </div>
        {sess.seat === null && <div className="fine">You're watching this table.</div>}
        {/* TV Mode: the table on a big screen, hands on phones */}
        <div className="fine tv-hint">
          Playing on a TV? Open <b>{location.host}/tv</b> on it and type <b>{room.code}</b>. Friends scan the code on the TV.
          {room.turnSeconds !== 30 ? ` ${room.turnSeconds}-second turns.` : ""}
        </div>
        <button
          className="btn ghost"
          onClick={() => {
            click();
            buzz("tap");
            onLeave();
          }}
          aria-label="Leave table"
        >
          Leave table
        </button>
      </div>
      <div className="lobby-col">
        <div className="field">
          <span>Seats</span>
          <div className="room-seats">
            {room.seats.map((s) =>
              s.seat === sess.seat && editing ? (
                <form
                  key={s.seat}
                  className="room-seat me editing"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (draft.trim() && draft.trim() !== s.name) sess.client.rename(draft);
                    setEditing(false);
                  }}
                >
                  <CrewBadge color={s.seat} size={28} />
                  <input className="seat-name-input" value={draft} maxLength={20} placeholder="Your name" autoFocus aria-label="Your name" onChange={(e) => setDraft(e.target.value)} />
                  <button
                    className="btn gold small"
                    type="submit"
                    disabled={!draft.trim()}
                    onClick={() => {
                      click();
                      buzz("tap");
                    }}
                    aria-label="Save name"
                  >
                    Save
                  </button>
                </form>
              ) : s.seat === sess.seat ? (
                <button
                  key={s.seat}
                  className="room-seat me"
                  title="Change your name"
                  aria-label="Change your name"
                  onClick={() => {
                    click();
                    buzz("tap");
                    setDraft(s.name);
                    setEditing(true);
                  }}
                >
                  <CrewBadge color={s.seat} size={28} />
                  <span>{s.name}</span>
                  {s.userId === room.hostId && <span className="tag">host</span>}
                  <span className={"tag dim" + (s.userId === room.hostId ? " near" : "")}>✎ name</span>
                </button>
              ) : (
                <div key={s.seat} className={"room-seat" + (s.kind === "open" ? " open" : "")}>
                  <CrewBadge color={s.seat} size={28} />
                  <span>{s.kind === "open" ? "Open seat" : s.name}</span>
                  {s.kind === "human" && s.userId === room.hostId && <span className="tag">host</span>}
                  {s.kind === "human" && !s.connected && <span className="tag dim">away</span>}
                </div>
              ),
            )}
          </div>
          {editing && <div className="fine">Pick the name everyone at the table will see.</div>}
        </div>
        {host && !room.ranked && <TableSettings sess={sess} />}
        {host ? (
          <button
            className="btn primary huge"
            onClick={() => {
              cardSound(4);
              buzz("tap");
              sess.client.start();
            }}
            aria-label="Deal cards"
          >
            Deal{humans < room.players ? ` (bots fill ${room.players - humans})` : ""}
          </button>
        ) : (
          <div className="fine waiting-host">Waiting for the host to deal...</div>
        )}
        <AlertsAsk />
      </div>
    </>
  );
}

/** tv: the shared big screen (TV Mode): watch only, no table talk, no seat to take */
export function OnlineTable({ sess, onExit, onWin, onEnd, tv }: { sess: OnlineSession; onExit: () => void; onWin: (won: number) => void; onEnd?: () => void; tv?: boolean }) {
  const room = sess.room!;
  const useSource = useMemo(() => onlineSource(sess), [sess]);
  const settings = useMemo(() => ({ players: room.players, name: sess.client.name ?? "", stakes: room.stakes }), [room.players, room.stakes, sess]);
  const host = room.hostId === sess.client.userId;
  const talk = useMemo(
    () => ({
      send: (text: string) => sess.client.chat(text),
      listen: (heard: (seat: number, text: string) => void) => sess.onMessage((m) => m.t === "chat" && m.seat !== null && heard(m.seat, m.text)),
      drink: (to: number, emoji: string) => {
        const d = ALL_DRINKS.find((x) => x.emoji === emoji);
        // the server charges the coins; a "no_coins" error comes back like any other
        if (d) sess.client.drink(d.id, to);
      },
      listenDrinks: (got: (from: number, to: number, emoji: string) => void) =>
        sess.onMessage((m) => {
          const d = m.t === "drink" && ALL_DRINKS.find((x) => x.id === m.id);
          if (m.t === "drink" && d) for (const to of m.to) got(m.from, to, d.emoji);
        }),
    }),
    [sess],
  );
  const seats = room.seats;
  const mine = sess.seat === null ? null : seats[sess.seat];
  // a player's full profile, opened from the card a held seat shows
  const [card, setCard] = useState<string | null>(null);
  // everyone's lines show in the chat bubble they wear
  const looks = useMemo(() => Object.fromEntries(seats.map((s) => [s.seat, s.badge?.chat])), [seats]);
  const tags = useMemo(() => {
    const t: Record<number, string> = {};
    for (const s of seats) if (s.badge?.rank) t[s.seat] = s.badge.rank;
    return t;
  }, [seats]);
  const away = useMemo(() => {
    const a: Record<number, "away" | "bot"> = {};
    for (const s of seats) if (s.kind === "human" && (s.autopilot || !s.connected)) a[s.seat] = s.autopilot ? "bot" : "away";
    return a;
  }, [seats]);
  return (
    <>
      <Table
        key={sess.feed.game}
        settings={settings}
        seat={sess.seat ?? 0}
        useSource={useSource}
        talk={tv ? undefined : talk}
        bubbleLooks={looks}
        watching={sess.seat === null}
        follow={tv}
        controller={!tv && !!room.tv && sess.seat !== null}
        away={away}
        clock={<TurnClock sess={sess} />}
        place={`Table ${room.code}`}
        clean={room.ranked}
        tags={tags}
        onProfile={(seat) => {
          const id = seats[seat]?.kind === "human" ? seats[seat].userId : null;
          if (id) setCard(id);
        }}
        seatOf={(seat) => ({ bot: seats[seat]?.kind !== "human", userId: seats[seat]?.kind === "human" ? seats[seat].userId : null })}
        botLevel={room.botLevel}
        onYourTurn={() => setCard(null)}
        onExit={onExit}
        // the server says who takes the pot: never a player who wasn't there at the end, nor a spectator
        onGameOver={() => {
          const go = sess.gameOver;
          if (go && sess.seat !== null && go.paid.includes(sess.seat)) onWin(Math.floor((room.stakes * room.players) / go.paid.length));
          if (sess.seat !== null) onEnd?.();
        }}
        // a spectator can sit in for the next game; then only the host deals it (ranked tables play one game)
        onAgain={room.ranked || tv ? undefined : host ? () => sess.client.start() : sess.seat === null ? () => sess.client.sit() : undefined}
        againLabel={!host && sess.seat === null ? "Take a seat" : undefined}
        forfeit={sess.seat !== null && !!sess.gameOver?.abandoned.includes(sess.seat)}
      />
      {sess.status !== "online" && <div className="online-banner top">Reconnecting...</div>}
      {mine?.autopilot && room.status === "playing" && (
        <div className="online-banner autopilot">
          A bot is playing for you.
          <button
            className="btn primary small"
            onClick={() => {
              click();
              buzz("tap");
              sess.client.autopilot(false);
            }}
            aria-label="Resume control from bot"
          >
            I'm back
          </button>
        </div>
      )}
      {sess.seat === null && !tv && room.status !== "over" && <div className="online-banner">You're watching this table</div>}
      <AnimatePresence>{card && <PlayerCard id={card} onClose={() => setCard(null)} />}</AnimatePresence>

    </>
  );
}

/** Seconds left on your decision. */
function TurnClock({ sess }: { sess: OnlineSession }) {
  const now = useSyncExternalStore(
    (cb) => {
      const t = window.setInterval(cb, 250);
      return () => clearInterval(t);
    },
    () => Math.floor(Date.now() / 250),
  );
  const ask = sess.ask;
  if (!ask) return null;
  const left = Math.max(0, Math.ceil((ask.deadline - now * 250) / 1000));
  if (left > 60) return null;
  return <div className={"turn-clock" + (left <= 10 ? " low" : "")}>{left}s</div>;
}
