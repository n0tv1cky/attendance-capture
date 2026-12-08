// Reads the term's daily timetable + course-code legend from the schedule
// .xlsx (a raw Office file on Drive, view-only for us -- so this goes
// through Drive's files.get(alt=media) + the `xlsx` package, never the
// Sheets API, which flatly refuses to touch non-native files).

import XLSX from "xlsx";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

function parseSheetDate(raw) {
  // Sheet dates are strings like "14-Aug-26" -- not Sheets serial numbers,
  // since this is a raw xlsx read with the `xlsx` package (raw: false gives
  // us the displayed string, which is what's reliably parseable here).
  // Term 2's workbook displays them as "December 1, 2026" instead.
  const str = String(raw ?? "").trim();
  const long = str.match(/^([A-Za-z]{3})[A-Za-z]*\.?\s+(\d{1,2}),\s*(\d{4})$/);
  if (long) {
    const mon = MONTHS[long[1].toLowerCase()];
    return mon === undefined ? null : new Date(parseInt(long[3], 10), mon, parseInt(long[2], 10));
  }
  const m = str.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2})$/);
  if (!m) return null;
  const day = parseInt(m[1], 10);
  const month = MONTHS[m[2].toLowerCase()];
  if (month === undefined) return null;
  const year = 2000 + parseInt(m[3], 10);
  return new Date(year, month, day);
}

function sameDay(a, b) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function isNonClassCell(cell, nonClassMarkers) {
  const s = String(cell ?? "").trim().toLowerCase();
  if (!s) return true;
  return nonClassMarkers.some((marker) => s.includes(marker));
}

// Term 2 prefixes every IIT class with "IIT Indore" ("IIT Indore dsm 206
// (2)"); a cell that is ONLY "IIT Indore"/"IIM Indore" is an undecided slot.
// Same rule as calendar-sync's lib/schedule.mjs -- edit both together.
const INSTITUTE_PREFIX = /^\s*II[TM]\s+Indore\b\s*/i;

// Stray typing before the course: punctuation ("| dsm 206 (3)"), or a lone
// "|"-lookalike letter ("I  dsm 206  (3)", seen 8 Dec 2026), when what
// follows is a DSM code or bare course number. Without this the cell
// reads as no class, and that class drops out of session numbering too.
const STRAY_PREFIX = /^\s*(?:[^A-Za-z0-9\s]+|[Il](?=\s))\s*(?=(?:DSM\s*)?\d{3}\b)/i;

// Resolves a raw timetable cell (e.g. "DSM 101 (2)", "ME-1 (KN)", "SM3",
// "MC 1", "ME 11 (DS)") down to just the canonical subject code, ignoring
// session numbers and trailing faculty-initial parens -- the schedule cell
// formats are inconsistent about *where* the session number sits (in parens
// for some subjects, glued to the abbreviation for others), but the leading
// subject token is always first, so that's the only part we rely on. The
// actual session number for attendance purposes comes from the attendance
// sheet's own column state instead (see attendanceSheet.mjs), not from
// parsing this text -- far more robust than trusting the inconsistent
// timetable formatting to also be complete/error-free.
export function resolveSubjectCode(rawCell, subjectCodeMap, nonClassMarkers) {
  const cell = String(rawCell ?? "").replace(INSTITUTE_PREFIX, "").replace(STRAY_PREFIX, "").trim();
  if (isNonClassCell(cell, nonClassMarkers)) return null;

  let m = cell.match(/^DSM\s*(\d{3})/i);
  if (m) return `DSM ${m[1]}`;

  m = cell.match(/^(\d{3})\b/); // bare course number: "207 (1)"
  if (m) return `DSM ${m[1]}`;

  m = cell.match(/^([A-Za-z]+)/);
  if (!m) return null;
  const abbrev = m[1].toUpperCase();
  return subjectCodeMap[abbrev] ?? null;
}

export async function fetchScheduleWorkbook(drive, fileId) {
  const res = await drive.files.get({ fileId, alt: "media" }, { responseType: "arraybuffer" });
  return XLSX.read(Buffer.from(res.data), { type: "buffer" });
}

