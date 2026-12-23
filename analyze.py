"""Read-only analysis of a Last.fm scrobble history.

Fetches the full history through the official API (user.getRecentTracks),
caches it locally, and reports what would need cleaning:

  * duplicate scrobbles (one play recorded twice, also when the two copies credit the
    artists differently), optionally checked against your Spotify export,
  * "combined" artists such as "Dolly Parton, Kenny Rogers" or "A feat. B",
  * spelling variants of the same artist / track (case, spaces, accents).

Nothing is ever written to Last.fm. Standard library only.

Usage:
    python analyze.py              # fetch new scrobbles, then analyze
    python analyze.py --refresh    # re-download the whole history
    python analyze.py --offline    # analyze the cache only
    python analyze.py --offline --spotify my_spotify_data.zip   # compare with what Spotify played
"""

from __future__ import annotations

import argparse
import bisect
import csv
import datetime as dt
import hashlib
import json
import os
import re
import sys
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from collections import Counter, defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent
DATA_DIR = ROOT / "data"
REPORTS_DIR = ROOT / "reports"
CACHE_FILE = DATA_DIR / "scrobbles.jsonl"
ALLOWLIST_FILE = ROOT / "artist_allowlist.txt"

API_URL = "https://ws.audioscrobbler.com/2.0/"
PAGE_SIZE = 200
REQUEST_INTERVAL = 0.25  # seconds between calls, well under the API limit
RETRYABLE_API_ERRORS = {8, 11, 16, 29}  # operation failed, offline, temp error, rate limit

# Separators that usually mean several artists were merged into one name.
COMBINED_ARTIST_RE = re.compile(
    r"\s*(?:,|&|\+|;|/|\bfeat\b\.?|\bft\b\.?|\bfeaturing\b|\bwith\b|\bx\b|\bvs\b\.?)\s*",
    re.IGNORECASE,
)

# --------------------------------------------------------------------------- config

def load_env(path: Path) -> None:
    """Minimal .env loader: KEY=VALUE lines, existing env vars win."""
    if not path.exists():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))

def load_allowlist(path: Path) -> set[str]:
    """Own list of names that only look combined. It is git-ignored (it says something about
    what you listen to); on first use it is created from the neutral example next to it."""
    example = path.with_name(path.stem + ".example" + path.suffix)
    if not path.exists() and example.exists():
        path.write_text(example.read_text(encoding="utf-8"), encoding="utf-8")
        print(f"Created {path.name} from {example.name}; add your own false positives there.")
    if not path.exists():
        return set()
    return {
        normalize(line)
        for line in path.read_text(encoding="utf-8").splitlines()
        if line.strip() and not line.lstrip().startswith("#")
    }

# --------------------------------------------------------------------------- fetching

def api_call(params: dict, auth: dict) -> dict:
    """GET an API method. With a session key + secret the call is signed, which
    is what lets a private profile (hidden recent listening) be read."""
    params = {**params, "api_key": auth["api_key"]}
    if auth.get("session_key") and auth.get("api_secret"):
        params["sk"] = auth["session_key"]
        raw = "".join(f"{k}{params[k]}" for k in sorted(params)) + auth["api_secret"]
        params["api_sig"] = hashlib.md5(raw.encode("utf-8")).hexdigest()
    query = urllib.parse.urlencode({**params, "format": "json"})
    request = urllib.request.Request(
        f"{API_URL}?{query}", headers={"User-Agent": "scrobble-fix/1.0"}
    )
    for attempt in range(6):
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                payload = json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            try:
                payload = json.loads(exc.read().decode("utf-8"))
            except (ValueError, OSError):
                payload = {"error": -exc.code, "message": str(exc)}
            if exc.code >= 500 or payload.get("error") in RETRYABLE_API_ERRORS:
                time.sleep(2**attempt)
                continue
            raise SystemExit(f"Last.fm API error {payload.get('error')}: {payload.get('message')}")
        except (urllib.error.URLError, TimeoutError) as exc:
            print(f"  network error ({exc}), retrying...", file=sys.stderr)
            time.sleep(2**attempt)
            continue

        if "error" in payload:
            if payload["error"] in RETRYABLE_API_ERRORS:
                time.sleep(2**attempt)
                continue
            raise SystemExit(f"Last.fm API error {payload['error']}: {payload.get('message')}")
        return payload
    raise SystemExit("Last.fm API kept failing, try again later.")

