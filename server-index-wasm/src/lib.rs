//! Raw `extern "C"` Wasm ABI over [`silverbullet_index::IndexEngine`].
//!
//! Avoids `wasm-bindgen` runtime glue to keep the compiled `.wasm` minimal.
//! A single-threaded `IndexEngine` and output scratch buffer `LAST_RESULT` live
//! in `thread_local!` storage.
//!
//! ## Calling convention
//! - Host allocates input buffers with `alloc(len)` and frees them with `dealloc(ptr, len)`.
//! - Calls returning `i32` return `>= 0` on success (for JSON/binary producers, the byte length
//!   written to `LAST_RESULT`; for `load_snapshot_section`, the snapshot's section count) and `-1`
//!   on error (with a UTF-8 error message written to `LAST_RESULT`).
//! - `get_stats` writes JSON to `LAST_RESULT` and returns its byte length.
//!
//! ## Snapshots
//! - Load: `load_snapshot_section(ptr, len)` for each stored section in index order, then
//!   `finish_snapshot()`, which swaps the loaded engine in. Sections stream into a pending
//!   loader, so only one section at a time crosses into linear memory. Any error drops the
//!   loader; `reset` drops it too.
//! - Save: `save_snapshot(full)` writes `[u32 count]` then `count` times
//!   `[u32 section index][u32 byte length][bytes]` (little-endian) to `LAST_RESULT`.
//! - Read `LAST_RESULT` via `(last_result_ptr(), last_result_len())` immediately before the
//!   next Wasm call, since any subsequent call may overwrite or reallocate `LAST_RESULT`.
//!
//! ## JSON payload shapes
//! - `replace_pages_batch`: `Array<{ page: string, entries: IndexEntry[] }>` -> `MutationResult`
//! - `upsert_page_objects`: `{ page: string, entries: IndexEntry[] }` -> `MutationResult`
//! - `clear_page`: raw UTF-8 `page` string -> `MutationResult`
//! - `delete_object`: `{ page: string, tag: string, ref: string }` -> `MutationResult`
//! - `get_by_ref`: `{ page: string, tag: string, ref: string }` -> `DocLocator | null`
//! - `execute_query`: `QueryPlan` -> `QueryResponse`
//! - `get_stats`: (no input) -> `IndexStats`

use serde::{Deserialize, Serialize};
use silverbullet_index::{IndexEngine, IndexEntry, MutationResult, QueryPlan, SnapshotLoader};
use std::alloc::{alloc as std_alloc, dealloc as std_dealloc, Layout};
use std::cell::RefCell;
use std::collections::HashSet;
use std::ptr::NonNull;

thread_local! {
    static ENGINE: RefCell<IndexEngine> = RefCell::new(IndexEngine::new());
    static LAST_RESULT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static LOADER: RefCell<Option<SnapshotLoader>> = const { RefCell::new(None) };
}

#[derive(Deserialize)]
struct PageEntriesInput {
    page: String,
    entries: Vec<IndexEntry>,
}

#[derive(Deserialize)]
struct RefInput {
    page: String,
    tag: String,
    #[serde(rename = "ref")]
    ref_str: String,
}

unsafe fn read_bytes<'a>(ptr: *const u8, len: usize) -> Result<&'a [u8], &'static str> {
    if len == 0 {
        return Ok(&[]);
    }
    if ptr.is_null() {
        return Err("null input pointer");
    }
    // SAFETY: Caller guarantees `[ptr, ptr + len)` is a valid readable slice in Wasm linear memory.
    Ok(unsafe { std::slice::from_raw_parts(ptr, len) })
}

fn read_utf8<'a>(ptr: *const u8, len: usize) -> Result<&'a str, String> {
    // SAFETY: Caller passes pointer/length allocated via `alloc` in linear memory.
    let bytes = unsafe { read_bytes(ptr, len) }.map_err(str::to_owned)?;
    std::str::from_utf8(bytes).map_err(|e| format!("invalid UTF-8 input: {e}"))
}