// Same as fetchScheduleWorkbook, but only downloads when the file changed.
// The schedule is a raw .xlsx on Drive, so the Sheets API can't report
// changes; instead one small metadata call gets Drive's md5Checksum, and a
// local copy in cacheDir is reused when its own md5 still matches. Any
// metadata error falls back to a full download -- a stale timetable is
// worse than a wasted download. previousWorkbook is the copy that was
// replaced (null when served from cache, or on the first download), for
// callers that want to report what changed.
export async function fetchScheduleWorkbookCached(drive, fileId, cacheDir) {
  const binFile = path.join(cacheDir, "schedule-cache.xlsx");
  const cached = fs.existsSync(binFile) ? fs.readFileSync(binFile) : null;

  let remoteMd5 = null;
  try {
    const { data } = await drive.files.get({ fileId, fields: "md5Checksum" });
    remoteMd5 = data.md5Checksum ?? null;
  } catch (err) {
    console.warn(`Schedule metadata check failed (${err.message}) -- downloading it in full.`);
  }
  if (cached && remoteMd5 && crypto.createHash("md5").update(cached).digest("hex") === remoteMd5) {
    return { workbook: XLSX.read(cached, { type: "buffer" }), fromCache: true, previousWorkbook: null };
  }

  const res = await drive.files.get({ fileId, alt: "media" }, { responseType: "arraybuffer" });
  const buffer = Buffer.from(res.data);
  fs.mkdirSync(cacheDir, { recursive: true });
  const tmp = `${binFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, buffer);
  fs.renameSync(tmp, binFile);
  return {
    workbook: XLSX.read(buffer, { type: "buffer" }),
    fromCache: false,
    previousWorkbook: cached ? XLSX.read(cached, { type: "buffer" }) : null,
  };
}

// Returns { rows } where each row is the raw array-of-cells for the header
// row and every data row of the timetable sheet (before the legend table).
export function parseTimetable(workbook, sheetName, legendMarker) {
  const ws = workbook.Sheets[sheetName];
  if (!ws) throw new Error(`Schedule workbook has no sheet named "${sheetName}" (found: ${workbook.SheetNames.join(", ")})`);
  const allRows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: "" });
  const legendIdx = allRows.findIndex((r) => String(r[0] ?? "").trim() === legendMarker);
  return legendIdx === -1 ? allRows : allRows.slice(0, legendIdx);
}

// Parses the course legend table (Course Code / Title / Instructor /
// Abbreviation / ...) into { [abbreviation]: canonicalCode }, as a
// cross-check against config.json's hand-maintained subjectCodeMap -- this
// is the actual source the config was originally transcribed from.
export function parseLegend(workbook, sheetName, legendMarker) {
  const ws = workbook.Sheets[sheetName];
  const allRows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: "" });
  const legendIdx = allRows.findIndex((r) => String(r[0] ?? "").trim() === legendMarker);
  if (legendIdx === -1) return {};
  const header = allRows[legendIdx];
  const codeCol = header.indexOf("Course Code");
  const abbrevCol = header.indexOf("Abbreviation");
  const map = {};
  for (const row of allRows.slice(legendIdx + 1)) {
    const code = String(row[codeCol] ?? "").trim();
    const abbrev = String(row[abbrevCol] ?? "").trim().toUpperCase();
    if (code && abbrev) map[abbrev] = code;
  }
  return map;
}

// Cells that differ between two parsed timetables (parseTimetable output),
// matched by each row's date cell -- so a run can say what the admins
// changed since the last download, e.g. a class cell cleared.
export function diffTimetables(oldRows, newRows) {
  const byDate = (rows) => new Map(rows.slice(1).filter((r) => parseSheetDate(r[0])).map((r) => [String(r[0]).trim(), r]));
  const before = byDate(oldRows);
  const after = byDate(newRows);
  const header = newRows[0] ?? [];
  const changes = [];
  for (const date of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(date) ?? [];
    const b = after.get(date) ?? [];
    for (let i = 2; i < Math.max(a.length, b.length); i++) {
      const was = String(a[i] ?? "").trim();
      const now = String(b[i] ?? "").trim();
      if (was !== now) changes.push({ date, column: i, header: String(header[i] ?? "").replace(/\s+/g, " ").trim(), before: was, after: now });
    }
  }
  return changes;
}

function isoDay(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// Every slot on every day: during the campus immersion weekday classes sit
// in the daytime ("weekend") columns. Off-pattern cells don't resolve to a
// course on a normal day, so this changes nothing then.
function allSlots(config) {
  return [...config.timeSlots.weekday, ...config.timeSlots.weekend];
}

// Same key calendar-sync tags each class event with (subjectCode|date|slot)
// -- what lib/cancellations.mjs stores cancelled classes under.
export function classKey(subjectCode, date, slotLabel) {
  return `${subjectCode}|${isoDay(date)}|${slotLabel}`;
}

function toMinutes(hhmm) {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

// Resolves a one-off class in an arbitrary timetable column (--time-slot),
// for slots not listed in config.timeSlots (e.g. a newly added extra
// column). Returns { subjectCode, rawCell } for today's row at that column.
export function findSlotByColumn(timetableRows, config, column, now = new Date()) {
  const todayRow = timetableRows.slice(1).find((row) => {
    const d = parseSheetDate(row[0]);
    return d && sameDay(d, now);
  });
  if (!todayRow) throw new Error("Today's date isn't in the schedule sheet.");
  const rawCell = String(todayRow[column] ?? "").trim();
  const subjectCode = resolveSubjectCode(rawCell, config.subjectCodeMap, config.nonClassMarkers);
  if (!subjectCode) throw new Error(`Today's timetable column ${column} ("${rawCell}") doesn't resolve to a subject.`);
  return { subjectCode, rawCell };
}

// Finds "the class we just finished / are in" right now, tiered by
// confidence rather than one flat time window:
//   tier "live"    -- now falls inside [slot.start - liveBufferMinutes,
//                      slot.end + liveBufferMinutes] -- the slot is
//                      actually happening (or just wrapped up a few
//                      minutes late).
//   tier "recent"  -- now is past a slot's live window but within
//                      graceMinutes of its end -- "ran this a while after
//                      class ended" fallback.
// A single "live" candidate wins outright over any "recent" ones, since
// back-to-back slots on the same day are sequential and non-overlapping --
// e.g. at 20:35 with Session-I 19:00-20:00 and Session-II 20:15-21:15,
// Session-II is squarely live while Session-I only qualifies as "recent";
// without this split both would tie inside one flat 3-hour grace window and
// force an unnecessary manual pick every time. Ambiguity is only reported
// when two slots land in the same tier at once.
export function findCandidateSessions(timetableRows, config, now = new Date()) {
  const dateColIdx = 0; // "Date" is always column A in this timetable
  const dataRows = timetableRows.slice(1);

  const todayRow = dataRows.find((row) => {
    const d = parseSheetDate(row[dateColIdx]);
    return d && sameDay(d, now);
  });
  if (!todayRow) return { todayRow: null, candidates: [], allToday: [] };

  const slots = allSlots(config);

  const nowMin = now.getHours() * 60 + now.getMinutes();
  const liveBuffer = config.liveBufferMinutes ?? 15;
  const grace = config.slotGraceMinutes ?? 180;

  const allToday = [];
  const live = [];
  const recent = [];
  for (const slot of slots) {
    const rawCell = todayRow[slot.column];
    const subjectCode = resolveSubjectCode(rawCell, config.subjectCodeMap, config.nonClassMarkers);
    if (!subjectCode) continue;
    const entry = { slot, rawCell: String(rawCell).trim(), subjectCode };
    allToday.push(entry);

    const startMin = toMinutes(slot.start) - liveBuffer;
    const liveEndMin = toMinutes(slot.end) + liveBuffer;
    const graceEndMin = toMinutes(slot.end) + grace;

    if (nowMin >= startMin && nowMin <= liveEndMin) live.push(entry);
    else if (nowMin > liveEndMin && nowMin <= graceEndMin) recent.push(entry);
  }

  const candidates = live.length > 0 ? live : recent;
  return { todayRow, candidates, allToday, tier: live.length > 0 ? "live" : "recent" };
}

// For an evidence capture (--capture-only): the class whose slot started
// close to one of `minutes` ago -- e.g. with [15, 45], a firing at 19:15 or
// 19:45 belongs to the 19:00 class. Matched against the configured minutes
// rather than "whatever is live", so a capture can never be filed under the
// neighbouring slot. tolerance absorbs launchd firing late (a Mac waking
// from sleep). Returns null when no class slot fits.
export function findSlotAtMinute(timetableRows, config, minutes, tolerance, now = new Date()) {
  const todayRow = timetableRows.slice(1).find((row) => {
    const d = parseSheetDate(row[0]);
    return d && sameDay(d, now);
  });
  if (!todayRow) return null;
  const nowMin = now.getHours() * 60 + now.getMinutes();
  let best = null;
  for (const slot of allSlots(config)) {
    const rawCell = todayRow[slot.column];
    const subjectCode = resolveSubjectCode(rawCell, config.subjectCodeMap, config.nonClassMarkers);
    if (!subjectCode) continue;
    const elapsed = nowMin - toMinutes(slot.start);
    for (const m of minutes) {
      const off = Math.abs(elapsed - m);
      if (off <= tolerance && (!best || off < best.off)) best = { slot, rawCell: String(rawCell).trim(), subjectCode, minute: elapsed, targetMinute: m, off };
    }
  }
  return best;
}

// The authoritative session number for a subject's occurrence on `upTo`'s
// date: count how many times that subject has appeared in the timetable,
// chronologically, up to and including that date.
//
// This replaced an earlier design that picked the attendance sheet's target
// "Session N" column by fill state (a column with some rows filled and some
// blank = "in progress, use this one"). That heuristic has a real failure
// mode: a past session with one genuine absentee looks *identical* to a
// column someone just started filling in today -- both are "some filled,
// some blank" with no way to tell them apart from cell contents alone.
// Counting the subject's occurrences in the schedule sidesteps this
// entirely, and also sidesteps the original problem that motivated NOT
// parsing a number out of the timetable cell text (see resolveSubjectCode
// above) -- occurrence counting never needs to read a number out of the
// cell, only which subject it resolves to, which is the reliable part.
//
// Every timetable cell counts, not one per day: a subject can meet in two
// slots on the same day (e.g. DSM 101 (16) and (17) on 2026-09-19), and each
// is its own session/column. For past days that's just "how many cells
// resolve to this subject"; for TODAY only the slots up to and including
// the one being marked count, otherwise the earlier session would be
// numbered as the later one and vice versa. `throughColumn` is the
// timetable column of that slot; when the caller has no slot (--subject
// override) it's inferred from the clock: slots that have started by now.
//
// cancelledKeys (see lib/cancellations.mjs): classes cancelled by deleting
// their calendar event. They aren't counted -- the sheet gets no column for
// a class that wasn't held -- so a cancelled class the admins never remove
// from the timetable doesn't push every later class one session too high.
// Matched by date+slot, not subtracted, so nothing is discounted twice once
// the admins do remove the cell.
export function countSessionOccurrences(timetableRows, subjectCode, config, upTo = new Date(), throughColumn = null, cancelledKeys = new Set()) {
  return listSessionOccurrences(timetableRows, subjectCode, config, upTo, throughColumn, cancelledKeys).length;
}

// The classes countSessionOccurrences counts, in order, as { date, column,
// label } -- so the n-th entry is the class the schedule calls Session n.
export function listSessionOccurrences(timetableRows, subjectCode, config, upTo = new Date(), throughColumn = null, cancelledKeys = new Set()) {
  const upToMidnight = new Date(upTo.getFullYear(), upTo.getMonth(), upTo.getDate());
  const dateColIdx = 0;
  const dataRows = timetableRows.slice(1);

  const slots = allSlots(config);
  const nowMin = upTo.getHours() * 60 + upTo.getMinutes();
  const liveBuffer = config.liveBufferMinutes ?? 15;
  const todayCountsColumn = (idx) => {
    if (throughColumn != null) return idx <= throughColumn;
    const slot = slots.find((sl) => sl.column === idx);
    return slot ? toMinutes(slot.start) - liveBuffer <= nowMin : false;
  };

  const out = [];
  for (const row of dataRows) {
    const d = parseSheetDate(row[dateColIdx]);
    if (!d || d > upToMidnight) continue;
    const isToday = sameDay(d, upToMidnight);
    row.forEach((cell, idx) => {
      if (idx <= 1) return;
      if (resolveSubjectCode(cell, config.subjectCodeMap, config.nonClassMarkers) !== subjectCode) return;
      if (isToday && !todayCountsColumn(idx)) return;
      const slot = slots.find((sl) => sl.column === idx);
      if (slot && cancelledKeys.has(classKey(subjectCode, d, slot.label))) return;
      out.push({ date: d, column: idx, label: slot?.label ?? null });
    });
  }
  return out;
}