def parse_track(raw: dict) -> dict | None:
    """Flatten one getRecentTracks item; None for the 'now playing' entry."""
    if raw.get("@attr", {}).get("nowplaying") == "true" or "date" not in raw:
        return None
    return {
        "uts": int(raw["date"]["uts"]),
        "artist": raw["artist"].get("#text", ""),
        "track": raw.get("name", ""),
        "album": raw.get("album", {}).get("#text", ""),
    }

def read_cache() -> list[dict]:
    if not CACHE_FILE.exists():
        return []
    with CACHE_FILE.open(encoding="utf-8") as fh:
        return [json.loads(line) for line in fh if line.strip()]

def fetch_history(user: str, auth: dict, since: int | None) -> list[dict]:
    """Download scrobbles newer than `since` (all of them when None)."""
    # "to" freezes the list: without it a play scrobbled during the download shifts the pages,
    # and a row read twice would look like a duplicate.
    params = {"method": "user.getrecenttracks", "user": user, "limit": PAGE_SIZE, "to": int(time.time())}
    if since is not None:
        params["from"] = since + 1

    tracks: list[dict] = []
    page, total_pages, expected = 1, 1, 0
    while page <= total_pages:
        payload = api_call({**params, "page": page}, auth)
        block = payload["recenttracks"]
        total_pages = int(block["@attr"]["totalPages"] or 0)
        expected = int(block["@attr"].get("total") or 0)
        items = block.get("track", [])
        if isinstance(items, dict):  # a single result comes back as an object
            items = [items]
        tracks.extend(t for t in map(parse_track, items) if t)
        if total_pages:
            print(f"\r  page {page}/{total_pages} ({len(tracks)} scrobbles)", end="", flush=True)
        page += 1
        time.sleep(REQUEST_INTERVAL)
    if total_pages:
        print()
    if len(tracks) != expected:
        print(f"  warning: Last.fm reports {expected} scrobbles, {len(tracks)} were downloaded", file=sys.stderr)
    return tracks

def update_cache(user: str, auth: dict, refresh: bool) -> list[dict]:
    DATA_DIR.mkdir(exist_ok=True)
    cached = [] if refresh else read_cache()
    since = max((s["uts"] for s in cached), default=None)
    print("Downloading full history..." if since is None else "Downloading new scrobbles...")
    new = fetch_history(user, auth, since)
    return merge_into_cache(cached, new)

def merge_into_cache(cached: list[dict], new: list[dict]) -> list[dict]:
    DATA_DIR.mkdir(exist_ok=True)
    seen = {(s["uts"], s["artist"], s["track"], s["album"]) for s in cached}
    merged = cached + [s for s in new if (s["uts"], s["artist"], s["track"], s["album"]) not in seen]
    merged.sort(key=lambda s: s["uts"])

    tmp = CACHE_FILE.with_suffix(".tmp")
    with tmp.open("w", encoding="utf-8") as fh:
        for s in merged:
            fh.write(json.dumps(s, ensure_ascii=False) + "\n")
    tmp.replace(CACHE_FILE)
    print(f"  {len(merged) - len(cached)} new, {len(merged)} cached in total")
    if merged:
        print(f"  newest scrobble uts: {merged[-1]['uts']} (STOP_AT_UTS for browser_export.js)")
    return merged

def import_file(path: Path) -> list[dict]:
    """Merge a scrobbles.jsonl exported by browser_export.js into the cache."""
    if not path.exists():
        raise SystemExit(f"No such file: {path}")
    with path.open(encoding="utf-8") as fh:
        new = [json.loads(line) for line in fh if line.strip()]
    print(f"Importing {len(new)} scrobbles from {path}")
    return merge_into_cache(read_cache(), new)

# --------------------------------------------------------------------------- analysis

def normalize(text: str) -> str:
    """Case-, accent- and whitespace-insensitive key."""
    text = unicodedata.normalize("NFKD", text)
    text = "".join(c for c in text if not unicodedata.combining(c))
    return re.sub(r"\s+", " ", text).strip().casefold()

# "(feat. X)", "[with X]" or a trailing "feat. X": one scrobbler keeps it, another drops it.
FEAT_RE = re.compile(
    r"\s*[(\[]\s*(?:feat|ft|featuring|with)\b[^)\]]*[)\]]|\s+(?:feat|ft|featuring)\b\.?\s.*$", re.IGNORECASE)

