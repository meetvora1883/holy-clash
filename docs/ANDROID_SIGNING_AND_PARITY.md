# HOLY CLASH — Android Signing, Developer Verification & Feature Parity

## 1. Generate and Back Up Your Release Keystore (Once Only)

Never generate a new keystore per build — changing keys breaks in-app updates for existing users.

```bash
keytool -genkeypair -v \
  -keystore holy-clash-release.jks \
  -alias holy-clash \
  -keyalg RSA -keysize 4096 -validity 10000
```

**Back up `holy-clash-release.jks` and its passwords in two separate safe locations** (for example: an encrypted password manager vault + an offline encrypted USB/cloud backup). Never commit `.jks` or `.keystore` files to Git.

Encode it to base64 for GitHub Actions secrets:
- PowerShell: `[Convert]::ToBase64String([IO.File]::ReadAllBytes("holy-clash-release.jks")) | Set-Clipboard`
- Linux/macOS: `base64 -w 0 holy-clash-release.jks`

Add these four repository secrets in **GitHub → Settings → Secrets and variables → Actions**:
- `KEYSTORE_BASE64`
- `KEYSTORE_PASSWORD`
- `KEY_ALIAS` (e.g. `holy-clash`)
- `KEY_PASSWORD`

---

## 2. Android Developer Verification (`developer.android.com/developer-verification`)

Under Android's Developer Verification program (rolling out across certified Android devices starting 2026):
1. Register a developer identity in the Google Play Console / Android Developer Verification portal (`developer.android.com/developer-verification`).
2. Register your fixed `applicationId`: `com.holyclash.dashboard`.
3. Register the SHA-256 fingerprint of your signing certificate from `holy-clash-release.jks`:
   ```bash
   keytool -list -v -keystore holy-clash-release.jks -alias holy-clash
   ```
4. Once registered, distribute signed APKs through GitHub Releases without needing a Play Store listing.

---

## 3. Feature Parity Table (Web vs Android App)

| Feature / Page | Web | Android App | Notes / Verification |
|---|---|---|---|
| Splash & Discord Login | Pass | Pass | Web uses `/auth/discord`; App uses Chrome Custom Tab + PKCE + `holyclash://auth` + 60s code exchange + `prompt=none` retry |
| Multi-platform Session (`web` + `app`) | Pass | Pass | Logging in on phone preserves web session and vice versa |
| Dynamic `SERVER_NAME` / `/app/config` | Pass | Pass | Verified on web `/manifest.json`, views, backups, DMs, and Android Connect + Intro |
| Movie-style Intro Screen | N/A | Pass (code + JS) | Canvas + CSS `requestAnimationFrame` timeline (3.5s full / 1.2s repeat), Skip, Mute, Reduced Motion |
| Connect Server Screen | N/A | Pass (code + JS) | URL normalization, Paste, QR scan, HTTPS warning, `/app/config` check |
| Dashboard (`/dashboard`) | Pass | Pass | Bundled EJS + `X-App-Data: 1` + IndexedDB cache |
| Members (`/members`) | Pass | Pass | Server `manage_users` check + bundled EJS |
| Analytics (`/analytics`) | Pass | Pass | Server `view_analytics` check + bundled EJS |
| Bot Manager (`/bot`) | Pass | Pass | Server `manage_bot` check + bundled EJS |
| Moderation (`/moderation`) | Pass | Pass | Server `moderate_members` check + bundled EJS |
| Events (`/events`) | Pass | Pass | Server `manage_events` check + bundled EJS |
| Profile (`/profile`) | Pass | Pass | Bundled EJS + IndexedDB cache |
| Settings (`/settings`) | Pass | Pass | Bundled EJS + Android App Settings card (Intro/Sound/Clear Cache/Change Server) |
| Sessions (`/sessions`) | Pass | Pass | Bundled EJS + platform column |
| Owner Panel (`/owner`) | Pass | Pass | Server `owner_panel` check + bundled EJS |
| Roles (`/roles`) | Pass | Pass | Server `manage_roles` check + bundled EJS |
| Users & User Detail (`/users`, `/user-detail`) | Pass | Pass | Bundled Leaflet local assets (no CDN) |
| Console (`/console`) | Pass | Pass | Server `console_access` check + bundled EJS |
| Languages (`/languages`) | Pass | Pass | Server `manage_translations` check + bundled EJS |
| Warboard, Logs, DM (`/warboard`, `/warboard/logs`, `/warboard/dm`) | Pass | Pass | Bundled EJS + local assets + file uploads/downloads |
| My Hero Images (`/my-hero-images`) | Pass | Pass | Multi-file picker + CSRF-protected delete + bundled EJS |
| Flag Calls (`/flag-calls`) | Pass | Pass | Bundled SortableJS & EmojiButton (no CDN) |
| Attack Plans (`/attack-plans`) | Pass | Pass | Server `view_attack_plans` / `manage_attack_plans` + bundled EJS |
| Widgets (`/widgets`) | Pass | Pass | Bundled EJS |
| Security Notice (`/security-notice`) | Pass | Pass | Bundled EJS |
| Client Sync (`data_versions` + Socket.IO `data:changed`) | Pass | Pass | SQLite triggers + `/api/sync/versions` + IndexedDB purge on 401/403/role change |
| Relay (`relay/relay_client.py`) | Pass | Pass | Tested against fake relay: GET, POST, 302, 3x Set-Cookie, >300KB binary, parallel, reconnect |
| In-App Updates Tab (`/__app/updates.html`) | N/A | Device-test | GitHub Releases ETag check, `canRequestPackageInstalls()`, resumable download, SHA-256 + cert check, `PackageInstaller` |

---

## 4. Physical Android Device Verification Checklist

- [ ] Install `app-1.0.0.apk` on Android 8+ device: verify `#07050f` splash matches intro frame 0 and 3.5s movie intro runs smoothly.
- [ ] First launch: connect via server URL (and test QR scan + HTTP warning if `http://`), confirm Connect screen never reappears on second launch.
- [ ] Tap Login with Discord: verify Chrome Custom Tab opens, redirects to `holyclash://auth?code=...`, exchanges cookies, and opens `/dashboard` without logging out the web browser.
- [ ] Enable Airplane Mode on device: confirm cached screens open in `< 1s` with offline banner, disabled write buttons, and Retry button.
- [ ] Test hero image multi-upload and CSV/image download on device.
- [ ] Change `SERVER_NAME=PATEL` in `.env` and restart server: verify web, app dashboard, and next app intro show `PATEL`.
- [ ] Publish v1.0.0 and v1.0.1 with the same keystore: verify Updates tab downloads, checks `canRequestPackageInstalls()`, verifies SHA-256 & signature, updates in-app, deletes APK, and preserves login & cache.
