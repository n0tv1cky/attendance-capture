// Getting the Zoom participant list.
//
// Originally this was meant to rely on Zoom's built-in "Participants panel
// -> ... -> Copy Participant List", read off the clipboard. Verified live
// against a real meeting that that menu option doesn't exist for a plain
// participant (only host/co-host get it) -- so that path is unusable here
// by default, not just theoretically fragile.
//
// What DOES work, verified against the same live meeting: reading the
// participant names directly off the Participants window's accessibility
// tree via System Events. Two non-obvious things had to be true for this to
// be reliable, both confirmed by testing, not assumed:
//
//   1. Zoom must be the frontmost application when queried. Its floating
//      panel windows (Participants, in particular) stop appearing in the
//      accessibility tree entirely once Zoom loses focus -- `activate`
//      brings them back immediately. Skipping this makes the window lookup
//      fail intermittently depending on what app last had focus, which
//      looks like a flaky bug if you don't know to check for it.
//   2. The participant list is virtualized (an AXOutline, like a table
//      view) -- only rows currently scrolled into view have a real static
//      text child; rows outside the viewport throw "Invalid index" when
//      queried. Reading it once only gets whoever happened to be visible.
//      The fix is to drive scroll bar's `value` (0.0-1.0) through a spread
//      of positions and take the union of names seen at each stop.
//
// This still degrades gracefully: if accessibility access isn't granted, or
// Zoom's window layout changes in a future version and this breaks, the
// error is explicit and --participants-file lets you paste a manually
// typed/copied list instead of blocking the whole tool on this one step.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const READ_ROWS_SCRIPT = path.join(os.tmpdir(), "attendance-sync-read-rows.applescript");
const SET_SCROLL_SCRIPT = path.join(os.tmpdir(), "attendance-sync-set-scroll.applescript");

// Written to disk once rather than passed as -e strings: these are
// non-trivial AppleScript with their own control flow, easier to keep
// correct as real files (and to inspect/tweak by hand if Zoom's UI ever
// shifts) than to fight shell quoting for.
// Found live (2026-09-24): Zoom Workplace no longer pops the Participants
// list out into its own "Participants..." window -- it's now docked inside
// the main "Zoom Meeting" window as a `scroll area` containing an `outline`
// (same virtualized-row structure as before, just relocated). Confirmed by
// dumping the meeting window's UI-element tree while the panel was visibly
// open: no "Participants"-named window existed at all, but one of the
// window's own scroll areas had exactly one outline in it. Both scripts
// below try the legacy floating window first (in case a future/older Zoom
// build still uses it), then fall back to searching the main meeting
// window's scroll areas for the one with an outline. Confirmed NOT a
// full-screen/window-size artifact -- forcibly resizing the meeting window
// back to full screen did not bring the floating window back.
const FIND_TARGET_SCROLL_AREA = `
    set targetScrollArea to missing value
    repeat with w in windows
      try
        if (name of w as string) starts with "Participants" then
          set targetScrollArea to scroll area 1 of w
          exit repeat
        end if
      end try
    end repeat
    if targetScrollArea is missing value then
      try
        set mw to first window whose name begins with "Zoom Meeting"
        repeat with sa in (every scroll area of mw)
          try
            if (count of outline of sa) > 0 then
              set targetScrollArea to sa
              exit repeat
            end if
          end try
        end repeat
      end try
    end if
`;

const READ_ROWS_SOURCE = `
tell application "System Events"
  tell process "zoom.us"
${FIND_TARGET_SCROLL_AREA}
    if targetScrollArea is missing value then return "__NOT_FOUND__"
    set outlineRows to rows of outline 1 of targetScrollArea
    set out to ""
    repeat with r in outlineRows
      try
        set uiEl to UI element 1 of r
        set txt to value of static text 1 of uiEl
        set out to out & txt & linefeed
      end try
    end repeat
  end tell
end tell
return out
`.trim();

const SET_SCROLL_SOURCE = `
on run argv
  set targetVal to (item 1 of argv) as real
  tell application "System Events"
    tell process "zoom.us"
${FIND_TARGET_SCROLL_AREA}
      if targetScrollArea is missing value then return "__NOT_FOUND__"
      try
        set sb to scroll bar 1 of targetScrollArea
        set value of sb to targetVal
      end try
    end tell
  end tell
end run
`.trim();

// Positions to sample the scrollbar at -- dense enough to overlap (each
// step should re-see some names from the previous one) so a viewport-sized
// gap in the middle of a long list can't slip through unseen.
const SCROLL_POSITIONS = [0, 0.12, 0.24, 0.36, 0.48, 0.6, 0.72, 0.84, 1.0];

