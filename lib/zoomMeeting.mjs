// Joins/leaves the Zoom meeting itself, so mark-attendance.mjs can run
// unattended even if Zoom isn't already open in a meeting. Everything here
// was worked out and verified against a real live class, not guessed --
// see the comments at each step for what was actually observed.
//
// Two mechanisms are in play, deliberately kept separate:
//   - Menu bar items (System Events, by name): stable across window size/
//     position, used wherever Zoom exposes one (checking whether we're in
//     a meeting, muting/unmuting, video on/off).
//   - Toolbar buttons (Participants, Leave): NOT exposed via accessibility
//     at all until the mouse hovers over them (Zoom's toolbar only mounts
//     in the AX tree on hover -- confirmed by testing, see
//     lib/participants.mjs' equivalent note for the Participants panel
//     itself). There's no menu-bar equivalent for these, so this drives
//     real synthetic mouse movement (via `cliclick`) to specific points on
//     the "Zoom Meeting" window, computed as fixed offsets from its
//     right/bottom edges rather than raw screen coordinates -- Zoom's
//     toolbar buttons are fixed-size and anchored to the window edges, not
//     stretched proportionally, so edge-offsets hold up across window
//     sizes/positions better than a percentage-of-window-size guess would.
//     These offsets were measured once against a real maximized meeting
//     window; if a future Zoom version reflows the toolbar, the constants
//     below are the first thing to recheck.

import { execFileSync } from "node:child_process";

const CLICLICK = "/opt/homebrew/bin/cliclick";

function osascript(script) {
  // stderr set to "ignore" rather than inherited: several call sites here
  // expect AppleScript errors as normal control flow (e.g. probing whether
  // a window exists) and catch the resulting thrown error -- without this,
  // osascript's own diagnostic text for those still leaks straight to the
  // terminal even though the JS-level catch handles it fine.
  // timeout: AppleScript's own default is ~2 minutes, so a single System
  // Events call that hangs (Zoom busy behind a modal, say) could silently
  // consume joinMeeting()'s entire 90s budget in one iteration. Every
  // caller here already treats a throw as "not found / try again".
  return execFileSync("osascript", ["-e", script], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 20000 });
}

// One retry: activate has been seen failing outright (2026-11-10 19:15,
// "Command failed" with nothing else) while Zoom was running.
function activateZoom() {
  try {
    osascript('tell application "zoom.us" to activate');
  } catch {
    execFileSync("sleep", ["2"]);
    osascript('tell application "zoom.us" to activate');
  }
}

// True while the login window covers the session (locked, or asleep with
// a password required). Nothing here can unlock it, and Zoom's windows
// aren't reachable through System Events until it's unlocked, so a join
// would only time out -- and on 2026-10-29 one finished joining after the
// timeout and stayed in the meeting. Every join timeout since late
// October had screenLocked:true.
export function isScreenLocked() {
  const js = `ObjC.import("CoreGraphics");
const sd = ObjC.deepUnwrap(ObjC.castRefToObject($.CGSessionCopyCurrentDictionary())) || {};
String(!!sd.CGSSessionScreenIsLocked);`;
  try {
    return execFileSync("osascript", ["-l", "JavaScript", "-e", js], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10000 }).trim() === "true";
  } catch {
    return false; // can't tell -- let the join try as before
  }
}

function isZoomRunning() {
  try {
    const out = osascript('tell application "System Events" to (name of processes) contains "zoom.us"');
    return out.trim() === "true";
  } catch {
    return false;
  }
}

// What the most recent listWindowNames() call actually saw (or the error
// it swallowed) -- joinMeeting() includes this in its timeout message, so
// a "timed out" failure says whether Zoom's windows were visible at all.
const lastWindowList = { names: null, error: null, errorCount: 0, polls: 0 };

function listWindowNames() {
  const script = `
tell application "System Events"
  tell process "zoom.us"
    set out to ""
    repeat with w in windows
      try
        set out to out & (name of w as string) & linefeed
      end try
    end repeat
  end tell
end tell
return out`;
  try {
    const names = osascript(script)
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    lastWindowList.names = names;
    lastWindowList.polls++;
    return names;
  } catch (err) {
    lastWindowList.error = String(err.message).split("\n")[0].slice(0, 120);
    lastWindowList.errorCount++;
    lastWindowList.polls++;
    // Found live: right after `open zoommtg://...` launches Zoom,
    // isZoomRunning() can go true (the process exists) before its window/AX
    // tree is actually queryable yet -- "tell process ... windows" then
    // throws instead of returning an empty list. Every caller here is
    // either a poll loop (isInMeeting(), called repeatedly by joinMeeting())
    // or an idempotent check (ensureParticipantsPanelOpen()), so treating a
    // transient AX-query failure as "no windows (yet)" and letting the
    // caller retry is correct -- same defensive pattern as isZoomRunning()
    // above, just one level further in. Before this fix, this exact race
    // killed a whole unattended run instead of just costing one poll cycle.
    return [];
  }
}

