#!/usr/bin/env node
// Marks Zoom-class attendance into the MSDSM coursewise attendance sheet.
//
// Pipeline:
//   0. If not already in the configured Zoom meeting (and not reading from
//      --participants-file), join it muted/video-off, and leave again at
//      the end -- but only if we're the one who joined. A meeting already
//      running when this starts is left exactly as found. See
//      lib/zoomMeeting.mjs for how join/leave/mute are actually driven.
//   1. Read the schedule .xlsx (Drive, view-only) -> figure out which
//      subject(s) plausibly correspond to "the class we're in / just
//      finished", from today's date + current time vs the configured slots.
//   2. Read the live Zoom participant list -- via a macOS Accessibility
//      read of the open Participants window, not "Copy Participant List"
//      (that menu option turned out to be host/co-host only). See
//      lib/participants.mjs for the mechanics and why they're reliable.
//   3. Match each participant against the subject's roster tab(s) in the
//      attendance sheet (roll number > exact name > confident fuzzy name;
//      anything else is reported, not guessed).
//   4. Write "Present" into the right session column for confident matches
//      only, and only into currently-blank cells (idempotent).
//
// Usage:
//   node mark-attendance.mjs                       # dry run (default) -- prints the plan, writes nothing
//   node mark-attendance.mjs --apply                # actually writes to the sheet
//   node mark-attendance.mjs --subject ME           # override auto-detected subject (abbreviation or "DSM 107")
//   node mark-attendance.mjs --session 5            # override auto-picked session column
//   node mark-attendance.mjs --participants-file p.txt   # read participant list from a file, skipping Zoom entirely
//   node mark-attendance.mjs --no-leave             # don't auto-leave even if we're the one who joined
//   node mark-attendance.mjs --config path/to/config.json
//   node mark-attendance.mjs --apply --unattended   # for the scheduled launchd job -- see below

import { google } from "googleapis";
import dns from "node:dns/promises";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";

import { getGoogleAuthClient } from "./lib/googleAuth.mjs";
import { fetchScheduleWorkbookCached, parseTimetable, parseLegend, findCandidateSessions, findSlotByColumn, findSlotAtMinute, countSessionOccurrences, listSessionOccurrences, diffTimetables, classKey } from "./lib/schedule.mjs";
import { refreshCancellations } from "./lib/calendarCheck.mjs";
import { loadCancellations, cancelledKeySet } from "./lib/cancellations.mjs";
import { listSubjectTabs, loadTab, resolveSessionColumn, toIsoDate, writePresent, ensureSessionHeaderDate } from "./lib/attendanceSheet.mjs";
import { loadParticipants, parseParticipantList, readParticipantsViaAccessibility } from "./lib/participants.mjs";
import { matchParticipant } from "./lib/match.mjs";
import { isInMeeting, isScreenLocked, joinMeeting, leaveMeeting, ensureParticipantsPanelOpen, ensureMutedAndVideoOff } from "./lib/zoomMeeting.mjs";
import { makeRunId, logRun, logParticipants } from "./lib/analytics.mjs";
import { sendNotification } from "./lib/notify.mjs";
import { buildSkippedEmail, buildRunEmail, buildFailedEmail } from "./lib/emailTemplate.mjs";
import { mergeLocalConfig } from "./lib/configLocal.mjs";

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const NO_LEAVE = args.includes("--no-leave");
// --unattended is for the scheduled launchd job only (see
// docs/background-automation.md's pattern + scripts/attendance's own
// launchd files): no readline prompt exists in that context (no TTY), so
// instead of blocking forever on rl.question() when the schedule is
// ambiguous or nothing's on today, it logs the outcome, emails a report via
// lib/notify.mjs, and exits cleanly -- exactly the "skip and log" behavior
// the interactive manual-prompt gives a human, minus the human.
const UNATTENDED = args.includes("--unattended");
// --capture-only: an evidence snapshot, nothing more. Saves who is in the
// room at one of config.scheduledRuns.evidenceMinutes into the class (e.g.
// 15 and 45, either side of the marking run at 30), so when a student says
// they dropped out right when attendance was taken, there's a record to
// check (see who-was-there.mjs). Never writes to the sheet, never emails --
// a failed capture is only logged. Fired by its own LaunchAgent
// (hub job attendance-capture).
const CAPTURE_ONLY = args.includes("--capture-only");
// --pre-class: fired scheduledRuns.preClassMinutes before each slot (its
// own LaunchAgent, com.n0tv1cky.attendance-preclass). If a class is about
// to start, prints KEEP_AWAKE_SECONDS=<n> and then blocks in caffeinate for
// that long itself (see below) -- an idle Mac would
// otherwise sleep its display and lock, and nothing can join Zoom on a
// locked screen. If the screen is already locked, emails a warning so it
// can be unlocked before the marking run.
const PRE_CLASS = args.includes("--pre-class");
const flagValue = (name) => {
  const idx = args.indexOf(name);
  return idx !== -1 ? args[idx + 1] : undefined;
};
const SUBJECT_OVERRIDE = flagValue("--subject");
const SESSION_OVERRIDE = flagValue("--session") ? parseInt(flagValue("--session"), 10) : null;
// --time-slot <N>: 0-based timetable column of a one-off class not in
// config.timeSlots (e.g. 8 for an extra column added after the last known
// one). Subject comes from today's cell in that column unless --subject is
// also given; the session number counts through that column.
const TIME_SLOT = flagValue("--time-slot") != null ? parseInt(flagValue("--time-slot"), 10) : null;
const PARTICIPANTS_FILE = flagValue("--participants-file");
// --date YYYY-MM-DD: the date of the class being marked, for replaying a past
// class (e.g. from a saved participant snapshot). Drives the session count,
// the dated-header lookup and the header stamp. Needs --subject or
// --time-slot, since live detection only makes sense for today.
const DATE_ARG = flagValue("--date");
if (DATE_ARG != null && !/^\d{4}-\d{2}-\d{2}$/.test(DATE_ARG)) throw new Error(`--date must be YYYY-MM-DD, got "${DATE_ARG}".`);
// End of that day, so every slot of the day counts as started; for a live
// run, now.
const CLASS_DATE = DATE_ARG ? new Date(`${DATE_ARG}T23:59:00`) : new Date();
if ((CAPTURE_ONLY || PRE_CLASS) && (APPLY || DATE_ARG || PARTICIPANTS_FILE || SUBJECT_OVERRIDE || TIME_SLOT != null || SESSION_OVERRIDE != null)) {
  throw new Error("--capture-only / --pre-class take no other mode flags: they only act on the class happening now.");
}
const CONFIG_PATH = flagValue("--config") ?? new URL("./config.json", import.meta.url).pathname;

