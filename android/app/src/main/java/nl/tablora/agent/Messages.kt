package nl.tablora.agent

import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

/** Messages from the administrator. They are kept until the server knows what happened to them, also without a network. */
object Messages {
    const val READ = "read"
    const val DISMISSED = "dismissed"
    private const val CHANNEL = "messages"
    private const val NOTIFICATION = 3
    private const val LOCAL = "local-"
    private const val KEEP = 20

    class Message(private val json: JSONObject) {
        val id: String get() = json.getString("id")
        val text: String get() = json.getString("text")
        val top get() = json.optBoolean("top")
        val status: String get() = json.optString("status")
    }

    private fun all() = Prefs.messages.let { a -> List(a.length()) { a.getJSONObject(it) } }
    private fun save(list: List<JSONObject>) { Prefs.messages = JSONArray(list) }
    private fun unread() = all().map(::Message).filter { it.status.isEmpty() }
    fun find(id: String) = all().map(::Message).find { it.id == id }

    /** Notifications are not visible in a locked kiosk, so everything comes on top of the screen there. */
    fun onTop() = unread().filter { it.top || Prefs.kiosk }

    private fun manager(ctx: Context) = ctx.getSystemService(NotificationManager::class.java)

    private fun canNotify(ctx: Context) = manager(ctx).areNotificationsEnabled() &&
        manager(ctx).getNotificationChannel(CHANNEL)?.importance != NotificationManager.IMPORTANCE_NONE

    fun createChannel(ctx: Context) = manager(ctx)
        .createNotificationChannel(NotificationChannel(CHANNEL, ctx.getString(R.string.messages), NotificationManager.IMPORTANCE_HIGH))

    /** Returns whether the message has to come on top of the screen. Older servers send no id, and always want that. */
    fun receive(ctx: Context, a: JSONObject): Boolean {
        val id = a.optString("id").ifEmpty { LOCAL + UUID.randomUUID() }
        // The server sends it again if our answer got lost.
        if (find(id) != null) return false
        val top = a.optBoolean("top", true) || !canNotify(ctx)
        var list = all() + JSONObject().put("id", id).put("text", a.getString("text")).put("top", top)
        // Forget what has been dealt with first.
        while (list.size > KEEP) {
            val old = list.firstOrNull { it.optBoolean("done") } ?: list.first()
            manager(ctx).cancel(old.getString("id"), NOTIFICATION)
            list = list - old
        }
        save(list)
        if (Prefs.kiosk || top) return true
        post(ctx, Message(list.last()))
        return false
    }

    private fun post(ctx: Context, m: Message) {
        val uri = Uri.fromParts("message", m.id, null)
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val open = Intent(ctx, MessageActivity::class.java).setData(uri).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_MULTIPLE_TASK)
        val swiped = Intent(ctx, MessageReceiver::class.java).setData(uri)
        manager(ctx).notify(
            m.id, NOTIFICATION,
            Notification.Builder(ctx, CHANNEL).setSmallIcon(R.drawable.ic_notification).setContentTitle(ctx.getString(R.string.message_title))
                .setContentText(m.text).setStyle(Notification.BigTextStyle().bigText(m.text)).setAutoCancel(true).setOnlyAlertOnce(true)
                .setContentIntent(PendingIntent.getActivity(ctx, 0, open, flags))
                .setDeleteIntent(PendingIntent.getBroadcast(ctx, 0, swiped, flags)).build(),
        )
    }

    /** Android forgets notifications after a restart, and lost mode closes what was on the screen. */
    fun restore(ctx: Context) {
        if (Prefs.lost != null) return
        if (Prefs.kiosk) KioskActivity.instance?.showMessages() else unread().forEach { post(ctx, it) }
    }

    fun mark(ctx: Context, id: String, status: String) {
        val list = all()
        val m = list.find { it.getString("id") == id } ?: return
        if (m.optString("status").isEmpty()) {
            m.put("status", status).put("at", System.currentTimeMillis()).put("done", id.startsWith(LOCAL))
            save(list)
        }
        manager(ctx).cancel(id, NOTIFICATION)
        MdmService.instance?.sendReceipts()
    }

    /** What the server has not confirmed yet. */
    fun receipts() = all().filter { it.optString("status").isNotEmpty() && !it.optBoolean("done") }
        .map { JSONObject().put("type", "message").put("id", it.getString("id")).put("status", it.getString("status")).put("at", it.getLong("at")) }

    fun acknowledged(id: String) {
        val list = all()
        val m = list.find { it.getString("id") == id && it.optString("status").isNotEmpty() } ?: return
        m.put("done", true)
        save(list)
    }
}

/** The full text, opened from the notification. */
class MessageActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val m = intent.data?.schemeSpecificPart?.let(Messages::find)
        if (m == null || Prefs.lost != null) return finish()
        setTitle(R.string.message_title)
        val pad = (24 * resources.displayMetrics.density).toInt()
        setContentView(LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad / 2, pad, pad / 2)
            addView(ScrollView(context).apply {
                addView(TextView(context).apply { text = m.text; textSize = 18f; setTextIsSelectable(true) })
            }, LinearLayout.LayoutParams(-1, 0, 1f))
            addView(Button(context, null, android.R.attr.buttonBarButtonStyle).apply { text = "OK"; setOnClickListener { finish() } }, LinearLayout.LayoutParams(-1, -2))
        })
        Messages.mark(this, m.id, Messages.READ)
    }
}

/** The notification was swiped away. */
class MessageReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        Messages.mark(ctx, intent.data?.schemeSpecificPart ?: return, Messages.DISMISSED)
    }
}
