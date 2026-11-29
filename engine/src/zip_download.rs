//! Streaming stored ZIP for packaging extracted files into an unseekable download.
//! `zip::ZipWriter::finish` writes its whole central directory in one synchronous
//! call. This writer yields a record per browser write and accepts metadata updates
//! after the local header has been sent.

use flate2::Crc;
use std::collections::{HashMap, VecDeque};
use std::ffi::{CString, c_char};
use std::rc::Rc;

const MAX_LEGACY_SIZE: u64 = u32::MAX as u64;
const MAX_LEGACY_COUNT: usize = u16::MAX as usize;
const FLAGS_UTF8: u16 = 0x0800;
const FLAGS_DESCRIPTOR: u16 = FLAGS_UTF8 | 0x0008;
const VERSION_ZIP64: u16 = 45;
const MADE_BY_UNIX: u16 = (3 << 8) | VERSION_ZIP64;
const FILE_ATTRIBUTES: u32 = 0o100644 << 16;
const DIRECTORY_ATTRIBUTES: u32 = (0o40755 << 16) | 0x10;

#[derive(Clone, Copy)]
struct Timestamp {
    dos: u32,
    unix: Option<u32>,
}

impl Timestamp {
    fn new(dos: u32, unix_seconds: f64) -> Self {
        Self {
            dos,
            unix: unix_seconds
                .is_finite()
                .then(|| i32::try_from(unix_seconds as i64).ok())
                .flatten()
                .map(|seconds| seconds as u32),
        }
    }
}

struct Entry {
    name: Rc<str>,
    offset: u64,
    crc: u32,
    size: u64,
    directory: bool,
    time: Timestamp,
}

impl Entry {
    fn flags(&self) -> u16 {
        if self.directory {
            FLAGS_UTF8
        } else {
            FLAGS_DESCRIPTOR
        }
    }

    fn local_header(&self) -> Vec<u8> {
        let mut header = Record::with_capacity(30 + self.name.len());
        header.u32(0x04034b50);
        header.u16(VERSION_ZIP64);
        header.u16(self.flags());
        header.u16(0); // Stored.
        header.u32(self.time.dos);
        header.u32(0); // File CRC and sizes follow in the descriptor.
        header.u32(0);
        header.u32(0);
        header.u16(self.name.len() as u16);
        header.u16(0);
        header.bytes(self.name.as_bytes());
        header.0
    }

    fn descriptor(&self) -> Vec<u8> {
        let wide = self.size >= MAX_LEGACY_SIZE;
        let mut descriptor = Record::with_capacity(if wide { 24 } else { 16 });
        descriptor.u32(0x08074b50);
        descriptor.u32(self.crc);
        if wide {
            descriptor.u64(self.size);
            descriptor.u64(self.size);
        } else {
            descriptor.u32(self.size as u32);
            descriptor.u32(self.size as u32);
        }
        descriptor.0
    }

    fn central_header(&self) -> Vec<u8> {
        let wide_size = self.size >= MAX_LEGACY_SIZE;
        let wide_offset = self.offset >= MAX_LEGACY_SIZE;
        let zip64_length = u16::from(wide_size) * 16 + u16::from(wide_offset) * 8;
        let extra_length = if zip64_length == 0 {
            0
        } else {
            4 + zip64_length
        } + u16::from(self.time.unix.is_some()) * 9;
        let mut header = Record::with_capacity(46 + self.name.len() + usize::from(extra_length));
        header.u32(0x02014b50);
        header.u16(MADE_BY_UNIX);
        header.u16(VERSION_ZIP64);
        header.u16(self.flags());
        header.u16(0); // Stored.
        header.u32(self.time.dos);
        header.u32(self.crc);
        header.u32(legacy_size(self.size));
        header.u32(legacy_size(self.size));
        header.u16(self.name.len() as u16);
        header.u16(extra_length);
        header.u16(0); // Comment length.
        header.u16(0); // Starting disk.
        header.u16(0); // Internal attributes.
        header.u32(if self.directory {
            DIRECTORY_ATTRIBUTES
        } else {
            FILE_ATTRIBUTES
        });
        header.u32(legacy_size(self.offset));
        header.bytes(self.name.as_bytes());
        if zip64_length != 0 {
            header.u16(0x0001);
            header.u16(zip64_length);
            if wide_size {
                header.u64(self.size);
                header.u64(self.size);
            }
            if wide_offset {
                header.u64(self.offset);
            }
        }
        if let Some(seconds) = self.time.unix {
            header.u16(0x5455);
            header.u16(5);
            header.bytes(&[1]); // Modification time only.
            header.u32(seconds);
        }
        header.0
    }
}

