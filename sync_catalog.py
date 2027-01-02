#!/usr/bin/env python3
"""
GitStore catalog sync
=====================
Builds the static catalog that the storefront reads. Standard library only.

Output (under ./data):
  index.json                      light metadata for instant client-side search
  apps/<owner>__<repo>.json       full detail, fetched only when an app is opened
  state.json                      ETags / last-checked dates (keeps API usage low)
  skip.json                       repos recently found to have no installable files

Modes:
  fresh   every ~2h: search for recently pushed repos, add/update them
  daily   once a day: wider search + rotate through existing apps to refresh them

Examples:
  python sync_catalog.py --mode fresh
  python sync_catalog.py --mode daily
  python sync_catalog.py --no-discover --repo localsend/localsend
  python sync_catalog.py --rebuild-index        # no network
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

API = "https://api.github.com"
RAW = "https://raw.githubusercontent.com"

ROOT = Path(__file__).resolve().parent
DATA_DIR = ROOT / "data"
APPS_DIR = DATA_DIR / "apps"
INDEX_PATH = DATA_DIR / "index.json"
STATE_PATH = DATA_DIR / "state.json"
SKIP_PATH = DATA_DIR / "skip.json"
SEEDS_PATH = ROOT / "seeds.txt"
BLOCKLIST_PATH = ROOT / "blocklist.json"

SCHEMA = 1
DEFAULT_MIN_STARS = 25       # auto-discovered repos need at least this many stars (curated seeds bypass it)
DEFAULT_MAX_TOTAL = 3000     # stop auto-adding apps once the catalog is this big
RELEASES_FETCHED = 10        # releases read per repo (one API call)
INDEX_VERSIONS = 3           # versions kept per app in index.json
MAX_ASSETS_PER_VERSION = 14  # in index.json
RELEASE_RECHECK_DAYS = 3     # re-read releases this often even if pushed_at is unchanged
DEMAND_MAX_NEW = 20          # apps added per run because visitors searched for them
SKIP_DAYS = 14               # do not re-check repos that had no installable files
MAX_RATE_WAIT = 120          # longest rate-limit sleep we accept (seconds)
NOTES_LIMIT = 2000           # release-note characters kept per release

CATEGORIES = [
    {"id": "utilities", "name": "Utilities & System"},
    {"id": "privacy", "name": "Privacy & Security"},
    {"id": "media", "name": "Media & Audio"},
    {"id": "productivity", "name": "Productivity & Notes"},
    {"id": "internet", "name": "Internet & Networking"},
    {"id": "developer", "name": "Developer Tools"},
    {"id": "games", "name": "Games & Emulators"},
    {"id": "customization", "name": "Customization"},
    {"id": "education", "name": "Education & Reading"},
    {"id": "ai", "name": "AI & Automation"},
]

# Keywords are matched as whole words against topics (weight 3), name (2) and description (1).
CATEGORY_KEYWORDS = {
    "utilities": ["utility", "utilities", "tool", "tools", "file manager", "file explorer", "system", "cleaner",
                  "backup", "sync", "clipboard", "monitor", "battery", "storage", "calculator", "qr", "scanner",
                  "compress", "archive", "unzip", "flashlight", "disk", "benchmark", "device info", "launcher"],
    "privacy": ["privacy", "security", "vpn", "password", "password manager", "encryption", "encrypted", "2fa",
                "otp", "authenticator", "tor", "firewall", "anonymous", "secure", "e2ee", "pgp", "gpg", "adblock",
                "ad blocker", "tracker", "keepass", "vault"],
    "media": ["music", "audio", "video", "player", "podcast", "media", "streaming", "youtube", "photo", "gallery",
              "image", "camera", "recorder", "radio", "mp3", "ffmpeg", "subtitle", "movie", "anime", "screen recorder"],
    "productivity": ["notes", "note taking", "note-taking", "todo", "task", "tasks", "calendar", "office", "markdown",
                     "pdf", "document", "documents", "productivity", "reminder", "planner", "journal", "organizer",
                     "kanban", "notebook", "spreadsheet", "time tracker", "habit"],
    "internet": ["browser", "web", "download", "downloader", "torrent", "chat", "messenger", "messaging", "matrix",
                 "mastodon", "fediverse", "social", "email", "mail", "rss", "network", "networking", "dns", "proxy",
                 "ssh", "ftp", "wifi", "p2p", "file sharing", "irc", "xmpp", "telegram", "twitter", "reddit", "lemmy"],
    "developer": ["developer", "development", "programming", "code", "ide", "git", "github", "terminal", "cli",
                  "debug", "debugger", "api", "compiler", "sdk", "devops", "docker", "adb", "regex", "json",
                  "database", "sql", "text editor", "code editor", "hex"],
    "games": ["game", "games", "gaming", "emulator", "emulation", "retro", "console", "minecraft", "steam", "chess",
              "puzzle", "roguelike", "arcade", "nintendo", "playstation", "gba", "snes"],
    "customization": ["theme", "themes", "icon pack", "icons", "wallpaper", "customization", "customisation",
                      "widgets", "keyboard", "font", "fonts", "lockscreen", "tweak", "tweaks", "xposed", "magisk",
                      "dark mode", "skin"],
    "education": ["education", "learning", "learn", "book", "books", "ebook", "reader", "dictionary", "flashcard",
                  "anki", "study", "school", "course", "quiz", "reference", "wikipedia", "library", "comics",
                  "manga", "epub", "reading", "news"],
    "ai": ["ai", "artificial intelligence", "llm", "gpt", "chatgpt", "machine learning", "ml", "assistant",
           "automation", "automate", "tasker", "workflow", "agent", "openai", "ollama", "stable diffusion", "neural",
           "ocr", "speech recognition", "whisper", "bot", "scripting"],
}
CATEGORY_RX = {
    cid: re.compile(r"\b(?:" + "|".join(re.escape(k) for k in sorted(kws, key=len, reverse=True)) + r")\b")
    for cid, kws in CATEGORY_KEYWORDS.items()
}

PLATFORM_EXT = {
    ".apk": "android", ".aab": "android",
    ".exe": "windows", ".msi": "windows",
    ".dmg": "macos", ".pkg": "macos",
    ".appimage": "linux", ".deb": "linux", ".rpm": "linux",
}

DEFAULT_QUERIES = [
    "topic:android-app", "topic:android", "topic:apk", "topic:fdroid",
    "topic:windows-app", "topic:windows", "topic:electron-app", "topic:tauri-app",
    "topic:macos-app", "topic:macos",
    "topic:appimage", "topic:linux-app", "topic:linux-desktop",
]

# Repos carrying these topics are lists/tutorials/templates, not installable apps.
NON_APP_TOPICS = {"awesome", "awesome-list", "list", "tutorial", "tutorials", "boilerplate", "template",
                  "sample", "samples", "cheatsheet", "interview-questions", "roadmap", "leetcode", "awesome-android"}

BADGE_HINTS = ("shields.io", "badge", "badgen", "travis-ci", "circleci", "codecov", "coveralls", "/workflows/",
               "opencollective", "buymeacoffee", "ko-fi", "liberapay", "weblate", "get-it-on", "google-play",
               "play.google.com", "apps.apple.com", "visitor", "hits.", "star-history", "contrib.rocks",
               "sponsors", "discord.com/api", "img.youtube", "flathub.org/assets", "f-droid.org/badge")


class BudgetExceeded(Exception):
    pass


class RateLimited(Exception):
    pass


def log(*parts) -> None:
    print(*parts, flush=True)


# --------------------------------------------------------------------------- time / io helpers

def utcnow() -> dt.datetime:
    return dt.datetime.now(dt.timezone.utc)


def today() -> str:
    return utcnow().strftime("%Y-%m-%d")


def days_since(date_str: str | None) -> int:
    if not date_str:
        return 10 ** 6
    try:
        d = dt.datetime.strptime(date_str[:10], "%Y-%m-%d").replace(tzinfo=dt.timezone.utc)
    except ValueError:
        return 10 ** 6
    return (utcnow() - d).days


def dumps(obj) -> str:
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"), sort_keys=True) + "\n"


def load_json(path: Path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default


def write_if_changed(path: Path, text: str) -> bool:
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists():
        try:
            if path.read_text(encoding="utf-8") == text:
                return False
        except OSError:
            pass
    with open(path, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(text)
    return True


def normalize_repo_ref(s: str) -> str | None:
    m = re.match(r"^(?:https?://github\.com/)?([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+?)(?:\.git)?(?:/.*)?$", s.strip())
    return f"{m.group(1)}/{m.group(2)}" if m else None


def read_list(path: Path) -> list[str]:
    out: list[str] = []
    if not path.exists():
        return out
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.split("#", 1)[0].strip()
        ref = normalize_repo_ref(line) if line else None
        if ref:
            out.append(ref)
    return out


def slug_of(full_name: str) -> str:
    return full_name.replace("/", "__")


def record_path(full_name: str) -> Path:
    return APPS_DIR / f"{slug_of(full_name)}.json"


# --------------------------------------------------------------------------- GitHub client

class GitHub:
    def __init__(self, token: str, max_calls: int):
        self.token = token
        self.max_calls = max_calls
        self.calls = 0
        self.remaining: int | None = None
        self.reset: int | None = None

    def _track(self, headers) -> None:
        if headers is None:
            return
        rem = headers.get("X-RateLimit-Remaining")
        rst = headers.get("X-RateLimit-Reset")
        if rem is not None and rem.isdigit():
            self.remaining = int(rem)
        if rst is not None and rst.isdigit():
            self.reset = int(rst)

    def _wait_for_reset(self) -> int:
        return max(1, (self.reset or int(time.time()) + 60) - int(time.time()) + 2)

    def _limit_wait(self, headers) -> int | None:
        retry = headers.get("Retry-After") if headers else None
        if retry and retry.isdigit():
            return int(retry) + 1
        if headers and headers.get("X-RateLimit-Remaining") == "0":
            return self._wait_for_reset()
        return None

    def request(self, path: str, params: dict | None = None, etag: str | None = None):
        """Return (status, parsed_json_or_None, headers). Raises BudgetExceeded / RateLimited."""
        url = path if path.startswith("http") else API + path
        if params:
            url += "?" + urllib.parse.urlencode(params)
        headers = {
            "Accept": "application/vnd.github+json",
            "User-Agent": "gitstore-sync",
            "X-GitHub-Api-Version": "2022-11-28",
        }
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        if etag:
            headers["If-None-Match"] = etag
        attempt = 0
        while True:
            if self.calls >= self.max_calls:
                raise BudgetExceeded(f"call budget of {self.max_calls} reached")
            if self.remaining is not None and self.remaining <= 1:
                wait = self._wait_for_reset()
                if wait > MAX_RATE_WAIT:
                    raise RateLimited(f"rate limit exhausted, resets in {wait}s")
                log(f"  near rate limit, sleeping {wait}s")
                time.sleep(wait)
                self.remaining = None
            self.calls += 1
            try:
                req = urllib.request.Request(url, headers=headers)
                with urllib.request.urlopen(req, timeout=30) as resp:
                    self._track(resp.headers)
                    raw = resp.read()
                    return resp.status, (json.loads(raw) if raw else None), resp.headers
            except urllib.error.HTTPError as err:
                self._track(err.headers)
                code = err.code
                if code == 304:
                    return 304, None, err.headers
                if code in (403, 429):
                    wait = self._limit_wait(err.headers)
                    if wait is not None:
                        if wait > MAX_RATE_WAIT or attempt >= 2:
                            raise RateLimited(f"rate limited (HTTP {code}), retry in {wait}s")
                        log(f"  rate limited, sleeping {wait}s")
                        time.sleep(wait)
                        attempt += 1
                        continue
                    return code, None, err.headers
                if code >= 500 and attempt < 2:
                    attempt += 1
                    time.sleep(2 ** attempt)
                    continue
                return code, None, err.headers
            except (urllib.error.URLError, TimeoutError, OSError) as err:
                if attempt < 2:
                    attempt += 1
                    time.sleep(2 ** attempt)
                    continue
                log(f"  network error for {url}: {err}")
                return 0, None, None


def fetch_text(url: str, limit: int = 400_000) -> str | None:
    """Fetch a raw file. raw.githubusercontent.com does not count against the API limit."""
    req = urllib.request.Request(url, headers={"User-Agent": "gitstore-sync"})
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            return resp.read(limit).decode("utf-8", "replace")
    except Exception:  # noqa: BLE001 - best effort, README is optional
        return None


# --------------------------------------------------------------------------- classification

def classify_platform(name: str) -> str | None:
    n = name.lower()
    for ext, plat in PLATFORM_EXT.items():
        if n.endswith(ext):
            return plat
    return None


def detect_arch(name: str) -> str:
    n = name.lower()
    if re.search(r"arm[-_.]?64|aarch64|apple[-_ ]?silicon", n):
        return "arm64"
    if re.search(r"armeabi|armv7|armhf|arm32|(?<![a-z])arm(?![a-z0-9])", n):
        return "armv7"
    if re.search(r"x86[_-]64|x64|amd64|win64|intel", n):
        return "x64"
    if re.search(r"x86|i[3-6]86|win32|ia32", n):
        return "x86"
    return "universal"


def classify_category(name: str, text: str, topics: list[str]) -> str:
    fields = [
        (" ".join(topics).replace("-", " ").lower(), 3),
        (re.sub(r"[-_.]+", " ", name).lower(), 2),
        ((text or "").lower(), 1),
    ]
    best, best_score = "utilities", 0
    for cid, rx in CATEGORY_RX.items():
        score = sum(w * len(set(rx.findall(t))) for t, w in fields)
        if score > best_score:
            best, best_score = cid, score
    return best


def pretty_name(repo_name: str) -> str:
    if re.search(r"[-_.]", repo_name) and repo_name == repo_name.lower():
        return " ".join(w.capitalize() for w in re.split(r"[-_.]+", repo_name) if w)
    return repo_name


EMOJI_RX = re.compile("[\U0001F000-\U0001FAFF\u2600-\u27BF\u2B00-\u2BFF\uFE0F\u200D]")


def clean_text(s: str | None) -> str:
    if not s:
        return ""
    s = re.sub(r"(?m)^\s*\[[^\]]+\]:\s*\S+.*$", " ", s)          # [ref]: https://...  link definitions
    s = re.sub(r"!\[[^\]]*\]\([^)]*\)|!\[[^\]]*\]\[[^\]]*\]", " ", s)
    s = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", s)
    s = re.sub(r"\[([^\]]+)\]\[[^\]]*\]", r"\1", s)                 # [text][ref]
    s = re.sub(r"<[^>]+>", " ", s)
    s = re.sub(r":[a-z][a-z0-9_+-]*:", " ", s)
    s = EMOJI_RX.sub("", s)
    s = re.sub(r"(?<!\w)__([^_\n]+)__(?!\w)", r"\1", s)            # __bold__
    s = re.sub(r"[`*~]+", "", s)
    s = re.sub(r"^#+\s*", "", s)
    return re.sub(r"\s+", " ", s).strip()


def first_sentence(text: str) -> str:
    if not text:
        return ""
    m = re.match(r"(.{20,200}?[.!?])(\s|$)", text)
    return (m.group(1) if m else text[:160]).strip()


def make_pitch(description: str | None, overview: str, name: str) -> str:
    text = clean_text(description)
    if len(text) < 12:
        text = first_sentence(overview) or text
    if not text:
        return f"{name} - open-source app from GitHub"
    words = text.split(" ")
    if len(words) > 12:
        text = " ".join(words[:12]).rstrip(" ,;:-.") + "\u2026"
    return text


def readme_overview(md: str | None) -> str:
    if not md:
        return ""
    md = re.sub(r"<!--.*?-->", "", md, flags=re.S)
    md = re.sub(r"```.*?```", "", md, flags=re.S)
    skip_starts = ("#", "|", "-", "*", "+", "=", ">", "[![", "![", "<img", "<p align", "<div", "<a ", "<br", "---")
    picked: list[str] = []
    for para in re.split(r"\n\s*\n", md):
        para = "\n".join(ln for ln in para.splitlines() if ln.count("|") < 2).strip()  # drop nav rows
        if not para or para.startswith(skip_starts):
            continue
        text = clean_text(para)
        if len(text) < 50 or text.count("http") >= 2:
            continue
        picked.append(text)
        if sum(len(p) for p in picked) > 420 or len(picked) >= 2:
            break
    return " ".join(picked)[:600].rstrip()


# --------------------------------------------------------------------------- icons / screenshots

def raw_url(owner: str, repo: str, branch: str, path: str) -> str:
    return f"{RAW}/{owner}/{repo}/{urllib.parse.quote(branch)}/{urllib.parse.quote(path)}"


ICON_PATTERNS = [
    re.compile(r"^fastlane/metadata/android/en-US/images/icon\.(png|jpe?g|webp)$", re.I),
    re.compile(r"^fastlane/metadata/android/[^/]+/images/icon\.(png|jpe?g|webp)$", re.I),
    re.compile(r"^metadata/[^/]+/images/icon\.(png|jpe?g|webp)$", re.I),
    re.compile(r"^(?:app[_-]?)?(?:icon|logo)\.(png|webp|jpe?g)$", re.I),
    re.compile(r"^(?:assets|images|img|static|docs|art|media|resources|res|branding)/(?:app[_-]?)?(?:icon|logo)\.(png|webp|jpe?g)$", re.I),
    re.compile(r"^.*/src/main/res/(?:mipmap|drawable)-xxxhdpi/ic_launcher(?:_round)?\.(png|webp)$", re.I),
    re.compile(r"^.*/src/main/res/(?:mipmap|drawable)-xxhdpi/ic_launcher(?:_round)?\.(png|webp)$", re.I),
]


def find_icon(files: list[str], owner: str, repo: str, branch: str, avatar: str) -> str:
    for rx in ICON_PATTERNS:
        hits = sorted((p for p in files if rx.match(p)), key=len)
        if hits:
            return raw_url(owner, repo, branch, hits[0])
    return avatar


SHOT_RX = re.compile(
    r"^(?:fastlane/)?metadata/(?:android/)?([^/]+)/images/(?:phoneScreenshots|sevenInchScreenshots|tenInchScreenshots)/[^/]+\.(?:png|jpe?g|webp)$",
    re.I)
IMG_RX = re.compile(r"!\[[^\]]*\]\(\s*<?([^)\s>]+)|<img[^>]+?src\s*=\s*[\"']([^\"']+)[\"']", re.I)


def natural_key(s: str):
    return [int(t) if t.isdigit() else t.lower() for t in re.split(r"(\d+)", s)]


def absolutize(url: str, owner: str, repo: str, branch: str) -> str | None:
    url = url.strip()
    if url.startswith("//"):
        url = "https:" + url
    if url.startswith("http://"):
        url = "https://" + url[7:]
    if url.startswith("https://"):
        m = re.match(r"https://github\.com/([^/]+)/([^/]+)/(?:blob|raw)/([^?#]+)", url)
        if m:
            return f"{RAW}/{m.group(1)}/{m.group(2)}/{m.group(3)}"
        return url
    if re.match(r"^[a-z][a-z0-9+.-]*:", url, re.I):
        return None
    path = url.lstrip("/") if url.startswith("/") else re.sub(r"^(\./)+", "", url)
    if path.startswith("../"):
        return None
    return raw_url(owner, repo, branch, path.split("?")[0].split("#")[0])


def looks_like_screenshot(url: str) -> bool:
    low = url.lower()
    if any(h in low for h in BADGE_HINTS):
        return False
    parsed = urllib.parse.urlparse(url)
    filename = parsed.path.rsplit("/", 1)[-1].lower()
    if re.search(r"logo|icon|badge|banner|sponsor|donat|button", filename):
        return False
    if filename.endswith((".png", ".jpg", ".jpeg", ".webp", ".gif")):
        return True
    return "/user-attachments/assets/" in url or parsed.netloc == "user-images.githubusercontent.com"


def find_screenshots(files: list[str], readme: str | None, owner: str, repo: str, branch: str, limit: int = 8) -> list[str]:
    hits = [(SHOT_RX.match(p), p) for p in files]
    hits = [(m.group(1), p) for m, p in hits if m]
    if hits:
        hits.sort(key=lambda t: (0 if t[0].lower() == "en-us" else 1, t[0], natural_key(t[1])))
        locale = hits[0][0]
        return [raw_url(owner, repo, branch, p) for loc, p in hits if loc == locale][:limit]
    shots: list[str] = []
    for m in IMG_RX.finditer(readme or ""):
        url = absolutize(m.group(1) or m.group(2) or "", owner, repo, branch)
        if url and looks_like_screenshot(url) and url not in shots:
            shots.append(url)
        if len(shots) >= limit:
            break
    return shots


# --------------------------------------------------------------------------- releases

def summarize_assets(raw_assets: list[dict]) -> list[dict]:
    by_name = {a["name"].lower(): a["browser_download_url"] for a in raw_assets}
    out = []
    for a in raw_assets:
        plat = classify_platform(a["name"])
        if not plat:
            continue
        item = {
            "name": a["name"], "size": a.get("size", 0), "platform": plat, "arch": detect_arch(a["name"]),
            "downloads": a.get("download_count", 0), "url": a["browser_download_url"],
        }
        digest = a.get("digest") or ""
        if digest.startswith("sha256:"):
            item["sha256"] = digest[7:]
        for suffix in (".sha256", ".sha256sum"):
            side = by_name.get(a["name"].lower() + suffix)
            if side:
                item["sha256_url"] = side
                break
        out.append(item)
    return out


def summarize_releases(raw: list[dict]) -> list[dict]:
    out = []
    for rel in raw:
        if rel.get("draft"):
            continue
        assets = summarize_assets(rel.get("assets") or [])
        if not assets:
            continue
        out.append({
            "tag": rel["tag_name"], "name": rel.get("name") or rel["tag_name"],
            "prerelease": bool(rel.get("prerelease")),
            "published_at": rel.get("published_at") or rel.get("created_at"),
            "url": rel.get("html_url"), "body": (rel.get("body") or "")[:NOTES_LIMIT], "assets": assets,
        })
    out.sort(key=lambda r: r["published_at"] or "", reverse=True)
    return out


def pick_versions(releases: list[dict]) -> list[dict]:
    picks: list[dict] = []
    stable = next((r for r in releases if not r["prerelease"]), None)
    if stable:
        picks.append(stable)
    for r in releases:
        if len(picks) >= INDEX_VERSIONS:
            break
        if r is not stable:
            picks.append(r)
    picks.sort(key=lambda r: r["published_at"] or "", reverse=True)
    return picks


def compact_asset(app_id: str, tag: str, a: dict) -> dict:
    c = {"n": a["name"], "s": a["size"], "p": a["platform"], "a": a["arch"]}
    expected = f"https://github.com/{app_id}/releases/download/{urllib.parse.quote(tag, safe='')}/{urllib.parse.quote(a['name'], safe='')}"
    if a["url"] != expected:
        c["u"] = a["url"]
    return c


def build_index_entry(rec: dict) -> dict:
    picks = pick_versions(rec["releases"])
    versions = []
    for r in picks:
        assets = r["assets"]
        if any(a["name"].lower().endswith(".apk") for a in assets):
            assets = [a for a in assets if not a["name"].lower().endswith(".aab")]
        versions.append({
            "tag": r["tag"], "pre": r["prerelease"], "date": r["published_at"],
            "assets": [compact_asset(rec["id"], r["tag"], a) for a in assets[:MAX_ASSETS_PER_VERSION]],
        })
    return {
        "id": rec["id"], "name": rec["name"], "pitch": rec["pitch"], "icon": rec.get("icon"),
        "cat": rec["category"], "plat": sorted({a["p"] for v in versions for a in v["assets"]}),
        "tags": (rec.get("topics") or [])[:10], "stars": rec.get("stars", 0), "lic": rec.get("license"),
        "pushed": rec.get("pushed_at"), "rel": picks[0]["published_at"],
        "dl": sum(a.get("downloads", 0) for r in rec["releases"] for a in r["assets"]),
        "archived": bool(rec.get("archived")), "add": rec.get("added"), "v": versions,
    }


# --------------------------------------------------------------------------- records + state

class State:
    """Per-repo bookkeeping kept out of the app files, so detail JSON only changes when data does."""

    def __init__(self, repos: dict):
        self.repos = repos

    @classmethod
    def load(cls) -> "State":
        return cls(load_json(STATE_PATH, {}).get("repos", {}))

    def checked(self, rid: str) -> str:
        return self.repos.get(rid, {}).get("c", "")

    def releases_checked(self, rid: str) -> str:
        return self.repos.get(rid, {}).get("r", "")

    def etag(self, rid: str) -> str | None:
        return self.repos.get(rid, {}).get("e")

    def mark(self, rid: str, releases: bool = False, etag: str | None = None) -> None:
        e = self.repos.setdefault(rid, {})
        e["c"] = today()
        if releases:
            e["r"] = today()
        if etag:
            e["e"] = etag

    def drop(self, rid: str) -> None:
        self.repos.pop(rid, None)

    def save(self) -> None:
        write_if_changed(STATE_PATH, dumps({"repos": self.repos}))


def load_records() -> dict[str, dict]:
    out: dict[str, dict] = {}
    for p in sorted(APPS_DIR.glob("*.json")):
        try:
            rec = json.loads(p.read_text(encoding="utf-8"))
        except (OSError, ValueError) as err:
            log(f"warning: unreadable {p.name}: {err}")
            continue
        if rec.get("id"):
            out[rec["id"]] = rec
    return out


def remove_record(rid: str) -> None:
    try:
        record_path(rid).unlink()
    except OSError:
        pass


def rebuild_index() -> bool:
    records = load_records()
    entries = [build_index_entry(r) for r in records.values() if r.get("releases")]
    entries.sort(key=lambda e: (-(e["stars"] or 0), e["name"].lower()))
    payload = {"schema": SCHEMA, "count": len(entries), "categories": CATEGORIES, "apps": entries}
    old = load_json(INDEX_PATH, None)
    core_new = dumps({**payload, "generated_at": None})
    if old and dumps({**old, "generated_at": None}) == core_new:
        return False
    payload["generated_at"] = utcnow().strftime("%Y-%m-%dT%H:%M:%SZ")
    return write_if_changed(INDEX_PATH, dumps(payload))


# --------------------------------------------------------------------------- building one record

def fetch_repo_media(gh: GitHub, full: str, owner: str, name: str, branch: str):
    status, data, _ = gh.request(f"/repos/{full}/git/trees/{urllib.parse.quote(branch, safe='')}", {"recursive": "1"})
    files: list[str] = []
    if status == 200 and isinstance(data, dict):
        files = [t["path"] for t in data.get("tree", []) if t.get("type") == "blob"]
    readme_path = next((p for p in files if re.fullmatch(r"readme(\.md|\.markdown)?", p, re.I)), None)
    if readme_path is None and not files:
        readme_path = "README.md"
    readme = fetch_text(raw_url(owner, name, branch, readme_path)) if readme_path else None
    return files, readme


def build_record(gh: GitHub, repo: dict, old: dict | None, st: State):
    """Return (status, record, releases_fetched); status is ok | nobin | error."""
    full = repo["full_name"]
    owner, name = full.split("/", 1)
    rec = dict(old) if old else {}
    is_new = old is None
    pushed = repo.get("pushed_at")
    pushed_changed = is_new or old.get("pushed_at") != pushed
    due = is_new or pushed_changed or days_since(st.releases_checked(full)) >= RELEASE_RECHECK_DAYS
    fetched = False
    if due:
        status, data, _ = gh.request(f"/repos/{full}/releases", {"per_page": RELEASES_FETCHED})
        if status != 200 or not isinstance(data, list):
            return "error", old, False
        fetched = True
        releases = summarize_releases(data)
        if not releases:
            return "nobin", None, True
        rec["releases"] = releases

    branch = repo.get("default_branch") or "main"
    avatar = (repo.get("owner") or {}).get("avatar_url") or f"https://github.com/{owner}.png"
    if is_new or pushed_changed or "screenshots" not in rec:
        files, readme = fetch_repo_media(gh, full, owner, name, branch)
        rec["icon"] = find_icon(files, owner, name, branch, avatar)
        rec["screenshots"] = find_screenshots(files, readme, owner, name, branch)
        rec["overview"] = readme_overview(readme)

    lic = repo.get("license")
    spdx = (lic or {}).get("spdx_id")
    topics = list(repo.get("topics") or [])[:20]
    description = clean_text(repo.get("description"))
    rec.update({
        "id": full, "owner": owner, "repo": name, "name": pretty_name(name), "description": description,
        "homepage": repo.get("homepage") or None, "html_url": repo.get("html_url") or f"https://github.com/{full}",
        "stars": repo.get("stargazers_count", 0),
        "license": ("Other" if spdx in (None, "NOASSERTION") else spdx) if lic else None,
        "topics": topics, "archived": bool(repo.get("archived")), "pushed_at": pushed,
        "default_branch": branch, "avatar": avatar,
    })
    rec.setdefault("added", today())  # first time GitStore saw this app (drives the "Recently added" shelf)
    rec["category"] = classify_category(name, f"{description} {rec.get('overview', '')}", topics)
    rec["pitch"] = make_pitch(description, rec.get("overview", ""), rec["name"])
    return "ok", rec, fetched


def load_blocklist() -> tuple[set[str], set[str]]:
    """blocklist.json: {"repos": ["owner/repo"], "owners": ["spammer"]} (both optional, case-insensitive)."""
    data = load_json(BLOCKLIST_PATH, {})
    if not isinstance(data, dict):
        return set(), set()
    repos = {normalize_repo_ref(r).lower() for r in data.get("repos", []) if isinstance(r, str) and normalize_repo_ref(r)}
    owners = {o.strip().lower() for o in data.get("owners", []) if isinstance(o, str) and o.strip()}
    return repos, owners


def is_blocked(full_name: str, repos: set[str], owners: set[str]) -> bool:
    low = full_name.lower()
    return low in repos or low.split("/", 1)[0] in owners


def eligible_new(repo: dict, min_stars: int, curated: bool = False) -> tuple[bool, str]:
    """May this repo be ADDED to the catalog? Archived repos never are. Curated (seeds.txt / --repo)
    entries bypass the star threshold and the not-an-app heuristics."""
    if repo.get("archived"):
        return False, "archived"
    if curated:
        return True, ""
    if (repo.get("stargazers_count") or 0) < min_stars:
        return False, f"under {min_stars} stars"
    if looks_like_non_app(repo):
        return False, "not an app"
    return True, ""


def looks_like_non_app(repo: dict) -> bool:
    if NON_APP_TOPICS.intersection(repo.get("topics") or []):
        return True
    if repo.get("size") == 0:
        return True
    return bool(re.match(r"^\s*(a )?(curated|awesome) list", repo.get("description") or "", re.I))


# --------------------------------------------------------------------------- discovery

def discover(gh: GitHub, queries: list[str], pages: int, min_stars: int, since: str | None, sort: str) -> dict[str, dict]:
    found: dict[str, dict] = {}
    delay = 2.2 if gh.token else 6.5  # search API allows 30/min authenticated, 10/min anonymous
    for q in queries:
        query = f"{q} stars:>={min_stars} fork:false archived:false"
        if since:
            query += f" pushed:>={since}"
        for page in range(1, pages + 1):
            status, data, _ = gh.request("/search/repositories", {
                "q": query, "sort": sort, "order": "desc", "per_page": 100, "page": page})
            time.sleep(delay)
            if status != 200 or not data:
                log(f"  search '{q}' page {page}: HTTP {status}")
                break
            items = data.get("items", [])
            for it in items:
                found.setdefault(it["full_name"], it)
            log(f"  search '{q}' page {page}: {len(items)} repos")
            if len(items) < 100:
                break
    return found


# --------------------------------------------------------------------------- visitor demand

def fetch_demand(min_searchers: int = 3, limit: int = 15) -> list[str]:
    """Most-missed search terms from the Cloudflare Worker (/top). Needs SEARCH_LOG_URL and SEARCH_LOG_KEY.
    Returns [] when not configured or unreachable, so the sync never fails because of it."""
    url = os.environ.get("SEARCH_LOG_URL", "").rstrip("/")
    key = os.environ.get("SEARCH_LOG_KEY", "")
    if not url.startswith("https://") or not key:
        return []
    req = urllib.request.Request(f"{url}/top?min={min_searchers}",
                                 headers={"Authorization": f"Bearer {key}", "User-Agent": "gitstore-sync"})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            data = json.loads(r.read().decode("utf-8"))
    except Exception as err:  # noqa: BLE001 - optional feature, never fatal
        log(f"  demand: could not read search log ({type(err).__name__})")
        return []
    terms = [t["term"] for t in data.get("terms", []) if isinstance(t.get("term"), str)]
    return terms[:limit]


# --------------------------------------------------------------------------- main

def parse_args(argv):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--mode", choices=("fresh", "daily"), default="fresh")
    p.add_argument("--queries", nargs="*", help="override GitHub search queries, e.g. topic:appimage")
    p.add_argument("--pages", type=int, help="search pages per query (100 repos each)")
    p.add_argument("--min-stars", type=int, default=int(os.environ.get("GITSTORE_MIN_STARS", DEFAULT_MIN_STARS)),
                   help="minimum stars for auto-discovered repos (curated seeds bypass it)")
    p.add_argument("--max-new", type=int, help="max new apps added per run")
    p.add_argument("--max-total", type=int, default=int(os.environ.get("GITSTORE_MAX_TOTAL", DEFAULT_MAX_TOTAL)),
                   help="stop auto-adding once the catalog has this many apps")
    p.add_argument("--max-refresh", type=int, help="max existing apps re-checked per run")
    p.add_argument("--max-calls", type=int, default=900, help="API call budget for this run")
    p.add_argument("--since-hours", type=float, default=3.0, help="fresh mode: look back this many hours")
    p.add_argument("--repo", action="append", default=[], help="always process owner/repo (repeatable)")
    p.add_argument("--no-discover", action="store_true", help="skip GitHub search")
    p.add_argument("--rebuild-index", action="store_true", help="rebuild index.json from data/apps, no network")
    args = p.parse_args(argv)
    daily = args.mode == "daily"
    args.pages = args.pages or (3 if daily else 1)
    # Gentle growth: about 200 new apps on the daily run plus at most 10 per 2-hourly run (~320/day at most).
    args.max_new = args.max_new if args.max_new is not None else (200 if daily else 10)
    args.max_refresh = args.max_refresh if args.max_refresh is not None else (300 if daily else 0)
    return args


def main(argv=None) -> int:
    args = parse_args(argv)
    APPS_DIR.mkdir(parents=True, exist_ok=True)
    if args.rebuild_index:
        log("index.json updated" if rebuild_index() else "index.json unchanged")
        return 0

    token = os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN") or ""
    gh = GitHub(token, args.max_calls)
    st = State.load()
    skip = load_json(SKIP_PATH, {})
    block_repos, block_owners = load_blocklist()
    blocked = lambda rid: is_blocked(rid, block_repos, block_owners)  # noqa: E731
    seeds = read_list(SEEDS_PATH) + [r for r in (normalize_repo_ref(x) for x in args.repo) if r]
    records = load_records()
    log(f"mode={args.mode} token={'yes' if token else 'no'} existing_apps={len(records)}")

    stats = {"added": 0, "updated": 0, "nobin": 0, "errors": 0, "removed": 0, "blocked": 0, "skipped": 0, "demand": 0}

    # Blocklist is permanent: drop anything already in the catalog that is now blocked.
    for rid in [r for r in records if blocked(r)]:
        log(f"  blocked, removing {rid}")
        remove_record(rid)
        records.pop(rid, None)
        st.drop(rid)
        stats["blocked"] += 1
    processed: set[str] = set()

    def recently_skipped(rid: str) -> bool:
        return days_since(skip.get(rid)) < SKIP_DAYS

    def handle(repo: dict, etag: str | None = None) -> None:
        full = repo["full_name"]
        old = records.get(full)
        status, rec, fetched = build_record(gh, repo, old, st)
        processed.add(full)
        if status == "error":
            stats["errors"] += 1
            return
        if status == "nobin":
            stats["nobin"] += 1
            if old:
                remove_record(full)
                records.pop(full, None)
                st.drop(full)
                stats["removed"] += 1
            else:
                skip[full] = today()
            return
        skip.pop(full, None)
        if write_if_changed(record_path(full), dumps(rec)):
            stats["updated" if old else "added"] += 1
            log(f"  {'updated' if old else 'added  '} {full}  ({rec['category']}, {rec['stars']} stars)")
        records[full] = rec
        st.mark(full, releases=fetched, etag=etag)

    try:
        found: dict[str, dict] = {}
        if not args.no_discover:
            since = None
            if args.mode == "fresh":
                since = (utcnow() - dt.timedelta(hours=args.since_hours)).strftime("%Y-%m-%dT%H:%M:%SZ")
            sort = "updated" if args.mode == "fresh" else "stars"
            log(f"discovering ({len(args.queries or DEFAULT_QUERIES)} queries, {args.pages} page(s), since={since})")
            found = discover(gh, args.queries or DEFAULT_QUERIES, args.pages, args.min_stars, since, sort)
            log(f"  {len(found)} candidate repos")

        known = [r for fn, r in found.items() if fn in records and not blocked(fn)]
        fresh = []
        for fn, r in found.items():
            if fn in records or blocked(fn) or recently_skipped(fn):
                continue
            ok, why = eligible_new(r, args.min_stars)
            if ok:
                fresh.append(r)
            else:
                stats["skipped"] += 1
        fresh.sort(key=lambda r: r.get("stargazers_count", 0), reverse=True)

        for repo in known:
            handle(repo)

        room = max(0, args.max_total - len(records))
        new_budget = min(args.max_new, room)
        if room == 0:
            log(f"catalog is at the {args.max_total}-app cap, not adding auto-discovered apps")
        for repo in fresh:
            if new_budget <= 0:
                break
            new_budget -= 1
            handle(repo)

        for sid in seeds:  # curated: bypass the star threshold and the cap, but never add archived repos
            if sid in records or sid in processed or blocked(sid):
                continue
            status, repo, _ = gh.request(f"/repos/{sid}")
            if status != 200 or not repo:
                log(f"  seed {sid}: HTTP {status}")
                continue
            ok, why = eligible_new(repo, args.min_stars, curated=True)
            if ok:
                handle(repo)
            else:
                log(f"  seed {sid} skipped: {why}")
                stats["skipped"] += 1

        # Visitor demand: terms that several different visitors searched for and the catalog could not answer.
        # Matches go through the same checks as any auto-discovered repo (stars, archived, binary, blocklist).
        demand = fetch_demand()
        if demand:
            log(f"demand: {len(demand)} missed search term(s)")
            demand_budget = min(DEMAND_MAX_NEW, max(0, args.max_total - len(records)))
            for term in demand:
                if demand_budget <= 0:
                    break
                safe_term = re.sub(r"[^a-z0-9 ._+-]", "", term.lower()).strip()
                if not safe_term:
                    continue
                status, data, _ = gh.request("/search/repositories", {
                    "q": f"{safe_term} in:name,description,topics stars:>={args.min_stars} fork:false archived:false",
                    "sort": "stars", "order": "desc", "per_page": 5})
                time.sleep(2.2 if gh.token else 6.5)
                if status != 200 or not data:
                    continue
                for repo in data.get("items", []):
                    fn = repo["full_name"]
                    if fn in records or fn in processed or blocked(fn) or recently_skipped(fn):
                        continue
                    ok, _why = eligible_new(repo, args.min_stars)
                    if not ok:
                        continue
                    before = len(records)
                    handle(repo)
                    if len(records) > before:
                        demand_budget -= 1
                        stats["demand"] += 1
                    if demand_budget <= 0:
                        break

        if args.max_refresh > 0:
            order = sorted((rid for rid in records if rid not in processed), key=st.checked)
            log(f"refreshing up to {args.max_refresh} of {len(order)} existing apps")
            for rid in order[:args.max_refresh]:
                status, repo, headers = gh.request(f"/repos/{rid}", etag=st.etag(rid))
                if status == 304:
                    st.mark(rid)
                elif status in (404, 410, 451):
                    log(f"  removed {rid} (HTTP {status})")
                    remove_record(rid)
                    records.pop(rid, None)
                    st.drop(rid)
                    stats["removed"] += 1
                elif status == 200 and repo:
                    if repo["full_name"] != rid:  # repository was renamed or transferred
                        remove_record(rid)
                        records.pop(rid, None)
                        st.drop(rid)
                    if blocked(repo["full_name"]):
                        continue
                    handle(repo, etag=headers.get("ETag") if headers else None)
    except (BudgetExceeded, RateLimited) as err:
        log(f"stopping early: {err}")
    finally:
        st.save()
        write_if_changed(SKIP_PATH, dumps(skip))
        changed = rebuild_index()

    log(f"done: {stats}  api_calls={gh.calls}  total_apps={len(records)}  index_changed={changed}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