fn read_json<T: for<'de> Deserialize<'de>>(ptr: *const u8, len: usize) -> Result<T, String> {
    // SAFETY: Caller passes pointer/length allocated via `alloc` in linear memory.
    let bytes = unsafe { read_bytes(ptr, len) }.map_err(str::to_owned)?;
    serde_json::from_slice(bytes).map_err(|e| format!("invalid JSON input: {e}"))
}

fn set_last_error(msg: &str) -> i32 {
    LAST_RESULT.with(|buf| {
        let mut b = buf.borrow_mut();
        b.clear();
        b.extend_from_slice(msg.as_bytes());
    });
    -1
}

fn write_last_json<T: Serialize>(value: &T) -> i32 {
    LAST_RESULT.with(|buf| {
        let mut b = buf.borrow_mut();
        b.clear();
        match serde_json::to_writer(&mut *b, value) {
            Ok(()) => b.len() as i32,
            Err(e) => {
                b.clear();
                b.extend_from_slice(format!("JSON serialization error: {e}").as_bytes());
                -1
            }
        }
    })
}

#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    if len == 0 {
        return NonNull::<u8>::dangling().as_ptr();
    }
    let Ok(layout) = Layout::from_size_align(len, 1) else {
        return std::ptr::null_mut();
    };
    // SAFETY: `len > 0` and alignment is 1.
    unsafe { std_alloc(layout) }
}

/// # Safety
/// `ptr` must have been returned by `alloc(len)` and not yet freed.
#[no_mangle]
pub unsafe extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    if len == 0 || ptr.is_null() {
        return;
    }
    if let Ok(layout) = Layout::from_size_align(len, 1) {
        // SAFETY: `ptr` was allocated via `alloc(len)` with alignment 1.
        unsafe { std_dealloc(ptr, layout) };
    }
}

#[no_mangle]
pub extern "C" fn last_result_ptr() -> *const u8 {
    LAST_RESULT.with(|buf| buf.borrow().as_ptr())
}

#[no_mangle]
pub extern "C" fn last_result_len() -> usize {
    LAST_RESULT.with(|buf| buf.borrow().len())
}

#[no_mangle]
pub extern "C" fn reset() {
    ENGINE.with(|e| *e.borrow_mut() = IndexEngine::new());
    LOADER.with(|l| *l.borrow_mut() = None);
    LAST_RESULT.with(|buf| buf.borrow_mut().clear());
}

/// # Safety
/// `[ptr, ptr + len)` must be valid readable Wasm linear memory.
#[no_mangle]
pub unsafe extern "C" fn replace_pages_batch(ptr: *const u8, len: usize) -> i32 {
    let items: Vec<PageEntriesInput> = match read_json(ptr, len) {
        Ok(v) => v,
        Err(e) => return set_last_error(&e),
    };
    let result = ENGINE.with(|e| {
        let mut engine = e.borrow_mut();
        let mut generation = engine.generation();
        let mut seen = HashSet::new();
        let mut changed_tags = Vec::new();
        for item in items {
            let res = engine.replace_page(&item.page, &item.entries);
            generation = res.generation;
            for tag in res.changed_tags {
                if seen.insert(tag.clone()) {
                    changed_tags.push(tag);
                }
            }
        }
        MutationResult {
            generation,
            changed_tags,
        }
    });
    write_last_json(&result)
}

/// # Safety
/// `[ptr, ptr + len)` must be valid readable Wasm linear memory.
#[no_mangle]
pub unsafe extern "C" fn upsert_page_objects(ptr: *const u8, len: usize) -> i32 {
    let input: PageEntriesInput = match read_json(ptr, len) {
        Ok(v) => v,
        Err(e) => return set_last_error(&e),
    };
    let result = ENGINE.with(|e| {
        e.borrow_mut()
            .upsert_page_objects(&input.page, &input.entries)
    });
    write_last_json(&result)
}

