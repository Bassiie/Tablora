plugins {
    id("com.android.application") version "8.13.2" apply false
    id("org.jetbrains.kotlin.android") version "2.2.21" apply false
}

// Folders under Documents can become read-only, which breaks builds. That is why building happens elsewhere.
System.getenv("LOCALAPPDATA")?.let { local ->
    allprojects { layout.buildDirectory.set(file("$local/Tablora/build/${project.name}")) }
}
