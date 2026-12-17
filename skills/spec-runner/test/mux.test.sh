#!/bin/bash
# Tests scripts/mux.sh.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh" || exit 1

skill_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
mux="$skill_dir/scripts/mux.sh"

setup_stubs
[ -x "$mux" ] || fail "mux.sh is not executable"
. "$mux"

calls() { cat "$STUB_DIR/calls.log"; }
reset() {
  : > "$STUB_DIR/calls.log"
  rm -f "$STUB_DIR"/*.out "$STUB_DIR"/*.exit "$STUB_DIR/window-gone"
}

# tmux
reset; echo "@42" > "$STUB_DIR/tmux.new-window.out"
assert_eq "@42" "$(mux_open tmux demo p1-plan /w /r/launch-p1-plan.sh)" "tmux open, session exists"
assert_contains "$(calls)" "tmux has-session -t =demo" "tmux open matches the session exactly"
assert_contains "$(calls)" "tmux new-window -d -P -F \\#\\{window_id\\} -t =demo: -c /w /r/launch-p1-plan.sh" "tmux new-window call"
reset; echo 1 > "$STUB_DIR/tmux.has-session.exit"; echo "@41" > "$STUB_DIR/tmux.new-session.out"
assert_eq "@41" "$(mux_open tmux demo p1-plan /w /r/launch-p1-plan.sh)" "tmux open, session missing"
assert_contains "$(calls)" "tmux new-session -d -P -F \\#\\{window_id\\} -s demo -c /w /r/launch-p1-plan.sh" "tmux new-session call"
case "$(calls)" in *new-window*) fail "tmux open added a second window" ;; esac
# The launch file is a shell command to tmux: a path with a space stays one word.
reset; echo "@42" > "$STUB_DIR/tmux.new-window.out"
mux_open tmux demo p1-plan /w "/r dir/launch.sh" > /dev/null
assert_contains "$(calls)" '-c /w /r\\\ dir/launch.sh' "tmux open quotes the launch file for the shell"
reset; mux_open tmux demo p1-plan /w /f > /dev/null; assert_eq "1" "$?" "tmux open without an id exits 1"
reset; mux_alive @1; assert_eq "0" "$?" "tmux alive"
assert_eq "tmux list-panes -t @1" "$(calls)" "tmux alive call"
touch "$STUB_DIR/window-gone"; mux_alive @1; assert_eq "1" "$?" "tmux alive, window gone"
reset; echo "pane text" > "$STUB_DIR/tmux.capture-pane.out"
assert_eq "pane text" "$(mux_tail @1)" "tmux tail"
assert_eq "tmux capture-pane -p -t @1" "$(calls)" "tmux tail call"
# Review Focus 3: text that starts with "-" is text, not an option.
reset; mux_send @1 "-it's (b)"
assert_eq "tmux send-keys -t @1 -l -- -it\\'s\\ \\(b\\)
tmux send-keys -t @1 Enter" "$(calls)" "tmux send calls"
reset; mux_close @1; assert_eq "tmux kill-window -t @1" "$(calls)" "tmux close call"
reset; mux_end tmux demo; assert_eq "0" "$?" "tmux end exits 0"; assert_eq "" "$(calls)" "tmux end does nothing"

# Rex
new_out='{"session_id":"session:n","initial_windows":[{"window_id":"window:w","block_ids":["block:b1"]}]}'
# Review Focus 2: a label that only starts with the session's name is another session.
reset; echo '{"sessions":[{"label":"demo-orch","session_id":"session:o"}]}' > "$STUB_DIR/rex.ls.out"
echo "$new_out" > "$STUB_DIR/rex.new.out"
assert_eq "block:b1" "$(mux_open rex demo p1-plan /w /r/launch-p1-plan.sh)" "rex open, no session with that label"
assert_contains "$(calls)" "rex new demo -c /w --window p1-plan --json -- /r/launch-p1-plan.sh" "rex new call"
case "$(calls)" in *"rex window new"*) fail "rex open added a second window" ;; esac
reset; echo '{"sessions":[{"label":"demo","session_id":"session:s"},{"label":"demo","session_id":"session:t"}]}' > "$STUB_DIR/rex.ls.out"
echo '{"window_id":"window:w2","block_ids":["block:b2"]}' > "$STUB_DIR/rex.window.new.out"
assert_eq "block:b2" "$(mux_open rex demo p1-plan /w /r/launch-p1-plan.sh)" "rex open, session exists"
assert_contains "$(calls)" "rex window new -s session:s p1-plan -c /w --focus=false --json -- /r/launch-p1-plan.sh" "rex window new call uses the first match"
case "$(calls)" in *"rex new "*) fail "rex open created a second session" ;; esac
reset; echo '{"sessions":[]}' > "$STUB_DIR/rex.ls.out"; echo '{}' > "$STUB_DIR/rex.new.out"
mux_open rex demo p1-plan /w /f > /dev/null; assert_eq "1" "$?" "rex open without a block id exits 1"
# A session list that could not be read is not "no such session": no second session is made.
reset; echo 4 > "$STUB_DIR/rex.ls.exit"; echo "$new_out" > "$STUB_DIR/rex.new.out"
mux_open rex demo p1-plan /w /f > /dev/null; assert_eq "1" "$?" "rex open exits 1 when the sessions cannot be listed"
case "$(calls)" in *"rex new "*) fail "rex open created a session without knowing the existing ones" ;; esac
reset; mux_alive block:b; assert_eq "0" "$?" "rex alive"
assert_eq "rex block inspect -s block:b block:b --json" "$(calls)" "rex alive call"
# Review Focus 1: only "not found" (3) means the tab is gone.
echo 3 > "$STUB_DIR/rex.block.inspect.exit"; mux_alive block:b; assert_eq "1" "$?" "rex alive, block not found"
echo 4 > "$STUB_DIR/rex.block.inspect.exit"; mux_alive block:b; assert_eq "0" "$?" "rex alive, server unreachable"
reset; echo "pane text" > "$STUB_DIR/rex.capture.out"
assert_eq "pane text" "$(mux_tail block:b)" "rex tail"
assert_eq "rex capture -s block:b -b block:b --trim" "$(calls)" "rex tail call"
reset; mux_send block:b "-it's (b)"
assert_eq "rex send -s block:b -b block:b -- -it\\'s\\ \\(b\\)
rex send-key -s block:b -b block:b enter" "$(calls)" "rex send calls"
reset; mux_close block:b; assert_eq "rex block close -s block:b block:b" "$(calls)" "rex close call"
reset; echo '{"sessions":[{"label":"demo","session_id":"session:s"}]}' > "$STUB_DIR/rex.ls.out"
echo '{"windows":[]}' > "$STUB_DIR/rex.window.ls.out"
mux_end rex demo; assert_contains "$(calls)" "rex kill session:s" "rex end closes an empty session"
assert_contains "$(calls)" "rex window ls -s session:s --json" "rex end counts the session's windows"
reset; echo '{"sessions":[{"label":"demo","session_id":"session:s"}]}' > "$STUB_DIR/rex.ls.out"
echo '{"windows":[{"window_id":"window:w"}]}' > "$STUB_DIR/rex.window.ls.out"
mux_end rex demo; case "$(calls)" in *"rex kill"*) fail "rex end closed a session that has a window" ;; esac
# A window list that could not be read is not an empty session.
reset; echo '{"sessions":[{"label":"demo","session_id":"session:s"}]}' > "$STUB_DIR/rex.ls.out"
echo 4 > "$STUB_DIR/rex.window.ls.exit"
mux_end rex demo; case "$(calls)" in *"rex kill"*) fail "rex end closed a session whose windows it could not list" ;; esac
# Nor is an answer without a window list: only a list that was read and is empty ends the session.
reset; echo '{"sessions":[{"label":"demo","session_id":"session:s"}]}' > "$STUB_DIR/rex.ls.out"
echo '{}' > "$STUB_DIR/rex.window.ls.out"
mux_end rex demo; case "$(calls)" in *"rex kill"*) fail "rex end closed a session on an answer without a window list" ;; esac
reset; echo '{"sessions":[]}' > "$STUB_DIR/rex.ls.out"
mux_end rex demo; assert_eq "0" "$?" "rex end without a session exits 0"
case "$(calls)" in *"rex kill"*) fail "rex end killed something without a session" ;; esac

# Two first launches at once (a run with two lanes starts two steps together) make one session.
# This rex has no session until `rex new`, which takes 0.3 s, has run.
reset
cat > "$STUB_DIR/rex" <<'STUB'
#!/bin/bash
stub_dir=$(cd "$(dirname "$0")" && pwd)
echo "rex $*" >> "$stub_dir/calls.log"
case "$1 $2" in
  "ls --json")
    if [ -e "$stub_dir/session-made" ]; then
      echo '{"sessions":[{"label":"demo","session_id":"session:s"}]}'
    else
      echo '{"sessions":[]}'
    fi
    ;;
  "new demo")
    sleep 0.3
    touch "$stub_dir/session-made"
    echo '{"initial_windows":[{"block_ids":["block:b1"]}]}'
    ;;
  "window new") echo '{"block_ids":["block:b2"]}' ;;
esac
STUB
mux_open rex demo p1-plan /w /f > "$SPEC_RUNNER_TEST_TMP/open-1" &
mux_open rex demo p2-plan /w /f > "$SPEC_RUNNER_TEST_TMP/open-2" &
wait
assert_eq "1" "$(grep -c '^rex new ' "$STUB_DIR/calls.log")" "two first opens at once create one Rex session"
assert_eq "block:b1 block:b2" "$(sort "$SPEC_RUNNER_TEST_TMP/open-1" "$SPEC_RUNNER_TEST_TMP/open-2" | tr '\n' ' ' | sed 's/ $//')" \
  "two first opens at once both get a tab"
rm -f "$STUB_DIR/session-made"
cp "$STUB_DIR/.stub-template" "$STUB_DIR/rex"

# A lock left behind by a killed open delays the next one; it does not stop it.
reset; echo "@42" > "$STUB_DIR/tmux.new-window.out"
printf '#!/bin/bash\nexit 0\n' > "$STUB_DIR/sleep"
chmod +x "$STUB_DIR/sleep"
stale_lock="${TMPDIR:-/tmp}/spec-runner-mux-stale_demo.lock"
mkdir -p "$stale_lock"
assert_eq "@42" "$(mux_open tmux "stale demo" p1-plan /w /f)" "open goes on past a stale lock"
[ ! -e "$stale_lock" ] || { rmdir "$stale_lock"; fail "open left the lock behind"; }
rm -f "$STUB_DIR/sleep"
hash -r

# Unknown handles and multiplexers, and the script form.
for op in alive tail close; do
  reset; err=$("$mux" "$op" %5 2>&1); assert_eq "2" "$?" "$op with an unknown handle exits 2"
  assert_contains "$err" "%5" "$op names the handle"; assert_eq "" "$(calls)" "$op with an unknown handle calls nothing"
done
"$mux" send %5 x > /dev/null 2>&1; assert_eq "2" "$?" "send with an unknown handle exits 2"
"$mux" open screen demo p1 /w /f > /dev/null 2>&1; assert_eq "2" "$?" "open with an unknown multiplexer exits 2"
"$mux" end screen demo > /dev/null 2>&1; assert_eq "2" "$?" "end with an unknown multiplexer exits 2"
"$mux" > /dev/null 2>&1; assert_eq "2" "$?" "no operation exits 2"
"$mux" frobnicate > /dev/null 2>&1; assert_eq "2" "$?" "an unknown operation exits 2"
reset; "$mux" alive @1; assert_eq "tmux list-panes -t @1" "$(calls)" "the script form runs the function"
touch "$STUB_DIR/window-gone"; "$mux" alive @1; assert_eq "1" "$?" "the script form exits as the function does"

# The real multiplexers below run this as the step: it echoes what is typed into it.
step_file="$SPEC_RUNNER_TEST_TMP/a step.sh"
printf '#!/bin/bash\nexec cat\n' > "$step_file"
chmod +x "$step_file"
# wait_for <command…>: retries for up to 5 s.
wait_for() {
  local _
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    "$@" && return 0
    sleep 0.5
  done
  return 1
}
tail_has() { case "$(mux_tail "$1")" in *"$2"*) return 0 ;; esac; return 1; }
not_alive() { ! mux_alive "$1"; }

# Real tmux on a private server (socket in the test's temp dir): a new session holds the step and
# nothing else, and ends with its last window.
real_tmux=$(type -a -p tmux | grep -v "^$STUB_DIR/" | head -n 1)
if [ -z "$real_tmux" ]; then
  echo "SKIP real-tmux: no tmux binary outside the stubs"
else
  # -f /dev/null: the private server must not load the user's ~/.tmux.conf or its plugins.
  printf '#!/bin/bash\nunset TMUX\nexec %q -f /dev/null -S %q "$@"\n' "$real_tmux" "$SPEC_RUNNER_TEST_TMP/tmux-socket" > "$STUB_DIR/tmux"
  # tmux_fail <message>: stop the private server, then fail.
  tmux_fail() {
    tmux kill-server 2> /dev/null
    fail "$1"
  }
  # Four first launches at once: one session, four windows.
  for n in 1 2 3 4; do
    mux_open tmux mux-race "step-$n" "$SPEC_RUNNER_TEST_TMP" "$step_file" > "$SPEC_RUNNER_TEST_TMP/race-$n" &
  done
  wait
  handles=$(cat "$SPEC_RUNNER_TEST_TMP"/race-? | grep -c '^@')
  [ "$handles" = 4 ] || tmux_fail "real tmux: 4 first opens at once gave $handles windows"
  windows=$(tmux list-windows -t =mux-race | wc -l | tr -d ' ')
  [ "$windows" = 4 ] || tmux_fail "real tmux: 4 first opens at once left $windows windows"
  tmux kill-session -t =mux-race

  first=$(mux_open tmux mux-test step-1 "$SPEC_RUNNER_TEST_TMP" "$step_file")
  case "$first" in @*) ;; *) tmux_fail "real tmux: first open gave [$first]" ;; esac
  windows=$(tmux list-windows -t =mux-test | wc -l | tr -d ' ')
  [ "$windows" = 1 ] || tmux_fail "real tmux: a new session has $windows windows"
  second=$(mux_open tmux mux-test step-2 "$SPEC_RUNNER_TEST_TMP" "$step_file")
  case "$second" in @*) ;; *) tmux_fail "real tmux: second open gave [$second]" ;; esac
  windows=$(tmux list-windows -t =mux-test | wc -l | tr -d ' ')
  [ "$windows" = 2 ] || tmux_fail "real tmux: two steps made $windows windows"
  mux_send "$first" "-it's (b)" 2> /dev/null
  wait_for tail_has "$first" "-it's (b)" || tmux_fail "real tmux: sent text is not in the window: [$(mux_tail "$first")]"
  mux_close "$first"
  wait_for not_alive "$first" || tmux_fail "real tmux: a closed window is still alive"
  mux_alive "$second" || tmux_fail "real tmux: closing one window closed the other"
  mux_close "$second"
  if tmux has-session -t =mux-test 2> /dev/null; then tmux_fail "real tmux: the session outlived its last window"; fi
  tmux kill-server 2> /dev/null
fi

# Real Rex, on request only: it uses the live server, where the user's own sessions are.
real_rex=$(type -a -p rex | grep -v "^$STUB_DIR/" | head -n 1)
if [ "${SPEC_RUNNER_TEST_REX:-}" != 1 ] || [ -z "$real_rex" ]; then
  echo "SKIP real-rex: set SPEC_RUNNER_TEST_REX=1 to run against the live Rex server"
else
  rm -f "$STUB_DIR/rex"
  hash -r # bash remembers the stub's path
  label="spec-runner-test-$$"
  session_ids() {
    rex ls --json | jq -r --arg l "$label" '.sessions[] | select(.label == $l) | .session_id'
  }
  # real_fail <message>: remove the test's sessions, then fail.
  real_fail() {
    local id
    for id in $(session_ids); do rex kill "$id" > /dev/null 2>&1; done
    fail "$1"
  }
  first=$(mux_open rex "$label" step-1 "$SPEC_RUNNER_TEST_TMP" "$step_file")
  second=$(mux_open rex "$label" step-2 "$SPEC_RUNNER_TEST_TMP" "$step_file")
  case "$first" in block:*) ;; *) real_fail "real rex: first open gave [$first]" ;; esac
  case "$second" in block:*) ;; *) real_fail "real rex: second open gave [$second]" ;; esac
  [ "$first" != "$second" ] || real_fail "real rex: both opens gave $first"
  sid=$(session_ids)
  [ "$(echo "$sid" | wc -l | tr -d ' ')" = 1 ] || real_fail "real rex: expected one session, got [$sid]"
  windows=$(rex window ls -s "$sid" --json | jq '.windows | length')
  [ "$windows" = 2 ] || real_fail "real rex: two steps made $windows tabs"
  mux_alive "$first" && mux_alive "$second" || real_fail "real rex: an open tab is not alive"
  mux_send "$first" "-it's (b)"
  wait_for tail_has "$first" "-it's (b)" || real_fail "real rex: sent text is not in the tab: [$(mux_tail "$first")]"
  mux_close "$first"
  wait_for not_alive "$first" || real_fail "real rex: a closed tab is still alive"
  mux_alive "$second" || real_fail "real rex: closing one tab closed the other"
  mux_end rex "$label"
  [ -n "$(session_ids)" ] || real_fail "real rex: end removed a session that has a tab"
  mux_close "$second"
  wait_for not_alive "$second" || real_fail "real rex: the second tab is still alive"
  mux_end rex "$label"
  [ -z "$(session_ids)" ] || real_fail "real rex: end left the empty session"
fi

echo "ok"
