#!/usr/bin/env bash
# Native Ubuntu/X11 + Firefox + Fcitx5 (GTK frontend, Mozc) regression for Issue #5501.
# Prerequisites: scripts/poc/native-ime/setup.sh (Firefox, Fcitx5, Mozc, Selenium) and the
# application under test serving http://127.0.0.1:7090 from this checkout.
set -euo pipefail
ROOT=$(git rev-parse --show-toplevel)
HERE="$ROOT/scripts/native-ime-regression/ubuntu"
export IME_ARTIFACTS=${IME_ARTIFACTS:-$ROOT/job_logs/native-ime-regression/ubuntu}
mkdir -p "$IME_ARTIFACTS"
if [[ ${IME_CONTAINER_CHROME:-0} == 1 && $(id -u) == 0 ]]; then
  # Keep checkout and application setup ownership with the Actions runner.
  # Mozc requires an unprivileged session, which owns only its output directory.
  chown native-ime "$IME_ARTIFACTS"
  exec runuser -u native-ime -- env GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory \
    GIT_CONFIG_VALUE_0="$ROOT" bash "$0" "$@"
fi
# A failed browser or session launch must not leave a passing previous run.
case "${1:-}" in
  --prediction) rm -f "$IME_ARTIFACTS/prediction.json" ;;
  --check-selection) rm -f "$IME_ARTIFACTS/selection-preflight.json" ;;
  --check-chrome) rm -f "$IME_ARTIFACTS/chrome-preflight.json" ;;
esac
if [[ ${IME_DBUS_SESSION:-0} != 1 ]]; then
  exec dbus-run-session -- env IME_DBUS_SESSION=1 bash "$0" "$@"
fi
exec > >(tee "$IME_ARTIFACTS/session.log") 2>&1
export DISPLAY=:97 XDG_SESSION_TYPE=x11 GDK_BACKEND=x11 MOZ_ENABLE_WAYLAND=0
export GTK_IM_MODULE=fcitx XMODIFIERS=@im=fcitx QT_IM_MODULE=fcitx
# Mozc's IPC socket path must stay short, so the isolated profile lives under /tmp.
WORK=$(mktemp -d /tmp/native-ime.XXXXXX)
export IME_RUNTIME_DIR=${IME_RUNTIME_DIR:-$ROOT/work/native-ime}
export IME_GECKODRIVER="$IME_RUNTIME_DIR/geckodriver"
if [[ ${IME_CONTAINER_CHROME:-0} == 1 ]]; then
  # Isolate browser state and Mozc learning between desktop sessions.
  export HOME="$WORK/home"
  mkdir -p "$HOME"
