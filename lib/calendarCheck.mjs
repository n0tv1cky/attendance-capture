// Run-time check of the Term calendar for classes the user cancelled by
// deleting their event (see lib/cancellations.mjs for the rules). Done live
// on every run, not left to calendar-sync's hourly job: its active hours end
// at 20:00, so a class deleted at 20:30 would otherwise still be marked at
// the 20:45 firing.
//
// Reuses calendar-sync's cached Google token instead of adding a Calendar
// scope here: both projects use the same oauth-client.json app, and that
// token already holds Calendar access. Adding a scope to this project's own
// token wouldn't stick anyway (see lib/gmailAuth.mjs's header: local-auth
// can't send prompt=consent, so an incremental scope is silently dropped).
// Only events.list is ever called with it.
//
// Never prompts for a login -- under launchd that would hang the run. A
// missing token or any API error throws, and the caller carries on as if
// nothing was cancelled (attendance still gets taken; the email says the
// check failed).

import { google } from "googleapis";
import fs from "node:fs";
import { loadCancellations, saveCancellations, listTaggedWithTombstones, reconcileCancellations } from "./cancellations.mjs";

function calendarClient(clientSecretFile, tokenFile) {
  if (!fs.existsSync(tokenFile)) throw new Error(`no calendar-sync login at ${tokenFile}`);
  const keys = JSON.parse(fs.readFileSync(clientSecretFile, "utf8"));
  const key = keys.installed ?? keys.web;
  const auth = new google.auth.OAuth2(key.client_id, key.client_secret);
  auth.setCredentials(JSON.parse(fs.readFileSync(tokenFile, "utf8")));
  return google.calendar({ version: "v3", auth });
}

// Returns { store, changes } -- the store after folding in what the
// calendar shows right now (saved back if anything changed).
export async function refreshCancellations(check, clientSecretFile) {
  const store = loadCancellations(check.cancellationsFile);
  const calendar = calendarClient(clientSecretFile, check.tokenFile);
  const listing = await listTaggedWithTombstones(calendar, check.calendarId, check.sourceTag);
  const changes = reconcileCancellations(store, listing);
  if (changes.seeded || changes.added.length || changes.restored.length) saveCancellations(check.cancellationsFile, store);
  return { store, changes };
}
