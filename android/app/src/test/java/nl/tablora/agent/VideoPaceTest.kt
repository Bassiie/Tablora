package nl.tablora.agent

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class VideoPaceTest {
    @Test fun `begins with a complete image`() {
        val pace = VideoPace(4_000_000)
        assertNull(pace.send(false, 0))
        assertEquals(1, pace.send(true, 10))
        assertEquals(2, pace.send(false, 20))
    }

    @Test fun `a quick network gets more, up to the maximum`() {
        val pace = VideoPace(4_000_000)
        assertEquals(VideoPace.START, pace.bitrate)
        for (t in 0L..60_000L step 100) {
            val n = pace.send(t == 0L, t)!!
            assertFalse(pace.confirmed(n, false, t + 20))
        }
        assertEquals(4_000_000, pace.bitrate)
        assertEquals(300_000, VideoPace(300_000).bitrate)
    }

    @Test fun `far away is not slow`() {
        val pace = VideoPace(4_000_000)
        val sent = ArrayDeque<Pair<Int, Long>>()
        for (t in 0L..20_000L step 50) {
            while (sent.isNotEmpty() && sent.first().second + 600 <= t) assertFalse(pace.confirmed(sent.removeFirst().first, false, t))
            sent += pace.send(t == 0L, t)!! to t
        }
        assertEquals(4_000_000, pace.bitrate)
    }

    @Test fun `frames that take longer lower the bitrate, but not all at once`() {
        val pace = VideoPace(4_000_000)
        pace.confirmed(pace.send(true, 1000)!!, false, 1020)
        repeat(5) { pace.confirmed(pace.send(false, 2100)!!, false, 2450) }
        assertEquals(1_400_000, pace.bitrate)
        for (t in 10_000L..60_000L step 100) pace.confirmed(pace.send(false, t)!!, true, t + 20)
        assertEquals(VideoPace.MIN, pace.bitrate)
    }

    @Test fun `nothing piles up, and it goes on with a complete image`() {
        val pace = VideoPace(4_000_000)
        pace.confirmed(pace.send(true, 0)!!, false, 20)
        assertEquals(2, pace.send(false, 100))
        assertEquals(3, pace.send(false, 200))
        assertNull(pace.send(false, 1000))
        assertNull(pace.send(true, 1100)) // also too much
        assertFalse(pace.confirmed(2, false, 1200))
        assertTrue(pace.confirmed(3, false, 1300))
        assertNull(pace.send(false, 1310))
        assertEquals(4, pace.send(true, 1320))
        assertFalse(pace.confirmed(4, false, 1340))
    }
}
