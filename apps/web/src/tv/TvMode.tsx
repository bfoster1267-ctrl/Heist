// TV Mode: the Heist table on a big screen (a TV browser, or a computer cast to the TV), while each
// player plays their own hand on their phone. The TV is its own guest connection that only watches,
// so it never sees a hand or a face-down card. Friends join by scanning the QR code it shows.
import qrcode from "qrcode-generator";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { OnlineTable } from "../online/OnlineLobby";
import { tvSession, type OnlineSession } from "../online/session";
import "../online/online.css";
import "./tv.css";

function useSession(sess: OnlineSession | null) {
  const [, force] = useState(0);
  useEffect(() => sess?.subscribe(() => force((n) => n + 1)), [sess]);
}

function codeFromUrl(): string {
  const c = new URLSearchParams(location.search).get("code") ?? "";
  return /^[A-Za-z2-9]{5}$/.test(c) ? c.toUpperCase() : "";
}

/** The invite link as a QR code, drawn as an SVG of dark squares (no picture to load). */
function Qr({ text }: { text: string }) {
  const cells = useMemo(() => {
    const q = qrcode(0, "M");
    q.addData(text);
    q.make();
    const n = q.getModuleCount();
    const d: string[] = [];
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (q.isDark(r, c)) d.push(`M${c + 4} ${r + 4}h1v1h-1z`);
    return { n: n + 8, d: d.join("") };
  }, [text]);
  return (
    <svg className="tv-qr" viewBox={`0 0 ${cells.n} ${cells.n}`} shapeRendering="crispEdges" role="img" aria-label="QR code to join this table">
      <rect width={cells.n} height={cells.n} fill="#fff" />
      <path d={cells.d} fill="#111" />
    </svg>
  );
}

/** Whose decision the room is waiting on, with seconds left, big enough to read from the couch. */
function TvClock({ sess }: { sess: OnlineSession }) {
  const now = useSyncExternalStore(
    (cb) => {
      const t = window.setInterval(cb, 250);
      return () => clearInterval(t);
    },
    () => Math.floor(Date.now() / 250),
  );
  const w = sess.waiting;
  const seat = w ? sess.room?.seats[w.seat] : null;
  if (!w || !seat || seat.kind !== "human") return null;
  const left = Math.max(0, Math.ceil((w.deadline - now * 250) / 1000));
  return (
    <div className={"tv-clock" + (left <= 5 ? " hurry" : "")} aria-live="polite">
      Up: {seat.name} <b>{left}</b>
    </div>
  );
}

/** Tonight's wins at this table, by name, counted on the TV across rematches. */
function useTonight(sess: OnlineSession | null) {
  const [wins, setWins] = useState<Record<string, number>>({});
  useEffect(() => {
    if (!sess) return;
    const counted = new Set<number>();
    return sess.onMessage((m) => {
      if (m.t !== "gameOver" || counted.has(m.game)) return;
      counted.add(m.game);
      const names = m.winners.map((w) => sess.room?.seats[w]?.name).filter((n): n is string => !!n);
      setWins((x) => {
        const y = { ...x };
        for (const n of names) y[n] = (y[n] ?? 0) + 1;
        return y;
      });
    });
  }, [sess]);
  return wins;
}

function Tonight({ wins }: { wins: Record<string, number> }) {
  const rows = Object.entries(wins).sort((a, b) => b[1] - a[1]);
  if (!rows.length) return null;
  return (
    <div className="tv-tonight">
      <div className="tv-tonight-head">Tonight</div>
      {rows.map(([name, n]) => (
        <div key={name} className="tv-tonight-row">
          <span>{name}</span>
          <b>{n}</b>
        </div>
      ))}
    </div>
  );
}

export function TvMode({ onExit }: { onExit: () => void }) {
  const [code, setCode] = useState(codeFromUrl);
  const [sess, setSess] = useState<OnlineSession | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useSession(sess);
  const wins = useTonight(sess);
  // a wrong code comes back as an error; let them try another
  useEffect(() => {
    if (sess && sess.error && !sess.room) {
      setErr(sess.error);
      sess.client.close();
      setSess(null);
    }
  });

  const watch = () => {
    const c = code.trim().toUpperCase();
    if (!/^[A-Z2-9]{5}$/.test(c)) return;
    history.replaceState(null, "", `/tv?code=${c}`);
    const s = tvSession();
    setErr(null);
    setSess(s);
    // join once the guest connection is up; it rejoins by itself after a drop
    const go = () => {
      if (s.status === "online") {
        stop();
        s.client.join(c, true);
      }
    };
    const stop = s.subscribe(go);
    go();
  };

  const room = sess?.room ?? null;
  if (sess && room && room.status !== "lobby" && sess.feed.game > 0) {
    return (
      <div className="tv-mode playing">
        <OnlineTable tv sess={sess} onExit={onExit} onWin={() => {}} />
        <TvClock sess={sess} />
        <Tonight wins={wins} />
        {sess.status !== "online" && <div className="online-banner top">Reconnecting...</div>}
      </div>
    );
  }

  if (sess && room) {
    const link = `${location.origin}/?table=${room.code}`;
    const people = room.seats.filter((s) => s.kind === "human");
    return (
      <div className="tv-mode lobby">
        <div className="tv-join">
          <Qr text={link} />
          <div className="tv-join-text">
            <div className="tv-title">HEIST</div>
            <div className="tv-step">Scan to sit down</div>
            <div className="tv-or">
              or go to <b>{location.host}</b> and type
            </div>
            <div className="tv-code">{room.code}</div>
          </div>
        </div>
        <div className="tv-seats">
          {room.seats.map((s) => (
            <div key={s.seat} className={"tv-seat " + s.kind + (s.kind === "human" && !s.connected ? " away" : "")}>
              {s.kind === "open" ? "Open seat" : s.name}
            </div>
          ))}
        </div>
        <Tonight wins={wins} />
        <div className="tv-fine">
          {people.length} of {room.players} seated · empty seats get bots · {room.turnSeconds}-second turns · the host deals from their phone
        </div>
      </div>
    );
  }

  return (
    <div className="tv-mode entry">
      <div className="tv-title">HEIST on the TV</div>
      <div className="tv-step">The table goes on this screen. Everyone plays their hand on their phone.</div>
      <form
        className="tv-form"
        onSubmit={(e) => {
          e.preventDefault();
          watch();
        }}
      >
        <input
          className="tv-input"
          value={code}
          onChange={(e) => setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 5))}
          placeholder="CODE"
          aria-label="Table code"
          autoFocus
        />
        <button className="btn gold huge" type="submit" disabled={code.length !== 5 || (!!sess && !room)}>
          {sess && !room ? "Connecting..." : "Show the table"}
        </button>
      </form>
      <div className="tv-fine">
        On your phone, tap Play Heist, then Play on a TV, and type that table code here. Tip: cast this browser tab to the TV, and click once on the page so sound can play.
      </div>
      {err && <div className="tv-fine err">{err}</div>}
    </div>
  );
}
