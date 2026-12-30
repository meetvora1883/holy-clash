import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

fun parseVersionCode(version: String): Int {
    val parts = version.trim().removePrefix("v").split(".")
    val major = parts.getOrNull(0)?.toIntOrNull() ?: 1
    val minor = parts.getOrNull(1)?.toIntOrNull() ?: 0
    val patch = parts.getOrNull(2)?.substringBefore("-")?.toIntOrNull() ?: 0
    return major * 10000 + minor * 100 + patch
}

val appDisplayName = (project.findProperty("appName") as String?)
    ?: System.getenv("APP_NAME")
    ?: "HOLY CLASH"
val appVerName = (project.findProperty("appVersion") as String?)
    ?: System.getenv("APP_VERSION")
    ?: "1.0.0"
val appVerCode = parseVersionCode(appVerName)
val githubOwner = (project.findProperty("githubOwner") as String?)
    ?: System.getenv("GITHUB_OWNER")
    ?: "meetvora1883"
val githubRepo = (project.findProperty("githubRepo") as String?)
    ?: System.getenv("GITHUB_REPO")
    ?: "holy-clash"

val keystorePropsFile = rootProject.file("keystore.properties")
val keystoreProps = Properties().apply {
    if (keystorePropsFile.exists()) {
        keystorePropsFile.inputStream().use { load(it) }
    }
}

fun signingProp(propKey: String, envKey: String): String? =
    (project.findProperty(propKey) as String?)?.takeIf { it.isNotBlank() }
        ?: keystoreProps.getProperty(propKey)?.takeIf { it.isNotBlank() }
        ?: System.getenv(envKey)?.takeIf { it.isNotBlank() }

val ksFile = signingProp("keystoreFile", "KEYSTORE_PATH")
val ksPassword = signingProp("keystorePassword", "KEYSTORE_PASSWORD")
val ksAlias = signingProp("keyAlias", "KEY_ALIAS")
val ksKeyPassword = signingProp("keyPassword", "KEY_PASSWORD")
val hasReleaseSigning = !ksFile.isNullOrBlank() && !ksPassword.isNullOrBlank() && !ksAlias.isNullOrBlank() && !ksKeyPassword.isNullOrBlank()

if ((project.findProperty("requireSigning")?.toString() == "true") && !hasReleaseSigning) {
    throw GradleException("Missing release signing credentials (KEYSTORE_PATH, KEYSTORE_PASSWORD, KEY_ALIAS, KEY_PASSWORD). Refusing to build unsigned or generate a new key.")
}

android {
    namespace = "com.holyclash.dashboard"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.holyclash.dashboard"
        minSdk = 26
        targetSdk = 35
        versionCode = appVerCode
        versionName = appVerName

        resValue("string", "app_name", appDisplayName)
        buildConfigField("String", "GITHUB_OWNER", "\"$githubOwner\"")
        buildConfigField("String", "GITHUB_REPO", "\"$githubRepo\"")
        buildConfigField("int", "SUPPORTED_API_VERSION", "1")
    }

    signingConfigs {
        if (hasReleaseSigning) {
            create("release") {
                storeFile = rootProject.file(ksFile!!)
                storePassword = ksPassword
                keyAlias = ksAlias
                keyPassword = ksKeyPassword
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
            if (hasReleaseSigning) {
                signingConfig = signingConfigs.getByName("release")
            }
        }
        debug {
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
    buildFeatures {
        buildConfig = true
    }
}

val syncWebAssets by tasks.registering(Exec::class) {
    workingDir = rootProject.projectDir.parentFile
    val isWindows = System.getProperty("os.name").lowercase().contains("win")
    if (isWindows) {
        commandLine("cmd", "/c", "node", "scripts/bundle-app-assets.js")
    } else {
        commandLine("node", "scripts/bundle-app-assets.js")
    }
}

tasks.named("preBuild").configure {
    dependsOn(syncWebAssets)
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.activity:activity-ktx:1.9.3")
    implementation("androidx.browser:browser:1.8.0")
    implementation("androidx.swiperefreshlayout:swiperefreshlayout:1.1.0")
    implementation("androidx.webkit:webkit:1.12.1")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("com.journeyapps:zxing-android-embedded:4.3.0")
}
