/** FTS catalog snapshots live no longer than the read pool which supplied them. */
const catalogs = new Map<string, Promise<ReadonlySet<string> | null>>();
let subscribed = false;

export async function getPoolFtsIndexes(repoId: string): Promise<ReadonlySet<string> | null> {
  const pool = await import('../lbug/pool-adapter.js');
  if (!subscribed) {
    pool.addPoolCloseListener((closedRepo) => catalogs.delete(closedRepo));
    subscribed = true;
  }
  let pending = catalogs.get(repoId);
  if (!pending) {
    pending = (async () => {
      try {
        const rows = await pool.executeParameterized(repoId, 'CALL SHOW_INDEXES() RETURN *', {});
        // Unknown/older catalog shapes must not suppress otherwise usable FTS.
        if (!Array.isArray(rows) || rows.some((r) => typeof r?.index_name !== 'string'))
          return null;
        return new Set<string>(rows.map((r) => r.index_name));
      } catch {
        return null;
      }
    })();
    catalogs.set(repoId, pending);
  }
  const result = await pending;
  // Ignore a catalog from a pool closed while SHOW_INDEXES was in flight.
  if (catalogs.get(repoId) !== pending) return null;
  if (result === null) catalogs.delete(repoId);
  return result;
}
