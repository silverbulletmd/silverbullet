//! Raw `extern "C"` Wasm ABI over [`silverbullet_index::IndexEngine`].
//!
//! Avoids `wasm-bindgen` runtime glue to keep the compiled `.wasm` minimal.
//! A single-threaded `IndexEngine` and output scratch buffer `LAST_RESULT` live
//! in `thread_local!` storage.
//!
//! ## Calling convention
//! - Host allocates input buffers with `alloc(len)` and frees them with `dealloc(ptr, len)`.
//! - Calls returning `i32` return `>= 0` on success (for JSON/binary producers, the byte length
//!   written to `LAST_RESULT`; for `load_snapshot_section`, the engine section count) and `-1`
//!   on error (with a UTF-8 error message written to `LAST_RESULT`).
//! - Calls returning `usize` (`dirty_sections`, `get_stats`) write JSON to `LAST_RESULT` and
//!   return its byte length.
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
//! - `dirty_sections`: (no input) -> `number[]`
//! - `get_stats`: (no input) -> `IndexStats`

use serde::{Deserialize, Serialize};
use silverbullet_index::{IndexEngine, IndexEntry, MutationResult, QueryPlan};
use std::alloc::{alloc as std_alloc, dealloc as std_dealloc, Layout};
use std::cell::RefCell;
use std::collections::HashSet;
use std::ptr::NonNull;

thread_local! {
    static ENGINE: RefCell<IndexEngine> = RefCell::new(IndexEngine::new());
    static LAST_RESULT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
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
pub extern "C" fn snapshot_section_count() -> usize {
    ENGINE.with(|e| e.borrow().snapshot_section_count())
}

#[no_mangle]
pub extern "C" fn dirty_sections() -> usize {
    let dirty = ENGINE.with(|e| e.borrow().dirty_sections());
    let len = write_last_json(&dirty);
    if len < 0 {
        0
    } else {
        len as usize
    }
}

#[no_mangle]
pub extern "C" fn clear_dirty_sections() {
    ENGINE.with(|e| e.borrow_mut().clear_dirty_sections());
}

#[no_mangle]
pub extern "C" fn save_snapshot_section(section_idx: usize) -> i32 {
    ENGINE.with(|e| {
        let engine = e.borrow();
        let count = engine.snapshot_section_count();
        if section_idx >= count {
            return set_last_error(&format!(
                "snapshot section index {section_idx} out of range (count: {count})"
            ));
        }
        LAST_RESULT.with(|buf| {
            let mut b = buf.borrow_mut();
            b.clear();
            engine.save_snapshot_section(section_idx, &mut b);
            b.len() as i32
        })
    })
}

/// # Safety
/// `[ptr, ptr + len)` must be valid readable Wasm linear memory.
#[no_mangle]
pub unsafe extern "C" fn load_snapshot_section(
    section_idx: usize,
    ptr: *const u8,
    len: usize,
) -> i32 {
    // SAFETY: Caller passes pointer/length allocated via `alloc` in linear memory.
    let bytes = match unsafe { read_bytes(ptr, len) } {
        Ok(b) => b,
        Err(e) => return set_last_error(e),
    };
    ENGINE.with(
        |e| match e.borrow_mut().load_snapshot_section(section_idx, bytes) {
            Ok(sections) => sections as i32,
            Err(err) => set_last_error(&err.to_string()),
        },
    )
}

#[no_mangle]
pub extern "C" fn compact_if_needed() -> u32 {
    u32::from(ENGINE.with(|e| e.borrow_mut().compact_if_needed()))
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
