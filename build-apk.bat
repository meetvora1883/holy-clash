@echo off
setlocal enabledelayedexpansion

set "APP_NAME=HOLY CLASH"
set "APP_VERSION=1.0.0"
set "BUILD_TYPE=release"
if "%GITHUB_OWNER%"=="" set "GITHUB_OWNER=meetvora1883"
if "%GITHUB_REPO%"=="" set "GITHUB_REPO=holy-clash"

:parse_args
if "%~1"=="" goto done_args
if /I "%~1"=="--name" (
  set "APP_NAME=%~2"
  shift & shift & goto parse_args
)
if /I "%~1"=="--version" (
  set "APP_VERSION=%~2"
  shift & shift & goto parse_args
)
if /I "%~1"=="--debug" (
  set "BUILD_TYPE=debug"
  shift & goto parse_args
)
if /I "%~1"=="--owner" (
  set "GITHUB_OWNER=%~2"
  shift & shift & goto parse_args
)
if /I "%~1"=="--repo" (
  set "GITHUB_REPO=%~2"
  shift & shift & goto parse_args
)
echo Unknown option: %~1
exit /b 1

:done_args
set "ROOT_DIR=%~dp0"
if not exist "%ROOT_DIR%dist" mkdir "%ROOT_DIR%dist"

call node "%ROOT_DIR%scripts\bundle-app-assets.js"
if errorlevel 1 exit /b %errorlevel%

if /I "%BUILD_TYPE%"=="debug" (
  set "GRADLE_TASK=assembleDebug"
  set "REQ_SIGNING=false"
  set "SRC_APK=%ROOT_DIR%android\app\build\outputs\apk\debug\app-debug.apk"
  set "OUT_APK=%ROOT_DIR%dist\app-%APP_VERSION%-debug.apk"
) else (
  set "GRADLE_TASK=assembleRelease"
  set "REQ_SIGNING=true"
  set "SRC_APK=%ROOT_DIR%android\app\build\outputs\apk\release\app-release.apk"
  set "OUT_APK=%ROOT_DIR%dist\app-%APP_VERSION%.apk"
)

pushd "%ROOT_DIR%android"
call gradlew.bat %GRADLE_TASK% --no-daemon -PappName="%APP_NAME%" -PappVersion="%APP_VERSION%" -PgithubOwner="%GITHUB_OWNER%" -PgithubRepo="%GITHUB_REPO%" -PrequireSigning=%REQ_SIGNING%
set "RC=%errorlevel%"
popd
if not "%RC%"=="0" exit /b %RC%

copy /Y "%SRC_APK%" "%OUT_APK%" >nul
powershell -NoProfile -Command "$h=(Get-FileHash '%OUT_APK%' -Algorithm SHA256).Hash.ToLower(); \"$h  $(Split-Path '%OUT_APK%' -Leaf)\" | Out-File -Encoding ascii '%OUT_APK%.sha256'"
echo Built: %OUT_APK%
type "%OUT_APK%.sha256"
endlocal
