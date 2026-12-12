'use strict';
/*
 * ELN Archive Export — freeze notes of an Obsidian vault as HTML that opens
 * in any browser without Obsidian.
 *
 * Notes are rendered one at a time with Obsidian's own renderer (so Dataview
 * tables, callouts, plugin output look as in reading view), written to disk
 * and released before the next note. Images are never re-encoded: in folder
 * mode the original files are copied, in single-file mode the original bytes
 * are streamed into the HTML as base64.
 *
 * Desktop only (uses Node fs). No network. MIT licence.
 */
const obsidian = require('obsidian');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const childProcess = require('child_process');

/** Electron's shell (show a file in Finder/Explorer); null where Electron is not available. */
function electronShell() {
  try { return require('electron').shell; } catch { return null; }
}
const { Plugin, Modal, Notice, Setting, PluginSettingTab, MarkdownRenderer, Component, TFile, TFolder } = obsidian;

const DEFAULT_SETTINGS = {
  mode: 'single',            // 'single' | 'folder'
  backupMode: 'folder',      // output of the one-click "Back up journal" command
  splitSubfolders: false,    // one archive per subfolder (Journal/A, Journal/P …) instead of one for all
  remindBackup: 'monthly-sunday', // 'off' | 'weekly' | 'monthly-sunday' | 'monthly-first'
  remindHour: 10,
  lastBackup: 0,             // time of the last successful "Back up journal"
  remindSnoozeUntil: 0,
  remindSkippedDue: 0,
  folders: 'Journal',        // one per line; empty = whole vault
  exclude: 'Templates',
  outputParent: '',          // empty = folder that contains the vault
  includeSources: true,      // Markdown source of each note in the archive
  copyLinkedFiles: true,     // non-image attachments (.cdx, .pdf, …)
  maxEmbedAttachmentMB: 25,  // single-file mode: larger attachments are only named
  forceLightTheme: true,
  embedFonts: true,
  quietMs: 300,
  maxWaitMs: 15000,
  warnSingleMB: 500,
};

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'bmp', 'svg', 'webp', 'avif', 'ico']);
const VIDEO_EXT = new Set(['mp4', 'webm', 'ogv', 'mov', 'm4v']);
const AUDIO_EXT = new Set(['mp3', 'wav', 'm4a', 'ogg', 'oga', 'flac', 'aac', '3gp']);
const MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', bmp: 'image/bmp',
  svg: 'image/svg+xml', webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon',
  tif: 'image/tiff', tiff: 'image/tiff',
  mp4: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg', mov: 'video/quicktime', m4v: 'video/mp4',
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', ogg: 'audio/ogg', oga: 'audio/ogg',
  flac: 'audio/flac', aac: 'audio/aac', '3gp': 'audio/3gpp',
  pdf: 'application/pdf', txt: 'text/plain', csv: 'text/csv', json: 'application/json',
  md: 'text/markdown', xml: 'application/xml', zip: 'application/zip',
  cdx: 'chemical/x-cdx', cdxml: 'chemical/x-cdxml', mol: 'chemical/x-mdl-molfile', sdf: 'chemical/x-mdl-sdfile',
};
const VIEWABLE_EXT = new Set(['pdf', 'txt', 'csv', 'json', 'md', 'log']); // shown in a new tab (never svg/xml/html: they can run scripts)
const FILE_ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="svg-icon lucide-file"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"></path><path d="M14 2v4a2 2 0 0 0 2 2h4"></path></svg>';
const EMBED_TOKEN = 'elnembed__7f3a__';
const EMBED_RE = /elnembed__7f3a__(\d+)__/;

/* ------------------------------------------------------------------ helpers */

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function parseList(s) {
  return String(s || '').split(/[\n,]/).map((x) => x.trim().replace(/^\/+|\/+$/g, '')).filter(Boolean);
}

function inScope(path, includes, excludes) {
  const under = (p, f) => p === f || p.startsWith(f + '/');
  if (path.startsWith('.trash/')) return false;
  if (includes.length && !includes.some((f) => under(path, f))) return false;
  return !excludes.some((f) => under(path, f));
}

function dirname(p) {
  const i = p.lastIndexOf('/');
  return i < 0 ? '' : p.slice(0, i);
}

/** Relative POSIX path from directory `fromDir` to file `to` (both archive-relative). */
function relPath(fromDir, to) {
  const a = fromDir ? fromDir.split('/') : [];
  const b = to.split('/');
  let i = 0;
  while (i < a.length && i < b.length - 1 && a[i] === b[i]) i++;
  return '../'.repeat(a.length - i) + b.slice(i).join('/');
}

function encodeHref(rel) {
  return rel.split('/').map((seg) => (seg === '..' || seg === '.' ? seg : encodeURIComponent(seg))).join('/');
}

function splitLink(link) {
  const s = String(link || '');
  const i = s.indexOf('#');
  return i < 0 ? { path: s, subpath: '' } : { path: s.slice(0, i), subpath: s.slice(i + 1) };
}

function safeDecode(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

function stripFrontmatter(md) {
  return md.replace(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)/, '');
}

