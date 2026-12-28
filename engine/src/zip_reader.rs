//! Bounded ZIP framing, portable path validation, and checked member decoding.
use super::{BoundedOutput, Request, Selection, err, links::regular_quota, member_output, safe};
use serde_json::{Map, Value, json};
use std::{
    collections::HashMap,
    fs::{self, File},
    io::{self, BufReader, Read, Seek, SeekFrom, Write},
};
use unicode_normalization::UnicodeNormalization;
use zip::{
    CompressionMethod, ZipReadOptions,
    read::{ArchiveOffset, Config, OwnedZipFileEntry, ZipFileEntry},
    unstable::read::ZipIterable,
};

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
mod simd;

const MAX_SAFE: u64 = 9_007_199_254_740_991;
const MAX_METADATA_READ: u64 = 64 * 1024 * 1024;
const MAX_METADATA: u64 = 128 * 1024 * 1024;
const MAX_ENTRIES: u64 = 250_000;
const MAX_TARGET: u64 = 16 * 1024;
const MAX_TARGETS: u64 = 4 * 1024 * 1024;
const LOCAL: u32 = 0x0403_4b50;
const CENTRAL: u32 = 0x0201_4b50;
const EOCD: u32 = 0x0605_4b50;
const EOCD64: u32 = 0x0606_4b50;
const LOCATOR: u32 = 0x0706_4b50;
const DESCRIPTOR: u32 = 0x0807_4b50;
const DIGITAL_SIGNATURE: u32 = 0x0505_4b50;
const SMALL_SIZE_MAX: u64 = u32::MAX as u64;

fn signature_offsets(bytes: &[u8], signature: u32) -> impl Iterator<Item = usize> + '_ {
    debug_assert_eq!(&signature.to_le_bytes()[..2], b"PK");
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    let offsets = simd::pk_offsets(bytes);
    #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
    let offsets = 0..bytes.len().saturating_sub(3);
    offsets.filter(move |&i| u32_at(bytes, i) == signature)
}

fn u16_at(bytes: &[u8], offset: usize) -> u16 {
    u16::from_le_bytes(bytes[offset..][..2].try_into().unwrap())
}

fn u32_at(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes(bytes[offset..][..4].try_into().unwrap())
}

fn u64_at(bytes: &[u8], offset: usize) -> u64 {
    u64::from_le_bytes(bytes[offset..][..8].try_into().unwrap())
}

fn read_at(input: &mut (impl Read + Seek), offset: u64, bytes: &mut [u8]) -> Result<(), String> {
    input.seek(SeekFrom::Start(offset)).map_err(err)?;
    input
        .read_exact(bytes)
        .map_err(|error| format!("ZIP metadata read failed: {error}"))
}

struct Directory {
    start: u64,
    end: u64,
    entries: usize,
    origin: u64,
    eocd: u64,
    metadata: u64,
}

impl Directory {
    fn read(input: &mut BufReader<File>) -> Result<Self, String> {
        let length = input.get_ref().metadata().map_err(err)?.len();
        if !(22..=MAX_SAFE).contains(&length) {
            return Err("Invalid ZIP input length".into());
        }
        let start = length.saturating_sub(22 + u64::from(u16::MAX));
        let mut tail = vec![0; (length - start) as usize];
        read_at(input, start, &mut tail)?;
        let mut end_records = signature_offsets(&tail, EOCD).filter(|&offset| {
            offset <= tail.len() - 22
                && offset + 22 + usize::from(u16_at(&tail, offset + 20)) == tail.len()
        });
        let at = end_records
            .next()
            .ok_or("Missing ZIP end record at end of input")?;
        if end_records.next().is_some() {
            return Err("Ambiguous ZIP end records".into());
        }
        let eocd = start + at as u64;
        let classic = &tail[at..][..22];
        let mut locator = [0; 20];
        if let Some(offset) = eocd.checked_sub(20) {
            read_at(input, offset, &mut locator)?;
        }
        let mut counts = (
            u64::from(u16_at(classic, 8)),
            u64::from(u16_at(classic, 10)),
        );
        let mut size = u64::from(u32_at(classic, 12));
        let mut recorded_start = u64::from(u32_at(classic, 16));
        let mut end = eocd;
        let mut metadata = tail.len() as u64;
        let mut origin = None;
        let disks = (u16_at(classic, 4), u16_at(classic, 6));
        if u32_at(&locator, 0) == LOCATOR {
            let locator_pos = eocd - 20;
            if u32_at(&locator, 4) != 0 || u32_at(&locator, 16) != 1 {
                return Err("Split ZIP archives are unsupported".into());
            }
            let record_offset = u64_at(&locator, 8);
            let (position, record) = zip64_end(input, record_offset, locator_pos)?;
            origin = Some(position - record_offset);
            end = position;
            metadata += locator_pos - position + 20;
            if u32_at(&record, 16) != 0
                || u32_at(&record, 20) != 0
                || !matches!(disks, (0 | u16::MAX, 0 | u16::MAX))
            {
                return Err("Split ZIP archives are unsupported".into());
            }
            let zip64_counts = (u64_at(&record, 24), u64_at(&record, 32));
            let zip64_size = u64_at(&record, 40);
            let zip64_start = u64_at(&record, 48);
            let small_count = u64::from(u16::MAX);
            if !matches_wide(counts.0, small_count, zip64_counts.0)
                || !matches_wide(counts.1, small_count, zip64_counts.1)
                || !matches_wide(size, SMALL_SIZE_MAX, zip64_size)
                || !matches_wide(recorded_start, SMALL_SIZE_MAX, zip64_start)
            {
                return Err("ZIP and ZIP64 end records disagree".into());
            }
            (counts, size, recorded_start) = (zip64_counts, zip64_size, zip64_start);
        } else if disks != (0, 0) || size == SMALL_SIZE_MAX || recorded_start == SMALL_SIZE_MAX {
            return Err("Missing ZIP64 end records or split ZIP archive".into());
        }

        if counts.0 != counts.1 || counts.1 > MAX_ENTRIES {
            return Err(
                "ZIP directory exceeds the 250000-entry metadata limit or spans disks".into(),
            );
        }
        if size > MAX_METADATA_READ {
            return Err("ZIP metadata read exceeds the 64 MiB limit".into());
        }
        if counts.1 * 46 > size || size > end {
            return Err("Invalid ZIP central directory size or count".into());
        }
        let origin = match origin {
            Some(origin) => origin,
            None => directory_origin(input, recorded_start, size, end)?,
        };
        let directory_start = recorded_start
            .checked_add(origin)
            .filter(|&position| position <= end - size)
            .ok_or("ZIP central directory offset is out of bounds")?;
        let directory_end = directory_start + size;
        if !signature_gap(input, directory_end, end)? {
            return Err("Unexpected data after ZIP central directory".into());
        }
        metadata += size;
        if metadata > MAX_METADATA {
            return Err("ZIP header reads exceed the 128 MiB metadata budget".into());
        }
        Ok(Self {
            start: directory_start,
            end: directory_end,
            entries: counts.1 as usize,
            origin,
            eocd,
            metadata,
        })
    }

