package nl.tablora.agent

import org.junit.Assert.assertEquals
import org.junit.Test

class ApnTrialTest {
    private val long = ApnTrial.FAIL_MS

    @Test
    fun `new ones are kept once mobile data works for a while`() {
        val t = ApnTrial("a").want("b")
        assertEquals("b", t.active)
        assertEquals(t, t.judge(true, 0))
        assertEquals(ApnTrial("b"), t.judge(true, ApnTrial.PROVE_MS))
    }

    @Test
    fun `ones that do not work are tried twice and then refused`() {
        val back = ApnTrial("a").want("b").judge(false, long)
        assertEquals("a", back.active)
        assertEquals("the server is down as well", back, back.judge(false, long))
        val again = back.judge(true, 0)
        assertEquals("b", again.active)
        val refused = again.judge(false, long).judge(true, 0)
        assertEquals(ApnTrial("a", failed = "b"), refused)
        assertEquals("the server keeps asking", refused, refused.want("b"))
        assertEquals("c", refused.want("c").active)
        assertEquals(ApnTrial("a"), refused.want("a"))
    }

    @Test
    fun `a change during a trial keeps what worked, and removing them all is a trial too`() {
        val t = ApnTrial("a").want("b").want("c")
        assertEquals("a", t.judge(false, long).active)
        assertEquals(ApnTrial("a"), t.want("a"))
        assertEquals("a", ApnTrial("a").want(ApnTrial.NONE).judge(false, long).active)
    }
}
