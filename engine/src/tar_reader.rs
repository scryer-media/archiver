//! Seekable TAR framing with bounded extension parsing and payload streaming.
use super::{err, links, safe, tar::Entry};
use ::tar::{GnuExtSparseHeader, GnuSparseHeader, Header};
use serde_json::json;
use std::{
    fs::File,
    io::{Read, Seek, SeekFrom, Write},
};

const BLOCK: usize = 512;
const WINDOW: usize = 64 * 1024;
const EXTENSION_LIMIT: usize = 1024 * 1024;
const METADATA_LIMIT: usize = 64 * 1024 * 1024;
const HEADER_LIMIT: usize = 250_000;
const EXTENT_LIMIT: usize = 65_536;
const EXACT_LIMIT: i64 = 9_007_199_254_740_991;

#[derive(Clone, Copy)]
struct Extent {
    offset: u64,
    length: u64,
}

struct Sparse {
    extents: Vec<Extent>,
    stored_holes: bool,
}

struct SolarisMap {
    extents: Vec<Extent>,
    covered: u64,
}

#[derive(Default)]
struct Pax {
    path: Option<Option<String>>,
    link: Option<Option<String>>,
    owner: Option<Option<String>>,
    group: Option<Option<String>>,
    size: Option<Option<u64>>,
    uid: Option<Option<i64>>,
    gid: Option<Option<i64>>,
    mode: Option<Option<u32>>,
    mtime: Option<Option<i128>>,
    atime: Option<Option<i128>>,
    ctime: Option<Option<i128>>,
    birthtime: Option<i128>,
    sparse: Option<PaxSparse>,
    solaris: Option<SolarisMap>,
    schily_size: Option<u64>,
}

#[derive(Default)]
struct PaxSparse {
    name: Option<String>,
    size: Option<u64>,
    real_size: Option<u64>,
    major: Option<u64>,
    minor: Option<u64>,
    count: Option<u64>,
    pairs: Vec<Extent>,
    offset: Option<u64>,
    map: Option<Vec<Extent>>,
}

struct Details {
    owner: Option<String>,
    group: Option<String>,
    mode: u32,
    uid: i64,
    gid: i64,
    times: [Option<i128>; 4],
}

struct ParsedEntry {
    member: links::Member,
    details: Details,
    sparse: Option<Sparse>,
    data_start: u64,
    payload_size: u64,
}

pub(super) struct Reader {
    file: File,
    input_size: u64,
    next_header: u64,
    global: Pax,
    pax_format: bool,
    metadata_bytes: usize,
    extension_headers: usize,
    member_headers: usize,
    total_extents: usize,
    target_bytes: usize,
    current: Option<ParsedEntry>,
    // The replay budget includes extension bodies and sparse map blocks.
    pub(super) headers: usize,
}

impl Reader {
    pub(super) fn open(path: &str) -> Result<Self, String> {
        let file = File::open(path).map_err(err)?;
        let input_size = file.metadata().map_err(err)?.len();
        if !(BLOCK as u64..=i64::MAX as u64).contains(&input_size) {
            return Err("Invalid TAR input length".into());
        }
        Ok(Self {
            file,
            input_size,
            next_header: 0,
            global: Pax::default(),
            pax_format: false,
            metadata_bytes: 0,
            extension_headers: 0,
            member_headers: 0,
            total_extents: 0,
            target_bytes: 0,
            current: None,
            headers: 0,
        })
    }

    pub(super) fn next(&mut self) -> Result<bool, String> {
        self.current = None;
        let mut local = None;
        let mut long_name = None;
        let mut long_link = None;
        let mut volume = false;
        let mut acl = false;
        let mut block = [0; BLOCK];
        loop {
            if self.next_header == self.input_size {
                if acl || local.is_some() || long_name.is_some() || long_link.is_some() {
                    return Err("TAR extension has no following member".into());
                }
                return Ok(false);
            }
            self.seek(self.next_header)?;
            read_exact(&mut self.file, &mut block)?;
            if block == [0; BLOCK] {
                if acl || local.is_some() || long_name.is_some() || long_link.is_some() {
                    return Err("TAR extension has no following member".into());
                }
                self.next_header = self.input_size;
                return Ok(false);
            }
            let header = Header::from_byte_slice(&block);
            check_checksum(header)?;
            self.headers += 1;
            self.next_header += BLOCK as u64;
            let kind = header.entry_type().as_byte();
            match kind {
                b'g' => {
                    let body = self.extension(header)?;
                    self.global.parse(&body, true)?;
                    self.pax_format = true;
                }
                b'x' | b'X' if local.is_none() => {
                    let body = self.extension(header)?;
                    let mut pax = Pax::default();
                    pax.parse(&body, false)?;
                    local = Some(pax);
                    self.pax_format = true;
                }
                b'L' if long_name.is_none() => long_name = Some(self.long_text(header)?),
                b'K' if long_link.is_none() => long_link = Some(self.long_text(header)?),
                b'V' if !volume => {
                    self.extension(header)?;
                    volume = true;
                }
                b'A' if !acl => {
                    // ACLs are metadata only. This reader never applies them to the filesystem.
                    self.extension(header)?;
                    self.pax_format = true;
                    acl = true;
                }
                b'x' | b'X' | b'L' | b'K' | b'V' | b'A' => {
                    return Err("Redundant TAR extension header".into());
                }
                _ => {
                    if self.member_headers >= HEADER_LIMIT {
                        return Err("TAR entry limit exceeded".into());
                    }
                    self.member_headers += 1;
                    let member = self.parse_member(
                        header,
                        local.take().unwrap_or_default(),
                        long_name.take(),
                        long_link.take(),
                    )?;
                    if member.is_none() {
                        volume = false;
                        acl = false;
                        continue;
                    }
                    self.current = member;
                    return Ok(true);
                }
            }
        }
    }

