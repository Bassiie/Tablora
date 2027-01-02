#!/usr/bin/env bash
# Sets up a tablet over USB as a Tablora device. Running it again does no harm.
# Works on Linux and macOS, also with the old bash 3.2 of macOS. On Windows: provision.ps1.
set -euo pipefail
scripts=$(cd "$(dirname "$0")" && pwd)
pkg=nl.tablora.agent

fail() { printf '%s\n' "$1" >&2; exit 1; }
usage='Usage: ./scripts/provision.sh --server http://192.168.1.10:8080 --token CODE [--name "Living room"] [--pin PIN] [--serial SERIAL] [--apk FILE]'

server='' token='' name='' pin='' serial=''
apk="$(dirname "$scripts")/dist/tablora.apk"
while [ $# -gt 0 ]; do
    case $1 in -h|--help) printf '%s\n' "$usage"; exit 0 ;; esac
    [ $# -ge 2 ] || fail "$usage"
    case $1 in
        --server) server=$2 ;;
        --token) token=$2 ;;
        --name) name=$2 ;;
        --pin) pin=$2 ;;
        --serial) serial=$2 ;;
        --apk) apk=$2 ;;
        *) fail "Unknown option: $1
$usage" ;;
    esac
    shift 2
done
[ -n "$server" ] && [ -n "$token" ] || fail "$usage"

# These values end up between single quotes in a command on the tablet, so no quotes may be in them.
case $server in *[[:space:]\']*) fail 'The address of the server is not valid.' ;; esac
case $server in http://?*|https://?*) ;; *) fail 'The address of the server has to start with http:// or https://.' ;; esac
case $token in *[!A-Za-z0-9_-]*) fail 'The code is not valid.' ;; esac
case $name in *[\'\"]*) fail 'The name may not contain quotes.' ;; esac
case $pin in *[!A-Za-z0-9_-]*) fail 'The PIN is not valid.' ;; esac

adb=adb
if ! command -v adb >/dev/null 2>&1; then
    # Android Studio does not put adb in the PATH.
    for sdk in "${ANDROID_HOME:-}" "$HOME/Library/Android/sdk" "$HOME/Android/Sdk"; do
        if [ -n "$sdk" ] && [ -x "$sdk/platform-tools/adb" ]; then adb="$sdk/platform-tools/adb"; break; fi
    done
    [ "$adb" != adb ] || fail 'adb was not found. Install the Android SDK Platform-Tools.'
fi

# Puts the output in $text, and fails if adb does.
text=''
run_adb() {
    if [ -n "$serial" ]; then set -- -s "$serial" "$@"; fi
    text=$("$adb" "$@" 2>&1 </dev/null)
}
step() {
    local what=$1
    shift
    run_adb "$@" || fail "ERROR at: $what
$text"
    printf 'OK  %s\n' "$what"
}

[ -f "$apk" ] || fail "APK is missing: $apk. Run scripts/build.sh first."
step 'Tablet found' get-state
step 'App installed' install -r "$apk"

run_adb shell dpm list-owners || true
case $text in
    *"$pkg"*) echo 'OK  App is already Device Owner' ;;
    *)
        # Right after booting Android sometimes wrongly reports accounts: try again for a while.
        for try in 1 2 3 4 5; do
            if [ "$try" -gt 1 ]; then sleep 4; fi
            ok=yes
            run_adb shell dpm set-device-owner "$pkg/.AdminReceiver" || ok=no
            case $text in *'already some accounts'*) ;; *) break ;; esac
        done
        case $text in *Success*) ;; *) ok=no ;; esac
        if [ "$ok" = no ]; then
            fail "ERROR: setting Device Owner was refused.
$(printf '%s\n' "$text" | grep -E 'Exception:|^Error' || true)
Usually there still is an account on the tablet. Remove all accounts or reset the tablet without a Google account."
        fi
        echo 'OK  Device Owner set'
        ;;
esac
step 'Permission: remote screen' shell pm grant "$pkg" android.permission.WRITE_SECURE_SETTINGS
step 'Permission: smooth remote screen' shell appops set "$pkg" PROJECT_MEDIA allow
step 'Permission: files' shell appops set "$pkg" MANAGE_EXTERNAL_STORAGE allow
step 'Permission: fixed orientation' shell appops set "$pkg" WRITE_SETTINGS allow
step 'Permission: screen time of apps' shell appops set "$pkg" GET_USAGE_STATS allow
step 'Excluded from battery saving' shell cmd deviceidle whitelist "+$pkg"

command="am broadcast --include-stopped-packages -n $pkg/.ProvisionReceiver --es server '$server' --es token '$token' --es name '$name'"
if [ -n "$pin" ]; then command="$command --es pin '$pin'"; fi
run_adb shell "$command" || true
case $text in *'data="OK"'*) ;; *) fail "ERROR while enrolling:
$text" ;; esac
printf 'Done. The tablet appears within a few seconds at %s\n' "$server"
