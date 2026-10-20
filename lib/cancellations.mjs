// Classes the user cancelled by deleting their event from the Term calendar.
//
// Shared with the sibling calendar-sync project, which keeps an identical
// copy of this file (lib/cancellations.mjs there) and owns the store file
// both read and write (~/.calendar-sync/cancellations.json, outside
// ~/Documents so launchd jobs can read it). Edit both copies together.
//
// Why a store and not just "is there a live event": a deleted event leaves
// a tombstone (events.list with showDeleted:true returns it with status
// "cancelled", still carrying extendedProperties.private.{source,key} --
// confirmed live 2026-10-20, a tombstone from Aug 27 was still listed on
// Oct 20). But calendar-sync's own deletions leave the exact same tombstone
// (a cell blanked on the sheet), and nothing on a tombstone says who
// deleted it. So:
//   - deletedBySync: every event id calendar-sync itself deletes, recorded
//     just before the delete. Those tombstones never count as a user
//     cancellation, even if the sheet later re-adds that class.
//   - cancelled: key -> details, recorded the first time a user-made
//     tombstone is seen. Kept even after Google purges the tombstone, since
//     session numbering (both tools) skips cancelled classes and must not
//     shift back weeks later.
//
// Precedence for a key: a live event wins (restoring the event from
// Calendar's bin un-cancels it and clears the entry); otherwise a tombstone
// not in deletedBySync means cancelled; otherwise the store's word stands.
//
// Only an event deleted before it ended counts. Deleting a class that
// already happened (tidying up the calendar) would otherwise renumber every
// later session of that course after the fact; such a tombstone is
// ignored, and calendar-sync simply puts the event back.
//
// First run with no store file: every tombstone already on the calendar
// predates this feature, so all of them are seeded into deletedBySync
// rather than read as cancellations (14 existed on 2026-10-20, all from
// calendar-sync's own sheet-driven deletions).

import fs from "node:fs";
import path from "node:path";

export function loadCancellations(file) {
  if (!fs.existsSync(file)) return { cancelled: {}, deletedBySync: [], isNew: true };
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  return { cancelled: raw.cancelled ?? {}, deletedBySync: raw.deletedBySync ?? [], isNew: false };
}

// Atomic (temp file + rename): two projects write this file, and a reader
// must never see a half-written one. deletedBySync is merged with whatever
// is on disk first, so an id the other project added since this one loaded
// the file isn't lost -- a lost id would later read as a user cancellation.
export function saveCancellations(file, store) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) {
    try {
      const onDisk = JSON.parse(fs.readFileSync(file, "utf8")).deletedBySync ?? [];
      store.deletedBySync = [...new Set([...onDisk, ...store.deletedBySync])];
    } catch {
      // unreadable file -- overwrite it with what we have
    }
  }
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ cancelled: store.cancelled, deletedBySync: store.deletedBySync }, null, 2) + "\n");
  fs.renameSync(tmp, file);
  store.isNew = false;
}

// Every event tagged with sourceTag, split into live events (key -> event)
// and tombstones (key -> [event, ...]) -- kept apart because a key can have
// both at once (a deleted event and the one created after it).
export async function listTaggedWithTombstones(calendar, calendarId, sourceTag) {
  const live = new Map();
  const tombstones = new Map();
  let pageToken;
  do {
    const res = await calendar.events.list({
      calendarId,
      privateExtendedProperty: [`source=${sourceTag}`],
      maxResults: 2500,
      pageToken,
      showDeleted: true,
      singleEvents: true,
    });
    for (const ev of res.data.items ?? []) {
      const key = ev.extendedProperties?.private?.key;
      if (!key) continue;
      if (ev.status === "cancelled") {
        if (!tombstones.has(key)) tombstones.set(key, []);
        tombstones.get(key).push(ev);
      } else {
        live.set(key, ev);
      }
    }
    pageToken = res.data.nextPageToken;
  } while (pageToken);
  return { live, tombstones };
}

// Applies the precedence rules above to the store, in place. Returns what
// changed, for logs/emails. Never touches the calendar.
export function reconcileCancellations(store, { live, tombstones }, now = new Date()) {
  const added = [];
  const restored = [];

  if (store.isNew) {
    const known = new Set(store.deletedBySync);
    for (const evs of tombstones.values()) for (const ev of evs) if (!known.has(ev.id)) store.deletedBySync.push(ev.id);
    return { added, restored, seeded: true };
  }

  const bySync = new Set(store.deletedBySync);
  for (const [key, evs] of tombstones) {
    if (live.has(key) || store.cancelled[key]) continue;
    const deletedBeforeEnd = (ev) => !ev.end?.dateTime || !ev.updated || new Date(ev.updated) < new Date(ev.end.dateTime);
    const userDeleted = evs.find((ev) => !bySync.has(ev.id) && deletedBeforeEnd(ev));
    if (!userDeleted) continue;
    const entry = { summary: userDeleted.summary ?? null, start: userDeleted.start?.dateTime ?? null, eventId: userDeleted.id, detectedAt: now.toISOString() };
    store.cancelled[key] = entry;
    added.push({ key, ...entry });
  }
  for (const key of Object.keys(store.cancelled)) {
    if (live.has(key)) {
      restored.push({ key, ...store.cancelled[key] });
      delete store.cancelled[key];
    }
  }
  return { added, restored, seeded: false };
}

export function cancelledKeySet(store) {
  return new Set(Object.keys(store.cancelled));
}