fi
export XDG_CONFIG_HOME="$WORK/config" XDG_CACHE_HOME="$WORK/cache" XDG_RUNTIME_DIR="$WORK/runtime"
mkdir -p "$XDG_CONFIG_HOME/fcitx5/conf" "$XDG_CACHE_HOME" "$XDG_RUNTIME_DIR"
chmod 700 "$XDG_RUNTIME_DIR"
bash "$HERE/build-observer.sh" "$WORK/observer"
export FCITX_ADDON_DIRS="$WORK/observer/lib:$(pkg-config --variable=libdir Fcitx5Core)/fcitx5"
export XDG_DATA_DIRS="$WORK/observer/share:${XDG_DATA_DIRS:-/usr/local/share:/usr/share}"
export IME_SELECTION_FILE="$IME_ARTIFACTS/native-selection.json"
rm -f "$IME_SELECTION_FILE"
# The reported configuration: Mozc through the GTK frontend with inline preedit enabled.
cat > "$XDG_CONFIG_HOME/fcitx5/profile" <<'EOF'
[Groups/0]
Name=Default
Default Layout=us
DefaultIM=mozc
[Groups/0/Items/0]
Name=keyboard-us
Layout=
[Groups/0/Items/1]
Name=mozc
Layout=
[GroupOrder]
0=Default
EOF
cat > "$XDG_CONFIG_HOME/fcitx5/config" <<'EOF'
[Behavior]
ActiveByDefault=False
PreeditEnabledByDefault=True
EOF
cat > "$XDG_CONFIG_HOME/fcitx5/conf/classicui.conf" <<'EOF'
Vertical Candidate List=True
Font="Noto Sans CJK JP 16"
PreferTextIcon=False
EOF
cp "$XDG_CONFIG_HOME/fcitx5/profile" "$XDG_CONFIG_HOME/fcitx5/config" "$IME_ARTIFACTS/" 2>/dev/null || true
pids=()
cleanup() {
  status=$?
  set +e
  fcitx5-diagnose > "$IME_ARTIFACTS/fcitx5-diagnose.txt" 2>&1
  xwininfo -root -tree > "$IME_ARTIFACTS/final-window-tree.txt" 2>&1
  for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null; done
  # Fcitx5 starts mozc_server on demand; stop it before removing the profile it writes to.
  for pid in $(pgrep -u "$(id -u)" -x mozc_server); do
    if grep -zFxq "XDG_CONFIG_HOME=$XDG_CONFIG_HOME" "/proc/$pid/environ" 2>/dev/null; then
      kill "$pid" 2>/dev/null
    fi
  done
  sleep .5
  rm -rf "$WORK" 2>/dev/null
  exit "$status"
}
trap cleanup EXIT
# A tall desktop keeps room for the 424px native list below every item the runs create, so
# desktop-edge relocation of the panel cannot occur; the Firefox window geometry is fixed.
Xvfb "$DISPLAY" -screen 0 1600x1600x24 -dpi 96 -nolisten tcp > "$IME_ARTIFACTS/xvfb.log" 2>&1 &
pids+=("$!")
for attempt in {1..50}; do
  if xdpyinfo > "$IME_ARTIFACTS/xdpyinfo.txt" 2>&1; then break; fi
  sleep .1
done
xdpyinfo >/dev/null
openbox > "$IME_ARTIFACTS/openbox.log" 2>&1 &
pids+=("$!")
fcitx5 --disable=ibusfrontend,xim --enable=classicui,nativeimeselection --verbose=key_trace=5 > "$IME_ARTIFACTS/fcitx5.log" 2>&1 &
export IME_FCITX_PID=$!
pids+=("$IME_FCITX_PID")
for attempt in {1..50}; do
  if gdbus call --session --dest org.freedesktop.DBus --object-path /org/freedesktop/DBus \
      --method org.freedesktop.DBus.NameHasOwner org.fcitx.Fcitx5 | grep -q true; then break; fi
  kill -0 "$IME_FCITX_PID"
  sleep .1
done
owner_pid=$(gdbus call --session --dest org.freedesktop.DBus --object-path /org/freedesktop/DBus \
  --method org.freedesktop.DBus.GetConnectionUnixProcessID org.fcitx.Fcitx5 | sed -E 's/.*uint32 ([0-9]+).*/\1/')
[[ "$owner_pid" == "$IME_FCITX_PID" ]]
dbus-monitor --session "interface='org.fcitx.Fcitx.InputContext1'" > "$IME_ARTIFACTS/dbus-input.log" 2>&1 &
pids+=("$!")
{
  "${IME_FIREFOX_BINARY:-firefox}" --version
  fcitx5 --version
  dpkg-query -W firefox fcitx5 fcitx5-frontend-gtk3 fcitx5-mozc mozc-server xvfb openbox 2>/dev/null
  echo "display: 1600x1600x24 @ 96 DPI, Firefox layout.css.devPixelsPerPx=1.0"
} > "$IME_ARTIFACTS/versions.txt" 2>&1
python3 -m http.server 8765 --bind 127.0.0.1 --directory "$HERE" > "$IME_ARTIFACTS/reference-server.log" 2>&1 &
pids+=("$!")
if [[ ${1:-} == --prediction ]]; then
  "$IME_RUNTIME_DIR/venv/bin/python" "$HERE/prediction.py" "$2"
elif [[ ${1:-} == --check-selection ]]; then
  "$IME_RUNTIME_DIR/venv/bin/python" "$HERE/check-selection.py"
elif [[ ${1:-} == --check-chrome ]]; then
  "$IME_RUNTIME_DIR/venv/bin/python" "$HERE/prediction.py" --check-chrome
else
  "$IME_RUNTIME_DIR/venv/bin/python" "$HERE/regression.py"
fi
