#!/bin/bash
#
# Ставит Obj2Tiles (OpenDroneMap) — тайлер меша в 3D Tiles с LOD (децимация + нарезка).
# Качает готовый бинарник под macOS, снимает карантин Gatekeeper.
#
#   scripts/install-obj2tiles.sh
#
# Под macOS в релизах только Osx64 (Intel) — на Apple Silicon идёт через Rosetta 2.
set -euo pipefail

VER="${OBJ2TILES_VER:-v1.6.2}"
DEST="${OBJ2TILES_DIR:-$HOME/.local/opt/obj2tiles}"
URL="https://github.com/OpenDroneMap/Obj2Tiles/releases/download/${VER}/Obj2Tiles-Osx64.zip"

mkdir -p "$DEST"
tmp="$(mktemp -d)"
echo "Качаю Obj2Tiles ${VER} (Osx64)…"
curl -L --fail -o "$tmp/o2t.zip" "$URL"
unzip -o "$tmp/o2t.zip" -d "$DEST" >/dev/null
rm -rf "$tmp"
xattr -dr com.apple.quarantine "$DEST" 2>/dev/null || true

BIN="$(find "$DEST" -maxdepth 2 -type f -name 'Obj2Tiles' | head -n1)"
[ -n "$BIN" ] || { echo "не нашёл бинарник Obj2Tiles в $DEST" >&2; exit 1; }
chmod +x "$BIN"
echo "Установлено: $BIN"

# Rosetta (Osx64 — Intel-сборка)
if [ "$(uname -m)" = "arm64" ] && ! /usr/bin/pgrep -q oahd; then
    echo "ВНИМАНИЕ: нужен Rosetta 2. Поставь: softwareupdate --install-rosetta --agree-to-license"
fi
# assimp для конвертации glb→obj (вход Obj2Tiles — только OBJ)
command -v assimp >/dev/null 2>&1 && echo "assimp: $(command -v assimp)" \
    || echo "ВНИМАНИЕ: нет assimp (нужен для glb→obj). Поставь: brew install assimp"

echo
echo "Дальше: scripts/pack-tiles-lod.sh \"модель.glb\""