struct Record(Vec<u8>);

impl Record {
    fn with_capacity(capacity: usize) -> Self {
        Self(Vec::with_capacity(capacity))
    }

    fn u16(&mut self, value: u16) {
        self.bytes(&value.to_le_bytes());
    }

    fn u32(&mut self, value: u32) {
        self.bytes(&value.to_le_bytes());
    }

    fn u64(&mut self, value: u64) {
        self.bytes(&value.to_le_bytes());
    }

    fn bytes(&mut self, value: &[u8]) {
        self.0.extend_from_slice(value);
    }
}

fn legacy_size(value: u64) -> u32 {
    value.min(MAX_LEGACY_SIZE) as u32
}

fn footer(count: usize, start: u64, size: u64, offset: u64) -> Vec<u8> {
    let wide = count >= MAX_LEGACY_COUNT || start >= MAX_LEGACY_SIZE || size >= MAX_LEGACY_SIZE;
    let mut footer = Record::with_capacity(if wide { 98 } else { 22 });
    if wide {
        footer.u32(0x06064b50);
        footer.u64(44);
        footer.u16(MADE_BY_UNIX);
        footer.u16(VERSION_ZIP64);
        footer.u32(0);
        footer.u32(0);
        footer.u64(count as u64);
        footer.u64(count as u64);
        footer.u64(size);
        footer.u64(start);
        footer.u32(0x07064b50);
        footer.u32(0);
        footer.u64(offset);
        footer.u32(1);
    }
    footer.u32(0x06054b50);
    footer.u16(0);
    footer.u16(0);
    footer.u16(count.min(MAX_LEGACY_COUNT) as u16);
    footer.u16(count.min(MAX_LEGACY_COUNT) as u16);
    footer.u32(legacy_size(size));
    footer.u32(legacy_size(start));
    footer.u16(0);
    footer.0
}

enum Pending {
    FileHeader(usize),
    Descriptor(usize),
}

enum Finalization {
    Open,
    Central { start: u64, next: usize },
    Done,
}

struct OpenFile {
    index: usize,
    crc: Crc,
}

struct ZipDownload {
    now: Timestamp,
    offset: u64,
    entries: Vec<Entry>,
    by_name: HashMap<Rc<str>, usize>,
    times: HashMap<String, Timestamp>,
    open: Option<OpenFile>,
    waiting_directories: VecDeque<usize>,
    pending: Option<Pending>,
    finalization: Finalization,
}

impl ZipDownload {
    fn new(now: Timestamp) -> Self {
        Self {
            now,
            offset: 0,
            entries: Vec::new(),
            by_name: HashMap::new(),
            times: HashMap::new(),
            open: None,
            waiting_directories: VecDeque::new(),
            pending: None,
            finalization: Finalization::Open,
        }
    }

    fn set_time(&mut self, name: &str, time: Timestamp) {
        let index = self
            .by_name
            .get(name)
            .or_else(|| self.by_name.get(format!("{name}/").as_str()));
        if let Some(&index) = index {
            self.entries[index].time = time;
        }
        self.times.insert(name.into(), time);
    }

    fn claim(&mut self, name: &str, directory: bool) -> Result<usize, String> {
        if !matches!(self.finalization, Finalization::Open) {
            return Err("ZIP download is already finished".into());
        }
        let path = name.strip_suffix('/').unwrap_or(name);
        if name.contains(['\\', '\0'])
            || path.split('/').any(|part| matches!(part, "" | "." | ".."))
        {
            return Err(format!("Unsafe ZIP entry path: {name}"));
        }
        if self.by_name.contains_key(name) {
            return Err(format!("Duplicate ZIP entry: {name}"));
        }
        if name.len() > usize::from(u16::MAX) {
            return Err(format!("ZIP entry path is too long: {name}"));
        }
        let name: Rc<str> = name.into();
        let index = self.entries.len();
        self.by_name.insert(Rc::clone(&name), index);
        self.entries.push(Entry {
            name,
            directory,
            offset: 0,
            crc: 0,
            size: 0,
            time: self.times.get(path).copied().unwrap_or(self.now),
        });
        Ok(index)
    }

