package tv.nomercy.libass

import platform.Foundation.NSProcessInfo

internal actual fun fontConcurrency(): Int = NSProcessInfo.processInfo.activeProcessorCount.toInt().coerceIn(1, 12)