    fn seek(&mut self, position: u64) -> Result<(), String> {
        self.file.seek(SeekFrom::Start(position)).map_err(err)?;
        Ok(())
    }

    fn end_of_body(&self, start: u64, size: u64) -> Result<u64, String> {
        let padded = size.checked_next_multiple_of(BLOCK as u64);
        padded
            .and_then(|padded| start.checked_add(padded))
            .filter(|end| *end <= self.input_size)
            .ok_or_else(|| "Truncated TAR body or padding".into())
    }

    fn charge_metadata(&mut self, size: usize) -> Result<(), String> {
        self.metadata_bytes += size;
        if self.metadata_bytes > METADATA_LIMIT {
            return Err("TAR cumulative extension metadata budget exceeded".into());
        }
        self.headers += size.div_ceil(BLOCK);
        Ok(())
    }

    fn extension(&mut self, header: &Header) -> Result<Vec<u8>, String> {
        if self.extension_headers >= HEADER_LIMIT {
            return Err("TAR extension header work budget exceeded".into());
        }
        self.extension_headers += 1;
        let size = unsigned_header_number(&header.as_old().size)?;
        if size > EXTENSION_LIMIT as u64 {
            return Err("TAR extension size exceeds 1 MiB limit".into());
        }
        self.charge_metadata(size as usize)?;
        self.next_header = self.end_of_body(self.next_header, size)?;
        let mut body = vec![0; size as usize];
        read_exact(&mut self.file, &mut body)?;
        Ok(body)
    }

    fn long_text(&mut self, header: &Header) -> Result<String, String> {
        let mut body = self.extension(header)?;
        if let Some(end) = body.iter().rposition(|&byte| byte != 0) {
            body.truncate(end + 1);
        } else {
            body.clear();
        }
        utf8(&body)?;
        // UTF-8 was checked above, together with the prohibition on embedded NULs.
        String::from_utf8(body).map_err(err)
    }

    fn parse_member(
        &mut self,
        header: &Header,
        mut local: Pax,
        long_name: Option<String>,
        long_link: Option<String>,
    ) -> Result<Option<ParsedEntry>, String> {
        let global = &self.global;
        let fallback_name = header.path_bytes();
        let sparse_name = local.sparse.as_mut().and_then(|sparse| sparse.name.take());
        let name = sparse_name
            .as_deref()
            .or(pax_text(&local.path, &global.path))
            .or(long_name.as_deref())
            .map_or_else(|| utf8(&fallback_name), Ok)?;
        let kind = header.entry_type().as_byte();
        let override_link = pax_text(&local.link, &global.link).or(long_link.as_deref());
        let link = if override_link.is_some() || matches!(kind, b'1' | b'2') {
            let target = header.link_name_bytes();
            let target =
                override_link.map_or_else(|| utf8(target.as_deref().unwrap_or_default()), Ok)?;
            if target.is_empty() {
                return Err("Missing TAR link target".into());
            }
            if target.len() > 16 * 1024 {
                return Err("TAR link target exceeds 16 KiB limit".into());
            }
            self.target_bytes += target.len();
            if self.target_bytes > 4 * 1024 * 1024 {
                return Err("TAR cumulative link target budget exceeded".into());
            }
            Some((target.to_owned(), kind == b'2'))
        } else {
            None
        };
        let directory = match kind {
            b'5' | b'D' => true,
            b'0' | b'7' => name.ends_with('/'),
            b'1' | b'2' | b'S' => false,
            _ => return Err("Unsupported special TAR member".into()),
        };
        let old = header.as_old();
        let mut packed = pax_value(local.size, global.size)
            .map_or_else(|| unsigned_header_number(&old.size), Ok)?;
        if kind == b'2' || (directory && kind != b'D') {
            packed = 0;
        } else if kind == b'1'
            && packed != 0
            && (header.as_ustar().is_none()
                || (!self.pax_format
                    && header_at(&mut self.file, self.input_size, self.next_header)?))
        {
            // Legacy hard links can carry the target's size with no physical body.
            packed = 0;
        }
        let root = directory
            && packed == 0
            && !name.is_empty()
            && !name.starts_with('/')
            && name.split('/').all(|part| part.is_empty() || part == ".");
        let has_sparse_attributes =
            local.sparse.is_some() || local.solaris.is_some() || local.schily_size.is_some();
        if (kind == b'S' || has_sparse_attributes) && (directory || link.is_some()) {
            return Err("Sparse TAR metadata requires a regular member".into());
        }
        if root && link.is_none() {
            return Ok(None);
        }
        let name = safe(name)?
            .strip_prefix("/out")
            .map_err(err)?
            .to_str()
            .ok_or("Invalid UTF-8 TAR path")?
            .to_owned();
        let details = Details::parse(header, &local, &self.global)?;

        let mut data_start = self.next_header;
        let (size, sparse) = if kind == b'S' {
            if has_sparse_attributes {
                return Err("Conflicting old GNU and PAX sparse maps".into());
            }
            let gnu = header.as_gnu().ok_or("Invalid GNU sparse TAR header")?;
            let size = unsigned_header_number(&gnu.realsize)?;
            let extents = self.old_gnu_sparse(gnu)?;
            data_start = self.next_header;
            validate_sparse(&extents, size, packed)?;
            (
                size,
                Some(Sparse {
                    extents,
                    stored_holes: false,
                }),
            )
        } else if let Some(sparse) = local.sparse {
            if local.solaris.is_some() || local.schily_size.is_some() {
                return Err("Conflicting GNU and Solaris/Schily sparse maps".into());
            }
            let (size, extents, map_bytes) = sparse.finish(self, packed)?;
            data_start += map_bytes;
            validate_sparse(&extents, size, packed - map_bytes)?;
            (
                size,
                Some(Sparse {
                    extents,
                    stored_holes: false,
                }),
            )
        } else {
            let size = local.schily_size.unwrap_or(packed);
            if packed > size {
                return Err("Packed TAR data exceeds its logical size".into());
            }
            match local.solaris {
                Some(map) if map.covered != packed => {
                    return Err(
                        "Solaris TAR sparse map does not match its stored byte count".into(),
                    );
                }
                Some(map) => (
                    size,
                    Some(Sparse {
                        extents: map.extents,
                        stored_holes: true,
                    }),
                ),
                None => (size, None),
            }
        };
        let payload_size = packed - (data_start - self.next_header);
        self.next_header = self.end_of_body(self.next_header, packed)?;
        if let Some(sparse) = &sparse {
            self.total_extents += sparse.extents.len();
            if self.total_extents > 262_144 {
                return Err("TAR cumulative sparse extent budget exceeded".into());
            }
        }
        if size > EXACT_LIMIT as u64 {
            return Err("TAR member size exceeds exact browser byte range".into());
        }
        Ok(Some(ParsedEntry {
            member: links::Member {
                name,
                size,
                directory,
                link,
            },
            details,
            sparse,
            data_start,
            payload_size,
        }))
    }

