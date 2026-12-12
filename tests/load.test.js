// Smoke test (the full tests of ELN Archive Export live with its development copy): main.js loads with a mocked
// 'obsidian' module, registers its commands and settings, the backup reminder dates, and the opener files in
// opener/ are exactly what the Obsidian command installs. Usage: node tests/load.test.js [main.js]
const path = require('path'); const fs = require('fs');
const Module = require('module'); const load0 = Module._load;
class Component { register() {} registerEvent() {} registerInterval(id) { return id; } }
class Plugin extends Component {
  constructor(app, manifest) { super(); this.app = app; this.manifest = manifest; this.commands = []; this.tabs = []; this.saved = null; }
  addCommand(c) { this.commands.push(c); return c; } addSettingTab(t) { this.tabs.push(t); } registerMarkdownPostProcessor(f) { this.post = f; }
  async loadData() { return null; } async saveData(d) { this.saved = JSON.parse(JSON.stringify(d)); }
}
class Modal { constructor(app) { this.app = app; } open() { Modal.opened.push(this); } close() {} }
Modal.opened = [];
const obsidian = { Plugin, Modal, PluginSettingTab: class { constructor(app, plugin) { this.app = app; this.plugin = plugin; } }, Setting: class {}, Notice: class {},
  TFile: class {}, TFolder: class {}, MarkdownRenderer: {}, Component, normalizePath: (p) => p, setIcon() {} };
Module._load = function (r, ...a) { return r === 'obsidian' ? obsidian : load0.call(this, r, ...a); };
const file = process.argv[2] ? path.resolve(process.argv[2]) : path.join(__dirname, '..', 'main.js');
const dir = path.dirname(file);
const results = []; const check = (n, ok, info) => { results.push(!!ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${ok || info === undefined ? '' : '  — ' + info}`); };

global.window = { setTimeout: () => 1, setInterval: () => 2 };
const P = require(file);
check('main.js loads and exports the plugin class', typeof P === 'function' && typeof P.prototype.onload === 'function');
const ready = [];
const app = { workspace: { on: () => ({}), onLayoutReady: (f) => ready.push(f) }, vault: { getName: () => 'vault' } };
const p = new P(app, { id: 'eln-archive-export' });
(async () => {
  await p.onload();
  const ids = p.commands.map((c) => c.id).sort();
  check('commands: export, current note, backup, install/uninstall opener', JSON.stringify(ids) === JSON.stringify(['backup', 'export', 'export-current-note', 'install-file-opener', 'uninstall-file-opener']), JSON.stringify(ids));
  check('a settings tab', p.tabs.length === 1);
  const s = p.settings;
  check('defaults fit this vault: Journal exported, Templates left out, folder backups, monthly reminder on the 1st Sunday at 10:00',
    s.folders === 'Journal' && s.exclude === 'Templates' && s.backupMode === 'folder' && s.remindBackup === 'monthly-sunday' && s.remindHour === 10 && s.outputParent === '', JSON.stringify(s));
  ready.forEach((f) => f());
  // reminder dates (local time)
  const at = (y, m, d, h = 12) => new Date(y, m - 1, d, h).getTime();
  const due = (setting, t) => { p.settings.remindBackup = setting; return new Date(p.lastDue(t)); };
  const ymdh = (d) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()} ${d.getHours()}`;
  check('monthly, 1st Sunday: on 2026-11-30 the last due time is 2026-11-01 10:00', ymdh(due('monthly-sunday', at(2026, 11, 30))) === '2026-11-1 10');
  check('monthly, 1st Sunday: on 2026-12-06 at 09:00 it is still November, at 11:00 December', ymdh(due('monthly-sunday', at(2026, 12, 6, 9))) === '2026-11-1 10' && ymdh(due('monthly-sunday', at(2026, 12, 6, 11))) === '2026-12-6 10');
  check('weekly: on Monday 2026-11-30 the last due time is Sunday 2026-11-29 10:00', ymdh(due('weekly', at(2026, 11, 30))) === '2026-11-29 10');
  check('monthly, 1st day: 2026-11-01 10:00', ymdh(due('monthly-first', at(2026, 11, 30))) === '2026-11-1 10');
  check('off: no reminder', p.lastDue.call(Object.assign(Object.create(p), { settings: Object.assign({}, p.settings, { remindBackup: 'off' }) }), at(2026, 11, 30)) === 0);
  p.settings.remindBackup = 'monthly-sunday';
  const now = Date.now(); const last = p.lastDue(now);
  Object.assign(p.settings, { lastBackup: last + 1000, remindSnoozeUntil: 0, remindSkippedDue: 0 }); Modal.opened = []; p.reminderOpen = false; p.checkBackupReminder();
  check('backed up after the due time: no reminder window', Modal.opened.length === 0);
  Object.assign(p.settings, { lastBackup: 0 }); p.checkBackupReminder();
  check('never backed up: the reminder window opens once', Modal.opened.length === 1 && p.reminderOpen === true);
  p.checkBackupReminder();
  check('…and not a second time while it is open', Modal.opened.length === 1);
  // the opener files shipped in opener/ = what the Obsidian command writes
  const shipped = path.join(dir, 'opener');
  check('opener/eln-open.js is the script the command "Install file opener (Windows)" writes', fs.readFileSync(path.join(shipped, 'eln-open.js'), 'utf8') === P.opener.OPENER_JSCRIPT);
  const crlf = (x) => x.replace(/\r?\n/g, '\r\n');
  const inst = fs.readFileSync(path.join(shipped, 'Install file opener (Windows).cmd'), 'utf8');
  const uninst = fs.readFileSync(path.join(shipped, 'Uninstall file opener (Windows).cmd'), 'utf8');
  check('opener .cmd files are the generated ones (CRLF line ends for cmd.exe)',
    crlf(inst) === inst && crlf(uninst) === uninst && [inst, uninst].every((t, i) => { const g = [P.opener.openerInstallCmd, P.opener.openerUninstallCmd][i]; const gen = typeof g === 'function' ? g() : g; return crlf(String(gen)).trim() === t.trim(); }));
  const src = fs.readFileSync(file, 'utf8');
  check('no network modules; fetch only for app:/capacitor: assets and blob: pictures', !/require\(['"](https?|net|tls|dgram)['"]\)/.test(src) && (src.match(/\bfetch\(/g) || []).length === 2);
  const m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  check('manifest: id, desktop only, author, version listed in versions.json (when present)', m.id === 'eln-archive-export' && m.isDesktopOnly === true && m.author === 'Pavel Sakharov'
    && (!fs.existsSync(path.join(dir, 'versions.json')) || m.version in JSON.parse(fs.readFileSync(path.join(dir, 'versions.json'), 'utf8'))));
  console.log(`\n${results.filter(Boolean).length}/${results.length} passed`); process.exit(results.every(Boolean) ? 0 : 1);
})().catch((e) => { console.log('FAIL  ' + (e && e.stack)); process.exit(1); });
