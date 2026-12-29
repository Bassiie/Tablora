package nl.tablora.agent

import android.content.Context
import android.os.Environment
import android.system.Os
import android.system.OsConstants
import java.io.File
import java.util.concurrent.TimeUnit

/** Runs shell scripts with the rights of this app: no root, and also not those of adb. Not for the main thread. */
object Shell {
    private const val MAX_OUTPUT = 100_000

    /** [code] is null when the time was over. */
    class Result(val code: Int?, val output: String)

    fun run(ctx: Context, text: String, seconds: Long): Result {
        val file = File.createTempFile("script", ".sh", ctx.cacheDir)
        try {
            file.writeText(text)
            // A session of its own, so that everything the script starts can be stopped with it. The first line is the number of that session.
            val process = ProcessBuilder("setsid", "sh", "-c", "echo $$; exec sh \"$0\"", file.path).redirectErrorStream(true)
                .directory(Environment.getExternalStorageDirectory().takeIf { Environment.isExternalStorageManager() } ?: ctx.cacheDir).start()
            process.outputStream.close()
            val out = StringBuilder()
            val reader = Thread {
                try {
                    process.inputStream.bufferedReader().use { r ->
                        val buf = CharArray(8192)
                        while (true) {
                            val n = r.read(buf)
                            if (n < 0) break
                            // Keeps reading what does not fit, otherwise the script would wait for us.
                            synchronized(out) { out.append(buf, 0, n.coerceAtMost(MAX_OUTPUT - out.length)) }
                        }
                    }
                } catch (_: Exception) { } // closed below
            }.apply { isDaemon = true; start() }
            val done = try {
                process.waitFor(seconds, TimeUnit.SECONDS)
            } finally {
                val session = synchronized(out) { out.toString() }.substringBefore('\n', "").toIntOrNull()
                if (session != null && session > 1) try { Os.kill(-session, OsConstants.SIGKILL) } catch (_: Exception) { } // nothing left
                process.destroyForcibly()
            }
            reader.join(2000)
            val output = synchronized(out) { out.toString() }.substringAfter('\n', "")
            return Result(if (done) process.exitValue() else null, output)
        } finally {
            file.delete()
        }
    }
}