    fn directory(&mut self, name: &str) -> Result<(), String> {
        let name = format!("{}/", name.trim_end_matches('/'));
        if !self.by_name.contains_key(name.as_str()) {
            let index = self.claim(&name, true)?;
            self.waiting_directories.push_back(index);
        }
        Ok(())
    }

    fn begin(&mut self, name: &str) -> Result<(), String> {
        let index = self.claim(name, false)?;
        self.open = Some(OpenFile {
            index,
            crc: Crc::new(),
        });
        self.pending = Some(Pending::FileHeader(index));
        Ok(())
    }

    fn write(&mut self, bytes: &[u8]) -> Result<(), String> {
        let open = self.open.as_mut().ok_or("No ZIP entry is open")?;
        open.crc.update(bytes);
        self.entries[open.index].size += bytes.len() as u64;
        self.offset += bytes.len() as u64;
        Ok(())
    }

    fn end(&mut self) {
        if let Some(open) = self.open.take() {
            self.entries[open.index].crc = open.crc.sum();
            self.pending = Some(Pending::Descriptor(open.index));
        }
    }

    fn finish(&mut self) {
        if matches!(self.finalization, Finalization::Open) {
            self.finalization = Finalization::Central {
                start: self.offset,
                next: 0,
            };
        }
    }

    fn local_header(&mut self, index: usize) -> Vec<u8> {
        let entry = &mut self.entries[index];
        entry.offset = self.offset;
        entry.local_header()
    }

    fn next(&mut self) -> Option<Vec<u8>> {
        let bytes = if let Some(pending) = self.pending.take() {
            match pending {
                Pending::FileHeader(index) => self.local_header(index),
                Pending::Descriptor(index) => self.entries[index].descriptor(),
            }
        } else if self.open.is_none()
            && let Some(index) = self.waiting_directories.pop_front()
        {
            self.local_header(index)
        } else if let Finalization::Central { start, next } = &mut self.finalization {
            if let Some(entry) = self.entries.get(*next) {
                *next += 1;
                entry.central_header()
            } else {
                let bytes = footer(*next, *start, self.offset - *start, self.offset);
                self.finalization = Finalization::Done;
                bytes
            }
        } else {
            return None;
        };
        self.offset += bytes.len() as u64;
        Some(bytes)
    }
}

// The JavaScript bridge owns this handle. Buffer pointers stay valid until the next
// operation on the handle, and are used synchronously before awaiting the sink.
pub struct ZipDownloadBridge {
    writer: ZipDownload,
    input: Vec<u8>,
    output: Vec<u8>,
    error: Option<CString>,
}

impl ZipDownloadBridge {
    fn status(&mut self, result: Result<(), String>) -> i32 {
        match result {
            Ok(()) => 0,
            Err(message) => {
                self.error = CString::new(message.replace('\0', "\\0")).ok();
                -1
            }
        }
    }

    fn operate_on_name(
        &mut self,
        length: usize,
        operation: impl FnOnce(&mut ZipDownload, &str) -> Result<(), String>,
    ) -> i32 {
        let result =
            input_name(&self.input, length).and_then(|name| operation(&mut self.writer, name));
        self.status(result)
    }
}

fn input_name(input: &[u8], length: usize) -> Result<&str, String> {
    let bytes = input.get(..length).ok_or("Invalid ZIP input length")?;
    std::str::from_utf8(bytes).map_err(|_| "Invalid UTF-8 ZIP entry path".into())
}

