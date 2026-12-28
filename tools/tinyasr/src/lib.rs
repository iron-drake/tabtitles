//! What Tabtitles needs of TinyASR, for JavaScript to call. Files, sound and texts are passed as an address in the
//! memory of this module and a size.

use std::alloc::{Layout, alloc, dealloc};
use std::slice;
use std::str;

use tinyasr::Recognizer;
use tinyasr::lid::{Mode, Model as Detector};

fn layout(bytes: usize) -> Layout {
    Layout::from_size_align(bytes.max(1), 16).unwrap()
}

/// Memory for JavaScript to write to.
#[unsafe(no_mangle)]
pub extern "C" fn reserve(bytes: usize) -> *mut u8 {
    // SAFETY: the size is never zero.
    unsafe { alloc(layout(bytes)) }
}

/// # Safety
/// The memory comes from `reserve`, with the same size.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn release(address: *mut u8, bytes: usize) {
    unsafe { dealloc(address, layout(bytes)) }
}

/// From the contents of a .tzf file. Zero if they are damaged.
///
/// # Safety
/// There are so many bytes at this address.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn open_recognizer(file: *const u8, bytes: usize) -> Option<Box<Speech>> {
    let file = unsafe { slice::from_raw_parts(file, bytes) };
    Some(Box::new(Speech { recognizer: Recognizer::load(file).ok()?, text: String::new() }))
}

/// A recognizer and the last text that it wrote.
pub struct Speech {
    recognizer: Recognizer,
    text: String,
}

/// Writes down what is said in one of its languages. Returns how sure it is, as a log-probability.
///
/// # Safety
/// There are so many samples and bytes at these addresses.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn transcribe(
    speech: &mut Speech,
    audio: *const f32,
    samples: usize,
    language: *const u8,
    bytes: usize,
    eager: f32,
) -> f32 {
    let audio = unsafe { slice::from_raw_parts(audio, samples) };
    let language = str::from_utf8(unsafe { slice::from_raw_parts(language, bytes) }).unwrap();
    let (text, sureness) = speech.recognizer.transcribe(audio, language, eager).unwrap();
    speech.text = text;
    sureness
}

#[unsafe(no_mangle)]
pub extern "C" fn text_address(speech: &Speech) -> *const u8 {
    speech.text.as_ptr()
}

#[unsafe(no_mangle)]
pub extern "C" fn text_bytes(speech: &Speech) -> usize {
    speech.text.len()
}

/// From the contents of tinylid.bin. Zero if they are damaged.
///
/// # Safety
/// There are so many bytes at this address.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn open_detector(file: *const u8, bytes: usize) -> Option<Box<Detector>> {
    Detector::from_bytes(unsafe { slice::from_raw_parts(file, bytes) }).ok().map(Box::new)
}

/// How much more it sounds like the first language of a pair such as "en,ja" than like the second: the logarithm of how
/// many times as likely it is.
///
/// # Safety
/// There are so many samples and bytes at these addresses.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn compare(
    detector: &Detector,
    audio: *const f32,
    samples: usize,
    pair: *const u8,
    bytes: usize,
) -> f32 {
    let audio = unsafe { slice::from_raw_parts(audio, samples) };
    let pair = str::from_utf8(unsafe { slice::from_raw_parts(pair, bytes) }).unwrap();
    let (first, second) = pair.split_once(',').unwrap();
    // What sounds like a close relative of one of them counts for that one, such as Ukrainian for Russian.
    let likely = detector.restrict(&detector.predict(audio, Mode::Fast), &[first, second]);
    let of = |code: &str| {
        let i = detector.languages().iter().position(|language| language == code).unwrap();
        likely[i].max(1e-9).ln()
    };
    of(first) - of(second)
}
