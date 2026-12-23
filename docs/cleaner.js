// Scrobble Cleaner: finds and removes duplicate plays in your Last.fm library, and fixes names.
//
// Started by the bookmark button from cleanup.html while you are on www.last.fm. It runs in your
// own logged-in browser and sends the same requests as the site's own "Delete scrobble" and
// "Edit scrobble" buttons. Nothing is sent anywhere else.
//
// How it keeps your history safe:
// - Scanning only reads. Nothing changes before you have seen the list, saved it and confirmed.
// - A play can only be deleted if a matching play stays: same song, an artist in common, at most
//   a minute apart. assertSafe() checks the whole list and refuses all of it if one entry breaks this.
// - Right before each delete the page is read again, and both plays have to be there.
// - The first change of each kind is checked on its own. Later ones are checked in groups of at
//   most 50: if any play that should have stayed is missing, everything stops.
// - Two rows Last.fm itself can't tell apart are left alone, since deleting one may remove both.
(() => {
  "use strict";

  // =========================================================== finding things (no page needed)
  const memo = (fn) => {
    const seen = new Map();
    return (x) => {
      let v = seen.get(x);
      if (v === undefined) seen.set(x, (v = fn(x)));
      return v;
    };
  };
  const normalize = memo((s) => s.normalize("NFKD").replace(/\p{M}+/gu, "").replace(/\s+/g, " ").trim().toLowerCase());
  const B = "(?<![\\p{L}\\p{N}_])", E = "(?![\\p{L}\\p{N}_])"; // word edges that know about accents
  const COMBINED = new RegExp(`\\s*(?:,|&|\\+|;|/|${B}(?:feat|ft|vs)${E}\\.?|${B}(?:featuring|with|x)${E})\\s*`, "iu");
  const FEAT = /\s*[([]\s*(?:feat|ft|featuring|with)\b[^)\]]*[)\]]|\s+(?:feat|ft|featuring)\b\.?\s.*$/gi;
  // Title without guest credits and punctuation. Versions (Live, Remix, ...) stay apart.
  const trackKey = memo((t) => {
    const n = normalize(t);
    return n.replace(FEAT, "").replace(/[^\p{L}\p{N}]+/gu, "") || n;
  });
  const partsOf = memo((a) => a.split(COMBINED).map((p) => p.trim()).filter(Boolean));
  const namesIn = memo((a) => new Set([a, ...partsOf(a)].map(normalize)));
  const shareArtist = (a, b) => [...namesIn(a)].some((n) => namesIn(b).has(n));
  // Real names that only look like several artists.
  const BANDS = new Set(
    ["Earth, Wind & Fire", "Simon & Garfunkel", "Crosby, Stills, Nash & Young", "Crosby, Stills & Nash", "Peter, Paul and Mary",
      "Peter, Paul & Mary", "Emerson, Lake & Palmer", "Florence + the Machine", "Hall & Oates", "Daryl Hall & John Oates",
      "Mumford & Sons", "Iron & Wine", "Belle & Sebastian", "Echo & the Bunnymen", "Kool & the Gang", "Sly & the Family Stone",
      "AC/DC", "Malcolm X"].map(normalize));
  const isBand = (a) => BANDS.has(normalize(a)) || /[&+]\s*(?:the|his|her)\s/i.test(a); // "Someone & the Somebodies"
  const isCombined = (a) => partsOf(a).length > 1 && !isBand(a);

  const idOf = (s) => JSON.stringify([s.uts, s.artist, s.track]);
  // What the site deletes by, a little wider: case and accents don't count.
  const siteId = (s) => JSON.stringify([s.uts, normalize(s.artist), normalize(s.track)]);
  const countBy = (list, key) => {
    const c = new Map();
    for (const x of list) c.set(key(x), (c.get(key(x)) || 0) + 1);
    return c;
  };

  // Copies of one song within `gap` seconds of the first of them. One stays: a single artist
  // before a combined name, then one with an album, then the earliest.
  function findDuplicates(rows, gap) {
    const groups = [], open = new Map();
    for (const s of [...rows].sort((a, b) => a.uts - b.uts)) {
      const key = trackKey(s.track);
      const recent = (open.get(key) || []).filter((g) => s.uts - g[0].uts <= gap);
      let group = recent.find((g) => shareArtist(s.artist, g[0].artist));
      if (!group) {
        groups.push((group = []));
        recent.push(group);
      }
      group.push(s);
      open.set(key, recent);
    }
    const twins = countBy(rows, siteId);
    const found = [];
    let leftAlone = 0;
    const worse = (a, b) => isCombined(a.artist) - isCombined(b.artist) || !a.album - !b.album || a.uts - b.uts;
    for (const g of groups) {
      if (g.length < 2) continue;
      const keep = g.reduce((best, s) => (worse(s, best) < 0 ? s : best));
      for (const s of g) {
        if (s === keep) continue;
        // The site can't tell these two apart: deleting one could remove both.
        if (twins.get(siteId(s)) > 1 || Math.abs(s.uts - keep.uts) > gap || !shareArtist(s.artist, keep.artist)) leftAlone++;
        else found.push({ ...s, keep: { uts: keep.uts, artist: keep.artist, track: keep.track } });
      }
    }
    return { found: found.sort((a, b) => b.uts - a.uts), leftAlone };
  }

  // Names that hold several artists, with the first one suggested.
  function findCombined(rows) {
    const counts = countBy(rows, (s) => s.artist);
    const alone = new Set([...counts.keys()].map(normalize));
    return [...counts]
      .filter(([a]) => partsOf(a).length > 1 && !BANDS.has(normalize(a)))
      .map(([name, plays]) => ({
        name, plays, parts: partsOf(name), to: partsOf(name)[0],
        // Ticked by itself only when it is surely not a band: the first artist is in the library alone too.
        // "Name, The Something" can be one person, so there the second part has to be too.
        on: !isBand(name) && alone.has(normalize(partsOf(name)[0])) &&
          (!/,\s*the\s/i.test(name) || partsOf(name).filter((p) => /^the\s/i.test(p)).every((p) => alone.has(normalize(p)))),
      }))
      .sort((a, b) => b.plays - a.plays);
  }

  // The same artist or title written in different ways (case, accents, spaces).
  function findSpelling(rows) {
    const out = [];
    const collect = (field, groupKey) => {
      const groups = new Map();
      for (const s of rows) {
        const k = groupKey(s);
        if (!groups.has(k)) groups.set(k, new Map());
        const g = groups.get(k);
        g.set(s[field], (g.get(s[field]) || 0) + 1);
      }
      for (const [k, g] of groups) {
        if (g.size < 2) continue;
        const [[to], ...others] = [...g].sort((a, b) => b[1] - a[1]);
        for (const [from, plays] of others) out.push({ field, key: k, from, to, plays, on: true });
      }
    };
    collect("artist", (s) => normalize(s.artist));
    collect("track", (s) => `${normalize(s.artist)}\n${normalize(s.track)}`);
    return out.sort((a, b) => b.plays - a.plays);
  }

  // The full list of changes: deletes first, then edits, each newest first.
  function buildOps(rows, dups, { deletes, combined, spelling }) {
    const extra = new Set(dups.map(idOf)); // never edited, whether they are deleted now or not
    const ops = deletes.map((d) => ({ op: "delete", uts: d.uts, artist: d.artist, track: d.track, album: d.album, keep: d.keep }));
    const main = new Map(combined.map((c) => [c.name, c.to]));
    const spell = new Map(spelling.map((v) => [JSON.stringify([v.field, v.key, v.from]), v.to]));
    const respell = (field, key, from) => spell.get(JSON.stringify([field, key, from])) ?? from;
    const twins = countBy(rows, siteId);
    if (main.size || spell.size)
      for (const s of [...rows].sort((a, b) => b.uts - a.uts)) {
        if (extra.has(idOf(s)) || twins.get(siteId(s)) > 1) continue;
        const named = main.get(s.artist) ?? s.artist;
        const artist = respell("artist", normalize(named), named);
        const track = respell("track", `${normalize(s.artist)}\n${normalize(s.track)}`, s.track);
        const set = {};
        if (artist !== s.artist) set.artist = artist;
        if (track !== s.track) set.track = track;
        if (set.artist || set.track) ops.push({ op: "edit", uts: s.uts, artist: s.artist, track: s.track, album: s.album, set });
      }
    return ops;
  }

  // The last word before anything is changed. One bad entry and nothing runs.
  function assertSafe(rows, ops, gap) {
    const here = new Set(rows.map(idOf));
    const deletes = ops.filter((o) => o.op === "delete");
    const going = new Set(deletes.map(idOf));
    const refuse = (why) => {
      throw new Error(`Safety check failed, nothing was changed: ${why}`);
    };
    if (going.size !== deletes.length) refuse("a play is on the list twice");
    if (deletes.length && deletes.length >= rows.length) refuse("the list would remove everything");
    for (const o of ops) {
      if (!here.has(idOf(o))) refuse("a play on the list was not in the scan");
      if (o.op === "edit") {
        if (going.has(idOf(o))) refuse("a play would be both renamed and deleted");
        if (![o.set.artist, o.set.track].some((v) => typeof v === "string" && v.trim())) refuse("a new name is empty");
        continue;
      }
      if (o.op !== "delete") refuse("unknown kind of change");
      if (!o.keep || !here.has(idOf(o.keep))) refuse("a play has no copy that stays");
      if (going.has(idOf(o.keep))) refuse("a copy that should stay is on the list too");
      if (siteId(o) === siteId(o.keep)) refuse("Last.fm could not tell a play from its copy");
      if (Math.abs(o.uts - o.keep.uts) > gap) refuse("a copy is too far away in time");
      if (trackKey(o.track) !== trackKey(o.keep.track) || !shareArtist(o.artist, o.keep.artist)) refuse("a copy is a different song");
    }
    return true;
  }

  const Core = { normalize, trackKey, partsOf, isCombined, findDuplicates, findCombined, findSpelling, buildOps, assertSafe, idOf };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = Core; // for tests
    return;
  }

  // =========================================================== where are we
  const PAGE_URL = "https://scrobblesfixation.github.io/scrobble-fix/cleanup.html";
  const onLastfm = /(^|\.)last\.fm$/.test(location.hostname);
  const demo = onLastfm ? null : window.scrobbleFixDemo || null; // the demo never runs on the real site
  if (!onLastfm && !demo) {
    if (confirm("The cleaner works on last.fm.\n\nOpen last.fm now? Log in there, then click the button again.")) location.href = "https://www.last.fm/";
    return;
  }
  const HOST_ID = "scrobble-cleaner";
  if (document.getElementById(HOST_ID)) {
    document.getElementById(HOST_ID).style.display = "";
    return;
  }

  const PAGE_DELAY = 2000; // between page loads: faster ones get "Page not available"
  const WRITE_DELAY = 1500; // between changes; doubles after an error
  const MAX_DELAY = 30000;
  const WINDOW_DAYS = 5; // days handled per round of page loads
  const CHECK_EVERY = 50; // changes between two checks, at most
  const FIRST_TRY = 10;
  const DAY = 86400;

  const user = demo ? demo.user
    : [...document.querySelectorAll("a.auth-link, a.auth-avatar-mobile")]
      .map((a) => (a.getAttribute("href") || "").match(/\/user\/([^/?#]+)/)?.[1]).find(Boolean);
  const base = `/user/${user}/library`;
  const doFetch = demo ? demo.fetch : (url, o) => fetch(url, { credentials: "include", ...o });
  const speed = demo ? demo.speed || 1 : 1;

  // Browsers slow timers down in a tab you are not looking at. A worker's timers keep their pace.
  let ticker = null;
  const waiting = new Map();
  try {
    ticker = new Worker(URL.createObjectURL(new Blob(["onmessage=e=>setTimeout(()=>postMessage(e.data[0]),e.data[1])"])));
    ticker.onmessage = (e) => {
      waiting.get(e.data)?.();
      waiting.delete(e.data);
    };
    ticker.onerror = () => {
      ticker = null;
      for (const go of waiting.values()) go();
      waiting.clear();
    };
  } catch {}
  let tickId = 0;
  const sleep = (ms) =>
    new Promise((r) => {
      if (!ticker) return setTimeout(r, ms / speed);
      waiting.set(++tickId, r);
      ticker.postMessage([tickId, ms / speed]);
    });

  // Why the work stopped. kind: "pause" (the user), "retry" (goes on by itself), "bot", "login", "danger"
  class Halt extends Error {
    constructor(kind, message) {
      super(message);
      this.kind = kind;
    }
  }

  // =========================================================== saving progress in this browser
  const store = {
    db: null,
    async open() {
      if (demo) return;
      try {
        this.db = await new Promise((ok, no) => {
          const r = indexedDB.open("scrobble-cleaner", 1);
          r.onupgradeneeded = () => r.result.createObjectStore("kv");
          r.onsuccess = () => ok(r.result);
          r.onerror = r.onblocked = () => no(r.error);
        });
      } catch {} // a private window: it works, it just can't go on after a restart
    },
    run(mode, fn) {
      if (!this.db) return Promise.resolve(undefined);
      return new Promise((ok, no) => {
        const t = this.db.transaction("kv", mode);
        const r = fn(t.objectStore("kv"));
        t.oncomplete = () => ok(r?.result);
        t.onerror = t.onabort = () => no(t.error);
      });
    },
    key: (name) => `${user.toLowerCase()}/${name}`,
    get(name) { return this.run("readonly", (s) => s.get(this.key(name))); },
    set(name, value) { // a full disk must not stop the work, it only can't be continued after a restart then
      return this.run("readwrite", (s) => s.put(value, this.key(name))).catch(() => void (this.db = null));
    },
    clear(prefix) { return this.run("readwrite", (s) => s.delete(IDBKeyRange.bound(this.key(prefix), this.key(prefix) + "\uffff"))); },
    all(prefix) { return this.run("readonly", (s) => s.getAll(IDBKeyRange.bound(this.key(prefix), this.key(prefix) + "\uffff"))); },
  };

  // =========================================================== reading the site
  const pad = (n) => String(n).padStart(2, "0");
  const dayOf = (uts) => {
    const d = new Date(uts * 1000);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };
  const now = () => Math.floor(Date.now() / 1000);
  const parse = (html) => new DOMParser().parseFromString(html, "text/html");
  const BLOCK = /Client Challenge|JavaScript is disabled|\/_fs-ch-/i;
  const field = (el, name) => el.querySelector(`input[name="${name}"]`)?.value;
  const formOf = (row, re) => [...row.querySelectorAll("form")].find((f) => re.test(f.getAttribute("action") || ""));
  const deleteForm = (row) => formOf(row, /\/library\/delete/);
  const editForm = (row) => row.querySelector("form[data-edit-scrobble]") || formOf(row, /\/library\/edit/);
  const infoOf = (row) => {
    const f = deleteForm(row) || row;
    return {
      uts: Number(field(f, "timestamp")) || 0, artist: field(f, "artist_name") ?? "", track: field(f, "track_name") ?? "",
      album: field(row, "album_name") ?? "",
    };
  };

  async function getDoc(url) {
    for (let attempt = 0; attempt < 6; attempt++) {
      if (S.pausing && !S.checking) throw new Halt("pause", "Paused");
      const res = await doFetch(url).catch(() => null);
      if (res?.ok) {
        if (/^\/(\w\w\/)?login/.test(new URL(res.url, location.origin).pathname))
          throw new Halt("login", "You are logged out of Last.fm. Log in again in another tab, then come back and continue.");
        const html = await res.text();
        const doc = parse(html);
        if (BLOCK.test(doc.title) || (BLOCK.test(html) && !doc.querySelector("tr.chartlist-row")))
          throw new Halt("bot", "Last.fm wants to check that you are human. Open Last.fm in another tab, pass the check, wait a few minutes, then continue here.");
        // When it gets too many requests, Last.fm answers with this page and no error.
        if (!/page not available/i.test(doc.title)) {
          slow(false);
          return doc;
        }
      }
      slow(true);
      await sleep(3000 * 2 ** attempt);
    }
    throw new Halt("retry", "Last.fm is not answering right now.");
  }
  const pagesIn = (doc) => Math.max(1, ...[...doc.querySelectorAll(".pagination-page")].map((el) => Number(el.textContent.trim()) || 0));

  async function getPage(from, to, page) {
    const url = `${base}?from=${from}&to=${to}&page=${page}`;
    let doc = await getDoc(url);
    // Under load the site sometimes leaves the rows out of a page without any error.
    for (let again = 1; !doc.querySelector("tr.chartlist-row"); again++) {
      if (again > 3) {
        if (page === 1 && !doc.querySelector(".pagination-page")) break; // really nothing in these days
        throw new Halt("retry", "Last.fm sends empty pages right now.");
      }
      await sleep(4000 * again);
      doc = await getDoc(url);
    }
    return doc;
  }

  // The rows of some days, looked up by second + artist + track.
  class Rows {
    constructor(list) {
      this.byId = new Map();
      this.all = [];
      this.twins = new Map();
      for (const row of list) {
        const s = infoOf(row);
        if (!s.uts) continue; // "now playing"
        this.all.push(s);
        const id = idOf(s), t = siteId(s);
        if (!this.byId.has(id)) this.byId.set(id, []);
        this.byId.get(id).push(row);
        this.twins.set(t, (this.twins.get(t) || 0) + 1);
      }
    }
    row(s) { return this.byId.get(idOf(s))?.[0]; }
    has(s) { return this.byId.has(idOf(s)); }
  }
  async function readDays(first, last) {
    // A day either side covers any difference between your and Last.fm's time zone.
    const from = dayOf(first - DAY), to = dayOf(last + DAY), list = [];
    const say = (page, total) => {
      S.doing = `${S.checking ? "Checking on Last.fm that the changes worked and nothing else is missing" : "Reading these days once more before changing anything"}${total ? `: page ${page} of ${total}` : ""}`;
      paint();
    };
    say();
    try {
      for (let page = 1, total = 1; page <= total; page++) {
        const doc = await getPage(from, to, page);
        if (page === 1) total = pagesIn(doc);
        say(page, total);
        list.push(...doc.querySelectorAll("tr.chartlist-row"));
        await sleep(PAGE_DELAY);
      }
    } finally {
      S.doing = null;
    }
    const rows = new Rows(list);
    if (rows.all.some((s) => s.uts < first - 4 * DAY || s.uts > last + 4 * DAY))
      throw new Halt("danger", "Last.fm did not show the days that were asked for, so nothing more is changed.");
    return rows;
  }

  // =========================================================== scanning
  async function scan() {
    const m = S.scan;
    // Going on after a stop: start again at the oldest day already read. Repeated rows don't count twice.
    const to = m.oldest ? dayOf(m.oldest + DAY) : dayOf(now() + DAY);
    let total = 1, started = Date.now(), chunk = [];
    const save = async () => {
      if (chunk.length) await store.set(`scan/rows/${pad(m.chunks++).padStart(6, "0")}`, chunk);
      chunk = [];
      await store.set("scan/meta", m);
    };
    try {
      for (let page = 1; page <= total; page++) {
        if (S.pausing) throw new Halt("pause", "Paused");
        const doc = await getPage(m.from, to, page);
        total = Math.max(page, pagesIn(doc));
        const rows = [...doc.querySelectorAll("tr.chartlist-row")];
        if (rows.length && !rows.some(deleteForm))
          throw new Halt("login", "Last.fm shows this library without its delete buttons. Are you logged in as the owner?");
        if (page === 1 && m.total == null)
          m.total = Number((doc.querySelector(".metadata-display")?.textContent || "").replace(/\D/g, "")) || 0;
        if (rows.some(editForm)) m.pro = true;
        for (const row of rows) {
          const s = infoOf(row);
          if (!s.uts || !s.artist || !s.track) continue;
          m.oldest = Math.min(m.oldest || Infinity, s.uts);
          const id = idOf(s);
          if (S.seen.has(id)) continue;
          S.seen.add(id);
          S.rows.push(s);
          chunk.push(s);
        }
        S.progress = { part: page === total ? 1 : Math.min(0.999, m.total ? S.rows.length / m.total : page / total), left: ((Date.now() - started) / page) * (total - page), page, total };
        paint();
        if (page % 10 === 0) await save();
        if (page < total) await sleep(PAGE_DELAY);
      }
      m.done = true;
    } finally {
      await save();
    }
  }

  // =========================================================== changing the site
  async function post(form, wanted, set = {}) {
    const url = new URL(form.getAttribute("action"), location.origin);
    const path = decodeURIComponent(url.pathname).toLowerCase();
    if (url.origin !== location.origin || !path.includes(`/user/${decodeURIComponent(user).toLowerCase()}/library/`))
      throw new Halt("danger", "Last.fm's form points somewhere unexpected, so nothing more is changed.");
    const body = new URLSearchParams();
    for (const el of form.querySelectorAll("input[name], select[name], textarea[name]")) {
      if (["submit", "button", "image", "file"].includes(el.type)) continue;
      if ((el.type === "checkbox" || el.type === "radio") && !el.hasAttribute("checked")) continue;
      body.append(el.name, el.value);
    }
    const submit = form.querySelector("button[type=submit][name], input[type=submit][name]");
    if (submit?.name && !body.has(submit.name)) body.append(submit.name, submit.value);
    // Never a lasting rule, never "all plays of this song": only this one play.
    body.delete("create_automatic_edit_rule");
    body.delete("edit_all");
    const original = (n) => body.get(`${n}_original`) ?? body.get(n);
    if (Number(body.get("timestamp")) !== wanted.uts || original("artist_name") !== wanted.artist || original("track_name") !== wanted.track)
      throw new Halt("danger", "Last.fm's form belongs to a different play, so nothing more is changed.");
    for (const [k, v] of Object.entries(set)) body.set(k, v);
    if (!body.get("csrfmiddlewaretoken")) body.set("csrfmiddlewaretoken", document.cookie.match(/(?:^|;\s*)csrftoken=([^;]+)/)?.[1] ?? "");
    body.set("ajax", "1");
    const res = await doFetch(url.pathname + url.search, {
      method: "POST", body,
      headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8", "X-Requested-With": "XMLHttpRequest" },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.text();
  }

  async function change(op, row) {
    if (op.op === "delete") {
      const text = await post(deleteForm(row), op);
      if (/"result"\s*:\s*false/.test(text)) throw new Error("Last.fm said no");
      return;
    }
    // Two steps, as on the site: the row's form opens the edit window, its form is then sent.
    const form = [...parse(await post(editForm(row), op)).querySelectorAll("form")]
      .find((f) => f.querySelector('[name="artist_name"]') && f.querySelector('[name="track_name"]'));
    if (!form) throw new Error("no edit window");
    const set = {};
    if (op.set.artist) set.artist_name = op.set.artist;
    if (op.set.track) set.track_name = op.set.track;
    const bad = parse(await post(form, op, set)).querySelector(".form-group--error, .alert-danger, .form-error");
    if (bad) throw new Error(bad.textContent.trim().slice(0, 100));
  }

  // Read the days again: did every change happen, and is everything else still there?
  async function check(before, changed, [lo, hi]) {
    const touched = new Set(changed.map(idOf));
    const staying = before.all.filter((s) => s.uts >= lo && s.uts <= hi && !touched.has(idOf(s)));
    let after, missing;
    S.checking = true; // a pause waits until this is done
    try {
      for (let look = 0; look < 3; look++) {
        if (look) await sleep(10000); // a page read badly, or really gone? Look again before the alarm.
        after = await readDays(lo, hi);
        // Last.fm may correct a new name, so a renamed play is recognised by its second.
        missing = [...staying.filter((s) => !after.has(s)),
          ...changed.filter((o) => o.op === "edit" && !after.has(o) && !after.all.some((s) => s.uts === o.uts))];
        if (!missing.length) break;
      }
    } finally {
      S.checking = false;
    }
    const failed = [];
    for (const op of changed) {
      if (!after.has(op)) finish(op, "done");
      else failed.push(op);
    }
    await saveJob();
    paint();
    if (missing.length) {
      const m = missing[0];
      throw new Halt("danger", `Stopped to be safe: ${missing.length} play${missing.length > 1 ? "s" : ""} that should have stayed can't be found, for example ` +
        `${m.artist} - ${m.track} (${when(m.uts)}). Look at that day in your library. If you deleted it yourself, you can continue.`);
    }
    return { after, failed };
  }

  const finish = (op, st, why) => {
    S.job.st[S.job.index.get(op)] = why ? `${st}:${why}` : st;
  };
  const saveJob = () => store.set("job/state", { st: S.job.st, proven: S.job.proven, sent: [...S.job.sent] });

  async function work(limit) {
    const job = S.job, begun = Date.now();
    const total = () => job.st.filter(Boolean).length;
    const had = total();
    let tried = 0, errors = 0, delay = WRITE_DELAY;
    const tick = (pending) => {
      const did = Math.min(job.ops.length, total() + pending), left = Math.min(job.ops.length - did, limit - (did - had));
      S.progress = { part: total() === job.ops.length ? 1 : Math.min(0.99, did / job.ops.length), left: did > had ? ((Date.now() - begun) / (did - had)) * left : null };
      paint();
    };
    // All deletes first: a rename could hide the copy that a delete looks for.
    for (const kind of ["delete", "edit"]) {
      const todo = job.ops.filter((o, i) => o.op === kind && !job.st[i]).sort((a, b) => b.uts - a.uts);
      for (let at = 0; at < todo.length; ) {
        const start = at;
        while (at < todo.length && at - start < CHECK_EVERY && todo[start].uts - todo[at].uts < WINDOW_DAYS * DAY) at++;
        let group = todo.slice(start, at).slice(0, limit - tried);
        if (!group.length) return;
        tried += group.length;
        const span = group.flatMap((o) => (o.keep ? [o.uts, o.keep.uts] : [o.uts]));
        const days = [Math.min(...span), Math.max(...span)];
        let rows = await readDays(...days);
        for (let round = 0; round < 2 && group.length; round++) {
          let changed = [], failed = [];
          const verify = async () => {
            if (!changed.length) return;
            const r = await check(rows, changed, days);
            rows = r.after;
            failed.push(...r.failed);
            changed = [];
          };
          for (const op of group) {
            if (S.pausing) {
              await verify();
              throw new Halt("pause", "Paused");
            }
            const row = rows.row(op);
            if (!row) {
              // Sent just before a stop, and gone now: it worked, if its copy is still there.
              const sent = job.sent.has(job.index.get(op));
              if (sent && op.keep && !rows.has(op.keep))
                throw new Halt("danger", `Stopped to be safe: the copy that should stay can't be found: ${op.keep.artist} - ${op.keep.track} (${when(op.keep.uts)}). Look at that day in your library.`);
              finish(op, sent ? "done" : "gone");
              continue;
            }
            if (rows.twins.get(siteId(op)) > 1) { finish(op, "skipped", "Last.fm can't tell it from its copy"); continue; }
            if (op.keep && !rows.has(op.keep)) { finish(op, "skipped", "the copy that should stay is not there"); continue; }
            if (!(op.op === "delete" ? deleteForm : editForm)(row)) {
              if (op.op === "delete") throw new Halt("login", "Last.fm shows no delete button. Are you still logged in?");
              finish(op, "skipped", "renaming needs Last.fm Pro");
              continue;
            }
            job.sent.add(job.index.get(op));
            changed.push(op); // a request that failed may still have worked, so it is checked like the others
            try {
              await change(op, row);
              errors = 0;
              delay = Math.max(WRITE_DELAY, delay * 0.9);
            } catch (e) {
              if (e instanceof Halt) {
                changed.pop();
                await verify();
                throw e;
              }
              delay = Math.min(MAX_DELAY, delay * 2);
              slow(true);
              if (++errors >= 5) {
                await sleep(delay);
                await verify();
                throw new Halt("retry", "Last.fm refused several changes in a row.");
              }
            }
            S.live = op;
            tick(changed.length);
            await sleep(delay);
            // The first change of each kind is checked before the second one is made.
            const sort = op.op + (op.keep?.uts === op.uts ? " same second" : "");
            if (!job.proven.includes(sort)) {
              await verify();
              if (failed.includes(op)) throw new Halt("retry", "The first change did not go through.");
              job.proven.push(sort);
            }
          }
          await verify();
          if (round === 1) for (const op of failed) finish(op, "failed", "Last.fm did not accept it");
          group = round === 0 ? failed : [];
        }
        await saveJob();
        slow(false);
        tick(0);
      }
    }
  }

  // Run a task, wait and go on by itself after trouble that passes, stop for everything else.
  async function drive(task) {
    S.busy = true;
    S.pausing = false;
    S.problem = null;
    paint(true);
    let result = "ok", tries = 0;
    const guard = (e) => (e.preventDefault(), (e.returnValue = ""));
    addEventListener("beforeunload", guard);
    const body = async () => {
      for (;;) {
        const before = S.job ? S.job.st.filter(Boolean).length : S.rows.length;
        try {
          return void (await task());
        } catch (e) {
          if (!(e instanceof Halt)) {
            console.error(e);
            e = new Halt("danger", `Something unexpected happened: ${e.message}`);
          }
          if ((S.job ? S.job.st.filter(Boolean).length : S.rows.length) > before) tries = 0;
          if (e.kind === "retry" && tries < 8) {
            const minutes = [1, 2, 5, 10, 15, 30, 60, 60][tries++];
            for (let s = minutes * 60; s > 0 && !S.pausing; s -= 5) {
              S.wait = `${e.message} Trying again in ${s >= 60 ? `${Math.ceil(s / 60)} min` : `${s} s`}.`;
              paint();
              await sleep(5000);
            }
            S.wait = null;
            if (!S.pausing) continue;
            e = new Halt("pause", "Paused");
          }
          if (S.job) await saveJob();
          S.problem = { kind: e.kind, text: e.message };
          result = e.kind;
          return;
        }
      }
    };
    // One tab at a time. The lock also asks the browser not to put this tab to sleep.
    if (navigator.locks && !demo)
      await navigator.locks.request("scrobble-cleaner", { ifAvailable: true }, async (lock) => {
        if (lock) return body();
        S.problem = { kind: "bot", text: "The cleaner is already working in another tab. Use that one, or close it first." };
        result = "bot";
      });
    else await body();
    removeEventListener("beforeunload", guard);
    S.busy = S.pausing = false;
    S.wait = null;
    slow(false);
    return result;
  }

  // =========================================================== the window
  const S = {
    view: "start", rows: [], seen: new Set(), scan: null, job: null, problem: null, progress: null, busy: false, pausing: false,
    period: "year", from: "", gap: 60, found: null, want: { dup: true, comb: false, spell: false }, untick: new Set(),
    open: "", shown: 50, query: "", saved: false, sure: false, first: true, typed: "",
  };
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const num = (n) => Number(n || 0).toLocaleString("en-US");
  const plays = (n) => `${num(n)} play${n === 1 ? "" : "s"}`;
  const when = (uts) => new Date(uts * 1000).toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const day = (uts) => new Date(uts * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  const lasts = (ms) => {
    const m = Math.max(1, Math.round(ms / 60000));
    return m < 60 ? `about ${m} min` : m < 2880 ? `about ${Math.round(m / 60)} h` : `about ${Math.round(m / 1440)} days`;
  };

  const host = document.createElement("div");
  host.id = HOST_ID;
  // Its own style island: Last.fm's styles don't reach in, and none of these leak out.
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `<style>
    :host { all: initial; }
    * { box-sizing: border-box; min-width: 0; }
    .shade { --bg:#fbfaf7; --card:#fff; --ink:#1d1c1a; --muted:#5f5b54; --line:#dcd7cd; --accent:#2f6f5e; --on:#fff; --soft:#e3efe9;
      --warn:#8a5a12; --warns:#f7ecd9; --bad:#a3261b; --bads:#fbe6e3; color-scheme: light;
      position: fixed; inset: 0; z-index: 2147483647; background: rgba(15,16,14,.6); display: grid; place-items: center; padding: 16px;
      font: 16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: var(--ink); }
    @media (prefers-color-scheme: dark) { .shade { --bg:#151614; --card:#1c1d1a; --ink:#ecebe6; --muted:#a29e95; --line:#3a3b36; --accent:#7cc4ad; --on:#10201b;
      --soft:#1f2f29; --warn:#e2b36a; --warns:#2e2618; --bad:#ef8a7f; --bads:#3b211e; color-scheme: dark; } }
    .win { width: min(780px, 100%); max-height: 100%; display: flex; flex-direction: column; background: var(--bg); border-radius: 16px; overflow: hidden; box-shadow: 0 24px 80px rgba(0,0,0,.45); }
    header { display: flex; align-items: center; gap: 12px; padding: 14px 20px; border-bottom: 1px solid var(--line); background: var(--card); }
    header b { font-size: 17px; } header span { color: var(--muted); font-size: 14px; margin-right: auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    ol.nav { list-style: none; display: flex; gap: 6px; margin: 0; padding: 12px 20px 0; font-size: 14px; color: var(--muted); }
    ol.nav li { flex: 1; border-top: 4px solid var(--line); padding-top: 6px; } ol.nav li.on { border-color: var(--accent); color: var(--ink); font-weight: 600; } ol.nav li.was { border-color: var(--accent); }
    main { padding: 18px 20px 20px; overflow-y: auto; flex: 1; } main:focus { outline: none; }
    footer { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; padding: 14px 20px; border-top: 1px solid var(--line); background: var(--card); } footer:empty { display: none; }
    footer .sum { margin-right: auto; font-size: 14.5px; color: var(--muted); } footer .sum b { color: var(--ink); }
    h2 { font-size: 23px; line-height: 1.2; margin: 0 0 8px; letter-spacing: -.01em; } p { margin: 8px 0; } .muted { color: var(--muted); } .small { font-size: 14px; }
    button { font: inherit; font-weight: 600; min-height: 44px; padding: 9px 18px; border-radius: 10px; border: 1px solid var(--accent); background: var(--accent); color: var(--on); cursor: pointer; }
    button.b { background: transparent; color: var(--ink); border-color: var(--line); } button.link { background: none; border: 0; padding: 0 4px; min-height: 36px; color: var(--accent); text-decoration: underline; font-weight: 500; }
    button:disabled { opacity: .45; cursor: default; } button.x { min-height: 36px; width: 36px; padding: 0; font-size: 20px; line-height: 1; flex: none; }
    :focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
    label.opt, .box { display: flex; gap: 12px; align-items: flex-start; border: 1px solid var(--line); background: var(--card); border-radius: 12px; padding: 13px 15px; margin: 10px 0; cursor: pointer; }
    label.opt:has(input:checked) { border-color: var(--accent); box-shadow: inset 0 0 0 1px var(--accent); } .box { display: block; cursor: default; } .box.on { border-color: var(--accent); box-shadow: inset 0 0 0 1px var(--accent); } .box label { display: flex; gap: 12px; cursor: pointer; align-items: flex-start; }
    label > span { flex: 1; } label b { display: block; } label em { display: block; font-style: normal; font-weight: 600; color: var(--warn); } .box.off label { cursor: default; } .box.off b, .box.off .n { opacity: .55; } input[type=checkbox], input[type=radio] { width: 20px; height: 20px; margin: 2px 0 0; accent-color: var(--accent); flex: none; }
    .n { font-weight: 700; font-size: 20px; line-height: 1.2; font-variant-numeric: tabular-nums; flex: none; } input[type=search], input[type=date], input[type=text], select { font: inherit; color: var(--ink); background: var(--bg); border: 1px solid var(--line); border-radius: 8px; padding: 8px 10px; min-height: 42px; max-width: 100%; } input[type=search] { width: 100%; }
    .note { border-radius: 10px; padding: 11px 14px; margin: 12px 0; font-size: 15px; background: var(--soft); } .note.warn { background: var(--warns); color: var(--warn); } .note.bad { background: var(--bads); color: var(--bad); }
    .list { border-top: 1px solid var(--line); margin-top: 12px; font-size: 14.5px; } .list label, .list .r { display: flex; gap: 12px; padding: 9px 0; border-bottom: 1px solid var(--line); align-items: flex-start; } .list s { color: var(--bad); overflow-wrap: anywhere; } .list i { font-style: normal; color: var(--accent); font-weight: 600; overflow-wrap: anywhere; }
    .bar { height: 14px; border-radius: 7px; background: var(--line); overflow: hidden; margin: 16px 0 8px; } .bar div { height: 100%; background: var(--accent); transition: width .5s; } .pct { font-size: 40px; font-weight: 700; line-height: 1.1; font-variant-numeric: tabular-nums; }
    .facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 10px; margin: 14px 0; } .facts div { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 10px 12px; font-size: 14px; color: var(--muted); } .facts b { display: block; font-size: 22px; color: var(--ink); font-variant-numeric: tabular-nums; }
    @media (max-width: 560px) { .shade { padding: 0; place-items: stretch; } .win { border-radius: 0; } header span { display: none; } header b { margin-right: auto; } ol.nav { font-size: 13px; } }
    @media (prefers-reduced-motion: reduce) { * { transition: none !important; } }
  </style><div class="shade"><div class="win" role="dialog" aria-modal="true" aria-label="Scrobble Cleaner">
    <header><b>Scrobble Cleaner</b><span id="who"></span><button class="b x" data-act="close" aria-label="Close">×</button></header>
    <ol class="nav" id="nav"></ol><main id="main" tabindex="-1"></main><footer id="foot"></footer></div></div>`;
  document.documentElement.append(host);
  const $ = (id) => root.getElementById(id);
  // Typing here must not trigger Last.fm's keyboard shortcuts.
  for (const t of ["keydown", "keyup", "keypress"]) host.addEventListener(t, (e) => e.stopPropagation());

  let isSlow = false;
  function slow(v) {
    if (isSlow !== v) {
      isSlow = v;
      paint();
    }
  }

  const problemBox = () => !S.problem ? "" : S.problem.kind === "pause"
    ? `<div class="note"><b>Paused.</b> ${!store.db ? "" : "You can close this window: the next time you open the cleaner, it offers to go on from here."}</div>`
    : `<div class="note ${S.problem.kind === "danger" ? "bad" : "warn"}" role="alert">${esc(S.problem.text)}</div>`;

  function analyze() {
    const dup = findDuplicates(S.rows, S.gap);
    const ids = new Set(dup.found.map(idOf));
    const rest = S.rows.filter((s) => !ids.has(idOf(s)));
    S.found = { dup: dup.found, leftAlone: dup.leftAlone, comb: findCombined(rest), spell: findSpelling(rest) };
    S.untick.clear();
  }
  function plan() {
    const f = S.found;
    const ops = buildOps(S.rows, f.dup, {
      deletes: S.want.dup ? f.dup.filter((d) => !S.untick.has(idOf(d))) : [],
      combined: S.want.comb && S.scan.pro ? f.comb.filter((c) => c.on) : [],
      spelling: S.want.spell && S.scan.pro ? f.spell.filter((c) => c.on) : [],
    });
    const del = ops.filter((o) => o.op === "delete").length;
    return { ops, del, edit: ops.length - del };
  }
  const bigShare = (p) => p.del > 5000 || p.del > S.rows.length * 0.25;
  const matches = (...t) => !S.query || t.some((x) => normalize(x).includes(normalize(S.query)));
  const more = (n) => (n > S.shown ? `<p><button class="link" data-act="more">Show more (${num(n - S.shown)} left)</button></p>` : "");
  const dupRow = (d, tick) => `<${tick ? "label" : 'div class="r"'}>${tick ? `<input type="checkbox" data-dup="${esc(idOf(d))}" ${S.untick.has(idOf(d)) ? "" : "checked"}>` : ""}
    <span><span class="muted">${esc(when(d.uts))}</span><br>Delete <s>${esc(d.artist)} - ${esc(d.track)}</s><br>Keep <i>${esc(d.keep.artist)} - ${esc(d.keep.track)}</i>
    <span class="muted">(${d.uts === d.keep.uts ? "same second" : `${Math.abs(d.uts - d.keep.uts)} s ${d.keep.uts < d.uts ? "earlier" : "later"}`})</span></span></${tick ? "label" : "div"}>`;

  const LISTS = {
    dup: () => {
      const l = S.found.dup.filter((d) => matches(d.artist, d.track));
      return l.slice(0, S.shown).map((d) => dupRow(d, true)).join("") + more(l.length);
    },
    comb: () => {
      const l = S.found.comb.map((c, i) => [c, i]).filter(([c]) => matches(c.name));
      return l.slice(0, S.shown).map(([c, i]) => `<div class="r"><input type="checkbox" data-comb="${i}" ${c.on ? "checked" : ""} aria-label="Fix ${esc(c.name)}">
        <span><s>${esc(c.name)}</s> <span class="muted">${plays(c.plays)}</span><br>becomes <select data-to="${i}" aria-label="New name">${c.parts.map((p) => `<option ${p === c.to ? "selected" : ""}>${esc(p)}</option>`).join("")}</select></span></div>`).join("") + more(l.length);
    },
    spell: () => {
      const l = S.found.spell.map((c, i) => [c, i]).filter(([c]) => matches(c.from, c.to));
      return l.slice(0, S.shown).map(([c, i]) => `<label><input type="checkbox" data-spell="${i}" ${c.on ? "checked" : ""}><span><s>${esc(c.from)}</s> becomes <i>${esc(c.to)}</i>
        <span class="muted">(${c.field === "artist" ? "artist" : "song"}, ${plays(c.plays)})</span></span></label>`).join("") + more(l.length);
    },
  };
  const listBox = (k) => S.open !== k ? "" : `<div style="margin-top:12px"><input type="search" id="q" placeholder="Search this list" aria-label="Search this list" value="${esc(S.query)}">
    ${k === "spell" ? "" : `<p><button class="link" data-act="all" data-k="${k}">Tick all</button> <button class="link" data-act="none" data-k="${k}">Untick all</button></p>`}<div class="list" id="list">${LISTS[k]()}</div></div>`;

  const VIEWS = {
    start: () => {
      const old = S.scan && !S.job ? `<div class="note"><b>${S.scan.done ? "You have a finished scan" : "You have an unfinished scan"}</b> with ${plays(S.rows.length)} from ${esc(day(S.scan.at))}.
          <p><button data-act="${S.scan.done ? "usescan" : "goscan"}">${S.scan.done ? "Use it" : "Go on with it"}</button></p></div>` : "";
      const opt = (v, t, d) => `<label class="opt"><input type="radio" name="period" value="${v}" ${S.period === v ? "checked" : ""}><span><b>${t}</b><span class="muted small">${d}</span></span></label>`;
      return [`${old}<h2>Which plays should I look at?</h2><p class="muted">This step only reads your library. Nothing is changed until you have seen the list and confirmed it.</p>
        ${opt("month", "Last 30 days", "Quick, good for a first look")}${opt("year", "Last 12 months", "Usually 5 to 30 minutes")}
        ${opt("all", "Everything", "About 20 minutes for every 20,000 plays. You can pause and go on later")}
        ${opt("from", "From a date until today", `<input type="date" id="from" min="2002-01-01" max="${dayOf(now())}" value="${esc(S.from)}" aria-label="Start date">`)}${problemBox()}`,
        `<span class="sum">Free. Runs in this browser only.</span><button data-act="scan">Scan my library</button>`];
    },
    scan: () => [`<h2>${S.busy ? "Reading your library" : "The scan has stopped"}</h2><p class="muted">Nothing is being changed. Keep this tab open; you can use other tabs meanwhile.</p>
        <div class="pct" id="pct"></div><div class="bar"><div id="fill"></div></div><p id="line"></p><div id="state"></div>${problemBox()}`,
      `<span class="sum"></span>${S.busy ? `<button class="b" data-act="pause" id="pause">Pause</button>` : `<button class="b" data-act="restart">Start over</button><button data-act="goscan">Continue</button>`}`],
    choose: () => {
      const f = S.found, p = plan(), pro = S.scan.pro;
      const card = (k, title, n, text, usable = true) => `<div class="box ${!usable ? "off" : S.want[k] && n ? "on" : ""}"><label><input type="checkbox" data-want="${k}" ${S.want[k] && usable && n ? "checked" : ""} ${usable && n ? "" : "disabled"}>
        <span><b>${title}</b><span class="muted small">${text}</span></span><span class="n">${num(n)}</span></label>${n && usable ? `<button class="link" data-act="open" data-k="${k}" aria-expanded="${S.open === k}">${S.open === k ? "Hide the list" : "Show the list"}</button>` : ""}${listBox(k)}</div>`;
      const need = pro ? "" : " <em>Needs Last.fm Pro, because only Pro users can rename plays.</em>";
      const short = S.scan.total && S.scan.whole && S.rows.length < S.scan.total * 0.99 ? `<div class="note warn">Last.fm reports ${plays(S.scan.total)}, but ${num(S.rows.length)} could be read. That is safe: the rest is simply not touched.</div>` : "";
      return [`<h2>What should I fix?</h2><p class="muted">I looked at ${plays(S.rows.length)}${S.rows.length ? `, from ${esc(day(S.scan.oldest))}` : ""}.</p>${short}
        ${card("dup", "Delete duplicates", f.dup.length, `The same song saved twice within ${S.gap} seconds. One copy always stays.${f.leftAlone ? ` ${plays(f.leftAlone)} more can't be told apart by Last.fm and are left alone.` : ""}`)}
        ${f.dup.length || S.gap !== 60 ? `<p class="small muted"><label style="display:inline">Count as a duplicate when at most <select id="gap" style="min-height:36px;padding:4px 8px">${[10, 30, 60].map((g) => `<option value="${g}" ${g === S.gap ? "selected" : ""}>${g} seconds</option>`).join("")}</select> apart.</label> Do you play songs shorter than a minute on repeat? Choose fewer.</p>` : ""}
        ${card("comb", "Fix several artists in one name", f.comb.reduce((a, c) => a + c.plays, 0), `“Dolly Parton, Kenny Rogers” becomes “Dolly Parton”. No play is deleted.${need}`, pro)}
        ${card("spell", "Fix spelling", f.spell.reduce((a, c) => a + c.plays, 0), `The same artist or song written with different capitals, accents or spaces. The most common spelling wins.${need}`, pro)}`,
        `<span class="sum" id="sum">${sumText(p)}</span><button class="b" data-act="restart">Back</button><button data-act="review" id="next" ${p.ops.length ? "" : "disabled"}>Check the list</button>`];
    },
    review: () => {
      const p = S.plan, big = bigShare(p);
      const pick = p.ops.filter((o, i) => i % Math.max(1, Math.floor(p.ops.length / 8)) === 0).slice(0, 8);
      return [`<h2>Check before you start</h2><div class="facts"><div><b>${num(S.rows.length)}</b>plays looked at</div><div><b>${num(p.del)}</b>will be deleted</div><div><b>${num(p.edit)}</b>will be renamed</div><div><b>${num(S.rows.length - p.del)}</b>stay</div></div>
        <p>A few examples from the list. The full list is in the file below, and under <button class="link" data-act="back">Back</button> you can untick anything.</p>
        <div class="list">${pick.map((o) => (o.op === "delete" ? dupRow(o) : `<div class="r"><span><span class="muted">${esc(when(o.uts))}</span><br>Rename <s>${esc(o.artist)} - ${esc(o.track)}</s><br>to <i>${esc(o.set.artist ?? o.artist)} - ${esc(o.set.track ?? o.track)}</i></span></div>`)).join("")}</div>
        <div class="box"><b>1. Save the list</b><p class="small muted">A file with every play that will change, so you always know what was there.</p><button class="${S.saved ? "b" : ""}" data-act="backup">${S.saved ? "Saved. Save again" : "Save the list"}</button></div>
        <div class="box"><b>2. How many now?</b>
          ${p.ops.length > FIRST_TRY ? `<label style="margin-top:8px"><input type="radio" name="first" value="1" ${S.first ? "checked" : ""}><span>Only ${FIRST_TRY} first, then stop so I can look (recommended)</span></label><label style="margin-top:8px"><input type="radio" name="first" value="0" ${S.first ? "" : "checked"}><span>All ${num(p.ops.length)}</span></label>` : `<p class="small muted">All ${num(p.ops.length)}.</p>`}</div>
        ${big ? `<div class="note warn"><b>That is a lot: ${Math.round((p.del / S.rows.length) * 100)}% of the plays I looked at.</b> It is normal if two apps scrobbled for you at the same time. If not, go back and look at the list first.<p>Type <b>${p.del}</b> to confirm: <input type="text" id="typed" inputmode="numeric" autocomplete="off" value="${esc(S.typed)}" style="width:110px" aria-label="Number of plays to delete"></p></div>` : ""}
        <label class="opt"><input type="checkbox" id="sure" ${S.sure ? "checked" : ""}><span>I have looked at the list. ${p.del ? "I know that <b style='display:inline'>Last.fm can't bring deleted plays back</b>." : "I know the names will change on Last.fm."}</span></label>${problemBox()}`,
        `<span class="sum" id="sum"></span><button class="b" data-act="back">Back</button><button data-act="go" id="go">Start</button>`];
    },
    run: () => [`<h2>${S.busy ? "Cleaning up" : S.problem ? "Stopped" : "The first plays are done"}</h2>
        <div class="pct" id="pct"></div><div class="bar"><div id="fill"></div></div><p id="line"></p><div id="state"></div>
        ${S.busy ? `<p class="muted small">Keep this tab open and the computer on; you can use other tabs meanwhile. Every change is checked on Last.fm.</p>` : ""}${problemBox()}
        ${!S.busy && !S.problem ? `<div class="note">${lookHint()}</div>` : ""}<div id="counts"></div>`,
      `<span class="sum"></span>${S.busy ? `<button class="b" data-act="pause" id="pause">Pause</button>` : `<button class="b" data-act="report">Save the report</button><button class="b" data-act="drop">Stop for good</button><button data-act="rest">${S.problem?.kind === "danger" ? "I checked, continue" : `Continue with the other ${num(S.job.st.filter((x) => !x).length)}`}</button>`}`],
    done: () => [`<h2>All done</h2><p>Every change was checked on Last.fm. Plays outside the period you chose were not looked at.</p>${countBoxes()}${problemsList()}<p class="muted small">Last.fm can take a while to update your charts.</p>
        <div class="note">Missing the plays from before you joined Last.fm? The <a href="${PAGE_URL.replace("cleanup.html", "#importer")}" target="_blank" rel="noopener" style="color:inherit">Scrobble Importer</a> adds your old Spotify plays with their real dates.</div>`,
      `<span class="sum"></span><button class="b" data-act="report">Save the report</button><button class="b" data-act="restart">Scan again</button><button data-act="close">Close</button>`],
  };
  const sumText = (p) => (p.ops.length ? `<b>${num(p.del)}</b> to delete, <b>${num(p.edit)}</b> to rename` : S.found.dup.length + S.found.comb.length + S.found.spell.length ? "Nothing ticked" : "Nothing to fix. Your library looks clean!");
  const tally = () => {
    const c = { deleted: 0, renamed: 0, gone: 0, skipped: 0, failed: 0 };
    S.job.st.forEach((s, i) => {
      if (!s) return;
      const k = s.split(":")[0];
      c[k === "done" ? (S.job.ops[i].op === "delete" ? "deleted" : "renamed") : k]++;
    });
    return c;
  };
  const countBoxes = () => {
    const c = tally();
    return `<div class="facts">${[["deleted", "deleted and checked"], ["renamed", "renamed and checked"], ["gone", "already gone"], ["skipped", "left alone, to be safe"], ["failed", "not accepted by Last.fm"]]
      .filter(([k], i) => c[k] || (i === 0 && S.job.ops[0]?.op === "delete")).map(([k, t]) => `<div><b>${num(c[k])}</b>${t}</div>`).join("")}</div>`;
  };
  const problemsList = () => {
    const l = S.job.ops.map((o, i) => [o, S.job.st[i]]).filter(([, s]) => /^(skipped|failed)/.test(s));
    return l.length ? `<div class="list">${l.slice(0, 20).map(([o, s]) => `<div class="r"><span>${esc(o.artist)} - ${esc(o.track)} <span class="muted">(${esc(when(o.uts))}): ${esc(s.split(":")[1])}</span></span></div>`).join("")}</div>${l.length > 20 ? `<p class="small muted">The others are in the report.</p>` : ""}` : "";
  };
  const lookHint = () => {
    const i = S.job.st.findIndex((s) => s === "done");
    if (i < 0) return "Nothing had to be changed so far.";
    const d = dayOf(S.job.ops[i].uts);
    return demo ? "Now you would look at your library, and then continue with the rest."
      : `Have a look at <a href="${esc(base)}?from=${d}&to=${d}" target="_blank" rel="noopener" style="color:inherit">that day in your library</a>. All good? Then continue with the rest.`;
  };

  let shownView = "";
  function render() {
    const [main, foot] = VIEWS[S.view]();
    const m = $("main"), top = shownView === S.view ? m.scrollTop : 0;
    const focus = root.activeElement?.id;
    const step = { start: 0, scan: 0, choose: 1, review: 2, run: 3, done: 3 }[S.view];
    $("nav").innerHTML = ["Scan", "Choose", "Check", "Clean"].map((t, i) => `<li class="${i === step ? "on" : i < step ? "was" : ""}" ${i === step ? 'aria-current="step"' : ""}>${t}</li>`).join("");
    $("who").textContent = demo ? "Demo with made-up plays" : `${decodeURIComponent(user)} on Last.fm`;
    m.innerHTML = main;
    $("foot").innerHTML = foot;
    m.scrollTop = top;
    if (shownView !== S.view) m.focus({ preventScroll: true });
    else if (focus && $(focus) && focus !== "main") $(focus).focus({ preventScroll: true });
    shownView = S.view;
    paint();
  }
  // Only the numbers that move, so buttons don't jump while something runs.
  function paint(full) {
    if (full) return render();
    if (!shownView) return;
    if (S.view === "scan" || S.view === "run") {
      const p = S.progress || { part: 0 };
      if (!$("pct")) return;
      $("pct").textContent = `${(Math.floor(p.part * 1000) / 10).toFixed(p.part && p.part < 1 ? 1 : 0)} %`;
      $("fill").style.width = `${p.part * 100}%`;
      const left = S.busy && p.left > 0 ? `, ${lasts(p.left)} left` : "";
      $("line").textContent = S.view === "scan" ? `${plays(S.rows.length)} read${left}` : `${num(S.job.st.filter(Boolean).length)} of ${num(S.job.ops.length)} done${left}`;
      const note = S.pausing ? "Pausing: checking the last changes first." : S.wait || (isSlow ? "Last.fm is slow right now. Waiting, it goes on by itself." : "");
      $("state").innerHTML = note && S.busy ? `<div class="note warn">${esc(note)}</div>` : S.busy && S.view === "run" && S.doing ? `<p class="small muted">${esc(S.doing)}</p>` : S.busy && S.view === "run" && S.live ? `<p class="small muted">Now: ${esc(S.live.artist)} - ${esc(S.live.track)}</p>` : "";
      if ($("counts")) $("counts").innerHTML = countBoxes();
      if ($("pause")) $("pause").disabled = S.pausing;
    }
    if (S.view === "review") {
      const missing = !S.saved ? "Save the list first." : bigShare(S.plan) && S.typed.replace(/\D/g, "") !== String(S.plan.del) ? "Type the number to confirm." : !S.sure ? "Tick the box above." : "";
      $("sum").textContent = missing;
      $("go").disabled = !!missing;
    }
  }

  function saveFile(name, rows) {
    const cell = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const text = "\ufeff" + rows.map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n"; // the first mark lets Excel read all letters
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], { type: "text/csv" }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  }
  const iso = (uts) => new Date(uts * 1000).toISOString().replace("T", " ").slice(0, 19);
  const listRows = (ops, st) => [["change", "time_utc", "unix_time", "artist", "track", "album", "new_artist", "new_track", "copy_that_stays", ...(st ? ["result"] : [])],
    ...ops.map((o, i) => [o.op, iso(o.uts), o.uts, o.artist, o.track, o.album, o.set?.artist, o.set?.track, o.keep ? `${iso(o.keep.uts)} ${o.keep.artist} - ${o.keep.track}` : "", ...(st ? [st[i] || "not yet"] : [])])];

  const setJob = (ops, state) => {
    S.job = { ops, st: state?.st || ops.map(() => ""), proven: state?.proven || [], sent: new Set(state?.sent), index: new Map(ops.map((o, i) => [o, i])) };
  };
  async function startScan() {
    S.view = "scan";
    const r = await drive(scan);
    if (r === "ok") {
      analyze();
      S.view = "choose";
    }
    render();
  }
  async function startWork(limit) {
    S.view = "run";
    S.live = null;
    S.progress = { part: S.job.st.filter(Boolean).length / S.job.ops.length };
    const r = await drive(() => work(limit));
    if (r === "ok" && S.job.st.every(Boolean)) {
      S.view = "done";
      await store.clear("");
    }
    render();
  }
  async function forgetAll() {
    await store.clear("");
    Object.assign(S, { rows: [], seen: new Set(), scan: null, job: null, problem: null, progress: null, found: null, plan: null, saved: false, sure: false, typed: "", open: "", query: "", view: "start" });
  }

  const ACTIONS = {
    close() {
      if (S.busy) {
        if (confirm("Stop and close? You can go on from here later.")) {
          S.pausing = true;
          paint();
        }
        return;
      }
      ticker?.terminate();
      host.remove();
    },
    async scan() {
      const year = 365 * DAY, t = now();
      const from = { month: dayOf(t - 30 * DAY), year: dayOf(t - year), all: "2002-01-01", from: S.from }[S.period];
      if (!from) return (S.problem = { kind: "bot", text: "Choose a date first." }), render();
      const { period } = S;
      await forgetAll();
      S.scan = { from, whole: period === "all", at: t, oldest: 0, chunks: 0, total: null, pro: false, done: false };
      return startScan();
    },
    goscan: startScan,
    usescan() { analyze(); S.view = "choose"; render(); },
    async restart() {
      if (S.view === "scan" && S.rows.length && !confirm("Start over? The plays read so far have to be read again.")) return;
      if (S.view !== "choose") await forgetAll(); // from "choose" the finished scan stays available
      S.view = "start";
      render();
    },
    pause() { S.pausing = true; paint(); },
    open(b) { S.open = S.open === b.dataset.k ? "" : b.dataset.k; S.shown = 50; S.query = ""; render(); },
    more() { S.shown += 200; $("list").innerHTML = LISTS[S.open](); },
    all(b) { tickAll(b.dataset.k, true); },
    none(b) { tickAll(b.dataset.k, false); },
    review() {
      const p = plan();
      try {
        assertSafe(S.rows, p.ops, S.gap);
      } catch (e) {
        alert(e.message);
        return;
      }
      Object.assign(S, { plan: p, saved: false, sure: false, typed: "", first: p.ops.length > FIRST_TRY, problem: null, view: "review" });
      render();
    },
    back() { S.view = "choose"; render(); },
    backup() { saveFile(`scrobbles-to-change-${dayOf(now())}.csv`, listRows(S.plan.ops)); S.saved = true; render(); },
    async go() {
      if ($("go").disabled) return;
      assertSafe(S.rows, S.plan.ops, S.gap);
      setJob(S.plan.ops);
      await store.set("job/ops", S.plan.ops);
      await saveJob();
      return startWork(S.first ? FIRST_TRY : Infinity);
    },
    rest: () => startWork(Infinity),
    report() { saveFile(`scrobble-cleanup-report-${dayOf(now())}.csv`, listRows(S.job.ops, S.job.st)); },
    async drop() {
      if (!confirm("Stop here for good? What was changed stays changed, the rest of the list is forgotten.")) return;
      await forgetAll();
      render();
    },
  };
  function tickAll(k, on) {
    if (k === "dup") for (const d of S.found.dup.filter((d) => matches(d.artist, d.track))) on ? S.untick.delete(idOf(d)) : S.untick.add(idOf(d));
    else for (const c of S.found.comb.filter((c) => matches(c.name))) c.on = on;
    S.want[k] = true;
    render();
  }
  root.addEventListener("click", (e) => {
    const b = e.target.closest("[data-act]");
    if (!b || b.disabled) return;
    e.preventDefault();
    Promise.resolve(ACTIONS[b.dataset.act](b)).catch((err) => {
      console.error(err);
      S.busy = false;
      S.problem = { kind: "danger", text: err.message };
      render();
    });
  });
  root.addEventListener("change", (e) => {
    const t = e.target, d = t.dataset;
    if (t.name === "period") S.period = t.value;
    else if (t.name === "first") S.first = t.value === "1";
    else if (t.id === "sure") (S.sure = t.checked), paint();
    else if (t.id === "gap") (S.gap = Number(t.value)), analyze(), render();
    else if (d.want) (S.want[d.want] = t.checked), render();
    else {
      if (d.dup) t.checked ? S.untick.delete(d.dup) : S.untick.add(d.dup);
      else if (d.comb) S.found.comb[d.comb].on = t.checked;
      else if (d.to) S.found.comb[d.to].to = t.value;
      else if (d.spell) S.found.spell[d.spell].on = t.checked;
      else return;
      const p = plan(); // only the sum, so the list doesn't jump
      $("sum").innerHTML = sumText(p);
      $("next").disabled = !p.ops.length;
    }
  });
  root.addEventListener("input", (e) => {
    if (e.target.id === "q") {
      S.query = e.target.value;
      S.shown = 50;
      $("list").innerHTML = LISTS[S.open]();
    } else if (e.target.id === "from") {
      S.from = e.target.value;
      S.period = "from";
      root.querySelector('[name=period][value="from"]').checked = true;
    } else if (e.target.id === "typed") {
      S.typed = e.target.value;
      paint();
    }
  });

  (async () => {
    if (!user) {
      $("main").innerHTML = `<h2>Log in to Last.fm first</h2><p>Log in on this site as usual, then click the button in your bookmarks bar again. Your password stays between you and Last.fm.</p>`;
      $("foot").innerHTML = `<span class="sum"></span><button class="b" data-act="close">Close</button><button data-act="login">Log in</button>`;
      ACTIONS.login = () => { location.href = "/login"; };
      return;
    }
    await store.open();
    try {
      const [meta, ops, state] = await Promise.all([store.get("scan/meta"), store.get("job/ops"), store.get("job/state")]);
      if (ops && state && state.st.length === ops.length && !state.st.every(Boolean)) {
        setJob(ops, state);
        S.progress = { part: state.st.filter(Boolean).length / ops.length };
        S.problem = { kind: "pause", text: "" };
        S.view = "run";
      } else if (meta) {
        S.scan = meta;
        for (const chunk of (await store.all("scan/rows/")) || [])
          for (const s of chunk) if (!S.seen.has(idOf(s))) S.seen.add(idOf(s)), S.rows.push(s);
      }
    } catch (e) {
      console.error(e);
    }
    render();
  })();
})();
