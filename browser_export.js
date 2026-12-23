// Export your Last.fm scrobble history from the website (read-only).
//
// Since 1 Dec 2026 API keys without Pro no longer work, so this runs in your own
// logged-in browser instead: it pages through /user/<you>/library and downloads
// scrobbles.jsonl in the format analyze.py uses.
//
// 1. Log in on https://www.last.fm and open https://www.last.fm/user/<you>/library
// 2. Press F12 -> Console, paste this whole file, press Enter.
//    (Chrome may ask you to type "allow pasting" first.)
// 3. Keep the tab open until the download starts, then:
//    python analyze.py --import "%USERPROFILE%\Downloads\scrobbles.jsonl"
//
// Nothing is changed on Last.fm: it only reads the pages you can already see.

(async () => {
  // Set to the newest "uts" you already have to fetch only newer scrobbles
  // (analyze.py --import prints it). 0 = whole history.
  const STOP_AT_UTS = 0;
  const DELAY_MS = 1000; // pause between pages, be gentle with the site

  const user = location.pathname.match(/^\/user\/([^/]+)/)?.[1];
  if (!user) {
    console.error("Open https://www.last.fm/user/<you>/library first.");
    return;
  }
  const base = `/user/${user}/library`;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
  let approxTimes = 0;
  // Fallback when a row has no hidden timestamp: "Sunday 6 Dec 2026, 2:15pm" (your local time, minute precision).
  const parseTitle = (title) => {
    const m = title?.match(/(\d{1,2}) (\w{3}) (\d{4}),? (\d{1,2}):(\d{2})\s*(am|pm)/i);
    if (!m) return 0;
    let h = Number(m[4]) % 12;
    if (m[6].toLowerCase() === "pm") h += 12;
    approxTimes++;
    return Math.floor(new Date(Number(m[3]), MONTHS[m[2]], Number(m[1]), h, Number(m[5])).getTime() / 1000);
  };

  const parsePage = (doc) =>
    [...doc.querySelectorAll("tr.chartlist-row")]
      .map((row) => {
        const input = (name) => row.querySelector(`input[name="${name}"]`)?.value;
        const text = (sel) => row.querySelector(sel)?.textContent.trim() ?? "";
        const uts =
          Number(input("timestamp")) ||
          parseTitle(row.querySelector(".chartlist-timestamp [title]")?.getAttribute("title"));
        return {
          uts,
          artist: input("artist_name") ?? text(".chartlist-artist a"),
          track: input("track_name") ?? text(".chartlist-name a"),
          album: input("album_name") ?? row.querySelector(".chartlist-image img")?.getAttribute("alt") ?? "",
        };
      })
      .filter((s) => s.uts > 0 && s.artist && s.track); // skips "now playing"

  const fetchPage = async (page) => {
    for (let attempt = 0; attempt < 6; attempt++) {
      const res = await fetch(`${base}?page=${page}`, { credentials: "include" });
      if (res.ok) {
        const doc = new DOMParser().parseFromString(await res.text(), "text/html");
        // When throttled, Last.fm answers 200 with a "Page not available" page and no rows.
        if (!/page not available/i.test(doc.title)) return doc;
        console.warn(`page ${page}: "Page not available" (rate limit), retrying...`);
      } else console.warn(`page ${page}: HTTP ${res.status}, retrying...`);
      await sleep(2000 * 2 ** attempt);
    }
    throw new Error(`page ${page} kept failing, stopped`);
  };

  const first = await fetchPage(1);
  const pageNumbers = [...first.querySelectorAll(".pagination-page")].map((el) => Number(el.textContent.trim())).filter(Boolean);
  const totalPages = Math.max(1, ...pageNumbers);
  if (!parsePage(first).length) {
    console.error("No scrobbles found on page 1: are you logged in, and is this your library?");
    return;
  }
  console.log(`${totalPages} pages (~${totalPages * 50} scrobbles), about ${Math.ceil((totalPages * DELAY_MS) / 60000)} min`);

  const all = [];
  let doc = first;
  for (let page = 1; page <= totalPages; page++) {
    if (page > 1) {
      await sleep(DELAY_MS);
      try {
        doc = await fetchPage(page);
      } catch (err) {
        console.error(String(err), "- saving what was downloaded so far");
        break;
      }
    }
    const rows = parsePage(doc);
    const fresh = rows.filter((s) => s.uts > STOP_AT_UTS);
    all.push(...fresh);
    if (page % 10 === 0 || page === totalPages) console.log(`page ${page}/${totalPages}, ${all.length} scrobbles`);
    if (fresh.length < rows.length) break; // reached what you already have
  }

  if (approxTimes) console.warn(`${approxTimes} scrobbles got a minute-precision time from the page text.`);
  const blob = new Blob([all.map((s) => JSON.stringify(s)).join("\n") + "\n"], { type: "application/x-ndjson" });
  const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: "scrobbles.jsonl" });
  document.body.append(a);
  a.click();
  a.remove();
  console.log(`Done: ${all.length} scrobbles saved to scrobbles.jsonl`);
})();
