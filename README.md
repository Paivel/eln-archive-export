# ELN Archive Export

*Written for [Chemistry Lab Notebook for Obsidian](https://github.com/Paivel/chemistry-lab-notebook-for-obsidian), a vault for organic-chemistry lab notebooks. To start a notebook, download the whole vault: besides this plugin it brings the templates, the other plugins and their settings. The plugin then updates from the Community Plugins directory. Install it on its own only if you do not need the rest of the notebook.*

Freezes notes of the lab journal as HTML that opens in any browser, without Obsidian and without internet.

- **One HTML file** (default): all notes, images, ChemDraw/PDF attachments, search and a note list inside one `.html` file.
- **Folder**: `index.html`, one page per note, the original files in `vault/` (with the Markdown notes it opens in Obsidian as a vault) and `SHA256SUMS.txt`. For very large journals.

![A reaction note frozen as HTML and opened in a browser: the folder tree, search and sort on the left, and the note with its fields, reaction scheme and reagent table on the right](docs/archive-note.png)

![The backup reminder in Obsidian: "Time to back up the journal" with the date of the last backup, where the HTML copy is saved, the advice to copy it to an external drive, and the buttons Back up now, Tomorrow and Skip this time; behind it the plugin's settings](docs/reminder.png)

## Why not Webpage HTML Export

That plugin builds the whole site in memory and can inline every image as base64, which makes a journal with many photos hang the computer. This plugin renders **one note at a time**, writes it, releases it and goes on. In one-file mode the image bytes are streamed from disk into the file in 192 KB chunks and never held in memory as a whole.

## Quality

Images are never resized or re-compressed. The folder mode copies the original files byte for byte (the modification date is kept too). The one-file mode stores the same bytes as base64, which makes the file about 1.33× larger than the images. Click an image in the archive to see it at full size.

## What is rendered

Every note goes through Obsidian's own renderer, as in reading view: Dataview tables, callouts (all expanded), task checkboxes, Meta Bind field values, charts (canvas → PNG), images that plugins create (`blob:` / `app://` → embedded). The plugin waits until a note has not changed for 300 ms and Dataview shows no "Loading…" (at most 15 s per note; both in Settings).

Links between exported notes work, including `[[note#heading]]`. Links to notes outside the export are shown grey, missing links red. Web content in iframes is not archived (it is replaced by a note). Note properties are shown as a table at the top, the Markdown source is at the bottom of each note (one-file mode) or in `vault/` (folder mode).

## One archive or one per subfolder

With *Separate archive for each subfolder* (in the dialog and in Settings) exporting `Journal` gives one backup folder with an archive per project — `A/`, `P/`, `Si/` … — plus `Journal (top level)/` for notes directly in Journal, and an `index.html` that links them. Each archive has its own tree, graph, tags and checksums; links between projects are shown as *not in this archive*.

## Backup reminder

The plugin reminds you to back up (Settings → *Backup reminder*: every month on the 1st Sunday by default, or every week, or on the 1st day of the month; time of day). The window shows when the last backup was made and where it goes, with **Back up now**, **Tomorrow** and **Skip this time**. A backup made by the command or the button counts, so you are not reminded again that month. The backup is saved on this computer; after it the window reminds you to copy the folder to an external drive (SSD or USB flash drive). You can also set *Save to folder* to the external drive directly.

## One-click backup

Command **Back up journal (HTML)** (id `eln-archive-export:backup`) exports the folders set in Settings (default `Journal`) at once, without the dialog, as a folder archive (or one file — setting *"Back up journal" output*). **Button in a reminder:** write `` `eln:backup` `` anywhere in a line, e.g. in a reminder task:

```
- [ ] Monthly back up reminder `eln:backup` #task 🔁 every month on the 1st Sunday ⏰ 2026-12-06
```

In reading view and in pop-ups of plugins that render the line (e.g. Reminder) it becomes a **Back up journal** button. (In the editor's Live Preview it stays as the code text.)

## Sidebar

The note list is a folder tree like Obsidian's file explorer: click a folder to open or close it, choose the sort order (file name, modified or created time, both directions) and collapse/expand all with ⇕. The browser remembers open folders and the sort order. Typing in the search box switches to a flat list of results.

## Graph and tags

**Graph** (link at the top of the sidebar) shows links between the exported notes as in Obsidian's graph view: colour = folder (7 largest folders, the rest grey), size = number of links. Scroll to zoom, drag to move, point at a note to see its neighbours, click to open it. Text in the search box highlights matching notes. Links to notes outside the export are not shown.

**Tags** lists every tag with the number of notes. Click a tag to list its notes; or type `#tag` in the search box (`#project` also matches `#project/P`).

## Attachments

Files such as `.mnova`, `.cdx`, PDF are shown as the same cards as in Obsidian. PDF and text open in a new browser tab.

**.cdx, .cdxml, .mnova in their programs (folder mode, Windows).** A browser may not start programs by itself. Install the file opener once per computer: in Obsidian run **ELN Archive Export: Install file opener (Windows)**, or (colleagues without the plugin) run `opener/Install file opener (Windows).cmd` from this plugin package. No admin rights are needed; it registers the `eln-open:` link type for the current user. A click on such a card then opens the file from `vault/Files/` in the program Windows uses for it; the browser asks for confirmation. Install it only from the plugin, never from something an archive or another person sends you.

Any web site can put an `eln-open:` link on a page, so the opener checks every request itself. It opens a file only if it is a .cdx, .cdxml or .mnova file on a local disk (no network or WebDAV paths, no device paths, streams or short names), lies in the `vault/` folder of an archive (marked by the `.eln-archive` file) and is listed in that archive's `SHA256SUMS.txt`. The list is written by the export but is not a signature: someone who gives you a whole archive folder can list their own files in it — open archives only from people you trust, as you would any ChemDraw or MestReNova file. *Uninstall file opener (Windows)* (or `opener/Uninstall file opener (Windows).cmd`) removes it.

In one-file mode the files are inside the HTML, so they can only be saved — use folder mode to work with spectra and schemes.

## Use

- Command **Freeze notes as HTML…**, or right-click a folder or note → **Freeze as HTML…**. The dialog shows how many notes and images will be exported and the estimated size; it warns when one file would exceed 500 MB (browsers open such files slowly) — then use Folder mode or export by project/year.
- Command **Freeze current note as one HTML file** for a single experiment.
- Output goes next to the vault folder (or the folder set in Settings) as `<folder> archive YYYY-MM-DD HHMM.html` / folder of that name. Nothing is ever overwritten.
- After the export: **Open in browser** / **Show in folder**. In one-file mode the dialog shows the SHA-256 of the file; write it down if you need to prove later that the file was not changed.

Check a folder archive: `sha256sum -c SHA256SUMS.txt` (Linux), `shasum -a 256 -c SHA256SUMS.txt` (macOS).

## Network, files and accounts

No network access: the export never downloads anything, and the archive pages carry a Content-Security-Policy that stops them from loading anything from the internet (web images in notes are kept as links). Reads the vault; writes only the new archive file or folder chosen in the dialog; files outside the vault are never embedded. The optional file opener (Windows) writes `%LOCALAPPDATA%\\ELNArchive\\eln-open.js` and the `HKCU\\Software\\Classes\\eln-open` registry key. No accounts. Desktop only (uses Node file access).

## Security of the archive pages

Note content is sanitised before it is written (no event handlers, `javascript:` links, embedded objects, forms, meta refresh, base tags, SVG animation handlers), and every page allows only the archive's own scripts to run. A note or plugin output therefore cannot turn the archive into a page that runs code when a colleague opens it.

## Limits

- An image shown in several notes is embedded once per note in one-file mode (folder mode copies it once).
- Attachments larger than 25 MB (Settings) are not embedded in one-file mode, only named.
- Fonts used by the theme and formulas are embedded (up to 40 MB) so formulas render offline.
- Plugins that draw only when visible on screen may export empty.

## Licence

MIT

## Building and releasing
`node build.mjs` copies `src/main.js` — the source, one readable file — to `main.js` (Node.js 18 or later, no `npm install`). `main.js` is not kept in this repository. A release is made by pushing a tag equal to the version in `manifest.json` (for example `git tag 1.2.3 && git push origin 1.2.3`), or on the repository page with *Releases → Draft a new release* and a new tag `1.2.3` (without a `v`): the workflow `.github/workflows/release.yml` builds `main.js` and attaches `main.js`, `manifest.json` and `styles.css` to the GitHub release, from which Obsidian installs and updates the plugin. Before tagging, set the version in `manifest.json` and `versions.json` and add a `CHANGELOG.md` entry (its text becomes the release notes).

Tests, after `node build.mjs`: `node tests/<name>.test.js` (each prints PASS/FAIL per check). The full test suite, which uses the example notebook's files, is run before each release; it is not part of this repository.