def track_key(track: str) -> str:
    """Title without guest credits, punctuation, case or accents. Versions (Live, Remix, ...) stay apart."""
    text = normalize(track)
    return re.sub(r"[\W_]+", "", FEAT_RE.sub("", text)) or text

def artist_names(artist: str) -> set[str]:
    """The whole name plus each artist in it, so "A" and "A, B" have a name in common."""
    return {normalize(artist)} | {normalize(p) for p in COMBINED_ARTIST_RE.split(artist) if p.strip()}

def is_combined(artist: str, allowlist: set[str]) -> bool:
    return normalize(artist) not in allowlist and len([p for p in COMBINED_ARTIST_RE.split(artist) if p.strip()]) > 1

def identity(s: dict) -> tuple:
    """What the site deletes by. Two rows with the same identity can only be deleted together."""
    return (s["uts"], normalize(s["artist"]), normalize(s["track"]))

def duplicate_row(s: dict, keep: dict, found_by: str) -> dict:
    return {
        **s, "gap_seconds": abs(s["uts"] - keep["uts"]), "keep_uts": keep["uts"], "keep_artist": keep["artist"],
        "keep_track": keep["track"], "identical": identity(s) == identity(keep), "found_by": found_by,
    }

def find_duplicates(scrobbles: list[dict], max_gap: int, allowlist: set[str] = frozenset()) -> list[dict]:
    """Copies of one track within max_gap seconds of the first of them (scrobbles sorted by time).

    One copy of each group stays: a single artist before a combined one, one with an album
    before one without, then the earliest. The others are returned.
    """
    groups: list[list[dict]] = []
    open_groups: dict[str, list[list[dict]]] = defaultdict(list)
    for s in scrobbles:
        key, names = track_key(s["track"]), artist_names(s["artist"])
        recent = [g for g in open_groups[key] if s["uts"] - g[0]["uts"] <= max_gap]
        group = next((g for g in recent if names & artist_names(g[0]["artist"])), None)
        if group is None:
            group = []
            groups.append(group)
            recent.append(group)
        group.append(s)
        open_groups[key] = recent

    duplicates = []
    for group in groups:
        if len(group) > 1:
            keep = min(group, key=lambda s: (is_combined(s["artist"], allowlist), not s["album"], s["uts"]))
            duplicates += [duplicate_row(s, keep, "gap") for s in group if s is not keep]
    return sorted(duplicates, key=lambda d: d["uts"])

# --------------------------------------------------------------------------- Spotify cross-check

