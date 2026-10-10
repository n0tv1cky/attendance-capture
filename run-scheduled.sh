#!/bin/bash
# Runs attendance marking unattended (launchd), for a specific class session,
# then relies on mark-attendance.mjs's own --unattended path (see there) to
# email a report via Gmail -- this script itself does nothing but invoke the
# script and log stdout/stderr.
#
# DEPLOYED COPY: launchd actually executes ~/.attendance-sync/run-scheduled.sh,
# not this file. macOS TCC blocks background (non-GUI-session) processes from
# executing a script that lives inside ~/Documents (see
# docs/background-automation.md, gotcha #1) -- so the runtime copy lives
# outside it. Re-run this after editing this file:
#   cp scripts/attendance/run-scheduled.sh ~/.attendance-sync/run-scheduled.sh
#
# This is a LaunchAgent (runs in your logged-in GUI session), not a
# LaunchDaemon -- it has to be, since ensureParticipantsPanelOpen()/
# joinMeeting()/leaveMeeting() drive Zoom's actual UI via System Events +
# cliclick, which needs a logged-in GUI session with the display on (a
# locked screen was verified fine on 2026-08-29; a display-off DarkWake is
# not -- see the caffeinate note below). With the lid closed and no external
# display it still can't work, since there's no active display to wake.
#
# --apply --unattended: writes for real (no dry-run review step in the
# unattended path -- see mark-attendance.mjs's --unattended flag for exactly
# what "ambiguous" causes it to skip rather than guess) and never blocks on
# a readline prompt.

set -euo pipefail

RUN_LOG=~/.attendance-sync/last-scheduled-run.log
echo "===== $(date "+%Y-%m-%d %H:%M:%S %Z") — scheduled run start (slot: ${1:-unlabeled}) =====" >> "$RUN_LOG"

# caffeinate: found live (2026-10-10, via `pmset -g log`) that the failed
# "timed out waiting to join" runs started during a DarkWake (a brief
# maintenance wake with the display off) on battery, where `sleep` is 1 min.
# Zoom really joined (its NoDisplaySleepAssertion appears ~15s in), but with
# the display off System Events listed zero Zoom windows, and the Mac went
# back to sleep ~45s later, mid-run. -u declares user activity (turns the
# display on); -d/-i/-m keep display, system and disk awake until node exits
# (-s additionally holds system sleep off while on AC power).
set +e
caffeinate -dimsu node /Users/n0tv1cky/Documents/Personal/masters/projects/attendance/mark-attendance.mjs --apply --unattended >> "$RUN_LOG" 2>&1
run_exit=$?
set -e

echo "===== $(date "+%Y-%m-%d %H:%M:%S %Z") — scheduled run end (exit $run_exit) =====" >> "$RUN_LOG"
exit $run_exit
