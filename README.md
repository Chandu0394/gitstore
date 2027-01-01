# GitStore

A Play Store style storefront for open-source apps that publish installers on GitHub Releases (Android, Windows, macOS, Linux). It is a static site with no backend and no hosting bill:

- **GitHub Actions** runs a Python script on a schedule and generates the catalog as JSON.
- **GitHub Pages** serves the site from a `gh-pages` branch.
- **Downloads go straight to GitHub.** Every button points at the official `browser_download_url`. GitStore never re-hosts a file.

## What users get

- **Play-style home** with shelves: New on GitStore, New & updated, Popular & active, Most downloaded, and Top Android / Windows / macOS / Linux. Each tile has a one-tap **Get** button, and **See all** opens the full list.
- Instant search with type-ahead suggestions, category pills, platform toggle and sorting.
- A **version picker on every card** (latest stable, older releases, labelled pre-releases). The download button picks the best file for the visitor's OS and CPU.
- App page with screenshots, release notes, download counts ("1M+"), trust panel (stars, license, activity, SHA-256, VirusTotal), **More from this developer** and **Similar apps**.
- **My Apps**: star apps and see when a newer version than the one you downloaded exists. Stored in the browser only.
- Installable as a **PWA** (home-screen app, works offline for pages already visited), dark and light themes.
- **Search all of GitHub** fallback when the catalog has no match, with caching and rate-limit handling.

## How it works

```text
GitHub search + seeds.txt ─► sync_catalog.py (Actions) ─► data/index.json                 light, searched in the browser
                                                     └─► data/apps/<owner>__<repo>.json  full detail, loaded when an app opens
                                                                   │
              site files (index.html, app.js, ...) + data/ ──► one commit force-pushed to `gh-pages` ──► GitHub Pages
```

| Part | What it does |
| :--- | :--- |
| `sync_catalog.py` | Finds repos, reads their latest 10 releases, classifies platform, architecture and category, extracts icon and screenshots, writes the JSON. Python standard library only. |
| `.github/workflows/sync.yml` | Every 2 hours (recently pushed repos) and once a day (wider search plus refresh). Publishes to `gh-pages`. Also republishes when the site files change on your default branch (`main` or `master`). |
| `index.html`, `styles.css`, `app.js`, `sw.js`, `manifest.webmanifest`, `icons/` | The storefront. No build step, no dependencies. |
| `seeds.txt` | Apps that are always included (they skip the star threshold and the daily cap). |
| `blocklist.json` | Repos or whole owners that are never included. Anything already in the catalog is removed on the next sync. |
| `.github/ISSUE_TEMPLATE/` | "Submit an app" and "Report a broken link" forms. |
| `data/` on the default branch | A small sample catalog for local development. The live catalog lives on `gh-pages`. |

## Set it up

1. Create a public GitHub repository and push this folder to it.
2. **Settings → Actions → General → Workflow permissions**: choose **Read and write permissions**.
3. **Actions → Sync and publish → Run workflow**, mode `daily`. It needs no secrets (the built-in `GITHUB_TOKEN` is used). This creates the `gh-pages` branch.
4. **Settings → Pages**: source `Deploy from a branch`, branch `gh-pages`, folder `/ (root)`.
5. Open `https://<you>.github.io/<repo>/`. The Submit and Report links find your repository automatically. For a custom domain, set `CONFIG.repo` at the top of `app.js`.

### Why `gh-pages`

The catalog changes constantly, and committing it to your default branch would bury your code history in bot commits and make the repo grow without limit. Instead each run restores the last catalog from `gh-pages`, updates it, and force-pushes **one** commit back. The default branch only ever holds source code. A run that changes nothing publishes nothing.

## Growth and limits

The catalog grows gently instead of flooding in on day one:

| Rule | Value |
| :--- | :--- |
| New apps per 2-hourly run | 10 (at most) |
| New apps on the daily run | 200 |
| Existing apps refreshed per day | up to 300 |
| Total catalog cap | 3,000 apps (`--max-total`) |
| Minimum stars for auto-discovered repos | 25 (`--min-stars`); `seeds.txt` entries bypass it |
| Archived repos | never added, including seeds. An app that is archived after being added stays, with an **Archived** warning |
| Repos with no installer file | skipped and not re-checked for 14 days |

