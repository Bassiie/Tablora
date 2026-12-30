package nl.tablora.agent

import nl.tablora.agent.ScreenTime.Kind.*
import org.junit.Assert.assertEquals
import org.junit.Test
import java.time.LocalDate
import java.time.ZoneId
import java.time.ZonedDateTime

class ScreenTimeTest {
    private val zone = ZoneId.of("Europe/Amsterdam")
    private fun at(text: String) = ZonedDateTime.of(java.time.LocalDateTime.parse(text), zone).toInstant().toEpochMilli()
    private val noon = at("2026-05-10T12:00:00")
    private fun minutes(t: ScreenTime) = t.days.mapValues { d -> d.value.mapValues { it.value / 60_000 } }
    private fun min(n: Int) = noon + n * 60_000L

    @Test fun `counts what is in front, also two activities of the same class`() {
        val t = ScreenTime(zone, noon)
        t.event(RESUMED, "a", "X", min(0))
        t.event(PAUSED, "a", "X", min(5))
        t.event(RESUMED, "a", "X", min(5))
        t.event(STOPPED, "a", "X", min(6)) // of the first one
        t.event(PAUSED, "a", "X", min(10))
        t.event(RESUMED, "b", "Y", min(10))
        t.event(STOPPED, "a", "X", min(11))
        t.until(min(13))
        assertEquals(mapOf("2026-05-10" to mapOf("a" to 10L, "b" to 3L)), minutes(t))
    }

    @Test fun `a crash, the screen going off and a restart end it`() {
        val t = ScreenTime(zone, noon)
        t.event(RESUMED, "a", "X", min(0))
        t.event(STOPPED, "a", "X", min(1))
        t.event(RESUMED, "b", "Y", min(2))
        t.event(SCREEN_OFF, "android", "", min(4))
        t.event(RESUMED, "c", "Z", min(10))
        t.event(STARTUP, "android", "", min(60))
        t.until(min(70))
        assertEquals(mapOf("2026-05-10" to mapOf("a" to 1L, "b" to 2L)), minutes(t))
    }

    @Test fun `goes on where it stopped, and splits at midnight in the zone of the tablet`() {
        val first = ScreenTime(zone, at("2026-05-10T23:00:00"))
        first.event(RESUMED, "a", "X", at("2026-05-10T23:30:00"))
        first.until(at("2026-05-10T23:40:00"))
        val t = ScreenTime(zone, first.at, first.save(), first.days)
        t.until(at("2026-05-11T00:20:00"))
        assertEquals(mapOf("2026-05-10" to mapOf("a" to 30L), "2026-05-11" to mapOf("a" to 20L)), minutes(t))
        t.until(at("2027-05-11T00:20:00")) // the clock jumped
        assertEquals(2, t.days.size)
    }

    @Test fun `a month of mobile data starts on the chosen day`() {
        fun month(day: String, first: Int) = Days.month(LocalDate.parse(day), first).toString()
        assertEquals("2026-05-01", month("2026-05-01", 1))
        assertEquals("2026-05-15", month("2026-05-15", 15))
        assertEquals("2026-04-15", month("2026-05-14", 15))
        assertEquals("2025-12-28", month("2026-01-27", 28))
        assertEquals("2026-02-28", month("2026-03-01", 28))
    }
}
