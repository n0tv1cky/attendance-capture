#!/bin/bash
# Pre-class keep-awake (launchd: com.n0tv1cky.attendance-preclass), fired
# config.scheduledRuns.preClassMinutes before each slot. If a class is about
# to start, mark-attendance.mjs --pre-class prints KEEP_AWAKE_SECONDS=<n>
# (until the slot ends) and this holds a caffeinate assertion for
# that long, so an idle Mac doesn't sleep its display and lock before the
# marking run and captures -- nothing can drive Zoom on a locked screen. If
# the screen is already locked it emails a warning instead of waiting for
# the marking run to fail. Same deployment rules as run-scheduled.sh
# (launchd runs the copy in ~/.attendance-sync); install-schedule.mjs copies
# it there.
#
# caffeinate runs in the foreground here, not detached from node: launchd
# kills whatever is left in the job's process group once the job exits.

set -uo pipefail

RUN_LOG=~/.attendance-sync/last-preclass-run.log
echo "===== $(date "+%Y-%m-%d %H:%M:%S %Z") — pre-class start =====" >> "$RUN_LOG"

out=$(node /Users/n0tv1cky/Documents/Personal/masters/projects/attendance/mark-attendance.mjs --pre-class --unattended 2>&1)
run_exit=$?
echo "$out" >> "$RUN_LOG"

secs=$(echo "$out" | sed -n 's/^KEEP_AWAKE_SECONDS=\([0-9][0-9]*\)$/\1/p' | tail -1)
if [ -n "$secs" ] && [ "$secs" -gt 0 ]; then
  echo "keeping awake for ${secs}s" >> "$RUN_LOG"
  caffeinate -dimsu -t "$secs"
fi

echo "===== $(date "+%Y-%m-%d %H:%M:%S %Z") — pre-class end (exit $run_exit) =====" >> "$RUN_LOG"
exit $run_exit