function pad(n) { return String(n).padStart(2, '0'); }
function stamp(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
function stampTime(d) { return `${stamp(d)} ${pad(d.getHours())}${pad(d.getMinutes())}`; }
function fmtDate(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  return `${stamp(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function fmtSize(bytes) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 / 1024).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

function fmValue(v) {
  if (v == null) return '';
  if (Array.isArray(v)) return v.map(fmValue).join(', ');
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v).replace(/\[\[([^\]|]*\|)?([^\]]*)\]\]/g, '$2');
}

/** The value without spaces and control characters (U+0000–U+0020, U+007F–U+009F), as browsers ignore them in URLs. */
function stripControls(v) {
  let out = '';
  for (const c of String(v)) {
    const k = c.charCodeAt(0);
    if (k > 0x20 && (k < 0x7f || k > 0x9f)) out += c;
  }
  return out;
}

function sleep(ms) { return new Promise((r) => window.setTimeout(r, ms)); }

/** Some plugins (Dataview) first show a placeholder and fill it in later. */
function hasPlaceholders(el) {
  for (const b of Array.from(el.querySelectorAll('.block-language-dataview, .block-language-dataviewjs, .dataview'))) {
    if (/^\s*Loading(\.\.\.|…)?\s*$/i.test(b.textContent || '')) return true;
  }
  return false;
}

/** Resolve when `el` has not changed for quietMs (and shows no placeholders), or after maxMs. */
function waitForQuiet(el, quietMs, maxMs) {
  return new Promise((resolve) => {
    const MO = (el.ownerDocument.defaultView || window).MutationObserver;
    let quiet = null;
    let finished = false;
    const done = () => { if (finished) return; finished = true; obs.disconnect(); window.clearTimeout(quiet); window.clearTimeout(hard); resolve(); };
    const check = () => { if (hasPlaceholders(el)) quiet = window.setTimeout(check, quietMs); else done(); };
    const obs = new MO(() => { window.clearTimeout(quiet); quiet = window.setTimeout(check, quietMs); });
    obs.observe(el, { subtree: true, childList: true, attributes: true, characterData: true });
    quiet = window.setTimeout(check, quietMs);
    const hard = window.setTimeout(done, maxMs);
  });
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

async function urlToDataUrl(url, maxBytes, typePrefix) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const blob = await res.blob();
  if (typePrefix && !String(blob.type).startsWith(typePrefix)) throw new Error(`not ${typePrefix}`);
  if (blob.size > maxBytes) throw new Error(`too large (${fmtSize(blob.size)})`);
  return blobToDataUrl(blob);
}

/** All CSS currently applied in Obsidian (app, theme, snippets, plugins), urls made absolute; fonts optionally inlined. */
async function collectCss(doc, embedFonts) {
  // Obsidian's CSS goes into a cascade layer: it styles the note content, but any
  // un-layered archive rule (page layout) wins over it, whatever its specificity.
  const chunks = [];
  const sheetText = (sheet, depth) => {
    let rules;
    try { rules = sheet.cssRules; } catch { return ''; }
    const base = sheet.href || doc.baseURI;
    let text = '';
    for (const r of Array.from(rules)) {
      if (r.styleSheet && depth < 5) { text += sheetText(r.styleSheet, depth + 1); continue; } // @import → inline
      if (/^@(charset|namespace)/i.test(r.cssText)) continue;
      text += r.cssText + '\n';
    }
    return text.replace(/url\((['"]?)([^'")]+)\1\)/g, (m, q, u) => {
      if (/^(data:|#)/.test(u)) return m;
      try { return `url("${new URL(u, base).href}")`; } catch { return m; }
    });
  };
  for (const sheet of Array.from(doc.styleSheets)) {
    const t = sheetText(sheet, 0);
    if (t) chunks.push(t);
  }
  let css = chunks.join('\n');
  if (embedFonts) {
    const urls = new Set();
    // only Obsidian's own bundled assets (fonts, icons); nothing from the internet or the disk
    css.replace(/url\("((?:app|capacitor):[^"]+)"\)/g, (m, u) => { urls.add(u); return m; });
    let total = 0;
    for (const u of urls) {
      const isFont = /\.(woff2?|ttf|otf|eot)([?#]|$)/i.test(u);
      try {
        const data = await urlToDataUrl(u, isFont ? 4 * 1024 * 1024 : 512 * 1024);
        if (total + data.length > 40 * 1024 * 1024) break;
        total += data.length;
        css = css.split(`url("${u}")`).join(`url("${data}")`);
      } catch { /* leave absolute url */ }
    }
  }
  return `@layer obsidian {\n${css}\n}\n`.replace(/<\/style/gi, '<\\/style');
}

/* Folder pages: only the archive's own files; nothing from the internet, no forms, no plugins. */
const FOLDER_CSP = "default-src 'none'; script-src file:; style-src file: 'unsafe-inline'; img-src file: data: blob:; "
  + "media-src file: data: blob:; font-src file: data:; connect-src data:; form-action 'none'; base-uri 'none'";

/** JSON that is safe inside <script> and in .js files (no '<', no line separators). */
function safeJson(x) {
  return JSON.stringify(x).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

async function sha256Source(text) {
  let b64;
  try { b64 = crypto.createHash('sha256').update(text, 'utf8').digest('base64'); } catch {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    b64 = btoa(String.fromCharCode(...new Uint8Array(buf)));
  }
  return `'sha256-${b64}'`;
}

const LAYER_ORDER = '@layer eln-guard, eln-fallback, obsidian;\n';
/* Used only where the Obsidian CSS says nothing (or was switched off). */
const FALLBACK_CSS = `@layer eln-fallback {
body{--background-primary:#fff;--background-secondary:#f6f6f7;--background-modifier-border:#e3e3e3;--background-modifier-hover:rgba(0,0,0,.06);
  --text-normal:#222;--text-muted:#5c5c5c;--text-faint:#999;--text-error:#d04040;--interactive-accent:#7b6cd9;
  font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Inter,Roboto,sans-serif;font-size:16px;line-height:1.5;color:var(--text-normal);background:var(--background-primary)}
.file-embed{display:flex;flex-direction:column;gap:4px;padding:12px 16px;margin:6px 0;border-radius:8px;background:var(--background-secondary,#f6f6f6);color:var(--text-muted,#666);font-size:.9em}
.file-embed-title{text-align:center}
.file-embed-icon,.file-embed-title{display:block}
.file-embed-icon svg{width:18px;height:18px}
}
`;
const GUARD_CSS = `@layer eln-guard {
html,body{display:block!important;visibility:visible!important;opacity:1!important;transform:none!important;filter:none!important;
  position:static!important;overflow:auto!important;height:auto!important;min-height:0!important;max-height:none!important;
  margin:0!important;padding:0!important;zoom:1!important;clip-path:none!important;mask:none!important;contain:none!important}
html::before,html::after,body::before,body::after{content:none!important;display:none!important}
#eln-app{display:grid!important;grid-template-columns:300px minmax(0,1fr)!important;height:100vh!important;position:static!important}
#eln-app,#eln-side,#eln-main,#eln-list,.eln-side-head,.eln-item,.eln-note.active{visibility:visible!important;opacity:1!important;transform:none!important;filter:none!important;clip-path:none!important}
#eln-side,#eln-main,#eln-list,.eln-side-head,.eln-item,.js .eln-note.active{display:block!important}
#eln-side,#eln-main{overflow:auto!important;position:static!important;width:auto!important;height:auto!important;max-height:100vh!important}
.js .eln-note:not(.active){display:none!important}
@media print{#eln-side{display:none!important}#eln-app{display:block!important;height:auto!important}#eln-main{overflow:visible!important;max-height:none!important}}
}
`;

const ARCHIVE_CSS = `
html,body{user-select:text;-webkit-user-select:text}
body{margin:0;background:var(--background-primary)}
#eln-app{display:grid;grid-template-columns:300px minmax(0,1fr);height:100vh}
#eln-side{border-right:1px solid var(--background-modifier-border);overflow:auto;background:var(--background-secondary);font-size:14px}
.eln-side-head{position:sticky;top:0;z-index:1;background:var(--background-secondary);padding:12px;border-bottom:1px solid var(--background-modifier-border)}
.eln-side-head a{color:var(--text-normal);font-weight:600;text-decoration:none}
.eln-side-sub{font-size:12px;color:var(--text-muted);margin-top:2px}
.eln-tabs{margin-top:8px;font-size:13px}.eln-tabs a{margin-right:12px;color:var(--text-muted);text-decoration:none;font-weight:normal}.eln-tabs a:hover{color:var(--text-normal);text-decoration:underline}
#eln-graph,#eln-tags{max-width:1400px}
table.eln-tagtable{border-collapse:collapse;width:100%;max-width:760px;margin-top:12px}
table.eln-tagtable th,table.eln-tagtable td{border:none;padding:3px 8px;text-align:left;font-weight:normal;background:none}
table.eln-tagtable th{color:var(--text-muted);font-size:12px;border-bottom:1px solid var(--background-modifier-border)}
table.eln-tagtable tbody tr{cursor:pointer}table.eln-tagtable tbody tr:hover,table.eln-tagtable tr.sel{background:var(--background-modifier-hover)}
table.eln-tagtable .eln-num{text-align:right;width:4em;font-variant-numeric:tabular-nums;color:var(--text-normal)}
.eln-barcell{width:55%}.eln-bar{display:block;height:10px;background:#257de0;border-radius:0 4px 4px 0}
.eln-gbar{display:flex;gap:16px;align-items:center;margin:10px 0 6px;font-size:13px;color:var(--text-muted)}
.eln-gbar button{font-size:12px;padding:2px 10px}
.eln-legend{display:flex;flex-wrap:wrap;gap:4px 16px;font-size:12px;color:var(--text-muted);margin-bottom:8px}
.eln-lg i{display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:5px;vertical-align:-1px}
.eln-gwrap{position:relative;border:1px solid var(--background-modifier-border);border-radius:8px;overflow:hidden;background:var(--background-primary)}
.eln-gwrap canvas{display:block;cursor:grab}
.eln-tip{position:absolute;pointer-events:none;background:var(--background-primary);color:var(--text-normal);border:1px solid var(--background-modifier-border);border-radius:6px;padding:5px 9px;font-size:12px;line-height:1.4;box-shadow:0 2px 8px rgba(0,0,0,.15);max-width:340px}
.eln-toast{position:fixed;right:20px;bottom:20px;z-index:1001;max-width:480px;background:var(--background-primary,#fff);color:var(--text-normal,#222);border:1px solid var(--background-modifier-border,#ccc);border-radius:8px;box-shadow:0 4px 16px rgba(0,0,0,.2);padding:12px 14px;font-size:13px;line-height:1.5}
.eln-toast-path{margin:6px 0;color:var(--text-muted,#666);overflow-wrap:anywhere}.eln-toast button{float:right;font-size:12px}
#eln-list.eln-tree{padding:4px 4px 16px}
.eln-tree-bar{display:flex;gap:6px;align-items:center;margin-top:8px}
.eln-tree-bar select{flex:1;min-width:0;font-size:12px;padding:2px 4px}
.eln-tree-bar button{font-size:13px;padding:1px 8px;line-height:1.4}
.eln-tf-title{display:flex;align-items:center;gap:2px;padding:3px 6px;cursor:pointer;color:var(--text-normal);border-radius:4px;user-select:none;-webkit-user-select:none}
.eln-tf-title:hover{background:var(--background-modifier-hover)}
.eln-tf-title span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.eln-chev{width:13px;height:13px;flex:none;color:var(--text-faint);transform:rotate(90deg);transition:transform .1s}
.eln-tf.collapsed>.eln-tf-title .eln-chev{transform:none}
.eln-tf.collapsed>.eln-tf-children{display:none}
.eln-tf-children{margin-left:12px;border-left:1px solid var(--background-modifier-border);padding-left:3px}
#eln-list .eln-item.eln-tfile{padding:3px 6px 3px 21px;border-radius:4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#eln-q{width:100%;box-sizing:border-box;margin-top:8px;padding:6px 8px;font-size:14px}
.eln-folder{padding:10px 12px 2px;font-size:12px;color:var(--text-muted);font-weight:600}
.eln-item{display:block;padding:3px 12px 3px 20px;color:var(--text-normal);text-decoration:none;overflow-wrap:anywhere}
.eln-item:hover{background:var(--background-modifier-hover)}
.eln-item.active{background:var(--background-modifier-hover);font-weight:600}
.eln-f,.eln-snip,.eln-count{color:var(--text-muted);font-size:12px;font-weight:normal}
.eln-count{padding:8px 12px}
#eln-main{overflow:auto}
.eln-note{max-width:980px;margin:0 auto;padding:24px 40px 80px;box-sizing:border-box}
.js .eln-note{display:none}.js .eln-note.active{display:block}
.eln-title{margin-top:0}
.eln-path{font-size:12px;color:var(--text-muted);margin-bottom:12px}
.eln-note img{max-width:100%;height:auto}
img.eln-zoom{cursor:zoom-in}
.eln-lightbox{position:fixed;inset:0;background:rgba(0,0,0,.88);display:flex;flex-direction:column;align-items:center;justify-content:center;z-index:1000;cursor:zoom-out}
.eln-lightbox img{max-width:98vw;max-height:92vh;background:#fff}
.eln-lightbox a{color:#ddd;font-size:13px;margin-top:6px}
table.eln-props{border-collapse:collapse;margin:0 0 1.5em;font-size:.9em}
table.eln-props th{text-align:left;padding:2px 1em 2px 0;color:var(--text-muted);font-weight:normal;vertical-align:top;border:none}
table.eln-props td{padding:2px 0;border:none}
.eln-meta{font-size:12px;color:var(--text-faint);margin-top:3em;border-top:1px solid var(--background-modifier-border);padding-top:6px}
.eln-src summary{cursor:pointer}
.eln-src pre{white-space:pre-wrap;font-size:12px}
.eln-unresolved{color:var(--text-error)}
.eln-outside{color:var(--text-muted);text-decoration:underline dotted}
a.eln-file-link{display:block;}
a.eln-file-link .file-embed,a.eln-file-link .file-embed-icon,a.eln-file-link .file-embed-title{display:block}
a.eln-file-link .file-embed{display:flex}
a.eln-file-link{text-decoration:none;color:inherit;cursor:pointer}
a.eln-file-link:hover .file-embed{outline:1px solid var(--interactive-accent,#888)}
.eln-missing-file{opacity:.6}
.callout-content{display:block!important}

`;

/* Viewer for both modes; runs in the exported HTML, no dependencies. */
const VIEWER_JS = `(function(){
var IDX=window.ELN_INDEX||(function(){var e=document.getElementById('eln-index');if(!e)return[];try{return JSON.parse(e.textContent)}catch(x){return[]}})(),ROOT=document.body.getAttribute('data-root')||'',SINGLE=document.body.getAttribute('data-mode')==='single',ROUTED=!!document.getElementById('eln-home');
var list=document.getElementById('eln-list'),q=document.getElementById('eln-q'),main=document.getElementById('eln-main');
function esc(s){return String(s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function cur(){var a=document.querySelector('.eln-note.active');return a?a.getAttribute('data-id')||a.id:''}
function mark(){var id=cur(),it=list.querySelectorAll('.eln-item'),a=null;for(var i=0;i<it.length;i++){var on=it[i].getAttribute('data-id')===id;it[i].classList.toggle('active',on);if(on)a=it[i]}
if(a&&OPEN){var f=a.parentElement,ch=false;while(f&&f!==list){if(f.classList.contains('eln-tf')&&f.classList.contains('collapsed')){f.classList.remove('collapsed');OPEN[f.getAttribute('data-path')]=1;ch=true}f=f.parentElement}if(ch)saveTree()}}
/* folder tree as in Obsidian's file explorer: folders first (by name), then notes in the chosen order */
var SORT='az',OPEN=null;try{SORT=localStorage.getItem('eln-archive-sort')||'az';OPEN=JSON.parse(localStorage.getItem('eln-archive-open')||'null')}catch(e){}
function saveTree(){try{localStorage.setItem('eln-archive-sort',SORT);localStorage.setItem('eln-archive-open',JSON.stringify(OPEN||{}))}catch(e){}}
var TREE=(function(){var r={n:'',path:'',ch:{},files:[]};for(var i=0;i<IDX.length;i++){var e=IDX[i],ps=e.f?e.f.split('/'):[],nd=r,p='';
for(var j=0;j<ps.length;j++){p=p?p+'/'+ps[j]:ps[j];nd=nd.ch[ps[j]]||(nd.ch[ps[j]]={n:ps[j],path:p,ch:{},files:[]})}nd.files.push(e)}return r})();
function ncmp(a,b){return String(a).localeCompare(String(b),undefined,{numeric:true,sensitivity:'base'})}
function fcmp(a,b){switch(SORT){case 'za':return ncmp(b.t,a.t);case 'mnew':return(b.m||0)-(a.m||0);case 'mold':return(a.m||0)-(b.m||0);
case 'cnew':return(b.c||0)-(a.c||0);case 'cold':return(a.c||0)-(b.c||0);default:return ncmp(a.t,b.t)}}
var CHEV='<svg class="eln-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>';
function item(e,cls,extra){var href=e.h.charAt(0)==='#'?e.h:ROOT+e.h;return '<a class="eln-item'+(cls?' '+cls:'')+'" href="'+esc(href)+'" data-id="'+esc(e.id)+'">'+esc(e.t)+(extra||'')+'</a>'}
function treeHtml(nd){var h='',ks=Object.keys(nd.ch).sort(ncmp);if(SORT==='za')ks.reverse();
for(var i=0;i<ks.length;i++){var c=nd.ch[ks[i]];h+='<div class="eln-tf'+(OPEN[c.path]?'':' collapsed')+'" data-path="'+esc(c.path)+'"><div class="eln-tf-title" title="'+esc(c.path)+'">'+CHEV+'<span>'+esc(c.n)+'</span></div><div class="eln-tf-children">'+treeHtml(c)+'</div></div>'}
var fs=nd.files.slice().sort(fcmp);for(var j=0;j<fs.length;j++)h+=item(fs[j],'eln-tfile');return h}
function allPaths(nd,o){for(var k in nd.ch){o[nd.ch[k].path]=1;allPaths(nd.ch[k],o)}return o}
function initOpen(){if(OPEN)return;OPEN={};for(var k in TREE.ch)OPEN[TREE.ch[k].path]=1;var id=cur();
for(var i=0;i<IDX.length;i++)if(IDX[i].id===id&&IDX[i].f){var ps=IDX[i].f.split('/'),p='';for(var j=0;j<ps.length;j++){p=p?p+'/'+ps[j]:ps[j];OPEN[p]=1}}}
function tokens(){var v=q.value.trim().toLowerCase();return v?v.split(/\\s+/):[]}
function match(e,t){var hay=(e.t+' '+e.f+' '+e.x).toLowerCase();for(var j=0;j<t.length;j++){var w=t[j];
if(w.charAt(0)==='#'&&w.length>1){var tg=e.tg||[],hit=false;for(var m=0;m<tg.length;m++){var x=tg[m].toLowerCase();if(x===w||x.indexOf(w+'/')===0){hit=true;break}}if(!hit)return false}
else if(hay.indexOf(w)<0)return false}return true}
function render(){var t=tokens(),h='',n=0;
if(!t.length){initOpen();list.className='eln-tree';list.innerHTML=treeHtml(TREE);mark();return}
list.className='';
for(var i=0;i<IDX.length;i++){var e=IDX[i];if(!match(e,t))continue;n++;
var s='';if(t.length){var k=e.x.toLowerCase().indexOf(t[0]);if(k>=0)s='<div class="eln-snip">\\u2026'+esc(e.x.substr(Math.max(0,k-40),120))+'\\u2026</div>'}
var href=e.h.charAt(0)==='#'?e.h:ROOT+e.h;
h+='<a class="eln-item" href="'+esc(href)+'" data-id="'+esc(e.id)+'">'+esc(e.t)+(t.length&&e.f?' <span class="eln-f">'+esc(e.f)+'</span>':'')+s+'</a>'}
list.innerHTML=(t.length?'<div class="eln-count">'+n+' found</div>':'')+h;mark()}
function show(){var id='eln-home';try{if(location.hash)id=decodeURIComponent(location.hash.slice(1))}catch(e){}
var el=document.getElementById(id),art=el&&el.closest?el.closest('.eln-note'):null;if(!art){el=document.getElementById('eln-home');art=el}
var act=document.querySelectorAll('.eln-note.active');for(var i=0;i<act.length;i++)act[i].classList.remove('active');
art.classList.add('active');if(el!==art)el.scrollIntoView();else main.scrollTop=0;mark();if(window.ELN_view)window.ELN_view(art.id)}
q.addEventListener('input',render);
list.addEventListener('click',function(ev){var t=ev.target.closest?ev.target.closest('.eln-tf-title'):null;if(!t)return;
var f=t.parentElement,p=f.getAttribute('data-path');f.classList.toggle('collapsed');if(f.classList.contains('collapsed'))delete OPEN[p];else OPEN[p]=1;saveTree()});
var sortSel=document.getElementById('eln-sort'),foldBtn=document.getElementById('eln-fold');
if(sortSel){sortSel.value=SORT;sortSel.addEventListener('change',function(){SORT=sortSel.value;saveTree();q.value='';render()})}
if(foldBtn)foldBtn.addEventListener('click',function(){initOpen();var all=allPaths(TREE,{}),full=true;for(var k in all)if(!OPEN[k]){full=false;break}OPEN=full?{}:all;saveTree();q.value='';render()});
window.ELN={IDX:IDX,ROOT:ROOT,q:q,render:render,match:match,tokens:tokens};
if(ROUTED)window.addEventListener('hashchange',show);
document.addEventListener('click',function(ev){var img=ev.target.closest?ev.target.closest('img.eln-zoom'):null;if(!img)return;
var o=document.createElement('div');o.className='eln-lightbox';var c=document.createElement('img');c.src=img.src;o.appendChild(c);
if(!SINGLE){var a=document.createElement('a');a.href=img.src;a.target='_blank';a.textContent='open original file';a.onclick=function(e){e.stopPropagation()};o.appendChild(a)}
o.onclick=function(){o.remove()};document.body.appendChild(o)});
document.addEventListener('click',function(ev){var a=ev.target.closest?ev.target.closest('a[data-view]'):null;if(!a)return;var h=a.getAttribute('href')||'';if(h.indexOf('data:')!==0)return;
ev.preventDefault();var w=window.open('','_blank');if(w)try{w.opener=null}catch(e){}fetch(h).then(function(r){return r.blob()}).then(function(b){var u=URL.createObjectURL(b);if(w)w.location.href=u;else location.href=u})});
document.addEventListener('keydown',function(e){if(e.key==='Escape'){var o=document.querySelector('.eln-lightbox');if(o)o.remove()}});
render();if(ROUTED)show();else mark();
function visible(){var t=document.querySelector('.eln-note.active .eln-title');if(!t)return true;var r=t.getBoundingClientRect();
if(r.width<5||r.height<5)return false;var x=r.left+Math.min(r.width/2,40),y=r.top+r.height/2;if(y<0||y>innerHeight||x<0||x>innerWidth)return true;
var e=document.elementFromPoint(x,y);return !!e&&(e===t||t.contains(e))&&getComputedStyle(t).visibility!=='hidden'}
setTimeout(function(){if(!visible()){var o=document.getElementById('eln-obs');if(o){o.disabled=true;console.warn('ELN archive: Obsidian styles hid the page and were switched off')}}},50);
var a=list.querySelector('.eln-item.active');if(a&&a.scrollIntoView)a.scrollIntoView({block:'center'});
})();`;

/* Graph and tag statistics, built on first view from window.ELN_INDEX. */
const VIEWER_EXTRA_JS = String.raw`(function(){
var PAL=['#257de0','#f47230','#00b894','#f2a600','#ee7fac','#008a17','#6a4ce2'],OTHER='#9c9c9c',built={},G=null;
function L(){return window.ELN}
function esc(s){return String(s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function go(e){if(e.h.charAt(0)==='#')location.hash=e.h;else location.href=L().ROOT+e.h}
document.addEventListener('click',function(ev){var a=ev.target.closest?ev.target.closest('a[data-local]'):null;if(!a||ev.ctrlKey||ev.metaKey||ev.shiftKey)return;ev.preventDefault();
var u=new URL(a.href),path=decodeURIComponent(u.pathname),win=/^\/[A-Za-z]:/.test(path)||navigator.platform.indexOf('Win')===0;
if(u.host)path='//'+u.host+path;if(win)path=path.replace(/^\/([A-Za-z]:)/,'$1').replace(/\//g,'\\');
var name=path.split(/[\\\/]/).pop(),root=document.body.getAttribute('data-root')||'';
if(win&&path.indexOf('\\\\')===0){toast('This archive is on a network drive.','Files there are not opened from the browser. Open them from the archive folder <code>'+esc(path)+'</code> or <a href="'+esc(a.href)+'" download>save a copy</a>.');return}
if(win&&a.getAttribute('data-local')==='open'){location.href='eln-open:'+encodeURIComponent(path);
toast('Opening <b>'+esc(name)+'</b> in its program…','If nothing opens, the file opener is not installed on this computer: in Obsidian run the command <b>ELN Archive Export: Install file opener (Windows)</b>, or the installer in the <b>opener</b> folder of the plugin package. Or <a href="#" class="eln-copy">copy the path</a> · <a href="'+esc(a.href)+'" download>save a copy</a>');
var c=document.querySelector('.eln-toast .eln-copy');if(c)c.onclick=function(e){e.preventDefault();copy(path,true)};return}
copy(path,false);
function copy(t,again){try{navigator.clipboard.writeText(t).then(function(){done(true)},function(){done(fallback(t))})}catch(e){done(fallback(t))}
function done(ok){toast(ok?(win?'Path copied. Press <b>Win+R</b>, <b>Ctrl+V</b>, <b>Enter</b>.':'Path copied. In Finder press <b>Cmd+Shift+G</b>, paste, Enter, then open the file.'):'Copy this path to open the file:','<code>'+esc(t)+'</code><br><a href="'+esc(a.href)+'" download>save a copy instead</a>')}}});
function fallback(t){var x=document.createElement('textarea');x.value=t;document.body.appendChild(x);x.select();var ok=false;try{ok=document.execCommand('copy')}catch(e){}x.remove();return ok}
function toast(msg,extra){var o=document.querySelector('.eln-toast');if(o)o.remove();o=document.createElement('div');o.className='eln-toast';
o.innerHTML='<div>'+msg+'</div><div class="eln-toast-path">'+extra+'</div><button type="button">OK</button>';o.querySelector('button').onclick=function(){o.remove()};
document.body.appendChild(o);setTimeout(function(){if(o.parentNode)o.remove()},15000)}
(function(){var e=document.getElementById('eln-warnings'),d=document.getElementById('eln-home-extra');if(!e||!d)return;var w;try{w=JSON.parse(e.textContent)}catch(x){return}if(!w.length)return;
var h='<details><summary>Export warnings ('+w.length+')</summary><ul>';for(var i=0;i<w.length;i++)h+='<li>'+esc(w[i])+'</li>';d.innerHTML=h+'</ul></details>'})();
window.ELN_view=function(id){if(id==='eln-tags'&&!built.tags){built.tags=1;tags()}
if(id==='eln-graph'){if(!built.graph){built.graph=1;graph()}else if(G)G.resize()}};
function tags(){var IDX=L().IDX,c={},none=0;
IDX.forEach(function(e){var tg=e.tg||[];if(!tg.length)none++;tg.forEach(function(t){c[t]=(c[t]||0)+1})});
var list=Object.keys(c).sort(function(a,b){return c[b]-c[a]||a.localeCompare(b)}),max=list.length?c[list[0]]:1;
var h='<h1 class="eln-title">Tags</h1><div class="eln-path">'+list.length+' tags in '+IDX.length+' notes · '+none+(none===1?' note':' notes')+' without tags. Click a tag to list its notes on the left; nested tags (#a/b) also count under #a in the search.</div>';
if(!list.length)h+='<p>No tags in these notes.</p>';else{
h+='<table class="eln-tagtable"><thead><tr><th>Tag</th><th class="eln-num">Notes</th><th></th></tr></thead><tbody>';
list.forEach(function(t){h+='<tr data-tag="'+esc(t)+'"><td><a href="#" class="tag">'+esc(t)+'</a></td><td class="eln-num">'+c[t]+'</td><td class="eln-barcell"><span class="eln-bar" style="width:'+Math.max(1,Math.round(c[t]/max*100))+'%"></span></td></tr>'});
h+='</tbody></table>'}
var art=document.getElementById('eln-tags');art.innerHTML=h;
art.addEventListener('click',function(ev){var tr=ev.target.closest('tr[data-tag]');if(!tr)return;ev.preventDefault();
var on=tr.classList.contains('sel'),rows=art.querySelectorAll('tr.sel');for(var i=0;i<rows.length;i++)rows[i].classList.remove('sel');
L().q.value=on?'':tr.getAttribute('data-tag');if(!on)tr.classList.add('sel');L().render();document.getElementById('eln-side').scrollTop=0})}
function graph(){var LL=L(),IDX=LL.IDX,art=document.getElementById('eln-graph');
var fc={};IDX.forEach(function(e){fc[e.f]=(fc[e.f]||0)+1});
var folders=Object.keys(fc).sort(function(a,b){return fc[b]-fc[a]||a.localeCompare(b)}),col={};
folders.forEach(function(f,i){col[f]=i<PAL.length?PAL[i]:OTHER});
var byId={},nodes=IDX.map(function(e,i){var n={e:e,i:i,deg:0,x:0,y:0,vx:0,vy:0,nb:[]};byId[e.id]=n;return n}),edges=[],seen={};
IDX.forEach(function(e){(e.l||[]).forEach(function(t){var a=byId[e.id],b=byId[t];if(!b||a===b)return;var k=a.i<b.i?a.i+'-'+b.i:b.i+'-'+a.i;if(seen[k])return;seen[k]=1;edges.push([a,b]);a.deg++;b.deg++;a.nb.push(b);b.nb.push(a)})});
var orph=nodes.filter(function(n){return !n.deg}).length,showOrph=edges.length===0;
var leg='';folders.slice(0,PAL.length).forEach(function(f){leg+='<span class="eln-lg"><i style="background:'+col[f]+'"></i>'+esc(f||'/')+' ('+fc[f]+')</span>'});
if(folders.length>PAL.length){var rest=0;folders.slice(PAL.length).forEach(function(f){rest+=fc[f]});leg+='<span class="eln-lg"><i style="background:'+OTHER+'"></i>other folders ('+rest+')</span>'}
art.innerHTML='<h1 class="eln-title">Graph</h1><div class="eln-path">'+nodes.length+' notes · '+edges.length+(edges.length===1?' link':' links')+' · '+orph+(orph===1?' note':' notes')+' without links. Scroll to zoom, drag to move, point at a note to see its links, click to open it. The search on the left highlights notes.</div>'
+'<div class="eln-gbar"><label><input type="checkbox" id="eln-orph"'+(showOrph?' checked':'')+'> show notes without links</label><button type="button" id="eln-fit">fit</button></div>'
+'<div class="eln-legend">'+leg+'</div><div class="eln-gwrap"><canvas></canvas><div class="eln-tip" hidden></div></div>';
var wrap=art.querySelector('.eln-gwrap'),cv=wrap.querySelector('canvas'),cx=cv.getContext('2d'),tip=wrap.querySelector('.eln-tip');
var W=0,H=0,dpr=1,cam={x:0,y:0,k:1},auto=true,hover=null,drag=null,moved=false,alpha=1,running=false;
var cs=getComputedStyle(art),INK=cs.getPropertyValue('--text-normal').trim()||'#222',MUTED=cs.getPropertyValue('--text-muted').trim()||'#888',SURF=cs.getPropertyValue('--background-primary').trim()||'#fff';
function vis(n){return showOrph||n.deg>0}
function rad(n){return 3.5+Math.sqrt(n.deg)*1.6}
nodes.forEach(function(n,i){var r=12*Math.sqrt(i+0.5),a=i*2.39996;n.x=r*Math.cos(a);n.y=r*Math.sin(a)});
function step(){var act=nodes.filter(vis),n=act.length,i,j,a,b,dx,dy,d2,f;
for(i=0;i<n;i++){a=act[i];for(j=i+1;j<n;j++){b=act[j];dx=a.x-b.x;dy=a.y-b.y;d2=dx*dx+dy*dy+0.01;if(d2>160000)continue;f=220/d2;a.vx+=dx*f;a.vy+=dy*f;b.vx-=dx*f;b.vy-=dy*f}}
for(i=0;i<edges.length;i++){a=edges[i][0];b=edges[i][1];if(!vis(a)||!vis(b))continue;dx=b.x-a.x;dy=b.y-a.y;d2=Math.sqrt(dx*dx+dy*dy)+0.01;f=(d2-45)/d2*0.06;a.vx+=dx*f;a.vy+=dy*f;b.vx-=dx*f;b.vy-=dy*f}
for(i=0;i<n;i++){a=act[i];a.vx-=a.x*0.004;a.vy-=a.y*0.004;a.x+=a.vx*alpha;a.y+=a.vy*alpha;a.vx*=0.55;a.vy*=0.55}}
function fit(){var act=nodes.filter(vis);if(!act.length)return;var x0=1e9,y0=1e9,x1=-1e9,y1=-1e9;act.forEach(function(n){x0=Math.min(x0,n.x);y0=Math.min(y0,n.y);x1=Math.max(x1,n.x);y1=Math.max(y1,n.y)});
cam.k=Math.min(4,Math.max(0.05,Math.min((W-60)/Math.max(1,x1-x0),(H-60)/Math.max(1,y1-y0))));cam.x=-(x0+x1)/2*cam.k;cam.y=-(y0+y1)/2*cam.k}
function resize(){W=wrap.clientWidth;H=Math.max(420,Math.min(window.innerHeight-230,900));dpr=window.devicePixelRatio||1;cv.width=W*dpr;cv.height=H*dpr;cv.style.width=W+'px';cv.style.height=H+'px'}
function hits(){var t=LL.tokens();if(!t.length)return null;var m={};IDX.forEach(function(e){if(LL.match(e,t))m[e.id]=1});return m}
function draw(){var m=hits(),k=cam.k;cx.setTransform(dpr,0,0,dpr,0,0);cx.clearRect(0,0,W,H);cx.save();cx.translate(W/2+cam.x,H/2+cam.y);cx.scale(k,k);
var near=hover?{}:null;if(hover){near[hover.e.id]=1;hover.nb.forEach(function(n){near[n.e.id]=1})}
cx.lineWidth=1/k;edges.forEach(function(p){var a=p[0],b=p[1];if(!vis(a)||!vis(b))return;var on=hover&&(a===hover||b===hover);
cx.strokeStyle=on?INK:MUTED;cx.globalAlpha=on?0.8:(hover||m?0.12:0.35);cx.beginPath();cx.moveTo(a.x,a.y);cx.lineTo(b.x,b.y);cx.stroke()});
nodes.forEach(function(n){if(!vis(n))return;var dim=(near&&!near[n.e.id])||(m&&!m[n.e.id]);cx.globalAlpha=dim?0.18:1;cx.beginPath();cx.arc(n.x,n.y,rad(n),0,6.2832);
cx.fillStyle=col[n.e.f];cx.fill();cx.lineWidth=2/k;cx.strokeStyle=SURF;cx.stroke()});
cx.globalAlpha=1;cx.fillStyle=INK;cx.font=(12/k)+'px sans-serif';cx.textAlign='center';cx.textBaseline='top';
nodes.forEach(function(n){if(!vis(n))return;var show=near?near[n.e.id]:(m?m[n.e.id]&&k>0.6:k>=1.4);if(show)cx.fillText(n.e.t,n.x,n.y+rad(n)+2/k)});
cx.restore()}
function loop(){running=true;var t0=performance.now();while(alpha>0.02&&performance.now()-t0<14){step();alpha*=0.985}if(auto)fit();draw();if(alpha>0.02)requestAnimationFrame(loop);else running=false}
function kick(a){alpha=Math.max(alpha,a);if(!running)requestAnimationFrame(loop)}
function world(ev){var r=cv.getBoundingClientRect();return{x:(ev.clientX-r.left-W/2-cam.x)/cam.k,y:(ev.clientY-r.top-H/2-cam.y)/cam.k,px:ev.clientX-r.left,py:ev.clientY-r.top}}
function pick(w){var best=null,bd=1e9;nodes.forEach(function(n){if(!vis(n))return;var dx=n.x-w.x,dy=n.y-w.y,d=Math.sqrt(dx*dx+dy*dy),lim=rad(n)+5/cam.k;if(d<lim&&d<bd){bd=d;best=n}});return best}
cv.addEventListener('mousedown',function(ev){drag={x:ev.clientX,y:ev.clientY,cx:cam.x,cy:cam.y};moved=false});
window.addEventListener('mouseup',function(){if(drag&&!moved&&hover)go(hover.e);drag=null;cv.style.cursor=hover?'pointer':'grab'});
cv.addEventListener('mousemove',function(ev){if(drag){var dx=ev.clientX-drag.x,dy=ev.clientY-drag.y;if(Math.abs(dx)+Math.abs(dy)>3){moved=true;auto=false}
if(moved){cam.x=drag.cx+dx;cam.y=drag.cy+dy;cv.style.cursor='grabbing';tip.hidden=true;draw();return}}
var w=world(ev),n=pick(w);if(n!==hover){hover=n;draw()}cv.style.cursor=n?'pointer':'grab';
if(n){tip.hidden=false;tip.innerHTML='<b>'+esc(n.e.t)+'</b><br>'+esc(n.e.f||'/')+' · '+n.deg+' link'+(n.deg===1?'':'s')+((n.e.tg||[]).length?'<br>'+esc(n.e.tg.join(' ')):'');
tip.style.left=Math.min(w.px+14,W-tip.offsetWidth-6)+'px';tip.style.top=Math.min(w.py+14,H-tip.offsetHeight-6)+'px'}else tip.hidden=true});
cv.addEventListener('mouseleave',function(){if(hover){hover=null;draw()}tip.hidden=true});
cv.addEventListener('wheel',function(ev){ev.preventDefault();auto=false;var r=cv.getBoundingClientRect(),px=ev.clientX-r.left-W/2,py=ev.clientY-r.top-H/2,
k2=Math.min(8,Math.max(0.03,cam.k*Math.exp(-ev.deltaY*0.0015)));cam.x=px-(px-cam.x)*k2/cam.k;cam.y=py-(py-cam.y)*k2/cam.k;cam.k=k2;draw()},{passive:false});
art.querySelector('#eln-orph').addEventListener('change',function(e){showOrph=e.target.checked;auto=true;kick(0.5)});
art.querySelector('#eln-fit').addEventListener('click',function(){auto=true;fit();draw()});
LL.q.addEventListener('input',function(){if(art.classList.contains('active'))draw()});
window.addEventListener('resize',function(){if(art.classList.contains('active')){resize();if(auto)fit();draw()}});
G={resize:function(){resize();if(auto)fit();draw()}};resize();kick(1)}
})();`;

/* ------------------------------------------------------------------ Windows file opener
 * Browsers may not start programs. A one-time per-user install (no admin) registers the
 * eln-open: link type; archive pages then open .mnova/.cdx/… in the program Windows has
 * for that file type. Safety: only files inside an ELN archive (a parent folder holds
 * the .eln-archive marker) and only the file types listed below.
 */
const OPENER_EXT = ['cdx', 'cdxml', 'mnova'];

const OPENER_JSCRIPT = String.raw`// ELN archive file opener (JScript, run by wscript.exe). Opens eln-open: links from
// ELN Archive Export pages in the program Windows uses for the file type.
// Opens a file only if ALL hold:
//  - its type is ${OPENER_EXT.map((e) => '.' + e).join(', ')};
//  - it is on a local disk (no network or WebDAV paths, no device paths, streams or short names);
//  - it lies in the "vault" folder of an archive (the archive folder holds the ".eln-archive" marker)
//    and is listed in that archive's SHA256SUMS.txt (a listing written by the export, not a signature).
// Messages never repeat text from the link.
var ALLOWED = {${OPENER_EXT.map((e) => `'${e}':1`).join(',')}};
var sh = new ActiveXObject('WScript.Shell');
function fail(msg) { sh.Popup(msg, 0, 'ELN archive', 48); WScript.Quit(1); }
function nameOf(x) { x = String(x); x = x.slice(Math.max(x.lastIndexOf('\\'), x.lastIndexOf('/')) + 1); return x.length > 60 ? x.slice(0, 57) + '...' : x; }
var BAD = 'This link cannot be opened.';
var LOCAL = 'Only files on a local disk are opened from archives.';
if (WScript.Arguments.length !== 1) fail(BAD);
var u = String(WScript.Arguments(0));
if (!/^eln-open:/i.test(u)) fail(BAD);
var p;
try { p = decodeURIComponent(u.slice(9)); } catch (e) { fail(BAD); }
p = p.replace(/^\/+/, '').replace(/\//g, '\\');
if (!/^[A-Za-z]:\\[^\x00-\x1f:*?"<>|~]+$/.test(p)) fail(LOCAL);
if (/\\\.\.?(\\|$)/.test(p) || /[. ]$/.test(p) || /\\\\/.test(p)) fail(BAD);
var m = /\.([^.\\]+)$/.exec(p);
var ext = m ? m[1].toLowerCase() : '';
if (!ALLOWED[ext]) fail('Only ${OPENER_EXT.map((e) => '.' + e).join(', ')} files are opened from archives.');
var fso = new ActiveXObject('Scripting.FileSystemObject');
var dt = -1;
try { dt = fso.GetDrive(fso.GetDriveName(p)).DriveType; } catch (e) { fail(LOCAL); }
if (dt !== 1 && dt !== 2) fail(LOCAL);
if (!fso.FileExists(p)) fail('File not found: ' + nameOf(p));
var root = null, dir = fso.GetParentFolderName(p);
while (dir) { if (fso.FileExists(dir + '\\.eln-archive')) { root = dir; break; } var up = fso.GetParentFolderName(dir); if (!up || up === dir) break; dir = up; }
if (!root) fail('Only files inside an ELN archive folder are opened (' + nameOf(p) + ').');
var rel = p.slice(root.length + 1).replace(/\\/g, '/');
if (rel.toLowerCase().indexOf('vault/') !== 0) fail('Only files in the vault folder of an archive are opened (' + nameOf(p) + ').');
var listed = false;
try {
  var st = new ActiveXObject('ADODB.Stream');
  st.Type = 2; st.Charset = 'utf-8'; st.Open(); st.LoadFromFile(root + '\\SHA256SUMS.txt');
  var lines = st.ReadText(-1).split(/\r?\n/); st.Close();
  for (var i = 0; i < lines.length; i++) { if (lines[i].slice(66).toLowerCase() === rel.toLowerCase()) { listed = true; break; } }
} catch (e) { fail('Cannot read the checksum list of this archive.'); }
if (!listed) fail('This file is not part of the archive (' + nameOf(p) + ').');
new ActiveXObject('Shell.Application').ShellExecute(p, '', fso.GetParentFolderName(p), 'open', 1);
`;

function openerInstallCmd() {
  return [
    '@echo off',
    'rem Installs the "eln-open:" link type for the current Windows user (no admin rights needed).',
    'rem Archive pages can then open .cdx, .cdxml and .mnova files in ChemDraw / MestReNova.',
    'set "D=%LOCALAPPDATA%\\ELNArchive"',
    'if not exist "%D%" mkdir "%D%"',
    'if not exist "%D%\\eln-open.js" goto :copy',
    'fc /b "%~dp0eln-open.js" "%D%\\eln-open.js" >nul && goto :copy',
    'echo A different eln-open.js is already installed in %D%.',
    'choice /m "Replace it with the one from this folder"',
    'if errorlevel 2 exit /b 1',
    ':copy',
    'copy /y "%~dp0eln-open.js" "%D%\\eln-open.js" >nul || goto :err',
    'reg add "HKCU\\Software\\Classes\\eln-open" /ve /d "URL:ELN archive file" /f >nul || goto :err',
    'reg add "HKCU\\Software\\Classes\\eln-open" /v "URL Protocol" /d "" /f >nul || goto :err',
    'reg add "HKCU\\Software\\Classes\\eln-open\\shell\\open\\command" /ve /d "\\"%SystemRoot%\\System32\\wscript.exe\\" //nologo //E:jscript \\"%D%\\eln-open.js\\" \\"%%1\\"" /f >nul || goto :err',
    'echo.',
    'echo Done. Click a .mnova or .cdx card in the archive; the browser asks once whether to open it.',
    'echo To remove: run "Uninstall file opener (Windows).cmd" or the Obsidian command.',
    'pause',
    'exit /b 0',
    ':err',
    'echo Installation failed.',
    'pause',
    'exit /b 1',
    '',
  ].join('\r\n');
}

function openerUninstallCmd() {
  return [
    '@echo off',
    'reg delete "HKCU\\Software\\Classes\\eln-open" /f >nul 2>nul',
    'del /q "%LOCALAPPDATA%\\ELNArchive\\eln-open.js" >nul 2>nul',
    'rmdir "%LOCALAPPDATA%\\ELNArchive" >nul 2>nul',
    'echo The eln-open: link type was removed.',
    'pause',
    '',
  ].join('\r\n');
}

/* ------------------------------------------------------------------ IO (Node) */

function createNodeIo(app, root) {
  const adapter = app.vault.adapter;
  const abs = (rel) => path.join(root, ...rel.split('/'));
  const vaultAbs = (p) => (adapter.getFullPath ? adapter.getFullPath(p) : path.join(adapter.getBasePath(), p));
  const mkdirFor = (p) => fs.promises.mkdir(path.dirname(p), { recursive: true });
  const hashFile = (p) => new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(p).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
  return {
    root,
    async writeFile(rel, data) {
      const p = abs(rel);
      await mkdirFor(p);
      await fs.promises.writeFile(p, data);
      return crypto.createHash('sha256').update(data).digest('hex');
    },
    async copyFromVault(vaultPath, rel) {
      const src = vaultAbs(vaultPath);
      const dst = abs(rel);
      await mkdirFor(dst);
      await fs.promises.copyFile(src, dst);
      try { const st = await fs.promises.stat(src); await fs.promises.utimes(dst, st.atime, st.mtime); } catch { /* keep copy */ }
      return hashFile(dst);
    },
    async openStream(rel) {
      const p = abs(rel);
      await mkdirFor(p);
      const ws = fs.createWriteStream(p);
      const h = crypto.createHash('sha256');
      let failed = null;
      ws.on('error', (e) => { failed = e; });
      const write = (s) => new Promise((resolve, reject) => {
        if (failed) return reject(failed);
        h.update(s);
        if (ws.write(s)) resolve(); else ws.once('drain', resolve);
      });
      return {
        write,
        async writeVaultBase64(vaultPath) {
          let rest = Buffer.alloc(0);
          for await (const chunk of fs.createReadStream(vaultAbs(vaultPath), { highWaterMark: 3 * 65536 })) {
            const buf = rest.length ? Buffer.concat([rest, chunk]) : chunk;
            const n = buf.length - (buf.length % 3);
            await write(buf.subarray(0, n).toString('base64'));
            rest = buf.subarray(n);
          }
          if (rest.length) await write(rest.toString('base64'));
        },
        close: () => new Promise((resolve, reject) => {
          if (failed) return reject(failed);
          ws.end(() => (failed ? reject(failed) : resolve(h.digest('hex'))));
        }),
      };
    },
  };
}

/** Split notes into one group per first-level subfolder of each exported folder; notes directly in it form "<folder> (top level)". */
function splitGroups(files, scope) {
  const roots = scope.filter((x) => !/\.md$/i.test(x));
  const map = new Map();
  for (const f of files) {
    const root = roots.filter((r) => f.path.startsWith(r + '/')).sort((a, b) => b.length - a.length)[0] || '';
    const rest = root ? f.path.slice(root.length + 1) : f.path;
    const i = rest.indexOf('/');
    const key = i < 0 ? root : (root ? root + '/' : '') + rest.slice(0, i);
    const rootName = root ? root.split('/').pop() : 'Vault';
    let name = i < 0 ? `${rootName} (top level)` : rest.slice(0, i);
    if (roots.length > 1 && i >= 0) name = `${rootName} - ${name}`;
    if (!map.has(key)) map.set(key, { path: key, name, files: [] });
    map.get(key).files.push(f);
  }
  const out = Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const used = new Set();
  for (const g of out) { let n = g.name; for (let k = 2; used.has(safeName(n).toLowerCase()); k++) n = `${g.name} (${k})`; g.name = n; used.add(safeName(n).toLowerCase()); }
  return out;
}

function safeName(n) { return String(n).replace(/[\\/:*?"<>|]/g, '_').replace(/[. ]+$/, '') || 'archive'; }

/** Small start page for a split backup: links to the archives of the subfolders (no scripts). */
function splitIndexHtml(label, parts, single, path) {
  const rows = parts.map((p) => {
    const href = single ? encodeURIComponent(path.basename(p.out)) : encodeURIComponent(path.basename(p.out)) + '/index.html';
    return `<li><a href="${href}">${escapeHtml(p.name)}</a> <span>${p.notes} notes</span></li>`;
  }).join('');
  return `<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">`
    + `<title>${escapeHtml(label)} — frozen ${stamp(new Date())}</title><style>body{font-family:-apple-system,"Segoe UI",sans-serif;max-width:640px;margin:40px auto;padding:0 20px;color:#222}`
    + `li{margin:6px 0;font-size:18px}span{color:#888;font-size:14px;margin-left:8px}a{color:#5a4bc4}</style></head><body>`
    + `<h1>${escapeHtml(label)} — frozen ${stamp(new Date())}</h1><p>One archive per folder:</p><ul>${rows}</ul></body></html>\n`;
}

function runReg(args) {
  return new Promise((resolve, reject) => {
    childProcess.execFile('reg', args, { windowsHide: true }, (err, stdout, stderr) => (err ? reject(new Error(String(stderr || err.message).trim())) : resolve()));
  });
}

function uniqueOutput(parent, base, ext) {
  let name = base + ext;
  for (let i = 2; fs.existsSync(path.join(parent, name)); i++) name = `${base} (${i})${ext}`;
  return path.join(parent, name);
}

/* ------------------------------------------------------------------ exporter */

class ArchiveExporter {
  constructor(app, settings, io, options = {}) {
    this.app = app;
    this.s = settings;
    this.io = io;
    this.mode = options.mode || settings.mode;
    this.render = options.render || defaultRender;
    this.doc = options.doc || document;
    this.onProgress = options.onProgress || (() => {});
    this.title = options.title || `${app.vault.getName()} archive`;
    this.outName = options.outName || 'archive.html';
    this.cancelled = false;
    this.warnings = [];
    this.hashes = new Map();
    this.copied = new Map();
    this.index = [];
    this.resourceMap = null;
  }

  cancel() { this.cancelled = true; }

  warn(msg) { if (this.warnings.length < 500) this.warnings.push(msg); }

  /* ---------- resolution ---------- */

  resolve(linkpath, sourcePath) {
    if (!linkpath) return null;
    const mc = this.app.metadataCache;
    const vault = this.app.vault;
    for (const cand of [linkpath, safeDecode(linkpath)]) {
      const f = mc.getFirstLinkpathDest(cand, sourcePath)
        || vault.getAbstractFileByPath(cand)
        || vault.getAbstractFileByPath(cand + '.md');
      if (f && f instanceof TFile) return f;
    }
    return null;
  }

  resourceLookup(src) {
    if (!this.resourceMap) {
      this.resourceMap = new Map();
      for (const f of this.app.vault.getFiles()) {
        if (f.extension === 'md') continue;
        try { this.resourceMap.set(safeDecode(this.app.vault.getResourcePath(f).split('?')[0]), f); } catch { /* skip */ }
      }
    }
    return this.resourceMap.get(safeDecode(String(src).split('?')[0])) || null;
  }

  /* ---------- mode-specific links ---------- */

  noteHref(dest, subpath, ctx) {
    const heading = subpath && !subpath.startsWith('^') ? subpath : '';
    if (this.mode === 'single') {
      const id = this.noteIds.get(dest.path);
      if (!id) return null;
      return '#' + encodeURIComponent(heading ? `${id}::${heading}` : id);
    }
    const page = this.pagePaths.get(dest.path);
    if (!page) return null;
    return encodeHref(relPath(ctx.pageDir, page)) + (heading ? '#' + encodeURIComponent(heading) : '');
  }

  headingId(ctx, text) { return this.mode === 'single' ? `${ctx.noteId}::${text}` : text; }

  /** href/src for a vault file, or null if it is not included. kind: image | media | attachment */
  async fileHref(file, ctx, kind) {
    const s = this.s;
    if (kind === 'attachment' && !s.copyLinkedFiles) return null;
    if (this.mode === 'single') {
      if (kind !== 'image' && file.stat.size > s.maxEmbedAttachmentMB * 1024 * 1024) {
        this.warn(`${file.path}: ${fmtSize(file.stat.size)} > ${s.maxEmbedAttachmentMB} MB, not embedded`);
        return null;
      }
      const mime = MIME[file.extension.toLowerCase()] || 'application/octet-stream';
      ctx.embeds.push({ path: file.path, mime });
      return `${EMBED_TOKEN}${ctx.embeds.length - 1}__`;
    }
    const target = 'vault/' + file.path;
    if (!this.copied.has(file.path)) {
      this.copied.set(file.path, target);
      this.hashes.set(target, await this.io.copyFromVault(file.path, target));
    }
    return encodeHref(relPath(ctx.pageDir, target));
  }

  /* ---------- DOM rewrite ---------- */

  async rewrite(el, file, ctx) {
    const doc = el.ownerDocument;
    el.querySelectorAll('script, .markdown-embed-link, .copy-code-button, .edit-block-button').forEach((n) => n.remove());
    el.querySelectorAll('.callout.is-collapsed').forEach((c) => c.classList.remove('is-collapsed'));
    el.querySelectorAll('.callout-content').forEach((c) => c.style.removeProperty('display'));
    el.querySelectorAll('[contenteditable]').forEach((n) => n.removeAttribute('contenteditable'));

    // form state → attributes, so it survives serialisation
    el.querySelectorAll('input').forEach((i) => {
      if (i.type === 'checkbox' || i.type === 'radio') { if (i.checked) i.setAttribute('checked', ''); else i.removeAttribute('checked'); }
      else i.setAttribute('value', i.value);
      i.setAttribute('disabled', '');
    });
    el.querySelectorAll('textarea').forEach((t) => { t.textContent = t.value; t.setAttribute('disabled', ''); });
    el.querySelectorAll('select').forEach((sel) => {
      Array.from(sel.options).forEach((o) => { if (o.selected) o.setAttribute('selected', ''); else o.removeAttribute('selected'); });
      sel.setAttribute('disabled', '');
    });

    // canvases (charts) → images
    for (const c of Array.from(el.querySelectorAll('canvas'))) {
      try {
        const img = doc.createElement('img');
        img.src = c.toDataURL('image/png');
        img.width = c.width; img.className = 'eln-zoom';
        c.replaceWith(img);
      } catch (e) { this.warn(`${file.path}: canvas not exported (${e.message})`); }
    }

    // embeds ![[...]]
    for (const span of Array.from(el.querySelectorAll('.internal-embed'))) {
      if (!span.isConnected) continue;
      const src = (span.getAttribute('src') || '').split('|')[0].trim();
      if (!src) continue;
      const { path: lp } = splitLink(src);
      const dest = lp ? this.resolve(lp, file.path) : null;
      if (!dest) {
        // a file the note links to but the vault does not contain (e.g. spectrum not exported yet)
        const miss = doc.createElement('span');
        miss.className = 'eln-outside';
        miss.title = 'This file was not in the vault at export time';
        miss.textContent = `${src} (file not in vault)`;
        span.replaceWith(miss);
        this.warn(`${file.path}: file not in vault: ${src}`);
        continue;
      }
      const ext = dest.extension.toLowerCase();
      if (ext === 'md') {
        if (!span.querySelector('.markdown-embed-content, .markdown-preview-view')) {
          const a = doc.createElement('a');
          a.className = 'internal-link';
          a.setAttribute('data-href', src);
          a.textContent = span.getAttribute('alt') || dest.basename;
          span.replaceWith(a);
        }
        continue;
      }
      const old = span.querySelector('img, video, audio');
      const width = span.getAttribute('width') || (old && old.getAttribute('width'));
      const height = span.getAttribute('height') || (old && old.getAttribute('height'));
      const alt = span.getAttribute('alt');
      const kind = IMAGE_EXT.has(ext) ? 'image' : (VIDEO_EXT.has(ext) || AUDIO_EXT.has(ext)) ? 'media' : 'attachment';
      const href = await this.fileHref(dest, ctx, kind);
      const box = doc.createElement('span');
      box.className = span.className;
      if (!href) {
        span.replaceWith(this.fileCard(doc, span, dest, null));
        continue;
      } else if (kind === 'image') {
        const img = doc.createElement('img');
        img.setAttribute('src', href);
        img.setAttribute('alt', alt && alt !== dest.name ? alt : dest.name);
        img.setAttribute('loading', 'lazy');
        img.className = 'eln-zoom';
        if (width) img.setAttribute('width', width);
        if (height) img.setAttribute('height', height);
        box.appendChild(img);
      } else if (kind === 'media') {
        const m = doc.createElement(VIDEO_EXT.has(ext) ? 'video' : 'audio');
        m.setAttribute('src', href);
        m.setAttribute('controls', '');
        m.setAttribute('preload', 'none');
        if (width) m.setAttribute('width', width);
        box.appendChild(m);
      } else {
        span.replaceWith(this.fileCard(doc, span, dest, href));
        continue;
      }
      span.replaceWith(box);
    }

    // other images: Markdown ![](...), plugin output (app://, blob:)
    for (const img of Array.from(el.querySelectorAll('img'))) {
      const src = img.getAttribute('src') || '';
      if (!src || src.startsWith('data:') || src.startsWith(EMBED_TOKEN) || src.startsWith('vault/') || src.startsWith('../')) continue;
      if (img.classList.contains('eln-zoom') && !/^(app|capacitor|blob|file):/.test(src)) continue;
      img.classList.add('eln-zoom');
      img.setAttribute('loading', 'lazy');
      if (/^https?:/.test(src)) {
        // the archive never loads anything from the internet: keep a link to the web image instead
        const a = img.ownerDocument.createElement('a');
        a.setAttribute('href', src);
        a.textContent = `[web image: ${img.getAttribute('alt') || src.split('/').pop().slice(0, 60)}]`;
        img.replaceWith(a);
        this.warn(`${file.path}: web image not archived, kept as link: ${src.slice(0, 120)}`);
        continue;
      }
      const f = this.resourceLookup(src) || this.resolve(safeDecode(src.split('?')[0]), file.path);
      if (f) {
        const href = await this.fileHref(f, ctx, 'image');
        if (href) { img.setAttribute('src', href); continue; }
      }
      // only images that plugins drew in memory (blob:) are embedded; any other URL (file:, app:// outside
      // the vault …) is dropped, so a note cannot pull files from elsewhere on the computer into the archive
      if (src.startsWith('blob:')) {
        try { img.setAttribute('src', await urlToDataUrl(src, 20 * 1024 * 1024, 'image/')); continue; } catch { /* fall through */ }
      }
      img.removeAttribute('src');
      img.setAttribute('alt', `[image not exported: ${src.slice(0, 80)}]`);
      this.warn(`${file.path}: image not exported (not a vault file): ${src.slice(0, 120)}`);
    }

    // iframes (web viewers, apps) cannot be frozen
    el.querySelectorAll('iframe').forEach((fr) => {
      const src = fr.getAttribute('src') || '';
      const box = doc.createElement('span');
      box.className = 'eln-outside';
      box.textContent = `[embedded content not archived${/^https?:/.test(src) ? ': ' + src : ''}]`;
      fr.replaceWith(box);
    });

    // internal links
    for (const a of Array.from(el.querySelectorAll('a.internal-link'))) {
      const target = a.getAttribute('data-href') || a.getAttribute('href') || '';
      const { path: lp, subpath } = splitLink(target);
      const dest = lp ? this.resolve(lp, file.path) : file;
      a.removeAttribute('target');
      a.removeAttribute('rel');
      let href = null;
      if (dest && dest.extension === 'md') href = this.noteHref(dest, subpath, ctx);
      else if (dest) href = await this.fileHref(dest, ctx, IMAGE_EXT.has(dest.extension.toLowerCase()) ? 'image' : 'attachment');
      if (href && dest.extension !== 'md') { this.setFileLink(a, dest, href); continue; }
      if (href) { a.setAttribute('href', href); continue; }
      const span = doc.createElement('span');
      span.className = dest ? 'eln-outside' : 'eln-unresolved';
      span.title = dest ? `${dest.path} is not in this archive` : `not found: ${target}`;
      while (a.firstChild) span.appendChild(a.firstChild);
      a.replaceWith(span);
    }

    this.sanitize(el);

    // headings get ids so [[note#heading]] links work
    el.querySelectorAll('h1, h2, h3, h4, h5, h6').forEach((h) => {
      const text = h.getAttribute('data-heading') || h.textContent.trim();
      if (text) h.id = this.headingId(ctx, text);
    });
  }

  /** Archive pages must not run anything that came from note content or plugin output. */
  sanitize(el) {
    el.querySelectorAll('script, object, embed, applet, meta, base, link, frame, frameset, noscript, template, portal, '
      + 'xmp, noembed, noframes, plaintext, animate, set, animateMotion, animateTransform, handler, listener').forEach((n) => n.remove());
    el.querySelectorAll('form').forEach((f) => f.replaceWith(...Array.from(f.childNodes)));
    el.querySelectorAll('style').forEach((st) => { if (/<|@import/i.test(st.textContent || '')) st.remove(); });
    const URL_ATTRS = new Set(['href', 'xlink:href', 'src', 'action', 'formaction', 'data', 'poster', 'background', 'ping', 'codebase', 'cite', 'longdesc']);
    const ok = (v) => {
      const t = stripControls(v);
      if (t.startsWith(EMBED_TOKEN) || t.startsWith('#') || t === '') return true;
      if (/^(https?:|mailto:)/i.test(t)) return true;
      if (/^data:image\/(png|jpe?g|gif|webp|avif|bmp);/i.test(t)) return true;
      return !/^[a-z][a-z0-9+.-]*:/i.test(t); // relative link inside the archive
    };
    for (const n of Array.from(el.querySelectorAll('*'))) {
      for (const at of Array.from(n.attributes)) {
        const name = at.name.toLowerCase();
        if (name.startsWith('on') || name === 'srcset' || name === 'srcdoc' || name === 'formaction') n.removeAttribute(at.name);
        else if (URL_ATTRS.has(name) && !ok(at.value)) n.removeAttribute(at.name);
      }
    }
  }

  /* ---------- page pieces ---------- */

  /** Obsidian-style file card (same classes, so the theme styles it), wrapped in a link. */
  fileCard(doc, span, dest, href) {
    const card = doc.createElement('span');
    card.className = 'internal-embed file-embed mod-generic is-loaded';
    // spans, not divs: a <div> inside <p><a> is split apart by the HTML parser when the page is loaded
    const icon = doc.createElement('span');
    icon.className = 'file-embed-icon';
    const oldIcon = span.querySelector('.file-embed-icon svg');
    // the icon as nodes, not as HTML text: a copy of Obsidian's icon, else the standard file icon
    icon.appendChild(oldIcon ? doc.importNode(oldIcon, true)
      : doc.importNode(new DOMParser().parseFromString(FILE_ICON_SVG, 'image/svg+xml').documentElement, true));
    const title = doc.createElement('span');
    title.className = 'file-embed-title';
    title.textContent = dest.name + (href ? '' : ' (not in archive)');
    card.append(icon, title);
    card.title = `${dest.name} · ${fmtSize(dest.stat.size)}`;
    if (!href) { card.classList.add('eln-missing-file'); return card; }
    const a = doc.createElement('a');
    a.className = 'eln-file-link';
    this.setFileLink(a, dest, href);
    a.appendChild(card);
    return a;
  }

  /** Folder mode: open in a new tab (PDF, text) or let the browser save it (.mnova, .cdx).
      One-file mode: data: links must be downloads; viewable types are opened by viewer.js. */
  setFileLink(a, dest, href) {
    const ext = dest.extension.toLowerCase();
    a.setAttribute('href', href);
    if (href.startsWith(EMBED_TOKEN)) {
      a.setAttribute('download', dest.name);
      if (VIEWABLE_EXT.has(ext) || (IMAGE_EXT.has(ext) && ext !== 'svg')) a.setAttribute('data-view', '1');
    } else if (VIEWABLE_EXT.has(ext) || (IMAGE_EXT.has(ext) && ext !== 'svg')) {
      a.setAttribute('target', '_blank');
    } else {
      // a browser may not start programs: viewer.js hands .cdx/.cdxml/.mnova to the eln-open: opener;
      // other files are simply saved (downloaded) by the browser
      if (OPENER_EXT.includes(ext)) a.setAttribute('data-local', 'open');
      else a.setAttribute('download', dest.name);
    }
  }

  propsTable(file) {
    const fm = (this.app.metadataCache.getFileCache(file) || {}).frontmatter;
    if (!fm) return '';
    const rows = Object.keys(fm).filter((k) => k !== 'position')
      .map((k) => `<tr><th>${escapeHtml(k)}</th><td>${escapeHtml(fmValue(fm[k]))}</td></tr>`).join('');
    return rows ? `<table class="eln-props">${rows}</table>` : '';
  }

  noteHeader(file, el) {
    // the note usually starts with "# <file name>": then that heading is the title, no second one
    const first = el && el.querySelector('h1');
    const dup = first && first.textContent.trim() === file.basename.trim() && !first.previousElementSibling && (!first.parentElement || first.parentElement === el || !first.parentElement.previousElementSibling);
    if (dup) first.classList.add('eln-title');
    return (dup ? '' : `<h1 class="eln-title">${escapeHtml(file.basename)}</h1>`)
      + `<div class="eln-path">${escapeHtml(file.parent && file.parent.path !== '/' ? file.parent.path : '')}</div>`
      + this.propsTable(file);
  }

  noteFooter(file, md, sourceHref) {
    const parts = [`${escapeHtml(file.path)}`, `created ${fmtDate(file.stat.ctime)}`, `modified ${fmtDate(file.stat.mtime)}`];
    if (sourceHref) parts.push(`<a href="${escapeHtml(sourceHref)}">Markdown source</a>`);
    let html = `<div class="eln-meta">${parts.join(' · ')}</div>`;
    if (this.s.includeSources && this.mode === 'single') {
      html += `<details class="eln-src"><summary class="eln-meta">Markdown source</summary><pre>${escapeHtml(md)}</pre></details>`;
    }
    return html;
  }

  bodyAttrs(extra) {
    let cls = this.bodyClass;
    return `class="${escapeHtml(cls + ' ' + (extra || ''))}" style="${escapeHtml(this.bodyStyle)}"`;
  }

  sideHtml(rootHref) {
    const base = rootHref.startsWith('#') ? '' : rootHref;
    return `<aside id="eln-side"><div class="eln-side-head"><a href="${escapeHtml(rootHref)}">${escapeHtml(this.title)}</a>`
      + `<div class="eln-side-sub">frozen ${escapeHtml(fmtDate(this.started))} · ${this.files.length} notes</div>`
      + `<div class="eln-tabs"><a href="${escapeHtml(base)}#eln-home">Home</a><a href="${escapeHtml(base)}#eln-tags">Tags</a><a href="${escapeHtml(base)}#eln-graph">Graph</a></div>`
      + `<input id="eln-q" type="search" placeholder="Search title and text…" autocomplete="off">`
      + `<div class="eln-tree-bar"><select id="eln-sort" title="Sort order">`
      + `<option value="az">File name (A to Z)</option><option value="za">File name (Z to A)</option>`
      + `<option value="mnew">Modified time (new to old)</option><option value="mold">Modified time (old to new)</option>`
      + `<option value="cnew">Created time (new to old)</option><option value="cold">Created time (old to new)</option>`
      + `</select><button type="button" id="eln-fold" title="Collapse / expand all folders">⇕</button></div></div><nav id="eln-list"></nav></aside>`;
  }

  homeHtml() {
    const folders = parseList(this.s.folders);
    return `<h1 class="eln-title">${escapeHtml(this.title)}</h1>`
      + `<p>Read-only copy of <b>${this.files.length}</b> notes from the Obsidian vault <b>${escapeHtml(this.app.vault.getName())}</b>, `
      + `exported ${escapeHtml(fmtDate(this.started))}${folders.length ? ` (folders: ${escapeHtml(this.scopeLabel || folders.join(', '))})` : ''}.</p>`
      + `<p>Pick a note on the left or search titles and text. Click an image to see it full size. `
      + `Images are the original files, not re-compressed.</p>`;
  }

  /* ---------- main loop ---------- */

  async run(files) {
    this.started = Date.now();
    this.files = files;
    const body = this.doc.body;
    // only the theme class: other body classes switch on Obsidian's window layout (ribbon, full screen, …)
    let cls = body.className.split(/\s+/).filter((c) => /^theme-(light|dark)$/.test(c));
    if (this.s.forceLightTheme) cls = cls.filter((c) => c !== 'theme-dark').concat(cls.includes('theme-light') ? [] : ['theme-light']);
    this.bodyClass = cls.join(' ');
    this.bodyStyle = body.getAttribute('style') || '';
    this.noteIds = new Map(files.map((f, i) => [f.path, `n${i + 1}`]));
    this.pagePaths = new Map(files.map((f) => [f.path, 'notes/' + f.path.replace(/\.md$/i, '.html')]));
    await this.waitForDataview();

    const host = this.doc.createElement('div');
    host.className = 'eln-archive-host';
    // hidden, 900 px wide rendering area: styles.css, class eln-archive-host
    body.appendChild(host);

    let stream = null;
    try {
      if (this.mode === 'single') {
        stream = await this.io.openStream(this.outName);
        const csp = `default-src 'none'; script-src ${await sha256Source(VIEWER_EXTRA_JS)} ${await sha256Source(VIEWER_JS)}; `
          + "style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; connect-src data:; form-action 'none'; base-uri 'none'";
        await stream.write(`<!DOCTYPE html>\n<html lang="en" class="js"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}">`
          + `<meta name="viewport" content="width=device-width,initial-scale=1">`
          + `<meta name="generator" content="ELN Archive Export"><title>${escapeHtml(this.title)}</title>`
          // Obsidian CSS is appended at the end of the file (collected after all plugins rendered); keep page usable meanwhile
          + `<style>${LAYER_ORDER}${GUARD_CSS}${FALLBACK_CSS}${ARCHIVE_CSS}</style></head>\n<body ${this.bodyAttrs()} data-mode="single">`
          + `<div id="eln-app">${this.sideHtml('#eln-home')}<main id="eln-main">\n`
          + `<article class="eln-note markdown-preview-view markdown-rendered" id="eln-home">${this.homeHtml()}<div id="eln-home-extra"></div></article>\n<article class="eln-note" id="eln-tags"></article><article class="eln-note" id="eln-graph"></article>\n`);
      }

      for (let i = 0; i < files.length; i++) {
        if (this.cancelled) break;
        const f = files[i];
        this.onProgress(i, files.length, f.path);
        try {
          await this.exportNote(f, host, stream);
        } catch (e) {
          console.error('[eln-archive]', f.path, e);
          this.warn(`${f.path}: ${e && e.message ? e.message : e} — note skipped`);
          if (stream) await stream.write(`<article class="eln-note" id="${escapeHtml(this.noteIds.get(f.path))}"><h1>${escapeHtml(f.basename)}</h1><p class="eln-unresolved">Export failed: ${escapeHtml(e && e.message)}</p></article>\n`);
        }
        await sleep(0);
      }
      this.onProgress(files.length, files.length, 'styles, index, checksums…');

      const css = await collectCss(this.doc, this.s.embedFonts);
      const indexJs = 'window.ELN_INDEX=' + safeJson(this.index) + ';';

      if (this.mode === 'single') {
        await stream.write(`</main></div>\n<style id="eln-obs">${LAYER_ORDER}${css}</style><style>${ARCHIVE_CSS}</style>\n`
          + `<script type="application/json" id="eln-index">${safeJson(this.index)}</script>\n`
          + `<script type="application/json" id="eln-warnings">${safeJson(this.warnings.slice(0, 200))}</script>\n`
          + `<script>${VIEWER_EXTRA_JS}</script>\n<script>${VIEWER_JS}</script>\n</body></html>\n`);
        const hash = await stream.close();
        stream = null;
        this.hashes.set(this.outName, hash);
      } else {
        this.hashes.set('obsidian.css', await this.io.writeFile('obsidian.css', LAYER_ORDER + css));
        this.hashes.set('style.css', await this.io.writeFile('style.css', LAYER_ORDER + GUARD_CSS + FALLBACK_CSS + ARCHIVE_CSS));
        this.hashes.set('search-index.js', await this.io.writeFile('search-index.js', indexJs));
        this.hashes.set('viewer.js', await this.io.writeFile('viewer.js', VIEWER_EXTRA_JS + '\n' + VIEWER_JS));
        this.hashes.set('index.html', await this.io.writeFile('index.html', this.folderIndexHtml()));
        this.hashes.set('.eln-archive', await this.io.writeFile('.eln-archive', `ELN Archive Export ${fmtDate(this.started)}\n`));
        this.hashes.set('README.txt', await this.io.writeFile('README.txt', this.readme()));
        const sums = Array.from(this.hashes.entries()).sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([p, h]) => `${h}  ${p}`).join('\n') + '\n';
        await this.io.writeFile('SHA256SUMS.txt', sums);
      }
    } finally {
      host.remove();
      if (stream) { try { await stream.write('\n<!-- export cancelled or failed: incomplete -->\n</main></div></body></html>'); await stream.close(); } catch { /* ignore */ } }
    }
    return { cancelled: this.cancelled, notes: this.index.length, files: this.copied.size, warnings: this.warnings, hashes: this.hashes };
  }

  async waitForDataview() {
    const dv = this.app.plugins && this.app.plugins.plugins && this.app.plugins.plugins.dataview;
    if (!dv || !dv.index || dv.index.initialized !== false) return;
    await new Promise((resolve) => {
      const ref = this.app.metadataCache.on('dataview:index-ready', () => { this.app.metadataCache.offref(ref); resolve(); });
      window.setTimeout(resolve, 30000);
    });
  }

  async exportNote(file, host, stream) {
    const md = await this.app.vault.cachedRead(file);
    const el = this.doc.createElement('div');
    el.className = 'markdown-preview-view markdown-rendered';
    host.appendChild(el);
    const comp = new Component();
    comp.load();
    try {
      await this.render(this.app, stripFrontmatter(md), el, file.path, comp);
      await waitForQuiet(el, this.s.quietMs, this.s.maxWaitMs);
      const ctx = { noteId: this.noteIds.get(file.path), pageDir: dirname(this.pagePaths.get(file.path)), embeds: [] };
      await this.rewrite(el, file, ctx);
      const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
      const folder = file.parent && file.parent.path !== '/' ? file.parent.path : '';

      if (this.mode === 'single') {
        const html = `<article class="eln-note markdown-preview-view markdown-rendered" id="${escapeHtml(ctx.noteId)}">`
          + this.noteHeader(file, el) + el.innerHTML + this.noteFooter(file, md, null) + '</article>\n';
        const parts = html.split(EMBED_RE);
        for (let i = 0; i < parts.length; i++) {
          if (i % 2 === 0) { if (parts[i]) await stream.write(parts[i]); continue; }
          const e = ctx.embeds[Number(parts[i])];
          await stream.write(`data:${e.mime};base64,`);
          await stream.writeVaultBase64(e.path);
        }
        this.index.push(Object.assign({ id: ctx.noteId, h: '#' + ctx.noteId, t: file.basename, f: folder, m: file.stat.mtime, c: file.stat.ctime, x: text.slice(0, 20000) }, this.graphInfo(file)));
      } else {
        const page = this.pagePaths.get(file.path);
        let sourceHref = null;
        if (this.s.includeSources) {
          const target = 'vault/' + file.path;
          this.hashes.set(target, await this.io.copyFromVault(file.path, target));
          sourceHref = encodeHref(relPath(ctx.pageDir, target));
        }
        const root = '../'.repeat(page.split('/').length - 1);
        const html = `<!DOCTYPE html>\n<html lang="en" class="js"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${FOLDER_CSP}"><meta name="viewport" content="width=device-width,initial-scale=1">`
          + `<title>${escapeHtml(file.basename)}</title><link id="eln-obs" rel="stylesheet" href="${root}obsidian.css"><link rel="stylesheet" href="${root}style.css"></head>\n`
          + `<body ${this.bodyAttrs()} data-mode="folder" data-root="${escapeHtml(root)}">`
          + `<div id="eln-app">${this.sideHtml(root + 'index.html')}<main id="eln-main">`
          + `<article class="eln-note active markdown-preview-view markdown-rendered" data-id="${escapeHtml(ctx.noteId)}">`
          + this.noteHeader(file, el) + el.innerHTML + this.noteFooter(file, md, sourceHref) + '</article></main></div>\n'
          + `<script src="${root}search-index.js"></script><script src="${root}viewer.js"></script></body></html>\n`;
        this.hashes.set(page, await this.io.writeFile(page, html));
        this.index.push(Object.assign({ id: ctx.noteId, h: encodeHref(page), t: file.basename, f: folder, m: file.stat.mtime, c: file.stat.ctime, x: text.slice(0, 20000) }, this.graphInfo(file)));
      }
    } finally {
      comp.unload();
      el.remove();
    }
  }

  /** Tags (#a, #a/b, from text and properties) and links to other exported notes. */
  graphInfo(file) {
    const mc = this.app.metadataCache;
    const cache = mc.getFileCache(file) || {};
    let tags = [];
    if (typeof obsidian.getAllTags === 'function') tags = obsidian.getAllTags(cache) || [];
    else {
      (cache.tags || []).forEach((t) => tags.push(t.tag));
      const ft = cache.frontmatter && (cache.frontmatter.tags || cache.frontmatter.tag);
      (Array.isArray(ft) ? ft : typeof ft === 'string' ? ft.split(/[,\s]+/) : []).forEach((t) => { if (t) tags.push(String(t)); });
    }
    tags = Array.from(new Set(tags.map((t) => '#' + String(t).replace(/^#/, '')).filter((t) => t.length > 1)));
    const targets = Object.keys((mc.resolvedLinks || {})[file.path] || {});
    const l = Array.from(new Set(targets.map((p) => this.noteIds.get(p)).filter((id) => id && id !== this.noteIds.get(file.path))));
    return { tg: tags, l };
  }

  folderIndexHtml() {
    const warn = this.warnings.length
      ? `<details><summary>Export warnings (${this.warnings.length})</summary><ul>${this.warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join('')}</ul></details>` : '';
    return `<!DOCTYPE html>\n<html lang="en" class="js"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${FOLDER_CSP}"><meta name="viewport" content="width=device-width,initial-scale=1">`
      + `<title>${escapeHtml(this.title)}</title><link id="eln-obs" rel="stylesheet" href="obsidian.css"><link rel="stylesheet" href="style.css"></head>\n`
      + `<body ${this.bodyAttrs()} data-mode="folder" data-root="">`
      + `<div id="eln-app">${this.sideHtml('index.html')}<main id="eln-main">`
      + `<article class="eln-note active markdown-preview-view markdown-rendered" id="eln-home">${this.homeHtml()}`
      + `<p>Original files (images, ChemDraw, PDF${this.s.includeSources ? ', Markdown notes' : ''}) are in the <code>vault</code> folder with their vault paths`
      + `${this.s.includeSources ? ' — that folder can be opened in Obsidian as a vault' : ''}. `
      + `Checksums: <code>SHA256SUMS.txt</code> (see README.txt).</p>${warn}</article><article class="eln-note" id="eln-tags"></article><article class="eln-note" id="eln-graph"></article></main></div>\n`
      + `<script src="search-index.js"></script><script src="viewer.js"></script></body></html>\n`;
  }

  readme() {
    return [
      `${this.title}`,
      `Exported ${fmtDate(this.started)} with ELN Archive Export from the Obsidian vault "${this.app.vault.getName()}".`,
      `Notes: ${this.index.length}${this.cancelled ? ' (EXPORT CANCELLED - INCOMPLETE)' : ''}. Linked files copied: ${this.copied.size}.`,
      '',
      'Open index.html in any web browser (no internet or Obsidian needed).',
      '',
      'Contents',
      '  index.html          start page with the list of notes and search',
      '  notes/              one HTML page per note (same folders as in the vault)',
      '  vault/              original files: images, ChemDraw, PDF ...' + (this.s.includeSources ? ' and the Markdown notes' : ''),
      '  style.css, obsidian.css, viewer.js, search-index.js   used by the pages (obsidian.css = your Obsidian theme)',
      '  SHA256SUMS.txt      SHA-256 of every file, to show the archive was not changed',
      '',
      'Opening .cdx, .cdxml and .mnova files in ChemDraw / MestReNova (Windows):',
      '  A browser may not start programs. Install the file opener once per computer: in Obsidian run',
      '  "ELN Archive Export: Install file opener (Windows)", or run the installer from the "opener" folder of',
      '  the plugin package. Install it only from that source, never from an archive someone sent you.',
      '  It opens only .cdx/.cdxml/.mnova files on a local disk inside an archive\'s vault folder that are',
      '  listed in its SHA256SUMS.txt. The list is not a signature: open archives only from people you trust.',
      '',
      'Check the archive (run in this folder):',
      '  Linux:   sha256sum -c SHA256SUMS.txt',
      '  macOS:   shasum -a 256 -c SHA256SUMS.txt',
      '  Windows: Get-FileHash -Algorithm SHA256 <file>   (PowerShell, one file at a time)',
      '',
      this.warnings.length ? `Warnings (${this.warnings.length}):\n` + this.warnings.map((w) => '  - ' + w).join('\n') : 'No warnings.',
      '',
    ].join('\n');
  }
}

function defaultRender(app, md, el, sourcePath, comp) {
  if (MarkdownRenderer.render) return MarkdownRenderer.render(app, md, el, sourcePath, comp);
  return MarkdownRenderer.renderMarkdown(md, el, sourcePath, comp);
}

/* ------------------------------------------------------------------ scope & size estimate */

function collectFiles(app, includes, excludes) {
  return app.vault.getMarkdownFiles()
    .filter((f) => inScope(f.path, includes, excludes))
    .sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));
}

function estimate(app, files, settings, mode) {
  const seen = new Set();
  let bytes = 0;
  let images = 0;
  for (const f of files) {
    bytes += f.stat.size * 3 + 4000; // rendered HTML is a few times the Markdown
    const cache = app.metadataCache.getFileCache(f) || {};
    const refs = [].concat(cache.embeds || [], cache.links || []);
    for (const r of refs) {
      const dest = app.metadataCache.getFirstLinkpathDest(splitLink(r.link).path, f.path);
      if (!dest || dest.extension === 'md' || seen.has(dest.path)) continue;
      const isImg = IMAGE_EXT.has(dest.extension.toLowerCase());
      if (!isImg && !settings.copyLinkedFiles) continue;
      if (mode === 'single' && !isImg && dest.stat.size > settings.maxEmbedAttachmentMB * 1024 * 1024) continue;
      if (mode === 'folder') seen.add(dest.path); // single mode embeds again in every note that shows it
      if (isImg) images++;
      bytes += mode === 'single' ? Math.ceil(dest.stat.size * 4 / 3) : dest.stat.size;
    }
    if (mode === 'folder' && settings.includeSources) bytes += f.stat.size;
  }
  return { bytes: bytes + 3 * 1024 * 1024, images };
}

/* ------------------------------------------------------------------ UI */

class ExportModal extends Modal {
  constructor(plugin, scope) {
    super(plugin.app);
    this.plugin = plugin;
    this.opts = Object.assign({}, plugin.settings);
    if (scope) { this.opts.folders = scope; this.opts.exclude = plugin.settings.exclude; }
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    this.titleEl.setText('Freeze notes as HTML');
    const o = this.opts;
    new Setting(contentEl).setName('Output').setDesc('One HTML file is easiest to keep and send. A folder suits very large journals: pages + original files + checksums.')
      .addDropdown((d) => d.addOption('single', 'One HTML file').addOption('folder', 'Folder').setValue(o.mode).onChange((v) => { o.mode = v; this.update(); }));
    new Setting(contentEl).setName('Folders or notes').setDesc('One per line. Empty = whole vault.')
      .addTextArea((t) => { t.setValue(o.folders).onChange((v) => { o.folders = v; this.update(); }); t.inputEl.rows = 3; });
    new Setting(contentEl).setName('Exclude').addTextArea((t) => { t.setValue(o.exclude).onChange((v) => { o.exclude = v; this.update(); }); t.inputEl.rows = 2; });
    new Setting(contentEl).setName('Save to folder').setDesc('Empty = the folder that contains the vault.')
      .addText((t) => t.setPlaceholder(this.plugin.defaultParent()).setValue(o.outputParent).onChange((v) => { o.outputParent = v.trim(); }));
    new Setting(contentEl).setName('Separate archive for each subfolder').setDesc('E.g. Journal → archives A, P, Si in one backup folder. Links between them are shown as "not in this archive".')
      .addToggle((t) => t.setValue(!!o.splitSubfolders).onChange((v) => { o.splitSubfolders = v; }));
    new Setting(contentEl).setName('Include Markdown sources').addToggle((t) => t.setValue(o.includeSources).onChange((v) => { o.includeSources = v; this.update(); }));
    new Setting(contentEl).setName('Include attachments (ChemDraw, PDF, …)').addToggle((t) => t.setValue(o.copyLinkedFiles).onChange((v) => { o.copyLinkedFiles = v; this.update(); }));
    this.info = contentEl.createDiv({ cls: 'setting-item-description eln-archive-info' });
    const buttons = new Setting(contentEl);
    buttons.addButton((b) => b.setButtonText('Cancel').onClick(() => this.close()));
    buttons.addButton((b) => { this.startBtn = b; b.setButtonText('Export').setCta().onClick(() => { this.close(); this.plugin.runExport(o); }); });
    this.update();
  }

  update() {
    const o = this.opts;
    const files = collectFiles(this.app, parseList(o.folders), parseList(o.exclude));
    const est = estimate(this.app, files, o, o.mode);
    let msg = `${files.length} notes, ${est.images} images. Estimated size ≈ ${fmtSize(est.bytes)}.`;
    if (o.mode === 'single' && est.bytes > o.warnSingleMB * 1024 * 1024) {
      msg += ` ⚠ A single file this large may open slowly or not at all in a browser — consider "Folder", or export by project/year.`;
    }
    this.info.setText(msg);
    if (this.startBtn) this.startBtn.setDisabled(files.length === 0);
  }

  onClose() { this.contentEl.empty(); }
}

class ProgressModal extends Modal {
  constructor(app, onCancel) {
    super(app);
    this.onCancel = onCancel;
    this.finished = false;
  }

  onOpen() {
    this.titleEl.setText('Freezing notes…');
    this.bar = this.contentEl.createEl('progress', { cls: 'eln-archive-progress' });
    this.label = this.contentEl.createDiv({ cls: 'setting-item-description eln-archive-wrap' });
    this.buttons = new Setting(this.contentEl);
    this.buttons.addButton((b) => { this.cancelBtn = b; b.setButtonText('Cancel').onClick(() => this.close()); });
  }

  progress(i, n, path) {
    if (!this.bar) return;
    this.bar.max = n; this.bar.value = i;
    this.label.setText(`${Math.min(i + 1, n)} / ${n}  ${path}`);
  }

  done(result, outPath, isSingle, isSplit) {
    this.finished = true;
    if (this.closedEarly) return;
    this.titleEl.setText(result.cancelled ? 'Export cancelled' : 'Archive ready');
    this.bar.remove();
    this.label.setText(`${result.notes} notes → ${outPath}` + (isSplit && result.parts ? ` (${result.parts.map((p) => p.name).join(', ')})` : ''));
    if (this.isBackup && !result.cancelled) {
      const box = this.contentEl.createDiv({ cls: 'callout eln-archive-backup-note', attr: { 'data-callout': 'warning' } });
      box.createEl('b', { text: 'Now copy this backup to an external drive (SSD or USB flash drive).' });
      box.createDiv({ text: `It is on this computer only: ${outPath}`, cls: 'eln-archive-wrap' });
    }
    if (result.warnings.length) {
      const d = this.contentEl.createEl('details');
      d.createEl('summary', { text: `${result.warnings.length} warnings` });
      const ul = d.createEl('ul');
      result.warnings.slice(0, 100).forEach((w) => ul.createEl('li', { text: w }));
    }
    if (isSingle && result.hashes.size) {
      const h = Array.from(result.hashes.values())[0];
      this.contentEl.createDiv({ cls: 'setting-item-description', text: `SHA-256: ${h}` });
    }
    this.cancelBtn.buttonEl.remove();
    const shell = electronShell();
    if (shell && !result.cancelled) {
      const start = isSingle ? outPath : path.join(outPath, 'index.html');
      const showFolder = () => (isSplit ? shell.openPath(outPath) : shell.showItemInFolder(isSingle ? outPath : outPath));
      if (this.isBackup) {
        this.buttons.addButton((b) => b.setButtonText('Show in folder').setCta().onClick(showFolder));
        this.buttons.addButton((b) => b.setButtonText('Open in browser').onClick(() => shell.openPath(start)));
      } else {
        this.buttons.addButton((b) => b.setButtonText('Open in browser').setCta().onClick(() => shell.openPath(start)));
        this.buttons.addButton((b) => b.setButtonText('Show in folder').onClick(showFolder));
      }
    }
    this.buttons.addButton((b) => b.setButtonText('Close').onClick(() => this.close()));
  }

  onClose() { if (!this.finished) { this.closedEarly = true; this.onCancel(); } }
}

class BackupReminderModal extends Modal {
  constructor(plugin, due) { super(plugin.app); this.plugin = plugin; this.due = due; }

  onOpen() {
    const p = this.plugin;
    const s = p.settings;
    this.titleEl.setText('Time to back up the journal');
    const last = s.lastBackup ? fmtDate(s.lastBackup) : 'never';
    const where = s.outputParent || p.defaultParent();
    const folders = parseList(s.folders).join(', ') || 'whole vault';
    this.contentEl.createEl('p', { text: `Last backup: ${last}. Folders: ${folders}.` });
    this.contentEl.createEl('p', { text: `"Back up now" saves an HTML copy of the journal (with the original pictures, ChemDraw and MestReNova files) to: ${where}. Then copy that folder to an external drive (SSD or USB flash drive).` });
    const row = new Setting(this.contentEl);
    row.addButton((b) => b.setButtonText('Back up now').setCta().onClick(() => { this.close(); p.backup(); }));
    row.addButton((b) => b.setButtonText('Tomorrow').onClick(async () => { s.remindSnoozeUntil = Date.now() + 864e5; await p.saveSettings(); this.close(); }));
    row.addButton((b) => b.setButtonText('Skip this time').onClick(async () => { s.remindSkippedDue = this.due; await p.saveSettings(); this.close(); }));
  }

  onClose() {
    this.contentEl.empty();
    this.plugin.reminderOpen = false;
    // closed with Esc / ×: ask again in 3 hours
    if (!this.plugin.settings.remindSnoozeUntil || this.plugin.settings.remindSnoozeUntil < Date.now()) {
      if (this.plugin.settings.remindSkippedDue < this.due && this.plugin.settings.lastBackup < this.due && !this.plugin.running) {
        this.plugin.settings.remindSnoozeUntil = Date.now() + 3 * 3600e3;
        this.plugin.saveSettings();
      }
    }
  }
}

class ArchiveSettingTab extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }

  display() {
    const { containerEl } = this;
    const s = this.plugin.settings;
    const save = () => this.plugin.saveSettings();
    containerEl.empty();
    new Setting(containerEl).setName('Default output').addDropdown((d) => d.addOption('single', 'One HTML file').addOption('folder', 'Folder').setValue(s.mode).onChange((v) => { s.mode = v; save(); }));
    new Setting(containerEl).setName('Backup reminder')
      .setDesc(`Shows a window with a "Back up now" button. Last backup: ${s.lastBackup ? fmtDate(s.lastBackup) : 'never'}.`)
      .addDropdown((d) => d.addOption('off', 'Off').addOption('weekly', 'Every week (Sunday)')
        .addOption('monthly-sunday', 'Every month, 1st Sunday').addOption('monthly-first', 'Every month, 1st day')
        .setValue(s.remindBackup || 'off').onChange(async (v) => { s.remindBackup = v; await save(); this.display(); }))
      .addDropdown((d) => { for (let h = 0; h < 24; h++) d.addOption(String(h), `${String(h).padStart(2, '0')}:00`); d.setValue(String(s.remindHour)).onChange(async (v) => { s.remindHour = Number(v); await save(); this.display(); }); });
    new Setting(containerEl).setName('Reminder status').setDesc(this.plugin.reminderStatus())
      .addButton((b) => b.setButtonText('Show now').onClick(() => { this.plugin.reminderOpen = true; new BackupReminderModal(this.plugin, this.plugin.lastDue(Date.now())).open(); }));
    new Setting(containerEl).setName('"Back up journal" output').setDesc('The command "Back up journal (HTML)" exports the folders below at once, without the dialog.')
      .addDropdown((d) => d.addOption('folder', 'Folder').addOption('single', 'One HTML file').setValue(s.backupMode || 'folder').onChange((v) => { s.backupMode = v; save(); }));
    new Setting(containerEl).setName('Folders to export').setDesc('One per line. Empty = whole vault.').addTextArea((t) => t.setValue(s.folders).onChange((v) => { s.folders = v; save(); }));
    new Setting(containerEl).setName('Exclude').addTextArea((t) => t.setValue(s.exclude).onChange((v) => { s.exclude = v; save(); }));
    new Setting(containerEl).setName('Save to folder').setDesc('Empty = the folder that contains the vault.').addText((t) => t.setPlaceholder(this.plugin.defaultParent()).setValue(s.outputParent).onChange((v) => { s.outputParent = v.trim(); save(); }));
    new Setting(containerEl).setName('Separate archive for each subfolder').setDesc('Default for the dialog and for "Back up journal": e.g. Journal → archives A, P, Si in one backup folder.')
      .addToggle((t) => t.setValue(!!s.splitSubfolders).onChange((v) => { s.splitSubfolders = v; save(); }));
    new Setting(containerEl).setName('Include Markdown sources').addToggle((t) => t.setValue(s.includeSources).onChange((v) => { s.includeSources = v; save(); }));
    new Setting(containerEl).setName('Include attachments').setDesc('ChemDraw, PDF and other linked files. Images are always included.').addToggle((t) => t.setValue(s.copyLinkedFiles).onChange((v) => { s.copyLinkedFiles = v; save(); }));
    new Setting(containerEl).setName('Largest attachment in one-file mode (MB)').addText((t) => t.setValue(String(s.maxEmbedAttachmentMB)).onChange((v) => { const n = Number(v); if (n > 0) { s.maxEmbedAttachmentMB = n; save(); } }));
    new Setting(containerEl).setName('Warn when one file is larger than (MB)').addText((t) => t.setValue(String(s.warnSingleMB)).onChange((v) => { const n = Number(v); if (n > 0) { s.warnSingleMB = n; save(); } }));
    new Setting(containerEl).setName('Always light theme').addToggle((t) => t.setValue(s.forceLightTheme).onChange((v) => { s.forceLightTheme = v; save(); }));
    new Setting(containerEl).setName('Embed fonts').setDesc('Needed for formulas and icons without internet; adds about 1–3 MB.').addToggle((t) => t.setValue(s.embedFonts).onChange((v) => { s.embedFonts = v; save(); }));
    new Setting(containerEl).setName('Wait for plugins (ms)').setDesc('A note is saved after its content has not changed for this long (Dataview, chemistry plugins). Maximum wait per note in the next field.')
      .addText((t) => t.setValue(String(s.quietMs)).onChange((v) => { const n = Number(v); if (n >= 50) { s.quietMs = n; save(); } }))
      .addText((t) => t.setValue(String(s.maxWaitMs)).onChange((v) => { const n = Number(v); if (n >= 1000) { s.maxWaitMs = n; save(); } }));
  }
}

class ElnArchiveExportPlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    this.running = null;
    this.addCommand({ id: 'export', name: 'Freeze notes as HTML…', callback: () => new ExportModal(this).open() });
    this.addCommand({
      id: 'export-current-note',
      name: 'Freeze current note as one HTML file',
      checkCallback: (checking) => {
        const f = this.app.workspace.getActiveFile();
        if (!f || f.extension !== 'md') return false;
        if (!checking) this.runExport(Object.assign({}, this.settings, { mode: 'single', folders: f.path, exclude: '' }));
        return true;
      },
    });
    // one click, no dialog: for a Meta Bind button in the backup reminder (command id eln-archive-export:backup)
    this.addCommand({ id: 'backup', name: 'Back up journal (HTML)', callback: () => this.backup() });
    // `eln:backup` (inline code) anywhere in a note becomes a "Back up journal" button — also inside
    // pop-ups of other plugins (e.g. Reminder) that render the line, because they use Obsidian's renderer
    this.registerMarkdownPostProcessor((el) => {
      el.querySelectorAll('code').forEach((c) => {
        if (c.closest('pre') || c.textContent.trim() !== 'eln:backup') return;
        const b = el.ownerDocument.createElement('button');
        b.className = 'mod-cta eln-backup-button';
        b.textContent = 'Back up journal';
        b.title = 'ELN Archive Export: back up the journal as HTML';
        b.addEventListener('click', (ev) => { ev.preventDefault(); ev.stopPropagation(); this.backup(); });
        c.replaceWith(b);
      });
    });
    this.addCommand({ id: 'install-file-opener', name: 'Install file opener (Windows)', callback: () => this.installOpener() });
    this.addCommand({ id: 'uninstall-file-opener', name: 'Uninstall file opener (Windows)', callback: () => this.uninstallOpener() });
    this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
      if (!(file instanceof TFolder) && !(file instanceof TFile && file.extension === 'md')) return;
      menu.addItem((item) => item.setTitle('Freeze as HTML…').setIcon('archive').onClick(() => new ExportModal(this, file.path === '/' ? '' : file.path).open()));
    }));
    this.addSettingTab(new ArchiveSettingTab(this.app, this));
    // backup reminder: shortly after start, then every 30 minutes
    this.app.workspace.onLayoutReady(() => {
      this.registerInterval(window.setTimeout(() => this.checkBackupReminder(), 15000));
      this.registerInterval(window.setInterval(() => this.checkBackupReminder(), 30 * 60 * 1000));
    });
  }

  onunload() { if (this.running) this.running.cancel(); }

  async saveSettings() { await this.saveData(this.settings); }

  async backup() {
    const r = await this.runExport(Object.assign({}, this.settings, { mode: this.settings.backupMode || 'folder' }), { backup: true });
    if (r && !r.cancelled) {
      this.settings.lastBackup = Date.now();
      this.settings.remindSnoozeUntil = 0;
      await this.saveSettings();
    }
    return r;
  }

  /** The most recent moment a backup was due (or 0 if reminders are off). */
  lastDue(now) {
    const s = this.settings;
    const h = Math.min(23, Math.max(0, Number(s.remindHour) || 0));
    const d = new Date(now);
    const at = (y, m, day) => new Date(y, m, day, h, 0, 0, 0).getTime();
    if (s.remindBackup === 'weekly') {
      let t = at(d.getFullYear(), d.getMonth(), d.getDate() - d.getDay()); // this week's Sunday
      if (t > now) t -= 7 * 864e5;
      return t;
    }
    const due = (y, m) => {
      if (s.remindBackup === 'monthly-first') return at(y, m, 1);
      const first = new Date(y, m, 1).getDay();
      return at(y, m, 1 + ((7 - first) % 7)); // first Sunday
    };
    if (s.remindBackup === 'monthly-sunday' || s.remindBackup === 'monthly-first') {
      let t = due(d.getFullYear(), d.getMonth());
      if (t > now) t = due(d.getFullYear(), d.getMonth() - 1);
      return t;
    }
    return 0;
  }

  /** Human-readable state of the reminder, for the settings tab. */
  reminderStatus() {
    const s = this.settings;
    const now = Date.now();
    const due = this.lastDue(now);
    if (!due) return 'Reminder is off.';
    let next = 0;
    for (let k = 1; k <= 40 && !next; k++) { const d = this.lastDue(now + k * 864e5); if (d > due) next = d; }
    const last = s.lastBackup ? fmtDate(s.lastBackup) : 'never';
    if (s.lastBackup >= due) return `Last backup ${last} — done for now. Next reminder: ${fmtDate(next)}.`;
    if (s.remindSkippedDue >= due) return `Skipped this time (last backup ${last}). Next reminder: ${fmtDate(next)}.`;
    if (s.remindSnoozeUntil > now) return `Due since ${fmtDate(due)}; postponed until ${fmtDate(s.remindSnoozeUntil)} (last backup ${last}).`;
    return `Due since ${fmtDate(due)} (last backup ${last}) — the reminder shows when Obsidian starts and every 30 minutes.`;
  }

  checkBackupReminder() {
    const s = this.settings;
    const now = Date.now();
    const due = this.lastDue(now);
    if (!due || this.running || this.reminderOpen) return;
    if (s.lastBackup >= due || s.remindSkippedDue >= due || s.remindSnoozeUntil > now) return;
    this.reminderOpen = true;
    new BackupReminderModal(this, due).open();
  }

  /** Registers eln-open: for the current Windows user (HKCU, no admin): archives can then open .cdx/.cdxml/.mnova. */
  async installOpener() {
    if (process.platform !== 'win32') { new Notice('The file opener is for Windows.'); return; }
    const dir = path.join(process.env.LOCALAPPDATA, 'ELNArchive');
    const js = path.join(dir, 'eln-open.js');
    const wscript = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wscript.exe');
    try {
      await fs.promises.mkdir(dir, { recursive: true });
      await fs.promises.writeFile(js, OPENER_JSCRIPT);
      await runReg(['add', 'HKCU\\Software\\Classes\\eln-open', '/ve', '/d', 'URL:ELN archive file', '/f']);
      await runReg(['add', 'HKCU\\Software\\Classes\\eln-open', '/v', 'URL Protocol', '/d', '', '/f']);
      await runReg(['add', 'HKCU\\Software\\Classes\\eln-open\\shell\\open\\command', '/ve', '/d', `"${wscript}" //nologo //E:jscript "${js}" "%1"`, '/f']);
      new Notice('File opener installed: .cdx, .cdxml and .mnova files in archives now open in their programs.', 8000);
    } catch (e) {
      console.error('[eln-archive]', e);
      new Notice(`Could not install the file opener: ${e.message}`, 10000);
    }
  }

  async uninstallOpener() {
    if (process.platform !== 'win32') { new Notice('The file opener is for Windows.'); return; }
    try { await runReg(['delete', 'HKCU\\Software\\Classes\\eln-open', '/f']); } catch { /* not installed */ }
    try { await fs.promises.unlink(path.join(process.env.LOCALAPPDATA, 'ELNArchive', 'eln-open.js')); } catch { /* not there */ }
    new Notice('File opener removed.');
  }

  defaultParent() {
    return path.dirname(this.app.vault.adapter.getBasePath());
  }

  async runExport(opts, how = {}) {
    if (this.running) { new Notice('An export is already running.'); return; }
    const files = collectFiles(this.app, parseList(opts.folders), parseList(opts.exclude));
    if (!files.length) { new Notice('No notes match.'); return; }
    const parent = opts.outputParent || this.defaultParent();
    if (!fs.existsSync(parent)) { new Notice(`Folder not found: ${parent}`); return; }
    const scope = parseList(opts.folders);
    const label = scope.length === 1 ? scope[0].split('/').pop().replace(/\.md$/i, '') : this.app.vault.getName();
    const base = `${label} archive ${stampTime(new Date())}`.replace(/[\\/:*?"<>|]/g, '_');
    const single = opts.mode === 'single';
    const groups = opts.splitSubfolders ? splitGroups(files, scope) : null;
    // one archive: <base>/ or <base>.html; split: <base>/<A>/, <base>/<P>/ … (or <base>/<A>.html …)
    const outPath = uniqueOutput(parent, base, single && !groups ? '.html' : '');
    const jobs = groups
      ? groups.map((g) => ({ files: g.files, name: g.name, scopeLabel: g.path || '/', out: single ? path.join(outPath, safeName(g.name) + '.html') : path.join(outPath, safeName(g.name)) }))
      : [{ files, name: label, scopeLabel: scope.join(', '), out: outPath }];
    let exporter = null;
    let cancelled = false;
    const modal = new ProgressModal(this.app, () => { cancelled = true; if (exporter) exporter.cancel(); });
    modal.open();
    this.running = { cancel: () => { cancelled = true; if (exporter) exporter.cancel(); } };
    const total = { notes: 0, files: 0, warnings: [], hashes: new Map(), cancelled: false, parts: [] };
    try {
      for (let k = 0; k < jobs.length && !cancelled; k++) {
        const job = jobs[k];
        const io = createNodeIo(this.app, single ? path.dirname(job.out) : job.out);
        exporter = new ArchiveExporter(this.app, opts, io, { mode: opts.mode, title: `${job.name} — frozen ${stamp(new Date())}`, outName: path.basename(job.out) });
        exporter.scopeLabel = job.scopeLabel;
        const prefix = jobs.length > 1 ? `[${job.name} ${k + 1}/${jobs.length}] ` : '';
        exporter.onProgress = (i, n, p) => modal.progress(i, n, prefix + p);
        const r = await exporter.run(job.files);
        total.notes += r.notes; total.files += r.files; total.cancelled = total.cancelled || r.cancelled;
        r.warnings.forEach((w) => total.warnings.push(prefix + w));
        if (!groups) total.hashes = r.hashes;
        total.parts.push({ name: job.name, out: job.out, notes: r.notes });
      }
      total.cancelled = total.cancelled || cancelled;
      if (groups && !total.cancelled) fs.writeFileSync(path.join(outPath, 'index.html'), splitIndexHtml(label, total.parts, single, path));
      modal.isBackup = !!how.backup;
      modal.done(total, groups ? outPath : jobs[0].out, single && !groups, !!groups);
      if (modal.closedEarly) new Notice(`Archive ${total.cancelled ? 'cancelled' : 'ready'}: ${outPath}`);
      return total;
    } catch (e) {
      console.error('[eln-archive]', e);
      modal.finished = true;
      modal.close();
      new Notice(`Export failed: ${e.message}`, 10000);
    } finally {
      this.running = null;
    }
  }

}

module.exports = ElnArchiveExportPlugin;
module.exports.ArchiveExporter = ArchiveExporter;
module.exports.opener = { OPENER_JSCRIPT, openerInstallCmd, openerUninstallCmd };
module.exports.helpers = { splitGroups, splitIndexHtml, escapeHtml, parseList, inScope, relPath, encodeHref, splitLink, stripFrontmatter, fmValue, estimate, collectFiles, createNodeIo, EMBED_RE, EMBED_TOKEN };