    fn old_gnu_sparse(&mut self, header: &::tar::GnuHeader) -> Result<Vec<Extent>, String> {
        let mut extents = Vec::new();
        old_sparse_extents(&header.sparse, &mut extents)?;
        let mut more = header.isextended[0] != 0;
        let mut map_bytes = 0;
        let mut extension = GnuExtSparseHeader::new();
        while more {
            self.charge_sparse_block(&mut map_bytes)?;
            read_exact(&mut self.file, extension.as_mut_bytes())?;
            old_sparse_extents(extension.sparse(), &mut extents)?;
            more = extension.isextended[0] != 0;
            self.next_header += BLOCK as u64;
        }
        Ok(extents)
    }

    fn charge_sparse_block(&mut self, map_bytes: &mut usize) -> Result<(), String> {
        if *map_bytes == EXTENSION_LIMIT {
            return Err("TAR sparse map metadata budget exceeded".into());
        }
        *map_bytes += BLOCK;
        self.charge_metadata(BLOCK)
    }

    pub(super) fn member(&self) -> &links::Member {
        &self
            .current
            .as_ref()
            .expect("TAR member must be selected")
            .member
    }

    #[cfg(test)]
    pub(super) fn logical_size(&self) -> u64 {
        self.member().size
    }

    pub(super) fn copy(&mut self, output: &mut impl Write, size: u64) -> Result<(), String> {
        let entry = self.current.as_ref().ok_or("No current TAR member")?;
        if size != entry.member.size || entry.member.directory || entry.member.link.is_some() {
            return Err("TAR member type or size changed during extraction".into());
        }
        self.file
            .seek(SeekFrom::Start(entry.data_start))
            .map_err(err)?;
        let mut buffer = [0; WINDOW];
        let mut position = 0;
        if let Some(sparse) = &entry.sparse {
            for extent in &sparse.extents {
                let gap = extent.offset - position;
                write_zeros(output, gap)?;
                if sparse.stored_holes && gap != 0 {
                    self.file.seek(SeekFrom::Current(gap as i64)).map_err(err)?;
                }
                copy_bytes(&mut self.file, output, extent.length, &mut buffer)?;
                position = extent.offset + extent.length;
            }
        } else {
            copy_bytes(&mut self.file, output, entry.payload_size, &mut buffer)?;
            position = entry.payload_size;
        }
        write_zeros(output, size - position)
    }
}

fn header_at(file: &mut File, input_size: u64, offset: u64) -> Result<bool, String> {
    if offset == input_size {
        return Ok(true);
    }
    if input_size - offset < BLOCK as u64 {
        return Ok(false);
    }
    file.seek(SeekFrom::Start(offset)).map_err(err)?;
    let mut block = [0; BLOCK];
    read_exact(file, &mut block)?;
    Ok(block == [0; BLOCK] || check_checksum(Header::from_byte_slice(&block)).is_ok())
}

