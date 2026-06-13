// ── HCA Psychiatry Call Schedule — backend server ──────────────────────────
// Stores the entire application state as a single JSON blob in a SQLite
// database, with a version number used for optimistic locking so that two
// people editing at the same time don't silently overwrite each other.
//
// Requires Node.js 22.5+ (uses the built-in node:sqlite module — no extra
// native dependencies to compile).

const express = require('express');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const crypto = require('node:crypto');

const PORT = process.env.PORT || 3000;
const DB_FILE = process.env.DB_FILE || path.join(__dirname, 'data', 'schedule.db');
const BACKUP_DIR = process.env.BACKUP_DIR || path.join(path.dirname(DB_FILE), 'backups');

// Make sure the data directories exist
const fs = require('fs');
fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
fs.mkdirSync(BACKUP_DIR, { recursive: true });

const db = new DatabaseSync(DB_FILE);

// ── Schema ───────────────────────────────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS app_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    data TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// Keep a simple audit trail of every save
db.exec(`
  CREATE TABLE IF NOT EXISTS app_state_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    version INTEGER NOT NULL,
    data TEXT NOT NULL,
    saved_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// Password table — stores SHA-256 hashes server-side only.
// The hashes are NEVER sent to the browser; the client sends the hash of
// what the user typed and the server checks it here.
db.exec(`
  CREATE TABLE IF NOT EXISTS passwords (
    role TEXT PRIMARY KEY,
    hash TEXT NOT NULL
  );
`);

// Seed default passwords if the table is empty.
// Defaults:  view=psych123  edit=password  admin=admin
// SHA-256 of each (pre-computed so the server doesn't need to hash on startup):
const DEFAULT_PASSWORDS = [
  { role: 'view',  hash: 'fb1549ec668427876d6567d44607845418b75dd11639a2d0a3cbdcf826e878c2' },
  { role: 'edit',  hash: '5e884898da28047151d0e56f8dc6292773603d0d6aabbdd62a11ef721d1542d8' },
  { role: 'admin', hash: '8c6976e5b5410415bde908bd4dee15dfb167a9c873fc4bb8a81f6f2ab448a918' },
];
const upsert = db.prepare('INSERT OR IGNORE INTO passwords (role, hash) VALUES (?, ?)');
for (const { role, hash } of DEFAULT_PASSWORDS) upsert.run(role, hash);

const app = express();
app.use(express.json({ limit: '5mb' }));

// ── POST /api/auth — verify a password hash, return the role ───────────────
// The browser sends the SHA-256 hex of what the user typed.
// The server compares it against the stored hash — the plaintext never
// travels over the network, and the hash never leaves the server.
app.post('/api/auth', (req, res) => {
  const { hash } = req.body;
  if (!hash) return res.status(400).json({ error: 'Missing hash' });
  const row = db.prepare('SELECT role FROM passwords WHERE hash = ?').get(hash);
  if (!row) return res.status(401).json({ error: 'Incorrect password' });
  res.json({ role: row.role });
});

// ── GET /api/state — fetch current state + version ─────────────────────────
app.get('/api/state', (req, res) => {
  const row = db.prepare('SELECT data, version FROM app_state WHERE id = 1').get();
  if (!row) return res.json({ data: null, version: 0 });
  const data = JSON.parse(row.data);
  // Strip password hashes before sending to browser — they live only in the
  // passwords table now
  delete data.pwHashes;
  res.json({ data, version: row.version });
});

// ── POST /api/state — save state with optimistic locking ───────────────────
app.post('/api/state', (req, res) => {
  const { data, version } = req.body;
  if (typeof data === 'undefined') {
    return res.status(400).json({ error: 'Missing "data" in request body' });
  }

  // Never persist password hashes in the state blob; they live in passwords table
  const toStore = { ...data };
  delete toStore.pwHashes;

  const existing = db.prepare('SELECT version FROM app_state WHERE id = 1').get();

  if (!existing) {
    const newVersion = 1;
    db.prepare(
      "INSERT INTO app_state (id, data, version, updated_at) VALUES (1, ?, ?, datetime('now'))"
    ).run(JSON.stringify(toStore), newVersion);
    db.prepare('INSERT INTO app_state_history (version, data) VALUES (?, ?)').run(
      newVersion, JSON.stringify(toStore)
    );
    return res.json({ version: newVersion });
  }

  const clientVersion = Number(version);
  if (!Number.isFinite(clientVersion) || clientVersion !== existing.version) {
    const current = db.prepare('SELECT data, version FROM app_state WHERE id = 1').get();
    const currentData = JSON.parse(current.data);
    delete currentData.pwHashes;
    return res.status(409).json({
      error: 'conflict',
      message: 'The schedule was updated by someone else since you last loaded it.',
      data: currentData,
      version: current.version,
    });
  }

  const newVersion = existing.version + 1;
  db.prepare(
    "UPDATE app_state SET data = ?, version = ?, updated_at = datetime('now') WHERE id = 1"
  ).run(JSON.stringify(toStore), newVersion);
  db.prepare('INSERT INTO app_state_history (version, data) VALUES (?, ?)').run(
    newVersion, JSON.stringify(toStore)
  );

  res.json({ version: newVersion });
});

// ── GET /api/version — lightweight polling endpoint ────────────────────────
app.get('/api/version', (req, res) => {
  const row = db.prepare('SELECT version, updated_at FROM app_state WHERE id = 1').get();
  if (!row) return res.json({ version: 0, updated_at: null });
  res.json({ version: row.version, updated_at: row.updated_at });
});

// ── Serve the frontend ────────────────────────────────────────────────────
app.use(express.static(path.join(__dirname, 'public')));
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ── WEEKLY AUTO-BACKUP ────────────────────────────────────────────────────
// Copies schedule.db to data/backups/schedule-YYYY-MM-DD.db once a week.
// Keeps the 8 most recent backups and deletes older ones automatically.
function runBackup() {
  try {
    const date = new Date().toISOString().slice(0, 10);
    const dest = path.join(BACKUP_DIR, `schedule-${date}.db`);
    if (fs.existsSync(dest)) return; // already backed up today
    fs.copyFileSync(DB_FILE, dest);
    console.log(`[backup] Saved backup: ${dest}`);

    // Prune: keep only the 8 most recent backups
    const files = fs.readdirSync(BACKUP_DIR)
      .filter(f => f.startsWith('schedule-') && f.endsWith('.db'))
      .sort()          // alphabetical = chronological for YYYY-MM-DD
      .reverse();
    for (const old of files.slice(8)) {
      fs.unlinkSync(path.join(BACKUP_DIR, old));
      console.log(`[backup] Pruned old backup: ${old}`);
    }
  } catch (err) {
    console.error('[backup] Backup failed:', err.message);
  }
}

// Run once at startup (in case the server was down during the scheduled time),
// then check once every 24 hours.  The check is cheap — it just looks at
// whether today's backup file already exists.
if (fs.existsSync(DB_FILE)) runBackup();
setInterval(runBackup, 24 * 60 * 60 * 1000);

app.listen(PORT, () => {
  console.log(`Call schedule server running at http://localhost:${PORT}`);
  console.log(`Database file:   ${DB_FILE}`);
  console.log(`Backup folder:   ${BACKUP_DIR}`);
});
