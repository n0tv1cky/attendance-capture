// Reads/writes the actual attendance Google Sheet (native, editable) -- one
// tab per subject code, students as rows, one "Session N" column per class
// occurrence. Tab discovery is dynamic (by title prefix) rather than a
// hardcoded list in config, so a new term's tab names/splits don't need a
// code change -- only whatever's already true of config.json's
// subjectCodeMap.

function columnLetter(index) {
  // 0-based column index -> A1 letter(s).
  let n = index + 1;
  let s = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

export async function listSubjectTabs(sheets, spreadsheetId, subjectCodes) {
  const meta = await sheets.spreadsheets.get({ spreadsheetId });
  const titles = meta.data.sheets.map((s) => s.properties.title);

  const tabsBySubject = {};
  for (const code of subjectCodes) tabsBySubject[code] = [];
  for (const title of titles) {
    // Longest-prefix match guards against a hypothetical "DSM 1010" tab
    // being mis-grouped under "DSM 101" -- not a real case in this sheet
    // today, but cheap to get right.
    const match = subjectCodes
      .filter((code) => title.toUpperCase().startsWith(code.toUpperCase()))
      .sort((a, b) => b.length - a.length)[0];
    if (match) tabsBySubject[match].push(title);
  }
  return tabsBySubject;
}

// Loads one tab's full grid and locates the roster columns + all "Session N"
// columns from row 1 headers, by name rather than fixed index -- resilient
// to the sheet gaining/losing columns.
export async function loadTab(sheets, spreadsheetId, tabTitle, columnsConfig) {
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: `'${tabTitle}'!A1:ZZ2000`,
    valueRenderOption: "UNFORMATTED_VALUE",
  });
  const rows = res.data.values ?? [];
  const header = rows[0] ?? [];

  const norm = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
  const nameCol = header.findIndex((h) => norm(h) === norm(columnsConfig.name));
  const rollCol = header.findIndex((h) => norm(h) === norm(columnsConfig.rollNumber));
  if (nameCol === -1 || rollCol === -1) {
    throw new Error(`Tab "${tabTitle}": could not find "${columnsConfig.name}" / "${columnsConfig.rollNumber}" columns in header row: ${JSON.stringify(header)}`);
  }

  const students = rows.slice(1).map((row, i) => ({
    rowIndex: i + 1, // 0-based within `rows` (header is row 0)
    name: String(row[nameCol] ?? "").trim(),
    rollNumber: String(row[rollCol] ?? "").trim(),
    values: row,
  })).filter((s) => s.name || s.rollNumber);

  // date: the "(DD-Mon-YY)" a run stamped on the header (see
  // ensureSessionHeaderDate), as YYYY-MM-DD, or null. hasMarks: any cell in
  // the column is non-blank. Both feed resolveSessionColumn below.
  const sessionCols = [];
  header.forEach((h, idx) => {
    const s = String(h ?? "");
    if (s.startsWith(columnsConfig.sessionPrefix)) {
      const n = parseInt(s.slice(columnsConfig.sessionPrefix.length), 10);
      if (!Number.isNaN(n)) {
        const hasMarks = students.some((st) => String(st.values[idx] ?? "").trim() !== "");
        sessionCols.push({ index: idx, sessionNumber: n, date: parseHeaderDate(s), hasMarks });
      }
    }
  });
  sessionCols.sort((a, b) => a.sessionNumber - b.sessionNumber);

  return { tabTitle, header, nameCol, rollCol, sessionCols, students };
}