#[unsafe(no_mangle)]
pub extern "C" fn zip_download_new(dos: u32, unix_seconds: f64) -> *mut ZipDownloadBridge {
    Box::into_raw(Box::new(ZipDownloadBridge {
        writer: ZipDownload::new(Timestamp::new(dos, unix_seconds)),
        input: Vec::new(),
        output: Vec::new(),
        error: None,
    }))
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn zip_download_free(state: *mut ZipDownloadBridge) {
    drop(unsafe { Box::from_raw(state) });
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn zip_download_input(
    state: *mut ZipDownloadBridge,
    length: usize,
) -> *mut u8 {
    let input = &mut unsafe { &mut *state }.input;
    if input.len() < length {
        input.resize(length, 0);
    }
    input.as_mut_ptr()
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn zip_download_output(state: *const ZipDownloadBridge) -> *const u8 {
    unsafe { &*state }.output.as_ptr()
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn zip_download_error(state: *const ZipDownloadBridge) -> *const c_char {
    unsafe { &*state }
        .error
        .as_ref()
        .map_or(std::ptr::null(), |error| error.as_ptr())
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn zip_download_lookup(state: *mut ZipDownloadBridge, length: usize) -> i32 {
    let state = unsafe { &mut *state };
    match input_name(&state.input, length) {
        Ok(name) => i32::from(state.writer.by_name.contains_key(name)),
        Err(message) => state.status(Err(message)),
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn zip_download_begin(state: *mut ZipDownloadBridge, length: usize) -> i32 {
    unsafe { &mut *state }.operate_on_name(length, ZipDownload::begin)
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn zip_download_directory(
    state: *mut ZipDownloadBridge,
    length: usize,
) -> i32 {
    unsafe { &mut *state }.operate_on_name(length, ZipDownload::directory)
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn zip_download_time(
    state: *mut ZipDownloadBridge,
    length: usize,
    dos: u32,
    unix_seconds: f64,
) -> i32 {
    unsafe { &mut *state }.operate_on_name(length, |writer, name| {
        writer.set_time(name, Timestamp::new(dos, unix_seconds));
        Ok(())
    })
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn zip_download_write(state: *mut ZipDownloadBridge, length: usize) -> i32 {
    let state = unsafe { &mut *state };
    let result = state
        .input
        .get(..length)
        .ok_or_else(|| "Invalid ZIP input length".into())
        .and_then(|bytes| state.writer.write(bytes));
    state.status(result)
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn zip_download_end(state: *mut ZipDownloadBridge) {
    unsafe { &mut *state }.writer.end();
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn zip_download_finish(state: *mut ZipDownloadBridge) {
    unsafe { &mut *state }.writer.finish();
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn zip_download_next(state: *mut ZipDownloadBridge) -> usize {
    let state = unsafe { &mut *state };
    state.output = state.writer.next().unwrap_or_default();
    state.output.len()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{self, Read, Seek, SeekFrom};

    struct SparseArchive {
        prefix: Vec<u8>,
        hole: u64,
        suffix: Vec<u8>,
        position: u64,
    }

    impl Read for SparseArchive {
        fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
            let hole_start = self.prefix.len() as u64;
            let suffix_start = hole_start + self.hole;
            let count = if self.position < hole_start {
                (&self.prefix[self.position as usize..]).read(buffer)?
            } else if self.position < suffix_start {
                let count = (suffix_start - self.position).min(buffer.len() as u64) as usize;
                buffer[..count].fill(0);
                count
            } else {
                let offset = (self.position - suffix_start).min(self.suffix.len() as u64) as usize;
                (&self.suffix[offset..]).read(buffer)?
            };
            self.position += count as u64;
            Ok(count)
        }
    }

    impl Seek for SparseArchive {
        fn seek(&mut self, position: SeekFrom) -> io::Result<u64> {
            let position = match position {
                SeekFrom::Start(position) => i128::from(position),
                SeekFrom::End(offset) => {
                    self.prefix.len() as i128
                        + i128::from(self.hole)
                        + self.suffix.len() as i128
                        + i128::from(offset)
                }
                SeekFrom::Current(offset) => i128::from(self.position) + i128::from(offset),
            };
            self.position = position
                .try_into()
                .map_err(|_| io::Error::other("Invalid position"))?;
            Ok(self.position)
        }
    }

    const TIMESTAMP: Timestamp = Timestamp {
        dos: (0x5022 << 16) | 0x1883,
        unix: Some(1_577_934_246),
    };

    #[test]
    fn extended_timestamp_uses_signed_unix_seconds() {
        assert_eq!(Timestamp::new(0, -1.0).unix, Some(u32::MAX));
        assert_eq!(
            Timestamp::new(0, i32::MAX as f64).unix,
            Some(i32::MAX as u32)
        );
        assert_eq!(Timestamp::new(0, i32::MAX as f64 + 1.0).unix, None);
        assert_eq!(Timestamp::new(0, f64::NAN).unix, None);
    }

    #[test]
    fn checksum_continues_across_chunks() {
        let mut zip = ZipDownload::new(TIMESTAMP);
        zip.begin("file").unwrap();
        zip.next();
        zip.write(b"12345").unwrap();
        zip.write(b"6789").unwrap();
        zip.end();
        let descriptor = zip.next().unwrap();
        assert_eq!(descriptor[4..8], 0xcbf43926u32.to_le_bytes());
        assert_eq!(descriptor[8..12], 9u32.to_le_bytes());
    }

    #[test]
    fn directory_waits_for_the_open_file_and_keeps_its_time() {
        let mut zip = ZipDownload::new(Timestamp { dos: 0, unix: None });
        zip.begin("ünï/çødé.txt").unwrap();
        assert_eq!(zip.next().unwrap()[30..], *"ünï/çødé.txt".as_bytes());
        zip.directory("later///").unwrap();
        zip.directory("later").unwrap();
        zip.set_time("later", TIMESTAMP);
        assert!(zip.next().is_none());
        zip.end();
        assert_eq!(zip.next().unwrap()[..4], 0x08074b50u32.to_le_bytes());
        let directory = zip.next().unwrap();
        assert_eq!(directory[30..], *b"later/");
        assert_eq!(directory[10..14], TIMESTAMP.dos.to_le_bytes());
        assert!(zip.next().is_none());
    }

    #[test]
    fn rejects_duplicate_unsafe_and_overlong_names() {
        let mut zip = ZipDownload::new(TIMESTAMP);
        zip.begin("same").unwrap();
        zip.next();
        zip.end();
        zip.next();
        assert!(zip.begin("same").unwrap_err().contains("Duplicate"));
        for path in ["", "/abs", "../escape", "a/./b", "a//b", "a\0b", "a\\b"] {
            assert!(zip.begin(path).unwrap_err().contains("Unsafe"));
        }
        assert!(
            zip.begin(&"é".repeat(32_768))
                .unwrap_err()
                .contains("too long")
        );
    }

    #[test]
    fn zip64_at_size_and_offset_sentinels() {
        let mut zip = ZipDownload::new(TIMESTAMP);
        zip.begin("large").unwrap();
        let prefix = zip.next().unwrap();
        zip.entries[0].size = MAX_LEGACY_SIZE;
        zip.offset += MAX_LEGACY_SIZE;
        zip.end();
        let descriptor = zip.next().unwrap();
        assert_eq!(descriptor.len(), 24);
        assert_eq!(descriptor[8..16], MAX_LEGACY_SIZE.to_le_bytes());
        let second_offset = zip.offset;
        zip.begin("second").unwrap();
        let second_local = zip.next().unwrap();
        zip.write(b"second-file").unwrap();
        zip.end();
        let second_descriptor = zip.next().unwrap();
        let central_start = zip.offset;
        zip.finish();
        let first = zip.next().unwrap();
        let second = zip.next().unwrap();
        assert_eq!(first[20..28], [0xff; 8]);
        assert_eq!(first[51..55], [1, 0, 16, 0]);
        assert_eq!(first[55..63], MAX_LEGACY_SIZE.to_le_bytes());
        assert_eq!(second[42..46], [0xff; 4]);
        assert_eq!(second[52..56], [1, 0, 8, 0]);
        assert_eq!(second[56..64], second_offset.to_le_bytes());
        let end = zip.next().unwrap();
        assert_eq!(end[0..4], 0x06064b50u32.to_le_bytes());
        assert_eq!(end[48..56], central_start.to_le_bytes());
        assert_eq!(end[56..60], 0x07064b50u32.to_le_bytes());
        assert_eq!(end[76..80], 0x06054b50u32.to_le_bytes());
        assert!(zip.next().is_none());

        let suffix = [
            descriptor.as_slice(),
            &second_local,
            b"second-file",
            &second_descriptor,
            &first,
            &second,
            &end,
        ]
        .concat();
        let mut archive = zip::ZipArchive::new(SparseArchive {
            prefix,
            hole: MAX_LEGACY_SIZE,
            suffix,
            position: 0,
        })
        .unwrap();
        let mut large = archive.by_name("large").unwrap();
        assert_eq!(large.size(), MAX_LEGACY_SIZE);
        let mut beginning = [1; 64];
        large.read_exact(&mut beginning).unwrap();
        assert_eq!(beginning, [0; 64]);
        drop(large);
        let mut second_data = Vec::new();
        archive
            .by_name("second")
            .unwrap()
            .read_to_end(&mut second_data)
            .unwrap();
        assert_eq!(second_data, b"second-file");
    }

    #[test]
    fn zip64_at_entry_count_sentinel() {
        let footer = footer(MAX_LEGACY_COUNT, 0, 0, 0);
        assert_eq!(footer[0..4], 0x06064b50u32.to_le_bytes());
        assert_eq!(footer[32..40], (MAX_LEGACY_COUNT as u64).to_le_bytes());
        assert_eq!(footer[86..88], u16::MAX.to_le_bytes());
    }
}
