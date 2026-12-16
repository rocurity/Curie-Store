package com.curie.store

import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/** Addresses of the services the app talks to. */
object Cfg {
    const val STORE_BASE = "https://rocurity.github.io/Curie-Store/store/"
    const val STORE_API = "https://rocurity-store-api.rocurity.workers.dev"
    const val CURIE_API = "https://curie-id.rocurity.workers.dev"
    const val CURIE_PAGES = "https://curie-id.pages.dev"
    const val CURIE_CLIENT = "app_2t9eb4e5pm3tr57hdva7"
    /** Curie ID sends the browser back to the store page, which hands it to the app as rocuritystore://auth. */
    const val AUTH_SCHEME = "rocuritystore"
}

/** Links to files in the store's own public releases (icons and screenshots of uploaded apps). */
val ASSET_RE = Regex("https://github\\.com/[\\w.-]+/[\\w.-]+/releases/download/app-[^/]+/[^/]+")

class ApiResult(val code: Int, val json: JSONObject) {
    val ok: Boolean get() = code in 200..299
    val error: String get() = json.str("error_description").ifEmpty { json.str("error") }
}

/** Like optString, but a missing key or JSON null gives "" (never the text "null"). */
fun JSONObject.str(k: String): String = if (isNull(k)) "" else optString(k)

object Net {
    /** Blocking form POST (OAuth token endpoint). Call from a background thread. */
    fun form(url: String, fields: Map<String, String>): ApiResult {
        val c = URL(url).openConnection() as HttpURLConnection
        try {
            c.requestMethod = "POST"
            c.connectTimeout = 15000
            c.readTimeout = 20000
            c.setRequestProperty("Accept", "application/json")
            c.setRequestProperty("Content-Type", "application/x-www-form-urlencoded")
            c.doOutput = true
            val body = fields.entries.joinToString("&") {
                java.net.URLEncoder.encode(it.key, "UTF-8") + "=" + java.net.URLEncoder.encode(it.value, "UTF-8")
            }
            c.outputStream.use { it.write(body.toByteArray()) }
            val code = c.responseCode
            val text = (if (code < 400) c.inputStream else c.errorStream)?.bufferedReader()?.use { it.readText() } ?: ""
            val json = try { JSONObject(text) } catch (e: Exception) { JSONObject() }
            return ApiResult(code, json)
        } finally {
            c.disconnect()
        }
    }

    /** Blocking JSON request. Call from a background thread. */
    fun call(method: String, url: String, body: JSONObject? = null, token: String? = null): ApiResult {
        val c = URL(url).openConnection() as HttpURLConnection
        try {
            c.requestMethod = method
            c.connectTimeout = 15000
            c.readTimeout = 20000
            c.setRequestProperty("Accept", "application/json")
            if (token != null) c.setRequestProperty("Authorization", "Bearer $token")
            if (body != null) {
                c.doOutput = true
                c.setRequestProperty("Content-Type", "application/json")
                c.outputStream.use { it.write(body.toString().toByteArray()) }
            }
            val code = c.responseCode
            val text = (if (code < 400) c.inputStream else c.errorStream)?.bufferedReader()?.use { it.readText() } ?: ""
            val json = try { JSONObject(text) } catch (e: Exception) { JSONObject() }
            return ApiResult(code, json)
        } finally {
            c.disconnect()
        }
    }
}
