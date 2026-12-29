package nl.tablora.agent

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MotionDetectorTest {
    private val still = IntArray(300) { 100 }
    /** Somebody in a part of the picture. */
    private fun person(at: Int) = IntArray(300) { if (it in at until at + 60) 180 else 100 }

    @Test fun `motion counts after two comparisons in a row`() {
        val d = MotionDetector()
        assertFalse("nothing to compare with", d.moved(still, 60))
        assertFalse("first", d.moved(person(0), 60))
        assertTrue("second", d.moved(person(100), 60))
    }

    @Test fun `a flash is no motion`() {
        val d = MotionDetector()
        d.moved(still, 60)
        assertFalse(d.moved(person(0), 60))
        assertFalse(d.moved(person(0), 60))
        assertFalse(d.moved(person(0), 60))
    }

    @Test fun `a lighter or darker image is no motion`() {
        val d = MotionDetector()
        for (light in listOf(0, 40, 80, 20)) assertFalse(d.moved(IntArray(300) { 100 + light }, 100))
    }

    @Test fun `starts again after a reset and with another size`() {
        val d = MotionDetector()
        d.moved(still, 60)
        d.moved(person(0), 60)
        d.reset()
        assertFalse(d.moved(person(100), 60))
        assertFalse(d.moved(IntArray(10), 60))
    }
}
