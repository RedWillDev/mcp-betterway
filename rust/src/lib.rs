use std::cell::RefCell;

const MAX_VALUES: usize = 10_000;

thread_local! {
    static VALUES: RefCell<Vec<f64>> = const { RefCell::new(Vec::new()) };
}

#[unsafe(no_mangle)]
pub extern "C" fn abi_version() -> u32 {
    1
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
}