All are command-line options of `sync_catalog.py`. Each detail file is roughly 15–40 KB, so 3,000 apps stays comfortably under GitHub Pages' size limit. Raise the cap gradually.

The Actions `GITHUB_TOKEN` allows about 1,000 API requests per hour. The script stays well under it:
- a new app costs 2 requests (releases and file tree); icons, README and screenshots come from `raw.githubusercontent.com`, which is not counted;
- existing apps are re-checked with conditional requests (ETag), and an unchanged repo costs nothing;
- releases are re-read only when `pushed_at` changed, or every 3 days;
- `--max-calls` (default 900) stops the run cleanly and still writes what it has.

The browser never calls GitHub while you type. **Search all of GitHub** appears only when the catalog has no match. Results are cached for 3 hours, the reset time is shown when GitHub's limit is hit, and a link opens the search on github.com. In Settings a user can save their own token (one with **no permissions**); it stays in their browser.

## Run it locally

```bash
python -m http.server 8000                       # then open http://localhost:8000
python sync_catalog.py --mode daily --max-new 20 # optional: fetch fresh data (set GITHUB_TOKEN for a higher limit)
python sync_catalog.py --rebuild-index           # rebuild data/index.json from data/apps, no network
```

Opening `index.html` directly from disk will not work, because browsers block `fetch()` on `file://`.

## Data format

`data/index.json`: `{ schema, generated_at, count, categories[], apps[] }`. Each app is compact:

| Key | Meaning |
| :--- | :--- |
| `id`, `name`, `pitch`, `icon` | `owner/repo`, display name, one-line pitch (about 12 words), icon URL |
| `cat`, `plat`, `tags` | category id, platforms (`android`, `windows`, `macos`, `linux`), GitHub topics |
| `stars`, `lic`, `pushed`, `rel`, `add`, `dl`, `archived` | stars, SPDX license, last push, latest release date, date first added, downloads over the latest releases, archived flag |
| `v[]` | the latest stable release plus the newest others (3 in total): `{tag, pre, date, assets[]}` |
| `v[].assets[]` | `{n: file name, s: bytes, p: platform, a: arch, u?: url}`. The URL is rebuilt as `https://github.com/<id>/releases/download/<tag>/<name>`; `u` is only stored when GitHub's URL differs. |

`data/apps/<owner>__<repo>.json` adds the overview, screenshots, up to 10 releases with notes, and SHA-256 digests (GitHub's `digest` field) or a `.sha256` file link when the project publishes one.

## Classification

- **Platform** comes from the file extension: `.apk/.aab` Android, `.exe/.msi` Windows, `.dmg/.pkg` macOS, `.AppImage/.deb/.rpm` Linux. Anything else (zip, tar.gz, source) is ignored, and a repo with no such file is not added.
- **Architecture** is read from the file name (`arm64-v8a`, `aarch64`, `x86_64`, `universal`, ...).
- **Category** is a keyword score over topics, name and description, into 10 categories. It is a heuristic: change `CATEGORY_KEYWORDS` in `sync_catalog.py` to tune it.
- **Icon**: `fastlane/.../icon.png`, then `icon.png`/`logo.png`, then Android `ic_launcher`, then the owner's avatar. If an icon is missing or fails to load, the app shows a generated SVG monogram badge with the app's first letter. **Screenshots**: fastlane `phoneScreenshots`, then README images (badges filtered out).

## Known limits

- GitStore does not scan files for malware. It shows the SHA-256 when published and links to VirusTotal. Users should still check the source.
- GitHub has no ratings or reviews, so GitStore shows stars and download counts instead. The download count is the total over the app's latest releases, not all time.
- Categories and the 12-word pitch are automatic and sometimes imperfect. Use `blocklist.json` to remove bad entries.
- GitHub pauses scheduled workflows in a public repository after 60 days without repository activity. Commits to the default branch count as activity.
- If the site does not update after a sync, check that **Pages** is set to the `gh-pages` branch.

## Submissions

The site's **Submit app** button opens a pre-filled issue. To accept one, add `owner/repo` to `seeds.txt`.
