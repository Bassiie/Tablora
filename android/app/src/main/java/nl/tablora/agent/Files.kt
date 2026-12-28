package nl.tablora.agent

import android.os.Environment
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/** File management, limited to the shared storage of the tablet. */
object Files {
    private val root: File get() = Environment.getExternalStorageDirectory().canonicalFile

    fun resolve(path: String, allowRoot: Boolean = false): File {
        check(Environment.isExternalStorageManager()) { "Permission for file management is missing" }
        val f = File(root, path).canonicalFile
        require(f.path.startsWith(root.path + File.separator) || (allowRoot && f == root)) { "The path is outside the storage" }
        return f
    }

    fun list(path: String): JSONArray {
        val files = resolve(path, allowRoot = true).listFiles() ?: error("The folder cannot be read")
        return JSONArray(files.sortedWith(compareBy({ !it.isDirectory }, { it.name.lowercase() })).map {
            JSONObject().put("name", it.name).put("dir", it.isDirectory).put("size", it.length()).put("modified", it.lastModified())
        })
    }

    fun mkdir(path: String) = check(resolve(path).mkdirs()) { "The folder cannot be created" }

    fun delete(path: String) = check(resolve(path).deleteRecursively()) { "Deleting did not (completely) succeed" }

    fun rename(path: String, to: String) {
        val target = resolve(to)
        check(!target.exists()) { "A file with that name already exists" }
        check(resolve(path).renameTo(target)) { "Renaming failed" }
    }
}
