#!/bin/bash
#
# Ставит быстрое действие Finder «Heritage3D: Pack → 3TZ» → правый клик по .glb/.gltf,
# спрашивает опции (KTX2 / Draco), открывает Terminal и собирает <имя>.3tz рядом с
# исходником. Вся работа — в scripts/pack-tiles.sh.
#
#   scripts/install-pack-tiles-action.sh            # поставить
#   scripts/install-pack-tiles-action.sh --remove   # убрать
#
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT="${REPO}/scripts/pack-tiles.sh"
NAME="Heritage3D: Pack → 3TZ"
SERVICES="${HOME}/Library/Services"
BUNDLE="${SERVICES}/${NAME}.workflow"

if [ "${1:-}" = "--remove" ]; then
    rm -rf "$BUNDLE"
    /System/Library/CoreServices/pbs -flush 2>/dev/null || true
    echo "Удалено: $BUNDLE"
    exit 0
fi

[ -x "$SCRIPT" ] || { echo "не найден исполняемый $SCRIPT (chmod +x scripts/pack-tiles.sh)" >&2; exit 1; }

mkdir -p "${BUNDLE}/Contents"

# Тело действия. Файлы приходят аргументами (inputMethod = 1). Опции спрашиваем один
# раз на весь набор, затем по каждому файлу открываем Terminal с прогрессом.
#   KTX2 отмечен   → TEXTURE_MODE=etc1s, иначе none (текстуры не трогаем)
#   Draco отмечен  → GEOMETRY_MODE=draco, иначе meshopt (базовое сжатие геометрии)
COMMAND_STRING=$(cat <<'BODY'
SCRIPT="__SCRIPT__"
for f in "$@"; do
    T="$(mktemp /tmp/pack-tiles-run-XXXXXX)"   # без суффикса: mktemp подставляет X только в конце шаблона
    {
        echo '#!/bin/bash'
        echo 'clear'
        printf '%q %q
' "$SCRIPT" "$f"          # опции (KTX2/Draco) скрипт спросит сам в терминале
        echo 'status=$?'
        echo 'echo'
        echo 'if [ $status -eq 0 ]; then echo "Готово — .3tz лежит рядом с исходником."; fi'
        echo 'read -n 1 -s -p "Нажмите любую клавишу, чтобы закрыть…"'
        printf 'rm -f %q
' "$T"
        echo 'exit $status'
    } >"$T"
    chmod +x "$T"
    /usr/bin/osascript \
        -e 'on run argv' \
        -e 'tell application "Terminal" to activate' \
        -e 'tell application "Terminal" to do script ("bash " & quoted form of (item 1 of argv))' \
        -e 'end run' "$T"
done
BODY
)
COMMAND_STRING="${COMMAND_STRING//__SCRIPT__/$SCRIPT}"

cat >"${BUNDLE}/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>NSServices</key>
    <array>
        <dict>
            <key>NSMenuItem</key>
            <dict>
                <key>default</key>
                <string>${NAME}</string>
            </dict>
            <key>NSMessage</key>
            <string>runWorkflowAsService</string>
            <key>NSRequiredContext</key>
            <dict>
                <key>NSApplicationIdentifier</key>
                <string>com.apple.finder</string>
            </dict>
            <key>NSSendFileTypes</key>
            <array>
                <string>public.item</string>
            </array>
        </dict>
    </array>
</dict>
</plist>
PLIST

python3 - "$BUNDLE" "$COMMAND_STRING" <<'PY'
import plistlib, sys, uuid, pathlib

bundle, command = sys.argv[1], sys.argv[2]

action = {
    'action': {
        'AMAccepts': {'Container': 'List', 'Optional': True,
                      'Types': ['com.apple.cocoa.string']},
        'AMActionVersion': '2.0.3',
        'AMParameterProperties': {
            'COMMAND_STRING': {}, 'CheckedForUserDefaultShell': {},
            'inputMethod': {}, 'shell': {}, 'source': {}
        },
        'AMProvides': {'Container': 'List', 'Types': ['com.apple.cocoa.string']},
        'ActionBundlePath': '/System/Library/Automator/Run Shell Script.action',
        'ActionName': 'Run Shell Script',
        'ActionParameters': {
            'COMMAND_STRING': command,
            'CheckedForUserDefaultShell': True,
            'inputMethod': 1,
            'shell': '/bin/bash',
            'source': ''
        },
        'BundleIdentifier': 'com.apple.RunShellScript',
        'CFBundleVersion': '2.0.3',
        'CanShowSelectedItemsWhenRun': False,
        'CanShowWhenRun': True,
        'Category': ['AMCategoryUtilities'],
        'Class Name': 'RunShellScriptAction',
        'InputUUID': str(uuid.uuid4()).upper(),
        'Keywords': ['Shell', 'Script', 'Command', 'Run', 'Unix'],
        'OutputUUID': str(uuid.uuid4()).upper(),
        'UUID': str(uuid.uuid4()).upper(),
        'UnlocalizedApplications': ['Automator'],
        'arguments': {},
        'isViewVisible': 1,
        'location': '309.000000:253.000000',
        'nibPath': '/System/Library/Automator/Run Shell Script.action/Contents/Resources/Base.lproj/main.nib'
    },
    'isViewVisible': 1
}

workflow = {
    'AMApplicationBuild': '528',
    'AMApplicationVersion': '2.10',
    'AMDocumentVersion': '2',
    'actions': [action],
    'connectors': {},
    'workflowMetaData': {
        'applicationBundleIDsByPath': {},
        'applicationPaths': [],
        'presentationMode': 15,
        'processesInput': 0,
        'serviceApplicationBundleID': 'com.apple.finder',
        'serviceApplicationPath': '/System/Library/CoreServices/Finder.app',
        'serviceInputTypeIdentifier': 'com.apple.Automator.fileSystemObject',
        'serviceOutputTypeIdentifier': 'com.apple.Automator.nothing',
        'serviceProcessesInput': 0,
        'systemImageName': 'NSActionTemplate',
        'useAutomaticInputType': 0,
        'workflowTypeIdentifier': 'com.apple.Automator.servicesMenu'
    }
}

path = pathlib.Path(bundle) / 'Contents' / 'document.wflow'
with path.open('wb') as f:
    plistlib.dump(workflow, f)
print(f'записан {path}')
PY

plutil -lint "${BUNDLE}/Contents/Info.plist" >/dev/null || { echo "Info.plist невалиден" >&2; exit 1; }
plutil -lint "${BUNDLE}/Contents/document.wflow" >/dev/null || { echo "document.wflow невалиден" >&2; exit 1; }

/System/Library/CoreServices/pbs -flush 2>/dev/null || true

echo "Установлено: $BUNDLE"
echo "Скрипт:      $SCRIPT"
echo
echo "Проверка: правый клик по .glb/.gltf в Finder → Быстрые действия → «${NAME}»."
echo "Если пункта нет — Системные настройки → Клавиатура → Сочетания клавиш → Службы."
