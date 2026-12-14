import React, { useState, useEffect } from 'react';
import { LineChart, Line, ResponsiveContainer, XAxis, YAxis, Tooltip } from 'recharts';
import { Trash2, Flame, TrendingUp, ChevronDown, ChevronRight, X, Flag, Undo2, Sun, Moon } from 'lucide-react';

const MARKETS = [
  { id: 'spread', label: 'Spread' },
  { id: 'moneyline', label: 'Moneyline' },
  { id: 'total', label: 'Total' },
];
const STORAGE_KEY = 'line-tracker:games';
const THEME_KEY = 'line-tracker:theme';

// Seeded from /seed-games.json, which scripts/run.mjs regenerates on a
// schedule by scraping CBS Sports (lines, scores, kickoff times) and
// Covers.com (public consensus %) -- see scripts/README for the pipeline.
// Matched by matchup, so re-seeding never duplicates existing data: it only
// adds missing games/books or appends a new snapshot when a value changed.
const SEED_URL = '/seed-games.json';

// One-time backfill for Week 1 games that finished, then rolled off CBS's
// live odds page entirely before some browsers ever loaded the automated
// pipeline -- those browsers' very first snapshot of these games fell back
// to open===current (0.0 move) because the real open data was gone by the
// time they were first seen. These are the true values, pulled from a git
// history snapshot taken while CBS still listed them. `force: true` makes
// the merge overwrite the existing (wrong) open even though opens are
// otherwise permanent once recorded -- see the merge logic below.
const HISTORICAL_LINE_CORRECTIONS = [
  { matchup: 'DAL @ NYG', force: true, lines: [{ book: 'CBS', value: -3, open: -3 }] },
  { matchup: 'GB @ MIN', force: true, lines: [{ book: 'CBS', value: 2.5, open: 1.5 }] },
  { matchup: 'WAS @ PHI', force: true, lines: [{ book: 'CBS', value: 6, open: 5.5 }] },
  { matchup: 'MIA @ LV', force: true, lines: [{ book: 'CBS', value: 3, open: 3.5 }] },
  { matchup: 'ARI @ LAC', force: true, lines: [{ book: 'CBS', value: 9.5, open: 9.5 }] },
  { matchup: 'TB @ CIN', force: true, lines: [{ book: 'CBS', value: 3.5, open: 3.5 }] },
  { matchup: 'BUF @ HOU', force: true, lines: [{ book: 'CBS', value: -1, open: -1 }] },
  { matchup: 'BAL @ IND', force: true, lines: [{ book: 'CBS', value: -3, open: -3.5 }] },
  { matchup: 'CHI @ CAR', force: true, lines: [{ book: 'CBS', value: -3, open: -3 }] },
  { matchup: 'NO @ DET', force: true, lines: [{ book: 'CBS', value: 7, open: 7 }] },
  { matchup: 'CLE @ JAC', force: true, lines: [{ book: 'CBS', value: 9, open: 8.5 }] },
  { matchup: 'ATL @ PIT', force: true, lines: [{ book: 'CBS', value: 6.5, open: 3.5 }] },
  { matchup: 'NYJ @ TEN', force: true, lines: [{ book: 'CBS', value: 1.5, open: 1.5 }] },
  { matchup: 'SF @ LAR', force: true, lines: [{ book: 'CBS', value: 3.5, open: 3.5 }] },
  { matchup: 'NE @ SEA', force: true, lines: [{ book: 'CBS', value: 3.5, open: 3.5 }] },
];

// These Week 1 games were already underway (or finished) before the
// automated pipeline existed -- their line movement was reconstructed after
// the fact from a git history snapshot, not captured live the way every
// game since has been. Excluded from the Season Journal so the record only
// reflects genuinely tracked-from-open games.
const WEEK1_BACKFILLED_MATCHUPS = new Set(HISTORICAL_LINE_CORRECTIONS.map((c) => c.matchup.toLowerCase()));

function impliedProb(odds) {
  const n = Number(odds);
  if (Number.isNaN(n) || n === 0) return 0.5;
  return n < 0 ? -n / (-n + 100) : 100 / (n + 100);
}

function average(arr) {
  if (!arr.length) return 0;
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}

function roundToHalfPoint(n) {
  return Math.round(n * 2) / 2;
}

// "Moved 2 pts" reads better than "moved 2.0 pts" -- only show a decimal
// when the movement is actually a half point.
function formatMagnitude(n) {
  return Number.isInteger(n) ? `${n}` : n.toFixed(1);
}

function formatValue(market, v) {
  const n = Number(v);
  if (Number.isNaN(n)) return '—';
  if (market === 'spread' || market === 'total') {
    // A book's own line can be a non-half-point number (e.g. an average of
    // several sportsbooks captured before rounding was added server-side)
    // -- always round to the nearest real, bettable half point for display.
    const rounded = roundToHalfPoint(n);
    return rounded > 0 ? `+${rounded}` : `${rounded}`;
  }
  if (market === 'moneyline') return n > 0 ? `+${n}` : `${n}`;
  return `${n}`;
}

function formatDate(ts) {
  return new Date(ts).toLocaleString(undefined, {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  });
}

function formatShortDate(ts) {
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function formatPct(n) {
  return Math.round(n);
}

function recordWinPct(record) {
  const decided = record.win + record.loss;
  if (!decided) return null;
  return Math.round((record.win / decided) * 100);
}

function formatScore(game) {
  if (!game.score) return null;
  return `${game.sideA} ${game.score.a} - ${game.score.b} ${game.sideB}${game.score.ot ? ' (OT)' : ''}`;
}

// Buckets a kickoff into its NFL/CFB "week" -- weeks run Tuesday-to-Monday
// (the day after Monday Night Football through the following Monday),
// identified by the Tuesday 00:00 Central that starts it.
function weekBucketStart(ts) {
  const central = new Date(new Date(ts).toLocaleString('en-US', { timeZone: 'America/Chicago' }));
  const daysSinceTuesday = (central.getDay() - 2 + 7) % 7;
  central.setHours(0, 0, 0, 0);
  central.setDate(central.getDate() - daysSinceTuesday);
  return central.getTime();
}

// Numbers each unique week bucket among the given games sequentially from 1
// (earliest), so labels read "Week 1", "Week 2" regardless of what the
// season's actual calendar dates are.
function weekNumbersFor(games) {
  const buckets = [...new Set(games.filter((g) => g.kickoffTs != null).map((g) => weekBucketStart(g.kickoffTs)))].sort((a, b) => a - b);
  const map = new Map();
  buckets.forEach((b, i) => map.set(b, i + 1));
  return map;
}

function valueLabel(market) {
  if (market === 'moneyline') return 'Odds';
  if (market === 'total') return 'Total';
  return 'Spread';
}

function movementSide(market, openRaw, currentRaw) {
  if (openRaw === undefined || currentRaw === undefined) return null;
  if (market === 'moneyline') {
    const d = impliedProb(currentRaw) - impliedProb(openRaw);
    if (d > 0.001) return 'A';
    if (d < -0.001) return 'B';
    return null;
  }
  const d = currentRaw - openRaw;
  if (market === 'spread') return d < 0 ? 'A' : d > 0 ? 'B' : null;
  return d > 0 ? 'A' : d < 0 ? 'B' : null;
}

function teamForSide(game, side) {
  return side === 'B' ? game.sideB : game.sideA;
}

// Line-history entries are stored as sideA's own raw number -- display them
// the same way the rest of the UI does: anchored to a single side for the
// whole book (whichever team the line is moving toward), so the list reads
// "-5.5 GB" then "-3.5 NYJ" as it moves toward NYJ, rather than flipping to
// whoever is numerically favored at each individual snapshot.
function formatFavoriteValue(game, valueA, side) {
  if (game.market !== 'spread' || valueA === 0) return formatValue(game.market, valueA);
  const display = side === 'B' ? -valueA : valueA;
  return `${formatValue(game.market, display)} ${teamForSide(game, side)}`;
}

function getBookList(game) {
  const seen = [];
  game.lineSnapshots.forEach((s) => { if (!seen.includes(s.book)) seen.push(s.book); });
  return seen;
}

function getBookSnaps(game, book) {
  return game.lineSnapshots.filter((s) => s.book === book).slice().sort((a, b) => a.timestamp - b.timestamp);
}

function bookOpenCurrent(game, book) {
  const snaps = getBookSnaps(game, book);
  if (!snaps.length) return null;
  return { open: snaps[0], current: snaps[snaps.length - 1] };
}

function getBookMovementSide(game, book) {
  const oc = bookOpenCurrent(game, book);
  if (!oc) return null;
  return movementSide(game.market, oc.open.valueA, oc.current.valueA);
}

// Which team a book's line entries should be displayed in terms of --
// the side the line is moving toward, falling back to whoever the flat
// value favors when there's been no movement to anchor to.
function historyLineSide(game, book) {
  const moveSide = getBookMovementSide(game, book);
  if (moveSide) return moveSide;
  const oc = bookOpenCurrent(game, book);
  if (!oc) return 'A';
  return oc.current.valueA <= 0 ? 'A' : 'B';
}

function getCombinedStats(game) {
  const books = getBookList(game);
  if (!books.length) return null;
  if (game.market === 'moneyline') {
    const opens = books.map((b) => impliedProb(bookOpenCurrent(game, b).open.valueA));
    const curs = books.map((b) => impliedProb(bookOpenCurrent(game, b).current.valueA));
    const avgOpen = average(opens);
    const avgCur = average(curs);
    const d = avgCur - avgOpen;
    return {
      openDisplay: `${(avgOpen * 100).toFixed(1)}% implied`,
      currentDisplay: `${(avgCur * 100).toFixed(1)}% implied`,
      movementSide: d > 0.001 ? 'A' : d < -0.001 ? 'B' : null,
      magnitude: Math.abs(d) * 100,
    };
  }
  const allCurs = books.map((b) => bookOpenCurrent(game, b).current.valueA);

  // A book with only one snapshot never had a real recorded open -- that
  // single value gets used as both its "open" and "current", which would
  // otherwise anchor the combined open average near current price and
  // dilute (or fully mask) real movement a book with genuine history
  // shows. Prefer books with real open-to-current history for open/
  // current/movement; fall back to every book only when none has one yet.
  const withHistory = books.filter((b) => getBookSnaps(game, b).length >= 2);
  const movementBooks = withHistory.length ? withHistory : books;
  const opens = movementBooks.map((b) => bookOpenCurrent(game, b).open.valueA);
  const curs = movementBooks.map((b) => bookOpenCurrent(game, b).current.valueA);
  const avgOpen = average(opens);
  const avgCur = average(curs);
  const d = avgCur - avgOpen;
  let side = null;
  if (game.market === 'spread') side = d < 0 ? 'A' : d > 0 ? 'B' : null;
  else side = d > 0 ? 'A' : d < 0 ? 'B' : null;

  // For spread, always display the number from whichever team the line is
  // currently moving toward -- e.g. a favorite going from -3 to -5 still
  // reads as that favorite's own number, but a favorite shrinking from -6
  // to -4 (line moving toward the underdog) flips to show the underdog's
  // own (positive) number instead, rather than the favorite's shrinking one.
  const displaySide = game.market === 'spread' && side === 'B' ? 'B' : 'A';
  const displayOpen = displaySide === 'B' ? -avgOpen : avgOpen;
  const displayCur = displaySide === 'B' ? -avgCur : avgCur;
  const favoriteSide = game.market === 'spread'
    ? (avgCur < -0.001 ? 'A' : avgCur > 0.001 ? 'B' : null)
    : null;

  return {
    openDisplay: formatValue(game.market, roundToHalfPoint(displayOpen)),
    currentDisplay: formatValue(game.market, roundToHalfPoint(displayCur)),
    displaySide,
    favoriteSide,
    movementSide: side,
    magnitude: Math.abs(roundToHalfPoint(avgCur) - roundToHalfPoint(avgOpen)),
    rangeMin: Math.min(...allCurs),
    rangeMax: Math.max(...allCurs),
  };
}

function getBookMovementMagnitude(game, book) {
  const oc = bookOpenCurrent(game, book);
  if (!oc) return 0;
  if (game.market === 'moneyline') {
    return Math.abs(impliedProb(oc.current.valueA) - impliedProb(oc.open.valueA)) * 100;
  }
  return Math.abs(roundToHalfPoint(oc.current.valueA) - roundToHalfPoint(oc.open.valueA));
}

function getPublicMajority(game) {
  if (!game.publicSnapshots.length) return null;
  const latest = game.publicSnapshots[game.publicSnapshots.length - 1];
  if (latest.publicPctA > 50) return 'A';
  if (latest.publicPctA < 50) return 'B';
  return null;
}

// Grades the "pick" implied by line movement (whichever side the line moved
// toward) against the spread using the real final score -- no manual W/L/P
// entry needed. This is what feeds the Season Journal's RLM/Chalk record;
// game.result still lets you override a specific game if this ever gets a
// score or line wrong.
function computeAtsResult(game) {
  if (!game.score || game.market !== 'spread') return null;
  const combined = getCombinedStats(game);
  if (!combined || !combined.movementSide) return null;
  const books = getBookList(game);
  if (!books.length) return null;
  const avgClose = average(books.map((b) => bookOpenCurrent(game, b).current.valueA));
  const adjustedA = game.score.a + avgClose;
  if (adjustedA === game.score.b) return 'push';
  const coverSide = adjustedA > game.score.b ? 'A' : 'B';
  return coverSide === combined.movementSide ? 'win' : 'loss';
}

// True when the line moved against the public majority -- the definition
// the Season Journal (and the Finished table's grading) uses to decide
// whether a game is worth tracking at all. False for chalk (line moved
// with the public) and for anything without enough data to classify.
function isGameRlm(game) {
  const combined = getCombinedStats(game);
  const majority = getPublicMajority(game);
  if (!combined || !combined.movementSide || !majority) return false;
  return combined.movementSide !== majority;
}

function isFlagged(game, view) {
  const majority = getPublicMajority(game);
  if (!majority) return false;
  const moveSide = view === 'ALL' ? (getCombinedStats(game) || {}).movementSide : getBookMovementSide(game, view);
  return Boolean(moveSide && moveSide !== majority);
}

function gameHasAnyRLM(game) {
  if (isFlagged(game, 'ALL')) return true;
  return getBookList(game).some((b) => isFlagged(game, b));
}

function gameHasLineChange(game) {
  return getBookList(game).some((b) => {
    const oc = bookOpenCurrent(game, b);
    return oc && oc.open.valueA !== oc.current.valueA;
  });
}

function gameMovementMagnitude(game) {
  let max = 0;
  const c = getCombinedStats(game);
  if (c) max = Math.max(max, c.magnitude);
  getBookList(game).forEach((b) => {
    max = Math.max(max, getBookMovementMagnitude(game, b));
  });
  return max;
}

function centralDateKey(ts) {
  return new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ts));
}

