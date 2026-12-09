//! The resilience contract shared by every LIKYLY integration (docs/RESILIENCE.md in the SDK repository): a page is
//! never blocked by LIKYLY. Recommendation and event calls get a short time limit (2 s unless you set a timeout) and
//! go through a circuit breaker: after a timeout, a network error, a 5xx or a 429, no request is sent for a pause
//! (30 s, or the `Retry-After` of a 429 / 503 between 1 s and 300 s). While it is open, recommendations fail at once
//! with [`Error::CircuitOpen`](crate::Error::CircuitOpen) and events are skipped. Optionally, the last good answer of
//! the same call (up to 24 h old) is returned instead of an error.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::error::Error;

/// Where the breaker (and the last good answers, when [`last_good_fallback`](crate::LikylyBuilder::last_good_fallback)
/// is on) are kept. The default is a [`MemoryCircuitStore`] per client; implement this over Redis, memcached or your
/// framework's cache so that one failure protects every process of your site.
///
/// Values are short strings (the breaker: epoch milliseconds) or JSON documents (last good answers, a few KB).
/// Implementations must not panic and should swallow their own errors: a lost write only costs a request.
pub trait CircuitStore: Send + Sync {
    /// The value stored under `key`, if it has not expired.
    fn get(&self, key: &str) -> Option<String>;
    /// Stores `value` under `key` for `ttl`.
    fn set(&self, key: &str, value: String, ttl: Duration);
}

/// Milliseconds since the Unix epoch, injectable in tests.
pub(crate) type Clock = Arc<dyn Fn() -> u64 + Send + Sync>;

pub(crate) fn system_clock() -> Clock {
    Arc::new(|| SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64))
}

const MAX_MEMORY_ENTRIES: usize = 1000;

/// The default [`CircuitStore`]: in memory, honours TTLs, keeps at most 1000 entries. Share one
/// `Arc<MemoryCircuitStore>` between several clients of the same process to give them one breaker.
pub struct MemoryCircuitStore {
    entries: Mutex<HashMap<String, (String, u64)>>,
    clock: Clock,
}

impl MemoryCircuitStore {
    /// An empty store.
    pub fn new() -> Self {
        Self::with_clock(system_clock())
    }

    /// Test hook: a store that reads time from `clock` (epoch milliseconds).
    #[doc(hidden)]
    pub fn with_clock(clock: Arc<dyn Fn() -> u64 + Send + Sync>) -> Self {
        Self { entries: Mutex::new(HashMap::new()), clock }
    }
}

impl Default for MemoryCircuitStore {
    fn default() -> Self {
        Self::new()
    }
}

impl std::fmt::Debug for MemoryCircuitStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MemoryCircuitStore").finish_non_exhaustive()
    }
}

impl CircuitStore for MemoryCircuitStore {
    fn get(&self, key: &str) -> Option<String> {
        let now = (self.clock)();
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        match entries.get(key) {
            Some((value, expires)) if *expires > now => Some(value.clone()),
            Some(_) => {
                entries.remove(key);
                None
            }
            None => None,
        }
    }

    fn set(&self, key: &str, value: String, ttl: Duration) {
        let now = (self.clock)();
        let expires = now.saturating_add(ttl.as_millis() as u64);
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        if entries.len() >= MAX_MEMORY_ENTRIES && !entries.contains_key(key) {
            entries.retain(|_, (_, e)| *e > now);
            if entries.len() >= MAX_MEMORY_ENTRIES {
                if let Some(oldest) = entries.iter().min_by_key(|(_, (_, e))| *e).map(|(k, _)| k.clone()) {
                    entries.remove(&oldest);
                }
            }
        }
        entries.insert(key.to_string(), (value, expires));
    }
}

/// The pause when no usable `Retry-After` came with the failure.
pub(crate) const DEFAULT_PAUSE: Duration = Duration::from_secs(30);
const MIN_PAUSE: Duration = Duration::from_secs(1);
const MAX_PAUSE: Duration = Duration::from_secs(300);
/// How old a last good answer may be and still be shown.
pub(crate) const LAST_GOOD_TTL: Duration = Duration::from_secs(24 * 3600);
/// The time limit of recommendation and event calls when the caller set no timeout.
pub(crate) const GUARDED_TIMEOUT: Duration = Duration::from_secs(2);

/// One breaker per client (per LIKYLY API address), its state in a [`CircuitStore`].
#[derive(Clone)]
pub(crate) struct Breaker {
    pub store: Arc<dyn CircuitStore>,
    pub key: String,
    pub clock: Clock,
}

impl Breaker {
    pub fn new(store: Arc<dyn CircuitStore>, base_url: &str, clock: Clock) -> Self {
        Self { store, key: format!("likyly:circuit:{base_url}"), clock }
    }

    pub fn now(&self) -> u64 {
        (self.clock)()
    }

    /// The recorded "open until" (epoch ms), if any - possibly already past.
    pub fn until(&self) -> Option<u64> {
        self.store.get(&self.key).and_then(|v| v.trim().parse::<u64>().ok()).filter(|u| *u > 0)
    }

    pub fn open(&self, pause: Duration) {
        let until = self.now().saturating_add(pause.as_millis() as u64);
        self.store.set(&self.key, until.to_string(), pause);
    }

    pub fn close(&self) {
        self.store.set(&self.key, "0".to_string(), Duration::from_secs(1));
    }
}

/// The pause this failure opens the breaker for, or `None` when it must not trip it (a setup problem: 4xx but 429).
pub(crate) fn trip_pause(error: &Error) -> Option<Duration> {
    match error {
        Error::Timeout(_) | Error::Network(_) => Some(DEFAULT_PAUSE),
        other => {
            let api = other.api()?;
            if api.status_code != 429 && api.status_code < 500 {
                return None;
            }
            match api.retry_after {
                Some(d) if matches!(api.status_code, 429 | 503) => Some(d.clamp(MIN_PAUSE, MAX_PAUSE)),
                _ => Some(DEFAULT_PAUSE),
            }
        }
    }
}

/// FNV-1a, 64 bits: stable across processes and builds (unlike std's hasher), so a shared store finds the same
/// key from every process. Not cryptographic - only a cache key.
pub(crate) fn fnv1a(data: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in data {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    #[test]
    fn memory_store_honours_ttl_and_stays_bounded() {
        let now = Arc::new(AtomicU64::new(1_000));
        let n = now.clone();
        let store = MemoryCircuitStore::with_clock(Arc::new(move || n.load(Ordering::SeqCst)));
        store.set("a", "1".into(), Duration::from_secs(2));
        assert_eq!(store.get("a").as_deref(), Some("1"));
        now.store(3_000, Ordering::SeqCst);
        assert_eq!(store.get("a"), None);
        for i in 0..(MAX_MEMORY_ENTRIES + 50) {
            store.set(&format!("k{i}"), "v".into(), Duration::from_secs(60 + i as u64));
        }
        assert_eq!(store.entries.lock().unwrap().len(), MAX_MEMORY_ENTRIES);
        assert!(store.get(&format!("k{}", MAX_MEMORY_ENTRIES + 49)).is_some(), "the newest entry is kept");
        assert!(store.get("k0").is_none(), "the one closest to expiry went first");
    }

    #[test]
    fn fnv1a_is_stable() {
        assert_eq!(fnv1a(b""), 0xcbf2_9ce4_8422_2325);
        assert_eq!(fnv1a(b"a"), 0xaf63_dc4c_8601_ec8c);
    }
}
