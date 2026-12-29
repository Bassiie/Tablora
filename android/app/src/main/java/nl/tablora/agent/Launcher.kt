package nl.tablora.agent

import android.annotation.SuppressLint
import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.text.format.DateFormat
import android.view.Gravity
import android.view.View
import android.widget.FrameLayout
import android.widget.GridLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextClock
import android.widget.TextView

/** Menu with the apps and web pages that are allowed in the kiosk. */
@SuppressLint("ViewConstructor")
class Launcher(ctx: Context, widthPx: Int, heightPx: Int, openPage: (String) -> Unit, openApp: (String) -> Unit) : FrameLayout(ctx) {
    private class Size(val width: Int, val height: Int, val icon: Int, val text: Float)

    private val size = when (Prefs.menuIconSize) {
        "small" -> Size(104, 128, 48, 13f)
        "large" -> Size(224, 224, 112, 20f)
        else -> Size(160, 160, 72, 16f)
    }
    private val backColor = Look.color(Prefs.menuBackground) ?: Color.rgb(18, 22, 21)
    private var textColor = Look.color(Prefs.menuTextColor) ?: Look.textOn(backColor)
    private val texts = ArrayList<TextView>()

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()

    init {
        setBackgroundColor(backColor)
        val column = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(dp(24), dp(24), dp(24), dp(24))
        }
        if (Prefs.menuClock) {
            column.addView(line(TextClock(ctx), 64f))
            column.addView(line(TextClock(ctx).apply {
                val pattern = DateFormat.getBestDateTimePattern(resources.configuration.locales[0], "EEEEdMMMM")
                format12Hour = pattern
                format24Hour = pattern
            }, 20f, 24))
        }
        if (Prefs.menuLogo.isNotEmpty()) {
            val logo = ImageView(ctx).apply { visibility = View.GONE; setPadding(0, 0, 0, dp(24)) }
            column.addView(logo, LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT))
            Look.load(Prefs.menuLogo, (widthPx - dp(48)).coerceAtLeast(1), dp(120), false) { logo.setImageBitmap(it); logo.visibility = View.VISIBLE }
        }
        if (Prefs.launcherTitle.isNotEmpty()) column.addView(line(TextView(ctx), 28f, if (Prefs.menuText.isEmpty()) 24 else 8).apply { text = Prefs.launcherTitle })
        if (Prefs.menuText.isNotEmpty()) column.addView(line(TextView(ctx), 18f, 24).apply { text = Prefs.menuText })
        val pm = ctx.packageManager
        val tiles = buildList {
            if (Prefs.url.isNotEmpty()) add(tile(ctx.getString(R.string.start_page), null) { openPage(Prefs.url) })
            for ((name, url) in Prefs.launcherLinks) add(tile(name, null) { openPage(url) })
            for (pkg in Prefs.allowedApps) {
                // Not installed (yet): leave it out instead of showing a dead tile.
                if (pm.getLaunchIntentForPackage(pkg) == null) continue
                val app = pm.getApplicationInfo(pkg, 0)
                add(tile(app.loadLabel(pm).toString(), app.loadIcon(pm)) { openApp(pkg) })
            }
        }
        val fit = ((widthPx - dp(48)) / dp(size.width)).coerceAtLeast(1)
        if (tiles.isEmpty()) column.addView(line(TextView(ctx), 20f).apply { setText(R.string.launcher_empty) }) else column.addView(
            GridLayout(ctx).apply { columnCount = minOf(fit, tiles.size); tiles.forEach(::addView) },
            LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT),
        )
        if (Prefs.menuImage.isNotEmpty()) {
            val picture = ImageView(ctx).apply { scaleType = ImageView.ScaleType.CENTER_CROP }
            addView(picture, LayoutParams(-1, -1))
            Look.load(Prefs.menuImage, widthPx, heightPx, true) {
                picture.setImageBitmap(it)
                if (Look.color(Prefs.menuTextColor) == null) textColor = Look.textOn(Look.average(it))
                // An image is never light or dark everywhere.
                val shadow = Look.textOn(textColor)
                for (t in texts) { t.setTextColor(textColor); t.setShadowLayer(dp(4).toFloat(), 0f, 0f, shadow) }
            }
        }
        addView(ScrollView(ctx).apply { isFillViewport = true; addView(column) }, LayoutParams(-1, -1))
    }

    private fun <T : TextView> line(view: T, sp: Float, bottom: Int = 0) = view.apply {
        textSize = sp
        gravity = Gravity.CENTER
        setTextColor(textColor)
        setPadding(0, 0, 0, dp(bottom))
        texts.add(this)
    }

    private fun tile(name: String, icon: Drawable?, open: () -> Unit) = LinearLayout(context).apply {
        orientation = LinearLayout.VERTICAL
        gravity = Gravity.CENTER
        setPadding(dp(8), dp(16), dp(8), dp(12))
        layoutParams = GridLayout.LayoutParams().apply { width = dp(size.width); height = dp(size.height) }
        background = RippleDrawable(ColorStateList.valueOf(textColor and 0xFFFFFF or (60 shl 24)), null, ColorDrawable(Color.WHITE))
        contentDescription = name
        isFocusable = true
        setOnClickListener { open() }
        val side = LinearLayout.LayoutParams(dp(size.icon), dp(size.icon))
        // Web pages have no icon of their own: show the first letter.
        if (icon != null) addView(ImageView(context).apply { setImageDrawable(icon) }, side)
        else addView(TextView(context).apply {
            text = name.take(1).uppercase()
            textSize = size.text * 2
            gravity = Gravity.CENTER
            setTextColor(Color.WHITE)
            background = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(Color.rgb(11, 107, 87)) }
        }, side)
        addView(line(TextView(context), size.text).apply {
            text = name
            maxLines = 2
            setPadding(0, dp(10), 0, 0)
        })
    }
}
