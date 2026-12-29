import assert from 'node:assert/strict';
import type { Pool } from 'pg';

type Write = 'INSERT' | 'DELETE' | 'UPDATE' | 'UPDATE OF deleted_at' | 'UPDATE OF invitation_token';

// Holds the first request whose transaction reaches this table write, while it
// keeps every lock it has taken, until released. Nothing relies on sleeping.
export async function pauseAt(pool: Pool, table: string, event: Write, key: number, timeout = 5_000) {
  await pool.query(`CREATE FUNCTION pause_${key}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock(${key}); RETURN NULL; END $$;
    CREATE TRIGGER pause_${key} AFTER ${event} ON ${table} FOR EACH ROW EXECUTE FUNCTION pause_${key}();`);
  const blocker = await pool.connect();
  await blocker.query(`SELECT pg_advisory_lock(${key})`);
  const waiting = (events: string[]) => pool.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event = ANY($1)', [events]);
  const until = async (events: string[], n: number) => {
    const deadline = Date.now() + timeout;
    while ((await waiting(events)).rows[0]!.n < n) {
      assert.ok(Date.now() < deadline, `Expected ${n} request(s) waiting on ${events.join(' or ')}`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  return {
    // Wait for the write to reach the trigger before starting its competitors.
    paused: () => until(['advisory'], 1),
    // The first waiter on the row waits for the holder's transaction, the rest for the row.
    queued: (n = 1, events = ['transactionid', 'tuple']) => until(events, n),
    release: () => blocker.query(`SELECT pg_advisory_unlock(${key})`),
    async cleanup() {
      try { await blocker.query('SELECT pg_advisory_unlock_all()'); } finally { blocker.release(); }
      await pool.query(`DROP TRIGGER pause_${key} ON ${table}; DROP FUNCTION pause_${key}()`);
    },
  };
}