function ensureScriptsWritten() {
  fs.writeFileSync(READ_ROWS_SCRIPT, READ_ROWS_SOURCE);
  fs.writeFileSync(SET_SCROLL_SCRIPT, SET_SCROLL_SOURCE);
}

function runOsascript(scriptPath, args = []) {
  return execFileSync("osascript", [scriptPath, ...args], { encoding: "utf8" });
}

function readVisibleRows() {
  const out = runOsascript(READ_ROWS_SCRIPT);
  if (out.trim() === "__NOT_FOUND__") {
    throw new Error(
      'Zoom\'s Participants window isn\'t open (or accessibility can\'t see it). Open it: click "Participants" in the Zoom meeting toolbar, then re-run.'
    );
  }
  return out
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

export function readParticipantsViaAccessibility() {
  ensureScriptsWritten();

  try {
    execFileSync("osascript", ["-e", 'tell application "zoom.us" to activate']);
  } catch {
    throw new Error("Couldn't activate Zoom -- is it running? (zoom.us must be running with a meeting in progress.)");
  }
  // Give the just-activated window a moment to actually register with the
  // accessibility tree before the first query.
  execFileSync("sleep", ["0.4"]);

  // Wait (up to ~6s) for the list itself to be readable, not just for the
  // window to exist. Found live 2026-10-29 19:30: Cmd+U opened the separate
  // "Participants" window, ensureParticipantsPanelOpen saw it by name, but
  // the very first read a moment later found no scroll area in it yet and
  // the run failed with "Participants window isn't open". A retry two
  // minutes later read 31 names fine -- the window was there, its contents
  // just weren't in the accessibility tree yet.
  const readyBy = Date.now() + 6000;
  for (;;) {
    try {
      readVisibleRows();
      break;
    } catch (err) {
      if (Date.now() > readyBy) throw err;
      execFileSync("sleep", ["0.5"]);
    }
  }

  const allNames = new Set();
  let sawAnyWindow = false;
  for (const pos of SCROLL_POSITIONS) {
    try {
      runOsascript(SET_SCROLL_SCRIPT, [String(pos)]);
    } catch {
      // A single scroll step failing (e.g. list too short to need scrolling,
      // no scroll bar at all) isn't fatal -- still try reading rows at
      // whatever position we're at.
    }
    const rows = readVisibleRows();
    sawAnyWindow = true;
    for (const r of rows) allNames.add(r);
  }

  if (!sawAnyWindow || allNames.size === 0) {
    throw new Error("Read the Participants window but found no names -- panel may have closed mid-read. Re-run, or use --participants-file as a fallback.");
  }
  return [...allNames];
}

const ROLE_TAG_RE = /\((host|co-host)\)/i;
const TITLE_PREFIX_RE = /^(prof\.?|dr\.?)\s+/i;

// Zoom names sometimes carry role/device tags in parens ("(Host)",
// "(co-host)", "(iPad)") and sometimes a roll number / application
// reference prefix or suffix if that's how a student set their display name
// (a real, encouraged convention at IIM Indore for exactly this purpose).
//
// Two independent signals mark a participant as "not a student, don't
// bother matching or flagging for review": Zoom's own (Host)/(Co-host) role
// tag, and a "Prof"/"Dr" title prefix -- covers a faculty member attending
// as a plain participant (no co-host tag) as well as one who is co-hosted.
// Neither is hardcoded to specific names, so both hold up next term with
// different faculty without maintenance. Routed to a separate "excluded"
// bucket upstream instead of "needs review" -- still visible in the tool's
// output, just correctly labeled as "not a student, nothing to do" rather
// than "look at this by hand."
export function parseParticipantList(rawText) {
  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  return lines
    .map((line) => {
      const roleMatch = line.match(ROLE_TAG_RE);
      const cleaned = line.replace(/\s*\([^)]*\)\s*/g, " ").trim();
      const excludeReason = roleMatch ? `${roleMatch[1].toLowerCase()} role` : TITLE_PREFIX_RE.test(cleaned) ? "title prefix (Prof/Dr)" : null;
      return { raw: line, cleaned, role: roleMatch ? roleMatch[1].toLowerCase() : null, excludeReason };
    })
    .filter((p) => p.cleaned.length > 0);
}

export function loadParticipants({ participantsFile }) {
  let rawLines;
  if (participantsFile) {
    rawLines = fs.readFileSync(participantsFile, "utf8");
  } else {
    rawLines = readParticipantsViaAccessibility().join("\n");
  }
  const participants = parseParticipantList(rawLines);
  if (participants.length === 0) {
    throw new Error(participantsFile ? `No participant names found in ${participantsFile}.` : "No participant names found via accessibility read.");
  }
  return participants;
}
