package com.pocketpod.app

import android.app.Activity
import android.content.Intent
import android.webkit.WebView
import androidx.activity.result.ActivityResult
import androidx.core.content.ContextCompat
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.lang.ref.WeakReference

@InvokeArg
class SaveFileArgs {
  var fileName: String = "FoYu.csv"
  var content: String = ""
  var mimeType: String = "text/csv"
}

@InvokeArg
class WidgetArgs {
  var title: String = ""
  var artist: String = ""
  var artworkUrl: String? = null
  var playing: Boolean = false
  var tint: String = ""
  var accent: String = ""
  var positionMs: Long = 0
  var durationMs: Long = 0
  var liked: Boolean = false
  var shuffle: Boolean = false
}

@InvokeArg
class AccountLoginArgs {
  var url: String = ""
  var script: String = ""
  var title: String = ""
}

@InvokeArg
class UpdateArgs {
  var url: String = ""
  var version: String = ""
}

/** Funciones nativas de FoYu: archivos, widgets y salida al segundo plano. */
@TauriPlugin
class MediaSessionPlugin(private val activity: Activity) : Plugin(activity) {
  private var pendingFileContent: String? = null
  private var page: WeakReference<WebView>? = null

  override fun load(webView: WebView) {
    super.load(webView)
    // La siguiente canción, el crossfade y los botones de la notificación
    // reproducen sin que la persona toque la pantalla.
    webView.settings.mediaPlaybackRequiresUserGesture = false
    page = WeakReference(webView)
    current = WeakReference(this)
    FoYuWidgets.refresh(activity)
    // Al desconectar audífonos o Bluetooth, Android avisa antes de que el
    // sonido salga por la bocina: se pausa como en cualquier reproductor.
    ContextCompat.registerReceiver(
      activity,
      noisy,
      android.content.IntentFilter(android.media.AudioManager.ACTION_AUDIO_BECOMING_NOISY),
      ContextCompat.RECEIVER_EXPORTED,
    )
  }

  private val noisy = object : android.content.BroadcastReceiver() {
    override fun onReceive(context: android.content.Context, intent: Intent) {
      runWidgetAction("pause")
    }
  }

  override fun onDestroy() {
    try { activity.unregisterReceiver(noisy) } catch (_: IllegalArgumentException) {}
    if (current?.get() === this) current = null
    FoYuWidgets.refresh(activity)
    super.onDestroy()
  }

  private fun runWidgetAction(action: String): Boolean {
    val view = page?.get() ?: return false
    view.post {
      view.evaluateJavascript("window.__foyuWidget && window.__foyuWidget('$action')", null)
    }
    return true
  }

  /** Muestra en los widgets lo que está sonando. */
  @Command
  fun updateWidget(invoke: Invoke) {
    val args = invoke.parseArgs(WidgetArgs::class.java)
    FoYuWidgets.update(
      activity,
      args.title,
      args.artist,
      args.artworkUrl.orEmpty(),
      args.playing,
      args.tint,
      args.accent,
      args.positionMs,
      args.durationMs,
      args.liked,
      args.shuffle,
    )
    invoke.resolve()
  }

