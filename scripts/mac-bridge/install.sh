#!/bin/sh
set -eu

SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
SOURCE="$SCRIPT_DIR/omp-mac-bridge.swift"
APP="$HOME/Applications/OMP Mac Bridge.app"
CONTENTS="$APP/Contents"
BUNDLE_ID=dev.arthur.omp.macbridge

if [ "$(uname -s)" != Darwin ]; then
  echo "install-mac-bridge: run this on macOS" >&2
  exit 1
fi
if ! command -v swiftc >/dev/null 2>&1; then
  echo "install-mac-bridge: Swift compiler (swiftc) is required; install Xcode Command Line Tools" >&2
  exit 1
fi
if [ -L "$APP" ]; then
  echo "install-mac-bridge: refusing to replace symlink at $APP" >&2
  exit 1
fi
if [ -e "$APP" ]; then
  if [ ! -d "$APP" ] || [ ! -f "$CONTENTS/Info.plist" ] ||
     [ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$CONTENTS/Info.plist" 2>/dev/null || true)" != "$BUNDLE_ID" ]; then
    echo "install-mac-bridge: refusing to replace unrelated app at $APP" >&2
    exit 1
  fi
fi

mkdir -p "$HOME/Applications"
STAGE=$(mktemp -d "$HOME/Applications/.omp-mac-bridge.XXXXXX")
BACKUP="$HOME/Applications/.omp-mac-bridge.previous.$$"
cleanup() {
  rm -rf "$STAGE"
  if [ -d "$BACKUP" ] && [ ! -e "$APP" ]; then mv "$BACKUP" "$APP"; fi
}
trap cleanup EXIT HUP INT TERM
mkdir -p "$STAGE/OMP Mac Bridge.app/Contents/MacOS"
/usr/bin/swiftc -O "$SOURCE" -o "$STAGE/OMP Mac Bridge.app/Contents/MacOS/omp-mac-bridge"
cat > "$STAGE/OMP Mac Bridge.app/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>omp-mac-bridge</string>
<key>CFBundleIdentifier</key><string>dev.arthur.omp.macbridge</string>
<key>CFBundleName</key><string>OMP Mac Bridge</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>LSUIElement</key><true/>
</dict></plist>
PLIST
chmod 755 "$STAGE/OMP Mac Bridge.app/Contents/MacOS/omp-mac-bridge"
if [ -e "$APP" ]; then mv "$APP" "$BACKUP"; fi
if ! mv "$STAGE/OMP Mac Bridge.app" "$APP"; then
  echo "install-mac-bridge: failed installing app; previous app will be restored" >&2
  exit 1
fi
rm -rf "$BACKUP"
echo "Installed $APP"
echo "Launch explicitly in background with: open -g \"$APP\""
echo "OMP is resolved at launch from the OMP Nix profile, ~/.nix-profile, or /run/current-system/sw/bin"
echo "Socket: $HOME/.omp-computer/satellite.sock"