// Independent of System Events: the window server's own view (all Spaces,
// onscreen or not), plus lock state and frontmost app. Added 2026-10-12
// after join timeouts where System Events listed zero Zoom windows with the
// Mac awake, lid open and Zoom's in-meeting power assertion already up --
// this tells "Zoom has windows AX can't see" (another Space, locked
// session) apart from "Zoom has no windows at all".
function windowServerSnapshot() {
  const js = `
ObjC.import("CoreGraphics"); ObjC.import("AppKit");
const sd = ObjC.deepUnwrap(ObjC.castRefToObject($.CGSessionCopyCurrentDictionary())) || {};
const list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionAll, 0))) || [];
const zoom = list.filter((w) => w.kCGWindowOwnerName === "Zoom" || w.kCGWindowOwnerName === "zoom.us")
  .map((w) => (w.kCGWindowName || "?") + (w.kCGWindowIsOnscreen ? " [on]" : ""));
const front = $.NSWorkspace.sharedWorkspace.frontmostApplication;
JSON.stringify({ screenLocked: !!sd.CGSSessionScreenIsLocked, front: front ? ObjC.unwrap(front.localizedName) : null, zoomWindows: zoom });`;
  try {
    return execFileSync("osascript", ["-l", "JavaScript", "-e", js], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10000 }).trim();
  } catch (err) {
    return `(window-server snapshot failed: ${String(err.message).split("\n")[0].slice(0, 80)})`;
  }
}

// The in-meeting content window's name starts with "Zoom Meeting" but isn't
// always exactly that -- found live that it can carry a per-join suffix
// ("Zoom Meeting Participant ID: 795276"), which silently broke every
// exact-name lookup that assumed the plain string (isInMeeting included --
// this was very likely the real explanation for several earlier "a dialog
// must be blocking window introspection" symptoms, not modals at all).
// Matched by prefix everywhere for that reason, never exact equality.
const MEETING_WINDOW_PREFIX = "Zoom Meeting";

// Found live (2026-09-01): a Zoom auto-update rebranded the app to "Zoom
// Workplace" and, along with it, dropped the "Zoom Meeting..."-prefixed
// window entirely -- confirmed via a live accessibility dump during an
// actual class that the window list was instead: "zoom floating video
// window", an unnamed recording-notice popup, the audio-conference dialog,
// and "Zoom Workplace" (the single unified app window). Because isInMeeting()
// only ever matched MEETING_WINDOW_PREFIX, it silently returned false for
// the entire meeting -- joinMeeting() then always timed out waiting for it
// to flip true, even though the join itself had actually succeeded (a real
// person could see their own tile connected). This indicator window seems
// to persist regardless of whether Zoom Workplace is frontmost, so it's
// used as an OR alongside the legacy prefix rather than a replacement for
// it, in case a future/older Zoom build still uses the old window. NOTE:
// getMeetingWindowBounds() below still only searches MEETING_WINDOW_PREFIX
// -- it hasn't been fixed for this same rebrand yet, since that would
// require clicking around a live meeting's toolbar to re-measure offsets
// against the new "Zoom Workplace" window, which wasn't safe to do while a
// real class was in progress. Fix that (Participants-panel-open and
// leaveMeeting both depend on it) before trusting a fully unattended run
// end-to-end again.
const MEETING_INDICATOR_WINDOW_NAMES = ["zoom floating video window"];

function isMeetingWindowName(name) {
  const lower = name.toLowerCase();
  return lower.startsWith(MEETING_WINDOW_PREFIX.toLowerCase()) || MEETING_INDICATOR_WINDOW_NAMES.includes(lower);
}

export function isInMeeting() {
  if (!isZoomRunning()) return false;
  activateZoom();
  execFileSync("sleep", ["0.2"]);
  return listWindowNames().some(isMeetingWindowName);
}

function getMeetingWindowBounds() {
  const script = `
tell application "System Events"
  tell process "zoom.us"
    set w to first window whose name begins with "${MEETING_WINDOW_PREFIX}"
    set {px, py} to position of w
    set {sw, sh} to size of w
    return (px as string) & "," & (py as string) & "," & (sw as string) & "," & (sh as string)
  end tell
end tell`;
  const out = osascript(script).trim();
  const [x, y, width, height] = out.split(",").map(Number);
  return { x, y, width, height };
}

