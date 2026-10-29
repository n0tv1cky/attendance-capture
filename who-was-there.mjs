// Who was in the Zoom room at each capture of one class -- for checking a
// student's "I dropped out right when attendance was taken" claim against
// the evidence captures (--capture-only, scheduledRuns.evidenceMinutes) and
// the marking run's own snapshot. Read-only: reads the saved snapshots and
// the roster tab, never writes anything.
//
//   node who-was-there.mjs --subject DSM101 --date 2026-10-19 --name "<student>"
//   node who-was-there.mjs --subject DS --date 2026-10-22      # everyone
//
// Each Zoom name is matched to the roster the same way marking does
// (lib/match.mjs), so "seen" means the same thing it does for "Present".
// Being missing from one capture only shows the student wasn't in the room
// at that minute, not for the whole class.

import { google } from "googleapis";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mergeLocalConfig } from "./lib/configLocal.mjs";
import { getGoogleAuthClient } from "./lib/googleAuth.mjs";
import { listSubjectTabs, loadTab } from "./lib/attendanceSheet.mjs";
import { parseParticipantList } from "./lib/participants.mjs";
import { matchParticipant, normalizeName } from "./lib/match.mjs";

const repoDir = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (n) => {
  const i = args.indexOf(n);
  return i === -1 ? undefined : args[i + 1];
};
const subjectArg = flag("--subject");
const date = flag("--date");
const nameQuery = flag("--name");
if (!subjectArg || !/^\d{4}-\d{2}-\d{2}$/.test(date ?? "")) {
  console.error('Usage: node who-was-there.mjs --subject <DSM101|PS|...> --date YYYY-MM-DD [--name "<student>"]');
  process.exit(2);
}

const expandHome = (p) => (p.startsWith("~") ? path.join(os.homedir(), p.slice(1)) : p);
const config = mergeLocalConfig(repoDir, JSON.parse(fs.readFileSync(path.join(repoDir, "config.json"), "utf8")));
const subjectCode = /^DSM\s*\d{3}$/i.test(subjectArg) ? `DSM ${subjectArg.match(/\d{3}/)[0]}` : config.subjectCodeMap[subjectArg.toUpperCase()];
if (!subjectCode) throw new Error(`Unknown subject "${subjectArg}".`);

const localDate = (iso) => {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const minuteOf = (meta) => {
  if (meta.minute != null) return meta.minute;
  const start = meta.scheduleSlot?.start;
  if (!start) return null;
  const at = new Date(meta.at);
  const [h, m] = start.split(":").map(Number);
  return at.getHours() * 60 + at.getMinutes() - (h * 60 + m);
};

const snapshotDir = path.join(path.dirname(expandHome(config.logging.runsLogFile)), "snapshots");
const captures = fs
  .readdirSync(snapshotDir)
  .filter((f) => f.endsWith(".json"))
  .map((f) => ({ file: path.join(snapshotDir, f), meta: JSON.parse(fs.readFileSync(path.join(snapshotDir, f), "utf8")) }))
  .filter(({ meta }) => meta.subjectCode === subjectCode && (meta.classDate ?? localDate(meta.at)) === date)
  .sort((a, b) => a.meta.at.localeCompare(b.meta.at));
if (captures.length === 0) {
  console.log(`No saved captures for ${subjectCode} on ${date}.`);
  process.exit(0);
}

const auth = await getGoogleAuthClient(path.join(repoDir, config.googleOAuth.clientSecretFile), expandHome(config.googleOAuth.tokenFile));
const sheets = google.sheets({ version: "v4", auth });
const [tabTitle] = (await listSubjectTabs(sheets, config.attendanceSheet.id, [subjectCode]))[subjectCode] ?? [];
if (!tabTitle) throw new Error(`No attendance tab for ${subjectCode}.`);
// Split tabs (DSM 101) share one roster, so the first one is enough.
const roster = (await loadTab(sheets, config.attendanceSheet.id, tabTitle, config.attendanceSheet.columns)).students;

// rollNumber -> Zoom name it was seen as, per capture.
for (const c of captures) {
  const txt = c.file.replace(/\.json$/, ".txt");
  const participants = parseParticipantList(fs.readFileSync(txt, "utf8"));
  c.seen = new Map();
  c.unmatched = [];
  for (const p of participants) {
    if (p.excludeReason) continue;
    const r = matchParticipant(p, roster, config.matching);
    if (r.student) c.seen.set(r.student.rollNumber, p.raw);
    else c.unmatched.push(p.raw);
  }
  c.label = `${c.meta.purpose === "evidence" ? "capture" : "marking"} @ min ${minuteOf(c.meta) ?? "?"}`;
  c.time = new Date(c.meta.at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}

console.log(`${subjectCode} on ${date} -- ${captures.length} capture(s):`);
for (const c of captures) console.log(`  ${c.time}  ${c.label}  (${c.meta.scheduleSlot?.label ?? "?"}, ${c.meta.count} in the room)`);
console.log("");

let students = roster;
if (nameQuery) {
  const q = normalizeName(nameQuery);
  students = roster.filter((s) => normalizeName(s.name).includes(q) || s.rollNumber === nameQuery.trim());
  if (students.length === 0) {
    const r = matchParticipant({ raw: nameQuery, cleaned: nameQuery }, roster, config.matching);
    students = r.student ? [r.student] : [];
  }
  if (students.length === 0) {
    console.log(`No roster student matches "${nameQuery}".`);
    process.exit(1);
  }
}

for (const s of students) {
  const marks = captures.map((c) => (c.seen.has(s.rollNumber) ? "yes" : " - ")).join("   ");
  console.log(`${marks}   ${s.name} (${s.rollNumber})`);
  if (nameQuery) {
    for (const c of captures) console.log(`      ${c.time} ${c.label}: ${c.seen.has(s.rollNumber) ? `seen as "${c.seen.get(s.rollNumber)}"` : "not in the room"}`);
  }
}
if (!nameQuery) {
  console.log(`\n(columns, left to right: ${captures.map((c) => c.label).join(" | ")})`);
  for (const c of captures) if (c.unmatched.length) console.log(`Unmatched at ${c.time} (${c.label}): ${c.unmatched.join("; ")}`);
}
