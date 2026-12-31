package com.holyclash.dashboard

import android.content.Context
import android.net.Uri
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import java.io.IOException

class AssetInterceptor(
    private val context: Context,
    private val store: AppConfigStore,
) {
    companion object {
        const val LOCAL_HOST = "holyclash.local"

        private val PAGE_ROUTES = setOf(
            "/",
            "/dashboard",
            "/members",
            "/analytics",
            "/bot",
            "/moderation",
            "/events",
            "/profile",
            "/settings",
            "/sessions",
            "/owner",
            "/roles",
            "/users",
            "/user-detail",
            "/console",
            "/languages",
            "/warboard",
            "/warboard/logs",
            "/warboard/dm",
            "/my-hero-images",
            "/flag-calls",
            "/attack-plans",
            "/widgets",
            "/security-notice"
        )

        private val PLAYER_HEROES_REGEX = Regex("^/api/warboard/player/[^/]+/[^/]+/heroes$")
    }

    fun shouldIntercept(request: WebResourceRequest): WebResourceResponse? {
        if (!request.method.equals("GET", ignoreCase = true)) return null
        val url = request.url ?: return null
        val host = url.host?.lowercase() ?: return null

        val matchesLocal = host == LOCAL_HOST
        val matchesServer = isConfiguredServerOrigin(url)
        if (!matchesLocal && !matchesServer) return null

        val rawPath = url.path ?: "/"
        val basePath = if (matchesServer) configuredBasePath() else ""
        val strippedPath = if (basePath.isNotEmpty() && (rawPath == basePath || rawPath.startsWith("$basePath/"))) {
            rawPath.removePrefix(basePath).ifEmpty { "/" }
        } else {
            rawPath
        }
        val path = if (strippedPath.length > 1) strippedPath.trimEnd('/') else strippedPath

        // 1. App-internal assets (/__app/*)
        if (path == "/__app/entry") {
            return openAssetResponse("app/intro.html")
        }
        if (path.startsWith("/__app/")) {
            val rel = path.removePrefix("/__app/")
            if (rel.contains("..")) return null
            return openAssetResponse("app/$rel")
        }

        // 2. Bundled EJS templates & static web assets (one source of truth from public/)
        if (path == "/app-templates.js") return openAssetResponse("web/app-templates.js")
        if (path == "/socket.io/socket.io.js") return openAssetResponse("web/socket.io/socket.io.js")
        if (path == "/offline.html") return openAssetResponse("web/offline.html")
        if (
            path.startsWith("/css/") ||
            path.startsWith("/js/") ||
            path.startsWith("/icons/") ||
            path.startsWith("/images/") ||
            path.startsWith("/vendor/")
        ) {
            if (path.contains("..")) return null
            return openAssetResponse("web${path}")
        }

        // 3. Page shell interception (never intercept X-App-Data / X-App-Client fetches or __fallback=1)
        val headers = request.requestHeaders ?: emptyMap()
        val isAppDataCall = headers.entries.any { (k, v) ->
            (k.equals("X-App-Data", true) || k.equals("X-App-Client", true)) && v == "1"
        }
        val accept = headers.entries.firstOrNull { it.key.equals("Accept", true) }?.value ?: ""
        val isHtmlNav = accept.contains("text/html", ignoreCase = true) || request.isForMainFrame
        val isFallback = url.getQueryParameter("__fallback") == "1"

        if (!isAppDataCall && !isFallback && isHtmlNav && isPageRoute(path)) {
            return openAssetResponse("app/page-shell.html")
        }

        return null
    }

    private fun isPageRoute(path: String): Boolean {
        return PAGE_ROUTES.contains(path) || PLAYER_HEROES_REGEX.matches(path)
    }

    private fun configuredBasePath(): String {
        val saved = store.serverUrl
        if (saved.isBlank()) return ""
        return (Uri.parse(saved).path ?: "").trimEnd('/')
    }

    private fun isConfiguredServerOrigin(url: Uri): Boolean {
        val saved = store.serverUrl
        if (saved.isBlank()) return false
        val savedUri = Uri.parse(saved)
        val savedPort = effectivePort(savedUri)
        val reqPort = effectivePort(url)
        return savedUri.scheme.equals(url.scheme, ignoreCase = true) &&
            savedUri.host.equals(url.host, ignoreCase = true) &&
            savedPort == reqPort
    }

    private fun effectivePort(uri: Uri): Int {
        if (uri.port != -1) return uri.port
        return if (uri.scheme.equals("https", ignoreCase = true)) 443 else 80
    }

    private fun openAssetResponse(assetPath: String): WebResourceResponse? {
        return try {
            val stream = context.assets.open(assetPath)
            val mime = guessMime(assetPath)
            val encoding = if (isTextMime(mime)) "UTF-8" else null
            WebResourceResponse(
                mime,
                encoding,
                200,
                "OK",
                mapOf("Cache-Control" to "no-cache"),
                stream
            )
        } catch (_: IOException) {
            null
        }
    }

    private fun guessMime(path: String): String {
        val lower = path.lowercase()
        return when {
            lower.endsWith(".html") -> "text/html"
            lower.endsWith(".js") -> "application/javascript"
            lower.endsWith(".css") -> "text/css"
            lower.endsWith(".json") -> "application/json"
            lower.endsWith(".svg") -> "image/svg+xml"
            lower.endsWith(".png") -> "image/png"
            lower.endsWith(".jpg") || lower.endsWith(".jpeg") -> "image/jpeg"
            lower.endsWith(".webp") -> "image/webp"
            lower.endsWith(".woff2") -> "font/woff2"
            lower.endsWith(".woff") -> "font/woff"
            lower.endsWith(".ttf") -> "font/ttf"
            else -> "application/octet-stream"
        }
    }

    private fun isTextMime(mime: String): Boolean {
        return mime.startsWith("text/") ||
            mime == "application/javascript" ||
            mime == "application/json" ||
            mime == "image/svg+xml"
    }
}
