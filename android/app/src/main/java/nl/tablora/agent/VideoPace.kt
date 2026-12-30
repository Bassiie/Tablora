package nl.tablora.agent

/**
 * Keeps the video of the screen close to live. The server confirms every frame, so we know how long they are on their way. When that takes longer
 * the video gets a lower bitrate, and when it takes much too long nothing is sent until a new complete image, so frames never pile up.
 * Times are in milliseconds.
 */
class VideoPace(private val max: Int) {
    private class Sent(val number: Int, val at: Long)

    private val sent = ArrayDeque<Sent>()
    private var number = 0
    /** The time that a frame needs at best: the network itself, which is no reason for a lower bitrate. */
    private var best = Long.MAX_VALUE
    private var changed = 0L
    private var troubled = 0L

    var bitrate = minOf(START, max)
        private set

    /** Frames build on each other, so after leaving one out everything has to wait for a complete one. */
    var waiting = true
        private set

    private fun late(at: Long, now: Long) = now - at - if (best == Long.MAX_VALUE) UNKNOWN else best

    /** The number for this frame, or null when it cannot be sent. */
    fun send(complete: Boolean, now: Long): Int? {
        if (sent.isNotEmpty() && late(sent.first().at, now) > TOO_LATE) {
            waiting = true
            lower(now)
        } else if (complete) waiting = false
        if (waiting) return null
        sent += Sent(++number, now)
        return number
    }

    /** [slow] when somebody who watches cannot keep up. Returns true when it is time for a complete image. */
    fun confirmed(n: Int, slow: Boolean, now: Long): Boolean {
        var last: Sent? = null
        while (sent.isNotEmpty() && sent.first().number <= n) last = sent.removeFirst()
        if (last != null) {
            best = minOf(best, now - last.at)
            if (slow || late(last.at, now) > LATE) lower(now)
            else if (now - troubled > CALM && now - changed > STEP && bitrate < max) {
                bitrate = minOf(max, bitrate + bitrate / 5)
                changed = now
            }
        }
        return waiting && sent.isEmpty()
    }

    private fun lower(now: Long) {
        troubled = now
        // The effect of the previous change has to show first.
        if (now - changed < STEP) return
        bitrate = maxOf(minOf(MIN, max), bitrate * 7 / 10)
        changed = now
    }

    companion object {
        const val MIN = 200_000
        const val START = 2_000_000
        private const val LATE = 200L
        private const val TOO_LATE = 700L
        private const val UNKNOWN = 1000L
        private const val STEP = 1000L
        private const val CALM = 4000L
    }
}
