#!/usr/bin/env bash
# Tests the scripts for Linux and macOS in a copy, with a fake adb. Creating the key needs Java.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/my project/android" "$tmp/bin"
cp -R "$root/scripts" "$tmp/my project/"
cd "$tmp/my project"

fail() { printf 'FAILED: %s\n' "$1" >&2; exit 1; }
contains() { case $1 in *"$2"*) ;; *) fail "expected \"$2\" in: $1" ;; esac; }
refused() { if out=$("$@" 2>&1); then fail "should be refused: $*"; fi; }

cat > "$tmp/bin/adb" <<'ADB'
#!/usr/bin/env bash
printf '[%s]' "$@" >> "$ADB_LOG"; echo >> "$ADB_LOG"
if [ "$1" = -s ]; then shift 2; fi
case "$*" in
    'shell dpm list-owners') echo "${OWNERS:-no owners}" ;;
    'shell dpm set-device-owner '*)
        if [ -n "${REFUSE:-}" ]; then echo "java.lang.IllegalStateException: $REFUSE"; exit 1; fi
        echo 'Success: Device owner set to package nl.tablora.agent' ;;
    'shell am broadcast '*) echo "Broadcast completed: result=-1, data=\"${ENROLLED:-OK}\"" ;;
esac
ADB
chmod +x "$tmp/bin/adb"
export PATH="$tmp/bin:$PATH" ADB_LOG="$tmp/log"
provision=(./scripts/provision.sh --server https://server:8443 --token ab_C-1)

refused "${provision[@]}"
contains "$out" 'APK is missing'
mkdir dist
touch dist/tablora.apk

out=$("${provision[@]}" --name 'Living $room' --pin 1234 --serial S1)
contains "$out" 'Done.'
contains "$out" 'Device Owner set'
log=$(cat "$ADB_LOG")
contains "$log" "[-s][S1][install][-r][$PWD/dist/tablora.apk]"
contains "$log" "--es server 'https://server:8443' --es token 'ab_C-1' --es name 'Living \$room' --es pin '1234']"

contains "$(OWNERS='nl.tablora.agent/.AdminReceiver' "${provision[@]}")" 'already Device Owner'
REFUSE='Not allowed' refused "${provision[@]}"
contains "$out" 'IllegalStateException: Not allowed'
ENROLLED=refused refused "${provision[@]}"
contains "$out" 'ERROR while enrolling'

: > "$ADB_LOG"
refused "${provision[@]}" --name "it's"
refused "${provision[@]}" --pin '1;2'
refused "${provision[@]}" --server "http://a'b"
refused "${provision[@]}" --server ftp://server
refused "${provision[@]}" --token 'a b'
refused "${provision[@]}" --unknown x
refused ./scripts/provision.sh --server
[ ! -s "$ADB_LOG" ] || fail 'adb was used with wrong input'

refused ./scripts/build.sh --version-code 1 --version-name 1.0
contains "$out" 'keystore.properties is missing'
refused ./scripts/build.sh --version-code 1x --version-name 1.0
contains "$out" 'whole number'

./scripts/create-key.sh
password=$(sed -n 's/^storePassword=//p' android/keystore.properties)
[ ${#password} -eq 48 ] || fail 'the password has the wrong length'
. ./scripts/java.sh
contains "$("${JAVA_HOME:+$JAVA_HOME/bin/}keytool" -list -keystore android/release.jks -storepass "$password")" tablora
before=$(cat android/keystore.properties)
refused ./scripts/create-key.sh
[ "$before" = "$(cat android/keystore.properties)" ] || fail 'the key was changed'
echo 'All tests of the scripts passed.'
