import org.jetbrains.kotlin.konan.target.HostManager
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    alias(libs.plugins.kotlin.multiplatform)
    alias(libs.plugins.android.kmp.library)
    `maven-publish`
}


val payload = rootProject.file("native/build/runtime")

kotlin {
    compilerOptions {
        allWarningsAsErrors.set(true)
        freeCompilerArgs.add("-Xexpect-actual-classes")
    }
    explicitApi()
    applyDefaultHierarchyTemplate()

    androidLibrary {
        namespace = "tv.nomercy.libass"
        compileSdk = 36
        minSdk = 29

        optimization.consumerKeepRules.file(project.file("consumer-rules.pro"))

        optimization.consumerKeepRules.publish = true

        withHostTestBuilder {}.configure {}

        withDeviceTestBuilder {
            sourceSetTreeName = "test"
        }.configure {
            instrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        }

        compilations.configureEach {
            compileTaskProvider.configure {
                compilerOptions { jvmTarget.set(JvmTarget.JVM_21) }
            }
        }
    }

    jvm {
        compilations.configureEach {
            compileTaskProvider.configure {
                compilerOptions { jvmTarget.set(JvmTarget.JVM_21) }
            }
        }
    }

    val appleTargets = if (HostManager.hostIsMac) {
        listOf(iosArm64(), iosSimulatorArm64(), iosX64(), tvosArm64(), tvosSimulatorArm64())
    } else {
        emptyList()
    }

    val fallbackDir = layout.buildDirectory.dir("fallback")
    val fallbackHeader by tasks.registering {
        val face = rootProject.file("native/fonts/default.ttf")
        inputs.file(face)
        outputs.dir(fallbackDir)
        doLast {
            fallbackDir.get().asFile.mkdirs()
            val data = face.readBytes().joinToString(",") { (it.toInt() and 255).toString() }
            fallbackDir.get().file("fallback.h").asFile.writeText(
                """
                #include <ass/ass.h>
                static inline void nm_fallback(ASS_Library *library) {
                    static const unsigned char font[] = { $data };
                    ass_add_font(library, "Roboto.ttf", (const char *)font, sizeof(font));
                }
                """.trimIndent(),
            )
        }
    }
    tasks.matching { it.name.startsWith("cinteropLibass") }.configureEach { dependsOn(fallbackHeader) }

    appleTargets.forEach { target ->
        val slice: String = when (target.konanTarget.name) {
            "ios_arm64" -> "ios-arm64"
            "tvos_arm64" -> "tvos-arm64"
            "tvos_simulator_arm64" -> "tvos-arm64-simulator"
            else -> "ios-arm64_x86_64-simulator"
        }
        target.compilations.getByName("main").cinterops.create("libass") {
            definitionFile.set(project.file("src/nativeInterop/cinterop/libass.def"))
            compilerOpts("-I" + fallbackDir.get().asFile.path)
            val root = payload
            compilerOpts("-I${root.resolve("libass.xcframework/$slice/Headers")}")
            extraOpts(
                "-libraryPath", root.resolve("libass.xcframework/$slice").path,
            )
        }
    }

    sourceSets {

        val jvmAndroidMain by creating {
            dependsOn(commonMain.get())
            resources.srcDir(rootProject.file("native/fonts"))
            dependencies {

                compileOnly(libs.jna)
            }
        }
        androidMain.get().dependsOn(jvmAndroidMain)
        jvmMain.get().dependsOn(jvmAndroidMain)

        getByName("androidDeviceTest") {
            kotlin.srcDir("src/maskTest/kotlin")
            resources.srcDir(rootProject.file("conformance/cases"))
            resources.srcDir("src/jvmTest/resources")
        }
        jvmTest {
            kotlin.srcDir("src/maskTest/kotlin")
            resources.srcDir(rootProject.file("contract/cases"))
            resources.srcDir(rootProject.file("conformance/cases"))
        }
        jvmMain { resources.srcDir(payload.resolve("desktop")) }
        jvmMain.dependencies {
            implementation(libs.jna)
        }

        androidMain.dependencies {
            implementation("net.java.dev.jna:jna:${libs.versions.jna.get()}@aar")
        }

        commonMain.dependencies {
            api(project(":engine-api"))
            implementation(libs.kotlinx.serialization.json)

            api(libs.okio)

            implementation(libs.kotlinx.coroutines.core)

        }
        commonTest.dependencies {

            implementation(libs.okio.fakefilesystem)
            implementation(kotlin("test"))
            implementation(libs.kotlinx.coroutines.test)
        }
        getByName("androidDeviceTest").dependencies {
            implementation(libs.androidx.test.runner)
        }
    }
}

fun registerProbe(name: String, entry: String, prefix: String, names: List<String>) {
    val test = kotlin.jvm().compilations.getByName("test")
    tasks.register<JavaExec>(name) {
        group = "verification"
        classpath = files(test.output.allOutputs, test.runtimeDependencyFiles)
        mainClass.set("tv.nomercy.player.video.ass.bench.$entry")
        dependsOn("jvmTestClasses")
        for (arg in names) {
            val value = providers.gradleProperty("$prefix.$arg").getOrElse(if (arg == "bands") "8" else "")
            systemProperty("nomercy.$prefix.$arg", value)
        }
        jvmArgs(providers.gradleProperty("$prefix.jvmArgs").getOrElse("-Xmx2g").split(" "))
    }
}

registerProbe("assFontOrderProbe", "AssFontOrderProbe", "fontOrder", listOf("track", "fonts"))
registerProbe("assGeometryProbe", "AssGeometryProbe", "probe", listOf("libass", "track", "fonts", "out", "time", "width", "height"))
registerProbe("assBenchmark", "AssRenderBenchmark", "bench", listOf("libass", "assets", "only", "bands"))
