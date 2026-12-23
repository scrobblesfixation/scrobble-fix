// A made-up Last.fm library that lives only in this page. The demo runs the real cleaner.js on it,
// so what you click through here is exactly the tool, just faster and without an account.
(() => {
  "use strict";
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  const SONGS = [
    ["Northern Static", "Paper Lanterns", "Low Tide"], ["Northern Static", "Kettle Bay", "Low Tide"], ["Mira Okafor", "Glasshouse", "Glasshouse"],
    ["Mira Okafor", "Salt & Copper", "Glasshouse"], ["The Quiet Hours", "Ninety Days", "Second Light"], ["The Quiet Hours", "Window Seat", "Second Light"],
    ["Juno Vale", "Harbour Lights", "Night Ferry"], ["Juno Vale", "Slow Radio", "Night Ferry"], ["Café Lumen", "Matin", "Petit Jour"],
    ["Otto & the Lanterns", "Marigold", "Field Songs"], ["Tin Parade", "Brass Weather", "Tin Parade"], ["Tin Parade", "Hello, Tomorrow", "Tin Parade"],
  ];
  const GUESTS = { "Harbour Lights": "Mira Okafor", "Brass Weather": "Juno Vale", "Kettle Bay": "Tin Parade" };
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;

  let library = [];
  let t = Math.floor(Date.now() / 1000) - 3600;
  for (let i = 0; i < 640; i++) {
    const [artist, track, album] = SONGS[Math.floor(random() * SONGS.length)];
    const guest = GUESTS[track];
    const r = random();
    library.push({ uts: t, artist, track, album });
    // A second app scrobbled the same play, with all artists in the name.
    if (r < 0.16) library.push({ uts: t - 2 - Math.floor(random() * 9), artist: guest ? `${artist}, ${guest}` : artist, track: guest ? `${track} (feat. ${guest})` : track, album: "" });
    else if (r < 0.21 && guest) library[library.length - 1].artist = `${artist}, ${guest}`;
    else if (r < 0.25 && artist === "Café Lumen") library[library.length - 1].artist = "Cafe Lumen";
    else if (r < 0.3 && track === "Slow Radio") library[library.length - 1].track = "slow radio";
    t -= 200 + Math.floor(random() * (i % 14 === 0 ? 60000 : 500));
  }

  const inputs = (s) => ["artist_name", "track_name", "album_name", "timestamp"]
    .map((n, i) => `<input type="hidden" name="${n}" value="${esc([s.artist, s.track, s.album, s.uts][i])}">`).join("");
  const row = (s) => `<tr class="chartlist-row"><td><form data-edit-scrobble action="/user/demo/library/edit-track">${inputs(s)}</form>
    <form action="/user/demo/library/delete">${inputs(s)}</form></td></tr>`;
  const answer = (text, url) => ({ ok: true, status: 200, url: location.origin + url, text: async () => text });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  window.scrobbleFixDemo = {
    user: "demo",
    speed: 25,
    library: () => library,
    async fetch(address, options = {}) {
      await wait(30);
      const url = new URL(address, location.origin);
      if (options.method !== "POST") {
        const from = Date.parse(url.searchParams.get("from")) / 1000, to = Date.parse(url.searchParams.get("to")) / 1000 + 86400;
        const hits = library.filter((s) => s.uts >= from && s.uts < to).sort((a, b) => b.uts - a.uts);
        const page = Number(url.searchParams.get("page")) || 1;
        return answer(`<title>Library</title><p class="metadata-display">${hits.length}</p><table>${hits.slice((page - 1) * 50, page * 50).map(row).join("")}</table>
          ${hits.length ? Array.from({ length: Math.ceil(hits.length / 50) }, (_, i) => `<li class="pagination-page">${i + 1}</li>`).join("") : ""}`, address);
      }
      const f = new URLSearchParams(options.body);
      const old = (n) => f.get(`${n}_original`) ?? f.get(n);
      const same = (s) => s.uts === Number(f.get("timestamp")) && s.artist === old("artist_name") && s.track === old("track_name");
      if (url.pathname.endsWith("/delete")) {
        library = library.filter((s) => !same(s));
        return answer('{"result": true}', address);
      }
      if (!f.has("artist_name_original")) {
        const s = library.find(same);
        return answer(`<form action="/user/demo/library/edit-track">${inputs(s)}${["artist", "track", "album"].map((n) => `<input name="${n}_name_original" value="${esc(s[n])}">`).join("")}</form>`, address);
      }
      library = library.map((s) => (same(s) ? { ...s, artist: f.get("artist_name"), track: f.get("track_name") } : s));
      return answer('<div class="alert-success">Success</div>', address);
    },
  };
})();