fn check_checksum(header: &Header) -> Result<(), String> {
    let expected = header
        .cksum()
        .map_err(|error| format!("Invalid TAR header checksum: {error}"))?;
    let bytes = header.as_bytes();
    let covered = bytes[..148].iter().chain(&bytes[156..]);
    let unsigned = 8 * 32 + covered.clone().map(|&b| u32::from(b)).sum::<u32>();
    if expected == unsigned {
        return Ok(());
    }
    let signed = 8 * 32 + covered.map(|&b| i32::from(b as i8)).sum::<i32>();
    if i64::from(expected) == i64::from(signed) {
        Ok(())
    } else {
        Err("Invalid TAR header checksum".into())
    }
}

fn read_exact(file: &mut File, bytes: &mut [u8]) -> Result<(), String> {
    for chunk in bytes.chunks_mut(WINDOW) {
        file.read_exact(chunk)
            .map_err(|error| format!("TAR input read failed: {error}"))?;
    }
    Ok(())
}

fn write_zeros(output: &mut impl Write, mut length: u64) -> Result<(), String> {
    static ZERO: [u8; WINDOW] = [0; WINDOW];
    while length > 0 {
        let count = length.min(WINDOW as u64) as usize;
        output.write_all(&ZERO[..count]).map_err(err)?;
        length -= count as u64;
    }
    Ok(())
}

fn copy_bytes(
    file: &mut File,
    output: &mut impl Write,
    mut length: u64,
    buffer: &mut [u8; WINDOW],
) -> Result<(), String> {
    while length > 0 {
        let count = length.min(WINDOW as u64) as usize;
        read_exact(file, &mut buffer[..count])?;
        output.write_all(&buffer[..count]).map_err(err)?;
        length -= count as u64;
    }
    Ok(())
}

impl Pax {
    fn parse(&mut self, mut bytes: &[u8], global: bool) -> Result<(), String> {
        while !bytes.is_empty() {
            let invalid = "Malformed TAR PAX record";
            let space = bytes.iter().position(|&byte| byte == b' ').ok_or(invalid)?;
            let length = usize::try_from(number(&bytes[..space], 10).map_err(|_| invalid)?)
                .map_err(|_| invalid)?;
            let body = bytes
                .get(space + 1..length)
                .and_then(|record| record.strip_suffix(b"\n"))
                .ok_or(invalid)?;
            let equals = body.iter().position(|&byte| byte == b'=').ok_or(invalid)?;
            if equals == 0 || space + 1 + equals >= BLOCK || body[..equals].contains(&0) {
                return Err(invalid.into());
            }
            self.attribute(&body[..equals], &body[equals + 1..], global)?;
            bytes = &bytes[length..];
        }
        Ok(())
    }

    fn attribute(&mut self, key: &[u8], value: &[u8], global: bool) -> Result<(), String> {
        let text = || utf8(value).map(str::to_owned);
        let signed = || nonnegative_pax_number(value);
        let time = || pax_time(value);
        match key {
            b"path" => self.path = Some(pax_optional(value, text)?),
            b"linkpath" => self.link = Some(pax_optional(value, text)?),
            b"uname" => self.owner = Some(pax_optional(value, text)?),
            b"gname" => self.group = Some(pax_optional(value, text)?),
            b"size" => self.size = Some(pax_optional(value, || signed().map(|n| n as u64))?),
            b"uid" => self.uid = Some(pax_optional(value, signed)?),
            b"gid" => self.gid = Some(pax_optional(value, signed)?),
            b"mtime" => self.mtime = Some(pax_optional(value, time)?),
            b"atime" => self.atime = Some(pax_optional(value, time)?),
            b"ctime" => self.ctime = Some(pax_optional(value, time)?),
            b"LIBARCHIVE.creationtime" if !global => self.birthtime = pax_optional(value, time)?,
            b"SCHILY.mode" => {
                self.mode = Some(pax_optional(value, || {
                    let mode = number(value, 8)?;
                    if mode > 0o7777 {
                        return Err("Invalid PAX mode".into());
                    }
                    Ok(mode as u32)
                })?)
            }
            b"hdrcharset" => {
                if !value.is_empty() && value != b"ISO-IR 10646 2000 UTF-8" {
                    return Err("Unsupported PAX header character set".into());
                }
            }
            _ if global && unsupported_global(key) => {
                return Err("Unsupported global PAX attribute".into());
            }
            b"GNU.sparse" => {
                self.sparse.get_or_insert_with(PaxSparse::default);
            }
            key if key.starts_with(b"GNU.sparse.") => {
                self.sparse
                    .get_or_insert_with(PaxSparse::default)
                    .attribute(&key[11..], value)?;
            }
            b"SUN.holesdata" if self.solaris.is_none() => self.solaris = Some(solaris_map(value)?),
            b"SUN.holesdata" => return Err("Redundant Solaris TAR sparse map".into()),
            b"SCHILY.realsize" => set_sparse_number(&mut self.schily_size, signed()? as u64)?,
            _ => {}
        }
        Ok(())
    }
}

