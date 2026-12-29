plugins {
    id("com.android.application") version "9.5.3" apply false
    // Newer than the Kotlin that the Android plugin brings along and applies by itself.
    id("org.jetbrains.kotlin.android") version "2.5.0" apply false
}

// Folders under Documents can become read-only, which breaks builds. That is why building happens elsewhere.
System.getenv("LOCALAPPDATA")?.let { local ->
    allprojects { layout.buildDirectory.set(file("$local/Tablora/build/${project.name}")) }
}
