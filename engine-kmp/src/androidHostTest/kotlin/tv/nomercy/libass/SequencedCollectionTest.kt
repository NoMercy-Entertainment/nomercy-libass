// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

package tv.nomercy.libass

import java.io.File
import java.io.PrintWriter
import java.io.StringWriter
import java.util.jar.JarFile
import java.util.spi.ToolProvider
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

// The compiler picks Java 21's list methods over Kotlin's own. Android devices without
// them crash, and a test on a newer Java never notices, so this reads the compiled code.
class SequencedCollectionTest {
	@Test
	fun androidCodeCallsNoListMethodThatOlderDevicesMiss() {
		val source = requireNotNull(LibassEngine::class.java.protectionDomain?.codeSource)
		val classes = classesNamingAMethod(File(source.location.toURI()))
		assertTrue(classes.isNotEmpty(), "no class to read in ${source.location}")

		val callers = classes.filter { MISSING.containsMatchIn(disassemble("jar:${source.location}!/$it")) }

		assertEquals(emptyList(), callers)
	}

	// Disassembling is slow. A class that calls a method also holds its name as plain text.
	private fun classesNamingAMethod(compiled: File): List<String> =
		JarFile(compiled).use { jar ->
			jar
				.entries()
				.toList()
				.filter { METHOD.containsMatchIn(jar.getInputStream(it).readBytes().toString(Charsets.ISO_8859_1)) }
				.map { it.name }
		}

	private fun disassemble(classUrl: String): String {
		val output = StringWriter()
		val errors = StringWriter()
		val javap = ToolProvider.findFirst("javap").orElseThrow()
		val exit = javap.run(PrintWriter(output), PrintWriter(errors), "-c", "-p", classUrl)
		assertEquals(0, exit, errors.toString())
		return output.toString()
	}
}

private val METHOD = Regex("(get|add|remove)(First|Last)|reversed")

private val MISSING = Regex("""java/util/(List|LinkedHash\w+|Sequenced\w+)\.($METHOD):""")