fn unsupported_global(key: &[u8]) -> bool {
    key.starts_with(b"GNU.sparse.")
        || key.starts_with(b"LIBARCHIVE.xattr.")
        || key.starts_with(b"SCHILY.xattr.")
        || matches!(
            key,
            b"GNU.sparse"
                | b"LIBARCHIVE.creationtime"
                | b"LIBARCHIVE.symlinktype"
                | b"RHT.security.selinux"
                | b"SCHILY.acl.access"
                | b"SCHILY.acl.ace"
                | b"SCHILY.acl.default"
                | b"SCHILY.dev"
                | b"SCHILY.devmajor"
                | b"SCHILY.devminor"
                | b"SCHILY.fflags"
                | b"SCHILY.ino"
                | b"SCHILY.nlink"
                | b"SCHILY.realsize"
                | b"SUN.holesdata"
        )
}

fn pax_optional<T>(
    value: &[u8],
    parse: impl FnOnce() -> Result<T, String>,
) -> Result<Option<T>, String> {
    if value.is_empty() {
        Ok(None)
    } else {
        parse().map(Some)
    }
}

fn pax_value<T>(local: Option<Option<T>>, global: Option<Option<T>>) -> Option<T> {
    local.or(global).flatten()
}

fn pax_text<'a>(
    local: &'a Option<Option<String>>,
    global: &'a Option<Option<String>>,
) -> Option<&'a str> {
    local
        .as_ref()
        .or(global.as_ref())
        .and_then(Option::as_deref)
}

fn utf8(value: &[u8]) -> Result<&str, String> {
    if value.contains(&0) {
        return Err("NUL in TAR text metadata".into());
    }
    std::str::from_utf8(value).map_err(|_| "Invalid UTF-8 TAR metadata".into())
}

fn number(value: &[u8], base: u64) -> Result<u64, String> {
    let invalid = "Invalid numeric TAR metadata";
    if value.is_empty() {
        return Err(invalid.into());
    }
    value.iter().try_fold(0_u64, |number, &byte| {
        let digit = u64::from(byte.wrapping_sub(b'0'));
        if digit >= base {
            return Err(invalid.into());
        }
        number
            .checked_mul(base)
            .and_then(|number| number.checked_add(digit))
            .ok_or_else(|| invalid.into())
    })
}

fn nonnegative_pax_number(value: &[u8]) -> Result<i64, String> {
    i64::try_from(number(value, 10)?).map_err(|_| "PAX number exceeds signed range".into())
}

fn pax_time(value: &[u8]) -> Result<i128, String> {
    if value.len() > 128 {
        return Err("PAX timestamp exceeds size limit".into());
    }
    let (negative, digits) = value
        .strip_prefix(b"-")
        .map_or((false, value), |digits| (true, digits));
    let split = digits.iter().position(|&byte| byte == b'.');
    let (seconds, fraction) = split.map_or((digits, None), |index| {
        (&digits[..index], Some(&digits[index + 1..]))
    });
    let seconds = i128::from(nonnegative_pax_number(seconds)?);
    let mut nanos = 0;
    if let Some(fraction) = fraction {
        if fraction.is_empty() || !fraction.iter().all(u8::is_ascii_digit) {
            return Err("Invalid TAR PAX timestamp fraction".into());
        }
        let digits = fraction.len().min(9);
        nanos = i128::from(number(&fraction[..digits], 10)?) * 10_i128.pow((9 - digits) as u32);
    }
    let total = seconds * 1_000_000_000 + nanos;
    Ok(if negative { -total } else { total })
}

fn header_number(bytes: &[u8]) -> Result<i64, String> {
    if bytes[0] & 0x80 != 0 {
        // The top bit marks the encoding; the remaining bits are signed big-endian.
        let high = i128::from((bytes[0] << 1) as i8 >> 1);
        let value = bytes[1..]
            .iter()
            .fold(high, |value, &byte| (value << 8) | i128::from(byte));
        return i64::try_from(value).map_err(|_| "TAR numeric field exceeds signed range".into());
    }
    let bytes = bytes
        .split(|&byte| byte == 0)
        .next()
        .unwrap_or_default()
        .trim_ascii();
    if bytes.is_empty() {
        return Ok(0);
    }
    let (negative, digits) = bytes
        .strip_prefix(b"-")
        .map_or((false, bytes), |digits| (true, digits));
    let value = number(digits, 8)? as i64;
    Ok(if negative { -value } else { value })
}

fn unsigned_header_number(bytes: &[u8]) -> Result<u64, String> {
    u64::try_from(header_number(bytes)?).map_err(|_| "Negative TAR size or sparse extent".into())
}

fn header_time(bytes: &[u8]) -> Result<i128, String> {
    Ok(i128::from(header_number(bytes)?) * 1_000_000_000)
}

fn optional_gnu_time(bytes: &[u8]) -> Result<Option<i128>, String> {
    if bytes.first() == Some(&0) {
        Ok(None)
    } else {
        header_time(bytes).map(Some)
    }
}

