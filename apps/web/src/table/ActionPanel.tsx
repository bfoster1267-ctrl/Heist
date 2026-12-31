import { HOME_TURF, ROLES, cardLabel, isFighter, jobBases, type Answer, type Ask, type GameState, type Side } from "@heist/engine";
import { motion, useIsPresent } from "motion/react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { buzz } from "../haptics";
import { click } from "../sound";
import { panelRoom } from "./layout";
import { pressable } from "./Seat";
import { CardFace, Crew, RoleCard } from "./pieces";

/** Which hand cards the current ask lets you select, and how many. */
export function handSelect(ask: Ask | null, s: GameState, seat: number): { max: number; allow: (id: number) => boolean } | null {
  if (!ask) return null;
  const hand = s.players[seat].hand;
  if (ask.kind === "bank") return { max: ask.max, allow: () => true };
  if (ask.kind === "discard") return { max: ask.count, allow: () => true };
  if (ask.kind === "showdown") return { max: 1, allow: (id) => hand.some((c) => c.id === id && isFighter(c)) };
  return null;
}

function Stepper({ value, min, max, onChange }: { value: number; min: number; max: number; onChange: (v: number) => void }) {
  return (
    <span className="stepper">
      <button aria-label="Fewer" disabled={value <= min} onClick={() => onChange(value - 1)}>
        −
      </button>
      <span className="stepper-v" aria-live="polite">{value}</span>
      <button aria-label="More" disabled={value >= max} onClick={() => onChange(value + 1)}>
        +
      </button>
    </span>
  );
}

function Btn({ children, onClick, kind = "", disabled, label }: { children: React.ReactNode; onClick: () => void; kind?: string; disabled?: boolean; label?: string }) {
  return (
    <motion.button
      whileTap={{ scale: 0.94 }}
      className={"btn " + kind}
      disabled={disabled}
      aria-label={label}
      title={label}
      onClick={() => {
        click();
        buzz("tap");
        onClick();
      }}
    >
      {children}
    </motion.button>
  );
}

