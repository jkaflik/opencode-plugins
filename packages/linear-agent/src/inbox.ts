import { Database } from "bun:sqlite"
import type { Delivery } from "./webhook"

type Job = Delivery & { attempts: number }

export class Inbox {
  constructor(readonly db: Database) {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS jobs (
        key TEXT PRIMARY KEY, thread TEXT NOT NULL, action TEXT NOT NULL,
        text TEXT NOT NULL, title TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS bindings (
        thread TEXT PRIMARY KEY, session TEXT NOT NULL UNIQUE
      );
      CREATE INDEX IF NOT EXISTS pending ON jobs(due) WHERE done=0;
      CREATE INDEX IF NOT EXISTS thread_jobs ON jobs(thread,action,done);
    `)
  }

  add(event: Delivery) {
    this.db.query("INSERT OR IGNORE INTO jobs(key,thread,action,text,title) VALUES(?,?,?,?,?)")
      .run(event.key, event.thread, event.action, event.text, event.title)
  }

  next(now = Date.now()) {
    // A follow-up may arrive before its create. Stops supersede pending work.
    return this.db.query<Job, [number]>(`
      SELECT j.* FROM jobs j WHERE j.done=0 AND j.due<=? AND (
        j.action IN ('created','stop') OR (
          EXISTS (SELECT 1 FROM jobs c WHERE c.thread=j.thread AND c.action='created' AND c.done=1)
          AND NOT EXISTS (SELECT 1 FROM jobs p WHERE p.thread=j.thread AND p.action='prompted'
                          AND p.done=0 AND p.rowid<j.rowid)
        )
      ) ORDER BY (j.action='stop') DESC, j.rowid LIMIT 1
    `).get(now)
  }

  finish(key: string) {
    this.db.query("UPDATE jobs SET done=1,text='',title='' WHERE key=?").run(key)
  }

  stopped(thread: string) {
    return !!this.db.query("SELECT 1 FROM jobs WHERE thread=? AND action='stop'").get(thread)
  }

  retry(job: Job) {
    const delay = Math.min(60_000, 1000 * 2 ** Math.min(job.attempts, 6))
    this.db.query("UPDATE jobs SET attempts=attempts+1,due=? WHERE key=?").run(Date.now() + delay, job.key)
  }

  bind(thread: string, session: string) {
    this.db.query("INSERT OR IGNORE INTO bindings(thread,session) VALUES(?,?)").run(thread, session)
  }

  session(thread: string) {
    return this.db.query<{ session: string }, [string]>("SELECT session FROM bindings WHERE thread=?").get(thread)?.session
  }

  thread(session: string) {
    return this.db.query<{ thread: string }, [string]>("SELECT thread FROM bindings WHERE session=?").get(session)?.thread
  }
}