def load_spotify(path: Path) -> list[dict]:
    """Music streams of an Extended Streaming History export (zip or unpacked folder), by start time."""
    def documents():
        wanted = re.compile(r"Streaming_History_(?:Audio|Video)_[^/\\]*\.json$")
        if path.is_dir():
            for file in sorted(path.rglob("*.json")):
                if wanted.search(file.name):
                    yield file.read_bytes()
        elif zipfile.is_zipfile(path):
            with zipfile.ZipFile(path) as archive:
                for name in archive.namelist():
                    if wanted.search(name):
                        yield archive.read(name)
        else:
            raise SystemExit(f"Not a zip or a folder: {path}")

    streams = {}
    for document in documents():
        for r in json.loads(document.decode("utf-8")):
            track, artist = r.get("master_metadata_track_name"), r.get("master_metadata_album_artist_name")
            if not track or not artist:  # podcasts, audiobooks, videos that are not music
                continue
            end = int(dt.datetime.strptime(r["ts"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=dt.timezone.utc).timestamp())
            played = r.get("ms_played", 0) // 1000  # `ts` is when the stream ended
            streams[(end, played, artist, track)] = {
                "start": end - played, "end": end, "played": played, "artist": artist, "track": track}
    if not streams:
        raise SystemExit(f"No Streaming_History_Audio_*.json with music in {path} "
                         "(it has to be the Extended streaming history, not only 'Account data').")
    return sorted(streams.values(), key=lambda s: s["start"])

def match_spotify(scrobbles: list[dict], streams: list[dict], allowlist: set[str]) -> dict[int, int]:
    """Pair scrobbles with streams one to one: {scrobble index: stream index}.

    Closest start time first; of two copies the one with a single artist wins. What is left
    without a stream is an extra copy, or was played somewhere else.
    """
    times: dict[str, list[tuple[int, int]]] = defaultdict(list)
    for i, s in enumerate(scrobbles):
        times[track_key(s["track"])].append((s["uts"], i))
    names = {a: artist_names(a) for a in {s["artist"] for s in scrobbles} | {s["artist"] for s in streams}}
    penalty = {a: 30 if is_combined(a, allowlist) else 0 for a in {s["artist"] for s in scrobbles}}
    of_scrobble: dict[int, int] = {}
    taken: set[int] = set()
    # Fourth: any copy inside a stream nobody claimed, so no real play loses its only scrobble.
    # Last: short streams. Last.fm should not have counted them, but if it did, the scrobble is real.
    for min_played, tolerance, anywhere in ((30, 10, False), (30, 30, False), (30, 120, False), (30, 10, True), (0, 10, False)):
        pairs = []
        for j, stream in enumerate(streams):
            if j in taken or stream["played"] < min_played:
                continue
            rows = times.get(track_key(stream["track"]), [])
            for uts, i in rows[bisect.bisect_left(rows, (stream["start"] - tolerance, -1)):]:
                if uts > (stream["end"] if anywhere else stream["start"]) + tolerance:
                    break
                artist = scrobbles[i]["artist"]
                if i not in of_scrobble and names[artist] & names[stream["artist"]]:
                    pairs.append((abs(uts - stream["start"]) + penalty[artist], j, i))
        for _, j, i in sorted(pairs):
            if j not in taken and i not in of_scrobble:
                of_scrobble[i] = j
                taken.add(j)
    return of_scrobble

def find_duplicates_spotify(scrobbles: list[dict], streams: list[dict], matched: dict[int, int],
                            max_gap: int, allowlist: set[str]) -> tuple[list[dict], list[dict]]:
    """(duplicates, plays Spotify does not know).

    A scrobble without its own stream is a duplicate only if the play it copies stays: the
    scrobble of the stream it falls into, or one within max_gap seconds. Anything else is left
    alone (SoundCloud, YouTube, a time the export does not cover) and gets the plain gap rule.
    """
    kept: dict[str, list[tuple[int, int, int]]] = defaultdict(list)  # stream start, end, scrobble index
    for i, j in matched.items():
        kept[track_key(scrobbles[i]["track"])].append((streams[j]["start"], streams[j]["end"], i))
    longest = {}
    for key, rows in kept.items():
        rows.sort()
        longest[key] = max(end - start for start, end, _ in rows)

    slack = 10  # seconds: scrobblers and Spotify disagree a little about when a play starts
    duplicates, others = [], []
    for i, s in enumerate(scrobbles):
        if i in matched:
            continue
        key, names, best = track_key(s["track"]), artist_names(s["artist"]), None
        rows = kept.get(key, [])
        reach = longest.get(key, 0) + slack + max_gap + 120
        for start, end, k in rows[bisect.bisect_left(rows, (s["uts"] - reach, 0, 0)):]:
            if start > s["uts"] + max_gap + 120:
                break
            keep = scrobbles[k]
            gap = abs(keep["uts"] - s["uts"])
            if not (start - slack <= s["uts"] <= end + slack or gap <= max_gap):
                continue
            if names & artist_names(keep["artist"]) and (best is None or gap < best[0]):
                best = (gap, keep)
        if best:
            duplicates.append(duplicate_row(s, best[1], "spotify"))
        else:
            others.append(s)
    duplicates += find_duplicates(others, max_gap, allowlist)
    first, last = streams[0]["start"], streams[-1]["end"]
    unknown = [s for s in others if first <= s["uts"] <= last]
    return sorted(duplicates, key=lambda d: d["uts"]), unknown

def spotify_artists(scrobbles: list[dict], streams: list[dict], matched: dict[int, int]) -> dict[str, str]:
    """For every artist name on Last.fm, the main artist Spotify credits those plays to."""
    votes: dict[str, Counter] = defaultdict(Counter)
    for i, j in matched.items():
        votes[scrobbles[i]["artist"]][streams[j]["artist"]] += 1
    return {name: c.most_common(1)[0][0] for name, c in votes.items()}

# --------------------------------------------------------------------------- names

def find_combined_artists(scrobbles: list[dict], allowlist: set[str],
                          known_main: dict[str, str] | None = None) -> list[dict]:
    """Names that look like several artists. `known_main` (from Spotify) settles the ones it knows:
    a band whose real name only looks combined is dropped, the others get their real main artist."""
    counts = Counter(s["artist"] for s in scrobbles)
    known = {normalize(a) for a in counts}
    rows = []
    for artist, plays in counts.items():
        if normalize(artist) in allowlist:
            continue
        parts = [p for p in COMBINED_ARTIST_RE.split(artist) if p.strip()]
        if len(parts) < 2:
            continue
        main = parts[0].strip()
        spotify = (known_main or {}).get(artist)
        if spotify and normalize(spotify) == normalize(artist):
            continue
        if spotify:
            main = spotify
        rows.append(
            {
                "artist": artist,
                "scrobbles": plays,
                "suggested_main_artist": main,
                "main_artist_exists_separately": normalize(main) in known,
                "confirmed_by_spotify": bool(spotify),
            }
        )
    return sorted(rows, key=lambda r: -r["scrobbles"])

def find_variants(scrobbles: list[dict], field: str) -> list[dict]:
    """Groups of names that differ only in case, accents or spacing."""
    groups: dict[tuple, Counter] = defaultdict(Counter)
    for s in scrobbles:
        key = (normalize(s["artist"]), normalize(s[field])) if field == "track" else (normalize(s[field]),)
        label = f"{s['artist']} - {s['track']}" if field == "track" else s[field]
        groups[key][label] += 1
    rows = []
    for variants in groups.values():
        if len(variants) < 2:
            continue
        (canonical, _), *others = variants.most_common()
        for name, plays in others:
            rows.append({"variant": name, "scrobbles": plays, "most_common_form": canonical})
    return sorted(rows, key=lambda r: -r["scrobbles"])

def write_csv(name: str, rows: list[dict]) -> Path:
    REPORTS_DIR.mkdir(exist_ok=True)
    path = REPORTS_DIR / name
    with path.open("w", newline="", encoding="utf-8-sig") as fh:  # BOM so Excel reads UTF-8
        if rows:
            writer = csv.DictWriter(fh, fieldnames=list(rows[0]))
            writer.writeheader()
            writer.writerows(rows)
    return path

def utc(uts: int) -> str:
    return time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime(uts))