impl Details {
    fn parse(header: &Header, local: &Pax, global: &Pax) -> Result<Self, String> {
        let text = |override_value: Option<&str>,
                    fallback: Option<&[u8]>|
         -> Result<Option<String>, String> {
            if let Some(value) = override_value {
                return Ok(Some(value.to_owned()));
            }
            fallback
                .filter(|bytes| !bytes.is_empty())
                .map(|bytes| utf8(bytes).map(str::to_owned))
                .transpose()
        };
        let owner = text(
            pax_text(&local.owner, &global.owner),
            header.username_bytes(),
        )?;
        let group = text(
            pax_text(&local.group, &global.group),
            header.groupname_bytes(),
        )?;
        let old = header.as_old();
        let uid = pax_value(local.uid, global.uid).map_or_else(|| header_number(&old.uid), Ok)?;
        let gid = pax_value(local.gid, global.gid).map_or_else(|| header_number(&old.gid), Ok)?;
        let mode = pax_value(local.mode, global.mode).map_or_else(
            || header_number(&old.mode).map(|mode| mode as u32 & 0o7777),
            Ok,
        )?;
        let mut times = [
            Some(pax_value(local.mtime, global.mtime).map_or_else(|| header_time(&old.mtime), Ok)?),
            pax_value(local.atime, global.atime),
            pax_value(local.ctime, global.ctime),
            local.birthtime,
        ];
        if let Some(gnu) = header.as_gnu() {
            if times[1].is_none() {
                times[1] = optional_gnu_time(&gnu.atime)?;
            }
            if times[2].is_none() {
                times[2] = optional_gnu_time(&gnu.ctime)?;
            }
        }
        Ok(Self {
            owner,
            group,
            mode,
            uid,
            gid,
            times,
        })
    }
}

impl PaxSparse {
    fn attribute(&mut self, key: &[u8], value: &[u8]) -> Result<(), String> {
        let number = || nonnegative_pax_number(value).map(|number| number as u64);
        match key {
            b"name" => self.name = pax_optional(value, || utf8(value).map(str::to_owned))?,
            b"size" => set_sparse_number(&mut self.size, number()?)?,
            b"realsize" => set_sparse_number(&mut self.real_size, number()?)?,
            b"major" => set_sparse_number(&mut self.major, number()?)?,
            b"minor" => set_sparse_number(&mut self.minor, number()?)?,
            b"numblocks" => set_sparse_number(&mut self.count, number()?)?,
            b"offset" => {
                if self.offset.replace(number()?).is_some() {
                    return Err("Incomplete PAX sparse map pair".into());
                }
            }
            b"numbytes" => {
                let offset = self.offset.take().ok_or("Missing PAX sparse offset")?;
                add_extent(&mut self.pairs, offset, number()?)?;
            }
            b"map" if self.map.is_none() => self.map = Some(parse_sparse_list(value)?),
            b"map" => return Err("Redundant PAX sparse map".into()),
            _ => {}
        }
        Ok(())
    }

    fn finish(self, reader: &mut Reader, packed: u64) -> Result<(u64, Vec<Extent>, u64), String> {
        if let (Some(size), Some(real_size)) = (self.size, self.real_size)
            && size != real_size
        {
            return Err("Conflicting sparse TAR logical sizes".into());
        }
        let size = self
            .real_size
            .or(self.size)
            .ok_or("Missing sparse TAR logical size")?;
        if self.offset.is_some() {
            return Err("Incomplete PAX sparse map pair".into());
        }
        let major = self.major.unwrap_or(0);
        let minor = self
            .minor
            .unwrap_or(u64::from(self.map.is_some() && major == 0));
        let (extents, map_bytes) = match (major, minor, self.map) {
            (0, 0, None) => (self.pairs, 0),
            (0, 1, Some(map)) if self.pairs.is_empty() => (map, 0),
            (1, 0, None) if self.pairs.is_empty() => read_pax_sparse_map(reader, packed)?,
            _ => return Err("Conflicting or unsupported sparse TAR map/version attributes".into()),
        };
        if self
            .count
            .is_some_and(|count| count != extents.len() as u64)
        {
            return Err("PAX sparse extent count does not match its map".into());
        }
        Ok((size, extents, map_bytes))
    }
}

fn set_sparse_number(field: &mut Option<u64>, value: u64) -> Result<(), String> {
    if field.is_some_and(|previous| previous != value) {
        return Err("Conflicting PAX sparse attribute values".into());
    }
    *field = Some(value);
    Ok(())
}

fn parse_sparse_list(value: &[u8]) -> Result<Vec<Extent>, String> {
    let mut extents = Vec::new();
    if value.is_empty() {
        return Ok(extents);
    }
    let mut fields = value.split(|&byte| byte == b',');
    while let Some(offset) = fields.next() {
        let length = fields.next().ok_or("Incomplete PAX sparse map pair")?;
        add_extent(&mut extents, number(offset, 10)?, number(length, 10)?)?;
    }
    Ok(extents)
}