// Originally measured live against a real maximized meeting window at
// width=1470 as a distance from the window's RIGHT edge, on the assumption
// the whole toolbar was right-anchored and offsets would hold regardless of
// window size. Found live (2026-08-27, on a 1920-wide window -- this Mac's
// actual full display width): that assumption was wrong for the main button
// group. Zoom's [Mute][Video][Participants][Chat][React][Share][More]
// cluster is anchored to the window's horizontal CENTER, not its right
// edge -- so a fixed fromRight offset only ever worked at the exact width
// it was measured on, and silently clicked the wrong button (or nothing) at
// any other width. This was the actual cause of "clicked where Participants
// should be but the panel didn't open" -- not a timing/race issue, despite
// how that error reads. Re-measured against the same 1920-wide window:
// Participants sits 122px left of center. Leave is NOT part of that
// group -- it's a separate button docked at the window's actual right edge
// -- so its original fromRight offset is kept as-is (and did work).
const TOOLBAR = {
  participants: { fromCenterX: -122, fromBottom: 37 },
  leave: { fromRight: 46, fromBottom: 33 },
};
// The "Leave meeting" confirm button in the popup that appears after
// clicking Leave -- kept as a fallback alongside the name-based search in
// leaveMeeting() (see there for why neither alone turned out reliable).
// Measured live, offset from the same window's edges as the toolbar.
const LEAVE_CONFIRM = { fromRight: 129, fromBottom: 89 };

function revealToolbar(bounds) {
  // Hover near bottom-center first -- any point along the toolbar strip
  // triggers Zoom to mount it in the AX tree / make it clickable.
  execFileSync(CLICLICK, ["m:" + Math.round(bounds.x + bounds.width / 2) + "," + Math.round(bounds.y + bounds.height - 20)]);
  execFileSync("sleep", ["0.15"]);
}

// Found live (2026-09-01), same Zoom Workplace rebrand as
// MEETING_INDICATOR_WINDOW_NAMES above: right after joining, there is no
// "Zoom Meeting"-prefixed window at all -- Zoom Workplace defaults to
// showing whatever app tab was last open (Chat, in the case that exposed
// this) with just the small "zoom floating video window" thumbnail panel
// floating over it, and no toolbar anywhere. getMeetingWindowBounds() then
// throws (confirmed: this was the exact "Couldn't confirm leaving the
// meeting" error seen in a real scheduled run's log), and every
// toolbar-based action (Participants, Leave) has nothing to click.
//
// Two things bring the classic "Zoom Meeting" window (and its toolbar)
// back, verified live against a real meeting: (1) the Window menu's "Zoom
// Meeting" item, which switches focus to it like any other open window,
// and (2) the Window menu's "Always Show Meeting Controls" toggle, which
// keeps the toolbar docked at the window's bottom permanently instead of
// only revealing on hover the way the pre-rebrand client did. Once both
// are done, the resulting window's bounds and toolbar-button offsets were
// re-measured live and turned out to match the pre-rebrand TOOLBAR/
// LEAVE_CONFIRM constants almost exactly, so those didn't need changing --
// only getting the window to exist and be addressable at all did.
// "Always Show Meeting Controls" is a persistent Zoom Workplace preference
// (its menu checkmark stuck after being set once), not per-meeting, but
// it's cheap to no-op if already on, so this checks first rather than
// assuming and blindly toggling it (which would turn it back OFF).
function isAlwaysShowMeetingControlsOn() {
  const script = `
tell application "System Events"
  tell process "zoom.us"
    return (AXMenuItemMarkChar of menu item "Always Show Meeting Controls" of menu 1 of menu bar item "Window" of menu bar 1) as string
  end tell
end tell`;
  try {
    return osascript(script).trim().length > 0;
  } catch {
    return false;
  }
}

export function ensureMeetingWindowVisible() {
  try {
    if (!isAlwaysShowMeetingControlsOn()) {
      osascript(`
tell application "System Events"
  tell process "zoom.us"
    click menu item "Always Show Meeting Controls" of menu 1 of menu bar item "Window" of menu bar 1
  end tell
end tell`);
    }
    osascript(`
tell application "System Events"
  tell process "zoom.us"
    click menu item "${MEETING_WINDOW_PREFIX}" of menu 1 of menu bar item "Window" of menu bar 1
  end tell
end tell`);
  } catch {
    // Both menu items only exist once a meeting is actually underway --
    // harmless to fail here if called too early; callers needing the
    // window to exist (clickToolbarButton) will surface their own error.
  }
}

// `spec` is one of TOOLBAR's entries: either { fromCenterX, fromBottom }
// (the centered button group) or { fromRight, fromBottom } (a
// right-docked button, e.g. Leave) -- see TOOLBAR's comment for why these
// need different anchors.
function clickToolbarButton(spec) {
  ensureMeetingWindowVisible();
  const bounds = getMeetingWindowBounds();
  activateZoom();
  execFileSync("sleep", ["0.1"]);
  revealToolbar(bounds);
  const x = spec.fromCenterX != null ? Math.round(bounds.x + bounds.width / 2 + spec.fromCenterX) : Math.round(bounds.x + bounds.width - spec.fromRight);
  const y = Math.round(bounds.y + bounds.height - spec.fromBottom);
  execFileSync(CLICLICK, [`m:${x},${y}`]);
  execFileSync("sleep", ["0.1"]);
  execFileSync(CLICLICK, [`c:${x},${y}`]);
}

