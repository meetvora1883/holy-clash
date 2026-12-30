#!/usr/bin/env bash
set -euo pipefail

APP_NAME="HOLY CLASH"
APP_VERSION="1.0.0"
BUILD_TYPE="release"
GITHUB_OWNER="${GITHUB_OWNER:-meetvora1883}"
GITHUB_REPO="${GITHUB_REPO:-holy-clash}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --name) APP_NAME="$2"; shift 2 ;;
    --version) APP_VERSION="$2"; shift 2 ;;
    --debug) BUILD_TYPE="debug"; shift ;;
    --owner) GITHUB_OWNER="$2"; shift 2 ;;
    --repo) GITHUB_REPO="$2"; shift 2 ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$ROOT_DIR/dist"

node "$ROOT_DIR/scripts/bundle-app-assets.js"

GRADLE_TASK="assembleRelease"
REQ_SIGNING="true"
if [[ "$BUILD_TYPE" == "debug" ]]; then
  GRADLE_TASK="assembleDebug"
  REQ_SIGNING="false"
fi

pushd "$ROOT_DIR/android" >/dev/null
./gradlew "$GRADLE_TASK" \
  --no-daemon \
  -PappName="$APP_NAME" \
  -PappVersion="$APP_VERSION" \
  -PgithubOwner="$GITHUB_OWNER" \
  -PgithubRepo="$GITHUB_REPO" \
  -PrequireSigning="$REQ_SIGNING"
popd >/dev/null

if [[ "$BUILD_TYPE" == "debug" ]]; then
  SRC_APK="$ROOT_DIR/android/app/build/outputs/apk/debug/app-debug.apk"
  OUT_APK="$ROOT_DIR/dist/app-${APP_VERSION}-debug.apk"
else
  SRC_APK="$ROOT_DIR/android/app/build/outputs/apk/release/app-release.apk"
  OUT_APK="$ROOT_DIR/dist/app-${APP_VERSION}.apk"
fi

cp "$SRC_APK" "$OUT_APK"
(cd "$ROOT_DIR/dist" && sha256sum "$(basename "$OUT_APK")" > "$(basename "$OUT_APK").sha256")
echo "Built: $OUT_APK"
cat "${OUT_APK}.sha256"
