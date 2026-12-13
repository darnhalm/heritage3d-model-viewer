#!/bin/bash
#
# Пересборка тяжёлого GLB в 3D Tiles-архив (.3tz), который вьюер открывает потоково:
# грубый уровень показывается сразу, не дожидаясь полной загрузки (в отличие от GLB,
# где индикатор висит на 98% всё время распаковки текстуры — см. pack-model.sh).
#
#   scripts/pack-tiles.sh "путь/к/модели.glb" ["путь/к/результату.3tz"]
#
# Результат по умолчанию кладётся РЯДОМ с исходником: <имя>.3tz
#
# При запуске в терминале скрипт спрашивает две опции (если они не заданы через env):
#   • KTX2/Basis — сжатые текстуры (меньше файл и видеопамять);
#   • Draco      — сжатая геометрия вместо meshopt.
#
# Конвейер:
#   1. resize   — ограничивает сторону текстуры (MAX_TEXTURE, по умолчанию 4096);
#   2. текстуры — KTX2/Basis (etc1s), либо WebP, либо без изменений;
#   3. геометрия— meshopt либо Draco;
#   4. tileset  — 3d-tiles-tools createTilesetJson: один корневой тайл с этим GLB;
#   5. архив    — 3d-tiles-tools convert: <имя>.3tz рядом с исходником.
#
# Вьюер понимает всё из коробки: KHR_texture_basisu (KTX2), EXT_meshopt_compression,
# KHR_draco_mesh_compression (декодер в static/lib/draco) и контейнер .3tz.
#
# Требуется:
#   gltf-transform  →  npm i -g @gltf-transform/cli   (иначе берётся через npx)
#   3d-tiles-tools  →  ставится через npx автоматически
#   toktx           →  KTX-Software: github.com/KhronosGroup/KTX-Software/releases   (нужен только для KTX2; без него откат на WebP)
#
# Переменные окружения (все необязательные; если заданы — вопрос в терминале не задаётся):
#   TEXTURE_MODE=etc1s      etc1s | uastc | webp | none   (etc1s/uastc = KTX2)
#   GEOMETRY_MODE=meshopt   meshopt | draco | none
#   MAX_TEXTURE=4096        сторона текстуры после resize (0 — не трогать)
#   TILES_TOOLS_VER=0.5.4   версия пакета 3d-tiles-tools
#   GLTF_CLI_VER=4.5.1      версия @gltf-transform/cli при запуске через npx
#   FORCE=1                 перезаписать существующий .3tz без вопроса
#   KEEP_TEMP=1             не удалять рабочий каталог
set -euo pipefail

SRC="${1:-}"
if [[ -z "$SRC" ]]; then
    printf 'Использование: %s <модель.glb> [результат.3tz]\n' "$0" >&2
    exit 2
fi
[[ -f "$SRC" ]] || { printf 'Файл не найден: %s\n' "$SRC" >&2; exit 2; }

case "$(printf '%s' "${SRC##*.}" | tr '[:upper:]' '[:lower:]')" in
    glb|gltf) ;;
    *) printf 'Нужен .glb или .gltf, а не .%s\n' "${SRC##*.}" >&2; exit 2 ;;
esac

DST="${2:-${SRC%.*}.3tz}"
MAX_TEXTURE="${MAX_TEXTURE:-4096}"
TILES_TOOLS_VER="${TILES_TOOLS_VER:-0.5.4}"
GLTF_CLI_VER="${GLTF_CLI_VER:-4.5.1}"
LOG="${HOME}/Library/Logs/heritage3d-pack-tiles.log"

# ---------------------------------------------- опции: env > вопрос в терминале > дефолт
# ${VAR+x} непустое только если VAR уже задана (через env) — тогда вопрос не задаём.
if [ -z "${TEXTURE_MODE+x}" ]; then
    TEXTURE_MODE=etc1s
    if [ -t 0 ]; then
        printf 'Сжимать текстуры в KTX2/Basis? [Y/n] '
        read -r a || a=""
        case "$a" in [Nn]*) TEXTURE_MODE=none ;; esac
    fi
