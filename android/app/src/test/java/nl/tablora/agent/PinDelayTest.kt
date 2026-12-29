package nl.tablora.agent

import org.junit.Assert.assertEquals
import org.junit.Test

class PinDelayTest {
    @Test fun `the waiting time grows and stays at an hour`() {
        val minutes = (0..10).map { PinDelay.after(it) / 60_000 }
        assertEquals(listOf<Long>(0, 0, 0, 0, 0, 1, 5, 15, 60, 60, 60), minutes)
        assertEquals(60L * 60_000, PinDelay.after(Int.MAX_VALUE))
    }
}
