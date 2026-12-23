// Delete and edit Last.fm scrobbles from reports/plan.json (made by `analyze.py --plan`).
//
// Runs in your own logged-in browser, on your own library page, and sends the same
// requests the site sends when you click "Delete scrobble" / "Edit scrobble".
// Editing needs Last.fm Pro (the site only shows the edit form to subscribers).
//
// 1. Log in and open https://www.last.fm/user/<you>/library
// 2. F12 -> Console, paste this file, Enter. A panel appears bottom-right.
// 3. Pick reports/plan.json. Leave "Apply" unchecked for a dry run: it finds every
//    scrobble on the site and checks its form, but sends nothing that changes data.
// 4. Then tick "Apply" with "Max operations" = 1, check the result on the site,
//    and raise the limit (0 = whole plan).
//
// Safety:
// - A duplicate is deleted only while the copy that stays ("keep" in the plan) is on the site.
// - Every change is verified by reloading the pages. If a copy that should have stayed is gone,
//   the script stops at once. The first delete of each kind is checked before the next one.
// - Errors slow it down; many in a row, a CAPTCHA page or a logout stop it.
// - It remembers where it was: after a stop or a closed tab, load the same plan and press Start.
//   Doing a part twice is harmless, a scrobble that is already gone is reported as "notfound".
//
// "Download log" saves what happened to each operation.