// Found live (2026-09-24): Zoom Workplace has stopped popping the
// Participants list out as its own floating "Participants..." window --
// confirmed by dumping the meeting window's full UI-element tree while the
// panel was visibly open on screen and finding no such window at all. It's
// now docked inside the main "Zoom Meeting" window instead, as a `scroll
// area` (containing an `outline` of rows, same virtualized-list structure
// as the old floating window) sitting alongside the toolbar/tabs/chat UI
// elements. This wasn't a window-size/full-screen effect -- forcibly
// resizing the meeting window back to the full screen didn't bring the
// floating window back, so this is a real, unconditional UI change, not a
// conditional one worth chasing a size threshold for. isParticipantsPanelOpen
// below checks both shapes (old floating window OR this new embedded panel)
// so it keeps working whichever one a given Zoom build uses. See the
// equivalent note in lib/participants.mjs, which reads the actual rows and
// needed the same fix.
function isParticipantsPanelOpen() {
  if (listWindowNames().some((n) => n.startsWith("Participants"))) return true;
  const script = `
tell application "System Events"
  tell process "zoom.us"
    try
      set mw to first window whose name begins with "${MEETING_WINDOW_PREFIX}"
      repeat with sa in (every scroll area of mw)
        try
          if (count of outline of sa) > 0 then return "yes"
        end try
      end repeat
    end try
  end tell
end tell
return "no"`;
  try {
    return osascript(script).trim() === "yes";
  } catch {
    return false;
  }
}

// Opens the Participants panel if it isn't already open. Idempotent --
// safe to call whether or not it's already showing. Polls for the panel to
// actually appear rather than a single fixed sleep, so the common case
// (it opens fast) doesn't pay for the worst case's wait time.
export function ensureParticipantsPanelOpen() {
  activateZoom();
  execFileSync("sleep", ["0.15"]);
  if (isParticipantsPanelOpen()) return;

  // A still-open audio-conference modal swallows the toolbar click below,
  // which then reads as "the panel didn't open" -- the exact misleading
  // error seen live on 2026-10-05 with a full-size window.
  if (dismissAudioDialogIfPresent()) execFileSync("sleep", ["0.5"]);
  // Three ways in. Zoom's Cmd+U shortcut goes first: it doesn't depend on
  // where the toolbar sits (verified live 2026-10-27 at 20:59 -- it opened a
  // separate "Participants" window on both tries, which
  // readParticipantsViaAccessibility reads). It's a toggle, but we only get
  // here when the panel is closed (checked above). Found live the same
  // day: the 19:30 run's toolbar click worked, yet both 20:45 attempts
  // clicked the toolbar position and the panel never opened. The toolbar
  // click and a menu-bar item stay as fallbacks.
  const attempts = [
    ["Cmd+U", () => osascript('tell application "System Events" to keystroke "u" using command down')],
    ["toolbar click", () => clickToolbarButton(TOOLBAR.participants)],
    ["menu item", () => clickParticipantsMenuItem()],
  ];
  const tried = [];
  for (const [label, open] of attempts) {
    try {
      activateZoom();
      open();
    } catch (err) {
      tried.push(`${label} (${String(err.message).split("\n")[0].slice(0, 80)})`);
      continue;
    }
    tried.push(label);
    if (waitForParticipantsPanel(2000)) {
      console.log(`  Participants panel opened via ${label}.`);
      return;
    }
  }
  throw new Error(`Couldn't open the Participants panel (tried: ${tried.join(", ")}). Zoom windows seen: ${JSON.stringify(listWindowNames())}. Open it by hand and re-run.`);
}

function waitForParticipantsPanel(ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    activateZoom();
    if (isParticipantsPanelOpen()) return true;
    execFileSync("sleep", ["0.2"]);
  }
  return false;
}

// Looks through the menu bar for an item like "Show Participants" /
// "Participants" rather than hardcoding one menu and label, which Zoom has
// renamed before (see docs/zoom-workplace-rebrand-2026-09.md).
function clickParticipantsMenuItem() {
  for (const menu of ["View", "Meeting", "Window"]) {
    let items;
    try {
      items = getMenuItemNames(menu);
    } catch {
      continue;
    }
    const item = items.find((n) => /participant/i.test(n) && !/close|hide/i.test(n));
    if (item) return clickMenuItem(menu, item);
  }
  throw new Error("no Participants item in the View/Meeting/Window menus");
}