fi
if [ -z "${GEOMETRY_MODE+x}" ]; then
    GEOMETRY_MODE=meshopt
    if [ -t 0 ]; then
        printf 'Геометрия через Draco (иначе meshopt)? [y/N] '
        read -r a || a=""
        case "$a" in [Yy]*) GEOMETRY_MODE=draco ;; esac
    fi
fi

# ------------------------------------------------------------------------- инструменты
if command -v gltf-transform >/dev/null 2>&1; then
    GT=(gltf-transform)
elif command -v npx >/dev/null 2>&1; then
    GT=(npx --yes "@gltf-transform/cli@${GLTF_CLI_VER}")
else
    printf 'Нет gltf-transform и нет npx (нужен Node.js). Поставьте: npm i -g @gltf-transform/cli\n' >&2
    exit 1
fi
command -v npx >/dev/null 2>&1 || { printf 'Нужен Node.js (npx) для 3d-tiles-tools.\n' >&2; exit 1; }
TT=(npx --yes "3d-tiles-tools@${TILES_TOOLS_VER}")

# KTX2 кодирует toktx из KTX-Software; без него — откат на WebP.
if [[ "$TEXTURE_MODE" == "etc1s" || "$TEXTURE_MODE" == "uastc" ]] && ! command -v toktx >/dev/null 2>&1; then
    printf 'Нет toktx (KTX-Software: github.com/KhronosGroup/KTX-Software/releases) — текстуры пойдут в WebP вместо KTX2.\n' >&2
    TEXTURE_MODE=webp
fi

if [[ -e "$DST" && "${FORCE:-0}" != 1 ]]; then
    printf 'Уже существует: %s — перезапись только с FORCE=1\n' "$DST" >&2
    exit 1
fi

human() { awk -v b="$1" 'BEGIN { printf "%.1f МБ", b / 1048576 }'; }
size_of() { wc -c < "$1" | tr -d ' '; }

# Работаем на том же диске, где исходник; каталог скрытый, рядом; удаляем в конце.
SRC_DIR="$(cd "$(dirname "$SRC")" && pwd)"
WORK="$(mktemp -d "${SRC_DIR}/.packtiles.XXXXXX")"
CONTENT="$WORK/content"
mkdir -p "$CONTENT"
STAGE="$WORK/stage.glb"

# ------------------------------------------------------------------------- лог и бар
mkdir -p "$(dirname "$LOG")"
exec 3>&1                                    # fd 3 — терминал (для бара и сообщений)
exec >>"$LOG" 2>&1                           # подробный вывод инструментов — в лог
echo "=== $(date '+%F %T') pack-tiles '$SRC' (tex=$TEXTURE_MODE geo=$GEOMETRY_MODE) ==="

TTY=0
[ -t 3 ] && TTY=1

say() { echo "$1"; [ "$TTY" = 1 ] && printf '\r\033[K' >&3; echo "$1" >&3; }

FAILED=0
fail() { FAILED=1; say "ОШИБКА: $1"; exit 1; }
trap 'fail "прервано на строке $LINENO — подробности в $LOG"' ERR

cleanup() {
    local status=$?
    if [ "$status" != 0 ] && [ "$FAILED" = 0 ]; then
        say "ОШИБКА: прервано (код ${status}) — подробности в $LOG"
    fi
    if [ "${KEEP_TEMP:-0}" = 1 ]; then
        [ -d "$WORK" ] && say "рабочий каталог оставлен: $WORK"
    else
        rm -rf "$WORK" 2>/dev/null || true
    fi
    return 0
}
trap cleanup EXIT

BAR_WIDTH=28
draw_bar() {
    [ "$TTY" = 1 ] || return 0
    local pct=$1 label=$2 note=${3:-} filled empty bar=''
    [ "$pct" -gt 100 ] && pct=100
    filled=$((pct * BAR_WIDTH / 100))
    empty=$((BAR_WIDTH - filled))
    [ "$filled" -gt 0 ] && bar=$(printf '█%.0s' $(seq 1 "$filled"))
    [ "$empty" -gt 0 ] && bar="${bar}$(printf '░%.0s' $(seq 1 "$empty"))"
    printf '\r\033[K%-24s %s %3d%%  %s' "$label" "$bar" "$pct" "$note" >&3
}
fmt_time() { printf '%d:%02d' $(( $1 / 60 )) $(( $1 % 60 )); }

