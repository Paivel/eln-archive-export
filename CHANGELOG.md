# Changelog

## 1.7.3 — 2026-12-12
The warnings of the Obsidian community directory's checks; archives are the same as before.
- Node modules (`fs`, `path`, `crypto`, `child_process`) are loaded once at the top of the plugin instead of inside each function.
- Waiting for rendered notes and for Dataview uses the window's timers (pop-out windows).
- Links in archives are checked after removing spaces and control characters with a small function instead of a control-character regular expression (same result); one unnecessary escape removed; errors that are deliberately ignored are caught without an unused variable.

## 1.7.2 — 2026-12-12
- Prepared for the Obsidian community directory (its automated review): the plugin's windows take their spacing from the new `styles.css` instead of styles set in code, the hidden 900-pixel rendering area too (class `eln-archive-host`); a link that is not in the archive keeps its text by moving the link's nodes, and a file card's icon is copied as nodes, not written as HTML text. Archives are the same as before.
- Manifest author and the LICENSE copyright line name Pavel Sakharov.

## 1.7.1 — 2026-11-30
- Settings show the reminder status (last backup, whether it is done for this period, postponed, or due; next reminder date) and a **Show now** button.

## 1.7.0 — 2026-11-30
- **Separate archive for each subfolder** (dialog and Settings; also used by "Back up journal"): Journal → one backup folder with archives `A`, `P`, `Si` … (each with its own start page, tree, graph, tags and checksums) and `Journal (top level)` for notes directly in Journal; a small `index.html` links them. Links between projects are shown as "not in this archive".
- After "Back up journal" the window says to copy the backup to an external drive (SSD or USB flash drive) and shows where it is; "Show in folder" comes first. The reminder window says the same.

## 1.6.0 — 2026-11-30
- **Built-in backup reminder** (Settings → Backup reminder: off / every week on Sunday / every month on the 1st Sunday (default) / 1st day; hour). A window shows the last backup date and where it is saved, with **Back up now**, **Tomorrow** and **Skip this time**; closing it asks again in 3 hours. A successful "Back up journal" counts as done, so no reminder appears if you already backed up. No reminder note needed.

## 1.5.1 — 2026-11-30
- Inline button: `` `eln:backup` `` in any line (e.g. a reminder task) shows a **Back up journal** button, also in pop-ups of other plugins (Reminder) that render the line. No Meta Bind block needed.

## 1.5.0 — 2026-11-30
- Command **Back up journal (HTML)** (`eln-archive-export:backup`): exports the folders from Settings at once, without the dialog (output: folder by default, setting "Back up journal" output). Made for a Meta Bind button in the backup reminder note.

## 1.4.0 — 2026-11-30
- Sidebar is a folder tree like Obsidian's file explorer: folders open and close with the arrow, folders first, sort order as in Obsidian (file name A→Z / Z→A, modified time, created time), collapse / expand all. Open folders and the sort order are remembered by the browser; the folder of the open note is always expanded. While searching the list is flat with results.
- Fallback colours and font when the Obsidian theme is switched off.

## 1.3.0 — 2026-11-30 (security review)
- **File opener hardened.** Opens only local-disk paths (`C:\…`): network/WebDAV (`\\server`, `//host`), device paths (`\\?\`, `\\.\`), mapped network drives, alternate data streams (`x.hta:y.cdx`) and 8.3 short names are refused before anything is touched. Exactly one argument; messages never repeat text from the link; registry command uses the full path of wscript.exe.
- **Opener installer no longer ships inside archives** (a tampered archive could have installed its own script). Install it with the new Obsidian commands *Install / Uninstall file opener (Windows)*, or from the `opener` folder of the plugin package; that installer asks before replacing a different installed script.
- **Archive pages are sanitised and locked down:** event-handler attributes, `javascript:` and other non-file links, `<object>`, `<embed>`, `<form>`, `<meta>`, `<base>`, SVG animation handlers and style blocks that could break out are removed from note content; every page carries a Content-Security-Policy (only the archive's own scripts run; nothing is loaded from the internet; no forms).
- One-file mode: note text containing `<!--<script` no longer breaks the page (index and warnings are stored as escaped JSON).
- Export never embeds files from outside the vault (`file:` / `app://` images in notes are dropped with a warning) and never downloads anything; web images in notes become links.
- PDF/text opened from one-file mode get no link back to the archive tab; SVG/XML files are downloaded, not opened in a tab.
- Broken `#…` addresses fall back to the home page.

## 1.2.2 — 2026-11-30
- Folder mode: attachments other than .cdx/.cdxml/.mnova and those a browser can show (PDF, text, images) are downloaded on click instead of having their path copied.

## 1.2.1 — 2026-11-30
- File opener limited to .cdx, .cdxml, .mnova. It now also requires the file to be in the archive's `vault/` folder and listed in the archive's SHA256SUMS.txt, so a web page cannot make it open a file that the export did not write. Other attachment types: the click copies the path.

## 1.2.0 — 2026-11-30
- Folder mode, Windows: clicking a .mnova / .cdx / .cdxml … card opens the file in its default program (MestReNova, ChemDraw). Needs a one-time per-user install from the archive: `tools/Install file opener (Windows).cmd` (registers the `eln-open:` link type under HKCU, no admin). The opener only opens files inside an archive folder (marker file `.eln-archive`) and only data/document types; never programs or scripts. Uninstaller included. Without it the click shows how to copy the path.

## 1.1.1 — 2026-11-30
- Folder mode: clicking a .mnova / .cdx / .cdxml card no longer downloads it. The full path of the file in the archive is copied; Win+R → Ctrl+V → Enter opens it in MestReNova / ChemDraw ("save a copy instead" is still offered).

## 1.1.0 — 2026-11-30
- **Graph** of links between the exported notes (colour = folder, size = number of links; zoom, pan, point at a note to see its links, click to open; search highlights notes; option to show notes without links).
- **Tags**: all tags (from text and properties) with note counts as a bar table; click a tag to list its notes. In the search box `#tag` filters by tag (`#project` also finds `#project/P`).
- Home · Tags · Graph links at the top of the sidebar on every page.

## 1.0.3 — 2026-11-30
- Attachments (.mnova, .cdx, PDF …) look like in Obsidian: the same file card (icon + name, styled by your theme) instead of a 📎 chip; size in the tooltip.
- Clicking: folder mode opens the file in a new tab (PDF, text) — files a browser cannot show (.mnova, .cdx) are saved by the browser, open them from its downloads bar. One-file mode opens PDF/text/images in a new tab, other files are saved.

## 1.0.2 — 2026-11-30
- Page was still blank on a real vault: archive layout now sits in a guard cascade layer that outranks even !important rules of the Obsidian CSS; theme pseudo-element overlays (body::before/::after) are switched off.
- Obsidian CSS is kept separate (folder: obsidian.css; one file: its own <style>). If the page is still not visible after loading, the viewer switches the Obsidian styles off automatically, so the content is always readable.

## 1.0.1 — 2026-11-30
- Fix: archive opened as a blank page. Obsidian's CSS is now put in a cascade layer and only the theme class is kept on <body>, so window-layout rules (ribbon, full screen, plugin classes) can no longer hide the page.
- Embeds of files that are not in the vault are shown grey as "(file not in vault)" instead of red.

## 1.0.0 — 2026-11-30
- First version: one-file and folder modes, note-by-note rendering, streamed base64 images, search, lightbox, SHA-256 checksums, size estimate.
