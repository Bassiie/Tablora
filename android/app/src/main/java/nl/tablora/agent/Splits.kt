package nl.tablora.agent

import android.content.Context
import android.os.Build
import android.util.DisplayMetrics

/** Which APKs of a bundle fit on this tablet. The name of a split says what it is for, such as "config.arm64_v8a" or "camera.config.xxhdpi". */
object Splits {
    private val ABIS = setOf("armeabi", "armeabi_v7a", "arm64_v8a", "arm64_v8a_hwasan", "x86", "x86_64", "mips", "mips64", "riscv64")
    private val DENSITIES = mapOf("ldpi" to 120, "mdpi" to 160, "tvdpi" to 213, "hdpi" to 240, "xhdpi" to 320, "xxhdpi" to 480, "xxxhdpi" to 640)
    private val LANGUAGE = Regex("([a-z]{2,3})(_r?[A-Z]{2})?")
    /** Android still uses the old codes of these languages in some places. */
    private val OLD = mapOf("iw" to "he", "in" to "id", "ji" to "yi")

    fun choose(ctx: Context, names: List<String>): Set<String> {
        val locales = ctx.resources.configuration.locales
        return choose(names, Build.SUPPORTED_ABIS.toList(), DisplayMetrics.DENSITY_DEVICE_STABLE, List(locales.size()) { locales[it].language })
    }

    /** The base has an empty name. Everything that is not clearly for another tablet is included. */
    fun choose(names: List<String>, abis: List<String>, density: Int, languages: List<String>): Set<String> {
        val target = names.associateWith { ".$it".substringAfterLast(".config.", "") }
        val module = { name: String -> ".$name".substringBeforeLast(".config.") }
        val native = names.filter { target[it] in ABIS }
        // All native code of an app has to be for the same processor.
        val abi = abis.map { it.replace('-', '_') }.firstOrNull { a -> native.groupBy(module).values.all { l -> l.any { target[it] == a } } }
        check(native.isEmpty() || abi != null) { "This app has no version for the processor of this tablet" }
        // Android scales down better than up, so the first one that is sharp enough.
        val sharp = names.filter { target[it] in DENSITIES }.groupBy(module).values.map { l ->
            val sorted = l.sortedBy { DENSITIES.getValue(target.getValue(it)) }
            sorted.firstOrNull { DENSITIES.getValue(target.getValue(it)) >= density } ?: sorted.last()
        }
        val spoken = languages.map { OLD[it] ?: it }
        return names.filter { name ->
            val t = target.getValue(name)
            val language = LANGUAGE.matchEntire(t)?.groupValues?.get(1)
            when {
                t in ABIS -> t == abi
                t in DENSITIES -> name in sharp
                language != null -> (OLD[language] ?: language) in spoken
                else -> true
            }
        }.toSet()
    }
}
