#!/bin/bash
# Evidence capture (launchd: com.n0tv1cky.attendance-capture): saves who is
# in the Zoom room at config.scheduledRuns.evidenceMinutes into each class.
# Never writes to the attendance sheet and never emails -- see
# mark-attendance.mjs's --capture-only flag. Same deployment rules as
# run-scheduled.sh (launchd runs the copy in ~/.attendance-sync, outside
# ~/Documents); install-schedule.mjs copies it there.

set -euo pipefail

RUN_LOG=~/.attendance-sync/last-capture-run.log
echo "===== $(date "+%Y-%m-%d %H:%M:%S %Z") — evidence capture start =====" >> "$RUN_LOG"

# caffeinate: same reason as run-scheduled.sh -- a display-off DarkWake
# hides Zoom's windows from System Events.
set +e
caffeinate -dimsu node /Users/n0tv1cky/Documents/Personal/masters/projects/attendance/mark-attendance.mjs --capture-only --unattended >> "$RUN_LOG" 2>&1
run_exit=$?
set -e

echo "===== $(date "+%Y-%m-%d %H:%M:%S %Z") — evidence capture end (exit $run_exit) =====" >> "$RUN_LOG"
exit $run_exit
