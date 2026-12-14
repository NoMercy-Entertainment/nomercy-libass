package tv.nomercy.libass

internal actual fun Error.isMemoryExhausted(): Boolean = this is OutOfMemoryError
