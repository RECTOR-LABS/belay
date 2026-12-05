#!/bin/bash
# Oracle pusher control — stop | resume | status (Task 13, G-7 instrument).
#
# Writes the control file the pusher polls ({state, last_published_slot, pid, …})
# so Task 14's gate script can freeze publish slots (G-7 stopped leg) and
# unfreeze them (resumed leg), and Plan 2 can read oracle health. The control
# file lives outside the repo: PUSHER_CONTROL_FILE, default
# ~/.local/share/belay-fork/pusher-control.json — the same default pusher.ts uses.
set -euo pipefail

CONTROL_FILE="${PUSHER_CONTROL_FILE:-$HOME/.local/share/belay-fork/pusher-control.json}"

read_field() {
  node -e '
    const fs = require("fs");
    let c = {};
    try { c = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch {}
    console.log(c[process.argv[2]] ?? "");
  ' "$CONTROL_FILE" "$1"
}

write_state() {
  node -e '
    const fs = require("fs");
    const file = process.argv[1], state = process.argv[2];
    let c = {};
    try { c = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
    c.state = state;
    c.state_changed_at = new Date().toISOString();
    const tmp = file + "." + process.pid + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(c, null, 2));
    fs.renameSync(tmp, file);
  ' "$CONTROL_FILE" "$1"
}

pid_alive() {
  local pid
  pid="$(read_field pid)"
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null
}

case "${1:-}" in
  stop)
    write_state stopped
    echo "pusher stopped (control $CONTROL_FILE)"
    ;;
  resume)
    write_state running
    echo "pusher resumed (control $CONTROL_FILE)"
    ;;
  status)
    state="$(read_field state)"
    slot="$(read_field last_published_slot)"
    if pid_alive; then pid_state="alive (pid $(read_field pid))"; else pid_state="not running"; fi
    echo "state: ${state:-unset}"
    echo "pid: $pid_state"
    echo "last_published_slot: ${slot:-none}"
    if [ -n "$slot" ]; then echo "last_publish_at: $(read_field last_publish_at)"; fi
    ;;
  *)
    echo "usage: control.sh stop | resume | status" >&2
    exit 2
    ;;
esac
