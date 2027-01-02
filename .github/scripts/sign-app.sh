#!/usr/bin/env bash
# Signs the app of a release: sign-app.sh UNSIGNED.apk SIGNED.apk
# Needs KEYSTORE_BASE64 and KEYSTORE_PASSWORD. Apart from the build, so Gradle and the packages that it loads never see the key.
set -euo pipefail
umask 077
# The certificate of the official app. It is public, and a tablet refuses an update with another one.
expected=8e87d9e00de3615299aa15486045c8bed5e4f829f47599b37c15a6df93f3a215
tools="$ANDROID_HOME/build-tools/${BUILD_TOOLS:-36.0.0}"

if [ -z "${KEYSTORE_BASE64:-}" ] || [ -z "${KEYSTORE_PASSWORD:-}" ]; then
    echo 'The secrets KEYSTORE_BASE64 and KEYSTORE_PASSWORD are missing in the environment "release".' >&2
    exit 1
fi
store=$(mktemp)
trap 'rm -f "$store"' EXIT
printf '%s' "$KEYSTORE_BASE64" | base64 --decode > "$store"
"$tools/zipalign" -c -P 16 4 "$1"
"$tools/apksigner" sign --ks "$store" --ks-key-alias tablora --ks-pass env:KEYSTORE_PASSWORD --out "$2" "$1"
actual=$("$tools/apksigner" verify --print-certs "$2" | sed -n 's/^Signer #1 certificate SHA-256 digest: //p')
if [ "$actual" != "${EXPECTED_CERT:-$expected}" ]; then
    echo "Signed with the wrong key: $actual" >&2
    rm -f "$2"
    exit 1
fi
