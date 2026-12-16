package com.curie.store

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.util.Base64
import android.view.Gravity
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.Toast
import org.json.JSONObject
import java.security.MessageDigest
import java.security.SecureRandom

/** The signed-in Curie ID account, kept on this phone. */
class Session(ctx: Context) {
    private val p = ctx.getSharedPreferences("curie", Context.MODE_PRIVATE)
    var token: String? = p.getString("token", null); private set
    var curieId: String = p.getString("curieId", "") ?: ""; private set
    var name: String = p.getString("name", "") ?: ""; private set
    var username: String = p.getString("username", "") ?: ""; private set
    val signedIn: Boolean get() = token != null

    fun set(token: String, curieId: String, name: String, username: String) {
        this.token = token; this.curieId = curieId; this.name = name; this.username = username
        p.edit().putString("token", token).putString("curieId", curieId).putString("name", name).putString("username", username).apply()
    }

    fun setNames(name: String, username: String) {
        this.name = name; this.username = username
        p.edit().putString("name", name).putString("username", username).apply()
    }

    fun clear() {
        token = null; curieId = ""; name = ""; username = ""
        p.edit().remove("token").remove("curieId").remove("name").remove("username").apply()
    }
}

/**
 * Curie ID sign-in (OAuth + PKCE), the same way the Rocurity Store website does it.
 *
 *   1. The app opens Curie ID's sign-in page in the browser.
 *   2. Curie ID sends the browser back to the store page with a one-time code.
 *   3. The store page hands the code to this app as rocuritystore://auth?code=...&state=...
 *   4. The app swaps the code for a token. The password never touches this app.
 *
 * The store website is the redirect target on purpose: it is already registered with Curie ID
 * as client "rocurity-store", so nothing has to change on the Curie ID side.
 */
class AuthUi(private val a: Activity, private val s: Session, private val pal: Pal, private val changed: () -> Unit) {
    private val prefs = a.getSharedPreferences("curie", Context.MODE_PRIVATE)
    private var sheet: Sheet? = null

    fun open() { if (s.signedIn) account() else signIn() }

    private fun fresh(): Sheet {
        sheet?.dismiss()
        val sh = Sheet(a, pal)
        sheet = sh
        sh.show()
        return sh
    }

    private fun title(t: String) = a.label(t, 20f, pal.ink, true)

    private fun b64u(b: ByteArray) = Base64.encodeToString(b, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
    private fun rnd(n: Int) = b64u(ByteArray(n).also { SecureRandom().nextBytes(it) })
    private fun s256(t: String) = b64u(MessageDigest.getInstance("SHA-256").digest(t.toByteArray(Charsets.US_ASCII)))

    private fun signIn() {
        val sh = fresh()
        val err = a.label("", 13f, pal.bad)
        val go = a.button("Continue with Curie ID", pal)
        val create = a.label("Create a Curie ID", 14f, pal.blue).apply {
            gravity = Gravity.CENTER
            setPadding(0, a.dp(8), 0, a.dp(8))
            setOnClickListener { a.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(Cfg.CURIE_PAGES))) }
        }
        go.setOnClickListener {
            try { startBrowser(sh) } catch (e: Exception) { err.text = "Could not open the browser" }
        }
        sh.add(title("Sign in with Curie ID"))
        sh.add(a.label("You sign in on Curie ID's own page, then come straight back here.", 14f, pal.mute), 8)
        sh.add(err, 8); sh.add(go, 14); sh.add(create, 10)
    }

    private fun startBrowser(sh: Sheet) {
        val verifier = rnd(48)
        val state = "app-" + rnd(16) // the store page sees "app-" and bounces the code back to this app
        prefs.edit().putString("pkce_verifier", verifier).putString("pkce_state", state).apply()
        val u = Uri.parse(Cfg.CURIE_PAGES + "/authorize.html").buildUpon()
            .appendQueryParameter("client_id", Cfg.CURIE_CLIENT)
            .appendQueryParameter("redirect_uri", Cfg.STORE_BASE)
            .appendQueryParameter("code_challenge", s256(verifier))
            .appendQueryParameter("code_challenge_method", "S256")
            .appendQueryParameter("state", state)
            .build()
        sh.clear()
        sh.add(title("Finish in your browser"))
        sh.add(ProgressBar(a), 16)
        sh.add(a.label("Sign in with Curie ID in the browser. You will come back here automatically.", 14f, pal.mute), 8)
        a.startActivity(Intent(Intent.ACTION_VIEW, u))
    }

    /** Called with rocuritystore://auth?code=...&state=... Returns true if the link was a Curie ID sign-in. */
    fun handleCallback(uri: Uri?): Boolean {
        if (uri == null || uri.scheme != Cfg.AUTH_SCHEME || uri.host != "auth") return false
        val verifier = prefs.getString("pkce_verifier", null)
        val state = prefs.getString("pkce_state", null)
        prefs.edit().remove("pkce_verifier").remove("pkce_state").apply() // one try per sign-in
        val code = uri.getQueryParameter("code")
        val error = uri.getQueryParameter("error_description") ?: uri.getQueryParameter("error")
        when {
            verifier == null || state == null || uri.getQueryParameter("state") != state -> fail("This sign-in did not start from this app. Please try again.")
            error != null -> fail(error)
            code.isNullOrEmpty() -> fail("Sign-in failed")
            else -> exchange(code, verifier)
        }
        return true
    }

    private fun fail(msg: String) {
        a.runOnUiThread {
            sheet?.dismiss()
            Toast.makeText(a, msg, Toast.LENGTH_LONG).show()
        }
    }

    private fun exchange(code: String, verifier: String) {
        Thread {
            try {
                val t = Net.form(Cfg.CURIE_API + "/oauth/token", mapOf(
                    "grant_type" to "authorization_code",
                    "code" to code,
                    "redirect_uri" to Cfg.STORE_BASE,
                    "client_id" to Cfg.CURIE_CLIENT,
                    "code_verifier" to verifier,
                ))
                val token = t.json.str("access_token")
                if (!t.ok || token.isEmpty()) { fail(t.error.ifEmpty { "Sign-in failed" }); return@Thread }
                val me = Net.call("GET", Cfg.CURIE_API + "/oauth/userinfo", null, token)
                if (!me.ok) { fail("Sign-in failed"); return@Thread }
                val name = me.json.str("name").ifEmpty { me.json.str("preferred_username") }
                a.runOnUiThread {
                    s.set(token, me.json.str("sub"), name, me.json.str("preferred_username"))
                    sheet?.dismiss()
                    changed()
                }
            } catch (e: Exception) {
                fail("Could not reach Curie ID. Check your connection.")
            }
        }.start()
    }

    private fun account() {
        val sh = fresh()
        sh.add(title(s.name.ifEmpty { "Curie ID" }))
        sh.add(a.label((if (s.username.isNotEmpty()) "@${s.username} · " else "") + s.curieId, 14f, pal.mute), 4)
        val row = LinearLayout(a)
        row.addView(a.button("Manage", pal, false).apply {
            setOnClickListener { a.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(Cfg.CURIE_PAGES + "/account.html"))) }
        }, LinearLayout.LayoutParams(0, -2, 1f).apply { rightMargin = a.dp(10) })
        row.addView(a.button("Sign out", pal).apply {
            setOnClickListener {
                val t = s.token
                if (t != null) Thread { try { Net.call("POST", Cfg.CURIE_API + "/auth/logout", null, t) } catch (_: Exception) { } }.start()
                s.clear(); sh.dismiss(); changed()
            }
        }, LinearLayout.LayoutParams(0, -2, 1f))
        sh.add(row, 18)
    }
}