def report(scrobbles: list[dict], duplicates: list[dict], unknown: list[dict] | None,
           combined: list[dict], max_gap: int, top: int) -> None:
    artist_variants = find_variants(scrobbles, "artist")
    track_variants = find_variants(scrobbles, "track")

    files = [
        write_csv("duplicates.csv", [{"date_utc": utc(d["uts"]), **d} for d in duplicates]),
        write_csv("combined_artists.csv", combined),
        write_csv("artist_variants.csv", artist_variants),
        write_csv("track_variants.csv", track_variants),
    ]

    if unknown is not None:
        plays = Counter((s["artist"], s["track"]) for s in unknown)
        files.append(write_csv("not_on_spotify.csv", [
            {"artist": a, "track": t, "scrobbles": n} for (a, t), n in plays.most_common()]))

    total = len(scrobbles)
    combined_plays = sum(r["scrobbles"] for r in combined)
    pct = lambda n: f"{100 * n / total:.1f}%" if total else "0%"

    print(f"\n=== Summary ({total} scrobbles, {len({s['artist'] for s in scrobbles})} artists) ===")
    how = f"same track again within {max_gap}s"
    if unknown is not None:
        how = f"extra copies of a Spotify play, or {how}"
    print(f"Duplicates ({how}): {len(duplicates)}  ({pct(len(duplicates))})")
    print(f"  left without them: {total - len(duplicates)}")
    if unknown is not None:
        print(f"Not in the Spotify export (kept; SoundCloud, YouTube, ...): {len(unknown)}")
    print(f"Combined artists, not counting duplicates: {len(combined)} names, {combined_plays} scrobbles")
    print(f"Artist spelling variants: {len(artist_variants)} names, "
          f"{sum(r['scrobbles'] for r in artist_variants)} scrobbles")
    print(f"Track spelling variants: {len(track_variants)} names, "
          f"{sum(r['scrobbles'] for r in track_variants)} scrobbles")

    if combined:
        print(f"\nTop combined artists:")
        for r in combined[:top]:
            print(f"  {r['scrobbles']:>6}  {r['artist']}  ->  {r['suggested_main_artist']}")
    if duplicates:
        per_track = Counter(f"{d['artist']} - {d['track']}" for d in duplicates)
        print(f"\nTracks with the most duplicates:")
        for name, n in per_track.most_common(top):
            print(f"  {n:>6}  {name}")

    print("\nFull lists:")
    for f in files:
        print(f"  {f.relative_to(ROOT)}")
    print("\nFalse positives (e.g. 'Simon & Garfunkel') go into artist_allowlist.txt.")

