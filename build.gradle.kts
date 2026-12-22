// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

import org.gradle.api.publish.PublishingExtension
import org.gradle.plugins.signing.SigningExtension

plugins { signing }

val pins =
	java.util.Properties().apply {
		file("native/versions.env").inputStream().use { load(it) }
	}
val release =
	listOf("LIBASS_VERSION", "LIBASS_REVISION")
		.map { pins.getProperty(it) }
		.filter { it.isNotBlank() }
		.joinToString("-")

subprojects {
	group = "tv.nomercy"
	version = release
	pluginManager.withPlugin("maven-publish") {
		val key = providers.gradleProperty("signingInMemoryKey").orNull
		if (!key.isNullOrBlank()) {
			pluginManager.apply("signing")
			val publications = extensions.getByType<PublishingExtension>().publications
			extensions.configure<SigningExtension> {
				useInMemoryPgpKeys(
					providers.gradleProperty("signingInMemoryKeyId").orNull?.takeIf { it.isNotBlank() },
					key,
					providers.gradleProperty("signingInMemoryKeyPassword").orNull,
				)
				sign(publications)
			}
		}
		extensions.configure<PublishingExtension> {
			repositories.maven {
				name = "staging"
				url = uri(rootProject.layout.buildDirectory.dir("maven"))
			}
		}
	}
}