    fn charge(&mut self, size: u64) -> Result<(), String> {
        self.metadata += size;
        if self.metadata > MAX_METADATA {
            return Err("ZIP header reads exceed the 128 MiB metadata budget".into());
        }
        Ok(())
    }
}

fn matches_wide(classic: u64, sentinel: u64, wide: u64) -> bool {
    classic == sentinel || classic == wide
}

fn zip64_end(
    input: &mut BufReader<File>,
    recorded: u64,
    locator: u64,
) -> Result<(u64, [u8; 56]), String> {
    let fits = |position: u64, bytes: &[u8]| {
        u32_at(bytes, 0) == EOCD64
            && (44..=MAX_METADATA_READ - 12).contains(&u64_at(bytes, 4))
            && position + 12 + u64_at(bytes, 4) == locator
    };
    let mut record = [0; 56];
    if recorded <= locator.saturating_sub(56) {
        read_at(input, recorded, &mut record)?;
        if fits(recorded, &record) {
            return Ok((recorded, record));
        }
    }
    // A ZIP attached to an executable may leave the locator relative to the ZIP.
    let lower = recorded.max(locator.saturating_sub(56 + u64::from(u16::MAX)));
    if lower > locator.saturating_sub(56) || locator < 56 {
        return Err("ZIP64 end record is out of bounds".into());
    }
    let mut tail = vec![0; (locator - lower) as usize];
    read_at(input, lower, &mut tail)?;
    let mut offsets = signature_offsets(&tail, EOCD64).filter(|&offset| {
        offset <= tail.len() - 56 && fits(lower + offset as u64, &tail[offset..])
    });
    let offset = offsets
        .next()
        .ok_or("Missing or oversized ZIP64 end record")?;
    if offsets.next().is_some() {
        return Err("Ambiguous ZIP64 end records".into());
    }
    record.copy_from_slice(&tail[offset..][..56]);
    Ok((lower + offset as u64, record))
}

fn directory_origin(
    input: &mut BufReader<File>,
    declared: u64,
    size: u64,
    end: u64,
) -> Result<u64, String> {
    let unshifted = declared <= end - size && signature_gap(input, declared + size, end)?;
    if unshifted {
        return Ok(0);
    }
    let shifted_start = end - size;
    let mut signature = [0; 4];
    if declared < shifted_start && size >= 46 {
        read_at(input, declared, &mut signature)?;
        if u32_at(&signature, 0) == CENTRAL {
            return Err("Ambiguous ZIP central directory offset".into());
        }
    }
    shifted_start
        .checked_sub(declared)
        .ok_or_else(|| "ZIP central directory offset is out of bounds".into())
}

fn signature_gap(input: &mut (impl Read + Seek), start: u64, end: u64) -> Result<bool, String> {
    if start == end {
        return Ok(true);
    }
    if !(6..=6 + u64::from(u16::MAX)).contains(&end.saturating_sub(start)) {
        return Ok(false);
    }
    let mut signature = [0; 6];
    read_at(input, start, &mut signature)?;
    Ok(u32_at(&signature, 0) == DIGITAL_SIGNATURE
        && start + 6 + u64::from(u16_at(&signature, 4)) == end)
}

/// The comment was checked by our end-record scan. Hide it from the decoder's
/// directory discovery so a signature embedded in it cannot select a second archive.
struct ArchiveInput {
    input: BufReader<File>,
    position: u64,
    end: u64,
}

impl Read for ArchiveInput {
    fn read(&mut self, output: &mut [u8]) -> io::Result<usize> {
        let count = (output.len() as u64).min(self.end - self.position) as usize;
        let read = self.input.read(&mut output[..count])?;
        let end = self.position + read as u64;
        let comment_length = (self.end - 2).max(self.position);
        if end > comment_length {
            output[(comment_length - self.position) as usize..read].fill(0);
        }
        self.position = end;
        Ok(read)
    }
}