(() => {
  "use strict";
  const PAGE_DELAY_MS = 2000; // between page loads: faster ones get "Page not available"
  const WRITE_DELAY_MS = 1500; // between changes; doubles after an error, up to MAX_DELAY_MS
  const MAX_DELAY_MS = 30000;
  const WINDOW_DAYS = 5; // days handled per round of page loads
  const MAX_ERRORS = 5; // in a row, then stop

  const user = location.pathname.match(/^\/user\/([^/]+)/)?.[1];
  if (!user) {
    console.error("Open https://www.last.fm/user/<you>/library first.");
    return;
  }
  const base = `/user/${user}/library`;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const csrf = () => document.cookie.match(/(?:^|;\s*)csrftoken=([^;]+)/)?.[1] ?? "";

  // ------------------------------------------------------------------ panel
  document.getElementById("lfm-cleanup")?.remove();
  const panel = document.createElement("div");
  panel.id = "lfm-cleanup";
  panel.style.cssText =
    "position:fixed;z-index:2147483647;right:16px;bottom:16px;width:480px;background:#fff;color:#111;" +
    "border:1px solid #999;border-radius:8px;padding:12px;font:13px/1.45 system-ui,sans-serif;" +
    "box-shadow:0 4px 24px rgba(0,0,0,.3)";
  panel.innerHTML = `
    <b>Last.fm cleanup</b><button data-close style="float:right">×</button>
    <div style="margin:8px 0"><input type="file" accept=".json,application/json" data-file></div>
    <label><input type="checkbox" data-apply> <b>Apply</b> (unchecked = dry run, nothing is changed)</label><br>
    <label>Max operations <input type="number" data-max value="1" min="0" style="width:80px"> (0 = all)</label><br>
    <label><input type="checkbox" data-sameuts> Also delete duplicates with the same timestamp as the kept play</label><br>
    <button data-run style="margin-top:8px">Start</button>
    <button data-stop disabled>Stop</button>
    <button data-download disabled>Download log</button>
    <pre data-log style="height:240px;overflow:auto;background:#f4f4f4;margin:8px 0 0;padding:6px;white-space:pre-wrap"></pre>`;
  document.body.append(panel);
  const $ = (sel) => panel.querySelector(sel);
  const lines = [];
  const log = (msg) => {
    const el = $("[data-log]");
    lines.push(msg);
    if (lines.length > 500) lines.splice(0, 100); // the panel shows the end, "Download log" has it all
    el.textContent = lines.join("\n") + "\n";
    el.scrollTop = el.scrollHeight;
    console.log("[cleanup]", msg);
  };

  // ------------------------------------------------------------------ site access
  const pad = (n) => String(n).padStart(2, "0");
  const day = (uts) => {
    const d = new Date(uts * 1000);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };
  // A day either side covers any difference between your and Last.fm's time zone.
  const rangeFor = (first, last) => ({ from: day(first - 86400), to: day(last + 86400) });
  const BLOCK_RE = /Client Challenge|JavaScript is disabled|\/_fs-ch-/i;

  async function getDoc(url) {
    for (let attempt = 0; attempt < 6; attempt++) {
      const res = await fetch(url, { credentials: "include" }).catch((e) => ({ ok: false, status: e.message }));
      if (res.ok) {
        if (new URL(res.url).pathname.startsWith("/login")) throw new Error("not logged in");
        const html = await res.text();
        const doc = new DOMParser().parseFromString(html, "text/html");
        if (BLOCK_RE.test(doc.title) || (BLOCK_RE.test(html) && !doc.querySelector("tr.chartlist-row")))
          throw new Error("Last.fm shows its bot check. Reload this page, pass the check, wait a while, then start again");
        // When throttled, Last.fm answers 200 with a "Page not available" page and no rows.
        if (!/page not available/i.test(doc.title)) return doc;
        log(`  "Page not available" (rate limit) for ${url}, retrying`);
      } else log(`  HTTP ${res.status} for ${url}, retrying`);
      await sleep(2000 * 2 ** attempt);
    }
    throw new Error(`${url} kept failing`);
  }

  const input = (row, name) => row.querySelector(`input[name="${name}"]`)?.value;
  const rowInfo = (row) => ({
    uts: Number(input(row, "timestamp")),
    artist: input(row, "artist_name") ?? row.querySelector(".chartlist-artist a")?.textContent.trim(),
    track: input(row, "track_name") ?? row.querySelector(".chartlist-name a")?.textContent.trim(),
  });

  // Rows of a range, found by second + artist + track.
  const idOf = (s) => JSON.stringify([s.uts, s.artist, s.track]);
  class Rows {
    constructor(rows) {
      this.byId = new Map();
      this.times = [];
      for (const row of rows) {
        const info = rowInfo(row);
        if (!info.uts) continue; // "now playing"
        this.times.push(info.uts);
        const id = idOf(info);
        if (!this.byId.has(id)) this.byId.set(id, []);
        this.byId.get(id).push(row);
      }
    }
    find(s) {
      return this.byId.get(idOf(s)) ?? [];
    }
  }

  const rangeCache = new Map();
  async function rowsInRange(range) {
    const key = `${range.from}..${range.to}`;
    if (rangeCache.has(key)) return rangeCache.get(key);
    const rows = [];
    let page = 1,
      total = 1;
    do {
      const url = `${base}?from=${range.from}&to=${range.to}&page=${page}`;
      let doc = await getDoc(url);
      // Under load the site sometimes leaves the rows out of a page without any error.
      for (let again = 1; !doc.querySelector("tr.chartlist-row"); again++) {
        if (again > 4) {
          if (page === 1 && !doc.querySelector(".pagination-page")) break; // nothing in these days
          throw new Error(`${url} stays empty`);
        }
        await sleep(5000 * again);
        doc = await getDoc(url);
      }
      if (page === 1) {
        const nums = [...doc.querySelectorAll(".pagination-page")].map((el) => Number(el.textContent.trim()));
        total = Math.max(1, ...nums.filter(Boolean));
      }
      rows.push(...doc.querySelectorAll("tr.chartlist-row"));
      page++;
      await sleep(PAGE_DELAY_MS);
    } while (page <= total);
    rangeCache.clear(); // only the current window is needed
    rangeCache.set(key, new Rows(rows));
    return rangeCache.get(key);
  }
  const forget = (range) => rangeCache.delete(`${range.from}..${range.to}`);

  // Send a form the way the site does (core/ajax): its own fields, ajax=1, CSRF token.
  async function postForm(form, overrides = {}) {
    const action = new URL(form.getAttribute("action") || location.pathname, location.origin);
    const body = new URLSearchParams();
    for (const el of form.querySelectorAll("input[name], select[name], textarea[name]")) {
      if (["submit", "button", "image", "file"].includes(el.type)) continue;
      if ((el.type === "checkbox" || el.type === "radio") && !el.hasAttribute("checked")) continue;
      body.append(el.name, el.value);
    }
    const submit = form.querySelector("button[type=submit][name], input[type=submit][name]");
    if (submit && !body.has(submit.name)) body.append(submit.name, submit.value);
    for (const [k, v] of Object.entries(overrides)) body.set(k, v);
    if (!body.get("csrfmiddlewaretoken")) body.set("csrfmiddlewaretoken", csrf());
    body.set("ajax", "1");
    const res = await fetch(action, {
      method: "POST",
      credentials: "include",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        "X-Requested-With": "XMLHttpRequest",
      },
      body,
    });
    return { ok: res.ok, status: res.status, text: await res.text(), url: action.pathname };
  }

  const deleteForm = (row) =>
    [...row.querySelectorAll("form")].find((f) => /delete/i.test(f.getAttribute("action") || ""));
  const editForm = (row) => row.querySelector("form[data-edit-scrobble]");

  async function doDelete(row) {
    const r = await postForm(deleteForm(row));
    if (!r.ok) throw new Error(`HTTP ${r.status} from ${r.url}`);
    try {
      if (JSON.parse(r.text).result === false) throw new Error("site answered result=false");
    } catch (e) {
      if (!(e instanceof SyntaxError)) throw e;
    }
  }

  // Editing is two steps, as on the site: the row's form opens the edit dialog,
  // then the dialog's form is sent with the new names.
  async function doEdit(row, set) {
    const opened = await postForm(editForm(row));
    if (!opened.ok) throw new Error(`HTTP ${opened.status} opening the edit dialog`);
    const dialog = new DOMParser().parseFromString(opened.text, "text/html");
    const form = [...dialog.querySelectorAll("form")].find(
      (f) => f.querySelector('input[name="artist_name"]') && f.querySelector('input[name="track_name"]')
    );
    if (!form) throw new Error("edit dialog has no form (Pro needed?)");
    const overrides = {};
    if (set.artist) overrides.artist_name = set.artist;
    if (set.track) overrides.track_name = set.track;
    const r = await postForm(form, overrides);
    if (!r.ok) throw new Error(`HTTP ${r.status} from ${r.url}`);
    const error = new DOMParser().parseFromString(r.text, "text/html").querySelector(".form-group--error, .alert-danger, .form-error");
    if (error) throw new Error(`site error: ${error.textContent.trim().slice(0, 120)}`);
  }

  // ------------------------------------------------------------------ run
  let plan = null;
  let results = [];
  let stopping = false;

  $("[data-close]").onclick = () => panel.remove();
  $("[data-stop]").onclick = () => {
    stopping = true;
    log("Stopping after the current operation...");
  };
  $("[data-download]").onclick = () => {
    const blob = new Blob([results.map(({ of, ...r }) => JSON.stringify(r)).join("\n") + "\n"], { type: "application/x-ndjson" });
    const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: "cleanup-log.jsonl" });
    document.body.append(a);
    a.click();
    a.remove();
  };
  $("[data-file]").onchange = async (e) => {
    try {
      plan = JSON.parse(await e.target.files[0].text());
      if (!Array.isArray(plan)) throw new Error("not a list");
      const del = plan.filter((o) => o.op === "delete").length;
      log(`Loaded plan: ${plan.length} operations (${del} deletes, ${plan.length - del} edits).`);
    } catch (err) {
      plan = null;
      log(`Could not read the plan: ${err.message}`);
    }
  };

  $("[data-run]").onclick = async () => {
    if (!plan) return log("Pick reports/plan.json first.");
    const apply = $("[data-apply]").checked;
    const max = Number($("[data-max]").value) || Infinity;
    const sameUts = $("[data-sameuts]").checked;
    if (apply && !confirm(`Really change up to ${max === Infinity ? plan.length : max} scrobbles on Last.fm?`)) return;

    stopping = false;
    results = [];
    for (const b of ["[data-run]", "[data-file]"]) $(b).disabled = true;
    $("[data-stop]").disabled = false;
    log(`--- ${apply ? "APPLY" : "DRY RUN"} started`);

    const record = (op, status, detail = "") => {
      results.push({ ...op, status, detail, of: op });
      log(`${status.padEnd(9)} ${op.op} ${new Date(op.uts * 1000).toLocaleString()} ${op.artist} - ${op.track}` +
        (op.set ? ` -> ${JSON.stringify(op.set)}` : "") + (detail ? ` (${detail})` : ""));
    };

    // Handle neighbouring days together, so one set of page loads serves many operations.
    const windows = [];
    for (const op of [...plan].sort((a, b) => b.uts - a.uts)) {
      const w = windows[windows.length - 1];
      if (w && w.newest - op.uts < WINDOW_DAYS * 86400) w.ops.push(op);
      else windows.push({ newest: op.uts, ops: [op] });
    }
    // Progress of an "Apply" run, tied to this user and plan.
    const saved = `lfm-cleanup:${user}`;
    const planId = `${plan.length}:${plan[0]?.uts}:${plan[plan.length - 1]?.uts}:${sameUts}`;
    let startAt = 0;
    if (apply) {
      try {
        const p = JSON.parse(localStorage.getItem(saved) || "null");
        if (p?.planId === planId && p.window > 0 && p.window < windows.length) startAt = p.window;
      } catch {}
      if (startAt) log(`Going on where the last run stopped (part ${startAt + 1} of ${windows.length}).`);
    }
    let delay = WRITE_DELAY_MS;
    let errorsInARow = 0;
    const proven = new Set(); // kinds of delete already seen to work

    // Reload the window and check that every change happened, and nothing else was lost.
    async function verify(range, before, changed) {
      forget(range);
      let after = await rowsInRange(range);
      if (changed.some((op) => op.keep && !after.find(op.keep).length)) {
        await sleep(10000); // a page read badly, or really gone? Look again before raising the alarm.
        forget(range);
        after = await rowsInRange(range);
      }
      for (const op of changed) {
        const keep = op.keep;
        if (keep && !after.find(keep).length) {
          record(op, "LOST", "the copy that should stay is gone too");
          throw new Error(`the copy to keep is missing (${new Date(keep.uts * 1000).toLocaleString()} ${keep.artist} - ${keep.track}). Check your library before going on`);
        }
        const left = after.find(op).length;
        if (op.op === "delete") {
          record(op, left < before.find(op).length ? "deleted" : "unchanged", left ? `${left} identical row(s) left` : "");
        } else {
          const target = { ...op, artist: op.set.artist ?? op.artist, track: op.set.track ?? op.track };
          record(op, after.find(target).length && !left ? "edited" : "unchanged");
        }
      }
      return after;
    }

    let done = 0;
    let checkedFilter = false;
    try {
      for (let w = startAt; w < windows.length && !stopping && done < max; w++) {
        const ops = [...windows[w].ops];
        const planned = ops.length;
        const range = rangeFor(ops[ops.length - 1].uts, ops[0].uts);
        log(`Part ${w + 1} of ${windows.length}: ${range.from} to ${range.to}, ${ops.length} operations`);
        let rows = await rowsInRange(range);
        let complete = true;
        if (!checkedFilter) {
          // Make sure the from/to filter really narrows the list before trusting it.
          const lo = Date.parse(range.from) / 1000 - 2 * 86400;
          const hi = Date.parse(range.to) / 1000 + 3 * 86400;
          if (rows.times.some((t) => t < lo || t > hi)) throw new Error("the library date filter is not applied; stopping");
          checkedFilter = true;
        }
        let changed = [];
        for (let i = 0; i < ops.length || changed.length; i++) {
          if (i >= ops.length) {
            // End of the window: check it, and give what did not work one more try.
            const from = results.length;
            rows = await verify(range, rows, changed);
            changed = [];
            if (i >= planned && ops.length > planned) break;
            const again = results.slice(from).filter((x) => x.status === "unchanged").map((x) => x.of);
            if (!again.length || stopping) break;
            log(`  ${again.length} did not work, trying them once more`);
            ops.push(...again);
          }
          const op = ops[i];
          if (stopping || done >= max) {
            complete = false;
            break;
          }
          if (op.op === "delete" && op.same_timestamp && !sameUts) {
            record(op, "skipped", "identical to the copy that stays");
            continue;
          }
          const found = rows.find(op);
          if (found.length === 0) {
            record(op, "notfound");
            continue;
          }
          const keep = op.keep;
          if (keep && !rows.find(keep).length) {
            record(op, "skipped", "the copy that should stay is not on the site");
            continue;
          }
          const row = found[0];
          const form = op.op === "delete" ? deleteForm(row) : editForm(row);
          if (!form) {
            record(op, "noform", op.op === "edit" ? "no edit form: Pro needed" : "no delete form: is this your library?");
            continue;
          }
          if (!apply) {
            record(op, "dryrun", `form ${form.getAttribute("action")}${found.length > 1 ? `, ${found.length} identical rows` : ""}`);
            done++;
            continue;
          }
          // A failed request may still have worked, so it is checked like the others.
          changed.push(op);
          done++;
          try {
            if (op.op === "delete") await doDelete(row);
            else await doEdit(row, op.set);
            errorsInARow = 0;
            delay = Math.max(WRITE_DELAY_MS, delay * 0.9);
          } catch (err) {
            log(`  ${err.message}, slowing down`);
            delay = Math.min(MAX_DELAY_MS, delay * 2);
            if (++errorsInARow >= MAX_ERRORS) {
              await sleep(delay);
              await verify(range, rows, changed);
              throw new Error(`${MAX_ERRORS} errors in a row. Wait a while, then start again`);
            }
          }
          await sleep(delay);
          const kind = `${op.op}${keep && keep.uts === op.uts ? ", same second" : ""}`;
          if (!proven.has(kind)) {
            rows = await verify(range, rows, changed);
            if (results[results.length - 1].status === "unchanged") throw new Error(`the first ${kind} did not work`);
            changed = [];
            proven.add(kind);
          }
        }
        if (changed.length) await verify(range, rows, changed);
        if (apply && complete) localStorage.setItem(saved, JSON.stringify({ planId, window: w + 1 }));
      }
    } catch (err) {
      log(`Stopped: ${err.message}.`);
    }

    const counts = results.reduce((c, r) => ((c[r.status] = (c[r.status] || 0) + 1), c), {});
    log(`--- finished: ${JSON.stringify(counts)}`);
    for (const b of ["[data-run]", "[data-file]"]) $(b).disabled = false;
    $("[data-stop]").disabled = true;
    $("[data-download]").disabled = false;
  };

  log(`Ready for ${user}. Pick reports/plan.json.`);
})();
