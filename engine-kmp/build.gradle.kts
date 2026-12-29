// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

import org.jetbrains.kotlin.gradle.dsl.JvmTarget
import org.jetbrains.kotlin.konan.target.HostManager

plugins {
	alias(libs.plugins.kotlin.multiplatform)
	alias(libs.plugins.android.kmp.library)
	`maven-publish`
}

val libassName = "libass"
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
}

kotlin {
	val appleTargets =
		if (HostManager.hostIsMac) {
			listOf(iosArm64(), iosSimulatorArm64(), iosX64(), tvosArm64(), tvosSimulatorArm64())
		} else {
			emptyList()
		}

	val fallbackDir = layout.buildDirectory.dir("fallback")

	// A klib carries no resources, so the shipped script fonts are linked in as data.
	val scriptFaces =
		rootProject
			.file("native/fonts/fallback")
			.listFiles { file -> file.extension == "ttf" || file.extension == "otf" }
			.orEmpty()
			.sortedBy { it.name }

	val fallbackHeader by tasks.registering {
		val face = rootProject.file("native/fonts/default.ttf")
		val faces = scriptFaces
		inputs.file(face)
		inputs.files(faces)
		outputs.dir(fallbackDir)
		doLast {
			fallbackDir.get().asFile.mkdirs()
			val data = face.readBytes().joinToString(",") { (it.toInt() and 255).toString() }
			val declarations =
				faces.joinToString("\n") {
					"extern const char nm_${it.nameWithoutExtension}_start[], nm_${it.nameWithoutExtension}_end[];"
				}
			val additions =
				faces.joinToString("\n") {
					val symbol = "nm_${it.nameWithoutExtension}"
					"""    if (strcmp(file, "${it.name}") == 0) {
					|        ass_add_font(library, file, ${symbol}_start, (int)(${symbol}_end - ${symbol}_start));
					|        return 1;
					|    }
					""".trimMargin()
				}
			val header =
				"""
				|#include <ass/ass.h>
				|#include <stdarg.h>
				|#include <stdio.h>
				|#include <string.h>
				|#define NM_MESSAGE_INFO 4
				|#define NM_MESSAGE_BYTES 1024
				|$declarations
				|static void (*nm_heard)(const char *message, void *context);
				|static inline void nm_message(int level, const char *format, va_list arguments, void *context) {
				|    char line[NM_MESSAGE_BYTES];
				|    if (level > NM_MESSAGE_INFO) {
				|        return;
				|    }
				|    vsnprintf(line, sizeof(line), format, arguments);
				|    fprintf(stderr, "[ass] %s\n", line);
				|    nm_heard(line, context);
				|}
				|static inline void nm_listen(ASS_Library *library, void (*heard)(const char *, void *), void *context) {
				|    nm_heard = heard;
				|    ass_set_message_cb(library, nm_message, context);
				|}
				|static inline int nm_script_font(ASS_Library *library, const char *file) {
				|$additions
				|    return 0;
				|}
				|static inline void nm_fallback(ASS_Library *library) {
				|    static const unsigned char font[] = { $data };
				|    ass_add_font(library, "Roboto.ttf", (const char *)font, sizeof(font));
				|}
				|
				""".trimMargin()
			fallbackDir
				.get()
				.file("fallback.h")
				.asFile
				.writeText(header)
		}
	}
	tasks.matching { it.name.startsWith("cinteropLibass") }.configureEach { dependsOn(fallbackHeader) }

	appleTargets.forEach { target ->
		val slice: String =
			when (target.konanTarget.name) {
				"ios_arm64" -> "ios-arm64"
				"tvos_arm64" -> "tvos-arm64"
				"tvos_simulator_arm64" -> "tvos-arm64-simulator"
				else -> "ios-arm64_x86_64-simulator"
			}
		val (sdk, triple) =
			when (target.konanTarget.name) {
				"ios_arm64" -> "iphoneos" to "arm64-apple-ios15.0"
				"ios_simulator_arm64" -> "iphonesimulator" to "arm64-apple-ios15.0-simulator"
				"ios_x64" -> "iphonesimulator" to "x86_64-apple-ios15.0-simulator"
				"tvos_arm64" -> "appletvos" to "arm64-apple-tvos15.0"
				else -> "appletvsimulator" to "arm64-apple-tvos15.0-simulator"
			}
		val fontLibrary = layout.buildDirectory.dir("script-fonts/${target.name}")
		val scriptFontLibrary =
			tasks.register("scriptFontLibrary${target.name.replaceFirstChar(Char::uppercase)}") {
				val faces = scriptFaces
				inputs.files(faces)
				outputs.dir(fontLibrary)
				doLast {
					val output = fontLibrary.get().asFile.apply { mkdirs() }
					val source = output.resolve("fonts.s")
					source.writeText(
						faces.joinToString("") {
							val symbol = "_nm_${it.nameWithoutExtension}"
							".section __TEXT,__const\n.globl ${symbol}_start\n${symbol}_start:\n" +
								".incbin \"${it.absolutePath}\"\n.globl ${symbol}_end\n${symbol}_end:\n"
						},
					)
					val compiled = output.resolve("fonts.o").absolutePath
					val commands =
						listOf(
							listOf("xcrun", "--sdk", sdk, "clang", "-target", triple, "-c", source.path, "-o", compiled),
							listOf("xcrun", "libtool", "-static", "-o", output.resolve("libnmfonts.a").path, compiled),
						)
					for (command in commands) {
						val code = ProcessBuilder(command).inheritIO().start().waitFor()
						check(code == 0) { "${command.joinToString(" ")} failed with $code" }
					}
				}
			}
		// The klib copies the header and the font data, so a change to either rebuilds it.
		tasks
			.matching { it.name == "cinteropLibass${target.name.replaceFirstChar(Char::uppercase)}" }
			.configureEach {
				dependsOn(scriptFontLibrary)
				inputs.dir(fallbackDir)
				inputs.dir(fontLibrary)
			}

		target.compilations.getByName("main").cinterops.create(libassName) {
			extraOpts("-libraryPath", fontLibrary.get().asFile.path, "-staticLibrary", "libnmfonts.a")
			definitionFile.set(project.file("src/nativeInterop/cinterop/libass.def"))
			compilerOpts("-I" + fallbackDir.get().asFile.path)
			val root = payload
			compilerOpts("-I${root.resolve("libass.xcframework/$slice/Headers")}")
			extraOpts(
				"-libraryPath",
				root.resolve("libass.xcframework/$slice").path,
			)
		}
	}
}

