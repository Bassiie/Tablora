package nl.tablora.agent

import android.annotation.SuppressLint
import android.app.Activity
import android.app.ActivityManager
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.net.http.SslError
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.provider.Settings
import android.text.InputType
import android.view.Gravity
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.JsPromptResult
import android.webkit.JsResult
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import android.window.OnBackInvokedDispatcher

/** Full screen with the web app or the menu; in kiosk mode also the home screen of the tablet. */
class KioskActivity : Activity() {
    private val main = Handler(Looper.getMainLooper())
    private lateinit var frame: FrameLayout
    private lateinit var overlay: TextView
    private var checklist: View? = null
    private var lostScreen: LostScreen? = null
    private var lostAt = 0L
    private var web: WebView? = null
    private var bar: BrowserBar? = null
    private var barKind = "off"
    private var blockedScreen: View? = null
    private var errorScreen: View? = null
    private var pageDialog: AlertDialog? = null
    /** Last page that was opened by us or from the server; its address is always allowed. Also read by a thread of the browser. */
    @Volatile private var opened = ""
    /** Touched since the browsing data was cleared. After a restart we do not know, so then it counts as touched. */
    private var used = true
    private var shownHome: String? = null
    private var failed = false
    /** The page that did not respond; the browser itself then still has the address of the one before. */
    private var pending: String? = null
    private var taps = 0
    private var firstTap = 0L
    private var dialog: AlertDialog? = null
    private var shownMessage: String? = null

    private val leaveBlocked = Runnable { closeBlocked() }
    private val retry = Runnable { reload() }

    /** A server that is off gives no error; without a limit the WebView waits for minutes. */
    private val timeout = Runnable {
        web?.stopLoading()
        pending = opened
        fail(Prefs.offlineMessage.ifEmpty { getString(R.string.page_timeout) })
    }
    private val autoReload = object : Runnable {
        override fun run() {
            main.removeCallbacks(this)
            if (Prefs.autoReloadMin > 0) main.postDelayed(this, Prefs.autoReloadMin * 60_000)
            if (web?.url != null && !failed) reload()
        }
    }
    private var reloadMin = 0L
    private val idle = Runnable {
        // Another app is in front. Without the accessibility service we do not know whether it is being used.
        if (Prefs.kiosk && !resumed && RemoteService.instance != null && getSystemService(PowerManager::class.java).isInteractive) show(this)
        if (Prefs.clearOnIdle && used) clearWebData()
        else if (if (Prefs.launcher) menu == null else web?.url != Prefs.url) goHome()
    }
    private var resumed = false
    private var menu: Launcher? = null
    private var shownApps = emptyList<String>()

