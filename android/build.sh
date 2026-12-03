#!/usr/bin/env bash
# Builds android/FamilyPlanner.apk with the installed Android SDK (no Gradle, no network).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SDK_WIN="${ANDROID_SDK_ROOT:-${ANDROID_HOME:-$LOCALAPPDATA\\Android\\Sdk}}"
SDK="$(cygpath -u "$SDK_WIN" 2>/dev/null || echo "$SDK_WIN")"
[ -d "$SDK" ] || { echo "Android SDK not found (looked in $SDK)"; exit 1; }

BT="$(ls -d "$SDK"/build-tools/*/ | sort -V | tail -1)"
PLATFORM="$(ls -d "$SDK"/platforms/android-*/ | sort -V | tail -1)"
AJAR="${PLATFORM}android.jar"
[ -f "$AJAR" ] || { echo "android.jar not found in $PLATFORM"; exit 1; }

OUT="$ROOT/android/build"
MANIFEST="$ROOT/android/app/src/main/AndroidManifest.xml"
SRC="$ROOT/android/app/src/main/java"
# The version lives in gradle.properties; reading it here keeps the shell build and
# a Gradle build of the same source at the same version instead of drifting.
VERSION_CODE="$(sed -n 's/^versionCode=//p' "$ROOT/android/gradle.properties" | tr -d '\r' | head -1)"
VERSION_NAME="$(sed -n 's/^versionName=//p' "$ROOT/android/gradle.properties" | tr -d '\r' | head -1)"
: "${VERSION_CODE:=1}" "${VERSION_NAME:=1.0}"

rm -rf "$OUT"
mkdir -p "$OUT/gen" "$OUT/classes" "$OUT/dex" "$ROOT/android/app/src/main/res/mipmap-xxxhdpi"

# Launcher icons come from the generated PWA artwork: the flat tile is the
# pre-26 fallback, and the two layers feed the adaptive icon in mipmap-anydpi-v26.
cp "$ROOT/web/public/icon-192.png" "$ROOT/android/app/src/main/res/mipmap-xxxhdpi/ic_launcher.png"
cp "$ROOT/web/public/icon-foreground-432.png" "$ROOT/android/app/src/main/res/mipmap-xxxhdpi/ic_launcher_foreground.png"
cp "$ROOT/web/public/icon-monochrome-432.png" "$ROOT/android/app/src/main/res/mipmap-xxxhdpi/ic_launcher_monochrome.png"

echo "build-tools : $BT"
echo "platform    : $PLATFORM"

tool() {
  local name="$1"
  for candidate in "${BT}${name}" "${BT}${name}.exe" "${BT}${name}.bat" "${BT}${name}.cmd"; do
    if [ -f "$candidate" ]; then echo "$candidate"; return 0; fi
  done
  echo "${BT}${name}"
}
AAPT2="$(tool aapt2)"
D8="$(tool d8)"
ZIPALIGN="$(tool zipalign)"
APKSIGNER="$(tool apksigner)"

"$AAPT2" compile --dir "$ROOT/android/app/src/main/res" -o "$OUT/res.zip"

"$AAPT2" link \
  -o "$OUT/app-unsigned.apk" \
  -I "$AJAR" \
  --manifest "$MANIFEST" \
  --auto-add-overlay -R "$OUT/res.zip" \
  --java "$OUT/gen" \
  --min-sdk-version 26 \
  --target-sdk-version 36 \
  --version-code "$VERSION_CODE" --version-name "$VERSION_NAME"