impl Seek for ArchiveInput {
    fn seek(&mut self, target: SeekFrom) -> io::Result<u64> {
        let position = match target {
            SeekFrom::Start(position) => Some(position),
            SeekFrom::Current(offset) => self.position.checked_add_signed(offset),
            SeekFrom::End(offset) => self.end.checked_add_signed(offset),
        }
        .filter(|&position| position <= self.end)
        .ok_or_else(|| io::Error::other("ZIP seek is out of bounds"))?;
        self.input
            .seek_relative(position as i64 - self.position as i64)?;
        self.position = position;
        Ok(position)
    }
}

#[derive(Default)]
struct Extras<'a> {
    zip64: Option<&'a [u8]>,
    aes: Option<&'a [u8]>,
    unicode: Option<&'a [u8]>,
    ntfs: Option<&'a [u8]>,
    timestamps: Option<&'a [u8]>,
    unix_dates: Option<&'a [u8]>,
    pkware_dates: Option<&'a [u8]>,
    unix_ids: Option<&'a [u8]>,
    info_zip_ids: Option<&'a [u8]>,
}

impl<'a> Extras<'a> {
    fn read(mut bytes: &'a [u8]) -> Result<Self, String> {
        let mut fields = Self::default();
        while !bytes.is_empty() {
            if bytes.len() < 4 {
                return Err("Truncated ZIP extra field".into());
            }
            let id = u16_at(bytes, 0);
            let end = 4 + usize::from(u16_at(bytes, 2));
            let body = bytes.get(4..end).ok_or("Truncated ZIP extra field")?;
            let field = match id {
                0x0001 => &mut fields.zip64,
                0x9901 => &mut fields.aes,
                0x7075 => &mut fields.unicode,
                0x000a => &mut fields.ntfs,
                0x5455 => &mut fields.timestamps,
                0x5855 => &mut fields.unix_dates,
                0x000d => &mut fields.pkware_dates,
                0x7855 => &mut fields.unix_ids,
                0x7875 => &mut fields.info_zip_ids,
                _ => {
                    bytes = &bytes[end..];
                    continue;
                }
            };
            if field.replace(body).is_some() && matches!(id, 0x0001 | 0x9901 | 0x7075) {
                return Err("Duplicate ZIP extra field changes member framing".into());
            }
            bytes = &bytes[end..];
        }
        Ok(fields)
    }

    fn unicode_name(&self, raw: &[u8]) -> Result<Option<&'a str>, String> {
        let Some(extra) = self.unicode else {
            return Ok(None);
        };
        if extra.len() < 5 || extra[0] != 1 {
            return Err("Invalid ZIP Unicode-path extra field".into());
        }
        let mut crc = flate2::Crc::new();
        crc.update(raw);
        if crc.sum() != u32_at(extra, 1) {
            return Ok(None);
        }
        utf8(&extra[5..]).map(Some)
    }
}

fn utf8(bytes: &[u8]) -> Result<&str, String> {
    std::str::from_utf8(bytes).map_err(|_| "Invalid ZIP UTF-8 text".into())
}

