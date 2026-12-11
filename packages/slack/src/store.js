import { Database } from "bun:sqlite"
import { mkdirSync, chmodSync } from "node:fs"
import { join } from "node:path"
import { initial } from "./settings.js"

export function openStore(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const file = join(directory, "bridge.sqlite")
  const db = new Database(file, { create: true, strict: true })
  chmodSync(file, 0o600)
  db.exec(`PRAGMA journal_mode=WAL;
    PRAGMA synchronous=NORMAL;
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, team TEXT, bot TEXT, channel TEXT, ts TEXT, owner TEXT,
      UNIQUE(team,bot,channel,ts));
    CREATE TABLE IF NOT EXISTS cards (key TEXT PRIMARY KEY, target TEXT, request TEXT, kind TEXT, root TEXT, ts TEXT,
      UNIQUE(target,request));
    CREATE TABLE IF NOT EXISTS config_forms (id TEXT PRIMARY KEY, session TEXT, revision INTEGER);
    CREATE TABLE IF NOT EXISTS card_info (key TEXT PRIMARY KEY, title TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS form_drafts (id TEXT PRIMARY KEY, card TEXT, member TEXT, state TEXT, updated INTEGER);
    CREATE INDEX IF NOT EXISTS drafts_by_card ON form_drafts(card);
    CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, session TEXT, ts TEXT, pending INTEGER, created INTEGER);
    CREATE INDEX IF NOT EXISTS pending_receipts ON receipts(session,pending);
    CREATE TABLE IF NOT EXISTS progress_notes (session TEXT PRIMARY KEY, run TEXT NOT NULL, started INTEGER NOT NULL, ts TEXT);
    CREATE TABLE IF NOT EXISTS bot_posts (id TEXT PRIMARY KEY, team TEXT, bot TEXT, channel TEXT, ts TEXT, text TEXT, created INTEGER);
  `)
  const expire = () => {
    db.run("DELETE FROM form_drafts WHERE updated < unixepoch()-86400")
    db.run("DELETE FROM receipts WHERE created < unixepoch()-172800")
    db.run("DELETE FROM bot_posts WHERE created < unixepoch()-2592000")
  }
  expire()
  return {
    settings: () => ({ ...initial, ...JSON.parse(db.query("SELECT value FROM settings WHERE id=1").get()?.value ?? "{}") }),
    save: config => db.query("INSERT OR REPLACE INTO settings VALUES (1,?)").run(JSON.stringify(config)),
    thread: id => db.query("SELECT * FROM threads WHERE id=?").get(id),
    bind: row => db.query("INSERT OR IGNORE INTO threads VALUES (?,?,?,?,?,?)").run(row.id, row.team, row.bot, row.channel, row.ts, row.owner),
    trackPost: row => {
      db.run("DELETE FROM bot_posts WHERE created < unixepoch()-2592000")
      db.query("INSERT OR REPLACE INTO bot_posts VALUES (?,?,?,?,?,?,unixepoch())").run(row.id, row.team, row.bot, row.channel, row.ts, row.text)
    },
    botPost: id => db.query("SELECT * FROM bot_posts WHERE id=? AND created >= unixepoch()-2592000").get(id),
    dropPost: id => db.query("DELETE FROM bot_posts WHERE id=?").run(id),
    card: key => db.query("SELECT * FROM cards WHERE key=?").get(key),
    request: (target, request) => db.query("SELECT * FROM cards WHERE target=? AND request=?").get(target, request),
    addCard: row => db.query("INSERT INTO cards VALUES (?,?,?,?,?,NULL)").run(row.key, row.target, row.request, row.kind, row.root),
    posted: (key, ts) => db.query("UPDATE cards SET ts=? WHERE key=?").run(ts, key),
    describeCard: (key, title) => db.query("INSERT OR REPLACE INTO card_info VALUES (?,?)").run(key, title),
    cardTitle: key => db.query("SELECT title FROM card_info WHERE key=?").get(key)?.title,
    dropCard: db.transaction(key => {
      db.query("DELETE FROM form_drafts WHERE card=?").run(key)
      db.query("DELETE FROM card_info WHERE key=?").run(key)
      db.query("DELETE FROM cards WHERE key=?").run(key)
    }),
    putDraft: (id, card, member, state) => {
      db.run("DELETE FROM form_drafts WHERE updated < unixepoch()-86400")
      db.query("INSERT OR REPLACE INTO form_drafts VALUES (?,?,?,?,unixepoch())").run(id, card, member, JSON.stringify(state))
    },
    draft: id => {
      const row = db.query("SELECT * FROM form_drafts WHERE id=? AND updated >= unixepoch()-86400").get(id)
      return row && { ...row, state: JSON.parse(row.state) }
    },
    dropDraft: id => db.query("DELETE FROM form_drafts WHERE id=?").run(id),
    receipt: (id, session, ts) => {
      db.run("DELETE FROM receipts WHERE created < unixepoch()-172800")
      return db.query("INSERT OR IGNORE INTO receipts VALUES (?,?,?,1,unixepoch())").run(id, session, ts).changes === 1
    },
    reopenReceipt: id => db.query("UPDATE receipts SET pending=1 WHERE id=? AND pending=0").run(id).changes === 1,
    delivered: (session, id) => db.query("UPDATE receipts SET pending=2 WHERE session=? AND id=? AND pending=1").run(session, id),
    receiptTs: (session, id) => db.query("SELECT ts FROM receipts WHERE session=? AND id=? AND pending>0").get(session, id)?.ts,
    finishReceipts: (session, ts = null) => db.query("UPDATE receipts SET pending=0 WHERE session=? AND ((? IS NULL AND pending=2) OR (ts=? AND pending>0)) RETURNING ts").all(session, ts, ts),
    pendingSessions: () => db.query("SELECT DISTINCT session FROM receipts WHERE pending>0").all().map(row => row.session),
    finishAllReceipts: session => db.query("UPDATE receipts SET pending=0 WHERE session=? AND pending>0 RETURNING ts").all(session),
    progress: session => db.query("SELECT * FROM progress_notes WHERE session=?").get(session),
    progressList: () => db.query("SELECT * FROM progress_notes").all(),
    beginProgress: (session, run, started) => db.query("INSERT OR REPLACE INTO progress_notes VALUES (?,?,?,NULL)").run(session, run, started),
    progressPosted: (session, run, ts) => db.query("UPDATE progress_notes SET ts=? WHERE session=? AND run=?").run(ts, session, run),
    endProgress: (session, run) => db.query("DELETE FROM progress_notes WHERE session=? AND run=?").run(session, run),
    addForm: (id, session, revision) => db.query("INSERT INTO config_forms VALUES (?,?,?)").run(id, session, revision),
    forms: () => db.query("SELECT * FROM config_forms").all(),
    dropForm: id => db.query("DELETE FROM config_forms WHERE id=?").run(id),
    close: () => db.close(),
  }
}