# $1 завершено этапов, $2 всего этапов, $3 подпись, далее команда
run_phase() {
    local done_phases=$1 total_phases=$2 label=$3; shift 3
    local base=$((done_phases * 100 / total_phases))
    local next=$(((done_phases + 1) * 100 / total_phases))
    local spin=(⠋ ⠙ ⠹ ⠸ ⠼ ⠴ ⠦ ⠧ ⠇ ⠏) start=$SECONDS i=0
    "$@" &
    local pid=$!
    while kill -0 "$pid" 2>/dev/null; do
        i=$(((i + 1) % 10))
        draw_bar "$base" "$label" "${spin[$i]} $(fmt_time $((SECONDS - start)))"
        sleep 0.2
    done
    wait "$pid" || fail "$label — см. $LOG"
    draw_bar "$next" "$label" "готово за $(fmt_time $((SECONDS - start)))"
    [ "$TTY" = 1 ] && printf '\n' >&3
    return 0
}

# --------------------------------------------------------------------- число этапов
PHASES=2                                      # createTilesetJson + convert
[ "$MAX_TEXTURE" != 0 ] && PHASES=$((PHASES + 1))
[ "$TEXTURE_MODE" != none ] && PHASES=$((PHASES + 1))
[ "$GEOMETRY_MODE" != none ] && PHASES=$((PHASES + 1))
DONE=0

SRC_BYTES="$(size_of "$SRC")"
say "Исходник: $SRC ($(human "$SRC_BYTES"))"
say "Опции: текстуры=$TEXTURE_MODE, геометрия=$GEOMETRY_MODE"
cp "$SRC" "$STAGE"

# ------------------------------------------------------------------------- этапы
if [ "$MAX_TEXTURE" != 0 ]; then
    run_phase "$DONE" "$PHASES" "resize ${MAX_TEXTURE}px" \
        "${GT[@]}" resize "$STAGE" "$WORK/s1.glb" --width "$MAX_TEXTURE" --height "$MAX_TEXTURE"
    mv "$WORK/s1.glb" "$STAGE"; DONE=$((DONE + 1))
fi

case "$TEXTURE_MODE" in
    etc1s|uastc|webp)
        run_phase "$DONE" "$PHASES" "текстуры → $TEXTURE_MODE" \
            "${GT[@]}" "$TEXTURE_MODE" "$STAGE" "$WORK/s2.glb"
        mv "$WORK/s2.glb" "$STAGE"; DONE=$((DONE + 1)) ;;
    none) ;;
    *) fail "неизвестный TEXTURE_MODE: $TEXTURE_MODE" ;;
esac

case "$GEOMETRY_MODE" in
    meshopt|draco)
        run_phase "$DONE" "$PHASES" "геометрия → $GEOMETRY_MODE" \
            "${GT[@]}" "$GEOMETRY_MODE" "$STAGE" "$WORK/s3.glb"
        mv "$WORK/s3.glb" "$STAGE"; DONE=$((DONE + 1)) ;;
    none) ;;
    *) fail "неизвестный GEOMETRY_MODE: $GEOMETRY_MODE" ;;
esac

mv "$STAGE" "$CONTENT/model.glb"
PACKED_BYTES="$(size_of "$CONTENT/model.glb")"
say "Упакованный GLB: $(human "$PACKED_BYTES")"

run_phase "$DONE" "$PHASES" "tileset.json" \
    "${TT[@]}" createTilesetJson -i "$CONTENT" -o "$CONTENT/tileset.json" -f --logLevel warn
DONE=$((DONE + 1))

rm -f "$DST"
run_phase "$DONE" "$PHASES" "упаковка .3tz" \
    "${TT[@]}" convert -i "$CONTENT" -o "$DST" -f --logLevel warn
DONE=$((DONE + 1))

[ -f "$DST" ] || fail "не удалось собрать $DST"
DST_BYTES="$(size_of "$DST")"
say "Готово: $DST ($(human "$DST_BYTES"))"
awk -v a="$SRC_BYTES" -v b="$DST_BYTES" 'BEGIN { if (b > 0) printf "Стало меньше в %.1f раза\n", a / b }' >&3
