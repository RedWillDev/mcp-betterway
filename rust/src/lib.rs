use std::cell::RefCell;
use std::collections::VecDeque;

mod catalog;
mod schema;

const MAX_VALUES: usize = 10_000;
const MAX_WIRE_BYTES: usize = 256 * 1024;

thread_local! {
    static VALUES: RefCell<Vec<f64>> = const { RefCell::new(Vec::new()) };
    static WIRE: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static QUOTA: RefCell<Option<Quota>> = const { RefCell::new(None) };
}

#[unsafe(no_mangle)]
pub extern "C" fn abi_version() -> u32 {
    3
}

struct Quota {
    times: VecDeque<f64>,
    limit: usize,
    window: f64,
    ordered: bool,
}

impl Quota {
    fn prune(&mut self, now: f64) {
        let cutoff = now - self.window;
        if self.ordered && cutoff.is_finite() {
            while self.times.front().is_some_and(|time| *time <= cutoff) {
                self.times.pop_front();
            }
        } else {
            self.times.retain(|time| *time > cutoff);
        }
        if self.times.is_empty() {
            self.ordered = true;
        }
    }

    fn record(&mut self, now: f64) -> bool {
        if self.times.len() >= self.limit {
            return false;
        }
        if !now.is_finite() || self.times.back().is_some_and(|last| *last > now) {
            self.ordered = false;
        }
        self.times.push_back(now);
        true
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn quota_init(limit: usize, window_ms: u32) -> u32 {
    if limit == 0 || limit > MAX_VALUES || window_ms == 0 || window_ms > 3_600_000 {
        return 0;
    }
    QUOTA.with_borrow_mut(|quota| {
        *quota = Some(Quota {
            times: VecDeque::new(),
            limit,
            window: f64::from(window_ms),
            ordered: true,
        });
    });
    1
}

#[unsafe(no_mangle)]
pub extern "C" fn quota_available(now: f64) -> u32 {
    QUOTA.with_borrow_mut(|quota| {
        let Some(quota) = quota.as_mut() else {
            return 0;
        };
        quota.prune(now);
        u32::from(quota.times.len() < quota.limit)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn quota_record(now: f64) -> u32 {
    QUOTA.with_borrow_mut(|quota| u32::from(quota.as_mut().is_some_and(|q| q.record(now))))
}

#[unsafe(no_mangle)]
pub extern "C" fn wire_buffer() -> *mut u8 {
    WIRE.with_borrow_mut(|wire| {
        wire.resize(MAX_WIRE_BYTES, 0);
        wire.as_mut_ptr()
    })
}

// Operates on JSON produced by the host serializer. Syntax is still checked by
// JSON.parse; strings (including escaped quotes) do not affect nesting depth.
fn bounded_wire(input: &[u8]) -> bool {
    let mut depth = 0usize;
    let mut quoted = false;
    let mut escaped = false;
    for &byte in input {
        if quoted {
            if escaped {
                escaped = false;
            } else if byte == b'\\' {
                escaped = true;
            } else if byte == b'"' {
                quoted = false;
            }
            continue;
        }
        if depth > 64 && !matches!(byte, b'}' | b']' | b' ' | b'\n' | b'\r' | b'\t') {
            return false;
        }
        match byte {
            b'"' => quoted = true,
            b'{' | b'[' => depth += 1,
            b'}' | b']' => {
                let Some(next) = depth.checked_sub(1) else {
                    return false;
                };
                depth = next;
            }
            _ => {}
        }
    }
    depth == 0 && !quoted
}

#[unsafe(no_mangle)]
pub extern "C" fn wire_depth_ok(len: usize) -> u32 {
    WIRE.with_borrow(|wire| u32::from(wire.get(..len).is_some_and(bounded_wire)))
}

#[unsafe(no_mangle)]
pub extern "C" fn reserve_values(len: usize) -> *mut f64 {
    if len == 0 || len > MAX_VALUES {
        return std::ptr::null_mut();
    }
    VALUES.with_borrow_mut(|values| {
        values.resize(len, 0.0);
        values.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn percentile_pair() -> u32 {
    VALUES.with_borrow_mut(|values| {
        if values.is_empty() || values.iter().any(|v| !v.is_finite() || *v < 0.0) {
            return 0;
        }
        let middle = values.len().div_ceil(2) - 1;
        let upper = (values.len() * 95).div_ceil(100) - 1;
        values.select_nth_unstable_by(upper, f64::total_cmp);
        let p95 = values[upper];
        values[..=upper].select_nth_unstable_by(middle, f64::total_cmp);
        let p50 = values[middle];
        values[0] = p50;
        if values.len() > 1 {
            values[1] = p95;
        }
        1
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allocation_is_bounded() {
        assert!(reserve_values(0).is_null());
        assert!(reserve_values(MAX_VALUES + 1).is_null());
        assert!(!reserve_values(MAX_VALUES).is_null());
    }

    #[test]
    fn percentile_selection_is_exact() {
        VALUES.with_borrow_mut(|values| *values = vec![10.0, 2.0, 4.0, 8.0, 6.0]);
        assert_eq!(percentile_pair(), 1);
        VALUES.with_borrow(|values| assert_eq!(&values[..2], &[6.0, 10.0]));
        VALUES.with_borrow_mut(|values| *values = vec![f64::NAN]);
        assert_eq!(percentile_pair(), 0);
    }

    #[test]
    fn quota_preserves_boundary_and_clock_regressions() {
        assert_eq!(quota_init(0, 100), 0);
        assert_eq!(quota_init(MAX_VALUES + 1, 100), 0);
        assert_eq!(quota_init(2, 100), 1);
        assert_eq!(quota_available(100.0), 1);
        assert_eq!(quota_record(100.0), 1);
        assert_eq!(quota_available(50.0), 1);
        assert_eq!(quota_record(50.0), 1);
        assert_eq!(quota_record(51.0), 0);
        assert_eq!(quota_available(149.0), 0);
        assert_eq!(quota_available(150.0), 1);
        assert_eq!(quota_record(150.0), 1);
        assert_eq!(quota_available(200.0), 1);
    }

    #[test]
    fn wire_depth_ignores_escaped_quotes_and_brackets() {
        assert!(bounded_wire(br#"{"text":"\\\"[{}]","items":[[]]}"#));
        let empty = format!("{}{}", "[".repeat(65), "]".repeat(65));
        assert!(bounded_wire(empty.as_bytes()));
        let value = format!("{}0{}", "[".repeat(65), "]".repeat(65));
        assert!(!bounded_wire(value.as_bytes()));
        assert!(!bounded_wire(b"[["));
        assert!(!bounded_wire(b"]"));
        wire_buffer();
        assert_eq!(wire_depth_ok(MAX_WIRE_BYTES + 1), 0);
    }
}
