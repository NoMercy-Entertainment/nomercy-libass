// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

import org.jetbrains.kotlin.gradle.ExperimentalWasmDsl
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
	alias(libs.plugins.kotlin.multiplatform)
	alias(libs.plugins.android.kmp.library)
	`maven-publish`
}

kotlin {
	explicitApi()
	compilerOptions { allWarningsAsErrors.set(true) }
	applyDefaultHierarchyTemplate()
	jvm { compilerOptions.jvmTarget.set(JvmTarget.JVM_21) }
	androidLibrary {
		namespace = "tv.nomercy.libass.api"
		compileSdk = 36
		minSdk = 29
		compilations.configureEach {
			compileTaskProvider.configure { compilerOptions.jvmTarget.set(JvmTarget.JVM_21) }
		}
	}
	@OptIn(ExperimentalWasmDsl::class)
	wasmJs { browser() }
	iosArm64()
	iosSimulatorArm64()
	iosX64()
	tvosArm64()
	tvosSimulatorArm64()
	sourceSets {
		commonMain.dependencies { implementation(libs.kotlinx.coroutines.core) }
		commonTest.dependencies {
			implementation(kotlin("test"))
			implementation(libs.kotlinx.coroutines.test)
		}
	}
}