# Gradle normally generates BuildConfig from plannerApiBaseUrl. This path has no
# Gradle, so emit the same class here or MainActivity cannot resolve START_URL.
PLANNER_URL="$(sed -n 's/^plannerApiBaseUrl=//p' "$ROOT/android/gradle.properties" | tr -d '\r' | head -1)"
: "${PLANNER_URL:=https://family-finance-planner.tarungudipatimadhav.workers.dev/}"
# WebView remote debugging is a testing aid only; the published build keeps it off.
WEBVIEW_DEBUG="$(sed -n 's/^plannerWebViewDebug=//p' "$ROOT/android/gradle.properties" | tr -d '\r' | head -1)"
: "${WEBVIEW_DEBUG:=false}"
printf 'package com.family.planner;\n\npublic final class BuildConfig {\n  public static final String PLANNER_URL = "%s";\n  public static final boolean WEBVIEW_DEBUG = %s;\n}\n' "$PLANNER_URL" "$WEBVIEW_DEBUG" > "$OUT/gen/com/family/planner/BuildConfig.java"

GEN_FILES=()
while IFS= read -r file; do GEN_FILES+=("$file"); done < <(find "$OUT/gen" -name '*.java')

# -encoding UTF-8: the splash and the notification text use ₹ and …, and without this
# javac reads the source in the Windows platform charset and the APK shows mojibake.
javac -nowarn -encoding UTF-8 -source 8 -target 8 -classpath "$AJAR" -d "$OUT/classes" \
  "$SRC/com/family/planner/MainActivity.java" \
  "${GEN_FILES[@]}"

CLASS_FILES=()
while IFS= read -r file; do CLASS_FILES+=("$file"); done < <(find "$OUT/classes" -name '*.class')

# --release lets d8 optimise and strip debug metadata. The shell is small, so this
# is a few KB rather than a transformation, but it is free and it is the same
# shrinker a release build would apply.
"$D8" --release --lib "$AJAR" --min-api 26 --output "$OUT/dex" "${CLASS_FILES[@]}"

(cd "$OUT/dex" && jar uf "$OUT/app-unsigned.apk" classes.dex)

"$ZIPALIGN" -f 4 "$OUT/app-unsigned.apk" "$OUT/app-aligned.apk"

# Signing. The defaults keep a fresh clone building with the local keystore; a
# build meant for a device names its keystore and passwords in the environment
# (FFP_KEYSTORE, FFP_KEY_ALIAS, FFP_STORE_PASS, FFP_KEY_PASS), which is also why
# no password is written into this file. FFP_OUT_APK picks where it lands.
KEYSTORE="${FFP_KEYSTORE:-$ROOT/android/debug.keystore}"
KEY_ALIAS="${FFP_KEY_ALIAS:-androiddebugkey}"
STORE_PASS="${FFP_STORE_PASS:-android}"
KEY_PASS="${FFP_KEY_PASS:-$STORE_PASS}"
OUTPUT_APK="${FFP_OUT_APK:-$ROOT/android/FamilyPlanner.apk}"
if [ ! -f "$KEYSTORE" ]; then
  keytool -genkeypair -v -keystore "$KEYSTORE" -alias "$KEY_ALIAS" \
    -storepass "$STORE_PASS" -keypass "$KEY_PASS" -keyalg RSA -keysize 2048 -validity 10000 \
    -dname "CN=Family Planner, OU=Household, O=Family, L=Vijayawada, C=IN" > /dev/null 2>&1
fi

"$APKSIGNER" sign --ks "$KEYSTORE" --ks-key-alias "$KEY_ALIAS" \
  --ks-pass "pass:$STORE_PASS" --key-pass "pass:$KEY_PASS" \
  --out "$OUTPUT_APK" "$OUT/app-aligned.apk"

"$APKSIGNER" verify --print-certs "$OUTPUT_APK" | head -4

# Publishing is opt-in (FFP_PUBLISH=1). A test build must never land on the
# download page that /api/version advertises.
if [ "${FFP_PUBLISH:-0}" = "1" ]; then
  mkdir -p "$ROOT/web/public/download"
  cp "$OUTPUT_APK" "$ROOT/web/public/download/family-planner-$VERSION_NAME.apk"
  echo "Served at: /download/family-planner-$VERSION_NAME.apk"
fi
echo "APK: $OUTPUT_APK ($(du -h "$OUTPUT_APK" | cut -f1)) v$VERSION_NAME ($VERSION_CODE)";
