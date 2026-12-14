package tv.nomercy.player.video.ass

import java.io.File

internal object FallbackFont {
    val path: String by lazy {
        val file = File.createTempFile("nomercy-ass-", ".ttf")
        file.deleteOnExit()
        requireNotNull(FallbackFont::class.java.getResourceAsStream("/default.ttf")).use { stream ->
            file.outputStream().use { stream.copyTo(it) }
        }
        file.absolutePath
    }
}