fn without_bom(name: &str) -> &str {
    name.strip_prefix('\u{feff}').unwrap_or(name)
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Body {
    crc: u32,
    packed: u64,
    size: u64,
}

impl Body {
    fn read(bytes: &[u8], offset: usize, wide: &mut &[u8]) -> Result<Self, String> {
        let size = wide_value(u32_at(bytes, offset + 8), wide)?;
        let packed = wide_value(u32_at(bytes, offset + 4), wide)?;
        Ok(Self {
            crc: u32_at(bytes, offset),
            packed,
            size,
        })
    }

    fn matches_local(self, local: Self, descriptor: bool) -> bool {
        let matches = |local, central| local == central || (descriptor && local == 0);
        matches(u64::from(local.crc), u64::from(self.crc))
            && matches(local.packed, self.packed)
            && matches(local.size, self.size)
    }

    fn descriptor_len(
        self,
        input: &mut ArchiveInput,
        offset: u64,
        end: u64,
        wide: bool,
    ) -> Result<u64, String> {
        let mut bytes = [0; 24];
        let count = (end - offset).min(bytes.len() as u64) as usize;
        read_at(input, offset, &mut bytes[..count])?;
        let signature = count >= 4 && u32_at(&bytes, 0) == DESCRIPTOR;
        for use_wide in [wide, !wide] {
            for start in [4, 0] {
                if start != 0 && !signature {
                    continue;
                }
                let width = if use_wide { 8 } else { 4 };
                let length = start + 4 + width * 2;
                if count < length || u32_at(&bytes, start) != self.crc {
                    continue;
                }
                let value = |offset| {
                    if use_wide {
                        u64_at(&bytes, offset)
                    } else {
                        u64::from(u32_at(&bytes, offset))
                    }
                };
                if value(start + 4) == self.packed && value(start + 4 + width) == self.size {
                    return Ok(length as u64);
                }
            }
        }
        Err("ZIP data descriptor CRC or size disagrees with central directory".into())
    }
}

fn wide_value(small: u32, wide: &mut &[u8]) -> Result<u64, String> {
    if small != u32::MAX {
        return Ok(u64::from(small));
    }
    let (bytes, rest) = wide
        .split_at_checked(8)
        .ok_or("Missing or truncated ZIP64 extra field")?;
    *wide = rest;
    Ok(u64_at(bytes, 0))
}

struct Member {
    name: String,
    body: Body,
    directory: bool,
    symbolic: bool,
    source: usize,
    metadata: Value,
}

struct Layout {
    member: Member,
    next: u64,
    range: (u64, u64),
}

fn preflight_member(
    input: &mut ArchiveInput,
    directory: &mut Directory,
    entry: &ZipFileEntry<'_>,
    position: u64,
    index: usize,
    paths: &mut Paths,
) -> Result<Layout, String> {
    if entry.central_header_start() != position || directory.end - position < 46 {
        return Err("ZIP central directory entry is out of bounds".into());
    }
    let mut central = [0; 46];
    read_at(input, position, &mut central)?;
    let central_name_len = usize::from(u16_at(&central, 28));
    let central_extra_len = usize::from(u16_at(&central, 30));
    let next = position
        + 46
        + (central_name_len + central_extra_len) as u64
        + u64::from(u16_at(&central, 32));
    if u32_at(&central, 0) != CENTRAL || next > directory.end {
        return Err("Invalid ZIP central directory entry range".into());
    }
    if u16_at(&central, 34) != 0 {
        return Err("Split ZIP archives are unsupported".into());
    }
    let mut central_fields = vec![0; central_name_len + central_extra_len];
    read_at(input, position + 46, &mut central_fields)?;
    let (raw_name, extras) = central_fields.split_at(central_name_len);
    let central_extra = Extras::read(extras)?;
    let mut wide = central_extra.zip64.unwrap_or_default();
    let body = Body::read(&central, 16, &mut wide)?;
    if body.size > MAX_SAFE || body.packed > MAX_SAFE {
        return Err("ZIP entry size exceeds exact browser byte range".into());
    }
    let offset = wide_value(u32_at(&central, 42), &mut wide)?
        .checked_add(directory.origin)
        .filter(|&offset| offset <= directory.start && directory.start - offset >= 30)
        .ok_or("ZIP local header offset is out of bounds")?;
    if entry.header_start() != offset
        || entry.compressed_size() != body.packed
        || entry.size() != body.size
        || entry.crc32() != body.crc
    {
        return Err("ZIP decoder and verified directory fields disagree".into());
    }
    let flags = u16_at(&central, 8);
    if flags & 0x2060 != 0 {
        return Err("ZIP patched data or strong encryption is unsupported".into());
    }
    let descriptor = flags & 8 != 0;
    let encrypted = flags & 1 != 0;
    let method = u16_at(&central, 10);
    let aes = aes_overhead(central_extra.aes, method, encrypted, body.crc)?;
    let overhead = aes.unwrap_or(if encrypted { 12 } else { 0 });
    if body.packed < overhead {
        return Err("ZIP encrypted member is shorter than its authentication framing".into());
    }
    let codec = entry.compression();
    if !zip::SUPPORTED_COMPRESSION_METHODS.contains(&codec) {
        return Err(format!("Unsupported ZIP compression method {codec:?}"));
    }
    if codec == CompressionMethod::Stored && body.packed - overhead != body.size {
        return Err("ZIP stored member size disagrees with its compressed size".into());
    }

    let mut local = [0; 30];
    read_at(input, offset, &mut local)?;
    if u32_at(&local, 0) != LOCAL {
        return Err("Missing ZIP local file header".into());
    }
    if u16_at(&local, 6) & 0x2869 != flags & 0x2869 || u16_at(&local, 8) != method {
        return Err("ZIP local and central header flags or compression method disagree".into());
    }
    let name_len = usize::from(u16_at(&local, 26));
    let extra_len = usize::from(u16_at(&local, 28));
    let data_offset = offset + 30 + (name_len + extra_len) as u64;
    let mut end = data_offset
        .checked_add(body.packed)
        .filter(|&end| end <= directory.start)
        .ok_or("ZIP member data runs beyond the central directory")?;
    directory.charge(
        30 + (name_len + extra_len) as u64
            + if descriptor {
                (directory.start - end).min(24)
            } else {
                0
            },
    )?;
    let mut local_fields = vec![0; name_len + extra_len];
    read_at(input, offset + 30, &mut local_fields)?;
    let (local_name, extras) = local_fields.split_at(name_len);
    if local_name != raw_name {
        return Err("ZIP local and central filenames disagree".into());
    }
    let local_extra = Extras::read(extras)?;
    if local_extra.aes != central_extra.aes {
        return Err("ZIP local and central AES metadata disagree".into());
    }
    let local_body = Body::read(&local, 14, &mut local_extra.zip64.unwrap_or_default())?;
    if !body.matches_local(local_body, descriptor) {
        return Err("ZIP local and central CRC or sizes disagree".into());
    }
    if descriptor {
        end += body.descriptor_len(
            input,
            end,
            directory.start,
            central_extra.zip64.is_some() || local_extra.zip64.is_some(),
        )?;
    }

    let name = match central_extra.unicode_name(raw_name)? {
        Some(name) => without_bom(name).to_owned(),
        None if flags & 0x800 != 0 => without_bom(utf8(raw_name)?).to_owned(),
        None => match std::str::from_utf8(raw_name) {
            Ok(name) => without_bom(name).to_owned(),
            Err(_) => entry.name().map_err(err)?.into_owned(),
        },
    };
    if let Some(local_name) = local_extra.unicode_name(raw_name)?
        && without_bom(local_name) != name
    {
        return Err("ZIP local and central Unicode filenames disagree".into());
    }
    let attributes = u32_at(&central, 38);
    let mode = attributes >> 16;
    let kind = mode & 0o170000;
    let symbolic = kind == 0o120000;
    let directory =
        kind == 0o040000 || (central[5] == 0 && attributes & 0x10 != 0) || name.ends_with('/');
    if !matches!(kind, 0 | 0o100000 | 0o040000 | 0o120000) || (directory && symbolic) {
        return Err("ZIP directory links and special member types are unsupported".into());
    }
    if directory && body.size != 0 {
        return Err("ZIP directory contains unexpected file data".into());
    }
    let path = name.strip_suffix('/').unwrap_or(&name);
    safe(path)?;
    paths.insert(path, index)?;
    let metadata = metadata(
        entry.last_modified(),
        attributes,
        &central_extra,
        &local_extra,
    );
    Ok(Layout {
        member: Member {
            name,
            body,
            directory,
            symbolic,
            source: index,
            metadata,
        },
        next,
        range: (offset, end),
    })
}

fn aes_overhead(
    extra: Option<&[u8]>,
    method: u16,
    encrypted: bool,
    crc: u32,
) -> Result<Option<u64>, String> {
    match extra {
        Some(bytes)
            if bytes.len() == 7
                && method == 99
                && encrypted
                && &bytes[2..4] == b"AE"
                && matches!(u16_at(bytes, 0), 1 | 2) =>
        {
            if u16_at(bytes, 0) == 2 && crc != 0 {
                return Err("ZIP AES AE-2 member declares a CRC".into());
            }
            let overhead = match bytes[4] {
                1 => 20,
                2 => 24,
                3 => 28,
                _ => return Err("Unsupported ZIP AES encryption strength".into()),
            };
            Ok(Some(overhead))
        }
        None if method != 99 => Ok(None),
        _ => Err("Invalid ZIP AES encryption metadata".into()),
    }
}

fn metadata(
    dos: Option<zip::DateTime>,
    attributes: u32,
    central: &Extras<'_>,
    local: &Extras<'_>,
) -> Value {
    let mut times = extra_times(central, false);
    let local_times = extra_times(local, true);
    times[0] = times[0].or(local_times[0]).or_else(|| dos.map(dos_time));
    times[1] = times[1].or(local_times[1]);
    times[2] = times[2].or(local_times[2]);
    let mut values = Map::new();
    for (key, value) in ["modifiedTime", "accessedTime", "createdTime"]
        .into_iter()
        .zip(times)
    {
        if let Some(value) = value {
            values.insert(key.into(), json!(value));
        }
    }
    let mode = attributes >> 16;
    if mode != 0 {
        values.insert("unixMode".into(), json!(mode));
    }
    values.insert("windowsAttributes".into(), json!(attributes & 0xff));
    let central_ids = extra_ids(central);
    let local_ids = extra_ids(local);
    for ((key, central), local) in ["uid", "gid"].into_iter().zip(central_ids).zip(local_ids) {
        if let Some(value) = central.or(local) {
            values.insert(key.into(), json!(value));
        }
    }
    Value::Object(values)
}

fn extra_times(fields: &Extras<'_>, local: bool) -> [Option<i64>; 3] {
    let mut times = [None; 3];
    let epoch_millis = |bytes: &[u8], offset| i64::from(u32_at(bytes, offset) as i32) * 1000;
    for extra in [fields.pkware_dates, fields.unix_dates]
        .into_iter()
        .flatten()
    {
        if extra.len() >= 8 {
            times[0] = Some(epoch_millis(extra, 4));
            times[1] = Some(epoch_millis(extra, 0));
        }
    }
    if let Some(extra) = fields.timestamps.filter(|extra| !extra.is_empty()) {
        let flags = if local { extra[0] } else { extra[0] & 1 };
        let mut at = 1;
        for (index, time) in times.iter_mut().enumerate() {
            if flags & (1 << index) != 0 && at + 4 <= extra.len() {
                *time = Some(epoch_millis(extra, at));
                at += 4;
            }
        }
    }
    if let Some(mut attrs) = fields.ntfs.and_then(|extra| extra.get(4..)) {
        while attrs.len() >= 4 {
            let length = usize::from(u16_at(attrs, 2));
            let Some(value) = attrs.get(4..4 + length) else {
                break;
            };
            if u16_at(attrs, 0) == 1 && value.len() == 24 {
                for (index, time) in times.iter_mut().enumerate() {
                    let millis = (u64_at(value, index * 8) / 10_000) as i64 - 11_644_473_600_000;
                    *time = (millis.abs() <= 8_640_000_000_000_000).then_some(millis);
                }
                break;
            }
            attrs = &attrs[4 + length..];
        }
    }
    times
}

fn extra_ids(fields: &Extras<'_>) -> [Option<u32>; 2] {
    if let Some(ids) = fields.info_zip_ids.and_then(info_zip_ids) {
        return ids.map(Some);
    }
    let ids = fields
        .unix_ids
        .filter(|extra| extra.len() >= 4)
        .or_else(|| {
            [fields.unix_dates, fields.pkware_dates]
                .into_iter()
                .flatten()
                .find_map(|extra| extra.get(8..12))
        });
    ids.map_or([None; 2], |bytes| {
        [Some(u16_at(bytes, 0).into()), Some(u16_at(bytes, 2).into())]
    })
}

fn info_zip_ids(bytes: &[u8]) -> Option<[u32; 2]> {
    fn read_id(bytes: &[u8]) -> Option<(u32, &[u8])> {
        let (&length, bytes) = bytes.split_first()?;
        if length > 4 {
            return None;
        }
        let (id, rest) = bytes.split_at_checked(usize::from(length))?;
        let mut value = [0; 4];
        value[..id.len()].copy_from_slice(id);
        Some((u32::from_le_bytes(value), rest))
    }
    let (uid, rest) = read_id(bytes.get(1..)?)?;
    let (gid, _) = read_id(rest)?;
    Some([uid, gid])
}

// DOS timestamps carry no timezone. Interpret the calendar fields in UTC.
fn dos_time(date: zip::DateTime) -> i64 {
    let year = i64::from(date.year());
    let years = year - 1970;
    let leap_years = |y: i64| y / 4 - y / 100 + y / 400;
    let mut days = years * 365 + leap_years(year - 1) - leap_years(1969);
    let month_starts = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];
    days += month_starts[usize::from(date.month() - 1)] + i64::from(date.day()) - 1;
    if date.month() > 2 && leap_years(year) > leap_years(year - 1) {
        days += 1;
    }
    (days * 86_400
        + i64::from(date.hour()) * 3600
        + i64::from(date.minute()) * 60
        + i64::from(date.second()))
        * 1000
}