/// # Safety
/// `[ptr, ptr + len)` must be valid readable Wasm linear memory.
#[no_mangle]
pub unsafe extern "C" fn clear_page(ptr: *const u8, len: usize) -> i32 {
    let page = match read_utf8(ptr, len) {
        Ok(s) => s,
        Err(e) => return set_last_error(&e),
    };
    let result = ENGINE.with(|e| e.borrow_mut().clear_page(page));
    write_last_json(&result)
}

/// # Safety
/// `[ptr, ptr + len)` must be valid readable Wasm linear memory.
#[no_mangle]
pub unsafe extern "C" fn delete_object(ptr: *const u8, len: usize) -> i32 {
    let input: RefInput = match read_json(ptr, len) {
        Ok(v) => v,
        Err(e) => return set_last_error(&e),
    };
    let result = ENGINE.with(|e| {
        e.borrow_mut()
            .delete_object(&input.page, &input.tag, &input.ref_str)
    });
    write_last_json(&result)
}

/// # Safety
/// `[ptr, ptr + len)` must be valid readable Wasm linear memory.
#[no_mangle]
pub unsafe extern "C" fn get_by_ref(ptr: *const u8, len: usize) -> i32 {
    let input: RefInput = match read_json(ptr, len) {
        Ok(v) => v,
        Err(e) => return set_last_error(&e),
    };
    let result = ENGINE.with(|e| {
        e.borrow()
            .get_by_ref(&input.page, &input.tag, &input.ref_str)
    });
    write_last_json(&result)
}

/// # Safety
/// `[ptr, ptr + len)` must be valid readable Wasm linear memory.
#[no_mangle]
pub unsafe extern "C" fn execute_query(ptr: *const u8, len: usize) -> i32 {
    let plan: QueryPlan = match read_json(ptr, len) {
        Ok(v) => v,
        Err(e) => return set_last_error(&e),
    };
    let result = ENGINE.with(|e| e.borrow_mut().execute_query(&plan));
    write_last_json(&result)
}

#[no_mangle]
pub extern "C" fn section_count() -> usize {
    ENGINE.with(|e| e.borrow().section_count())
}

#[no_mangle]
pub extern "C" fn save_snapshot(full: u32) -> i32 {
    let sections = ENGINE.with(|e| e.borrow_mut().save_snapshot(full != 0));
    LAST_RESULT.with(|buf| {
        let mut b = buf.borrow_mut();
        b.clear();
        b.reserve(4 + sections.iter().map(|(_, s)| 8 + s.len()).sum::<usize>());
        b.extend_from_slice(&(sections.len() as u32).to_le_bytes());
        for (idx, bytes) in sections {
            b.extend_from_slice(&(idx as u32).to_le_bytes());
            b.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
            b.extend_from_slice(&bytes);
        }
        b.len() as i32
    })
}

/// # Safety
/// `[ptr, ptr + len)` must be valid readable Wasm linear memory.
#[no_mangle]
pub unsafe extern "C" fn load_snapshot_section(ptr: *const u8, len: usize) -> i32 {
    // SAFETY: Caller passes pointer/length allocated via `alloc` in linear memory.
    let bytes = match unsafe { read_bytes(ptr, len) } {
        Ok(b) => b,
        Err(e) => return set_last_error(e),
    };
    LOADER.with(|l| {
        let mut slot = l.borrow_mut();
        match slot.get_or_insert_with(SnapshotLoader::new).push(bytes) {
            Ok(count) => count as i32,
            Err(err) => {
                *slot = None;
                set_last_error(&err.to_string())
            }
        }
    })
}

#[no_mangle]
pub extern "C" fn finish_snapshot() -> i32 {
    let loader = LOADER.with(|l| l.borrow_mut().take()).unwrap_or_default();
    match loader.finish() {
        Ok(engine) => {
            ENGINE.with(|e| *e.borrow_mut() = engine);
            0
        }
        Err(err) => set_last_error(&err.to_string()),
    }
}

#[no_mangle]
pub extern "C" fn get_stats() -> usize {
    let stats = ENGINE.with(|e| e.borrow().stats());
    let len = write_last_json(&stats);
    if len < 0 {
        0
    } else {
        len as usize
    }
}