    val currentUrl get() = web?.url

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        instance = this
        setShowWhenLocked(true)
        setTurnScreenOn(true)
        frame = FrameLayout(this)
        overlay = TextView(this).apply {
            setTextColor(Color.WHITE)
            setBackgroundColor(Color.BLACK)
            textSize = 20f
            gravity = Gravity.CENTER
            setPadding(48, 48, 48, 48)
        }
        frame.addView(overlay)
        setContentView(frame)
        frame.setOnApplyWindowInsetsListener { v, insets ->
            val i = insets.getInsets(WindowInsets.Type.ime() or WindowInsets.Type.systemBars())
            v.setPadding(i.left, i.top, i.right, i.bottom)
            WindowInsets.CONSUMED
        }
        onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT) {
            if (Prefs.lost != null) return@registerOnBackInvokedCallback
            if (blockedScreen != null) closeBlocked()
            else if (web?.canGoBack() == true) web?.goBack()
            else if (Prefs.launcher && menu == null) goHome()
            else if (!Prefs.kiosk) moveTaskToBack(true)
        }
        MdmService.start(this)
        applyConfig()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        // Home button in kiosk mode.
        if (intent.hasCategory(Intent.CATEGORY_HOME) && (Prefs.launcher || web?.url != Prefs.url)) goHome()
    }

    override fun onResume() {
        super.onResume()
        resumed = true
        if (Prefs.offer != null) startActivity(Intent(this, PolicyComplianceActivity::class.java))
        applyConfig()
        onUserInteraction()
        if (dialog?.isShowing != true) showMessages()
    }

    override fun onPause() {
        resumed = false
        super.onPause()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        if (menu != null) goHome()
    }

    override fun onDestroy() {
        main.removeCallbacksAndMessages(null)
        dialog?.dismiss()
        closeWeb()
        if (instance === this) instance = null
        super.onDestroy()
    }

    override fun onUserInteraction() {
        MdmService.instance?.seen(wake = false)
        main.removeCallbacks(idle)
        val sec = Prefs.idleReturnSec
        if (sec > 0) main.postDelayed(idle, sec * 1000)
    }

    fun applyConfig() {
        val locked = getSystemService(ActivityManager::class.java).lockTaskModeState != ActivityManager.LOCK_TASK_MODE_NONE
        if (Prefs.kiosk && !locked && Policy.dpm(this).isLockTaskPermitted(packageName)) startLockTask()
        if (!Prefs.kiosk && locked) stopLockTask()

        setShowWhenLocked(Prefs.kiosk || !ScreenLock.wanted)
        // A lost tablet saves its battery, so it stays reachable longer.
        if (Prefs.keepScreenOn && Prefs.lost == null) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        window.insetsController?.apply {
            systemBarsBehavior = WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            show(WindowInsets.Type.systemBars())
            // The menu needs the back and home buttons to return from a page.
            val status = if (Prefs.showStatusBar && Prefs.lost == null) 0 else WindowInsets.Type.statusBars()
            val navigation = if (Prefs.launcher && Prefs.lost == null) 0 else WindowInsets.Type.navigationBars()
            hide(status or navigation)
        }
        if (showLost()) return
        if (reloadMin != Prefs.autoReloadMin) {
            reloadMin = Prefs.autoReloadMin
            main.removeCallbacks(autoReload)
            if (reloadMin > 0) main.postDelayed(autoReload, reloadMin * 60_000)
        }
        web?.settings?.let(::webSettings)
        showBar()
        web?.let { check(it, it.url) }
        showChecklist()

        val home = homeKey()
        if (home.isEmpty()) {
            closeMenu()
            status(
                when {
                    Prefs.server.isEmpty() -> getString(R.string.not_set_up)
                    !Prefs.enrolled -> getString(R.string.enrolling, Prefs.server)
                    else -> getString(R.string.no_start_page)
                },
            )
        } else if (home != shownHome || (menu != null && shownApps != installedApps())) {
            shownHome = home
            goHome()
        }
        web?.setInitialScale(scale())
        onUserInteraction()
    }

    /** An image for the menu may have arrived. */
    fun refreshMenu() {
        if (menu == null || shownHome == homeKey()) return
        shownHome = homeKey()
        goHome()
    }

    private fun homeKey() = if (Prefs.launcher) "menu ${Prefs.launcherTitle} ${Prefs.url} ${Prefs.launcherLinks} ${Look.key}" else Prefs.url

    /** Replaces the page or menu while the tablet is lost; afterwards applyConfig builds the start screen again. */
    private fun showLost(): Boolean {
        val info = Prefs.lost
        if (lostScreen != null && lostAt == info?.at) return true
        lostScreen?.let(frame::removeView)
        lostScreen = null
        if (info == null) return false
        lostAt = info.at
        shownHome = null
        dialog?.dismiss()
        main.removeCallbacksAndMessages(null)
        reloadMin = 0
        checklist?.let(frame::removeView)
        checklist = null
        closeMenu()
        closeWeb()
        blockedScreen?.let(frame::removeView)
        blockedScreen = null
        lostScreen = LostScreen(this, info).also { frame.addView(it, FrameLayout.LayoutParams(-1, -1)) }
        return true
    }

    private fun scale(): Int {
        val zoom = Prefs.zoom
        return if (zoom == 100) 0 else (zoom * resources.displayMetrics.density).toInt()
    }

    private fun status(text: String?) {
        overlay.text = text
        overlay.visibility = if (text == null) View.GONE else View.VISIBLE
        overlay.bringToFront()
        clearError()
        checklist?.bringToFront()
    }

    private fun clearError() {
        errorScreen?.let(frame::removeView)
        errorScreen = null
    }

    fun load(url: String) {
        if (Prefs.lost != null) return
        main.removeCallbacks(retry)
        main.removeCallbacks(timeout)
        main.postDelayed(timeout, Prefs.loadTimeoutSec * 1000)
        failed = false
        pending = null
        // The error stays until there really is a page, so it does not flicker with every attempt.
        if (web?.url == null && errorScreen == null) status(getString(R.string.page_loading))
        closeMenu()
        clearBlocked()
        pageDialog?.dismiss()
        opened = url
        val view = web ?: createWeb().also { web = it }
        showBar()
        view.loadUrl(url)
    }

    fun goHome() {
        if (Prefs.lost != null) return
        if (Prefs.launcher) showLauncher() else if (Prefs.url.isNotEmpty()) load(Prefs.url)
    }

    private fun closeWeb() {
        pageDialog?.dismiss()
        web?.let { frame.removeView(it); it.destroy() }
        web = null
        pending = null
        clearError()
        showBar()
    }

    private fun showBar() {
        val want = if (web == null) "off" else Prefs.browserBar
        if (want == barKind) return
        barKind = want
        bar?.let(frame::removeView)
        bar = if (want == "off") null else BrowserBar(this, want == "address", { web }, ::reload, ::goHome).also {
            frame.addView(it, 1, FrameLayout.LayoutParams(-1, it.size))
        }
        web?.let {
            it.layoutParams = FrameLayout.LayoutParams(-1, -1).apply { topMargin = bar?.size ?: 0 }
            bar?.update(it, it.url)
        }
    }

    private fun installedApps() = Prefs.allowedApps.filter { packageManager.getLaunchIntentForPackage(it) != null }

    private fun closeMenu() {
        menu?.let(frame::removeView)
        menu = null
    }

    private fun showLauncher() {
        main.removeCallbacks(retry)
        main.removeCallbacks(timeout)
        failed = false
        closeWeb()
        clearBlocked()
        closeMenu()
        status(null)
        shownApps = installedApps()
        menu = Launcher(this, resources.displayMetrics.widthPixels, resources.displayMetrics.heightPixels, ::load, ::openApp)
        frame.addView(menu, FrameLayout.LayoutParams(-1, -1))
        checklist?.bringToFront()
        MdmService.instance?.stateSoon()
    }

    private fun openApp(pkg: String) {
        try {
            startActivity(packageManager.getLaunchIntentForPackage(pkg)?.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) ?: return)
        } catch (e: ActivityNotFoundException) {
            Toast.makeText(this, R.string.not_available, Toast.LENGTH_SHORT).show()
        }
    }

    fun reload() {
        val url = pending ?: web?.url
        if (url == null || url == "about:blank") goHome() else load(url)
    }

    /** Closing the page also ends its history. */
    fun clearWebData() {
        used = false
        main.removeCallbacks(retry)
        main.removeCallbacks(timeout)
        closeWeb()
        WebData.clear(this) { if (!isDestroyed) goHome() }
    }

    // ---------- pages that are not allowed ----------
    private fun rules() = WebRules(Prefs.allowedUrls, Prefs.blockedUrls, Prefs.allowedHosts, ownPages())
    private fun ownPages() = listOf(Prefs.url) + Prefs.launcherLinks.map { it.second }

    private fun allowed(url: Uri): Boolean {
        val rules = rules()
        return if (rules.active) rules.allows(url.toString()) else hostAllowed(url.host)
    }

    /** For what the browser does not ask about first: forms, going back, and pages that change their own address. Only with the finer rules. */
    private fun forbidden(url: String?): Boolean {
        if (url == null || !url.startsWith("http")) return false
        val rules = rules()
        return rules.active && !rules.allows(url) && url.substringBefore('#').trimEnd('/') != opened.substringBefore('#').trimEnd('/')
    }

    /** Closes a page that should not be open. Later, because the browser is still busy with it. */
    private fun check(view: WebView, url: String?) {
        if (forbidden(url)) main.post { if (web === view && forbidden(view.url)) blocked(leave = true) }
    }

    /** [leave] when the page behind it has to go; otherwise only a link was refused. */
    private fun blocked(leave: Boolean) {
        if (!leave && Prefs.blockedMessage.isEmpty()) return Toast.makeText(this, R.string.page_forbidden, Toast.LENGTH_SHORT).show()
        if (leave) {
            main.removeCallbacks(retry)
            main.removeCallbacks(timeout)
            closeWeb()
            status(null)
        }
        clearBlocked()
        blockedScreen = BlockedScreen(this, if (leave) R.string.to_start else R.string.close, ::closeBlocked)
        frame.addView(blockedScreen, FrameLayout.LayoutParams(-1, -1))
        checklist?.bringToFront()
        // Nobody may be there to press the button.
        main.postDelayed(leaveBlocked, 30_000)
    }

    private fun clearBlocked() {
        main.removeCallbacks(leaveBlocked)
        blockedScreen?.let(frame::removeView)
        blockedScreen = null
    }

    private fun closeBlocked() {
        clearBlocked()
        if (web == null) goHome()
    }

    private fun isHome(url: String) = url.substringBefore('#').trimEnd('/').equals(Prefs.url.substringBefore('#').trimEnd('/'), ignoreCase = true)

    private fun fail(text: String) {
        failed = true
        main.removeCallbacks(timeout)
        clearError()
        errorScreen = ErrorScreen(this, text, Prefs.retrySec, ::reload).also { frame.addView(it, FrameLayout.LayoutParams(-1, -1)) }
        checklist?.bringToFront()
        main.removeCallbacks(retry)
        main.postDelayed(retry, Prefs.retrySec * 1000)
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun createWeb() = WebView(this).apply {
        setBackgroundColor(Color.BLACK)
        settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            useWideViewPort = true
            loadWithOverviewMode = true
        }
        webSettings(settings)
        setInitialScale(scale())
        webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (request.url.scheme != "http" && request.url.scheme != "https") return true
                if (!request.isForMainFrame || allowed(request.url)) return false
                blocked(leave = false)
                return true
            }

            /** Stops a form before it is sent. The empty answer opens as a page, and doUpdateVisitedHistory closes that. */
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                if (request.isForMainFrame && forbidden(request.url.toString())) WebResourceResponse("text/plain", "utf-8", "".byteInputStream()) else null

            /** Every change of address, also by a script or by going back. */
            override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
                bar?.update(view, url)
                check(view, url)
            }

            override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) = check(view, url)

            // Only hide once there really is a new page, not already during a retry.
            override fun onPageCommitVisible(view: WebView, url: String) {
                main.removeCallbacks(timeout)
                if (!failed) status(null)
            }

            override fun onPageFinished(view: WebView, url: String) {
                CookieManager.getInstance().flush()
                MdmService.instance?.stateSoon()
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (request.isForMainFrame) fail(Prefs.offlineMessage.ifEmpty { getString(R.string.page_unreachable, error.description) })
            }

            /** The server answers, but the start page is not there. Other pages show their own message, and so does one that asks to log in. */
            override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
                if (!request.isForMainFrame || request.method != "GET" || !isHome(request.url.toString())) return
                val code = response.statusCode
                if (code == 404 || code == 410) fail(Prefs.offlineMessage.ifEmpty { getString(R.string.page_missing, code) })
                else if (code >= 500) fail(Prefs.offlineMessage.ifEmpty { getString(R.string.page_server_error, code) })
            }

            override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
                handler.cancel()
                fail(getString(R.string.page_certificate))
            }

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                closeWeb()
                main.postDelayed({ goHome() }, 1000)
                return true
            }
        }
        webChromeClient = object : WebChromeClient() {
            /** Camera and microphone only for the configured start page. */
            override fun onPermissionRequest(request: PermissionRequest) {
                val home = Uri.parse(Prefs.url)
                val same = request.origin.scheme == home.scheme && request.origin.host == home.host && request.origin.port == home.port
                val granted = request.resources.filter {
                    (it == PermissionRequest.RESOURCE_VIDEO_CAPTURE && Prefs.webCamera) ||
                        (it == PermissionRequest.RESOURCE_AUDIO_CAPTURE && Prefs.webMicrophone)
                }
                if (same && granted.isNotEmpty()) request.grant(granted.toTypedArray()) else request.deny()
            }

            override fun onJsAlert(view: WebView, url: String?, message: String?, result: JsResult) = ask(view, url, message, result, false)
            override fun onJsConfirm(view: WebView, url: String?, message: String?, result: JsResult) = ask(view, url, message, result, true)
            override fun onJsPrompt(view: WebView, url: String?, message: String?, value: String?, result: JsPromptResult) = ask(view, url, message, result, true, value.orEmpty())

            /** A page may not hold up leaving when we open something else. */
            override fun onJsBeforeUnload(view: WebView, url: String?, message: String?, result: JsResult): Boolean {
                if (Prefs.webDialogs && !main.hasCallbacks(timeout)) return ask(view, url, message, result, true)
                result.confirm()
                return true
            }
        }
        setOnLongClickListener { !Prefs.webSelection }
        frame.addView(this, 0, FrameLayout.LayoutParams(-1, -1))
    }

    private fun ask(view: WebView, url: String?, message: String?, result: JsResult, choice: Boolean, start: String? = null): Boolean {
        if (Prefs.webDialogs && web === view && !isFinishing) pageDialog = WebData.dialog(this, url, message, result, choice, start)
        else result.cancel()
        return true
    }

    private fun webSettings(s: WebSettings) {
        s.mediaPlaybackRequiresUserGesture = !Prefs.autoplay
        s.builtInZoomControls = Prefs.pinchZoom
        s.displayZoomControls = false
        val agent = Prefs.userAgent.ifEmpty { WebSettings.getDefaultUserAgent(this) }
        if (s.userAgentString != agent) s.userAgentString = agent
    }

    private fun hostAllowed(host: String?): Boolean {
        val allowed = Prefs.allowedHosts
        return allowed.isEmpty() || ownPages().any { Uri.parse(it).host.equals(host, ignoreCase = true) } || allowed.any { it.equals(host, ignoreCase = true) }
    }

    // ---------- finishing permissions after setup with a QR code ----------
    private fun showChecklist() {
        checklist?.let(frame::removeView)
        checklist = null
        if (Prefs.setupDone || !Prefs.enrolled) return
        val steps = Setup.missing(this)
        if (steps.isEmpty()) return finishSetup()
        val pad = (24 * resources.displayMetrics.density).toInt()
        val list = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(pad, pad, pad, pad)
            addView(TextView(context).apply {
                setText(R.string.checklist_title)
                textSize = 20f
                setTextColor(Color.WHITE)
                setPadding(0, 0, 0, pad)
            })
            for (s in steps) addView(Button(context).apply {
                text = s.label
                isAllCaps = false
                setOnClickListener {
                    try { startActivity(s.intent) } catch (e: ActivityNotFoundException) {
                        Toast.makeText(context, R.string.not_available, Toast.LENGTH_LONG).show()
                    }
                }
            })
            addView(Button(context, null, android.R.attr.borderlessButtonStyle).apply {
                setText(R.string.skip)
                isAllCaps = false
                setOnClickListener { finishSetup() }
            })
        }
        checklist = ScrollView(this).apply {
            setBackgroundColor(Color.BLACK)
            isFillViewport = true
            addView(list)
        }
        frame.addView(checklist, FrameLayout.LayoutParams(-1, -1))
    }

    private fun finishSetup() {
        Prefs.setupDone = true
        Policy.apply(this)
        MdmService.instance?.onRemoteReady()
        main.post { applyConfig() }
    }

    // ---------- admin menu: tapping in the configured corner ----------
    /** The volume buttons do not silence the alarm of a lost tablet. */
    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        used = true
        return (Prefs.lost != null && event.keyCode in VOLUME_KEYS) || super.dispatchKeyEvent(event)
    }

    override fun dispatchTouchEvent(ev: MotionEvent): Boolean {
        used = true
        if (Prefs.lost == null && ev.actionMasked == MotionEvent.ACTION_DOWN) {
            val edge = 64 * resources.displayMetrics.density
            val corner = Prefs.unlockCorner
            val x = if (corner.endsWith("r")) frame.width - ev.x else ev.x
            val y = if (corner.startsWith("b")) frame.height - ev.y else ev.y
            if (x < edge && y < edge) {
                if (SystemClock.elapsedRealtime() - firstTap > 600L * Prefs.unlockTaps) { taps = 0; firstTap = SystemClock.elapsedRealtime() }
                if (++taps >= Prefs.unlockTaps) { taps = 0; askPin() }
            } else taps = 0
        }
        return super.dispatchTouchEvent(ev)
    }

    private fun showDialog(b: AlertDialog.Builder) {
        dialog?.dismiss()
        shownMessage = null
        dialog = b.show()
    }

    private fun askPin() {
        if (Prefs.lost != null) return
        if (Prefs.pin.isEmpty()) return showMenu()
        val wait = Prefs.pinWait
        if (wait > 0) return Toast.makeText(this, getString(R.string.too_many, wait / 1000 + 1), Toast.LENGTH_LONG).show()
        val input = EditText(this).apply { inputType = InputType.TYPE_CLASS_NUMBER or InputType.TYPE_NUMBER_VARIATION_PASSWORD }
        showDialog(
            AlertDialog.Builder(this).setTitle(R.string.pin).setView(input).setNegativeButton(R.string.cancel, null)
                .setPositiveButton("OK") { _, _ ->
                    if (input.text.toString() == Prefs.pin) { Prefs.rightPin(); showMenu() } else {
                        Prefs.wrongPin()
                        Toast.makeText(this, R.string.wrong_pin, Toast.LENGTH_SHORT).show()
                    }
                    MdmService.instance?.stateSoon()
                },
        )
    }

    private fun showMenu() {
        if (Prefs.lost != null) return
        val kiosk = Prefs.kioskWanted
        val items = buildList<Pair<String, () -> Unit>> {
            add(getString(R.string.reload) to { reload() })
            add(getString(R.string.to_start) to { goHome() })
            if (kiosk && !Prefs.unlocked) add(getString(R.string.unlock) to { setUnlocked(true) })
            if (kiosk && Prefs.unlocked) add(getString(R.string.relock) to { setUnlocked(false) })
            if (!Prefs.kiosk) (Setup.missing(this@KioskActivity) + Setup.optional(this@KioskActivity)).forEach { s -> add(s.label to { startActivity(s.intent) }) }
            if (!Prefs.kiosk) add(getString(R.string.android_settings) to { startActivity(Intent(Settings.ACTION_SETTINGS)) })
        }
        showDialog(
            AlertDialog.Builder(this).setTitle("Tablora ${BuildConfig.VERSION_NAME}")
                .setItems(items.map { it.first }.toTypedArray()) { _, i -> items[i].second() }.setNegativeButton(R.string.close, null),
        )
    }

    private fun setUnlocked(value: Boolean) {
        Prefs.unlocked = value
        unlockChanged(this)
    }

    /** The newest unread message first; the others follow once it is closed. */
    fun showMessages() {
        if (Prefs.lost != null || isFinishing || isDestroyed) return
        val m = Messages.onTop().lastOrNull() ?: return
        if (dialog?.isShowing == true && shownMessage == m.id) return
        val close = { status: String ->
            Messages.mark(this, m.id, status)
            showMessages()
        }
        showDialog(
            AlertDialog.Builder(this).setMessage(m.text).setPositiveButton("OK") { _, _ -> close(Messages.READ) }
                .setOnCancelListener { close(Messages.DISMISSED) },
        )
        shownMessage = m.id
    }

    companion object {
        @SuppressLint("StaticFieldLeak")
        var instance: KioskActivity? = null
        private val VOLUME_KEYS = setOf(KeyEvent.KEYCODE_VOLUME_UP, KeyEvent.KEYCODE_VOLUME_DOWN, KeyEvent.KEYCODE_VOLUME_MUTE)

        fun show(ctx: Context) = ctx.startActivity(Intent(ctx, KioskActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))

        fun refresh() { instance?.applyConfig() }

        /** After changing [Prefs.unlocked]; also works when this screen is not open. */
        fun unlockChanged(ctx: Context) {
            if (Prefs.unlocked && !Prefs.kiosk) instance?.stopLockTask()
            Policy.apply(ctx)
            refresh()
            MdmService.instance?.scheduleRelock()
            MdmService.instance?.stateSoon()
        }
    }
}