#[derive(Default)]
struct Paths(Vec<(String, usize)>);

fn path_key(path: &str) -> String {
    if path.is_ascii() {
        // ASCII is already NFC. Keep the same ancestor sort order as below.
        let mut key = path.as_bytes().to_vec();
        for byte in &mut key {
            *byte = if *byte == b'/' {
                0
            } else {
                byte.to_ascii_lowercase()
            };
        }
        return String::from_utf8(key).expect("ASCII key");
    }
    path.nfc()
        .flat_map(char::to_uppercase)
        .flat_map(char::to_lowercase)
        .nfc()
        // Sort descendants next to their ancestors even when another name has
        // punctuation that sorts before '/'. NUL is forbidden in input paths.
        .map(|ch| if ch == '/' { '\0' } else { ch })
        .collect()
}

fn valid_component(component: &str) -> bool {
    if component.is_empty()
        || component.ends_with(['.', ' '])
        || component.contains(['\\', ':'])
        || component.bytes().any(|byte| byte < 32)
    {
        return false;
    }
    let stem = component.split('.').next().unwrap_or_default().as_bytes();
    ![b"con", b"prn", b"aux", b"nul"]
        .into_iter()
        .any(|reserved| stem.eq_ignore_ascii_case(reserved))
        && !(stem.len() == 4
            && matches!(stem[3], b'1'..=b'9')
            && (stem[..3].eq_ignore_ascii_case(b"com") || stem[..3].eq_ignore_ascii_case(b"lpt")))
}

