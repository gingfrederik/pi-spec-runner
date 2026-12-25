#!/bin/bash
# The command of an orchestrator's tab in Rex: rex-tab.sh <launch file>, both as absolute paths.
# It tells Rex to run this command again in this tab after a restart (the program-resume protocol, OSC 7577),
# and runs the launch file. The rule in the owner's Rex configuration names this file: do not move or rename it.
[ $# -eq 1 ] || { echo "usage: rex-tab.sh <launch file of an orchestrator>" >&2; exit 2; }
launch=$1
case $launch in
  /*/orchestrator/launch.sh) ;;
  *) echo "rex-tab.sh: $launch is not the launch file of an orchestrator" >&2; exit 1 ;;
esac
[ -f "$launch" ] || { echo "rex-tab.sh: there is no $launch: the run's folder was removed" >&2; exit 1; }

# Not in the environment of the launch file: with the token its pi would register itself, as a bare pi.
unset token # a variable of this name that the tab has would stay exported, with the token as its value
token=$OSC7577_TOKEN
unset OSC7577_TOKEN
if command -v shasum > /dev/null 2>&1; then sha() { shasum -a 256; }
elif command -v sha256sum > /dev/null 2>&1; then sha() { sha256sum; }
else token=
fi
( : > /dev/tty ) 2> /dev/null || token=

b64() { printf '%s' "$1" | base64 | tr -d '\n'; } # GNU base64 breaks its lines
# report <what follows pid and time>: to the terminal, and nowhere else.
report() {
  [ -n "$token" ] || return 0
  local body mac
  body="pid=$$:time=$(date +%s):$1"
  mac=$(printf '%s:%s' "$body" "$token" | sha | cut -c1-64) # printf is a builtin: no command line shows the token
  { printf '\033]7577;%s:mac=%s\033\\' "$body" "$mac" > /dev/tty; } 2> /dev/null
}

report "argv=$(b64 "$0"),$(b64 "$launch"):cwd=$(b64 "$PWD")"
# Ctrl-C while the launch file waits ends the launch file, and this script goes on to clear the command.
# Not '': the launch file would inherit that, and Ctrl-C would end nothing.
trap : INT
"$launch" # not exec: the pid of the report has to stay this script's
code=$?
# From here on Ctrl-C does nothing: it would end date or shasum, and Rex refuses a clear=1 without them.
trap '' INT
# 129, 137, 143: SIGHUP, SIGKILL or SIGTERM ended it, as when the terminal goes away. Then the tab is to come back.
case $code in 129 | 137 | 143) ;; *) report clear=1 ;; esac
exit "$code"
