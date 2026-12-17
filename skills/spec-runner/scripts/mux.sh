#!/bin/bash
# The terminal-multiplexer calls on a step's window, for tmux and Rex.
# Usage:
#   mux.sh open <mux> <session> <step> <cwd> <file>   runs <file> in a new window, prints its handle
#   mux.sh alive <handle>                             exit 0 while the window exists, 1 once it is gone
#   mux.sh tail <handle>                              prints the window's text
#   mux.sh send <handle> <text>                       types <text>, then presses Enter
#   mux.sh close <handle>                             closes the window
#   mux.sh end <mux> <session>                        closes a Rex session that has no window left
# <mux> is tmux or rex. <session> is the tmux session's name or the Rex session's label.
# A handle is what open printed: a tmux window id (@12) or a Rex block id (block:<uuid>). Its
# prefix picks the multiplexer, so only open and end take <mux>.
# Exit codes: 1 open got no window, 2 usage error, unknown <mux> or unknown handle.
# Sourced, it only defines the functions mux_open, mux_alive, mux_tail, mux_send, mux_close, mux_end.

# mux_kind <handle>: prints tmux or rex.
mux_kind() {
  case "$1" in
    @*) echo tmux ;;
    block:*) echo rex ;;
    *)
      echo "mux.sh: unknown window handle '$1'" >&2
      return 2
      ;;
  esac
}

# mux_rex_session <label>: prints the id of the first Rex session with exactly that label, or
# nothing. Exit 1 when the sessions cannot be listed.
mux_rex_session() {
  local listing
  listing=$(rex ls --json 2> /dev/null) || return 1
  printf '%s' "$listing" \
    | jq -r --arg l "$1" 'first(.sessions[] | select(.label == $l) | .session_id) // empty' 2> /dev/null
}

# mux_open_now: mux_open without its lock.
# A new session starts with the step as its only window: an idle first window would stay unused,
# and under tmux it would keep the session alive after the run.
mux_open_now() {
  local mux=$1 session=$2 step=$3 cwd=$4 file=$5 handle id
  case "$mux" in
    tmux)
      # "=" makes tmux match the session name exactly; a bare name also matches by prefix.
      # tmux runs the last argument through a shell, hence %q.
      if tmux has-session -t "=$session" > /dev/null 2>&1; then
        handle=$(tmux new-window -d -P -F '#{window_id}' -t "=$session:" -c "$cwd" "$(printf '%q' "$file")" 2> /dev/null)
      else
        handle=$(tmux new-session -d -P -F '#{window_id}' -s "$session" -c "$cwd" "$(printf '%q' "$file")" 2> /dev/null)
      fi
      ;;
    rex)
      id=$(mux_rex_session "$session") || return 1
      if [ -n "$id" ]; then
        handle=$(rex window new -s "$id" "$step" -c "$cwd" --focus=false --json -- "$file" 2> /dev/null \
          | jq -r '.block_ids[0] // empty' 2> /dev/null)
      else
        handle=$(rex new "$session" -c "$cwd" --window "$step" --json -- "$file" 2> /dev/null \
          | jq -r '.initial_windows[0].block_ids[0] // empty' 2> /dev/null)
      fi
      ;;
    *)
      echo "mux.sh: mux must be tmux or rex, got '$mux'" >&2
      return 2
      ;;
  esac
  [ -n "$handle" ] || return 1
  echo "$handle"
}

# One open at a time per session. A run with two lanes launches two steps at once: without the
# lock both find no session and both create one. A lock left by a killed open is ignored after 30 s.
mux_open() {
  local lock tries=0 handle rc
  lock="${TMPDIR:-/tmp}/spec-runner-mux-$(printf '%s' "$2" | tr -c 'A-Za-z0-9._-' '_').lock"
  until mkdir "$lock" 2> /dev/null || [ "$tries" -ge 300 ]; do
    tries=$((tries + 1))
    sleep 0.1
  done
  handle=$(mux_open_now "$@")
  rc=$?
  rmdir "$lock" 2> /dev/null
  [ "$rc" -eq 0 ] || return "$rc"
  echo "$handle"
}

mux_alive() {
  local kind
  kind=$(mux_kind "$1") || return 2
  if [ "$kind" = tmux ]; then
    # list-panes fails for a missing window; display-message -p does not (tmux 3.6a).
    tmux list-panes -t "$1" > /dev/null 2>&1
  else
    # Exit 3 is "not found". Any other failure (4: server unreachable) says nothing about the tab.
    rex block inspect -s "$1" "$1" --json > /dev/null 2>&1
    [ "$?" -ne 3 ]
  fi
}

mux_tail() {
  local kind
  kind=$(mux_kind "$1") || return 2
  if [ "$kind" = tmux ]; then
    tmux capture-pane -p -t "$1" 2> /dev/null
  else
    rex capture -s "$1" -b "$1" --trim 2> /dev/null
  fi
}

mux_send() {
  local kind
  kind=$(mux_kind "$1") || return 2
  if [ "$kind" = tmux ]; then
    # "--", here and below: text that starts with "-" is text, not an option.
    tmux send-keys -t "$1" -l -- "$2" > /dev/null && tmux send-keys -t "$1" Enter > /dev/null
  else
    # `rex send --submit` does not exist in Rex 1.0.1.
    rex send -s "$1" -b "$1" -- "$2" > /dev/null && rex send-key -s "$1" -b "$1" enter > /dev/null
  fi
}

mux_close() {
  local kind
  kind=$(mux_kind "$1") || return 2
  if [ "$kind" = tmux ]; then
    tmux kill-window -t "$1" > /dev/null
  else
    rex block close -s "$1" "$1" > /dev/null
  fi
}

# tmux ends a session with its last window. A Rex session stays, empty, so a finished run closes it.
mux_end() {
  local id listing count
  case "$1" in
    tmux) return 0 ;;
    rex)
      id=$(mux_rex_session "$2") || return 1
      [ -n "$id" ] || return 0
      # Only a window list that was read and is empty: a failed call or another answer is not "empty".
      listing=$(rex window ls -s "$id" --json 2> /dev/null) || return 1
      count=$(printf '%s' "$listing" \
        | jq 'if (.windows | type) == "array" then .windows | length else empty end' 2> /dev/null)
      if [ "$count" = 0 ]; then
        rex kill "$id" > /dev/null
      fi
      ;;
    *)
      echo "mux.sh: mux must be tmux or rex, got '$1'" >&2
      return 2
      ;;
  esac
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  mux_usage() {
    echo "usage: mux.sh open <mux> <session> <step> <cwd> <file> | alive <handle> | tail <handle> |" >&2
    echo "       send <handle> <text> | close <handle> | end <mux> <session>" >&2
    exit 2
  }
  op=${1-}
  [ "$#" -gt 0 ] && shift
  case "$op" in
    open) [ "$#" -eq 5 ] || mux_usage ;;
    send | end) [ "$#" -eq 2 ] || mux_usage ;;
    alive | tail | close) [ "$#" -eq 1 ] || mux_usage ;;
    *) mux_usage ;;
  esac
  "mux_$op" "$@"
  exit
fi
