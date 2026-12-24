use std::cell::RefCell;
use std::cmp::Reverse;

use crate::MAX_VALUES;

const MAX_INDEX_BYTES: usize = 8 * 1024 * 1024;
const MAX_QUERY_BYTES: usize = 4096;
const WEIGHTS: [u32; 5] = [8, 2, 5, 3, 1];

#[derive(Default)]
struct Catalog {
    text: Vec<u8>,
    fields: Vec<[usize; 6]>,
    candidates: Vec<u32>,
    query: Vec<u8>,
}

thread_local! {
    static CATALOG: RefCell<Catalog> = RefCell::new(Catalog::default());
}

#[unsafe(no_mangle)]
pub extern "C" fn catalog_buffer(len: usize) -> *mut u8 {
    if len == 0 || len > MAX_INDEX_BYTES {
        return std::ptr::null_mut();
    }
    CATALOG.with_borrow_mut(|catalog| {
        catalog.fields.clear();
        catalog.text.resize(len, 0);
        catalog.text.as_mut_ptr()
    })
}

fn index_fields(text: &[u8], count: usize) -> Option<Vec<[usize; 6]>> {
    if count == 0 || count > MAX_VALUES || std::str::from_utf8(text).is_err() {
        return None;
    }
    let mut result = Vec::with_capacity(count);
    let mut ends = text.iter().enumerate().filter(|(_, byte)| **byte == 0);
    let mut offset = 0;
    for _ in 0..count {
        let mut fields = [offset; 6];
        for field in &mut fields[1..] {
            let (end, _) = ends.next()?;
            *field = end + 1;
        }
        offset = fields[5];
        result.push(fields);
    }
    (offset == text.len()).then_some(result)
}

#[unsafe(no_mangle)]
pub extern "C" fn catalog_index(count: usize) -> u32 {
    CATALOG.with_borrow_mut(|catalog| {
        let Some(fields) = index_fields(&catalog.text, count) else {
            return 0;
        };
        catalog.fields = fields;
        1
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn catalog_candidates(count: usize) -> *mut u32 {
    if count == 0 || count > MAX_VALUES {
        return std::ptr::null_mut();
    }
    CATALOG.with_borrow_mut(|catalog| {
        catalog.candidates.resize(count, 0);
        catalog.candidates.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn catalog_query(len: usize) -> *mut u8 {
    if len == 0 || len > MAX_QUERY_BYTES {
        return std::ptr::null_mut();
    }
    CATALOG.with_borrow_mut(|catalog| {
        catalog.query.resize(len, 0);
        catalog.query.as_mut_ptr()
    })
}

fn rank(catalog: &mut Catalog, limit: usize) -> Option<usize> {
    if limit == 0 || limit > 50 {
        return None;
    }
    let text = std::str::from_utf8(&catalog.text).ok()?;
    let mut words = std::str::from_utf8(&catalog.query).ok()?.split('\0');
    let exact = words.next()?;
    let terms: Vec<_> = words.collect();
    if terms.len() > 16 || terms.iter().any(|term| term.is_empty()) {
        return None;
    }
    let mut ranked = Vec::with_capacity(catalog.candidates.len());
    for (position, &index) in catalog.candidates.iter().enumerate() {
        let offsets = catalog.fields.get(index as usize)?;
        let mut score = 0;
        for (field, range) in offsets.windows(2).enumerate() {
            let value = text.get(range[0]..range[1] - 1)?;
            if field == 0 && value == exact {
                score += 100;
            }
            score +=
                WEIGHTS[field] * terms.iter().filter(|term| value.contains(**term)).count() as u32;
        }
        ranked.push((Reverse(score), index, position));
    }
    let take = limit.min(ranked.len());
    if take < ranked.len() {
        ranked.select_nth_unstable(take);
    }
    ranked[..take].sort_unstable();
    for (output, &(_, _, position)) in catalog.candidates.iter_mut().zip(&ranked[..take]) {
        *output = position as u32;
    }
    Some(take)
}

#[unsafe(no_mangle)]
pub extern "C" fn catalog_rank(limit: usize) -> u32 {
    CATALOG.with_borrow_mut(|catalog| rank(catalog, limit).map_or(0, |count| count as u32))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranks_candidates_only_and_returns_request_positions() {
        let text = b"weather\0description\0\0\0srv\0other\0weather\0\0\0srv\0".to_vec();
        let fields = index_fields(&text, 2).unwrap();
        let mut catalog = Catalog {
            text,
            fields,
            candidates: vec![1, 0],
            query: b"weather\0weather".to_vec(),
        };
        assert_eq!(rank(&mut catalog, 1), Some(1));
        assert_eq!(catalog.candidates[0], 1);
        catalog.candidates = vec![2];
        assert_eq!(rank(&mut catalog, 1), None);
        assert!(index_fields(b"no delimiters", 1).is_none());
        assert!(index_fields(&catalog.text, 1).is_none());
    }
}