// Once a calendar day (Central time) is over, collapse that day's snapshots
// down to just the one it closed on -- keeps "History" from piling up dozens
// of same-day re-checks for a game still days away from kickoff.
function compactPastDays(snapshots, groupBy) {
  const todayKey = centralDateKey(Date.now());
  const latestPerPastGroup = new Map();
  const today = [];
  snapshots.forEach((s) => {
    const dateKey = centralDateKey(s.timestamp);
    if (dateKey === todayKey) { today.push(s); return; }
    const key = `${groupBy ? groupBy(s) : ''}|${dateKey}`;
    const existing = latestPerPastGroup.get(key);
    if (!existing || s.timestamp > existing.timestamp) latestPerPastGroup.set(key, s);
  });
  return [...latestPerPastGroup.values(), ...today].sort((a, b) => a.timestamp - b.timestamp);
}

function getHistoryItems(game) {
  const items = [
    ...game.lineSnapshots.map((s) => ({ ...s, kind: 'line' })),
    ...game.publicSnapshots.map((s) => ({ ...s, kind: 'public' })),
  ].sort((a, b) => a.timestamp - b.timestamp);

  // A real line move and its paired public reading (see the merge logic)
  // land at the exact same timestamp and, since every row now shows both
  // line and public% together, render identical text -- keep only one row
  // per timestamp so it doesn't look like a duplicate entry.
  const seen = new Set();
  return items.filter((item) => {
    const key = `${item.timestamp}|${historyRowText(game, item)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// A public% row only logs a new line snapshot when the line also moved (see
// the merge logic), so on its own it doesn't say what the line was at that
// check. Carry forward each book's most recent value as of that timestamp
// so every public row still shows the line alongside it.
function lineTextAsOf(game, ts) {
  const books = getBookList(game);
  const parts = books.map((b) => {
    const snap = getBookSnaps(game, b).filter((s) => s.timestamp <= ts).pop();
    if (!snap) return null;
    return `${b}: ${formatFavoriteValue(game, snap.valueA, historyLineSide(game, b))}`;
  }).filter(Boolean);
  return parts.length ? parts.join(', ') : null;
}

// Same idea in the other direction -- a line-only row otherwise showed no
// public% at all. Carry forward the most recent public reading as of that
// row's timestamp so every row (line or public triggered) shows both.
function publicTextAsOf(game, ts) {
  const snap = game.publicSnapshots.filter((s) => s.timestamp <= ts).sort((a, b) => a.timestamp - b.timestamp).pop();
  if (!snap) return null;
  const parts = [];
  if (snap.publicPctA !== undefined) parts.push(`Public: ${formatPct(snap.publicPctA)}% / ${formatPct(100 - snap.publicPctA)}%`);
  if (snap.handlePctA !== undefined) parts.push(`Handle: ${formatPct(snap.handlePctA)}% / ${formatPct(100 - snap.handlePctA)}%`);
  return parts.length ? parts.join(', ') : null;
}

function historyRowText(game, item) {
  const line = lineTextAsOf(game, item.timestamp);
  const pub = publicTextAsOf(game, item.timestamp);
  return [line, pub].filter(Boolean).join(' · ');
}

function migrateGame(g) {
  if (Array.isArray(g.lineSnapshots) && Array.isArray(g.publicSnapshots)) return g;
  const old = g.snapshots || [];
  return {
    ...g,
    lineSnapshots: old.map((s, i) => ({ id: s.id || `mig_l_${i}_${g.id}`, book: 'Original', timestamp: s.timestamp, valueA: s.valueA })),
    publicSnapshots: old.map((s, i) => ({ id: s.id ? `p_${s.id}` : `mig_p_${i}_${g.id}`, timestamp: s.timestamp, publicPctA: s.publicPctA })),
  };
}

// Flip to true to grade the Season Journal from the scraper's frozen
// public/season-journal.json (identical on every device) instead of each
// browser's own snapshots.
const USE_FROZEN_JOURNAL = true;

export default function LineMovementTracker() {
  const [games, setGames] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [journalMap, setJournalMap] = useState(null);

  useEffect(() => {
    if (!USE_FROZEN_JOURNAL) return;
    (async () => {
      try {
        const res = await fetch('/season-journal.json', { cache: 'no-store' });
        if (res.ok) setJournalMap((await res.json()).games || null);
      } catch (e) { /* offline -- rlmInfo falls back to local snapshots */ }
    })();
  }, []);
  const [saveError, setSaveError] = useState(false);
  const [onlyChanged, setOnlyChanged] = useState(false);
  const [onlyRLM, setOnlyRLM] = useState(false);
  const [sportTab, setSportTab] = useState('NFL');
  const [cfbFilter, setCfbFilter] = useState('ALL');
  const [expanded, setExpanded] = useState({});
  const [injuryExpanded, setInjuryExpanded] = useState({});
  const [expandedWeeks, setExpandedWeeks] = useState({});
  const [journalExpanded, setJournalExpanded] = useState({ rlm: false, chalk: false });
  const [selectedView, setSelectedView] = useState({});
  const [theme, setTheme] = useState(() => {
    try {
      return localStorage.getItem(THEME_KEY) === 'light' ? 'light' : 'dark';
    } catch (e) {
      return 'dark';
    }
  });

  function toggleTheme() {
    setTheme((t) => {
      const next = t === 'dark' ? 'light' : 'dark';
      try { localStorage.setItem(THEME_KEY, next); } catch (e) { /* noop */ }
      return next;
    });
  }

  useEffect(() => {
    (async () => {
    let SEED_GAMES = [];
    try {
      const res = await fetch(SEED_URL, { cache: 'no-store' });
      if (res.ok) SEED_GAMES = await res.json();
    } catch (e) {
      // seed file unreachable (e.g. offline) -- fall back to whatever's already stored
    }
    const liveKeys = new Set(SEED_GAMES.map((s) => s.matchup.toLowerCase()));
    SEED_GAMES = [...SEED_GAMES, ...HISTORICAL_LINE_CORRECTIONS.filter((c) => !liveKeys.has(c.matchup.toLowerCase()))];

    let current = [];
    let migrated = false;
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        current = parsed.map((g) => {
          const m = migrateGame(g);
          if (m !== g) migrated = true;
          return m;
        });
      }
    } catch (e) {
      // nothing saved yet, or it was corrupt — start fresh
    }

    const existingKeys = new Set(current.map((g) => g.matchup.toLowerCase()));
    // Corrections only carry a matchup + lines (no sideA/sideB/sport/etc), so
    // they must never be used to create a brand-new game -- only to patch
    // one that's already being tracked.
    const correctionKeys = new Set(HISTORICAL_LINE_CORRECTIONS.map((c) => c.matchup.toLowerCase()));
    // Same idea for run.mjs's kickoff-only backfill patches -- they carry no
    // sideA/sideB/sport/lines either, and exist purely to patch a kickoff
    // date onto a game the browser already has, never to create one.
    const toAdd = SEED_GAMES.filter((s) => !s.kickoffOnly && !existingKeys.has(s.matchup.toLowerCase()) && !correctionKeys.has(s.matchup.toLowerCase()));
    const now = Date.now();
    let changed = false;

    // When a game's own history has nothing older to anchor a backfilled
    // open to (its earlier snapshots were themselves lost to the same
    // corruption), fall back to the earliest timestamp seen anywhere in the
    // browser's data -- everything started being tracked around the same
    // time, so that's a far better guess than "just now".
    const globalEarliestTs = current.reduce((min, g) => {
      const ts = [...g.lineSnapshots, ...g.publicSnapshots].map((s) => s.timestamp);
      return ts.length ? Math.min(min, ...ts) : min;
    }, now);

    const buildBookSnapshots = (line, uid) => {
      // line.openTimestamp (when the seed provides it) is the real date this
      // game first got a spread, per the repo's own git history -- use it
      // instead of "now" so a brand-new local record (e.g. this browser
      // never saw this game before) still shows the true start date rather
      // than looking like it just appeared this instant.
      if (line.open !== undefined && line.open !== line.value) {
        return [
          { id: `l_seed_${now}_${uid}_o`, book: line.book, timestamp: line.openTimestamp ?? (now - 1), valueA: line.open },
          { id: `l_seed_${now}_${uid}_c`, book: line.book, timestamp: now, valueA: line.value },
        ];
      }
      // No separate open to show (never moved, or CBS didn't report one) --
      // anchor the single snapshot to the real first-seen date so a flat
      // line doesn't look like it opened today either.
      return [{ id: `l_seed_${now}_${uid}_c`, book: line.book, timestamp: line.openTimestamp ?? now, valueA: line.value }];
    };

    const withUpdates = current.map((g) => {
      const seed = SEED_GAMES.find((s) => s.matchup.toLowerCase() === g.matchup.toLowerCase());
      if (!seed) return g;
      let next = g;

      // Public% drifts a little on almost every run even when the line hasn't
      // moved at all, which used to flood History with far more "Public"
      // rows than line-change rows for the same stretch of time. Only grow
      // history with a new public row when it lands alongside a real line
      // move (or starts a new day) -- a same-day reading with no line move
      // just updates today's existing row in place, so the displayed %
      // stays current without piling up noise entries.
      const lineWillChange = seed.lines.some((line) => {
        const bookSnaps = next.lineSnapshots.filter((s) => s.book === line.book).sort((a, b) => a.timestamp - b.timestamp);
        return !bookSnaps.length || line.value !== bookSnaps[bookSnaps.length - 1].valueA;
      });

      if (seed.public !== undefined || seed.handlePublic !== undefined) {
        const publicSnaps = next.publicSnapshots;
        const latestPublic = publicSnaps[publicSnaps.length - 1];
        const publicChanged = seed.public !== undefined && (!latestPublic || latestPublic.publicPctA !== seed.public);
        const handleChanged = seed.handlePublic !== undefined && (!latestPublic || latestPublic.handlePctA !== seed.handlePublic);
        if (publicChanged || handleChanged) {
          changed = true;
          const sameDayNoLineMove = latestPublic
            && centralDateKey(latestPublic.timestamp) === centralDateKey(now)
            && !lineWillChange;
          // Ticket% (publicPctA) and handle% (handlePctA, share of money
          // wagered) are fetched together each run and share one snapshot
          // -- handle% can swing far from the ticket split on a few large
          // bets, which is the "smart money" signal ticket% alone can't show.
          const merged = {
            ...(latestPublic || {}),
            timestamp: now,
            ...(seed.public !== undefined ? { publicPctA: seed.public } : {}),
            ...(seed.handlePublic !== undefined ? { handlePctA: seed.handlePublic } : {}),
          };
          next = {
            ...next,
            publicSnapshots: sameDayNoLineMove
              ? [...publicSnaps.slice(0, -1), merged]
              : [...publicSnaps, { ...merged, id: `p_seed_${now}_${next.id}` }],
          };
        }
      }

      if (seed.kickoff !== undefined && next.kickoff !== seed.kickoff) {
        changed = true;
        next = { ...next, kickoff: seed.kickoff, kickoffTs: seed.kickoffTs };
      }

      if (seed.conferences !== undefined && JSON.stringify(next.conferences) !== JSON.stringify(seed.conferences)) {
        changed = true;
        next = { ...next, conferences: seed.conferences };
      }

      if (!!seed.ranked !== !!next.ranked) {
        changed = true;
        next = { ...next, ranked: !!seed.ranked };
      }

      if (seed.rankA !== next.rankA || seed.rankB !== next.rankB) {
        changed = true;
        next = { ...next, rankA: seed.rankA, rankB: seed.rankB };
      }

      if (JSON.stringify(seed.injuriesA) !== JSON.stringify(next.injuriesA) || JSON.stringify(seed.injuriesB) !== JSON.stringify(next.injuriesB)) {
        changed = true;
        next = { ...next, injuriesA: seed.injuriesA, injuriesB: seed.injuriesB };
      }

      if (seed.score !== undefined && !next.finished) {
        changed = true;
        next = { ...next, score: seed.score, finished: true, finishedAt: now };
      }

      seed.lines.forEach((line, li) => {
        const bookSnaps = next.lineSnapshots.filter((s) => s.book === line.book).sort((a, b) => a.timestamp - b.timestamp);
        const otherSnaps = next.lineSnapshots.filter((s) => s.book !== line.book);

        if (bookSnaps.length === 0) {
          changed = true;
          next = { ...next, lineSnapshots: [...next.lineSnapshots, ...buildBookSnapshots(line, `${next.id}_${li}`)] };
          return;
        }

        if (seed.force && (bookSnaps[0].valueA !== (line.open ?? line.value) || bookSnaps[bookSnaps.length - 1].valueA !== line.value)) {
          // Explicit one-time correction (see HISTORICAL_LINE_CORRECTIONS) --
          // overwrites even a previously "permanent" open.
          changed = true;
          next = { ...next, lineSnapshots: [...otherSnaps, ...buildBookSnapshots(line, `${next.id}_fix_${li}`)] };
          return;
        }

        // Once a book has a real, confirmed open (2+ snapshots), it's
        // permanent -- CBS's own computed "opening" figure can drift
        // slightly run to run, and treating that drift as a real
        // correction was wiping out true open dates on noise.
        //
        // But if this book still only has ONE snapshot, that single value
        // was never a confirmed open -- it's whatever "current" happened to
        // be the first time we saw this book (CBS's opening column can come
        // back empty/unparseable, in which case no "open" is sent at all --
        // see run.mjs). If the seed now offers a genuine, different open,
        // backfill it as the true one instead of leaving it permanently
        // stuck looking like zero movement.
        let updatedBookSnaps = bookSnaps;
        if (bookSnaps.length === 1 && line.open != null && line.open !== bookSnaps[0].valueA) {
          // bookSnaps[0].timestamp is when this single (wrong) snapshot was
          // recorded, not when we actually started tracking the game.
          // line.openTimestamp (from run.mjs's own git-history lookup) is
          // the real date -- durable even if this browser's localStorage
          // has nothing left to anchor to. Fall back to the earliest
          // timestamp already on record locally (or across the whole
          // dataset) only for older seeds that predate that field.
          const knownTimestamps = [
            ...next.lineSnapshots.map((s) => s.timestamp),
            ...next.publicSnapshots.map((s) => s.timestamp),
            globalEarliestTs,
          ];
          const earliestKnown = line.openTimestamp ?? Math.min(...knownTimestamps);
          const openSnap = { id: `l_backfill_${now}_${next.id}_${li}`, book: line.book, timestamp: earliestKnown - 1, valueA: line.open };
          updatedBookSnaps = [openSnap, ...bookSnaps];
        }

        const recordedCurrent = updatedBookSnaps[updatedBookSnaps.length - 1];
        if (line.value !== recordedCurrent.valueA) {
          updatedBookSnaps = [...updatedBookSnaps, { id: `l_upd_${now}_${next.id}_${li}`, book: line.book, timestamp: now, valueA: line.value }];
        }

        if (updatedBookSnaps !== bookSnaps) {
          changed = true;
          next = { ...next, lineSnapshots: [...otherSnaps, ...updatedBookSnaps] };
        }
      });

      return next;
    });

    let finalList = withUpdates;
    if (toAdd.length) {
      const seeded = toAdd.map((s, i) => ({
        id: `g_seed_${now}_${i}`,
        matchup: s.matchup,
        sport: s.sport,
        market: 'spread',
        sideA: s.sideA,
        sideB: s.sideB,
        kickoff: s.kickoff,
        kickoffTs: s.kickoffTs,
        conferences: s.conferences,
        ranked: !!s.ranked,
        rankA: s.rankA,
        rankB: s.rankB,
        injuriesA: s.injuriesA,
        injuriesB: s.injuriesB,
        score: s.score,
        finished: s.score !== undefined,
        finishedAt: s.score !== undefined ? now : undefined,
        lineSnapshots: s.lines.flatMap((line, li) => buildBookSnapshots(line, `${i}_${li}`)),
        publicSnapshots: (s.public !== undefined || s.handlePublic !== undefined) ? [{
          id: `p_seed_${now}_${i}`,
          timestamp: now,
          ...(s.public !== undefined ? { publicPctA: s.public } : {}),
          ...(s.handlePublic !== undefined ? { handlePctA: s.handlePublic } : {}),
        }] : [],
      }));
      finalList = [...seeded, ...withUpdates];
    }

    // Drop unfinished games that no longer appear in the current seed list
    // (e.g. a game that fell out of scope after a filter change like the
    // CFB Power-4 restriction, or a game that was only ever live-tracked
    // via SBD's early-discovery window and has since scrolled back out of
    // it). Finished games are historical record and are never pruned, even
    // if the source stops listing them. kickoffOnly patches don't count --
    // they only exist to backfill a kickoff date onto an already-finished
    // game and shouldn't protect a stale *unfinished* one from pruning.
    if (SEED_GAMES.length) {
      const seedKeys = new Set(SEED_GAMES.filter((s) => !s.kickoffOnly).map((s) => s.matchup.toLowerCase()));
      const beforeCount = finalList.length;
      finalList = finalList.filter((g) => g.finished || seedKeys.has(g.matchup.toLowerCase()));
      if (finalList.length !== beforeCount) changed = true;
    }

    finalList = finalList.map((g) => {
      const compactedLines = compactPastDays(g.lineSnapshots, (s) => s.book);
      const compactedPublic = compactPastDays(g.publicSnapshots);
      if (compactedLines.length === g.lineSnapshots.length && compactedPublic.length === g.publicSnapshots.length) return g;
      changed = true;
      return { ...g, lineSnapshots: compactedLines, publicSnapshots: compactedPublic };
    });

    setGames(finalList);
    setLoaded(true);
    if (migrated || toAdd.length || changed) {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(finalList));
      } catch (e) { /* noop */ }
    }
    })();
  }, []);

  function persist(updated) {
    setGames(updated);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(updated));
      setSaveError(false);
    } catch (e) {
      setSaveError(true);
    }
  }

  function deleteGame(gameId) {
    persist(games.filter((g) => g.id !== gameId));
  }

  function markGameFinished(gameId) {
    const updated = games.map((g) => (g.id === gameId ? { ...g, finished: true, finishedAt: Date.now() } : g));
    persist(updated);
  }

  function reopenGame(gameId) {
    const updated = games.map((g) => (g.id === gameId ? { ...g, finished: false, finishedAt: undefined, result: undefined } : g));
    persist(updated);
  }

  function setGameResult(gameId, result) {
    const updated = games.map((g) => (g.id === gameId ? { ...g, result: g.result === result ? undefined : result } : g));
    persist(updated);
  }

  function deleteLineSnapshot(gameId, snapId) {
    const updated = games.map((g) => {
      if (g.id !== gameId) return g;
      return { ...g, lineSnapshots: g.lineSnapshots.filter((s) => s.id !== snapId) };
    });
    persist(updated);
  }

  function deletePublicSnapshot(gameId, snapId) {
    const updated = games.map((g) => {
      if (g.id !== gameId) return g;
      return { ...g, publicSnapshots: g.publicSnapshots.filter((s) => s.id !== snapId) };
    });
    persist(updated);
  }

  const CFB_TABS = ['ALL', 'Top 25', 'SEC', 'Big Ten', 'ACC', 'Big 12'];
  const matchesCfbFilter = (g) => {
    if (sportTab !== 'CFB' || cfbFilter === 'ALL') return true;
    if (cfbFilter === 'Top 25') return !!g.ranked;
    return Array.isArray(g.conferences) && g.conferences.includes(cfbFilter);
  };

  const bySport = games.filter((g) => g.sport === sportTab && matchesCfbFilter(g));
  const liveGames = bySport.filter((g) => !g.finished);
  const finishedGames = [...bySport.filter((g) => g.finished)].sort((a, b) => (b.finishedAt || 0) - (a.finishedAt || 0));

  // Week numbers come from every tracked game for this sport (live +
  // finished), not just finished ones, so numbering stays stable as the
  // season progresses instead of shifting once a week's games all finish.
  const weekNumberByBucket = weekNumbersFor(bySport);
  const finishedWeekGroups = [];
  const finishedWeekGroupByNum = new Map();
  finishedGames.forEach((g) => {
    const weekNum = g.kickoffTs != null ? weekNumberByBucket.get(weekBucketStart(g.kickoffTs)) : null;
    const key = weekNum ?? 'unknown';
    if (!finishedWeekGroupByNum.has(key)) {
      const group = { weekNum, games: [] };
      finishedWeekGroupByNum.set(key, group);
      finishedWeekGroups.push(group);
    }
    finishedWeekGroupByNum.get(key).games.push(g);
  });
  finishedWeekGroups.sort((a, b) => (b.weekNum ?? -1) - (a.weekNum ?? -1));

  // Season journal: every finished game with a real line movement against
  // the known public side gets tracked as an RLM play -- games with no
  // movement, no public data, or where the line moved *with* the public
  // (chalk) aren't what this journal is for and are left out. Graded
  // automatically off the final score (computeAtsResult); g.result only
  // overrides a specific game if that ever needs a manual correction.
  //
  // Classification and grading come from public/season-journal.json, built
  // once by the scraper, so every device shows the same record -- computing
  // it from this browser's own snapshots made phone and computer disagree
  // (closing line / latest public% depend on when each last loaded a game).
  // Only if that file couldn't be loaded does it fall back to local data.
  const rlmInfo = (g) => {
    if (journalMap) {
      const e = journalMap[`${g.sport}|${g.matchup}`];
      if (!e || !e.final || !e.isRlm || e.injuryExcluded) return null;
      const result = g.result ?? e.result;
      return result ? { result, sharpSide: e.sharpSide } : null;
    }
    if (WEEK1_BACKFILLED_MATCHUPS.has(g.matchup.toLowerCase()) || !isGameRlm(g)) return null;
    const result = g.result ?? computeAtsResult(g);
    if (!result) return null;
    const combined = getCombinedStats(g);
    return { result, sharpSide: combined.movementSide === 'A' ? g.sideA : g.sideB };
  };
  const rlmRecord = { win: 0, loss: 0, push: 0, games: [] };
  if (journalMap) {
    // Count straight from the journal file, not from whichever finished games
    // this device happens to still have in localStorage -- otherwise a fresh
    // device would undercount.
    const localByKey = new Map(games.map((g) => [`${g.sport}|${g.matchup}`, g]));
    Object.entries(journalMap).forEach(([key, e]) => {
      if (!e.final || !e.isRlm || e.injuryExcluded || e.sport !== sportTab) return;
      if (sportTab === 'CFB' && cfbFilter !== 'ALL') {
        if (cfbFilter === 'Top 25' ? !e.ranked : !(Array.isArray(e.conferences) && e.conferences.includes(cfbFilter))) return;
      }
      const local = localByKey.get(key);
      const result = local?.result ?? e.result;
      if (!result) return;
      rlmRecord[result] += 1;
      rlmRecord.games.push({
        game: { id: key, matchup: e.matchup, sideA: e.sideA, sideB: e.sideB, score: e.score, finishedAt: e.kickoffTs },
        result,
        sharpSide: e.sharpSide,
      });
    });
    rlmRecord.games.sort((a, b) => (b.game.finishedAt || 0) - (a.game.finishedAt || 0));
  } else {
    finishedGames.forEach((g) => {
      const info = rlmInfo(g);
      if (!info) return;
      rlmRecord[info.result] += 1;
      rlmRecord.games.push({ game: g, result: info.result, sharpSide: info.sharpSide });
    });
  }
  let filteredGames = liveGames;
  if (onlyChanged) filteredGames = filteredGames.filter(gameHasLineChange);
  if (onlyRLM) filteredGames = filteredGames.filter((g) => isFlagged(g, 'ALL'));
  const visibleGames = [...filteredGames].sort((a, b) => {
    if (onlyChanged || onlyRLM) return gameMovementMagnitude(b) - gameMovementMagnitude(a);
    if (a.kickoffTs == null && b.kickoffTs == null) return 0;
    if (a.kickoffTs == null) return 1;
    if (b.kickoffTs == null) return -1;
    return a.kickoffTs - b.kickoffTs;
  });
  const lineChangeCount = liveGames.filter(gameHasLineChange).length;
  const rlmCount = liveGames.filter((g) => isFlagged(g, 'ALL')).length;

  return (
    <div className={`rlmw-root ${theme === 'light' ? 'rlmw-light' : ''}`}>
      <style>{`
        .rlmw-root {
          --sans:-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'SF Pro Display', 'Segoe UI Variable', 'Segoe UI', system-ui, Roboto, 'Helvetica Neue', sans-serif;
          --mono:ui-monospace, 'SF Mono', SFMono-Regular, Menlo, Consolas, monospace;
          --bg:#000000; --text:#F5F5F7; --muted:#9A9AA1; --faint:#6E6E76; --border:rgba(255,255,255,0.10);
          --card-bg:rgba(28,28,30,0.72); --input-bg:rgba(118,118,128,0.20); --final-bg:rgba(44,44,46,0.5);
          --glow:rgba(10,132,255,0.16);
          --accent:#0A84FF; --accent-hover:#409CFF; --accent-bg:rgba(10,132,255,0.18); --accent-contrast:#FFFFFF;
          --green:#30D158; --green-bg:rgba(48,209,88,0.14); --green-border:rgba(48,209,88,0.34);
          --blue:#8E8CFF; --blue-bg:rgba(124,122,255,0.15); --blue-border:rgba(124,122,255,0.34); --blue-strong:#0A84FF;
          --orange:#FF9F0A;
          --red:#FF453A; --red-bg:rgba(255,69,58,0.16); --injury-text:#FF8F87;
          --shadow:0 1px 2px rgba(0,0,0,0.5), 0 8px 24px rgba(0,0,0,0.35);
          --shadow-lg:0 2px 4px rgba(0,0,0,0.5), 0 18px 48px rgba(0,0,0,0.5);
          --edge:inset 0 1px 0 rgba(255,255,255,0.08);
          --card-solid:#1C1C1E; --ease:cubic-bezier(0.32, 0.72, 0, 1);
          background:radial-gradient(900px 480px at 8% -8%, var(--glow), transparent 70%), var(--bg);
          background-attachment:fixed;
          color:var(--text); min-height:100vh; font-family:var(--sans); padding:40px 24px 80px; box-sizing:border-box;
          -webkit-font-smoothing:antialiased; line-height:1.45; font-optical-sizing:auto; text-rendering:optimizeLegibility;
        }
        .rlmw-root.rlmw-light {
          --bg:#F5F5F7; --text:#1D1D1F; --muted:#6E6E73; --faint:#8E8E93; --border:rgba(0,0,0,0.08);
          --card-bg:rgba(255,255,255,0.82); --input-bg:rgba(118,118,128,0.12); --final-bg:rgba(255,255,255,0.6);
          --glow:rgba(0,122,255,0.10);
          --accent:#007AFF; --accent-hover:#0A6BDB; --accent-bg:rgba(0,122,255,0.10); --accent-contrast:#FFFFFF;
          --green:#1F8A3B; --green-bg:rgba(52,199,89,0.14); --green-border:rgba(52,199,89,0.38);
          --blue:#5856D6; --blue-bg:rgba(88,86,214,0.10); --blue-border:rgba(88,86,214,0.30); --blue-strong:#007AFF;
          --orange:#C77700;
          --red:#D70015; --red-bg:rgba(255,59,48,0.10); --injury-text:#C4271D;
          --shadow:0 1px 2px rgba(0,0,0,0.04), 0 6px 20px rgba(0,0,0,0.06);
          --shadow-lg:0 2px 4px rgba(0,0,0,0.05), 0 16px 44px rgba(0,0,0,0.10);
          --edge:inset 0 1px 0 rgba(255,255,255,0.9);
          --card-solid:#FFFFFF;
        }
        body { margin:0; }
        .rlmw-root * { box-sizing:border-box; }
        .rlmw-root button, .rlmw-root input, .rlmw-root select { font-family:inherit; }
        .rlmw-root, .rlmw-card, .rlmw-panel, .rlmw-journal-card, .rlmw-stat, .rlmw-book-rows, .rlmw-final-table-wrap { transition:background-color .35s ease, color .35s ease, border-color .35s ease, box-shadow .35s ease; }
        .rlmw-root :focus-visible { outline:2px solid var(--accent); outline-offset:2px; }
        .rlmw-header-row { display:flex; justify-content:space-between; align-items:flex-start; gap:16px; max-width:1200px; margin:0 auto; }
        .rlmw-root > *:not(style) { max-width:1200px; margin-left:auto; margin-right:auto; }
        .rlmw-theme-toggle { background:var(--card-bg); -webkit-backdrop-filter:saturate(180%) blur(20px); backdrop-filter:saturate(180%) blur(20px); border:1px solid var(--border); color:var(--text); width:40px; height:40px; border-radius:999px; display:flex; align-items:center; justify-content:center; cursor:pointer; flex-shrink:0; transition:background .2s, color .2s; }
        .rlmw-theme-toggle:hover { color:var(--accent); }
        .rlmw-title { font-size:40px; letter-spacing:-0.03em; line-height:1.03; margin:0; font-weight:700; }
        .rlmw-sub { color:var(--muted); font-size:15px; margin-top:12px; max-width:560px; line-height:1.5; letter-spacing:-0.012em; }
        .rlmw-sport-tabs { display:flex; gap:2px; margin-top:28px; padding:3px; background:var(--input-bg); border-radius:11px; width:fit-content; }
        .rlmw-sport-tab { padding:6px 28px; font-size:14px; font-weight:500; color:var(--muted); cursor:pointer; border-radius:8px; transition:background .2s, color .2s; user-select:none; }
        .rlmw-sport-tab.active { color:var(--text); background:var(--card-bg); box-shadow:0 1px 3px rgba(0,0,0,0.18); }
        .rlmw-light .rlmw-sport-tab.active { background:#FFFFFF; }
        .rlmw-cfb-tabs { display:flex; gap:8px; margin-top:16px; flex-wrap:wrap; }
        .rlmw-cfb-tab { padding:6px 14px; font-size:13px; font-weight:500; color:var(--muted); cursor:pointer; border-radius:999px; background:var(--input-bg); transition:background .2s, color .2s; user-select:none; }
        .rlmw-cfb-tab:hover { color:var(--text); }
        .rlmw-cfb-tab.active { color:var(--accent-contrast); background:var(--accent); }
        .rlmw-toolbar { display:flex; align-items:center; gap:10px; margin-top:20px; flex-wrap:wrap; }
        .rlmw-btn-primary { background:var(--accent); color:var(--accent-contrast); border:none; padding:10px 18px; border-radius:12px; font-weight:600; font-size:14px; cursor:pointer; display:inline-flex; align-items:center; gap:6px; transition:background .2s; }
        .rlmw-btn-primary:hover { background:var(--accent-hover); }
        .rlmw-btn-secondary { background:var(--input-bg); border:none; color:var(--text); padding:10px 16px; border-radius:12px; font-size:14px; font-weight:500; cursor:pointer; }
        .rlmw-btn-secondary:hover { background:var(--border); }
        .rlmw-pill-toggle { display:inline-flex; align-items:center; gap:8px; font-size:13px; font-weight:500; color:var(--green); cursor:pointer; user-select:none; padding:8px 14px; border:1px solid transparent; background:var(--green-bg); border-radius:999px; transition:border-color .2s, background .2s; }
        .rlmw-pill-toggle.active { border-color:var(--green); }
        .rlmw-pill-toggle--blue { color:var(--blue); background:var(--blue-bg); }
        .rlmw-pill-toggle--blue.active { border-color:var(--blue); }
        .rlmw-panel { background:var(--card-bg); -webkit-backdrop-filter:saturate(180%) blur(24px); backdrop-filter:saturate(180%) blur(24px); border:1px solid var(--border); border-radius:20px; padding:24px; margin-top:20px; max-width:640px; box-shadow:var(--edge), var(--shadow-lg); }
        .rlmw-field-row { display:flex; gap:12px; margin-bottom:16px; flex-wrap:wrap; }
        .rlmw-field { flex:1; min-width:140px; display:flex; flex-direction:column; gap:6px; }
        .rlmw-field label { font-size:13px; color:var(--muted); }
        .rlmw-input, .rlmw-select { background:var(--input-bg); border:1px solid transparent; color:var(--text); padding:10px 12px; border-radius:10px; font-size:15px; width:100%; }
        .rlmw-input:focus, .rlmw-select:focus { outline:none; border-color:var(--accent); box-shadow:0 0 0 3px var(--accent-bg); }
        .rlmw-input-mono { font-family:var(--mono); }
        .rlmw-market-toggle { display:flex; gap:4px; padding:3px; background:var(--input-bg); border-radius:11px; }
        .rlmw-market-btn { flex:1; padding:8px; text-align:center; border:none; background:transparent; color:var(--muted); border-radius:8px; cursor:pointer; font-size:13px; font-weight:500; }
        .rlmw-market-btn.active { color:var(--text); background:var(--card-bg); box-shadow:0 1px 3px rgba(0,0,0,0.18); }
        .rlmw-light .rlmw-market-btn.active { background:#FFFFFF; }
        .rlmw-panel-actions { display:flex; gap:10px; margin-top:8px; }
        .rlmw-grid { display:grid; grid-template-columns:repeat(auto-fill, minmax(min(340px, 100%), 1fr)); gap:20px; margin-top:28px; }
        .rlmw-card { background:var(--card-bg); -webkit-backdrop-filter:saturate(180%) blur(24px); backdrop-filter:saturate(180%) blur(24px); border:1px solid var(--border); border-radius:20px; padding:20px; display:flex; flex-direction:column; gap:14px; box-shadow:var(--edge), var(--shadow); }
        .rlmw-card.flagged { border-color:var(--green-border); box-shadow:0 0 0 1.5px var(--green), var(--edge), var(--shadow); }
        .rlmw-card-top { display:flex; justify-content:space-between; align-items:flex-start; gap:8px; }
        .rlmw-matchup { font-size:20px; font-weight:600; letter-spacing:-0.022em; line-height:1.12; display:flex; align-items:baseline; gap:6px; flex-wrap:wrap; }
        .rlmw-matchup-at { font-size:14px; color:var(--faint); font-weight:400; }
        .rlmw-rank { font-size:11px; font-weight:600; color:var(--accent-contrast); background:var(--accent); padding:1px 6px; border-radius:6px; letter-spacing:0; font-variant-numeric:tabular-nums; }
        .rlmw-meta { color:var(--muted); font-size:13px; margin-top:4px; letter-spacing:-0.004em; }
        .rlmw-kickoff { color:var(--accent); font-size:12.5px; font-weight:500; margin-top:4px; }
        .rlmw-icon-btn { background:transparent; border:none; color:var(--faint); cursor:pointer; padding:6px; border-radius:8px; flex-shrink:0; transition:background .2s, color .2s; }
        .rlmw-icon-btn:hover { color:var(--red); background:var(--input-bg); }
        .rlmw-flag { display:flex; align-items:flex-start; gap:8px; background:var(--green-bg); color:var(--green); padding:12px 14px; border-radius:14px; font-size:13px; font-weight:500; line-height:1.45; }
        .rlmw-flag svg { flex-shrink:0; margin-top:1px; }
        .rlmw-injury-report .rlmw-history-row { color:var(--injury-text); }
        .rlmw-book-pills { display:flex; gap:6px; flex-wrap:wrap; }
        .rlmw-book-pill { font-size:12.5px; font-weight:500; padding:5px 12px; border-radius:999px; border:none; background:var(--input-bg); color:var(--muted); cursor:pointer; white-space:nowrap; display:inline-flex; align-items:center; gap:4px; transition:background .2s, color .2s; }
        .rlmw-book-pill:hover { color:var(--text); }
        .rlmw-book-pill.active { color:var(--accent-contrast); background:var(--accent); }
        .rlmw-stats { display:flex; gap:8px; align-items:center; }
        .rlmw-stat { flex:1; background:var(--input-bg); border-radius:14px; padding:12px 14px; }
        .rlmw-stat-label { font-size:12px; color:var(--muted); margin-bottom:4px; letter-spacing:0.01em; }
        .rlmw-stat-value { font-size:22px; font-weight:600; letter-spacing:-0.025em; line-height:1.15; font-variant-numeric:tabular-nums; }
        .rlmw-stat-date { font-size:11px; color:var(--faint); margin-top:2px; letter-spacing:0.015em; }
        .rlmw-stat-move { font-size:11px; font-weight:500; color:var(--green); margin-top:2px; }
        .rlmw-arrow { color:var(--faint); flex-shrink:0; }
        .rlmw-chart-wrap { height:90px; margin-top:-4px; }
        .rlmw-chart-empty { height:70px; display:flex; align-items:center; justify-content:center; color:var(--faint); font-size:12.5px; background:var(--input-bg); border-radius:14px; text-align:center; padding:0 12px; }
        .rlmw-book-rows { display:flex; flex-direction:column; gap:2px; background:var(--input-bg); border-radius:14px; padding:4px 0; }
        .rlmw-book-row { display:flex; justify-content:space-between; align-items:center; padding:9px 14px; font-size:14px; gap:8px; }
        .rlmw-book-row + .rlmw-book-row { border-top:1px solid var(--border); }
        .rlmw-book-row-name { display:flex; align-items:center; gap:6px; font-weight:500; min-width:0; }
        .rlmw-book-row-name span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
        .rlmw-book-row-right { display:flex; align-items:center; gap:8px; flex-shrink:0; }
        .rlmw-book-row-value { font-variant-numeric:tabular-nums; font-weight:500; }
        .rlmw-book-row-delta { font-size:11px; color:var(--faint); }
        .rlmw-range-note { font-size:12px; color:var(--muted); }
        .rlmw-favorite { font-size:12px; color:var(--accent); font-weight:600; }
        .rlmw-public-source { font-size:11px; color:var(--faint); margin-bottom:8px; }
        .rlmw-handle-source { margin-top:12px; }
        .rlmw-splitbar-labels { display:flex; justify-content:space-between; font-size:13px; margin-bottom:6px; font-variant-numeric:tabular-nums; }
        .rlmw-splitbar { height:8px; border-radius:999px; overflow:hidden; display:flex; background:var(--input-bg); gap:2px; }
        .rlmw-splitbar-a { background:var(--blue-strong); height:100%; }
        .rlmw-splitbar-handle { background:var(--orange); height:100%; }
        .rlmw-splitbar-b { background:var(--faint); height:100%; }
        .rlmw-money-gap { font-size:12px; color:var(--orange); font-weight:600; margin-top:6px; }
        .rlmw-side-label.majority { color:var(--text); font-weight:600; }
        .rlmw-side-label { color:var(--muted); }
        .rlmw-history-toggle { background:none; border:none; color:var(--accent); font-size:13px; font-weight:500; cursor:pointer; display:flex; align-items:center; gap:4px; padding:2px 0; align-self:flex-start; }
        .rlmw-history-toggle:hover { color:var(--accent-hover); }
        .rlmw-history { border-top:1px solid var(--border); padding-top:12px; display:flex; flex-direction:column; gap:6px; }
        .rlmw-final-history { border-top:none; padding:12px 14px; background:var(--final-bg); }
        .rlmw-history-row { display:flex; justify-content:space-between; align-items:center; font-size:12px; color:var(--muted); font-family:var(--mono); gap:8px; }
        .rlmw-history-row .rlmw-icon-btn { padding:2px; }
        .rlmw-empty { background:var(--card-bg); border-radius:20px; padding:48px 24px; text-align:center; color:var(--muted); margin-top:28px; max-width:480px; }
        .rlmw-empty h3 { color:var(--text); font-size:20px; font-weight:600; letter-spacing:-0.02em; margin:0 0 8px; }
        .rlmw-save-error { color:var(--red); font-size:13px; margin-top:12px; }
        .rlmw-sport-tag { font-size:11.5px; font-weight:500; color:var(--muted); background:var(--input-bg); padding:2px 8px; border-radius:999px; white-space:nowrap; }
        .rlmw-journal { margin-top:48px; max-width:520px; }
        .rlmw-journal-note { font-size:12px; color:var(--faint); margin-bottom:12px; }
        .rlmw-journal-grid { display:grid; grid-template-columns:minmax(0, 300px); gap:16px; }
        .rlmw-journal-card { background:var(--card-bg); -webkit-backdrop-filter:saturate(180%) blur(24px); backdrop-filter:saturate(180%) blur(24px); border:1px solid var(--border); border-radius:20px; padding:20px; box-shadow:var(--edge), var(--shadow); }
        .rlmw-journal-label { font-size:13px; font-weight:500; color:var(--muted); margin-bottom:6px; }
        .rlmw-journal-record { font-size:44px; font-weight:700; letter-spacing:-0.035em; color:var(--text); font-variant-numeric:tabular-nums; line-height:1.05; }
        .rlmw-journal-pct { font-size:13px; font-weight:500; color:var(--green); margin-top:6px; }
        .rlmw-journal-card--clickable { cursor:pointer; }
        .rlmw-journal-card--clickable:hover { box-shadow:0 0 0 1.5px var(--accent), var(--edge), var(--shadow); }
        .rlmw-journal-toggle { display:flex; align-items:center; gap:4px; font-size:12.5px; font-weight:500; color:var(--accent); margin-top:12px; }
        .rlmw-journal-bets { border-top:1px solid var(--border); margin-top:12px; padding-top:12px; display:flex; flex-direction:column; gap:10px; }
        .rlmw-journal-bet-row { display:grid; grid-template-columns:1fr auto; column-gap:8px; row-gap:2px; align-items:center; font-size:13px; }
        .rlmw-journal-bet-name { font-weight:600; color:var(--text); }
        .rlmw-journal-bet-detail { grid-column:1; font-size:12px; color:var(--muted); }
        .rlmw-journal-bet-result { grid-row:1 / span 2; width:26px; height:26px; border-radius:999px; display:flex; align-items:center; justify-content:center; font-size:12px; font-weight:700; }
        .rlmw-journal-bet-result--win { background:var(--green-bg); color:var(--green); }
        .rlmw-journal-bet-result--loss { background:var(--red-bg); color:var(--red); }
        .rlmw-journal-bet-result--push { background:var(--input-bg); color:var(--muted); }
        .rlmw-final-section { margin-top:48px; max-width:760px; }
        .rlmw-final-heading { font-size:22px; font-weight:700; letter-spacing:-0.02em; color:var(--text); margin-bottom:12px; }
        .rlmw-week-group { margin-bottom:16px; }
        .rlmw-week-toggle { display:flex; align-items:center; gap:6px; width:100%; background:var(--card-bg); -webkit-backdrop-filter:saturate(180%) blur(24px); backdrop-filter:saturate(180%) blur(24px); border:1px solid var(--border); color:var(--text); font-size:15px; font-weight:600; padding:12px 16px; border-radius:14px; cursor:pointer; margin-bottom:8px; transition:box-shadow .2s; }
        .rlmw-week-toggle:hover { box-shadow:0 0 0 1.5px var(--accent); }
        .rlmw-final-table-wrap { overflow-x:auto; border:1px solid var(--border); border-radius:16px; background:var(--card-bg); }
        .rlmw-final-table { width:100%; border-collapse:collapse; font-size:14px; }
        .rlmw-final-table th { text-align:left; color:var(--muted); font-weight:500; font-size:12px; padding:12px 14px; border-bottom:1px solid var(--border); white-space:nowrap; }
        .rlmw-final-table td { padding:12px 14px; border-bottom:1px solid var(--border); vertical-align:middle; white-space:nowrap; font-variant-numeric:tabular-nums; }
        .rlmw-final-table tr:last-child td { border-bottom:none; }
        .rlmw-final-game-name { font-weight:600; }
        .rlmw-final-side { font-size:12px; color:var(--faint); margin-top:2px; }
        .rlmw-mono { font-variant-numeric:tabular-nums; }
        .rlmw-result-pills { display:flex; gap:4px; }
        .rlmw-result-pill { width:28px; height:28px; border-radius:999px; border:none; background:var(--input-bg); color:var(--muted); font-size:12px; font-weight:700; cursor:pointer; transition:background .2s, color .2s; }
        .rlmw-result-pill.active-win { background:var(--green-bg); color:var(--green); box-shadow:inset 0 0 0 1.5px var(--green); }
        .rlmw-result-pill.active-loss { background:var(--red-bg); color:var(--red); box-shadow:inset 0 0 0 1.5px var(--red); }
        .rlmw-result-pill.active-push { background:var(--input-bg); color:var(--text); box-shadow:inset 0 0 0 1.5px var(--muted); }
        .rlmw-btn-primary, .rlmw-btn-secondary, .rlmw-sport-tab, .rlmw-cfb-tab, .rlmw-pill-toggle, .rlmw-book-pill, .rlmw-market-btn, .rlmw-result-pill, .rlmw-theme-toggle, .rlmw-icon-btn, .rlmw-week-toggle, .rlmw-journal-card--clickable { transition-property:background-color, color, border-color, box-shadow, transform; transition-duration:.25s; transition-timing-function:var(--ease); -webkit-tap-highlight-color:transparent; }
        .rlmw-btn-primary:active, .rlmw-btn-secondary:active, .rlmw-sport-tab:active, .rlmw-cfb-tab:active, .rlmw-pill-toggle:active, .rlmw-book-pill:active, .rlmw-market-btn:active, .rlmw-result-pill:active, .rlmw-theme-toggle:active, .rlmw-icon-btn:active, .rlmw-week-toggle:active { transform:scale(0.96); transition-duration:.1s; }
        .rlmw-journal-card--clickable:active { transform:scale(0.985); transition-duration:.1s; }
        @media (pointer:coarse) {
          .rlmw-icon-btn { padding:10px; }
          .rlmw-result-pill { width:36px; height:36px; }
          .rlmw-book-pill, .rlmw-cfb-tab { padding-top:8px; padding-bottom:8px; }
          .rlmw-sport-tab { padding-top:9px; padding-bottom:9px; }
        }
        @media (max-width:600px) {
          .rlmw-root { padding:24px 16px 64px; }
          .rlmw-title { font-size:32px; }
          .rlmw-journal-record { font-size:34px; }
        }
        @media (prefers-reduced-motion:reduce) {
          .rlmw-root * { transition-duration:.01ms !important; }
          .rlmw-root *:active { transform:none !important; }
        }
        @media (prefers-reduced-transparency:reduce) {
          .rlmw-card, .rlmw-panel, .rlmw-journal-card, .rlmw-week-toggle, .rlmw-theme-toggle, .rlmw-final-table-wrap { background:var(--card-solid); -webkit-backdrop-filter:none; backdrop-filter:none; }
          .rlmw-root { background:var(--bg); }
        }
        @media (prefers-contrast:more) {
          .rlmw-root { --border:currentColor; --muted:var(--text); --faint:var(--text); }
          .rlmw-card, .rlmw-panel, .rlmw-journal-card, .rlmw-week-toggle { background:var(--card-solid); -webkit-backdrop-filter:none; backdrop-filter:none; }
        }
      `}</style>

      <div className="rlmw-header-row">
        <div>
          <div className="rlmw-title">RLM Tracker</div>
          <div className="rlmw-sub">
            Log lines from multiple sportsbooks per game alongside the public bet split. View them combined,
            or switch to a single book to see its own movement. Flags a game when the line moves against
            the side the public is backing.
          </div>
        </div>
        <button className="rlmw-theme-toggle" onClick={toggleTheme} aria-label="Toggle light/dark theme">
          {theme === 'dark' ? <Sun size={18} /> : <Moon size={18} />}
        </button>
      </div>

      <div className="rlmw-sport-tabs">
        {['NFL', 'CFB'].map((s) => (
          <div
            key={s}
            className={`rlmw-sport-tab ${sportTab === s ? 'active' : ''}`}
            onClick={() => setSportTab(s)}
          >
            {s}
          </div>
        ))}
      </div>

      {sportTab === 'CFB' && (
        <div className="rlmw-cfb-tabs">
          {CFB_TABS.map((c) => (
            <div
              key={c}
              className={`rlmw-cfb-tab ${cfbFilter === c ? 'active' : ''}`}
              onClick={() => setCfbFilter(c)}
            >
              {c}
            </div>
          ))}
        </div>
      )}

      <div className="rlmw-toolbar">
        {liveGames.length > 0 && (
          <>
            <div
              className={`rlmw-pill-toggle rlmw-pill-toggle--blue ${onlyChanged ? 'active' : ''}`}
              onClick={() => setOnlyChanged((v) => !v)}
            >
              <TrendingUp size={14} /> {lineChangeCount} of {liveGames.length} showing a line change
            </div>
            <div
              className={`rlmw-pill-toggle ${onlyRLM ? 'active' : ''}`}
              onClick={() => setOnlyRLM((v) => !v)}
            >
              <Flame size={14} /> {rlmCount} of {liveGames.length} showing RLM
            </div>
          </>
        )}
      </div>

      {loaded && bySport.length === 0 && (
        <div className="rlmw-empty">
          <h3>No {sportTab} lines logged yet</h3>
          <div>Log your first line to start tracking movement against the public.</div>
        </div>
      )}

      {saveError && <div className="rlmw-save-error">Couldn't save — your last change may not persist.</div>}

      <div className="rlmw-grid">
        {visibleGames.map((game) => {
          const books = getBookList(game);
          const view = selectedView[game.id] || 'ALL';
          const flagged = isFlagged(game, view);
          const majority = getPublicMajority(game);
          const publicLatest = game.publicSnapshots[game.publicSnapshots.length - 1];
          const isExpanded = !!expanded[game.id];

          const combined = getCombinedStats(game);
          const bookOC = view !== 'ALL' ? bookOpenCurrent(game, view) : null;
          const bookSnaps = view !== 'ALL' ? getBookSnaps(game, view) : [];
          const bookMoveSide = bookOC && game.market === 'spread'
            ? movementSide(game.market, bookOC.open.valueA, bookOC.current.valueA) : null;
          const bookDisplaySide = bookMoveSide === 'B' ? 'B' : 'A';
          const bookSign = bookDisplaySide === 'B' ? -1 : 1;
          const bookFavoriteSide = bookOC && game.market === 'spread'
            ? (bookOC.current.valueA < -0.001 ? 'A' : bookOC.current.valueA > 0.001 ? 'B' : null)
            : null;
          const chartData = bookSnaps.map((s) => ({
            v: game.market === 'moneyline' ? Number((impliedProb(s.valueA) * 100).toFixed(1)) : roundToHalfPoint(bookSign * s.valueA),
            timestamp: s.timestamp,
          }));

          const historyItems = getHistoryItems(game);

          return (
            <div key={game.id} className={`rlmw-card ${flagged ? 'flagged' : ''}`}>
              <div className="rlmw-card-top">
                <div>
                  <div className="rlmw-matchup">
                    {game.rankA && <span className="rlmw-rank">#{game.rankA}</span>}
                    {game.sideA}
                    <span className="rlmw-matchup-at">@</span>
                    {game.rankB && <span className="rlmw-rank">#{game.rankB}</span>}
                    {game.sideB}
                  </div>
                  <div className="rlmw-meta">
                    {MARKETS.find((m) => m.id === game.market).label} · {game.sideA} vs {game.sideB}
                  </div>
                  {game.kickoff && <div className="rlmw-kickoff">{game.kickoff}</div>}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <span className="rlmw-sport-tag">{game.sport}</span>
                  <button className="rlmw-icon-btn" onClick={() => markGameFinished(game.id)} aria-label="Mark game final">
                    <Flag size={15} />
                  </button>
                  <button className="rlmw-icon-btn" onClick={() => deleteGame(game.id)} aria-label="Delete game">
                    <Trash2 size={15} />
                  </button>
                </div>
              </div>

              <div className="rlmw-book-pills">
                <div
                  className={`rlmw-book-pill ${view === 'ALL' ? 'active' : ''}`}
                  onClick={() => setSelectedView((p) => ({ ...p, [game.id]: 'ALL' }))}
                >
                  All books
                </div>
                {books.map((b) => (
                  <div
                    key={b}
                    className={`rlmw-book-pill ${view === b ? 'active' : ''}`}
                    onClick={() => setSelectedView((p) => ({ ...p, [game.id]: b }))}
                  >
                    {isFlagged(game, b) && <Flame size={11} color="var(--green)" />}
                    {b}
                  </div>
                ))}
              </div>

              {flagged && (
                <div className="rlmw-flag">
                  <Flame size={15} />
                  <span>
                    {majority === 'A' ? game.sideA : game.sideB} has the public majority, but{' '}
                    {view === 'ALL' ? 'the consensus line' : view} moved toward{' '}
                    {(view === 'ALL' ? combined.movementSide : getBookMovementSide(game, view)) === 'A' ? game.sideA : game.sideB}.
                  </span>
                </div>
              )}


              {view === 'ALL' ? (
                <>
                  {game.market === 'spread' && (
                    <div className="rlmw-favorite">
                      {combined.favoriteSide ? `${teamForSide(game, combined.favoriteSide)} favored` : "Pick'em"}
                    </div>
                  )}
                  <div className="rlmw-stats">
                    <div className="rlmw-stat">
                      <div className="rlmw-stat-label">Open (avg)</div>
                      <div className="rlmw-stat-value">{teamForSide(game, combined.displaySide)} {combined.openDisplay}</div>
                    </div>
                    <ChevronRight className="rlmw-arrow" size={18} />
                    <div className="rlmw-stat">
                      <div className="rlmw-stat-label">Current (avg)</div>
                      <div className="rlmw-stat-value">{teamForSide(game, combined.displaySide)} {combined.currentDisplay}</div>
                      {game.market === 'spread' && combined.magnitude > 0 && (
                        <div className="rlmw-stat-move">moved {formatMagnitude(combined.magnitude)} pts</div>
                      )}
                    </div>
                  </div>
                  {game.market !== 'moneyline' && books.length > 1 && (
                    <div className="rlmw-range-note">
                      Range across books: {formatValue(game.market, combined.rangeMin)} to {formatValue(game.market, combined.rangeMax)}
                    </div>
                  )}
                  <div className="rlmw-book-rows">
                    {books.map((b) => {
                      const oc = bookOpenCurrent(game, b);
                      const bFlagged = isFlagged(game, b);
                      const moved = oc.open.id !== oc.current.id;
                      const sign = combined.displaySide === 'B' ? -1 : 1;
                      return (
                        <div key={b} className="rlmw-book-row">
                          <div className="rlmw-book-row-name">
                            {bFlagged && <Flame size={13} color="var(--green)" />}
                            <span>{b}</span>
                          </div>
                          <div className="rlmw-book-row-right">
                            {moved && <span className="rlmw-book-row-delta">opened {formatValue(game.market, sign * oc.open.valueA)}</span>}
                            <span className="rlmw-book-row-value">{formatValue(game.market, sign * oc.current.valueA)}</span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </>
              ) : (
                <>
                  {bookSnaps.length >= 2 ? (
                    <div className="rlmw-chart-wrap">
                      <ResponsiveContainer width="100%" height="100%">
                        <LineChart data={chartData} margin={{ top: 4, right: 4, left: 4, bottom: 0 }}>
                          <YAxis hide domain={['dataMin', 'dataMax']} />
                          <XAxis
                            dataKey="timestamp"
                            tickFormatter={formatShortDate}
                            tick={{ fill: 'var(--faint)', fontSize: 10 }}
                            axisLine={{ stroke: 'var(--border)' }}
                            tickLine={false}
                            interval="preserveStartEnd"
                          />
                          <Tooltip
                            contentStyle={{ background: 'var(--input-bg)', border: '1px solid var(--border)', borderRadius: 6, fontSize: 12 }}
                            labelFormatter={(ts) => formatDate(ts)}
                            formatter={(v) => [game.market === 'moneyline' ? `${v}% implied` : v, valueLabel(game.market)]}
                          />
                          <Line
                            type="monotone"
                            dataKey="v"
                            stroke={flagged ? 'var(--green)' : 'var(--blue-strong)'}
                            strokeWidth={2}
                            dot={{ r: 3 }}
                            activeDot={{ r: 4 }}
                            isAnimationActive={false}
                          />
                        </LineChart>
                      </ResponsiveContainer>
                    </div>
                  ) : (
                    <div className="rlmw-chart-empty">Add another update from {view} to see movement</div>
                  )}
                  {game.market === 'spread' && (
                    <div className="rlmw-favorite">
                      {bookFavoriteSide ? `${teamForSide(game, bookFavoriteSide)} favored` : "Pick'em"}
                    </div>
                  )}
                  <div className="rlmw-stats">
                    <div className="rlmw-stat">
                      <div className="rlmw-stat-label">Open</div>
                      <div className="rlmw-stat-value">{teamForSide(game, bookDisplaySide)} {formatValue(game.market, bookSign * bookOC.open.valueA)}</div>
                      <div className="rlmw-stat-date">{formatDate(bookOC.open.timestamp)}</div>
                    </div>
                    <ChevronRight className="rlmw-arrow" size={18} />
                    <div className="rlmw-stat">
                      <div className="rlmw-stat-label">Current</div>
                      <div className="rlmw-stat-value">{teamForSide(game, bookDisplaySide)} {formatValue(game.market, bookSign * bookOC.current.valueA)}</div>
                      <div className="rlmw-stat-date">{formatDate(bookOC.current.timestamp)}</div>
                      {game.market === 'spread' && getBookMovementMagnitude(game, view) > 0 && (
                        <div className="rlmw-stat-move">moved {formatMagnitude(getBookMovementMagnitude(game, view))} pts</div>
                      )}
                    </div>
                  </div>
                </>
              )}

              {publicLatest && (
                <div>
                  <div className="rlmw-public-source">Public bet % — real sportsbook split{books.includes('CBS') ? ' (matches CBS)' : ''}</div>
                  <div className="rlmw-splitbar-labels">
                    <span className={`rlmw-side-label ${majority === 'A' ? 'majority' : ''}`}>
                      {game.sideA} {formatPct(publicLatest.publicPctA)}%
                    </span>
                    <span className={`rlmw-side-label ${majority === 'B' ? 'majority' : ''}`}>
                      {formatPct(100 - publicLatest.publicPctA)}% {game.sideB}
                    </span>
                  </div>
                  <div className="rlmw-splitbar">
                    <div className="rlmw-splitbar-a" style={{ width: `${publicLatest.publicPctA}%` }} />
                    <div className="rlmw-splitbar-b" style={{ width: `${100 - publicLatest.publicPctA}%` }} />
                  </div>
                  {publicLatest.handlePctA !== undefined && (
                    <>
                      <div className="rlmw-public-source rlmw-handle-source">Handle % — share of money wagered (Cleatz)</div>
                      <div className="rlmw-splitbar-labels">
                        <span className={`rlmw-side-label ${publicLatest.handlePctA > 50 ? 'majority' : ''}`}>
                          {game.sideA} {formatPct(publicLatest.handlePctA)}%
                        </span>
                        <span className={`rlmw-side-label ${publicLatest.handlePctA < 50 ? 'majority' : ''}`}>
                          {formatPct(100 - publicLatest.handlePctA)}% {game.sideB}
                        </span>
                      </div>
                      <div className="rlmw-splitbar">
                        <div className="rlmw-splitbar-handle" style={{ width: `${publicLatest.handlePctA}%` }} />
                        <div className="rlmw-splitbar-b" style={{ width: `${100 - publicLatest.handlePctA}%` }} />
                      </div>
                      {Math.abs(publicLatest.handlePctA - publicLatest.publicPctA) >= 15 && (
                        <div className="rlmw-money-gap">
                          Money leans harder toward {publicLatest.handlePctA > publicLatest.publicPctA ? game.sideA : game.sideB} than tickets do
                          ({Math.round(Math.abs(publicLatest.handlePctA - publicLatest.publicPctA))} pt gap)
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}

              {historyItems.length > 0 && (
                <button
                  className="rlmw-history-toggle"
                  onClick={() => setExpanded((p) => ({ ...p, [game.id]: !p[game.id] }))}
                >
                  <ChevronDown size={13} style={{ transform: isExpanded ? 'rotate(180deg)' : 'none' }} />
                  History ({historyItems.length})
                </button>
              )}

              {isExpanded && (
                <div className="rlmw-history">
                  {historyItems.map((item) => (
                    <div key={item.id} className="rlmw-history-row">
                      <span>{formatDate(item.timestamp)}</span>
                      <span>
                        {historyRowText(game, item)}
                      </span>
                      <button
                        className="rlmw-icon-btn"
                        onClick={() => (item.kind === 'line' ? deleteLineSnapshot(game.id, item.id) : deletePublicSnapshot(game.id, item.id))}
                        aria-label="Delete entry"
                      >
                        <X size={13} />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {(game.injuriesA?.length > 0 || game.injuriesB?.length > 0) && (
                <button
                  className="rlmw-history-toggle"
                  onClick={() => setInjuryExpanded((p) => ({ ...p, [game.id]: !p[game.id] }))}
                >
                  <ChevronDown size={13} style={{ transform: injuryExpanded[game.id] ? 'rotate(180deg)' : 'none' }} />
                  Injury Report ({(game.injuriesA?.length || 0) + (game.injuriesB?.length || 0)})
                </button>
              )}

              {injuryExpanded[game.id] && (
                <div className="rlmw-history rlmw-injury-report">
                  {(game.injuriesA || []).map((p, i) => (
                    <div key={`a_${i}`} className="rlmw-history-row">
                      <span>{game.sideA}</span>
                      <span>{p.name} &middot; {p.position} &middot; {p.status}</span>
                    </div>
                  ))}
                  {(game.injuriesB || []).map((p, i) => (
                    <div key={`b_${i}`} className="rlmw-history-row">
                      <span>{game.sideB}</span>
                      <span>{p.name} &middot; {p.position} &middot; {p.status}</span>
                    </div>
                  ))}
                </div>
              )}

            </div>
          );
        })}
      </div>

      {(rlmRecord.win + rlmRecord.loss + rlmRecord.push) > 0 && (
        <div className="rlmw-journal">
          <div className="rlmw-final-heading">Season Journal</div>
          <div className="rlmw-journal-note">(started tracking Week 2)</div>
          <div className="rlmw-journal-grid">
            <div
              className={`rlmw-journal-card rlmw-journal-card--rlm ${rlmRecord.games.length ? 'rlmw-journal-card--clickable' : ''}`}
              onClick={() => rlmRecord.games.length && setJournalExpanded((p) => ({ ...p, rlm: !p.rlm }))}
            >
              <div className="rlmw-journal-label">RLM plays</div>
              <div className="rlmw-journal-record">{rlmRecord.win}-{rlmRecord.loss}-{rlmRecord.push}</div>
              {recordWinPct(rlmRecord) !== null && <div className="rlmw-journal-pct">{recordWinPct(rlmRecord)}% win rate</div>}
              {rlmRecord.games.length > 0 && (
                <div className="rlmw-journal-toggle">
                  <ChevronDown size={12} style={{ transform: journalExpanded.rlm ? 'rotate(180deg)' : 'none' }} />
                  {journalExpanded.rlm ? 'Hide bets' : 'Show bets'}
                </div>
              )}
              {journalExpanded.rlm && (
                <div className="rlmw-journal-bets" onClick={(e) => e.stopPropagation()}>
                  {rlmRecord.games.map(({ game, result, sharpSide }) => (
                    <div key={game.id} className="rlmw-journal-bet-row">
                      <div className="rlmw-journal-bet-name">{game.matchup}</div>
                      <div className="rlmw-journal-bet-detail">{formatScore(game) || '—'} &middot; bet {sharpSide}</div>
                      <span className={`rlmw-journal-bet-result rlmw-journal-bet-result--${result}`}>
                        {result === 'win' ? 'W' : result === 'loss' ? 'L' : 'P'}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {finishedGames.length > 0 && (
        <div className="rlmw-final-section">
          <div className="rlmw-final-heading">Finished ({finishedGames.length})</div>
          {finishedWeekGroups.map((group, idx) => {
            const weekKey = group.weekNum ?? 'unknown';
            const isWeekOpen = expandedWeeks[weekKey] !== undefined ? expandedWeeks[weekKey] : idx === 0;
            return (
              <div key={weekKey} className="rlmw-week-group">
                <button
                  className="rlmw-week-toggle"
                  onClick={() => setExpandedWeeks((p) => ({ ...p, [weekKey]: !isWeekOpen }))}
                >
                  <ChevronDown size={14} style={{ transform: isWeekOpen ? 'rotate(180deg)' : 'none' }} />
                  {group.weekNum ? `Week ${group.weekNum}` : 'Other'} ({group.games.length})
                </button>
                {isWeekOpen && (
          <div className="rlmw-final-table-wrap">
            <table className="rlmw-final-table">
              <thead>
                <tr>
                  <th>Game</th>
                  <th>Score</th>
                  <th>Open</th>
                  <th>Close</th>
                  <th>Move</th>
                  <th>Result</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {group.games.map((game) => {
                  const combined = getCombinedStats(game);
                  const sharpSide = combined && combined.movementSide
                    ? (combined.movementSide === 'A' ? game.sideA : game.sideB)
                    : null;
                  const historyItems = getHistoryItems(game);
                  const isExpanded = !!expanded[game.id];
                  const effectiveResult = rlmInfo(game)?.result ?? null;
                  return (
                    <React.Fragment key={game.id}>
                    <tr>
                      <td>
                        <div className="rlmw-final-game-name">{game.matchup}</div>
                        {game.kickoff && <div className="rlmw-final-side">{game.kickoff}</div>}
                        {sharpSide && <div className="rlmw-final-side">line moved to {sharpSide}</div>}
                      </td>
                      <td className="rlmw-mono">{formatScore(game) || '—'}</td>
                      <td className="rlmw-mono">{combined ? `${teamForSide(game, combined.displaySide)} ${combined.openDisplay}` : '—'}</td>
                      <td className="rlmw-mono">{combined ? `${teamForSide(game, combined.displaySide)} ${combined.currentDisplay}` : '—'}</td>
                      <td className="rlmw-mono">{combined ? formatMagnitude(combined.magnitude) : '—'}</td>
                      <td>
                        <div className="rlmw-result-pills">
                          {['win', 'loss', 'push'].map((r) => (
                            <button
                              key={r}
                              className={`rlmw-result-pill ${effectiveResult === r ? `active-${r}` : ''}`}
                              onClick={() => setGameResult(game.id, r)}
                              aria-label={`Mark ${r}`}
                            >
                              {r === 'win' ? 'W' : r === 'loss' ? 'L' : 'P'}
                            </button>
                          ))}
                        </div>
                      </td>
                      <td>
                        <div style={{ display: 'flex', gap: 4 }}>
                          {historyItems.length > 0 && (
                            <button
                              className="rlmw-icon-btn"
                              onClick={() => setExpanded((p) => ({ ...p, [game.id]: !p[game.id] }))}
                              aria-label="Toggle history"
                            >
                              <ChevronDown size={14} style={{ transform: isExpanded ? 'rotate(180deg)' : 'none' }} />
                            </button>
                          )}
                          <button className="rlmw-icon-btn" onClick={() => reopenGame(game.id)} aria-label="Reopen game">
                            <Undo2 size={14} />
                          </button>
                          <button className="rlmw-icon-btn" onClick={() => deleteGame(game.id)} aria-label="Delete game">
                            <Trash2 size={14} />
                          </button>
                        </div>
                      </td>
                    </tr>
                    {isExpanded && (
                      <tr>
                        <td colSpan={7} style={{ padding: 0 }}>
                          <div className="rlmw-history rlmw-final-history">
                            {historyItems.map((item) => (
                              <div key={item.id} className="rlmw-history-row">
                                <span>{formatDate(item.timestamp)}</span>
                                <span>
                                  {historyRowText(game, item)}
                                </span>
                                <button
                                  className="rlmw-icon-btn"
                                  onClick={() => (item.kind === 'line' ? deleteLineSnapshot(game.id, item.id) : deletePublicSnapshot(game.id, item.id))}
                                  aria-label="Delete entry"
                                >
                                  <X size={13} />
                                </button>
                              </div>
                            ))}
                          </div>
                        </td>
                      </tr>
                    )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
