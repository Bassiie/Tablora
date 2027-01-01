package nl.tablora.agent

import nl.tablora.agent.DeviceLogs.Seen
import org.junit.Assert.assertEquals
import org.junit.Test

class DeviceLogsTest {
    @Test fun `the same address in the same hour becomes one row`() {
        val name = Seen(0, "a", "x.nl", 0)
        val later = name.copy(hour = 3600_000)
        val connection = Seen(0, "a", "1.2.3.4", 443)
        assertEquals(mapOf(name to 2, connection to 1, later to 1, name.copy(app = "b") to 1), DeviceLogs.count(listOf(name, connection, name, later, name.copy(app = "b"))))
    }
}
