// ELN archive file opener (JScript, run by wscript.exe). Opens eln-open: links from
// ELN Archive Export pages in the program Windows uses for the file type.
// Opens a file only if ALL hold:
//  - its type is .cdx, .cdxml, .mnova;
//  - it is on a local disk (no network or WebDAV paths, no device paths, streams or short names);
//  - it lies in the "vault" folder of an archive (the archive folder holds the ".eln-archive" marker)
//    and is listed in that archive's SHA256SUMS.txt (a listing written by the export, not a signature).
// Messages never repeat text from the link.
var ALLOWED = {'cdx':1,'cdxml':1,'mnova':1};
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
if (!ALLOWED[ext]) fail('Only .cdx, .cdxml, .mnova files are opened from archives.');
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