impl Paths {
    fn insert(&mut self, path: &str, index: usize) -> Result<(), String> {
        if !path.split('/').all(valid_component) {
            return Err(format!("Unsafe ZIP archive path: {path}"));
        }
        self.0.push((path_key(path), index));
        Ok(())
    }

    fn validate(&mut self, members: &[Member]) -> Result<(), String> {
        self.0
            .sort_unstable_by(|first, second| first.0.cmp(&second.0));
        for pair in self.0.windows(2) {
            let [(left, a), (right, b)] = pair else {
                unreachable!()
            };
            let first = &members[*a];
            let second = &members[*b];
            if left == right {
                return Err(format!(
                    "Duplicate or aliased ZIP output path: {}",
                    second.name
                ));
            }
            if !first.directory
                && right
                    .strip_prefix(left)
                    .is_some_and(|rest| rest.starts_with('\0'))
            {
                return Err(format!(
                    "ZIP file/directory path collision: {}",
                    second.name
                ));
            }
            let common = left
                .split('\0')
                .zip(right.split('\0'))
                .take_while(|(a, b)| a == b);
            let distinct = first
                .name
                .split('/')
                .zip(second.name.split('/'))
                .zip(common)
                .any(|((a, b), _)| a != b);
            if distinct {
                return Err(format!(
                    "ZIP output path aliases another archive path: {}",
                    second.name
                ));
            }
        }
        Ok(())
    }

    fn link_target(&self, name: &str, target: &str) -> Result<usize, String> {
        if target.is_empty()
            || target.starts_with('/')
            || target.contains(['\\', ':'])
            || target.bytes().any(|byte| byte < 32)
        {
            return Err("Unsafe ZIP link target".into());
        }
        let mut components: Vec<_> = name.split('/').collect();
        components.pop();
        for component in target.split('/') {
            match component {
                "" | "." => {}
                ".." => {
                    components
                        .pop()
                        .ok_or("ZIP link target escapes archive root")?;
                }
                component => components.push(component),
            }
        }
        if !components.iter().copied().all(valid_component) {
            return Err("Unsafe ZIP link target path".into());
        }
        let key = path_key(&components.join("/"));
        let location = self
            .0
            .binary_search_by(|(name, _)| name.cmp(&key))
            .map_err(|_| "ZIP link target is not an archived file")?;
        Ok(self.0[location].1)
    }
}

fn read_body(
    entry: ZipFileEntry<'_>,
    input: &mut ArchiveInput,
    password: &str,
    body: Body,
    output: impl Write,
) -> Result<(), String> {
    if entry.size() != body.size
        || entry.compressed_size() != body.packed
        || entry.crc32() != body.crc
    {
        return Err("ZIP member changed after preflight".into());
    }
    let options =
        ZipReadOptions::new().password((!password.is_empty()).then_some(password.as_bytes()));
    let mut reader = entry.with_reader(input, options).map_err(err)?;
    let mut writer = BoundedOutput::new(output, body.size);
    // Read to EOF even when the declared size is already met. The decoder
    // verifies CRC and the AES authentication tag at the end of the stream.
    io::copy(&mut reader, &mut writer).map_err(err)?;
    if writer.written != body.size {
        return Err("ZIP actual output size mismatch".into());
    }
    Ok(())
}

