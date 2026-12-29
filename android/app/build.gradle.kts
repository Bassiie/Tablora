import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Raise versionCode for every release, otherwise Android refuses the OTA update.
// Override it with -PversionCode=.. -PversionName=..
val code = (findProperty("versionCode") as String?)?.toInt() ?: 1
val label = findProperty("versionName") as String? ?: "0.1.0"

val signing = Properties().apply {
    rootProject.file("keystore.properties").takeIf { it.exists() }?.inputStream()?.use { load(it) }
}

android {
    namespace = "nl.tablora.agent"
    compileSdk = 36
    defaultConfig {
        applicationId = "nl.tablora.agent"
        minSdk = 33
        // 35: from 36 on Android ignores the configured orientation on tablets.
        targetSdk = 35
        versionCode = code
        versionName = label
    }
    buildFeatures { buildConfig = true }
    // Classes of Android do nothing in the unit tests, such as Log.
    testOptions { unitTests.isReturnDefaultValues = true }
    signingConfigs {
        if (signing.isNotEmpty()) create("release") {
            storeFile = rootProject.file(signing.getProperty("storeFile"))
            storePassword = signing.getProperty("storePassword")
            keyAlias = signing.getProperty("keyAlias")
            keyPassword = signing.getProperty("storePassword")
        }
    }
    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.findByName("release")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

kotlin { compilerOptions { jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17) } }

dependencies {
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    testImplementation("junit:junit:4.13.2")
}