function getMenuItemNames(menuName) {
  const script = `
tell application "System Events"
  tell process "zoom.us"
    set out to ""
    repeat with mi in menu items of menu 1 of menu bar item "${menuName}" of menu bar 1
      try
        set out to out & (name of mi as string) & linefeed
      end try
    end repeat
  end tell
end tell
return out`;
  return osascript(script)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

function clickMenuItem(menuName, itemName) {
  const script = `
tell application "System Events"
  tell process "zoom.us"
    click menu item "${itemName}" of menu 1 of menu bar item "${menuName}" of menu bar 1
  end tell
end tell`;
  osascript(script);
}

// Belt-and-suspenders on top of Zoom's own "mute/video-off on join"
// settings (which already covered this in live testing, but aren't
// guaranteed to be enabled on every machine this ever runs on): the
// Meeting menu's audio/video items are a toggle whose *label* reflects
// current state ("Mute audio" = currently unmuted; "Unmute audio" =
// already muted), so reading the label tells us what to do rather than
// guessing.
export function ensureMutedAndVideoOff() {
  activateZoom();
  execFileSync("sleep", ["0.1"]);
  const items = getMenuItemNames("Meeting");
  if (items.includes("Mute audio")) clickMenuItem("Meeting", "Mute audio");
  if (items.includes("Stop video")) clickMenuItem("Meeting", "Stop video");
}

// Term 2's meetings need registration: the shared /meeting/register/ page
// can't be joined, only the personal link Zoom gives after registering
// (/w/<id>?tk=...&pwd=...). Refuse anything without a numeric meeting ID
// before Zoom is opened.
function meetingIdAndPasscodeFromLink(link) {
  if (!link || !/\/(j|w)\/\d+/.test(link)) {
    throw new Error("No joinable Zoom link is set (zoom.meetingLink in config.local.json needs your personal join link, not the registration page). Join the class in Zoom yourself and re-run, or set the link.");
  }
  const url = new URL(link);
  const confno = url.pathname.split("/").filter(Boolean).pop();
  const pwd = url.searchParams.get("pwd");
  return { confno, pwd, tk: url.searchParams.get("tk") };
}

// zoommtg:// is Zoom's own direct-launch URI scheme -- unlike opening the
// https join link (which routes through a browser interstitial page asking
// "Open in zoom.us?"), this hands off to the desktop app with no manual
// click in between. Verified live.
export function toZoommtgUri(link) {
  const { confno, pwd, tk } = meetingIdAndPasscodeFromLink(link);
  let uri = `zoommtg://zoom.us/join?action=join&confno=${confno}`;
  if (pwd) uri += `&pwd=${encodeURIComponent(pwd)}`;
  if (tk) uri += `&tk=${encodeURIComponent(tk)}`;
  return uri;
}

// Finds and clicks a button anywhere across zoom.us's windows whose name
// contains any of `searchTexts` (case-sensitive per variant given -- pass
// both cases you expect), searching windows by index rather than by name.
// Used for anything shown in an unnamed/transient Zoom popup (this app
// seems to favor those for anything beyond its main windows), since
// indexing sidesteps needing a name for the window at all, and doing the
// find-and-click in one atomic AppleScript call avoids a race between two
// separate calls while a just-appeared popup's window list is still
// settling. This is deliberately preferred over computing a fixed pixel
// offset from a window's edges (the original approach for the Leave-confirm
// button): offsets measured once against one window size/position aren't
// guaranteed to hold at a different one, and this doesn't need them to.
function clickButtonContaining(searchTexts) {
  const conditions = searchTexts.map((t) => `bname contains "${t}"`).join(" or ");
  const script = `
tell application "System Events"
  tell process "zoom.us"
    set n to count of windows
    repeat with i from 1 to n
      try
        set btns to buttons of window i
        repeat with b in btns
          try
            set bname to name of b as string
            if ${conditions} then
              click b
              return "clicked:" & bname
            end if
          end try
        end repeat
      end try
    end repeat
  end tell
end tell
return "not found"`;
  try {
    return osascript(script).trim().startsWith("clicked:");
  } catch {
    return false;
  }
}

// Finds a window's bounds by name PREFIX, iterating the windows collection
// (like listWindowNames) rather than referencing `window "<exact name>"`
// directly -- the latter throws -1728 for windows System Events can't
// address by name outright (confirmed live, same issue noted throughout
// this file). Returns null if no window's name currently starts with
// `prefix`.
function getWindowBoundsByPrefix(prefix) {
  const script = `
tell application "System Events"
  tell process "zoom.us"
    repeat with w in windows
      try
        if (name of w as string) starts with "${prefix}" then
          set {px, py} to position of w
          set {sw, sh} to size of w
          return (px as string) & "," & (py as string) & "," & (sw as string) & "," & (sh as string)
        end if
      end try
    end repeat
  end tell
end tell
return "__NOT_FOUND__"`;
  try {
    const out = osascript(script).trim();
    if (out === "__NOT_FOUND__") return null;
    const [x, y, width, height] = out.split(",").map(Number);
    return { x, y, width, height };
  } catch {
    return null;
  }
}

// Zoom's "Choose one of the audio conference options" dialog -- separate
// from the pre-join preview, and shown whenever "Automatically join
// computer audio when joining a meeting" isn't enabled in Zoom's settings.
// Found live: this dialog being up makes the main "Zoom Meeting" window
// briefly unaddressable by name to System Events ("Can't get window
// -1728"), breaking every toolbar-button click that follows, so it has to
// be cleared before anything else touches the meeting window.
//
// clickButtonContaining() alone turned out NOT to be reliable here: found
// live (2026-08-27) that on the current Zoom version, this dialog's buttons
// report `missing value` for their name via System Events -- there's simply
// no accessible title to search for, so the name-based click always
// silently returns false and the dialog is left blocking everything
// downstream (every subsequent toolbar click failed because of this, not
// because of anything toolbar-related). Falls back to a coordinate click at
// the dialog's own center -- measured live, "Join with computer audio" (the
// default/primary button) sits there -- found via getWindowBoundsByPrefix
// so it doesn't need the dialog's exact window name either (also unreliable
// -- its title has been observed both present and, per the same
// missing-value pattern, possibly absent on some Zoom versions).
function dismissAudioDialogIfPresent() {
  if (clickButtonContaining(["Computer Audio", "computer audio"])) return true;

  const bounds = getWindowBoundsByPrefix("Choose one of the audio conference options");
  if (!bounds) return false;
  const x = Math.round(bounds.x + bounds.width / 2);
  const y = Math.round(bounds.y + bounds.height / 2);
  execFileSync(CLICLICK, [`c:${x},${y}`]);
  return true;
}

// Found live (2026-09-01): rejoining a SECOND time in the same session (the
// first join had already completed, then left) surfaced a different
// pre-join screen than the "Choose one of the audio conference options"
// modal above -- a "lobby" card titled after the meeting's own topic (e.g.
// "IIMI_MSDSM Batch 6 Term 1 Sessions"), showing "Host has joined. We've
// let them know you're here." with a muted-mic icon that needs a manual
// click before the join can proceed -- confirmed via its tooltip, "Click
// on the audio button to join to computer audio". Until this is clicked,
// isInMeeting() never goes true, so joinMeeting() below just times out
// exactly like the original "Zoom Meeting window doesn't exist yet" bug
// this file's other fixes addressed -- this is a genuinely different cause
// of the same symptom, not a re-occurrence of that one.
//
// CORRECTION (still 2026-09-01, same day as the fix above): that first
// attempt at this function did NOT actually work -- confirmed live when a
// real scheduled run hit this exact card again and still timed out, stuck
// on it for over a minute unattended. Dumped the card's full accessibility
// tree while it was stuck (window 2's `entire contents`) to find out why:
// the mic button isn't a direct child of the window OR exposed via `help`
// at all -- it's nested one level inside a `tab` element (itself a direct
// child of the window, description "Video render"), and its usable text is
// in `description` ("Audio, turn on, currently muted"), not `help` (empty
// for this button). `buttons of window i` only ever sees a window's direct
// children, so it silently never found this button, no matter how many
// times the poll loop below called it. Fixed by walking window -> child
// UI elements -> (if that child is a "tab" or "group") its buttons, one
// bounded level of nesting rather than a full recursive `entire contents`
// scan of every window (which would also crawl the huge "Zoom Workplace"
// chat UI every 2 seconds during the whole join wait), and matching on
// `description` instead of `help`.
//
// Second correction, same live debugging session: `tabs of w` / `class is
// tab` both fail outright -- "tab" is a reserved AppleScript constant (the
// tab whitespace character), not a plain identifier, so System Events reads
// `class is tab` as "class equals the tab character" and errors. Comparing
// `class of el as string` against the STRING "tab" inside a manual repeat
// over `UI elements of w` sidesteps the reserved word entirely, and this
// exact query was run live against the actual stuck window to confirm it
// returns the three expected buttons (Background & effects / Video / Audio)
// before being written back in here -- not just reasoned about.
//
// Third correction: matching on a loose "mic" substring clicked the
// unrelated "Test speaker and mic" button instead (it's a direct window
// child, checked before the nested Audio one) -- confirmed live by running
// the first version of this fix and watching it click the wrong thing on
// screen. Narrowed to "currently muted", which only the Audio button's
// description contains (the sibling Video button says "currently off").
//
// Fourth correction: even once the right button was finally being found,
// AppleScript's own `click b` (an AXPress action) did nothing at all --
// confirmed live by running it against the real stuck card and watching
// the screen not change. Same underlying reason the toolbar buttons
// elsewhere in this file (TOOLBAR/clickToolbarButton) need real synthetic
// mouse events via cliclick instead of AXPress: this Zoom build apparently
// doesn't wire every button's accessibility press action to its actual
// click handler. Switched to reading the button's bounds via AppleScript,
// then clicking its center with cliclick -- confirmed live this time by
// seeing the "Computer audio connected" toast actually appear on screen.
function findLobbyAudioButtonBounds() {
  const script = `
tell application "System Events"
  tell process "zoom.us"
    set n to count of windows
    repeat with i from 1 to n
      try
        set w to window i
        set topEls to UI elements of w
        repeat with el in topEls
          set elClass to "?"
          try
            set elClass to class of el as string
          end try
          if elClass is "tab" or elClass is "group" then
            try
              set btns to buttons of el
              repeat with b in btns
                set bdesc to "?"
                try
                  set bdesc to description of b as string
                end try
                if bdesc contains "currently muted" then
                  set {bx, byy} to position of b
                  set {bw, bh} to size of b
                  return (bx as string) & "," & (byy as string) & "," & (bw as string) & "," & (bh as string)
                end if
              end repeat
            end try
          end if
        end repeat
      end try
    end repeat
  end tell
end tell
return "__NOT_FOUND__"`;
  try {
    const out = osascript(script).trim();
    if (out === "__NOT_FOUND__") return null;
    const [x, y, width, height] = out.split(",").map(Number);
    return { x, y, width, height };
  } catch {
    return null;
  }
}

function dismissLobbyAudioPromptIfPresent() {
  const bounds = findLobbyAudioButtonBounds();
  if (!bounds) return false;
  const x = Math.round(bounds.x + bounds.width / 2);
  const y = Math.round(bounds.y + bounds.height / 2);
  execFileSync(CLICLICK, [`c:${x},${y}`]);
  return true;
}

// The "This meeting is being recorded" notice -- a separate popup from
// both the audio dialog and the lobby card above, found live sitting on
// screen alongside the lobby card during the same debugging session. Its
// window has no name (same missing-window-name pattern as everything else
// in this file) but its "OK" button IS a direct child of the window with a
// real `description` ("OK") -- unlike the lobby/audio-dialog buttons, no
// nesting or coordinate fallback needed here. Scoped to a window that also
// contains the exact recording-notice text, not just any "OK" button
// anywhere, since "OK" alone is too generic a match to risk clicking blind
// in some unrelated dialog.
function dismissRecordingNoticeIfPresent() {
  const script = `
tell application "System Events"
  tell process "zoom.us"
    set n to count of windows
    repeat with i from 1 to n
      try
        set w to window i
        set hasNotice to false
        try
          set texts to static texts of w
          repeat with t in texts
            set tval to "?"
            try
              set tval to value of t as string
            end try
            if tval contains "being recorded" then set hasNotice to true
          end repeat
        end try
        if hasNotice then
          repeat with b in (buttons of w)
            set bdesc to "?"
            try
              set bdesc to description of b as string
            end try
            if bdesc is "OK" then
              click b
              return "clicked"
            end if
          end repeat
        end if
      end try
    end repeat
  end tell
end tell
return "not found"`;
  try {
    return osascript(script).trim() === "clicked";
  } catch {
    return false;
  }
}

// Joins the given meeting link and waits until it's actually connected
// (isInMeeting() true) or gives up after timeoutSeconds. Does NOT touch the
// pre-join preview dialog's Join button -- that dialog only appears with
// "Always show this preview when joining" enabled in Zoom's settings; if
// it's on, this will time out waiting and surface a clear error rather than
// blindly clicking around an unverified dialog. Turn that setting off in
// Zoom for unattended use. The audio-conference dialog (see above) IS
// handled automatically, once we're confirmed in the meeting -- it doesn't
// block isInMeeting() from becoming true, only the toolbar clicks after it.
export async function joinMeeting(link, { timeoutSeconds = 45 } = {}) {
  const uri = toZoommtgUri(link);
  execFileSync("open", [uri]);

  const deadline = Date.now() + timeoutSeconds * 1000;
  while (Date.now() < deadline) {
    if (isInMeeting()) {
      // Poll briefly for the audio dialog too -- it can appear a moment
      // after the meeting window itself does. Short budget: most of the
      // time there's nothing to dismiss at all (e.g. "automatically join
      // computer audio" is already enabled), so this shouldn't cost more
      // than about a second in the common case.
      // Both dialogs can appear independently of each other (and neither
      // reliably before the other), so every iteration checks both rather
      // than stopping after whichever is dismissed first.
      for (let i = 0; i < 3; i++) {
        const dismissedAudio = dismissAudioDialogIfPresent();
        const dismissedRecordingNotice = dismissRecordingNoticeIfPresent();
        if (!dismissedAudio && !dismissedRecordingNotice) break;
        await new Promise((r) => setTimeout(r, 300));
      }
      // Surfaces the "Zoom Meeting" window right away rather than waiting
      // for the first toolbar action to need it (clickToolbarButton calls
      // this too) -- cheap and idempotent, and gives the window a moment
      // to settle before lib/participants.mjs starts reading it.
      ensureMeetingWindowVisible();
      return;
    }
    // Unlike the audio dialog (only checked once we're already confirmed
    // in the meeting), the lobby prompt gates isInMeeting() ever going
    // true at all, so it has to be checked on every wait iteration, not
    // just after success.
    dismissLobbyAudioPromptIfPresent();
    dismissRecordingNoticeIfPresent();
    // Found live (2026-10-05): on a slow join the "Choose one of the audio
    // conference options" modal can appear while we're still waiting, and
    // was then never cleared (it was only dismissed after a confirmed
    // join) -- the run timed out, and later runs of the same flow found it
    // still blocking every toolbar click.
    dismissAudioDialogIfPresent();
    await new Promise((r) => setTimeout(r, 2000));
  }
  const seen = `Diagnostics: ${lastWindowList.polls} window-list polls, ${lastWindowList.errorCount} swallowed AX errors (last: ${lastWindowList.error ?? "none"}); last windows seen: ${JSON.stringify(lastWindowList.names)}; window server: ${windowServerSnapshot()}.`;
  throw new Error(
    `${seen} Timed out after ${timeoutSeconds}s waiting to join the meeting. If Zoom is showing a pre-join preview dialog, either click "Join" by hand or disable "Always show this preview when joining" in Zoom's settings for unattended runs. Other causes seen live: a network outage right after waking from sleep (2026-08-29), and a locked screen -- every timeout from late October on had screenLocked:true in the diagnostics above (runs now check for that before joining). A forced leave attempt still runs regardless (see mark-attendance.mjs's finally block) so the bot doesn't get stranded.`
  );
}

// Leaves the current meeting: click Leave (toolbar, needs the hover+offset
// approach since it's not exposed to accessibility until hovered -- see
// clickToolbarButton), then confirm via the popup that appears.
//
// The confirm click uses BOTH mechanisms tried so far, because each has
// failed differently in practice: the name-based search
// (clickButtonContaining) assumes the popup's button is exposed to
// accessibility, which held for the audio dialog but apparently doesn't
// always hold here -- this popup may behave like the toolbar itself
// (nothing exposed until something rendering-related triggers it), which
// would make the search silently find nothing and skip the click with no
// error. The fixed-offset coordinate click (the original approach) is a
// raw synthetic click that doesn't need accessibility exposure at all, so
// it's kept as a fallback for exactly that case -- recomputed fresh each
// attempt rather than cached, so it isn't the earlier position-drift
// problem either.
//
// Confirming success is its own problem: isInMeeting() can misread "false"
// for a moment while this same popup is up, blocking window introspection
// (the same -1728 issue the audio dialog caused for getMeetingWindowBounds)
// -- a single "false" reading isn't trustworthy evidence we actually left.
// Two consecutive "gone" readings, a beat apart, are required before this
// returns success, so a transient misread can't look like a real leave and
// silently strand the run mid-meeting with no error.
//
// `force: true` skips the isInMeeting() early-return -- for whenever a
// caller can't fully trust a "not in a meeting" reading. Added live
// (2026-08-29) after joinMeeting() timed out and threw during a real
// network outage (confirmed separately -- the same run's failure-report
// email also failed with a DNS lookup error), even though isInMeeting()
// itself works fine on a locked screen on this Mac (verified immediately
// after: join, participants-read, and leave all worked normally while
// locked -- an earlier theory here blamed the screen lock specifically,
// which turned out to be wrong; the actual cause was the network outage,
// which broke the Zoom connection itself, not System Events' ability to
// see it). Either way, joinMeeting() throwing before confirming success
// meant mark-attendance.mjs never got to set joinedByUs = true, so its own
// isInMeeting()-gated leave never ran -- the bot could be left sitting in
// the meeting indefinitely, unmanaged, with no error surfaced. `force` lets
// a caller
// attempt to leave anyway whenever the join outcome is ambiguous rather
// than confirmed-false; it's harmless to call when genuinely not in a
// meeting (the click sequence below just lands on nothing and this returns
// via the failure path below, same as any other unconfirmed leave attempt).
export async function leaveMeeting({ force = false } = {}) {
  if (!force && !isInMeeting()) return;

  clickToolbarButton(TOOLBAR.leave);
  execFileSync("sleep", ["0.7"]);
  activateZoom();
  execFileSync("sleep", ["0.2"]);

  for (let i = 0; i < 6; i++) {
    if (clickButtonContaining(["Leave meeting", "Leave Meeting"])) break;
    try {
      const bounds = getMeetingWindowBounds();
      const x = Math.round(bounds.x + bounds.width - LEAVE_CONFIRM.fromRight);
      const y = Math.round(bounds.y + bounds.height - LEAVE_CONFIRM.fromBottom);
      execFileSync(CLICLICK, [`m:${x},${y}`]);
      execFileSync("sleep", ["0.1"]);
      execFileSync(CLICLICK, [`c:${x},${y}`]);
    } catch {
      // Meeting window can be briefly unaddressable while the confirm
      // popup is up -- not fatal, just try again next iteration.
    }
    await new Promise((r) => setTimeout(r, 400));
  }

  const deadline = Date.now() + 15000;
  let consecutiveGone = 0;
  while (Date.now() < deadline) {
    if (!isInMeeting()) {
      consecutiveGone++;
      if (consecutiveGone >= 2) return;
    } else {
      consecutiveGone = 0;
    }
    await new Promise((r) => setTimeout(r, 800));
  }
  throw new Error('Clicked Leave, but couldn\'t confirm leaving -- still appear to be in the meeting. Zoom may be showing a different confirm dialog than expected; check Zoom and click "Leave meeting" by hand.');
}