export function ActionPanel({
  ask,
  s,
  seat,
  sel,
  setSel,
  answer,
  clock,
  coach,
  plain,
}: {
  ask: Ask;
  s: GameState;
  seat: number;
  sel: number[];
  setSel: (x: number[]) => void;
  answer: (a: Answer) => void;
  /** shown in the title row (online: the turn clock) */
  clock?: ReactNode;
  /** Coached play: the coach's short read, sitting just above the decision buttons */
  coach?: ReactNode;
  /** a new player's first hand: the same choices in plainer words (no home turf, no Pen, no Fixers) */
  plain?: boolean;
}) {
  const [n, setN] = useState(1);
  const [n2, setN2] = useState(0);
  const panel = useRef<HTMLDivElement>(null);
  // Each move swaps in a new panel while the old one fades; mark the old one so it can be told apart
  const present = useIsPresent();
  // Move keyboard focus to the first choice so the game plays from the keyboard.
  useEffect(() => {
    const t = window.setTimeout(() => {
      if (document.activeElement && document.activeElement !== document.body && !panel.current?.contains(document.activeElement)) return;
      panel.current?.querySelector<HTMLElement>(".btn.primary:not(:disabled), button:not(:disabled)")?.focus({ preventScroll: true });
    }, 60);
    return () => clearTimeout(t);
  }, [ask]);
  // On a phone held sideways the panel grows up from the bottom corner; stop it under the seat above
  const [room, setRoom] = useState<number | null>(null);
  useLayoutEffect(() => {
    const fit = () => {
      const el = panel.current, canvas = el?.closest<HTMLElement>(".canvas");
      if (el && canvas) setRoom(panelRoom(el, canvas));
    };
    fit();
    // seats grow a moment later when it's their turn, and the window can turn
    const t = window.setTimeout(fit, 450);
    window.addEventListener("resize", fit);
    return () => {
      clearTimeout(t);
      window.removeEventListener("resize", fit);
    };
  }, [ask]);
  const P = s.players[seat];
  const name = (p: number) => s.players[p].name;
  const color = (p: number) => s.players[p].color;
  const me = seat;
  useEffect(() => {
    setSel([]);
    if (ask.kind === "send") setN(Math.min(ask.max, Math.max(1, ask.max - 1)));
    else if (ask.kind === "join") {
      setN(Math.min(2, ask.max));
      setN2(0);
    } else setN(1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ask]);
  const j = s.job;
  // Already have crew in the job's hideout? Winning leaves no new Foothold there, so all of yours come home.
  const alreadyIn = !!j && j.kind === "hit" && s.players[j.mark].hideouts[j.hideout][seat] > 0;
  const odds = j && j.kind === "hit" ? jobBases(s, j) : null;
  const mine = odds && j ? (j.boss === seat ? { me: odds.b, them: odds.m } : { me: odds.m, them: odds.b }) : null;
  const oddsLine = plain && mine ? (
    <div className="odds">
      Your side <b>{mine.me}</b> vs their side <b>{mine.them}</b> <span className="dim">before the cards</span>
    </div>
  ) : odds && j ? (
    <div className="odds">
      Boss side <b>{odds.b}</b> vs Mark side <b>{odds.m}</b> <span className="dim">(crew{j.kind === "hit" ? `, home turf +${s.players[j.boss].role === "mastermind" ? 2 : HOME_TURF}` : ""}) plus the cards</span>
    </div>
  ) : null;

  let title = "";
  let body: React.ReactNode = null;
  switch (ask.kind) {
    case "keepRole":
      title = "Pick your Role";
      body = (
        <div className="role-pick">
          {ask.options.map((r, i) => (
            <motion.button
              key={r}
              className="role-card"
              aria-label={`Keep ${ROLES.find((x) => x.id === r)!.name}`}
              initial={{ rotateY: 90, y: 20 }}
              animate={{ rotateY: 0, y: 0 }}
              transition={{ delay: 0.15 + i * 0.15, type: "spring", stiffness: 200, damping: 20 }}
              whileHover={{ y: -8 }}
              whileTap={{ scale: 0.97 }}
              onClick={() => {
                click();
                buzz("bump");
                answer({ kind: "keepRole", role: r });
              }}
            >
              <RoleCard role={r} />
            </motion.button>
          ))}
        </div>
      );
      break;
    case "wildcard":
      title = "Wildcard: swap Roles?";
      body = (
        <div className="btns wrap">
          {ask.targets.map((t) => (
            <Btn key={t} onClick={() => answer({ kind: "wildcard", target: t })}>
              Take {name(t)}'s {ROLES.find((r) => r.id === s.players[t].role)?.name}
            </Btn>
          ))}
          <Btn kind="ghost" onClick={() => answer({ kind: "wildcard", target: null })}>
            Not now
          </Btn>
        </div>
      );
      break;
    case "fence":
      title = "Fence: pay $2 for a discarded card?";
      body = (
        <>
          <div className="pick-row">
            {[...s.discard].reverse().slice(0, 12).map((c) => (
              <span key={c.id} className="clickable" {...pressable(() => answer({ kind: "fence", cardId: c.id }), `Buy ${cardLabel(c)}`)}>
                <CardFace card={c} size="sm" />
              </span>
            ))}
          </div>
          <div className="btns">
            <Btn kind="ghost" onClick={() => answer({ kind: "fence", cardId: null })}>
              Skip
            </Btn>
          </div>
        </>
      );
      break;
    case "bank":
      title = `Bank up to ${ask.max} card${ask.max > 1 ? "s" : ""}`;
      body = (
        <>
          <div className="hint">Tap cards in your hand. Banked cards are your cash (no change given). Keep a Score or Fixer to fight with.</div>
          <div className="btns">
            <Btn kind="primary" onClick={() => answer({ kind: "bank", cardIds: sel })} disabled={!sel.length}>
              Bank {sel.length || ""} (${P.hand.filter((c) => sel.includes(c.id)).reduce((a, c) => a + c.cash, 0)})
            </Btn>
            <Btn kind="ghost" onClick={() => answer({ kind: "bank", cardIds: [] })}>
              Skip
            </Btn>
          </div>
        </>
      );
      break;
    case "hire":
      title = `Hire crew ($${ask.cost} each)`;
      body = (
        <div className="btns">
          {Array.from({ length: ask.max + 1 }, (_, k) => (
            <Btn key={k} kind={k ? "primary" : "ghost"} onClick={() => answer({ kind: "hire", count: k })}>
              {k ? `Hire ${k}` : "None"}
            </Btn>
          ))}
        </div>
      );
      break;
    case "action": {
      title = "Your move";
      // Short buttons: the rival's crew shape and the hideout's number, so the panel stays clear of the seats
      const where = (p: number, h: number, inThere = false) => (
        <span className="move-target">
          <Crew color={color(p)} size={22} />
          <span className="ho-num">{h + 1}</span>
          {inThere && <span className="ho-in">in</span>}
        </span>
      );
      body = (
        <div className="move-grid">
          <div className="btns">
            {ask.canHit && (
              <Btn kind="primary big" label={P.role === "mastermind" ? "Hit (pick the Mark)" : "Hit (flip for the Mark)"} onClick={() => answer({ kind: "action", choice: "hit" })}>
                Hit
              </Btn>
            )}
            <Btn kind="ghost" onClick={() => answer({ kind: "action", choice: "pass" })}>
              Lay low
            </Btn>
          </div>
          {ask.busts.length > 0 && (
            <div className="btns wrap">
              <span className="lbl">Bust</span>
              {ask.busts.map((b) => (
                <Btn key={`b${b.hideout}-${b.rival}`} kind="danger target" label={`Bust ${name(b.rival)} out of hideout ${b.hideout + 1}`} onClick={() => answer({ kind: "action", choice: "bust", hideout: b.hideout, rival: b.rival })}>
                  {where(b.rival, b.hideout)}
                </Btn>
              ))}
            </div>
          )}
          {ask.wanted.length > 0 && (
            <div className="btns wrap">
              <span className="lbl">Wanted</span>
              {ask.wanted.map((w) => {
                const inThere = s.players[w.mark].hideouts[w.hideout][seat] > 0;
                return (
                  <Btn key={`w${w.mark}-${w.hideout}`} kind="warn target" label={`Wanted: hit ${name(w.mark)}'s hideout ${w.hideout + 1}${inThere ? " (you're already in)" : ""}`} onClick={() => answer({ kind: "action", choice: "wanted", mark: w.mark, hideout: w.hideout })}>
                    {where(w.mark, w.hideout, inThere)}
                  </Btn>
                );
              })}
            </div>
          )}
          {ask.wanted.length > 0 && (
            <div className="hint">
              <Crew color={color(ask.wanted[0].leader)} size={14} /> {name(ask.wanted[0].leader)} leads. Hit their crew.
            </div>
          )}
        </div>
      );
      break;
    }
    case "pickMark":
      title = ask.why === "mastermind" ? "Mastermind: pick the Mark" : "Nobody's color. Pick the Mark";
      body = (
        <>
          <div className="hint">Tap a rival at the table.</div>
          <div className="btns wrap">
            {ask.rivals.map((r) => (
              <Btn key={r} onClick={() => answer({ kind: "pickMark", mark: r })}>
                {name(r)}
              </Btn>
            ))}
          </div>
        </>
      );
      break;
    case "pickHideout":
      title = `Pick ${name(ask.mark)}'s hideout to hit`;
      body = (
        <>
          <div className="btns hideout-picks">
            {s.players[ask.mark].hideouts.map((h, i) => {
              // who else already lives there, so you can see a rival's Foothold even if the table hides it
              const others = h.map((k, seat) => ({ k, seat })).filter((e) => e.k > 0 && e.seat !== ask.mark);
              return (
                <Btn key={i} kind="hideout-pick" onClick={() => answer({ kind: "pickHideout", hideout: i })}>
                  <span>
                    Hideout {i + 1} · {h[ask.mark]} guard{h[ask.mark] === 1 ? "" : "s"}
                  </span>
                  <span className="hp-others">
                    {others.length === 0
                      ? "no Footholds"
                      : others.map(({ k, seat }) => (
                          <span key={seat} className="hp-other">
                            <Crew color={s.players[seat].color} size={14} />
                            {seat === me ? "You" : s.players[seat].name}
                            {k > 1 ? ` ×${k}` : ""}
                          </span>
                        ))}
                  </span>
                </Btn>
              );
            })}
          </div>
          {s.players[ask.mark].hideouts.some((h) => h[me] > 0) && <div className="hint">Winning where you already have crew gets you no new Foothold.</div>}
        </>
      );
      break;
    case "send":
      title = "Send your crew";
      body = (
        <>
          {oddsLine}
          <div className="btns">
            <Stepper value={n} min={1} max={ask.max} onChange={setN} />
            <Btn kind="primary" onClick={() => answer({ kind: "send", count: n })}>
              Send {n}
            </Btn>
          </div>
          <div className="hint">
            {plain
              ? "Win: 1 of your crew stays there as a Foothold. Lose: your crew get locked up for a while."
              : alreadyIn
              ? "You already have a Foothold in this hideout, so a win adds none: all your crew come home. Lose and they all go to the Pen."
              : "Win: 1 of your crew stays in this hideout as a Foothold and the rest come home. Lose: they all go to the Pen."}
          </div>
        </>
      );
      break;
    case "join":
      title = "Join the job?";
      body = (
        <>
          {oddsLine}
          {alreadyIn && <div className="already-in">You already have crew in this hideout. Backing the Boss can't win you a new Foothold here.</div>}
          {ask.split ? (
            <div className="btns wrap">
              <span className="lbl">Boss{alreadyIn ? " (you're already in)" : ""}</span>
              <Stepper value={n} min={0} max={ask.max - n2} onChange={setN} />
              <span className="lbl">Mark</span>
              <Stepper value={n2} min={0} max={ask.max - n} onChange={setN2} />
              <Btn kind="primary" onClick={() => answer({ kind: "join", B: n, M: n2 })}>
                Join
              </Btn>
              <Btn kind="ghost" onClick={() => answer({ kind: "join", B: 0, M: 0 })}>
                Stay out
              </Btn>
            </div>
          ) : (
            <div className="btns wrap">
              <Stepper value={n} min={1} max={ask.max} onChange={setN} />
              <Btn kind="gold" onClick={() => answer({ kind: "join", B: n, M: 0 })}>
                Back the Boss{alreadyIn ? " (you're already in)" : ""}
              </Btn>
              <Btn kind="danger" onClick={() => answer({ kind: "join", B: 0, M: n })}>
                Defend the Mark
              </Btn>
              <Btn kind="ghost" onClick={() => answer({ kind: "join", B: 0, M: 0 })}>
                Stay out
              </Btn>
            </div>
          )}
          <div className="hint">
            {alreadyIn
              ? "Boss side wins: you already have a Foothold here, so your crew all come home. Mark holds: defenders bank a Cut."
              : "Boss side wins: you leave 1 crew as a Foothold. Mark holds: defenders bank a Cut."}
          </div>
        </>
      );
      break;
    case "doubleCross":
      title = "Play Double-Cross?";
      body = (
        <div className="btns wrap">
          {ask.targets.map((t) => (
            <Btn key={t} kind="danger" onClick={() => answer({ kind: "doubleCross", target: t })}>
              Flip {name(t)} to the other side
            </Btn>
          ))}
          <Btn kind="ghost" onClick={() => answer({ kind: "doubleCross", target: null })}>
            Hold it
          </Btn>
        </div>
      );
      break;
    case "bet": {
      title = "Side bet";
      const pick = sel.length ? P.bank.find((c) => c.id === sel[0]) : P.bank.reduce((m, c) => (c.cash < m.cash ? c : m), P.bank[0]);
      body = (
        <>
          {oddsLine}
          <div className="pick-row">
            {P.bank.map((c) => (
              <span key={c.id} className={"clickable" + (pick && pick.id === c.id ? " picked" : "")} {...pressable(() => setSel([c.id]), `Bet $${c.cash}`)}>
                <CardFace card={c} size="xs" />
              </span>
            ))}
          </div>
          <div className="btns">
            {(["B", "M"] as Side[]).map((sd) => (
              <Btn key={sd} kind={sd === "B" ? "gold" : "danger"} onClick={() => answer({ kind: "bet", side: sd, cardId: pick!.id })}>
                ${pick?.cash} on the {sd === "B" ? "Boss" : "Mark"}
              </Btn>
            ))}
            <Btn kind="ghost" onClick={() => answer({ kind: "bet", side: null })}>
              No bet
            </Btn>
          </div>
          <div className="hint">Right: your card comes back and you bank the top Job card. Wrong: you lose it.</div>
        </>
      );
      break;
    }
    case "hackerCall":
      title = "Hacker: call a number";
      body = (
        <div className="btns wrap">
          {ask.numbers.map((k) => (
            <Btn key={k} onClick={() => answer({ kind: "hackerCall", n: k })}>
              {k}
            </Btn>
          ))}
        </div>
      );
      break;
    case "showdown": {
      title = ask.as === "bust" || ask.as === "rival" ? "Bust: lay a card face down" : plain ? "The fight: pick a card" : "Showdown: lay a card face down";
      const c = P.hand.find((x) => x.id === sel[0]);
      body = (
        <>
          {oddsLine}
          {(ask.as === "bust" || ask.as === "rival") && <div className="hint">Card plus your crew in that hideout. A Fixer counts as 0 here.</div>}
          {ask.as !== "bust" && ask.as !== "rival" && plain && <div className="hint">Your card plus your crew. Higher total wins.</div>}
          {ask.as !== "bust" && ask.as !== "rival" && !plain && <div className="hint">Score vs Score: higher total wins, tie to the Mark. A Score beats a Fixer. Fixer vs Fixer: make a deal.</div>}
          <div className="btns">
            <Btn kind="primary big" disabled={!c} onClick={() => answer({ kind: "showdown", cardId: c!.id })}>
              {c ? `Lay down ${cardLabel(c)}` : plain ? "Tap a card" : "Tap a Score or Fixer"}
            </Btn>
          </div>
        </>
      );
      break;
    }
    case "forger":
      title = "Forger: change your Score?";
      body = (
        <div className="btns wrap">
          {ask.numbers.map((k) => (
            <Btn key={k} onClick={() => answer({ kind: "forger", n: k })}>
              {k}
            </Btn>
          ))}
          <Btn kind="ghost" onClick={() => answer({ kind: "forger", n: null })}>
            Keep it
          </Btn>
        </div>
      );
      break;
    case "backup":
      title = "Play Backup (+3)?";
      body = (
        <>
          {j && (
            <div className="odds">
              Boss <b>{j.bTotal}</b> vs Mark <b>{j.mTotal}</b> <span className="dim">(tie goes to the Mark)</span>
            </div>
          )}
          <div className="btns">
            <Btn kind="gold" onClick={() => answer({ kind: "backup", side: "B" })}>
              +3 Boss
            </Btn>
            <Btn kind="danger" onClick={() => answer({ kind: "backup", side: "M" })}>
              +3 Mark
            </Btn>
            <Btn kind="ghost" onClick={() => answer({ kind: "backup", side: null })}>
              Hold
            </Btn>
          </div>
        </>
      );
      break;
    case "dealOffer":
      title = "Fixer vs Fixer: offer a deal";
      body = (
        <>
          <div className="btns wrap">
            <Btn kind="primary" onClick={() => answer({ kind: "dealOffer", offer: "foothold" })}>
              I pay $3, I leave 1 crew
            </Btn>
            <Btn onClick={() => answer({ kind: "dealOffer", offer: "walk" })}>We both walk away</Btn>
            <Btn kind="ghost" onClick={() => answer({ kind: "dealOffer", offer: null })}>
              No deal
            </Btn>
          </div>
          <div className="hint">No deal: you and the Mark each send 2 crew to the Pen.</div>
        </>
      );
      break;
    case "dealAccept":
      title = `${j ? name(j.boss) : "The Boss"} offers a deal`;
      body = (
        <>
          <div className="odds">{ask.offer === "foothold" ? "They pay you $3 and leave 1 crew in your hideout." : "Everyone walks away. Nothing lost."}</div>
          <div className="btns">
            <Btn kind="primary" onClick={() => answer({ kind: "dealAccept", accept: true })}>
              Deal
            </Btn>
            <Btn kind="danger" onClick={() => answer({ kind: "dealAccept", accept: false })}>
              No deal (2 crew each to the Pen)
            </Btn>
          </div>
        </>
      );
      break;
    case "again":
      title = "You won. Hit again?";
      body = (
        <div className="btns">
          <Btn kind="primary" onClick={() => answer({ kind: "again", again: true })}>
            Hit again
          </Btn>
          <Btn kind="ghost" onClick={() => answer({ kind: "again", again: false })}>
            End turn
          </Btn>
        </div>
      );
      break;
    case "discard":
      title = `Discard ${ask.count} (hand limit 7)`;
      body = (
        <div className="btns">
          <Btn kind="primary" disabled={sel.length !== ask.count} onClick={() => answer({ kind: "discard", cardIds: sel })}>
            Discard {sel.length}/{ask.count}
          </Btn>
        </div>
      );
      break;
  }
  return (
    <motion.div
      ref={panel}
      className={"action-panel" + (ask.kind === "keepRole" ? " wide" : ask.kind === "action" ? " compact" : "")}
      data-leaving={present ? undefined : ""}
      style={room ? { maxHeight: room, overflowY: "auto" } : undefined}
      key={ask.kind}
      role="group"
      aria-labelledby="action-title"
      initial={{ y: 30, opacity: 0 }}
      animate={{ y: 0, opacity: 1 }}
      transition={{ duration: 0.25 }}
    >
      <div className="action-title" id="action-title">
        <span className="your-move-dot" aria-hidden />
        {title}
        {clock}
      </div>
      {body}
      {coach}
    </motion.div>
  );
}