fn read_small_members(
    archive: &mut ZipIterable<ArchiveInput>,
    members: &mut [Member],
    paths: &Paths,
    maximum: u64,
    request: &Request,
) -> Result<(), String> {
    let mut total = 0;
    for member in members.iter().filter(|member| member.symbolic) {
        if member.body.size > MAX_TARGET {
            return Err("ZIP link target exceeds the 16 KiB limit".into());
        }
        total += member.body.size;
        if total > MAX_TARGETS {
            return Err("ZIP aggregate link target budget exceeds 4 MiB".into());
        }
    }
    if request.op == "list" && !members.iter().any(|member| member.symbolic) {
        return Ok(());
    }
    let files = archive.files().map_err(err)?;
    let mut direct = vec![None; members.len()];
    for (index, member) in members.iter_mut().enumerate() {
        let entry = files.next().ok_or("Missing ZIP member")?.map_err(err)?;
        if member.symbolic {
            let mut target = Vec::with_capacity(member.body.size as usize);
            read_body(
                entry,
                files.reader_mut(),
                &request.password,
                member.body,
                &mut target,
            )?;
            let target = without_bom(utf8(&target)?);
            direct[index] = Some(paths.link_target(&member.name, target)?);
            member.metadata["link"] = json!({"kind":"symbolic", "target":target});
        } else if member.directory && request.op == "extract" {
            read_body(
                entry,
                files.reader_mut(),
                &request.password,
                member.body,
                io::sink(),
            )?;
        }
    }

    let mut sources = vec![None; members.len()];
    let mut visiting = vec![false; members.len()];
    let mut chain = Vec::new();
    for start in 0..members.len() {
        if direct[start].is_none() || sources[start].is_some() {
            continue;
        }
        let mut current = start;
        let (source, mut depth) = loop {
            if let Some(resolved) = sources[current] {
                break resolved;
            }
            if members[current].directory {
                return Err("ZIP archive link targets a directory".into());
            }
            let Some(next) = direct[current] else {
                break (current, 0);
            };
            if visiting[current] || chain.len() == 64 {
                return Err("ZIP link cycle or chain limit exceeded".into());
            }
            visiting[current] = true;
            chain.push(current);
            current = next;
        };
        while let Some(index) = chain.pop() {
            depth += 1;
            if depth > 64 {
                return Err("ZIP link chain limit exceeded".into());
            }
            sources[index] = Some((source, depth));
            visiting[index] = false;
        }
    }
    let mut expanded = 0;
    for (index, source) in sources.into_iter().enumerate() {
        let source = source.map_or(index, |(source, _)| source);
        members[index].source = source;
        expanded += members[source].body.size;
        if expanded > maximum {
            return Err("ZIP expanded size exceeds exact browser byte range".into());
        }
    }
    Ok(())
}

fn extract(
    archive: &mut ZipIterable<ArchiveInput>,
    members: &[Member],
    selection: &Selection,
    request: &Request,
) -> Result<(), String> {
    let selected = members
        .iter()
        .enumerate()
        .filter(|(_, member)| !member.directory && selection.wants(&member.name));
    regular_quota(
        selected
            .clone()
            .map(|(_, member)| members[member.source].body.size),
        request.max_output,
    )?;
    let mut aliases: HashMap<usize, Vec<usize>> = HashMap::new();
    for (index, member) in selected {
        if member.symbolic {
            aliases.entry(member.source).or_default().push(index);
        }
    }
    let files = archive.files().map_err(err)?;
    for (index, member) in members.iter().enumerate() {
        let entry = files.next().ok_or("Missing ZIP member")?.map_err(err)?;
        if member.symbolic {
            continue;
        }
        let destination = safe(&member.name)?;
        if member.directory {
            if selection.everything() {
                fs::create_dir_all(destination).map_err(err)?;
            }
            continue;
        }
        let entry = OwnedZipFileEntry::from(entry);
        let output = member_output(&destination, selection.wants(&member.name))?;
        read_body(
            entry.as_ref(),
            files.reader_mut(),
            &request.password,
            member.body,
            output,
        )?;
        if let Some(aliases) = aliases.get(&index) {
            for &alias in aliases {
                let output = member_output(&safe(&members[alias].name)?, true)?;
                read_body(
                    entry.as_ref(),
                    files.reader_mut(),
                    &request.password,
                    member.body,
                    output,
                )?;
            }
        }
    }
    Ok(())
}

fn check_ranges(
    input: &mut ArchiveInput,
    directory: &mut Directory,
    ranges: &mut [(u64, u64)],
) -> Result<(), String> {
    ranges.sort_unstable();
    let mut next = directory.origin;
    for (start, end) in ranges
        .iter()
        .copied()
        .chain([(directory.start, directory.start)])
    {
        if start < next {
            return Err("ZIP archive contains overlapping entry ranges".into());
        }
        let gap = start - next;
        directory.charge(gap)?;
        if gap >= 4 {
            // Search only the unclaimed ranges. A local signature within member
            // content is ordinary payload, and self-extracting prefixes are allowed.
            let mut bytes = [0; 8192];
            let mut at = next;
            while start - at >= 4 {
                let length = (start - at).min(bytes.len() as u64) as usize;
                read_at(input, at, &mut bytes[..length])?;
                for offset in signature_offsets(&bytes[..length], LOCAL) {
                    let position = at + offset as u64;
                    if start - position >= 30 {
                        let mut body = [0; 30];
                        read_at(input, position, &mut body)?;
                        let name = u64::from(u16_at(&body, 26));
                        let extra = u64::from(u16_at(&body, 28));
                        if name != 0 && position + 30 + name + extra <= start {
                            return Err(
                                "ZIP local file header is missing from the central directory"
                                    .into(),
                            );
                        }
                        directory.charge(30)?;
                    }
                }
                at += length as u64 - 3;
            }
        }
        next = end;
    }
    Ok(())
}

