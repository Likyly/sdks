package com.likyly

import java.io.File
import java.io.IOException
import java.util.Properties
import java.util.concurrent.ConcurrentHashMap

/**
 * Where the circuit breaker keeps its state (docs/RESILIENCE.md in the repository). By default every client of the
 * app process shares one [InMemoryCircuitStore]. To keep the state across launches, pass a [FileCircuitStore] on
 * `context.filesDir`, or wrap your `SharedPreferences`:
 *
 *     class PrefsCircuitStore(private val prefs: SharedPreferences) : CircuitStore {
 *         override fun get(key: String): String? = prefs.getString(key, null)
 *         override fun set(key: String, value: String, ttlMillis: Long) { prefs.edit().putString(key, value).apply() }
 *     }
 *
 *     val likyly = Likyly("pk_...", LikylyOptions(circuitStore = PrefsCircuitStore(context.getSharedPreferences("likyly", MODE_PRIVATE))))
 *
 * Implementations must be thread-safe. A store that throws is treated as empty: LIKYLY is called as usual.
 */
public interface CircuitStore {
    /** The value stored under [key], or null when there is none (or it has expired). */
    public fun get(key: String): String?

    /** Stores [value] under [key]; it may be dropped once [ttlMillis] have passed. */
    public fun set(key: String, value: String, ttlMillis: Long)
}

/** A [CircuitStore] in this process's memory. [shared] is the default of every client of the app. */
public class InMemoryCircuitStore : CircuitStore {
    private val entries = ConcurrentHashMap<String, Pair<String, Long>>()

    override fun get(key: String): String? {
        val (value, expires) = entries[key] ?: return null
        if (expires <= System.currentTimeMillis()) {
            entries.remove(key)
            return null
        }
        return value
    }

    override fun set(key: String, value: String, ttlMillis: Long) {
        entries[key] = value to System.currentTimeMillis() + maxOf(0L, ttlMillis)
    }

    public companion object {
        /** The store every client of the app process shares unless it is given another one. */
        public val shared: InMemoryCircuitStore = InMemoryCircuitStore()
    }
}

/**
 * Keeps the circuit breaker's state in a small file, so it survives a relaunch of the app - on Android pass
 * `context.filesDir` (private to the app). The value is the time the pause ends: an old one simply means "closed".
 */
public class FileCircuitStore(dir: File, fileName: String = "likyly_circuit.properties") : CircuitStore {
    private val file = File(dir, fileName)

    @Synchronized
    override fun get(key: String): String? = read().getProperty(key)

    @Synchronized
    override fun set(key: String, value: String, ttlMillis: Long) {
        val props = read()
        props.setProperty(key, value)
        try {
            file.parentFile?.mkdirs()
            file.outputStream().use { props.store(it, null) }
        } catch (_: IOException) {
            // Unwritable storage: the state is lost, LIKYLY is simply called again.
        }
    }

    private fun read(): Properties = Properties().also { props ->
        try {
            if (file.exists()) file.inputStream().use { props.load(it) }
        } catch (_: IOException) {
            // Unreadable: treated as empty.
        } catch (_: IllegalArgumentException) {
            // Malformed: treated as empty.
        }
    }
}

/** The calls a screen waits for, covered by the resilience contract. */
internal enum class Guarded { RECOMMEND, EVENT }

/**
 * One breaker per LIKYLY API address, shared by recommendations and events. It opens on the first timeout, network
 * error, 5xx or 429, for [pauseMs] (30 s by default) - or for the Retry-After of a 429 / 503, between 1 and 300 s.
 * While it is open no request is sent; after the pause the next call is sent. Its state is one value in the
 * [CircuitStore]: the epoch milliseconds until which it is open.
 */
internal class CircuitBreaker(
    private val store: CircuitStore,
    baseUrl: String,
    private val pauseMs: Long,
    private val now: () -> Long,
) {
    private val key = "likyly:circuit:$baseUrl"

    /** Milliseconds left in the pause, 0 when the breaker is closed. */
    fun remainingMillis(): Long {
        val until = try {
            store.get(key)?.trim()?.toLongOrNull()
        } catch (_: Exception) {
            null // an unreachable store must never block LIKYLY
        } ?: return 0
        return maxOf(0L, until - now())
    }

    fun open(failure: LikylyException) {
        val pause = pauseFor(failure)
        try {
            store.set(key, (now() + pause).toString(), pause)
        } catch (_: Exception) {
            // the store is down: this call still failed, the next one is sent
        }
    }

    /** Ends the pause at once. */
    fun close() {
        try {
            store.set(key, "0", 1)
        } catch (_: Exception) {
            // nothing to do
        }
    }

    fun pauseFor(e: LikylyException): Long {
        val after = (e as? ApiException)?.takeIf { it.statusCode == 429 || it.statusCode == 503 }?.retryAfterSeconds ?: return pauseMs
        return minOf(MAX_PAUSE_MS, maxOf(MIN_PAUSE_MS, Math.ceil(after * 1000).toLong()))
    }

    companion object {
        const val MIN_PAUSE_MS = 1_000L
        const val MAX_PAUSE_MS = 300_000L

        /** A timeout, a network error, a 5xx or a 429: LIKYLY down or overloaded, not a mistake in the call. */
        fun trips(e: LikylyException): Boolean =
            e is NetworkException || e is TimeoutException || e is RateLimitException || (e.httpStatus ?: 0) >= 500
    }
}

/** The last good recommendation answer per call (same placement and context), kept up to 24 hours, in memory. */
internal class LastGoodAnswers(private val now: () -> Long) {
    private val entries = object : LinkedHashMap<String, Pair<Map<String, Any?>, Long>>(16, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Pair<Map<String, Any?>, Long>>?): Boolean =
            size > MAX_ENTRIES
    }

    @Synchronized
    fun put(key: String, data: Map<String, Any?>) {
        entries[key] = data to now()
    }

    @Synchronized
    fun get(key: String): Map<String, Any?>? {
        val (data, saved) = entries[key] ?: return null
        if (now() - saved >= MAX_AGE_MS) {
            entries.remove(key)
            return null
        }
        return data
    }

    companion object {
        const val MAX_AGE_MS = 24L * 60 * 60 * 1000
        const val MAX_ENTRIES = 500
    }
}