kotlin {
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

fun registerProbe(
	name: String,
	entry: String,
	prefix: String,
	names: List<String>,
) {
	val test = kotlin.jvm().compilations.getByName("test")
	tasks.register<JavaExec>(name) {
		group = "verification"
		classpath = files(test.output.allOutputs, test.runtimeDependencyFiles)
		mainClass.set("tv.nomercy.libass.bench.$entry")
		dependsOn("jvmTestClasses")
		for (arg in names) {
			val value = providers.gradleProperty("$prefix.$arg").getOrElse(if (arg == "bands") "8" else "")
			systemProperty("nomercy.$prefix.$arg", value)
		}
		jvmArgs(providers.gradleProperty("$prefix.jvmArgs").getOrElse("-Xmx2g").split(" "))
	}
}

// The parts test reads the shared cases from the host; SIMCTL_CHILD_ carries the folder into the simulator.
tasks.withType<org.jetbrains.kotlin.gradle.targets.native.tasks.KotlinNativeSimulatorTest>().configureEach {
	environment("SIMCTL_CHILD_NOMERCY_LIBASS_CASES", rootProject.file("conformance/cases").absolutePath)
}

registerProbe("assFontOrderProbe", "AssFontOrderProbe", "fontOrder", listOf("track", "fonts"))
registerProbe(
	"assGeometryProbe",
	"AssGeometryProbe",
	"probe",
	listOf(libassName, "track", "fonts", "out", "time", "width", "height"),
)
registerProbe("assBenchmark", "AssRenderBenchmark", "bench", listOf(libassName, "assets", "only", "bands"))