// A subject can have multiple tabs that are NOT independent rosters but a
// single roster split by session-number range (e.g. DSM 101's
// "(1 to 20)"/"(21 to 40)" tabs both list the same 34 students, just with
// different "Session N" column windows -- confirmed by inspecting real
// data, not assumed from the tab names, which read like a roll-number split
// and would be easy to mis-guess). resolveSessionColumn below searches the
// columns of all of a subject's tabs together and returns the one tab that
// owns the chosen column.
//
// Never inferred from which columns look full/empty/partial: a past session
// with one genuine permanent absentee is indistinguishable, from cell
// contents alone, from a column someone just started filling in. The date
// stamped on the header and the schedule's count don't have that ambiguity.

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function parseHeaderDate(header) {
  const m = header.match(/\((\d{1,2})-([A-Za-z]{3})-(\d{2})\)/);
  if (!m) return null;
  const mon = MONTHS.findIndex((x) => x.toLowerCase() === m[2].toLowerCase());
  if (mon === -1) return null;
  return `20${m[3]}-${String(mon + 1).padStart(2, "0")}-${m[1].padStart(2, "0")}`;
}

export function toIsoDate(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

// Thrown when the schedule's count and the sheet's dated headers disagree;
// mark-attendance.mjs reports it (and the replay command) instead of writing.
export class SessionColumnMismatchError extends Error {}

// Picks the column for a class identified by its DATE (plus, on the rare day
// a subject meets twice, which of that day's classes it is). The date is the
// identity; "Session N" is only the label the admin-owned sheet forces on us.
//
//   1. A column whose header already carries classDate wins outright (the
//      k-th such column for the k-th class that day). Re-runs, replays and
//      late fixes can't drift, whatever the schedule now counts.
//   2. Otherwise the schedule's occurrence count picks the column -- but only
//      if the sheet agrees: that column isn't dated for another day, no
//      later column is dated before classDate, no earlier one after it,
//      and the column before it isn't completely blank and undated. Any of
//      those means the count drifted (the timetable was edited after the
//      fact -- the 2026-10-05 SM10 run counted 11 because an extra SM cell
//      existed then) or an earlier class was never recorded. Both need a
//      human, so this throws rather than guess.
//
// The header is stamped with classDate right after the write (see
// ensureSessionHeaderDate), which is what binds the column to the date.
//
// heldEvidence(n): for the class the schedule calls Session n, evidence it
// took place (a saved Zoom snapshot of that exact class) as { date,
// evidence }, or null. When the blank, undated columns just before this one
// are each such a class, they're classes that went unmarked, not the count
// running high -- so this class still gets its column (with warnings naming
// the sessions to backfill) instead of one failed run blocking every later
// class of the subject. Every blank column in that run needs its own
// evidence; one without it still refuses, as before. A class inside one of
// config.pauseRanges counts as held, and is passed over without a warning.
export function resolveSessionColumn(tabs, { counted, classDate, sameDayIndex = 1, override = null, heldEvidence = () => null }) {
  const all = tabs
    .flatMap((tab) => tab.sessionCols.map((col) => ({ tab, col })))
    .sort((a, b) => a.col.sessionNumber - b.col.sessionNumber);
  const find = (n) => all.find((x) => x.col.sessionNumber === n);
  const missing = (n) => `No tab has a "Session ${n}" column (checked: ${tabs.map((t) => t.tabTitle).join(", ")}).`;

  if (override != null) {
    const x = find(override);
    if (!x) throw new Error(missing(override));
    const warnings = x.col.date && x.col.date !== classDate ? [`Session ${override}'s header is dated ${x.col.date}, not ${classDate} -- writing anyway (--session override).`] : [];
    return { tab: x.tab, targetCol: x.col, detection: "override", warnings };
  }

  const sameDate = all.filter((x) => x.col.date === classDate);
  if (sameDate.length >= sameDayIndex) {
    const x = sameDate[sameDayIndex - 1];
    const warnings = counted != null && x.col.sessionNumber !== counted ? [`The schedule now counts this as Session ${counted}, but Session ${x.col.sessionNumber}'s header is already dated ${classDate} -- using the dated column.`] : [];
    return { tab: x.tab, targetCol: x.col, detection: "header-date", warnings };
  }

  const x = find(counted);
  if (!x) throw new Error(missing(counted));
  const problems = [];
  if (x.col.date) problems.push(`Session ${counted} is already dated ${x.col.date}.`);
  const laterBefore = all.filter((y) => y.col.sessionNumber > counted && y.col.date && y.col.date < classDate);
  if (laterBefore.length) problems.push(`Later column(s) are dated before ${classDate}: ${laterBefore.map((y) => `Session ${y.col.sessionNumber} (${y.col.date})`).join(", ")}.`);
  const earlierAfter = all.filter((y) => y.col.sessionNumber < counted && y.col.date && y.col.date > classDate);
  if (earlierAfter.length) problems.push(`Earlier column(s) are dated after ${classDate}: ${earlierAfter.map((y) => `Session ${y.col.sessionNumber} (${y.col.date})`).join(", ")}.`);
  const warnings = [];
  for (let n = counted - 1; ; n--) {
    const prev = find(n);
    if (!prev || prev.col.date || prev.col.hasMarks) break;
    const held = heldEvidence(n);
    if (!held) {
      problems.push(`Session ${n} has no date and no marks -- either that class was never recorded, or the schedule count is too high.`);
      break;
    }
    if (held.paused) continue; // expected blank, nothing to backfill
    warnings.push(`Session ${n} (${held.date}) was held but never marked (${held.evidence}) -- it's still blank and needs backfilling.`);
  }
  if (problems.length) {
    throw new SessionColumnMismatchError(
      `The schedule counts this ${classDate} class as Session ${counted}, but the sheet disagrees: ${problems.join(" ")} Nothing was written. Check which session this was, then re-run with --session <n> (and --date ${classDate} if replaying later).`
    );
  }
  return { tab: x.tab, targetCol: x.col, detection: "schedule-count", warnings };
}

// Writes "Present" into the target column for the given student row indices,
// skipping any that already have a non-blank value there (idempotent -- safe
// to re-run, never overwrites an existing mark). Returns which row indices
// were actually written (not just a count), so callers logging per-student
// outcomes have one authoritative source for "was this cell blank before
// this run" instead of re-deriving the same blank-check separately.
export async function writePresent(sheets, spreadsheetId, tab, targetCol, rowIndicesToMark, presentValue) {
  const writtenRowIndices = rowIndicesToMark.filter((rowIndex) => !String(tab.students.find((s) => s.rowIndex === rowIndex).values[targetCol.index] ?? "").trim());

  if (writtenRowIndices.length === 0) return { written: 0, writtenRowIndices: [] };

  const data = writtenRowIndices.map((rowIndex) => ({
    range: `'${tab.tabTitle}'!${columnLetter(targetCol.index)}${rowIndex + 1}`,
    values: [[presentValue]],
  }));

  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId,
    requestBody: { valueInputOption: "RAW", data },
  });
  return { written: data.length, writtenRowIndices };
}

