package nl.tablora.agent

/** How long nobody can enter a PIN after wrong ones. Independent of Android, so it can be tested. */
object PinDelay {
    private const val TRIES = 5
    private val MINUTES = listOf(1L, 5L, 15L, 60L)

    /** In milliseconds, after this many wrong PINs in a row. */
    fun after(fails: Int): Long = if (fails < TRIES) 0 else MINUTES.getOrElse(fails - TRIES) { MINUTES.last() } * 60_000
}
