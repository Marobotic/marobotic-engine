#!/usr/bin/env bash
# Builds Letterbox for Linux and installs it for this user: ~/.local/opt/Letterbox/letterbox, a menu
# entry and the icon. Re-run it to update; account data in ~/.local/share/dev.marobotic.letterbox stays.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
opt="$HOME/.local/opt/Letterbox"
apps="$HOME/.local/share/applications"
icons="$HOME/.local/share/icons/hicolor"

node "$here/build.mjs"
(cd "$here/src-tauri" && cargo build --release --features custom-protocol)

pkill -x letterbox 2>/dev/null && sleep 1 || true
install -Dm755 "$here/src-tauri/target/release/letterbox" "$opt/letterbox"
install -Dm644 "$here/src-tauri/icons/32x32.png" "$icons/32x32/apps/dev.marobotic.letterbox.png"
install -Dm644 "$here/src-tauri/icons/128x128.png" "$icons/128x128/apps/dev.marobotic.letterbox.png"
install -Dm644 "$here/src-tauri/icons/128x128@2x.png" "$icons/256x256/apps/dev.marobotic.letterbox.png"

# libwebkit-vblank.so is this PC's WebKitGTK frame-pacing shim; leave it out where it isn't installed.
pre=""
[ -f "$HOME/.local/lib/libwebkit-vblank.so" ] && pre="env LD_PRELOAD=$HOME/.local/lib/libwebkit-vblank.so "
mkdir -p "$apps"
cat > "$apps/dev.marobotic.letterbox.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Letterbox
Comment=Your mail, on every device
Exec=${pre}"$opt/letterbox" %U
Icon=dev.marobotic.letterbox
Terminal=false
Categories=Network;Email;
StartupWMClass=letterbox
EOF
update-desktop-database "$apps" 2>/dev/null || true
echo "installed $opt/letterbox"
