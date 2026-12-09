namespace Likyly.Internal;

/// <summary>The calls a page waits for, covered by the resilience contract (docs/RESILIENCE.md).</summary>
internal enum Guarded
{
    /// <summary><c>POST /placements/{slug}/recommend</c> and <c>POST /getRec</c>.</summary>
    Recommend,

    /// <summary><c>POST /events/{type}</c>, <c>/events/batch</c>, <c>/events/identify</c>.</summary>
    Event,
}

/// <summary>The last good recommendation answer per call (same placement and context), kept up to 24 hours, in memory.</summary>
internal sealed class LastGoodAnswers
{
    internal const long MaxAgeMs = 24L * 60 * 60 * 1000;
    private const int MaxEntries = 500;

    private readonly object _lock = new();
    private readonly Dictionary<string, (Result Result, long SavedAt)> _entries = new();
    private readonly Queue<string> _order = new();

    public void Put(string key, Result result, long now)
    {
        if (result.Data is null)
        {
            return;
        }

        lock (_lock)
        {
            if (!_entries.ContainsKey(key))
            {
                _order.Enqueue(key);
            }

            _entries[key] = (result, now);
            while (_entries.Count > MaxEntries && _order.TryDequeue(out var oldest))
            {
                _entries.Remove(oldest);
            }
        }
    }

    public Result? Get(string key, long now)
    {
        lock (_lock)
        {
            if (!_entries.TryGetValue(key, out var entry))
            {
                return null;
            }

            return now - entry.SavedAt < MaxAgeMs ? entry.Result : null;
        }
    }
}