// Set as soon as a live participant snapshot is written to disk (see main()),
// so the failure email can point at it if anything downstream goes wrong.
let SNAPSHOT_PATH = null;
// The class a run is for, once known -- logged with a failure, so a class
// whose marking run failed is still on record as held (resolveSessionColumn's
// heldEvidence; see findHeldEvidence).
let RUN_CLASS = null;

// The automation hub's one-result-per-run contract: when HUB_RESULT_FILE is
// set, write {"result": "ok|nothing|failed", "summary": "..."} there before
// exiting. Summaries carry counts and course codes only, never names.
let HUB_RESULT = null;
function setResult(result, summary) {
  HUB_RESULT = { result, summary };
}
function writeHubResult(fallback) {
  const file = process.env.HUB_RESULT_FILE;
  if (!file) return;
  try {
    fs.writeFileSync(file, JSON.stringify(HUB_RESULT ?? fallback));
  } catch (err) {
    console.error(`WARN: couldn't write HUB_RESULT_FILE: ${err.message}`);
  }
}

function expandHome(p) {
  return p.startsWith("~") ? path.join(os.homedir(), p.slice(1)) : p;
}

function loadConfig() {
  const configDir = path.dirname(CONFIG_PATH);
  const raw = mergeLocalConfig(configDir, JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")));
  raw.googleOAuth.clientSecretFile = path.resolve(configDir, raw.googleOAuth.clientSecretFile);
  raw.googleOAuth.tokenFile = expandHome(raw.googleOAuth.tokenFile);
  raw.logging.runsLogFile = expandHome(raw.logging.runsLogFile);
  raw.logging.participantsLogFile = expandHome(raw.logging.participantsLogFile);
  raw.notifications.tokenFile = expandHome(raw.notifications.tokenFile);
  if (raw.calendarCheck) {
    raw.calendarCheck.tokenFile = expandHome(raw.calendarCheck.tokenFile);
    raw.calendarCheck.cancellationsFile = expandHome(raw.calendarCheck.cancellationsFile);
  }
  return raw;
}

// Saves a participant list next to the run logs: a plain one-name-per-line
// .txt (replayable with --participants-file) plus a .json with what it was
// for. purpose "mark" is the run that wrote attendance, "evidence" a
// --capture-only one; minute is how far into the class it was taken. Both
// are read by who-was-there.mjs.
function saveSnapshot(config, runId, lines, meta) {
  const snapshotDir = path.join(path.dirname(config.logging.runsLogFile), "snapshots");
  fs.mkdirSync(snapshotDir, { recursive: true });
  const base = path.join(snapshotDir, runId.replace(/[:]/g, "-"));
  fs.writeFileSync(`${base}.txt`, lines.join("\n") + "\n");
  fs.writeFileSync(`${base}.json`, JSON.stringify({ runId, at: new Date().toISOString(), ...meta, count: lines.length }, null, 2));
  return `${base}.txt`;
}

// A saved Zoom snapshot (evidence capture, or a marking run's own read) of
// the given class with enough people in the room to be the class itself,
// not an empty meeting. A failed run on its own isn't evidence: a run that
// failed on a locked screen says nothing about whether the class was held.
const MIN_EVIDENCE_PARTICIPANTS = 5;
function findHeldEvidence(config, subjectCode, occurrence) {
  if (!occurrence) return null;
  const classDate = toIsoDate(occurrence.date);
  const dir = path.join(path.dirname(config.logging.runsLogFile), "snapshots");
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return null;
  }
  for (const f of files.sort()) {
    let meta;
    try {
      meta = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
    } catch {
      continue;
    }
    if (meta.subjectCode !== subjectCode || meta.classDate !== classDate) continue;
    if (occurrence.label && meta.scheduleSlot?.label && meta.scheduleSlot.label !== occurrence.label) continue;
    if ((meta.count ?? 0) < MIN_EVIDENCE_PARTICIPANTS) continue;
    const time = new Date(meta.at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
    return { date: classDate, evidence: `${meta.count} in the Zoom room at ${time}, snapshot ${path.join(dir, f).replace(/\.json$/, ".txt")}` };
  }
  return null;
}

// One retry, after reopening the panel. Seen twice (2026-10-29 19:30,
// 2026-11-09 20:45): the panel reported opened via Cmd+U, then the reader
// couldn't see it. The 11-09 run found a meeting already open (left over
// from the 19:30 run's timed-out join), so the panel may have been toggled
// shut or still drawing.
function readParticipantsWithRetry() {
  try {
    return readParticipantsViaAccessibility();
  } catch (err) {
    if (!/Participants window isn't open/.test(err.message) || isScreenLocked()) throw err;
    console.log("  Participants list not readable -- reopening the panel and retrying once...");
    execFileSync("sleep", ["2"]);
    ensureParticipantsPanelOpen();
    return readParticipantsViaAccessibility();
  }
}

function assertScreenUnlocked() {
  if (isScreenLocked()) {
    throw new Error("The Mac's screen is locked, so Zoom can't be driven -- didn't try to join. Unlock it (and keep it from locking during class), then re-run. The pre-class run keeps the display awake from shortly before each class, which prevents idle locks but not a manual lock or a closed lid.");
  }
}

// Right after a wake from sleep, DNS can take a while to come back (the
// 2026-11-08 15:15 run died on ENOTFOUND oauth2.googleapis.com, and so did
// its failure email). Waits up to `seconds` for it; carries on regardless
// so a real outage still fails with the usual error.
async function waitForNetwork(seconds = 90) {
  const deadline = Date.now() + seconds * 1000;
  let waited = false;
  for (;;) {
    try {
      await dns.lookup("oauth2.googleapis.com");
      if (waited) console.log("  network is back.");
      return;
    } catch {
      if (Date.now() >= deadline) return;
      if (!waited) console.log("Waiting for the network (DNS isn't resolving yet)...");
      waited = true;
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

function minutesIntoSlot(slotStart, at = new Date()) {
  if (!slotStart) return null;
  const [h, m] = slotStart.split(":").map(Number);
  return at.getHours() * 60 + at.getMinutes() - (h * 60 + m);
}

function resolveSubjectArg(rawArg, subjectCodeMap) {
  const s = rawArg.trim();
  if (/^DSM\s*\d{3}$/i.test(s)) return `DSM ${s.match(/\d{3}/)[0]}`;
  return subjectCodeMap[s.toUpperCase()] ?? null;
}

// Fetches + parses the schedule once, needed both for subject auto-detection
// and for computing the authoritative session number (see
// countSessionOccurrences in lib/schedule.mjs) -- skipped entirely only when
// both --subject and --session are given explicitly, since nothing in this
// run would use it.
//
// Downloads the file only when Drive's checksum says it changed (see
// fetchScheduleWorkbookCached), and then lists which cells changed since the
// last copy -- handy for spotting a class the admins cleared or moved.
async function loadTimetable(config, drive) {
  console.log("Reading schedule sheet...");
  const { workbook, fromCache, previousWorkbook } = await fetchScheduleWorkbookCached(drive, config.scheduleFile.id, path.dirname(config.logging.runsLogFile));
  const timetableRows = parseTimetable(workbook, config.scheduleFile.sheetName, config.scheduleFile.legendMarker);
  if (fromCache) console.log("  unchanged since the last run -- using the cached copy.");
  else if (previousWorkbook?.Sheets[config.scheduleFile.sheetName]) { // not last term's workbook
    const changes = diffTimetables(parseTimetable(previousWorkbook, config.scheduleFile.sheetName, config.scheduleFile.legendMarker), timetableRows);
    console.log(`  changed since the last run (${changes.length} cell(s)):`);
    for (const c of changes) console.log(`    ${c.date} ${c.header || `column ${c.column}`}: "${c.before}" -> "${c.after}"`);
  }

  const legend = parseLegend(workbook, config.scheduleFile.sheetName, config.scheduleFile.legendMarker);
  for (const [abbrev, code] of Object.entries(legend)) {
    if (config.subjectCodeMap[abbrev] && config.subjectCodeMap[abbrev] !== code) {
      console.warn(`WARNING: config.json's subjectCodeMap["${abbrev}"] = "${config.subjectCodeMap[abbrev]}" but the schedule's own legend says "${code}" -- update config.json if the schedule changed.`);
    }
  }
  return timetableRows;
}

// Returns { subjectCode, detection: "override"|"auto-live"|"auto-recent"|"manual-prompt"|"skipped-no-schedule"|"skipped-none-live"|"skipped-ambiguous"|"skipped-recent-only", scheduleSlot, skipInfo }
// -- scheduleSlot (label/rawCell/tier) is null for "override", populated
// otherwise, for the run log to capture exactly how the subject was decided
// without having to re-derive it from prose. subjectCode is null only for
// the two "skipped-*" outcomes (--unattended only -- see below); skipInfo
// carries what a human/notification needs to explain why.
async function pickSubject(config, timetableRows, rl, cancelledKeys) {
  if (SUBJECT_OVERRIDE && TIME_SLOT == null) {
    const resolved = resolveSubjectArg(SUBJECT_OVERRIDE, config.subjectCodeMap);
    if (!resolved) throw new Error(`--subject "${SUBJECT_OVERRIDE}" isn't a known abbreviation or "DSM <N>" code.`);
    console.log(`Using --subject override: ${resolved}`);
    return { subjectCode: resolved, detection: "override", scheduleSlot: null };
  }

  if (TIME_SLOT != null) {
    const slot = findSlotByColumn(timetableRows, config, TIME_SLOT, CLASS_DATE);
    const subjectCode = SUBJECT_OVERRIDE ? resolveSubjectArg(SUBJECT_OVERRIDE, config.subjectCodeMap) : slot.subjectCode;
    if (!subjectCode) throw new Error(`--subject "${SUBJECT_OVERRIDE}" isn't a known abbreviation or "DSM <N>" code.`);
    console.log(`Using --time-slot ${TIME_SLOT}: ${subjectCode} ("${slot.rawCell}")`);
    return { subjectCode, detection: "override-time-slot", scheduleSlot: { label: `column ${TIME_SLOT}`, rawCell: slot.rawCell, tier: "override", column: TIME_SLOT } };
  }

  if (DATE_ARG) throw new Error("--date needs --subject or --time-slot (auto-detection only works for a class happening now).");

  const { todayRow, candidates, allToday, tier } = findCandidateSessions(timetableRows, config, new Date());
  if (!todayRow) {
    if (UNATTENDED) {
      console.log("Today's date isn't in the schedule sheet -- skipping (unattended).");
      return { subjectCode: null, detection: "skipped-no-schedule", scheduleSlot: null, skipInfo: { reason: "Today's date isn't in the schedule sheet." } };
    }
    throw new Error("Today's date isn't in the schedule sheet. Pass --subject to skip auto-detection.");
  }
  // Unattended runs only act on a slot that is live right now. A "recent"
  // match means the class already ended, but the participant list is a live
  // snapshot of the one shared meeting link -- so it shows whoever is in the
  // room at this moment, not who attended that class. Found live
  // (2026-10-10): the 12:00 class was cancelled (its cell blanked), so the
  // 12:30 firing fell back to the 10:45 class (MC) as "recent" and marked the
  // 4 people waiting in the room for the cancelled class as present in MC.
  // Every scheduled firing is ~30 min into its own slot, so a real class is
  // always "live" when it fires; "recent" only ever means "this slot has no
  // class". Manual runs keep the fallback (a person chose to run it then).
  if (UNATTENDED && tier === "recent" && candidates.length > 0) {
    const reason = `No class is live right now; ${candidates.map((c) => `${c.subjectCode} (${c.slot.label}, ${c.slot.start}-${c.slot.end})`).join(", ")} already ended, and the Zoom room now wouldn't show who attended it.`;
    console.log(`Skipping (unattended): ${reason}`);
    return { subjectCode: null, detection: "skipped-recent-only", scheduleSlot: null, skipInfo: { reason, allToday: allToday.map((c) => ({ label: c.slot.label, subjectCode: c.subjectCode, rawCell: c.rawCell })) } };
  }
  if (candidates.length === 1) {
    const c = candidates[0];
    // Cancelled by deleting its calendar event (see lib/calendarCheck.mjs).
    // Checked before Zoom is touched: the room may still hold people waiting
    // for a class that isn't happening.
    if (cancelledKeys.has(classKey(c.subjectCode, new Date(), c.slot.label))) {
      const reason = `${c.subjectCode} (${c.slot.label}, ${c.slot.start}-${c.slot.end}) is cancelled -- its event was deleted from your calendar. Restore it from Calendar's bin to undo.`;
      if (!UNATTENDED) throw new Error(`${reason} Or pass --subject to mark it anyway.`);
      console.log(`Skipping (unattended): ${reason}`);
      return { subjectCode: null, detection: "skipped-cancelled", scheduleSlot: null, skipInfo: { reason, allToday: allToday.map((x) => ({ label: x.slot.label, subjectCode: x.subjectCode, rawCell: x.rawCell })) } };
    }
    const tierDesc = tier === "live" ? "is happening right now" : "ended a while ago but is the most recent class today";
    console.log(`Auto-detected: ${c.subjectCode} (${c.slot.label}, "${c.rawCell}") ${tierDesc}.`);
    return { subjectCode: c.subjectCode, detection: `auto-${tier}`, scheduleSlot: { label: c.slot.label, rawCell: c.rawCell, tier, column: c.slot.column, start: c.slot.start, end: c.slot.end } };
  }

  console.log("\nCouldn't auto-detect a single current class. Today's scheduled classes:");
  if (allToday.length === 0) console.log("  (none found -- check schedule sheet, or pass --subject explicitly)");
  for (const c of allToday) console.log(`  ${c.slot.label} (${c.slot.start}-${c.slot.end}): ${c.subjectCode}  [raw: "${c.rawCell}"]`);
  if (candidates.length > 1) console.log(`\n${candidates.length} classes are equally "${tier}" right now -- ambiguous.`);

  if (UNATTENDED) {
    // Two distinct "can't auto-pick" outcomes, kept separately labeled so
    // logs/emails don't call a quiet moment "ambiguous":
    //   - true ambiguity: findCandidateSessions() returned >1 slot in the
    //     same tier at once (ties within one tier aren't resolved
    //     automatically -- see findCandidateSessions).
    //   - nothing live: candidates.length === 0 -- no slot fell in either
    //     the live or recent-grace window at this moment (the normal case
    //     for most of the 18 scheduled firings/day, since each subject only
    //     actually meets on some of them).
    // Either way: no readline prompt exists in this context (no TTY --
    // launchd), so don't guess. Log + notify + exit clean, exactly like
    // "skip and log" would for a human choosing not to guess.
    const isAmbiguous = candidates.length > 1;
    const reason = isAmbiguous
      ? `${candidates.length} classes (${candidates.map((c) => c.subjectCode).join(", ")}) are equally "${tier}" right now.`
      : "No scheduled class slot is currently live or within its recent-grace window.";
    console.log(`Skipping (unattended): ${reason}`);
    return { subjectCode: null, detection: isAmbiguous ? "skipped-ambiguous" : "skipped-none-live", scheduleSlot: null, skipInfo: { reason, allToday: allToday.map((c) => ({ label: c.slot.label, subjectCode: c.subjectCode, rawCell: c.rawCell })) } };
  }

  const answer = await rl.question("\nEnter the subject code/abbreviation to use (or Ctrl+C to abort): ");
  const resolved = resolveSubjectArg(answer, config.subjectCodeMap);
  if (!resolved) throw new Error(`"${answer}" isn't a known abbreviation or "DSM <N>" code.`);
  return { subjectCode: resolved, detection: "manual-prompt", scheduleSlot: null };
}

async function main() {
  const config = loadConfig();

  // Scheduled runs only: a manual run is always deliberate, so it's never
  // blocked. Local date, inclusive -- config.pauseUntil "2026-10-02" skips
  // through the end of Oct 2 and resumes on its own the day after. A local
  // date-time ("2026-10-31T13:00") pauses only until that moment, for
  // skipping some of a day's classes. No email (the whole point is a quiet
  // inbox); the skip is still logged.
  if (UNATTENDED) {
    const now = new Date();
    const today = toIsoDate(now);
    let pauseReason = null;
    if (config.pauseUntil && (config.pauseUntil.includes("T") ? now < new Date(config.pauseUntil) : today <= config.pauseUntil)) {
      pauseReason = `Paused until ${config.pauseUntil}.`;
    }
    if (pauseReason) {
      console.log(`${pauseReason} Skipping (unattended).`);
      setResult("nothing", "paused");
      logRun(config.logging.runsLogFile, {
        runId: makeRunId(),
        term: config.term,
        apply: APPLY,
        subjectCode: null,
        subjectDetection: "skipped-paused",
        skipInfo: { reason: pauseReason },
        durationMs: 0,
      });
      return;
    }
  }
  if (UNATTENDED) await waitForNetwork();
  const authClient = await getGoogleAuthClient(config.googleOAuth.clientSecretFile, config.googleOAuth.tokenFile);
  const sheets = google.sheets({ version: "v4", auth: authClient });
  const drive = google.drive({ version: "v3", auth: authClient });

  // No readline in --unattended (no TTY under launchd, and pickSubject
  // never calls rl.question() in that mode anyway -- see there).
  const rl = UNATTENDED ? null : readline.createInterface({ input: process.stdin, output: process.stdout });

  const runId = makeRunId();
  const runStartedAt = Date.now();
  let joinedByUs = false;
  // True as soon as we've attempted a join, before we know whether it
  // actually succeeded -- see the `finally` block below for why this
  // matters separately from joinedByUs.
  let joinAttempted = false;

  try {
    // Schedule detection happens BEFORE touching Zoom at all, deliberately
    // reordered from an earlier version that joined the meeting first: an
    // --unattended run firing on a holiday/no-class day (or into an
    // ambiguous window) should never even open Zoom. Skip the schedule
    // fetch entirely only when nothing in this run would use it (both
    // subject and session pinned explicitly).
    const timetableRows = SUBJECT_OVERRIDE && SESSION_OVERRIDE != null && TIME_SLOT == null ? null : await loadTimetable(config, drive);

    // Classes cancelled on the calendar -- both to skip one about to be
    // marked and to keep them out of session numbering. Fails open: if the
    // calendar can't be read, the stored list (possibly empty) is used, the
    // run carries on, and the report email says so.
    let cancelledKeys = new Set();
    let calendarCheck = { status: "not-configured" };
    const check = config.calendarCheck;
    if (timetableRows && check?.calendarId && !check.calendarId.startsWith("<")) {
      try {
        const { store, changes } = await refreshCancellations(check, config.googleOAuth.clientSecretFile);
        cancelledKeys = cancelledKeySet(store);
        calendarCheck = { status: "ok", cancelledCount: cancelledKeys.size, newlyCancelled: changes.added.map((c) => c.key), restored: changes.restored.map((c) => c.key) };
        for (const c of changes.added) console.log(`  cancelled on the calendar: ${c.key}`);
        for (const c of changes.restored) console.log(`  restored on the calendar: ${c.key}`);
      } catch (err) {
        try {
          cancelledKeys = cancelledKeySet(loadCancellations(check.cancellationsFile));
        } catch {
          // unreadable store -- carry on with nothing cancelled
        }
        calendarCheck = { status: "failed", error: err.message, cancelledCount: cancelledKeys.size };
        console.warn(`WARNING: couldn't check the calendar for cancelled classes (${err.message}) -- using the ${cancelledKeys.size} already on record.`);
      }
    }
    if (PRE_CLASS) {
      const sr = config.scheduledRuns ?? {};
      const now = new Date();
      const lead = sr.preClassMinutes ?? 10;
      const found = findSlotAtMinute(timetableRows, config, [-lead], sr.toleranceMinutes ?? 5, now);
      const base = { runId, term: config.term, mode: "pre-class", calendarCheck };
      if (!found || cancelledKeys.has(classKey(found.subjectCode, now, found.slot.label))) {
        console.log(found ? `${found.subjectCode} (${found.slot.label}) is cancelled -- nothing to keep awake for.` : "No class starting soon -- nothing to do.");
        logRun(config.logging.runsLogFile, { ...base, outcome: found ? "skipped-cancelled" : "skipped-no-class", durationMs: Date.now() - runStartedAt });
        setResult("nothing", found ? "cancelled" : "no class");
        return;
      }
      const { slot, subjectCode, rawCell } = found;
      const scheduleSlot = { label: slot.label, rawCell, column: slot.column, start: slot.start, end: slot.end };
      const [eh, em] = slot.end.split(":").map(Number);
      // Only to the slot's end: every marking/capture run falls inside the
      // class, and launchd won't start the next slot's pre-class run while
      // this one is still holding caffeinate.
      const until = new Date(now.getFullYear(), now.getMonth(), now.getDate(), eh, em);
      const keepAwakeSeconds = Math.max(0, Math.round((until - now) / 1000));
      const locked = isScreenLocked();
      console.log(`${subjectCode} (${slot.label}, "${rawCell}") starts at ${slot.start}; screen ${locked ? "LOCKED" : "unlocked"}.`);
      if (locked) {
        await sendNotification(config, {
          subject: `Attendance: unlock your Mac -- ${subjectCode} starts at ${slot.start}`,
          html: `<p>${subjectCode} (${slot.label}) starts at ${slot.start}, and the Mac's screen is locked. The attendance run at ${slot.start} + ${sr.markMinute ?? 30} min can't join Zoom until it's unlocked.</p><p>Once unlocked, it stays awake until ${slot.end}.</p>`,
        });
      }
      logRun(config.logging.runsLogFile, { ...base, outcome: locked ? "warned-locked" : "keep-awake", subjectCode, classDate: toIsoDate(now), scheduleSlot, keepAwakeSeconds, durationMs: Date.now() - runStartedAt });
      console.log(`KEEP_AWAKE_SECONDS=${keepAwakeSeconds}`);
      setResult("ok", locked ? "warned: Mac was locked" : `kept Mac awake · ${subjectCode}`);
      if (keepAwakeSeconds > 0) {
        // Blocks until the slot ends, on purpose: launchd kills whatever is
        // left in the job's process group when the job exits, so caffeinate
        // can't be left running detached. Write the result first.
        writeHubResult({ result: "ok", summary: "" });
        spawnSync("caffeinate", ["-dimsu", "-t", String(keepAwakeSeconds)], { stdio: "inherit" });
      }
      return;
    }
    if (CAPTURE_ONLY) {
      const sr = config.scheduledRuns ?? {};
      const now = new Date();
      const found = findSlotAtMinute(timetableRows, config, sr.evidenceMinutes ?? [], sr.toleranceMinutes ?? 5, now);
      const base = { runId, term: config.term, mode: "evidence-capture", calendarCheck };
      if (!found) {
        console.log(`No class is at one of the evidence-capture minutes (${(sr.evidenceMinutes ?? []).join(", ")}) right now -- nothing to capture.`);
        logRun(config.logging.runsLogFile, { ...base, outcome: "skipped-no-class", durationMs: Date.now() - runStartedAt });
        setResult("nothing", "no class");
        return;
      }
      const { slot, subjectCode, rawCell, minute, targetMinute } = found;
      const scheduleSlot = { label: slot.label, rawCell, column: slot.column, start: slot.start, end: slot.end };
      const classDate = toIsoDate(now);
      RUN_CLASS = { subjectCode, classDate, scheduleSlot };
      if (cancelledKeys.has(classKey(subjectCode, now, slot.label))) {
        console.log(`${subjectCode} (${slot.label}) is cancelled on the calendar -- nothing to capture.`);
        logRun(config.logging.runsLogFile, { ...base, outcome: "skipped-cancelled", subjectCode, classDate, scheduleSlot, durationMs: Date.now() - runStartedAt });
        setResult("nothing", "cancelled");
        return;
      }
      console.log(`Evidence capture: ${subjectCode} (${slot.label}, "${rawCell}"), minute ${minute} of the class.`);
      assertScreenUnlocked();
      if (!isInMeeting()) {
        console.log("Not currently in a meeting -- joining...");
        joinAttempted = true;
        await joinMeeting(config.zoom.meetingLink, { timeoutSeconds: config.zoom.joinTimeoutSeconds });
        joinedByUs = true;
        ensureMutedAndVideoOff();
        console.log("Joined (muted, video off).");
      }
      ensureParticipantsPanelOpen();
      const lines = readParticipantsWithRetry();
      const snapshot = saveSnapshot(config, runId, lines, { purpose: "evidence", subjectCode, classDate, scheduleSlot, minute, targetMinute });
      console.log(`  ${lines.length} participant(s) saved to ${snapshot}`);
      logRun(config.logging.runsLogFile, { ...base, outcome: "captured", subjectCode, classDate, scheduleSlot, minute, targetMinute, participantsCount: lines.length, snapshot, zoomAutoJoined: joinedByUs, durationMs: Date.now() - runStartedAt });
      setResult("ok", `${lines.length} in class`);
      return; // the finally below leaves the meeting if we joined it
    }

    const calendarNote = calendarCheck.status === "failed"
      ? `Couldn't check the calendar for a cancellation (${calendarCheck.error}). Attendance was taken as usual.`
      : null;

    const { subjectCode, detection: subjectDetection, scheduleSlot, skipInfo } = await pickSubject(config, timetableRows, rl, cancelledKeys);
    if (subjectCode) RUN_CLASS = { subjectCode, classDate: toIsoDate(CLASS_DATE), scheduleSlot };

    if (subjectCode === null) {
      // --unattended skip path (see pickSubject): nothing to do, and
      // nothing was touched (no Zoom join, no sheet write). Always logged,
      // so a quiet day shows up in runs.jsonl even when nothing else
      // happens -- but only emailed when there was actually a scheduled
      // class today that this run failed to line up with ("skipped-ambiguous",
      // or "skipped-none-live" with a non-empty allToday -- both worth a
      // human glancing at). A day with literally no class on the schedule
      // ("skipped-no-schedule", or "skipped-none-live" with allToday empty --
      // every weekend slot fires unconditionally per the launchd plist, see
      // its comment) is expected and not worth an inbox notification for
      // each of the day's 4 firings.
      const isNoScheduleDay = subjectDetection === "skipped-no-schedule" || (subjectDetection === "skipped-none-live" && (skipInfo.allToday?.length ?? 0) === 0);
      logRun(config.logging.runsLogFile, {
        runId,
        term: config.term,
        apply: APPLY,
        subjectCode: null,
        subjectDetection,
        skipInfo,
        calendarCheck,
        durationMs: Date.now() - runStartedAt,
      });
      if (!isNoScheduleDay) {
        await sendNotification(config, buildSkippedEmail({ subjectDetection, skipInfo }));
      }
      setResult("nothing", isNoScheduleDay ? "no class" : `skipped · ${subjectDetection}`);
      return;
    }

    // Only touch Zoom once we know there's an actual session to mark --
    // --participants-file needs no meeting open. If a meeting's already
    // running (the common case: running this right after class), leave it
    // exactly as we found it -- no join, no leave.
    if (!PARTICIPANTS_FILE) {
      assertScreenUnlocked();
      if (!isInMeeting()) {
        console.log(`Not currently in a meeting -- joining...`);
        joinAttempted = true;
        await joinMeeting(config.zoom.meetingLink, { timeoutSeconds: config.zoom.joinTimeoutSeconds });
        joinedByUs = true;
        ensureMutedAndVideoOff();
        console.log("Joined (muted, video off).");
      }
      ensureParticipantsPanelOpen();
    }

    // Read and persist the live participant list the moment we can, BEFORE
    // session numbering, roster loading or matching -- any of those can
    // fail (a wrong session number crashed the 2026-10-05 SM10 run after
    // it had already joined), and the list is gone for good once we leave
    // the meeting. The snapshot is plain one-name-per-line text, so it can
    // be replayed later with --participants-file.
    let prefetchedLines = null;
    if (!PARTICIPANTS_FILE) {
      console.log("\nReading participant list from Zoom (accessibility read)...");
      prefetchedLines = readParticipantsWithRetry();
      SNAPSHOT_PATH = saveSnapshot(config, runId, prefetchedLines, { purpose: "mark", subjectCode, classDate: toIsoDate(CLASS_DATE), scheduleSlot, minute: minutesIntoSlot(scheduleSlot?.start) });
      console.log(`  ${prefetchedLines.length} participant(s) found; snapshot saved to ${SNAPSHOT_PATH}`);
    }

    // A class is identified by its DATE (plus which of that day's classes of
    // this subject it is, on the rare day it meets twice). The sheet's
    // "Session N" number is only a label: resolveSessionColumn (see
    // lib/attendanceSheet.mjs) first looks for a column whose header is
    // already stamped with this date, and only falls back to the schedule's
    // occurrence count (countSessionOccurrences) for a new date -- refusing
    // when that count disagrees with the dated headers, since the count
    // drifts whenever the timetable is edited after the fact. --session
    // still wins if given explicitly.
    const classDate = toIsoDate(CLASS_DATE);
    let counted = null;
    let sameDayIndex = 1;
    let heldEvidence = () => null;
    if (timetableRows) {
      const occurrences = listSessionOccurrences(timetableRows, subjectCode, config, CLASS_DATE, scheduleSlot?.column ?? null, cancelledKeys);
      counted = occurrences.length;
      heldEvidence = (n) => findHeldEvidence(config, subjectCode, occurrences[n - 1]);
      const dayBefore = new Date(CLASS_DATE.getFullYear(), CLASS_DATE.getMonth(), CLASS_DATE.getDate() - 1, 23, 59);
      sameDayIndex = Math.max(1, counted - countSessionOccurrences(timetableRows, subjectCode, config, dayBefore, null, cancelledKeys));
      console.log(`Class date: ${classDate}${sameDayIndex > 1 ? ` (class #${sameDayIndex} of ${subjectCode} that day)` : ""}; the schedule counts it as Session ${counted}.`);
    }

    console.log(`\nLoading roster tab(s) for ${subjectCode}...`);
    const tabsBySubject = await listSubjectTabs(sheets, config.attendanceSheet.id, [...new Set(Object.values(config.subjectCodeMap))]);
    const tabTitles = tabsBySubject[subjectCode] ?? [];
    if (tabTitles.length === 0) {
      throw new Error(`No attendance-sheet tab found starting with "${subjectCode}". Tabs found: ${JSON.stringify(tabsBySubject)}`);
    }
    console.log(`  tab(s): ${tabTitles.join(", ")}`);

    const tabs = [];
    for (const title of tabTitles) tabs.push(await loadTab(sheets, config.attendanceSheet.id, title, config.attendanceSheet.columns));

    // Multiple tabs for one subject are a session-number-range split of the
    // SAME roster, not independent rosters (confirmed against real data --
    // see lib/attendanceSheet.mjs' resolveSessionColumn) -- so exactly one tab is
    // "active" for this run, and matching happens against that tab alone to
    // avoid double-counting the same student appearing in every tab.
    const { tab, targetCol, detection: sessionDetection, warnings: sessionWarnings } = resolveSessionColumn(tabs, { counted, classDate, sameDayIndex, override: SESSION_OVERRIDE, heldEvidence });
    for (const w of sessionWarnings) console.log(`  NOTE: ${w}`);
    const detectionDesc = { override: "--session override", "header-date": `header already dated ${classDate}`, "schedule-count": "schedule count, consistent with the sheet" }[sessionDetection];
    console.log(`  active tab: "${tab.tabTitle}" -> Session ${targetCol.sessionNumber} [${detectionDesc}] (${tab.students.length} students)`);

    const participantSource = PARTICIPANTS_FILE ? "file" : "zoom-accessibility";
    let participants;
    if (prefetchedLines) {
      participants = parseParticipantList(prefetchedLines.join("\n"));
      if (participants.length === 0) throw new Error("No participant names found via accessibility read.");
    } else {
      console.log(`\nReading participant list from ${PARTICIPANTS_FILE}...`);
      participants = loadParticipants({ participantsFile: PARTICIPANTS_FILE });
    }
    console.log(`  ${participants.length} participant(s) found.`);

    // One record per participant seen, whatever the outcome -- this is what
    // makes "was student X really matched present on date Y, and how
    // confidently" answerable later without re-deriving it from terminal
    // scrollback. Built inline for excluded/unmatched/duplicate (nothing
    // more to learn about those after this point); matched participants get
    // their alreadyMarked/written fields filled in below, once known.
    const participantRecords = [];
    const baseRecord = (p) => ({ runId, subjectCode, tab: tab.tabTitle, sessionNumber: targetCol.sessionNumber, participantRaw: p.raw, participantCleaned: p.cleaned });

    const matched = [];
    const unmatched = [];
    const excluded = [];
    const seenRows = new Map(); // rowIndex -> raw participant name first matched to it
    for (const p of participants) {
      if (p.excludeReason) {
        // Not a name guess -- Zoom's own (Host)/(Co-host) role tag, or a
        // "Prof"/"Dr" title prefix. See lib/participants.mjs for why both
        // signals are used and why neither is a hardcoded name list.
        excluded.push({ participant: p.raw, reason: p.excludeReason });
        participantRecords.push({ ...baseRecord(p), outcome: "excluded", excludeReason: p.excludeReason });
        continue;
      }
      const result = matchParticipant(p, tab.students, config.matching);
      if (result.method === "unmatched") {
        unmatched.push({ participant: p.raw, reason: result.reason });
        participantRecords.push({ ...baseRecord(p), outcome: "unmatched", unmatchedReason: result.reason });
        continue;
      }
      if (seenRows.has(result.student.rowIndex)) {
        // e.g. same student joined from two devices -- logged, not silently
        // dropped, since "who joined twice" is its own useful signal.
        participantRecords.push({
          ...baseRecord(p),
          outcome: "duplicate-device",
          matchMethod: result.method,
          matchScore: result.score,
          matchedStudentName: result.student.name,
          matchedStudentRoll: result.student.rollNumber,
          firstSeenAsParticipant: seenRows.get(result.student.rowIndex),
        });
        continue;
      }
      seenRows.set(result.student.rowIndex, p.raw);
      matched.push({ participant: p, student: result.student, method: result.method, score: result.score });
    }

    console.log(`\nMatched ${matched.length}/${participants.length} participant(s):`);
    for (const m of matched) console.log(`  [${m.method}${m.score < 1 ? ` ${m.score.toFixed(2)}` : ""}] "${m.participant.raw}" -> ${m.student.name} (${m.student.rollNumber})`);
    if (excluded.length > 0) {
      console.log(`\n${excluded.length} excluded as non-student (nothing to do):`);
      for (const e of excluded) console.log(`  "${e.participant}" -- ${e.reason}`);
    }
    if (unmatched.length > 0) {
      console.log(`\n${unmatched.length} participant(s) NOT matched (not written -- review manually):`);
      for (const u of unmatched) console.log(`  "${u.participant}" -- ${u.reason}`);
    }

    for (const m of matched) {
      const cellValue = String(tab.students.find((s) => s.rowIndex === m.student.rowIndex).values[targetCol.index] ?? "").trim();
      m.alreadyMarked = Boolean(cellValue);
    }
    const rowsToMark = matched.map((m) => m.student.rowIndex);
    const alreadyMarkedCount = matched.filter((m) => m.alreadyMarked).length;
    console.log(`\n${tab.tabTitle}: Session ${targetCol.sessionNumber} -- ${rowsToMark.length} matched student(s), ${alreadyMarkedCount} already marked (skipped), ${rowsToMark.length - alreadyMarkedCount} to write.`);

    let written = 0;
    let writtenRowIndices = [];
    if (APPLY) {
      ({ written, writtenRowIndices } = await writePresent(sheets, config.attendanceSheet.id, tab, targetCol, rowsToMark, config.attendanceSheet.presentValue));
      console.log(`\nWrote "${config.attendanceSheet.presentValue}" for ${written} student(s).`);
      const headerUpdate = await ensureSessionHeaderDate(sheets, config.attendanceSheet.id, tab, targetCol, config.attendanceSheet.columns, CLASS_DATE);
      if (headerUpdate.updated) console.log(`Header updated to "${headerUpdate.newHeader}".`);
    } else {
      console.log("\nDry run only -- nothing written. Re-run with --apply to write these to the sheet.");
    }
    const writtenSet = new Set(writtenRowIndices);

    for (const m of matched) {
      participantRecords.push({
        ...baseRecord(m.participant),
        outcome: "matched",
        matchMethod: m.method,
        matchScore: m.score,
        matchedStudentName: m.student.name,
        matchedStudentRoll: m.student.rollNumber,
        matchedRowIndex: m.student.rowIndex,
        alreadyMarked: m.alreadyMarked,
        wouldWrite: !m.alreadyMarked,
        written: writtenSet.has(m.student.rowIndex),
      });
    }

    logRun(config.logging.runsLogFile, {
      runId,
      term: config.term,
      apply: APPLY,
      subjectCode,
      subjectDetection,
      scheduleSlot,
      tab: tab.tabTitle,
      sessionNumber: targetCol.sessionNumber,
      sessionDetection,
      // Date-keyed identity shared with zoom-recordings / msdsm-notes: a
      // class is (subjectCode, classDate, classStart); sessionNumber is the
      // sheet's label for it.
      classDate,
      classStart: scheduleSlot?.start ?? null,
      scheduleCount: counted,
      sessionWarnings,
      calendarCheck,
      participantSource,
      participantsFile: PARTICIPANTS_FILE ?? null,
      participantsCount: participants.length,
      matchedCount: matched.length,
      excludedCount: excluded.length,
      unmatchedCount: unmatched.length,
      duplicateCount: participantRecords.filter((r) => r.outcome === "duplicate-device").length,
      alreadyMarkedCount,
      writtenCount: written,
      zoomAutoJoined: joinedByUs,
      durationMs: Date.now() - runStartedAt,
    });
    logParticipants(config.logging.participantsLogFile, participantRecords);
    setResult("ok", `${written} ${APPLY ? "marked" : "would mark (dry run)"} · ${subjectCode}`);

    // Emails on any real write, not just unattended runs -- a manual
    // --apply run (e.g. done on the user's behalf while they're not
    // watching the terminal) deserves the same record as a scheduled one.
    // Manual dry-runs stay silent, same as before, since nothing changed.
    if (UNATTENDED || APPLY) {
      await sendNotification(
        config,
        buildRunEmail({
          apply: APPLY,
          subjectCode,
          tabTitle: tab.tabTitle,
          sessionNumber: targetCol.sessionNumber,
          participants,
          matched,
          unmatched,
          excluded,
          written,
          alreadyMarkedCount,
          subjectDetection,
          scheduleSlot,
          joinedByUs,
          notes: [...sessionWarnings, ...(calendarNote ? [calendarNote] : [])],
        })
      );
    }
  } finally {
    rl?.close();
    if (joinedByUs && !NO_LEAVE) {
      console.log("\nLeaving the meeting (we're the ones who joined it)...");
      try {
        await leaveMeeting();
      } catch (err) {
        console.error(`Couldn't confirm leaving the meeting: ${err.message}`);
      }
    } else if (joinAttempted && !joinedByUs && !NO_LEAVE) {
      // joinMeeting() threw (most likely its own timeout) before confirming
      // success, so we genuinely don't know whether we're in the meeting --
      // a timeout doesn't necessarily mean the join actually failed (found
      // live 2026-08-29: a real network outage caused this same timeout,
      // but confirming a join can fail for reasons unrelated to whether
      // Zoom itself is reachable to System Events -- screen lock was ruled
      // out as the cause that day, verified live that isInMeeting() reads
      // correctly on a locked screen on this Mac). Attempt a forced leave
      // rather than assume "no confirmation" means "nothing to leave" --
      // harmless if we really aren't in a meeting (leaveMeeting({force})
      // just fails to find anything to click, same as any other
      // unconfirmed-leave warning below).
      console.log("\nJoin wasn't confirmed, but may have succeeded anyway -- attempting a leave just in case...");
      try {
        await leaveMeeting({ force: true });
      } catch (err) {
        console.error(`Couldn't confirm leaving the meeting: ${err.message}`);
      }
    }
  }
}

main().then(() => writeHubResult({ result: "ok", summary: "" }), async (err) => {
  console.error("\nFAILED:", err.message);
  // Error text can quote a classmate's name (e.g. a matching problem), and
  // the hub shows summaries on the page -- so only a generic line goes there.
  setResult("failed", "run failed (details in the hub's log on the Mac)");
  writeHubResult(); // before onFailure: it ends in process.exit(1)
  await onFailure(err);
});

async function onFailure(err) {
  if (CAPTURE_ONLY || PRE_CLASS) {
    // Evidence captures and pre-class checks never email on failure (up to two per class -- an inbox full
    // of these would bury the real attendance reports); the failure is
    // logged for anyone checking later why a capture is missing.
    try {
      const config = loadConfig();
      logRun(config.logging.runsLogFile, { runId: makeRunId(), term: config.term, mode: PRE_CLASS ? "pre-class" : "evidence-capture", outcome: "failed", ...RUN_CLASS, error: err.message });
    } catch {
      // nothing more to do
    }
    process.exit(1);
  }
  if (RUN_CLASS) {
    try {
      const config = loadConfig();
      logRun(config.logging.runsLogFile, { runId: makeRunId(), term: config.term, mode: "mark", outcome: "failed", apply: APPLY, ...RUN_CLASS, snapshot: SNAPSHOT_PATH, error: err.message });
    } catch {
      // logging is best-effort here
    }
  }
  if (UNATTENDED) {
    try {
      const config = loadConfig();
      const note = SNAPSHOT_PATH ? `\n\nParticipants were captured before the failure: ${SNAPSHOT_PATH}\nReplay with: node mark-attendance.mjs --apply --participants-file "${SNAPSHOT_PATH}" --subject <code> --session <n> --date ${toIsoDate(CLASS_DATE)}` : "";
      await sendNotification(config, buildFailedEmail({ message: err.message + note }));
    } catch {
      // loadConfig()/sendNotification() failing here shouldn't mask the
      // original error or change the exit code below.
    }
  }
  process.exit(1);
}
