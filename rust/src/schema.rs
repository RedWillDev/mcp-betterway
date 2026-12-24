use std::cell::RefCell;

const MAX_NODES: usize = 1024;
const MAX_DEPTH: usize = 32;

thread_local! {
    static GRAPH: RefCell<Vec<u32>> = const { RefCell::new(Vec::new()) };
}

#[unsafe(no_mangle)]
pub extern "C" fn schema_buffer(len: usize) -> *mut u32 {
    if !(2..=2 * MAX_NODES).contains(&len) {
        return std::ptr::null_mut();
    }
    GRAPH.with_borrow_mut(|buffer| {
        buffer.resize(len, 0);
        buffer.as_mut_ptr()
    })
}

#[derive(Clone, Copy)]
enum State {
    Unseen,
    Visiting,
    Done { size: usize, height: usize },
}

fn node_cost(
    offsets: &[u32],
    edges: &[u32],
    seen: &mut [State],
    node: usize,
    depth: usize,
) -> Option<(usize, usize)> {
    if depth > MAX_DEPTH {
        return None;
    }
    match *seen.get(node)? {
        State::Visiting => return None,
        State::Done { size, height } => {
            return (depth + height <= MAX_DEPTH).then_some((size, height));
        }
        State::Unseen => {}
    }
    seen[node] = State::Visiting;
    let mut size = 1;
    let mut height = 0;
    for &child in edges.get(offsets[node] as usize..offsets[node + 1] as usize)? {
        let (child_size, child_height) =
            node_cost(offsets, edges, seen, child as usize, depth + 1)?;
        size += child_size;
        if size > MAX_NODES {
            return None;
        }
        height = height.max(child_height + 1);
    }
    seen[node] = State::Done { size, height };
    Some((size, height))
}

fn bounded_graph(buffer: &[u32], nodes: usize) -> bool {
    if !(1..=MAX_NODES).contains(&nodes) || buffer.len() <= nodes {
        return false;
    }
    let (offsets, edges) = buffer.split_at(nodes + 1);
    if offsets[0] != 0
        || offsets[nodes] as usize != edges.len()
        || edges.len() >= MAX_NODES
        || offsets.windows(2).any(|p| p[0] > p[1])
        || edges.iter().any(|&node| node as usize >= nodes)
    {
        return false;
    }
    let mut seen = vec![State::Unseen; nodes];
    node_cost(offsets, edges, &mut seen, 0, 0).is_some()
}

#[unsafe(no_mangle)]
pub extern "C" fn schema_check(nodes: usize) -> u32 {
    GRAPH.with_borrow(|buffer| u32::from(bounded_graph(buffer, nodes)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_cycles_bad_edges_and_amplification() {
        assert!(bounded_graph(&[0, 2, 2, 1, 1], 2));
        assert!(!bounded_graph(&[0, 1, 2, 1, 0], 2));
        assert!(!bounded_graph(&[0, 1, 1, 2], 2));
        let mut graph: Vec<u32> = (0..12).map(|i| (i * 2).min(20)).collect();
        for child in 1..11 {
            graph.extend([child, child]);
        }
        assert!(!bounded_graph(&graph, 11));
    }
}