  /** Abre el selector del sistema para que la persona elija dónde guardar. */
  @Command
  fun saveTextFile(invoke: Invoke) {
    val args = invoke.parseArgs(SaveFileArgs::class.java)
    pendingFileContent = args.content
    val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
      addCategory(Intent.CATEGORY_OPENABLE)
      type = args.mimeType
      putExtra(Intent.EXTRA_TITLE, args.fileName)
    }
    startActivityForResult(invoke, intent, "onSaveFilePicked")
  }

  @ActivityCallback
  fun onSaveFilePicked(invoke: Invoke, result: ActivityResult) {
    val content = pendingFileContent
    pendingFileContent = null
    val uri = result.data?.data
    if (result.resultCode != Activity.RESULT_OK || uri == null || content == null) {
      invoke.resolve(JSObject().put("saved", false))
      return
    }

    Thread {
      try {
        val stream = activity.contentResolver.openOutputStream(uri, "wt")
          ?: throw IllegalStateException("No se pudo abrir el archivo")
        stream.use { it.write(content.toByteArray(Charsets.UTF_8)) }
        invoke.resolve(JSObject().put("saved", true))
      } catch (error: Exception) {
        invoke.reject(error.message ?: "No se pudo guardar el archivo")
      }
    }.start()
  }

  companion object {
    private var current: WeakReference<MediaSessionPlugin>? = null

    fun isRunning(): Boolean = current?.get() != null

    private val ACTIONS = setOf("toggle", "play", "pause", "next", "previous", "rewind", "forward", "like", "shuffle")
    private val SEEK = Regex("^seek:\\d{1,6}$")

    fun sendWidgetAction(action: String): Boolean {
      if (action !in ACTIONS && !SEEK.matches(action)) return false
      return current?.get()?.runWidgetAction(action) == true
    }
  }

  /** Descarga la actualización y avisa el progreso a la app. */
  @Command
  fun downloadUpdate(invoke: Invoke) {
    val args = invoke.parseArgs(UpdateArgs::class.java)
    Thread {
      try {
        val file = FoYuUpdater.download(activity, args.url, args.version) { percent ->
          val view = page?.get() ?: return@download
          view.post {
            view.evaluateJavascript("window.__foyuUpdate && window.__foyuUpdate($percent)", null)
          }
        }
        invoke.resolve(JSObject().put("ready", file.exists()))
      } catch (error: Exception) {
        val message = error.message.orEmpty()
        invoke.reject(if (message.startsWith("update_")) message else "update_download_failed")
      }
    }.start()
  }

  /** Abre el instalador de Android, o el permiso para instalar si falta. */
  @Command
  fun installUpdate(invoke: Invoke) {
    val args = invoke.parseArgs(UpdateArgs::class.java)
    val file = FoYuUpdater.apkFile(activity, args.version)
    if (!file.exists()) {
      invoke.reject("update_missing")
      return
    }
    activity.runOnUiThread {
      try {
        if (!FoYuUpdater.canInstall(activity)) {
          FoYuUpdater.openInstallPermission(activity)
          invoke.resolve(JSObject().put("status", "permission"))
        } else {
          FoYuUpdater.install(activity, file)
          invoke.resolve(JSObject().put("status", "installing"))
        }
      } catch (_: Exception) {
        invoke.reject("update_install_failed")
      }
    }
  }

  /** Sale a la pantalla anterior sin detener la música. */
  @Command
  fun moveToBackground(invoke: Invoke) {
    activity.moveTaskToBack(true)
    invoke.resolve()
  }

  /**
   * Si la red actual no cobra por datos (Wi-Fi normal). La vista web no lo
   * sabe: informa el tipo de red como "unknown". Sin red, cuenta como medida.
   */
  @Command
  fun isNetworkUnmetered(invoke: Invoke) {
    val manager = activity.getSystemService(android.net.ConnectivityManager::class.java)
    val connected = manager?.activeNetwork != null
    invoke.resolve(JSObject().put("unmetered", connected && manager?.isActiveNetworkMetered == false))
  }

  // Inicio de sesión en la página oficial del servicio (Spotify, Apple Music).
  // El script de la página avisa navegando a https://foyu.capture/?d=...;
  // cada aviso responde a una llamada de accountLogin (Rust comprueba y vuelve a llamar).
  private var loginDialog: android.app.Dialog? = null
  private var loginWeb: WebView? = null
  private var loginPending: Invoke? = null
  private var loginQueued: String? = null

  private fun deliverLogin(data: String?) {
    val pending = loginPending
    if (pending == null) {
      if (data != null) loginQueued = data
      return
    }
    loginPending = null
    if (data == null) pending.reject("account_cancelled") else pending.resolve(JSObject().put("data", withCookies(data)))
  }

  // YouTube: las cookies protegidas solo las ve la app, no la página.
  private fun withCookies(data: String): String {
    val json = try { org.json.JSONObject(data) } catch (e: Exception) { return data }
    if (json.optString("kind") != "youtube") return data
    json.put("cookies", android.webkit.CookieManager.getInstance().getCookie("https://music.youtube.com") ?: "")
    return json.toString()
  }

  @Command
  fun accountLogin(invoke: Invoke) {
    val args = invoke.parseArgs(AccountLoginArgs::class.java)
    activity.runOnUiThread {
      loginPending?.reject("account_cancelled")
      loginPending = invoke
      loginQueued?.let { loginQueued = null; deliverLogin(it); return@runOnUiThread }
      if (loginDialog != null) return@runOnUiThread
      val web = WebView(activity)
      web.settings.javaScriptEnabled = true
      web.settings.domStorageEnabled = true
      // Google rechaza las vistas web que se delatan ("; wv" y el encabezado con el
      // nombre de la app); Spotify, con la versión de teléfono, manda a su app.
      val mobileUa = web.settings.userAgentString.replace("; wv", "").replace(Regex("""\s?Version/\d+(\.\d+)*"""), "")
      val desktopUa = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
      // Se inicia sesión como navegador de teléfono (Google rechaza uno de PC dentro de
      // un teléfono, también con "Continuar con Google" de Spotify). Ya con la sesión,
      // Spotify se abre como PC: su versión de teléfono no muestra el reproductor.
      web.settings.userAgentString = mobileUa
      val spotify = args.url.contains("spotify.com")
      if (androidx.webkit.WebViewFeature.isFeatureSupported(androidx.webkit.WebViewFeature.REQUESTED_WITH_HEADER_ALLOW_LIST)) {
        androidx.webkit.WebSettingsCompat.setRequestedWithHeaderOriginAllowList(web.settings, emptySet())
      }
      android.webkit.CookieManager.getInstance().setAcceptThirdPartyCookies(web, true)
      if (androidx.webkit.WebViewFeature.isFeatureSupported(androidx.webkit.WebViewFeature.DOCUMENT_START_SCRIPT)) {
        androidx.webkit.WebViewCompat.addDocumentStartJavaScript(web, args.script, setOf("*"))
      }
      web.webViewClient = object : android.webkit.WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: android.webkit.WebResourceRequest): Boolean {
          if (request.url.host == "foyu.capture") {
            deliverLogin(request.url.getQueryParameter("d"))
            return true
          }
          return false
        }

        override fun onPageFinished(view: WebView, url: String) {
          val signedIn = android.webkit.CookieManager.getInstance().getCookie("https://open.spotify.com")?.contains("sp_dc=") == true
          if (spotify && signedIn && view.settings.userAgentString != desktopUa) {
            view.settings.userAgentString = desktopUa
            view.loadUrl("https://open.spotify.com/collection/tracks")
          }
        }
      }
      val dialog = android.app.Dialog(activity, android.R.style.Theme_DeviceDefault_NoActionBar)
      dialog.setContentView(web)
      dialog.setTitle(args.title)
      dialog.setOnDismissListener {
        loginDialog = null
        loginWeb = null
        loginQueued = null
        web.destroy()
        deliverLogin(null)
      }
      loginDialog = dialog
      loginWeb = web
      dialog.show()
      web.loadUrl(args.url)
    }
  }

  @Command
  fun closeAccountLogin(invoke: Invoke) {
    activity.runOnUiThread {
      loginPending = null
      loginDialog?.setOnDismissListener(null)
      loginDialog?.dismiss()
      loginWeb?.destroy()
      loginWeb = null
      loginDialog = null
      loginQueued = null
      invoke.resolve()
    }
  }
}
