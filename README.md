# scrobble-fix

Tools for cleaning up a Last.fm scrobble history.

Need your Spotify plays from before you started scrobbling? The **importer** adds them with
their original dates (Last.fm Pro required): see <https://scrobblesfixation.github.io/scrobble-fix/>.

**Just want to clean up duplicates?** Use the
[Scrobble Cleaner](https://scrobblesfixation.github.io/scrobble-fix/cleanup.html): a button for your
bookmarks bar, nothing to download, no Python. Its code is [`docs/cleaner.js`](docs/cleaner.js), and
there is a [demo](https://scrobblesfixation.github.io/scrobble-fix/demo.html) with made-up plays.
Deleting duplicates works with any account; fixing artist names and spelling needs Last.fm Pro.

The scripts below are the same job done by hand. They need Python and Chrome, and can also compare
your library with your Spotify history.

## `analyze.py`: how bad is it?

Read-only report. It downloads the full history through the official API
(`user.getRecentTracks`) and lists:

- **duplicates**: the same track scrobbled again within `--gap` seconds (default 60), also when
  the copies credit the artists differently (`A` and `A, B`), which is what two scrobblers
  running side by side leave behind. The copy with the single artist and an album stays,
- **combined artists**: names like `Dolly Parton, Kenny Rogers`, `A feat. B`, `A x B`,
- **spelling variants**: the same artist or track that differs only in case, accents or spacing.

Nothing is ever written to Last.fm.

### Get the history (website export)

Since 1 Dec 2026 Last.fm API keys only work for Pro accounts, and the website blocks
non-browser clients, so the history is exported from your own logged-in browser:

1. Log in and open `https://www.last.fm/user/<you>/library`.
2. F12 -> Console, paste [`browser_export.js`](browser_export.js), Enter. It pages through
   the library (~1 page/s, 50 scrobbles per page) and downloads `scrobbles.jsonl`.
3. `python analyze.py --import "%USERPROFILE%\Downloads\scrobbles.jsonl"`

For later updates set `STOP_AT_UTS` in the script to the "newest scrobble uts" that
`--import` prints, so only newer pages are fetched. Importing the same file twice is safe.

### Run

```powershell
python analyze.py --import FILE   # merge a browser export into the cache, then analyze
python analyze.py --offline       # re-analyze the cache
python analyze.py --gap 30        # stricter duplicate window
python analyze.py --offline --spotify my_spotify_data.zip   # compare with your Spotify history
```

**Most of your plays come from Spotify?** Add `--spotify` with your *Extended streaming
history* (Spotify → Account → Privacy settings; the zip as it is). Every scrobble is then paired
with the stream it came from. Extra copies are found wherever they fall, even in the middle of a
song, and a short track you really played twice in a minute is not mistaken for a duplicate.
Scrobbles Spotify doesn't know (SoundCloud, YouTube) are kept and listed in
`reports/not_on_spotify.csv`. Without the file the 60-second rule is used. Compared with one
Spotify history it found most of the duplicates with under 1% false hits; a `--gap` of 90 or
more does noticeably worse.

With a Pro API key the old path still works: fill in `.env` (see `.env.example`; a private
profile also needs `LASTFM_API_SECRET` and `LASTFM_SESSION_KEY`) and run `python analyze.py`.

The history is cached in `data/scrobbles.jsonl` and full lists are written to `reports/*.csv`.
Both folders are git-ignored (personal data).

Artist names that only look combined (`Simon & Garfunkel`) go into `artist_allowlist.txt`, one
per line. That file is your own and git-ignored, because it says what you listen to. On the
first run `analyze.py` creates it from the neutral [`artist_allowlist.example.txt`](artist_allowlist.example.txt);
add your own false positives from the "combined artists" report to it.

## `browser_cleanup.js`: delete and edit scrobbles

The API has no methods for deleting or editing scrobbles, so this runs in your own
logged-in browser and sends the same requests as the site's "Delete scrobble" and
"Edit scrobble" buttons. Editing needs Last.fm Pro; deleting is free.

1. Make a plan (one operation per scrobble), then read `reports/plan.json`:
   ```powershell
   python analyze.py --offline --plan duplicates,artist-variants,track-variants
   ```
   Add `--spotify my_spotify_data.zip` here too if you have it.
   Categories: `duplicates` (delete), `artist-variants` / `track-variants` (edit to the most
   common spelling), `combined` (edit `A, B` / `A feat. B` to `A`; a heuristic, check it).
   Do the duplicates first: that alone often removes most of the combined artists.
2. Open `https://www.last.fm/user/<you>/library`, F12 -> Console, paste
   [`browser_cleanup.js`](browser_cleanup.js). A panel appears.
3. Pick `reports/plan.json` and press Start with **Apply unchecked**: a dry run that finds every
   scrobble on the site and checks its form without changing anything.
4. Tick Apply with Max operations = 1, check the result on Last.fm, then raise the limit
   (0 = everything). Each change is verified by reloading the page; "Download log" saves the
   outcome of every operation.

Deleting can't be undone, so a duplicate is only deleted while the copy that stays is on the
site, and the script stops if that copy ever goes missing. It also stops after several errors in
a row, on a bot check and on a logout. Open the page again, load the same plan and press Start:
it goes on from where it was. Thousands of operations take hours; keep the tab open and visible.

Two rows with the same artist, track and second are skipped unless you tick the option for them:
the site can't tell them apart, so it may remove both. Test that on one scrobble first. After a cleanup, re-export the history (`browser_export.js`)
and import it with `--import` into a fresh cache (delete `data/scrobbles.jsonl` first),
because the cache still holds the old rows.

## Limits of the Last.fm API

- The API cannot edit or delete scrobbles. Editing needs Last.fm Pro on the website;
  deleting single scrobbles is free on the website.
- Old scrobbles cannot be re-imported: scrobbling only accepts timestamps from the last ~2 weeks.
