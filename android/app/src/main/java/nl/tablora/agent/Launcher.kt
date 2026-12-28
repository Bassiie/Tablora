package nl.tablora.agent

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.content.res.ColorStateList
import android.view.Gravity
import android.widget.GridLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView

/** Menu with the apps and web pages that are allowed in the kiosk. */
@SuppressLint("ViewConstructor")
class Launcher(ctx: Context, widthPx: Int, openPage: (String) -> Unit, openApp: (String) -> Unit) : ScrollView(ctx) {
    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()

    init {
        setBackgroundColor(Color.rgb(18, 22, 21))
        isFillViewport = true
        val column = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(dp(24), dp(24), dp(24), dp(24))
        }
        if (Prefs.launcherTitle.isNotEmpty()) column.addView(TextView(ctx).apply {
            text = Prefs.launcherTitle
            textSize = 28f
            setTextColor(Color.WHITE)
            gravity = Gravity.CENTER
            setPadding(0, 0, 0, dp(24))
        })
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
        val fit = ((widthPx - dp(48)) / dp(TILE)).coerceAtLeast(1)
        if (tiles.isEmpty()) column.addView(TextView(ctx).apply {
            setText(R.string.launcher_empty)
            textSize = 20f
            setTextColor(Color.WHITE)
        }) else column.addView(
            GridLayout(ctx).apply { columnCount = minOf(fit, tiles.size); tiles.forEach(::addView) },
            LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT),
        )
        addView(column)
    }

    private fun tile(name: String, icon: Drawable?, open: () -> Unit) = LinearLayout(context).apply {
        orientation = LinearLayout.VERTICAL
        gravity = Gravity.CENTER
        setPadding(dp(8), dp(16), dp(8), dp(12))
        layoutParams = GridLayout.LayoutParams().apply { width = dp(TILE); height = dp(TILE) }
        background = RippleDrawable(ColorStateList.valueOf(Color.argb(60, 255, 255, 255)), null, ColorDrawable(Color.WHITE))
        contentDescription = name
        isFocusable = true
        setOnClickListener { open() }
        val side = LinearLayout.LayoutParams(dp(72), dp(72))
        // Web pages have no icon of their own: show the first letter.
        if (icon != null) addView(ImageView(context).apply { setImageDrawable(icon) }, side)
        else addView(TextView(context).apply {
            text = name.take(1).uppercase()
            textSize = 32f
            gravity = Gravity.CENTER
            setTextColor(Color.WHITE)
            background = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(Color.rgb(11, 107, 87)) }
        }, side)
        addView(TextView(context).apply {
            text = name
            textSize = 16f
            maxLines = 2
            gravity = Gravity.CENTER
            setTextColor(Color.WHITE)
            setPadding(0, dp(10), 0, 0)
        })
    }

    private companion object { const val TILE = 160 }
}
