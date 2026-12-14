package tv.nomercy.libass

internal actual fun fontConcurrency(): Int {
	val runtime = Runtime.getRuntime()
	val memoryLimit = (runtime.maxMemory() / (64L * 1024 * 1024)).coerceIn(1, 12).toInt()
	return runtime.availableProcessors().coerceIn(1, memoryLimit)
}