pub(crate) fn run(request: &Request) -> Result<Value, String> {
    if request.paths.len() != 1 {
        return Err("Select a single ZIP archive".into());
    }
    if !matches!(request.op.as_str(), "list" | "extract") {
        return Err("Unsupported ZIP read operation".into());
    }
    if !matches!(request.links.as_str(), "" | "reject" | "copy-safe") {
        return Err("Unknown ZIP link policy".into());
    }

    let file = File::open(&request.paths[0]).map_err(err)?;
    let mut input = BufReader::new(file);
    let mut directory = Directory::read(&mut input)?;
    input.seek(SeekFrom::Start(0)).map_err(err)?;
    let input = ArchiveInput {
        input,
        position: 0,
        end: directory.eocd + 22,
    };
    let config = Config {
        archive_offset: ArchiveOffset::Known(directory.origin),
    };
    let mut archive = ZipIterable::try_new(input, config).map_err(err)?;
    if archive.len() != directory.entries {
        return Err("ZIP decoder and verified central directory count disagree".into());
    }
    let mut members = Vec::with_capacity(directory.entries);
    let mut ranges = Vec::with_capacity(directory.entries);
    let mut paths = Paths::default();
    let mut next = directory.start;
    let mut expanded = 0;
    let files = archive.files().map_err(err)?;
    while let Some(entry) = files.next() {
        let layout = preflight_member(
            files.reader_mut(),
            &mut directory,
            &entry.map_err(err)?,
            next,
            members.len(),
            &mut paths,
        )?;
        next = layout.next;
        expanded += layout.member.body.size;
        if expanded > MAX_SAFE {
            return Err("ZIP expanded size exceeds exact browser byte range".into());
        }
        if layout.member.symbolic && request.links != "copy-safe" {
            return Err(
                "ZIP links are rejected by default; enable safe file copies explicitly".into(),
            );
        }
        ranges.push(layout.range);
        members.push(layout.member);
    }
    if !signature_gap(files.reader_mut(), next, directory.end)? {
        return Err("ZIP central directory contains undeclared entries or trailing data".into());
    }
    check_ranges(files.reader_mut(), &mut directory, &mut ranges)?;
    drop(ranges);
    paths.validate(&members)?;
    read_small_members(&mut archive, &mut members, &paths, MAX_SAFE, request)?;
    drop(paths);
    if request.op == "extract" {
        let selection = Selection::new(
            request.only.as_deref(),
            members
                .iter()
                .map(|member| (member.name.as_str(), member.directory, member.symbolic)),
        )?;
        extract(&mut archive, &members, &selection, request)?;
    }
    let entries: Vec<_> = members
        .iter()
        .map(|member| {
            json!({
                "name":member.name,
                "size":members[member.source].body.size,
                "isDirectory":member.directory,
                "isLink":member.symbolic,
                "metadata":member.metadata,
            })
        })
        .collect();
    Ok(json!({"entries":entries}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signature_positions_match_every_four_byte_window() {
        for signature in [LOCAL, EOCD, EOCD64] {
            for len in 0..=68 {
                let mut bytes = b"PK".repeat(34);
                bytes.truncate(len);
                for start in 0..len.saturating_sub(3) {
                    bytes[start..start + 4].copy_from_slice(&signature.to_le_bytes());
                    let expected: Vec<_> = bytes
                        .windows(4)
                        .enumerate()
                        .filter_map(|(i, w)| (w == signature.to_le_bytes()).then_some(i))
                        .collect();
                    assert_eq!(
                        signature_offsets(&bytes, signature).collect::<Vec<_>>(),
                        expected
                    );
                    bytes[start..start + 4].fill(b'P');
                }
            }
        }
        let data = b"PK\x05\x06PK\x05\x06PK";
        assert_eq!(signature_offsets(data, EOCD).collect::<Vec<_>>(), [0, 4]);
    }

    #[test]
    fn ascii_and_unicode_keys_keep_ancestor_order_and_aliases() {
        let ascii: String = (0..128).map(char::from).collect();
        let reference: String = ascii
            .nfc()
            .flat_map(char::to_uppercase)
            .flat_map(char::to_lowercase)
            .nfc()
            .map(|ch| if ch == '/' { '\0' } else { ch })
            .collect();
        assert_eq!(path_key(&ascii), reference);
        assert_eq!(path_key("Folder/STRASSE"), path_key("folder/Straße"));
        assert!(path_key("A/child") < path_key("a!"));
    }

    #[test]
    fn local_modification_time_precedes_dos_fallback() {
        let stamp = [1, 1, 0, 0, 0];
        let local = Extras {
            timestamps: Some(&stamp),
            ..Extras::default()
        };
        let result = metadata(
            Some(zip::DateTime::default()),
            0,
            &Extras::default(),
            &local,
        );
        assert_eq!(result["modifiedTime"], 1000);
    }

    #[test]
    fn central_timestamp_flags_do_not_invent_modification_time() {
        let stamp = [2, 1, 0, 0, 0];
        let central = Extras {
            timestamps: Some(&stamp),
            ..Extras::default()
        };
        assert_eq!(extra_times(&central, false), [None; 3]);
    }

    #[test]
    fn reports_write_only_unix_permissions() {
        let result = metadata(None, 0o200 << 16, &Extras::default(), &Extras::default());
        assert_eq!(result["unixMode"], 0o200);
    }
}