# --------------------------------------------------------------------------- cleanup plan

PLAN_FILE = REPORTS_DIR / "plan.json"
PLAN_CATEGORIES = ("duplicates", "artist-variants", "track-variants", "combined")

def most_common_forms(scrobbles: list[dict], key, field: str) -> dict:
    """For each group (by `key`) map every raw spelling of `field` to the group's most common one."""
    groups: dict[tuple, Counter] = defaultdict(Counter)
    for s in scrobbles:
        groups[key(s)][s[field]] += 1
    return {k: c.most_common(1)[0][0] for k, c in groups.items() if len(c) > 1}

def build_plan(scrobbles: list[dict], categories: set[str], duplicates: list[dict], combined: list[dict]) -> list[dict]:
    """Per-scrobble operations for browser_cleanup.js: delete duplicates, edit names.

    Every delete names the copy that stays ("keep"), and the script checks it is there first.
    Duplicates are never edited, whether or not they are being deleted by this plan.
    """
    ident = lambda s: (s["uts"], s["artist"], s["track"])
    ops: dict[tuple, dict] = {}
    copies = Counter(identity(s) for s in scrobbles)
    extra = {ident(d) for d in duplicates}

    if "duplicates" in categories:
        for d in duplicates:
            ops[ident(d)] = {
                "op": "delete", "uts": d["uts"], "artist": d["artist"], "track": d["track"], "album": d["album"],
                # The site deletes by second + artist + track: identical rows would all go at once.
                "same_timestamp": copies[identity(d)] > 1,
                "keep": {"uts": d["keep_uts"], "artist": d["keep_artist"], "track": d["keep_track"]},
                "reason": f"duplicate, {d['gap_seconds']}s from the copy that stays",
            }
    scrobbles = [s for s in scrobbles if ident(s) not in extra]

    def add_edit(s: dict, field: str, value: str, reason: str) -> None:
        if value == s[field]:
            return
        op = ops.setdefault(ident(s), {  # never a delete: duplicates were taken out above
            "op": "edit", "uts": s["uts"], "artist": s["artist"], "track": s["track"],
            "album": s["album"], "set": {}, "reason": "",
        })
        op["set"].setdefault(field, value)
        op["reason"] = "; ".join(filter(None, [op["reason"], reason]))

    if "combined" in categories:
        # Only names that are surely several artists: Spotify says so, or the first one also exists alone.
        mains = {r["artist"]: r["suggested_main_artist"] for r in combined
                 if r["confirmed_by_spotify"] or r["main_artist_exists_separately"]}
        for s in scrobbles:
            if s["artist"] in mains:
                add_edit(s, "artist", mains[s["artist"]], f"combined artist -> {mains[s['artist']]}")
    if "artist-variants" in categories:
        canon = most_common_forms(scrobbles, lambda s: normalize(s["artist"]), "artist")
        for s in scrobbles:
            target = canon.get(normalize(s["artist"]))
            if target:
                add_edit(s, "artist", target, "artist spelling variant")
    if "track-variants" in categories:
        canon = most_common_forms(scrobbles, lambda s: (normalize(s["artist"]), normalize(s["track"])), "track")
        for s in scrobbles:
            target = canon.get((normalize(s["artist"]), normalize(s["track"])))
            if target:
                add_edit(s, "track", target, "track spelling variant")

    return sorted(ops.values(), key=lambda o: -o["uts"])

