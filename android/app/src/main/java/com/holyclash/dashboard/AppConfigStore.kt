package com.holyclash.dashboard

import android.content.Context
import android.content.SharedPreferences
import android.net.Uri
import org.json.JSONObject

class AppConfigStore(context: Context) {
    private val prefs: SharedPreferences =
        context.getSharedPreferences("holy_clash_app_prefs", Context.MODE_PRIVATE)

    var serverUrl: String
        get() = prefs.getString("server_url", "") ?: ""
        set(value) = prefs.edit().putString("server_url", value.trimEnd('/')).apply()

    var serverName: String
        get() = prefs.getString("server_name", "HOLY CLASH") ?: "HOLY CLASH"
        set(value) = prefs.edit().putString("server_name", value).apply()

    var shortName: String
        get() = prefs.getString("short_name", "HOLY CLASH") ?: "HOLY CLASH"
        set(value) = prefs.edit().putString("short_name", value).apply()

    var tagline: String
        get() = prefs.getString("tagline", "Guild dashboard and control room") ?: "Guild dashboard and control room"
        set(value) = prefs.edit().putString("tagline", value).apply()

    var brandRevision: String
        get() = prefs.getString("brand_revision", "") ?: ""
        set(value) = prefs.edit().putString("brand_revision", value).apply()

    var introPlayedOnce: Boolean
        get() = prefs.getBoolean("intro_played_once", false)
        set(value) = prefs.edit().putBoolean("intro_played_once", value).apply()

    var introEnabled: Boolean
        get() = prefs.getBoolean("intro_enabled", true)
        set(value) = prefs.edit().putBoolean("intro_enabled", value).apply()

    var introMuted: Boolean
        get() = prefs.getBoolean("intro_muted", true)
        set(value) = prefs.edit().putBoolean("intro_muted", value).apply()

    var lastAuthenticated: Boolean
        get() = prefs.getBoolean("last_authenticated", false)
        set(value) = prefs.edit().putBoolean("last_authenticated", value).apply()

    var lastUserId: String
        get() = prefs.getString("last_user_id", "anon") ?: "anon"
        set(value) = prefs.edit().putString("last_user_id", value).apply()

    var pkceVerifier: String
        get() = prefs.getString("pkce_verifier", "") ?: ""
        set(value) = prefs.edit().putString("pkce_verifier", value).apply()

    var cachedReleaseJson: String
        get() = prefs.getString("cached_release_json", "") ?: ""
        set(value) = prefs.edit().putString("cached_release_json", value).apply()

    var cachedReleaseEtag: String
        get() = prefs.getString("cached_release_etag", "") ?: ""
        set(value) = prefs.edit().putString("cached_release_etag", value).apply()

    var lastUpdateCheckMs: Long
        get() = prefs.getLong("last_update_check_ms", 0L)
        set(value) = prefs.edit().putLong("last_update_check_ms", value).apply()

    var pendingApkPath: String
        get() = prefs.getString("pending_apk_path", "") ?: ""
        set(value) = prefs.edit().putString("pending_apk_path", value).apply()

    var pendingApkVersionCode: Long
        get() = prefs.getLong("pending_apk_version_code", 0L)
        set(value) = prefs.edit().putLong("pending_apk_version_code", value).apply()

    fun saveServerBrand(configJson: JSONObject) {
        val nextRev = configJson.optString("brandRevision", "")
        val revChanged = nextRev.isNotBlank() && brandRevision.isNotBlank() && nextRev != brandRevision
        prefs.edit().apply {
            putString("server_name", configJson.optString("serverName", "HOLY CLASH"))
            putString("short_name", configJson.optString("shortName", "HOLY CLASH"))
            putString("tagline", configJson.optString("tagline", "Guild dashboard and control room"))
            putString("brand_revision", nextRev)
            if (revChanged) {
                putBoolean("intro_played_once", false)
            }
            apply()
        }
    }

    fun clearServerConnection() {
        prefs.edit().apply {
            remove("server_url")
            remove("brand_revision")
            putString("server_name", "HOLY CLASH")
            putString("short_name", "HOLY CLASH")
            putString("tagline", "Guild dashboard and control room")
            putBoolean("last_authenticated", false)
            putString("last_user_id", "anon")
            remove("pkce_verifier")
            apply()
        }
    }

    fun toBootJson(isDebug: Boolean): String {
        val fullMode = !introPlayedOnce
        val basePath = if (serverUrl.isBlank()) "" else (Uri.parse(serverUrl).path ?: "").trimEnd('/')
        return JSONObject().apply {
            put("serverUrl", serverUrl)
            put("basePath", basePath)
            put("serverName", serverName)
            put("shortName", shortName)
            put("tagline", tagline)
            put("brandRevision", brandRevision)
            put("fullMode", fullMode)
            put("introEnabled", introEnabled)
            put("muted", introMuted)
            put("lastAuthenticated", lastAuthenticated)
            put("lastUserId", lastUserId)
            put("appVersion", BuildConfig.VERSION_NAME)
            put("appVersionCode", BuildConfig.VERSION_CODE)
            put("supportedApiVersion", BuildConfig.SUPPORTED_API_VERSION)
            put("isDebug", isDebug)
        }.toString()
    }
}
