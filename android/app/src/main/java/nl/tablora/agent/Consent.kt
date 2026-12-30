package nl.tablora.agent

import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.graphics.Color
import android.graphics.Typeface
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.view.WindowInsets
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.window.OnBackInvokedDispatcher

/**
 * Last step in the setup wizard: tells what managing means and enrolls with the server once somebody agrees. Opens from
 * [KioskActivity] as well, for when the wizard ended without an answer.
 */
class PolicyComplianceActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        Setup.offer(Setup.extras(intent))
        val offer = Prefs.offer ?: return done()
        setContentView(screen(offer.getString("server")))
        // Going back would end the wizard without a warning.
        onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, ::decline)
    }

    /** Android uses this instead of the callback as long as the app targets 35 and does not opt in. */
    @Suppress("OVERRIDE_DEPRECATION")
    @SuppressLint("GestureBackNavigation")
    override fun onBackPressed() = decline()

    private fun done() {
        Policy.apply(this)
        setResult(RESULT_OK)
        finish()
    }

    private fun decline() {
        AlertDialog.Builder(this).setMessage(R.string.consent_decline_warning)
            .setPositiveButton(R.string.consent_decline) { _, _ ->
                Prefs.offer = null
                setResult(RESULT_CANCELED)
                finish()
            }
            .setNegativeButton(R.string.cancel, null).show()
    }

    private fun screen(server: String): View {
        val pad = (24 * resources.displayMetrics.density).toInt()
        fun text(value: String, size: Float, bold: Boolean = false) = TextView(this).apply {
            text = value
            textSize = size
            setTextColor(Color.WHITE)
            if (bold) typeface = Typeface.DEFAULT_BOLD
            setPadding(0, 0, 0, if (bold) pad / 4 else pad)
        }
        val explanation = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad, pad, 0)
            addView(text(getString(R.string.consent_title), 26f))
            addView(text(getString(R.string.consent_who, server), 18f))
            addView(text(getString(R.string.consent_sees_title), 18f, bold = true))
            addView(text(getString(R.string.consent_sees), 16f))
            addView(text(getString(R.string.consent_does_title), 18f, bold = true))
            addView(text(getString(R.string.consent_does), 16f))
            addView(text(getString(R.string.consent_data), 16f))
        }
        // Outside the scrolling part, so they are always visible.
        val buttons = LinearLayout(this).apply {
            gravity = Gravity.END
            setPadding(pad, pad / 2, pad, pad / 2)
            addView(Button(context, null, android.R.attr.borderlessButtonStyle).apply {
                setText(R.string.consent_decline)
                isAllCaps = false
                setOnClickListener { decline() }
            })
            addView(Button(context).apply {
                setText(R.string.consent_agree)
                isAllCaps = false
                setOnClickListener {
                    Setup.agree(context)
                    done()
                }
            })
        }
        return LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.BLACK)
            addView(ScrollView(context).apply { addView(explanation) }, LinearLayout.LayoutParams(-1, 0, 1f))
            addView(buttons, LinearLayout.LayoutParams(-1, -2))
            setOnApplyWindowInsetsListener { v, insets ->
                val i = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout())
                v.setPadding(i.left, i.top, i.right, i.bottom)
                WindowInsets.CONSUMED
            }
        }
    }
}
