using System.Collections.Concurrent;

namespace Likyly;

/// <summary>
/// Where the circuit breaker keeps its state (see docs/RESILIENCE.md in the repository). The default,
/// <see cref="InMemoryCircuitStore"/>, lives in one client's memory. Plug your own to share the state across processes or
/// servers - Redis, <c>IDistributedCache</c>, ... - so that one failure protects every process:
/// <code>
/// sealed class DistributedCircuitStore(IDistributedCache cache) : ICircuitStore
/// {
///     public async ValueTask&lt;string?&gt; GetAsync(string key, CancellationToken ct = default) =&gt; await cache.GetStringAsync(key, ct);
///     public async ValueTask SetAsync(string key, string value, TimeSpan ttl, CancellationToken ct = default) =&gt;
///         await cache.SetStringAsync(key, value, new DistributedCacheEntryOptions { AbsoluteExpirationRelativeToNow = ttl }, ct);
/// }
/// </code>
/// Implementations must be thread-safe. A store that throws is treated as empty: LIKYLY is called as usual.
/// </summary>
public interface ICircuitStore
{
    /// <summary>The value stored under <paramref name="key"/>, or null when there is none (or it has expired).</summary>
    ValueTask<string?> GetAsync(string key, CancellationToken ct = default);

    /// <summary>Stores <paramref name="value"/> under <paramref name="key"/>; it may be dropped once <paramref name="ttl"/> has passed.</summary>
    ValueTask SetAsync(string key, string value, TimeSpan ttl, CancellationToken ct = default);
}

/// <summary>
/// The default <see cref="ICircuitStore"/>: in this process's memory. Each client gets its own; pass the same instance to
/// several clients to share the state between them.
/// </summary>
public sealed class InMemoryCircuitStore : ICircuitStore
{
    private readonly ConcurrentDictionary<string, (string Value, DateTimeOffset Expires)> _entries = new();

    /// <inheritdoc/>
    public ValueTask<string?> GetAsync(string key, CancellationToken ct = default)
    {
        if (!_entries.TryGetValue(key, out var entry))
        {
            return ValueTask.FromResult<string?>(null);
        }

        if (entry.Expires <= DateTimeOffset.UtcNow)
        {
            _entries.TryRemove(new KeyValuePair<string, (string, DateTimeOffset)>(key, entry));
            return ValueTask.FromResult<string?>(null);
        }

        return ValueTask.FromResult<string?>(entry.Value);
    }

    /// <inheritdoc/>
    public ValueTask SetAsync(string key, string value, TimeSpan ttl, CancellationToken ct = default)
    {
        _entries[key] = (value, DateTimeOffset.UtcNow + (ttl > TimeSpan.Zero ? ttl : TimeSpan.Zero));
        return ValueTask.CompletedTask;
    }
}