fn solaris_map(value: &[u8]) -> Result<SolarisMap, String> {
    // Solaris stores both data and holes. Each boundary ends the current range,
    // beginning with a hole which may have zero length.
    let boundaries = value
        .strip_prefix(b" ")
        .ok_or("Malformed Solaris TAR sparse map")?;
    let mut extents = Vec::new();
    let mut covered = 0;
    for (index, boundary) in boundaries.split(|&byte| byte == b' ').enumerate() {
        if index == EXTENT_LIMIT {
            return Err("TAR sparse extent budget exceeded".into());
        }
        let end = number(boundary, 10)?;
        let length = end
            .checked_sub(covered)
            .ok_or("Invalid Solaris TAR sparse map extent bounds")?;
        if index % 2 == 1 && length != 0 {
            add_extent(&mut extents, covered, length)?;
        }
        covered = end;
    }
    Ok(SolarisMap { extents, covered })
}

fn old_sparse_extents(fields: &[GnuSparseHeader], extents: &mut Vec<Extent>) -> Result<(), String> {
    for field in fields.iter().take_while(|field| field.offset[0] != 0) {
        let offset = unsigned_header_number(&field.offset)?;
        let length = unsigned_header_number(&field.numbytes)?;
        add_extent(extents, offset, length)?;
    }
    Ok(())
}

fn add_extent(extents: &mut Vec<Extent>, offset: u64, length: u64) -> Result<(), String> {
    if extents.len() == EXTENT_LIMIT {
        return Err("TAR sparse extent budget exceeded".into());
    }
    extents.push(Extent { offset, length });
    Ok(())
}

struct SparseLines<'a> {
    reader: &'a mut Reader,
    packed_size: u64,
    map_bytes: usize,
    block: [u8; BLOCK],
    position: usize,
}

impl SparseLines<'_> {
    fn byte(&mut self) -> Result<u8, String> {
        if self.position == BLOCK {
            if self.map_bytes as u64 + BLOCK as u64 > self.packed_size {
                return Err("Truncated PAX sparse map".into());
            }
            self.reader.charge_sparse_block(&mut self.map_bytes)?;
            read_exact(&mut self.reader.file, &mut self.block)?;
            self.position = 0;
        }
        let byte = self.block[self.position];
        self.position += 1;
        Ok(byte)
    }

    fn number(&mut self) -> Result<u64, String> {
        let mut line = [0; 99];
        loop {
            let mut len = 0;
            loop {
                let byte = self.byte()?;
                if byte == b'\n' {
                    break;
                }
                *line
                    .get_mut(len)
                    .ok_or("PAX sparse map line exceeds limit")? = byte;
                len += 1;
            }
            if line[..len].first() != Some(&b'#') {
                return number(&line[..len], 10);
            }
        }
    }
}

fn read_pax_sparse_map(reader: &mut Reader, packed: u64) -> Result<(Vec<Extent>, u64), String> {
    let mut lines = SparseLines {
        reader,
        packed_size: packed,
        map_bytes: 0,
        block: [0; BLOCK],
        position: BLOCK,
    };
    let count = lines.number()?;
    if count > EXTENT_LIMIT as u64 {
        return Err("TAR sparse extent budget exceeded".into());
    }
    let mut extents = Vec::new();
    for _ in 0..count {
        add_extent(&mut extents, lines.number()?, lines.number()?)?;
    }
    Ok((extents, lines.map_bytes as u64))
}

fn validate_sparse(extents: &[Extent], size: u64, packed: u64) -> Result<(), String> {
    let mut end = 0;
    let mut total = 0;
    for extent in extents {
        if extent.offset < end || extent.offset > size || extent.length > size - extent.offset {
            return Err("Invalid TAR sparse map extent bounds".into());
        }
        end = extent.offset + extent.length;
        total += extent.length;
    }
    if total != packed {
        return Err("Sparse TAR map does not match packed byte count".into());
    }
    Ok(())
}

fn retained_metadata(
    current: usize,
    text_and_entry: usize,
    extents: usize,
) -> Result<usize, String> {
    // Charge for each JSON extent's map, keys and vector slot before allocating it.
    let retained = extents
        .checked_mul(2048)
        .and_then(|bytes| current.checked_add(text_and_entry)?.checked_add(bytes))
        .ok_or("TAR metadata budget overflow")?;
    if retained > METADATA_LIMIT {
        return Err("TAR retained metadata budget exceeded".into());
    }
    Ok(retained)
}

