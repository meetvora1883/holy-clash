package com.holyclash.dashboard

import android.content.Context
import android.net.Uri
import android.util.Base64
import androidx.browser.customtabs.CustomTabsIntent
import java.security.MessageDigest
import java.security.SecureRandom

class AuthPkceManager(
    private val context: Context,
    private val store: AppConfigStore,
) {
    fun launchDiscordCustomTab(remember: Boolean) {
        val baseUrl = store.serverUrl
        if (baseUrl.isBlank()) return

        val random = SecureRandom()
        val bytes = ByteArray(32)
        random.nextBytes(bytes)
        val verifier = Base64.encodeToString(bytes, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
        val digest = MessageDigest.getInstance("SHA-256").digest(verifier.toByteArray(Charsets.US_ASCII))
        val challenge = Base64.encodeToString(digest, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)

        store.pkceVerifier = verifier

        val authUri = Uri.parse(baseUrl).buildUpon()
            .appendEncodedPath("auth/discord")
            .appendQueryParameter("app", "1")
            .appendQueryParameter("code_challenge", challenge)
            .appendQueryParameter("remember", if (remember) "1" else "0")
            .build()

        val customTabs = CustomTabsIntent.Builder()
            .setShowTitle(true)
            .build()
        customTabs.launchUrl(context, authUri)
    }

    fun consumeVerifier(): String = store.pkceVerifier.also { store.pkceVerifier = "" }
}
