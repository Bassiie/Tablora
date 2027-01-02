#!/usr/bin/env bash
# Creates the key that signs the app. Needed once; keep a copy of both files somewhere safe.
# Works on Linux and macOS, also with the old bash 3.2 of macOS. On Windows: create-key.ps1.
set -euo pipefail
scripts=$(cd "$(dirname "$0")" && pwd)
android=$(cd "$scripts/../android" && pwd)
store="$android/release.jks"
properties="$android/keystore.properties"

fail() { printf '%s\n' "$1" >&2; exit 1; }

if [ -e "$store" ] || [ -e "$properties" ]; then
    fail 'There already is a key. Tablets refuse updates that are signed with a different one, so nothing was changed.'
fi
. "$scripts/java.sh"
keytool=keytool
if [ -n "${JAVA_HOME:-}" ]; then keytool="$JAVA_HOME/bin/keytool"; fi

# Only you can read the two files.
umask 077
STORE_PASSWORD=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')
export STORE_PASSWORD
# Through the environment, because other users of the computer can see the arguments of a command.
if ! out=$("$keytool" -genkeypair -keystore "$store" -storetype PKCS12 -alias tablora -keyalg RSA -keysize 4096 \
    -validity 10000 -storepass:env STORE_PASSWORD -dname 'CN=Tablora' 2>&1); then
    fail "Creating the key failed. Is Android Studio or Java installed?
$out"
fi
printf 'storeFile=release.jks\nstorePassword=%s\nkeyAlias=tablora\n' "$STORE_PASSWORD" > "$properties"
printf 'Key created. Back up these two files and never publish them:\n  %s\n  %s\n' "$store" "$properties"
