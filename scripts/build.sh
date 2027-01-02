#!/usr/bin/env bash
# Builds a signed release APK. Use a higher --version-code for every update.
# Works on Linux and macOS, also with the old bash 3.2 of macOS. On Windows: build.ps1.
set -euo pipefail
scripts=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$scripts/.." && pwd)
android="$root/android"

fail() { printf '%s\n' "$1" >&2; exit 1; }
usage='Usage: ./scripts/build.sh --version-code 2 --version-name 0.2.0'

code='' name=''
while [ $# -gt 0 ]; do
    case $1 in -h|--help) printf '%s\n' "$usage"; exit 0 ;; esac
    [ $# -ge 2 ] || fail "$usage"
    case $1 in
        --version-code) code=$2 ;;
        --version-name) name=$2 ;;
        *) fail "Unknown option: $1
$usage" ;;
    esac
    shift 2
done
[ -n "$code" ] && [ -n "$name" ] || fail "$usage"
case $code in *[!0-9]*) fail 'The version code has to be a whole number.' ;; esac

if [ ! -f "$android/keystore.properties" ]; then
    fail 'keystore.properties is missing. First time: run scripts/create-key.sh. Otherwise restore your backup: with a different key existing tablets refuse the update.'
fi
. "$scripts/java.sh"
# Where Android Studio puts the SDK by default.
if [ -z "${ANDROID_HOME:-}" ] && [ ! -f "$android/local.properties" ]; then
    case $(uname -s) in
        Darwin) export ANDROID_HOME="$HOME/Library/Android/sdk" ;;
        *) export ANDROID_HOME="$HOME/Android/Sdk" ;;
    esac
fi
(cd "$android" && ./gradlew assembleRelease "-PversionCode=$code" "-PversionName=$name" --console=plain -q)
dist="$root/dist"
mkdir -p "$dist"
apk="$android/app/build/outputs/apk/release/app-release.apk"
cp -f "$apk" "$dist/tablora-$name.apk"
cp -f "$apk" "$dist/tablora.apk"
printf 'APK: %s\n' "$dist/tablora-$name.apk"
