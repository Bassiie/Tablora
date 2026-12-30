package nl.tablora.agent

import android.annotation.SuppressLint
import android.app.AlertDialog
import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Color
import android.net.Uri
import android.text.InputType
import android.text.TextUtils
import android.view.Gravity
import android.webkit.CookieManager
import android.webkit.JsPromptResult
import android.webkit.JsResult
import android.webkit.WebStorage
import android.webkit.WebView
import android.widget.Button
import android.widget.EditText
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView

/** Bar above a web page. The address can only be read, because typing one would lead anywhere. */
@SuppressLint("ViewConstructor")
class BrowserBar(ctx: Context, address: Boolean, web: () -> WebView?, reload: () -> Unit, home: () -> Unit) : LinearLayout(ctx) {
    val size = (48 * resources.displayMetrics.density).toInt()
    private val back = button(R.drawable.ic_back, R.string.back) { web()?.let { if (it.canGoBack()) it.goBack() } }
    private val forward = button(R.drawable.ic_forward, R.string.forward) { web()?.let { if (it.canGoForward()) it.goForward() } }
    private val text = if (address) TextView(ctx) else null

    init {
        gravity = Gravity.CENTER_VERTICAL
        isClickable = true // touches do not reach the page behind it
        setBackgroundColor(Color.rgb(18, 22, 21))
        button(R.drawable.ic_reload, R.string.reload, reload)
        button(R.drawable.ic_home, R.string.to_start, home)
        text?.apply {
            setTextColor(Color.LTGRAY)
            textSize = 15f
            isSingleLine = true
            ellipsize = TextUtils.TruncateAt.END
            setPadding(size / 4, 0, size / 4, 0)
            this@BrowserBar.addView(this, LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f))
        }
    }

    private fun button(icon: Int, label: Int, click: () -> Unit) = ImageButton(context, null, android.R.attr.borderlessButtonStyle).apply {
        setImageResource(icon)
        imageTintList = ColorStateList(arrayOf(intArrayOf(android.R.attr.state_enabled), intArrayOf()), intArrayOf(Color.WHITE, Color.DKGRAY))
        contentDescription = context.getString(label)
        setOnClickListener { click() }
        this@BrowserBar.addView(this, LayoutParams((56 * resources.displayMetrics.density).toInt(), LayoutParams.MATCH_PARENT))
    }

    fun update(web: WebView, url: String?) {
        back.isEnabled = web.canGoBack()
        forward.isEnabled = web.canGoForward()
        text?.text = url
    }
}

/** Shown instead of a page that is not allowed. */
@SuppressLint("ViewConstructor")
class BlockedScreen(ctx: Context, button: Int, close: () -> Unit) : ScrollView(ctx) {
    init {
        val pad = (32 * resources.displayMetrics.density).toInt()
        setBackgroundColor(Color.BLACK)
        isFillViewport = true
        isClickable = true
        addView(LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(pad, pad, pad, pad)
            addView(TextView(ctx).apply {
                text = Prefs.blockedMessage.ifEmpty { ctx.getString(R.string.page_forbidden) }
                textSize = 22f
                gravity = Gravity.CENTER
                setTextColor(Color.WHITE)
                setPadding(0, 0, 0, pad)
            })
            addView(Button(ctx).apply {
                setText(button)
                isAllCaps = false
                setOnClickListener { close() }
            }, LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT))
        })
    }
}

/** Instead of the error page of the browser, when a page cannot be opened. It goes away by itself once an attempt succeeds. */
@SuppressLint("ViewConstructor")
class ErrorScreen(ctx: Context, message: String, retrySec: Long, retry: () -> Unit) : ScrollView(ctx) {
    init {
        val dp = resources.displayMetrics.density
        val pad = (32 * dp).toInt()
        setBackgroundColor(Color.rgb(18, 22, 21))
        isFillViewport = true
        isClickable = true
        addView(LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(pad, pad, pad, pad)
            fun line(value: String, size: Float, color: Int, below: Int) = addView(TextView(ctx).apply {
                text = value
                textSize = size
                gravity = Gravity.CENTER
                setTextColor(color)
                setPadding(0, 0, 0, below)
            })
            addView(ImageView(ctx).apply { setImageResource(R.drawable.logo); contentDescription = "Tablora" }, LinearLayout.LayoutParams((96 * dp).toInt(), (96 * dp).toInt()).apply { bottomMargin = pad })
            line(ctx.getString(R.string.page_error_title), 26f, Color.WHITE, pad / 2)
            line(message, 18f, Color.WHITE, pad / 2)
            line(ctx.getString(R.string.page_retry, retrySec), 15f, Color.LTGRAY, pad)
            addView(Button(ctx).apply {
                setText(R.string.retry_now)
                isAllCaps = false
                setOnClickListener { retry() }
            }, LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT))
        })
    }
}

object WebData {
    /** Without an own dialog Android shows one that stays on the screen when the page is already gone. */
    fun dialog(ctx: Context, url: String?, message: String?, result: JsResult, choice: Boolean, start: String? = null): AlertDialog {
        val input = start?.let { EditText(ctx).apply { inputType = InputType.TYPE_CLASS_TEXT; setText(it) } }
        val b = AlertDialog.Builder(ctx).setTitle(url?.let(Uri::parse)?.host.orEmpty()).setMessage(message)
            .setPositiveButton(android.R.string.ok) { _, _ -> if (result is JsPromptResult && input != null) result.confirm(input.text.toString()) else result.confirm() }
            // The page waits for an answer, however the dialog ends. After a choice this does nothing.
            .setOnDismissListener { result.cancel() }
        if (input != null) b.setView(input)
        if (choice) b.setNegativeButton(android.R.string.cancel, null)
        return b.show()
    }

    /** Close the page first; it could write something back. [done] follows once the cookies are gone. */
    fun clear(ctx: Context, done: () -> Unit) {
        WebStorage.getInstance().deleteAllData()
        // The cache belongs to the app, but Android only offers it through a view.
        WebView(ctx).run { clearCache(true); destroy() }
        CookieManager.getInstance().run { removeAllCookies { flush(); done() } }
    }
}
