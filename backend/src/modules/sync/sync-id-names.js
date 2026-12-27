/**
 * Which record a till's own id means.
 *
 * `SyncIdMapping` has one row for each id in a shop. The first record keeps it. When another
 * till gives the same id to a record of its own, that till gets a row of its own beside it,
 * under `till:<device>/<id>`, and reads that one first. One till that gives one id to two
 * records has said nothing either can be found by: its own row then names no record, and a
 * change that names only that id waits until it names the server's.
 *
 * Everything that looks an id up asks here, so all of it reads the same rule.
 */

const OWN_NAME = /^till:[^/]*\//;
const NO_ONE_RECORD = "";

/** The id under which a till keeps its own meaning of `localId`. */
export const ownNameOf = (deviceId, localId) => `till:${encodeURIComponent(deviceId)}/${localId}`;
/** The id as the till gave it. */
export const asTillNamedIt = (localId) => localId.replace(OWN_NAME, "");

/**
 * Reads what ids mean to one till.
 *
 * @param {object} client - the open transaction, or `db`
 * @param {{ shopId: string, deviceId: string | null, entityTypes: string[], localIds: string[] }} asked
 * @returns {Promise<(entityType: string, localId: string) => object>} for each id: `serverId`, the
 *   record it means or null; `isMine`, whether this till gave it; `unclear`, that it gave it
 *   twice; and the two rows, `shared` and `own`.
 */
export async function readIdNames(client, { shopId, deviceId, entityTypes, localIds }) {
  const ids = [...new Set(localIds)];
  const rows = ids.length === 0 ? [] : await client.syncIdMapping.findMany({
    where: { shopId, entityType: { in: entityTypes }, localId: { in: deviceId ? ids.flatMap((id) => [id, ownNameOf(deviceId, id)]) : ids } },
  });
  const rowOf = (entityType, localId) => rows.find((row) => row.entityType === entityType && row.localId === localId) ?? null;
  return (entityType, localId) => {
    const shared = rowOf(entityType, localId);
    const own = deviceId ? rowOf(entityType, ownNameOf(deviceId, localId)) : null;
    const unclear = own?.serverId === NO_ONE_RECORD;
    return {
      shared,
      own,
      unclear,
      serverId: unclear ? null : (own ?? shared)?.serverId ?? null,
      isMine: Boolean(own ?? (deviceId && shared?.deviceId === deviceId)),
    };
  };
}

/**
 * What to do so that `localId` means `serverId` to this till. It never moves another till's id,
 * nor one of its own away from a record that is still there.
 *
 * @param {object} name - from `readIdNames`
 * @param {{ entityType: string, localId: string, serverId: string }} mapping
 * @param {string | null} deviceId
 * @param {(serverId: string) => Promise<boolean>} isThere - whether a record is there and not deleted
 * @returns {Promise<{ means: boolean, unclear?: boolean, create?: object, change?: object, clash?: string, first?: string }>}
 *   `means`: afterwards the id means this record. `unclear`: it cannot mean one record.
 *   `create`: a row to add. `change`: a row to change, while it still says what was read.
 *   `clash`: what to write down, with the `first` record that had the id.
 */
export async function planIdName(name, { entityType, localId, serverId }, deviceId, isThere) {
  if (name.serverId === serverId) return { means: true };
  if (!name.shared && !name.own) return { means: true, create: { entityType, localId, serverId } };
  if (name.unclear || !deviceId) return { means: false, unclear: true };

  const ownName = ownNameOf(deviceId, localId);
  if (!name.isMine) return { means: true, create: { entityType, localId: ownName, serverId }, clash: "SYNC_LOCAL_ID_SHARED", first: name.shared.serverId };

  // This till has said something else before. A record that is gone gives way to one that is there.
  if (!await isThere(serverId)) return { means: false };
  const row = name.own ?? name.shared;
  if (!await isThere(row.serverId)) return { means: true, change: { row, serverId }, clash: "SYNC_LOCAL_ID_REPLACED", first: row.serverId };
  return {
    means: false,
    unclear: true,
    ...(name.own ? { change: { row, serverId: NO_ONE_RECORD } } : { create: { entityType, localId: ownName, serverId: NO_ONE_RECORD } }),
    clash: "SYNC_LOCAL_ID_SHARED",
    first: row.serverId,
  };
}