// Appends the class date to a "Session N" header cell (e.g. "Session 6" ->
// "Session 6 (01-Sep-26)"), so a glance at the sheet shows which calendar
// date each column was for -- without having to cross-reference the
// schedule separately. Only touches the header when it's still the bare
// "Session N" text loadTab originally parsed (see its sessionPrefix match,
// which uses parseInt and so tolerates trailing text like this just fine) --
// never overwrites a header someone has already customized by hand, and
// never re-writes the same date twice on a re-run of the same session.
export async function ensureSessionHeaderDate(sheets, spreadsheetId, tab, targetCol, columnsConfig, date) {
  const bareHeader = `${columnsConfig.sessionPrefix}${targetCol.sessionNumber}`;
  const currentHeader = String(tab.header[targetCol.index] ?? "").trim();
  if (currentHeader !== bareHeader) return { updated: false };

  const day = String(date.getDate()).padStart(2, "0");
  const month = date.toLocaleDateString("en-US", { month: "short" });
  const year = String(date.getFullYear()).slice(-2);
  const newHeader = `${bareHeader} (${day}-${month}-${year})`;

  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `'${tab.tabTitle}'!${columnLetter(targetCol.index)}1`,
    valueInputOption: "RAW",
    requestBody: { values: [[newHeader]] },
  });
  return { updated: true, newHeader };
}

export { columnLetter };