pub(super) fn inventory(path: &str) -> Result<Vec<Entry>, String> {
    let mut reader = Reader::open(path)?;
    let mut entries = Vec::new();
    let mut retained = 0;
    while reader.next()? {
        let ParsedEntry {
            member,
            details,
            sparse,
            ..
        } = reader.current.take().unwrap();
        let Details {
            owner,
            group,
            mode,
            uid,
            gid,
            times,
        } = details;
        retained = retained_metadata(
            retained,
            256 + member.name.len()
                + member.link.as_ref().map_or(0, |link| link.0.len())
                + owner.as_ref().map_or(0, String::len)
                + group.as_ref().map_or(0, String::len),
            sparse.as_ref().map_or(0, |sparse| sparse.extents.len()),
        )?;
        let mut metadata = json!({"unixMode": mode});
        for (key, value) in [("uid", uid), ("gid", gid)] {
            if (-EXACT_LIMIT..=EXACT_LIMIT).contains(&value) {
                metadata[key] = json!(value);
            }
        }
        for (key, time) in ["modifiedTime", "accessedTime", "changedTime", "createdTime"]
            .into_iter()
            .zip(times)
        {
            if let Some(millis) = time.map(|time| time.div_euclid(1_000_000))
                && millis.abs() <= i128::from(EXACT_LIMIT)
            {
                metadata[key] = json!(millis as i64);
            }
        }
        if let Some(owner) = owner {
            metadata["owner"] = json!(owner);
        }
        if let Some(group) = group {
            metadata["group"] = json!(group);
        }
        if let Some((target, symbolic)) = &member.link {
            metadata["link"] =
                json!({"kind": if *symbolic { "symbolic" } else { "hard" }, "target": target});
        }
        if let Some(sparse) = sparse {
            let extents: Vec<_> = sparse
                .extents
                .into_iter()
                .filter(|extent| extent.length > 0)
                .map(|extent| json!({"offset": extent.offset, "length": extent.length}))
                .collect();
            metadata["sparse"] = json!({"logicalSize": member.size, "extents": extents});
        }
        entries.push(Entry {
            header_count: reader.headers,
            member,
            metadata,
        });
    }
    Ok(entries)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_unsigned_and_legacy_signed_header_sums() {
        let mut header = Header::new_ustar();
        header.set_path("café").unwrap();
        header.set_cksum();
        check_checksum(&header).unwrap();
        // The two high bytes in é each contribute 256 less when signed.
        let signed = header.cksum().unwrap() - 2 * 256;
        header.as_mut_bytes()[148..156].copy_from_slice(format!("{signed:06o}\0 ").as_bytes());
        check_checksum(&header).unwrap();
        header.as_mut_bytes()[0] ^= 1;
        assert!(check_checksum(&header).is_err());
    }

    #[test]
    fn solaris_holes_and_schily_logical_sizes_preserve_the_following_member() {
        fn append(builder: &mut ::tar::Builder<File>, name: &str, kind: u8, data: &[u8]) {
            let mut header = Header::new_ustar();
            header.set_path(name).unwrap();
            header.set_entry_type(::tar::EntryType::new(kind));
            header.set_mode(0o644);
            header.set_size(data.len() as u64);
            header.set_cksum();
            builder.append(&header, data).unwrap();
        }

        struct Fixture(std::path::PathBuf);
        impl Drop for Fixture {
            fn drop(&mut self) {
                let _ = std::fs::remove_file(&self.0);
            }
        }

        let path = Fixture(
            std::env::temp_dir().join(format!("archive-tar-solaris-{}", std::process::id())),
        );
        let file = File::options()
            .write(true)
            .create_new(true)
            .open(&path.0)
            .unwrap();
        let mut builder = ::tar::Builder::new(file);
        append(
            &mut builder,
            "acl",
            b'A',
            b"1000003\0user::rw-,group::r--,other:r--\0",
        );
        builder
            .append_pax_extensions([
                ("SUN.holesdata", &b" 2 4 8 9 10"[..]),
                ("SCHILY.realsize", &b"12"[..]),
            ])
            .unwrap();
        append(&mut builder, "solaris", b'0', b"xxABxxxxCx");
        builder
            .append_pax_extensions([("SCHILY.realsize", &b"5"[..])])
            .unwrap();
        append(&mut builder, "schily", b'0', b"abc");
        drop(builder.into_inner().unwrap());

        let path = path.0.to_str().unwrap();
        let entries = inventory(path).unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].member.name, "solaris");
        assert_eq!(
            entries[0].metadata["sparse"],
            json!({
                "logicalSize": 12,
                "extents": [{"offset": 2, "length": 2}, {"offset": 8, "length": 1}],
            })
        );
        assert_eq!(entries[1].member.name, "schily");
        assert!(entries[1].metadata.get("sparse").is_none());
        let mut reader = Reader::open(path).unwrap();
        for expected in [&b"\0\0AB\0\0\0\0C\0\0\0"[..], &b"abc\0\0"[..]] {
            assert!(reader.next().unwrap());
            let mut bytes = Vec::new();
            reader.copy(&mut bytes, expected.len() as u64).unwrap();
            assert_eq!(bytes, expected);
        }
        assert!(!reader.next().unwrap());
    }

    #[test]
    fn repeated_extensions_exhaust_the_cumulative_budget() {
        let mut reader = Reader::open(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../tests/fixtures/plain.tar"
        ))
        .unwrap();
        for _ in 0..METADATA_LIMIT / EXTENSION_LIMIT {
            reader.charge_metadata(EXTENSION_LIMIT).unwrap();
        }
        assert_eq!(reader.headers, METADATA_LIMIT / BLOCK);
        assert!(reader.charge_metadata(1).unwrap_err().contains("budget"));
    }

    #[test]
    fn retained_sparse_metadata_is_admitted_before_json_allocation() {
        assert_eq!(retained_metadata(0, 0, 32768).unwrap(), METADATA_LIMIT);
        assert!(
            retained_metadata(0, 1, 32768)
                .unwrap_err()
                .contains("budget")
        );
        assert_eq!(
            retained_metadata(0, 256, 32767).unwrap(),
            METADATA_LIMIT - 1792
        );
        assert!(retained_metadata(usize::MAX, 1, 0).is_err());
        assert!(retained_metadata(0, 0, usize::MAX).is_err());
    }
}
