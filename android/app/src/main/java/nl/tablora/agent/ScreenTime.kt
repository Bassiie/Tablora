package nl.tablora.agent

import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId

/** Days in the time zone of the tablet. */
object Days {
    fun of(at: Long, zone: ZoneId): LocalDate = Instant.ofEpochMilli(at).atZone(zone).toLocalDate()
    fun start(day: LocalDate, zone: ZoneId) = day.atStartOfDay(zone).toInstant().toEpochMilli()

    /** First day of the current month of mobile data; [first] is at most 28, so every month has it. */
    fun month(today: LocalDate, first: Int): LocalDate = (if (today.dayOfMonth >= first) today else today.minusMonths(1)).withDayOfMonth(first)
}

/**
 * Adds up how long apps are in front, from the events of Android. It goes on where it stopped, because an app in a kiosk can be in front for weeks
 * and Android only keeps the events of some days. [at] is until when it counted, [days] has milliseconds per app per day.
 */
class ScreenTime(private val zone: ZoneId, at: Long, saved: Map<String, Int> = emptyMap(), val days: MutableMap<String, MutableMap<String, Long>> = mutableMapOf()) {
    enum class Kind { RESUMED, PAUSED, STOPPED, SCREEN_OFF, SHUTDOWN, STARTUP }

    /** [paused] is how often an activity of this class was paused without having stopped yet. */
    private class Activity(var front: Boolean, var paused: Int)

    var at = at
        private set
    private val activities = saved.mapValuesTo(mutableMapOf()) { (_, n) -> Activity(n < 0, if (n < 0) -n - 1 else n) }

    /** The activities as numbers, for the next time: negative is in front. */
    fun save() = activities.mapValues { (_, a) -> if (a.front) -a.paused - 1 else a.paused }

    fun until(now: Long) {
        // A longer time without looking means that the clock changed or the app did not run.
        if (now - at in 1..MAX_GAP) for (app in activities.filterValues { it.front }.keys.map { it.substringBefore('/') }.toSet()) {
            var from = at
            while (from < now) {
                val day = Days.of(from, zone)
                val to = minOf(now, Days.start(day.plusDays(1), zone))
                days.getOrPut(day.toString()) { mutableMapOf() }.merge(app, to - from, Long::plus)
                from = to
            }
        }
        at = now
    }

    fun event(kind: Kind, app: String, activity: String, time: Long) {
        // Without a clean shutdown it is unknown when the tablet stopped, so nothing is counted since the last event.
        if (kind == Kind.STARTUP) { activities.clear(); at = maxOf(at, time); return }
        if (time > at) until(time)
        val key = "$app/$activity"
        when (kind) {
            Kind.RESUMED -> activities.getOrPut(key) { Activity(true, 0) }.front = true
            Kind.PAUSED -> activities.getOrPut(key) { Activity(false, 0) }.let { it.front = false; it.paused++ }
            // Often arrives after the next activity of the same class came to the front. Without a pause before it, the app crashed.
            Kind.STOPPED -> activities[key]?.let { if (it.paused > 0) it.paused-- else it.front = false }
            else -> activities.clear()
        }
        activities[key]?.let { if (!it.front && it.paused == 0) activities.remove(key) }
    }

    private companion object {
        const val MAX_GAP = 24 * 3600_000L
    }
}