def write_plan(ops: list[dict]) -> None:
    REPORTS_DIR.mkdir(exist_ok=True)
    PLAN_FILE.write_text(json.dumps(ops, ensure_ascii=False, indent=1), encoding="utf-8")
    deletes = sum(o["op"] == "delete" for o in ops)
    same = sum(o.get("same_timestamp", False) for o in ops)
    print(f"\nPlan: {deletes} deletes ({same} identical to the copy that stays, skipped by default), "
          f"{len(ops) - deletes} edits -> {PLAN_FILE.relative_to(ROOT)}")
    print("Review it, then load it in browser_cleanup.js (dry run first).")

# --------------------------------------------------------------------------- main

def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--refresh", action="store_true", help="re-download the whole history")
    parser.add_argument("--offline", action="store_true", help="use the local cache only")
    parser.add_argument("--import", dest="import_path", type=Path, metavar="FILE",
                        help="merge a scrobbles.jsonl from browser_export.js into the cache, then analyze")
    parser.add_argument("--gap", type=int, default=60,
                        help="max seconds between two plays of a track to count as duplicate (default 60)")
    parser.add_argument("--spotify", type=Path, metavar="FILE",
                        help="my_spotify_data.zip (Extended streaming history) or its folder: find duplicates by "
                             "comparing with what Spotify really played")
    parser.add_argument("--top", type=int, default=15, help="rows to print per list (default 15)")
    parser.add_argument("--plan", metavar="CATEGORIES",
                        help="also write reports/plan.json for browser_cleanup.js; comma-separated from "
                             f"{','.join(PLAN_CATEGORIES)} (combined is a heuristic: review it)")
    args = parser.parse_args()
    for stream in (sys.stdout, sys.stderr):  # a console that lacks a letter of some title must not stop the run
        stream.reconfigure(errors="replace")
    plan_categories = set()
    if args.plan:
        plan_categories = {c.strip() for c in args.plan.split(",") if c.strip()}
        unknown = plan_categories - set(PLAN_CATEGORIES)
        if unknown:
            parser.error(f"unknown --plan categories: {', '.join(sorted(unknown))}")

    load_env(ROOT / ".env")
    if args.import_path:
        scrobbles = import_file(args.import_path)
    elif args.offline:
        scrobbles = read_cache()
        if not scrobbles:
            raise SystemExit(f"No cache at {CACHE_FILE}, run without --offline first.")
    else:
        user = os.environ.get("LASTFM_USER") or os.environ.get("LASTFM_USERNAME")
        auth = {
            "api_key": os.environ.get("LASTFM_API_KEY"),
            "api_secret": os.environ.get("LASTFM_API_SECRET"),
            "session_key": os.environ.get("LASTFM_SESSION_KEY"),
        }
        if not user or not auth["api_key"]:
            raise SystemExit("Set LASTFM_USER and LASTFM_API_KEY in .env (see .env.example).")
        if not (auth["api_secret"] and auth["session_key"]):
            print("No LASTFM_API_SECRET/LASTFM_SESSION_KEY: unsigned calls, a private profile will fail.")
        scrobbles = update_cache(user, auth, args.refresh)

    allowlist = load_allowlist(ALLOWLIST_FILE)
    matched, unknown, known_main = {}, None, None
    if args.spotify:
        print(f"Comparing with {args.spotify.name}...")
        streams = load_spotify(args.spotify)
        matched = match_spotify(scrobbles, streams, allowlist)
        duplicates, unknown = find_duplicates_spotify(scrobbles, streams, matched, args.gap, allowlist)
        known_main = spotify_artists(scrobbles, streams, matched)
        print(f"  {len(streams)} streams ({utc(streams[0]['start'])[:10]} to {utc(streams[-1]['end'])[:10]}), "
              f"{sum(s['played'] >= 30 for s in streams)} of 30 s or more; {len(matched)} scrobbles match one")
    else:
        duplicates = find_duplicates(scrobbles, args.gap, allowlist)
    extra = Counter((d["uts"], d["artist"], d["track"]) for d in duplicates)
    remaining = []
    for s in scrobbles:
        if extra[(s["uts"], s["artist"], s["track"])] > 0:
            extra[(s["uts"], s["artist"], s["track"])] -= 1
        else:
            remaining.append(s)
    combined = find_combined_artists(remaining, allowlist, known_main)
    report(scrobbles, duplicates, unknown, combined, args.gap, args.top)
    if plan_categories:
        write_plan(build_plan(scrobbles, plan_categories, duplicates, combined))

if __name__ == "__main__":
    main()
