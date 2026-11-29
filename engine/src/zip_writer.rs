//! Stream ZIP creation through the operation's bounded output.
use crate::{BoundedOutput, FileOptions, Request, create_output, err, safe};
use serde_json::{Value, json};
use std::{
    cell::Cell,
    collections::HashMap,
    fs::File,
    io::{self, Read, Write},
    time::{SystemTime, UNIX_EPOCH},
};
use zip::{AesMode, CompressionMethod, DateTime, System, ZipWriter, write::FullFileOptions};

pub(crate) fn create(request: &Request) -> Result<Value, String> {
    let plan = ZipPlan::new(request)?;
    let output = BoundedOutput::new(create_output(&safe("archive.zip")?)?, request.max_output);
    write(&plan, &request.password, output, |path| {
        let file = File::open(path).map_err(err)?;
        let size = file.metadata().map_err(err)?.len();
        Ok((file, size))
    })?;
    Ok(json!({"message":"ZIP archive created"}))
}

struct ZipPlan<'a> {
    directories: Vec<(&'a str, i64)>,
    files: Vec<FilePlan<'a>>,
}

struct FilePlan<'a> {
    path: &'a str,
    name: &'a str,
    modified: i64,
    method: CompressionMethod,
    level: Option<i64>,
}

impl<'a> ZipPlan<'a> {
    fn new(request: &'a Request) -> Result<Self, String> {
        if request.encrypt_headers == Some(true) {
            return Err("Header encryption is available only for 7z".into());
        }
        if !matches!(request.protection.as_str(), "" | "none") {
            return Err("Unsupported ZIP creation protection format".into());
        }
        let mut times = HashMap::new();
        for metadata in &request.input_metadata {
            if metadata
                .modified_time
                .is_some_and(|time| time.unsigned_abs() > 9_007_199_254_740_991)
            {
                return Err("ZIP input modification time exceeds exact browser range".into());
            }
            if times
                .insert(metadata.name.as_str(), metadata.modified_time)
                .is_some()
            {
                return Err("Duplicate ZIP input metadata path".into());
            }
        }
        let mut overrides = HashMap::new();
        for options in &request.file_options {
            if overrides.insert(options.name.as_str(), options).is_some() {
                return Err("Per-file options must name unique selected files".into());
            }
        }

        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |elapsed| elapsed.as_millis() as i64);
        let mut directories = Vec::with_capacity(request.directories.len());
        for name in &request.directories {
            validate_name(name, true)?;
            directories.push((
                name.as_str(),
                times.remove(name.as_str()).flatten().unwrap_or(now),
            ));
        }
        let mut files = Vec::with_capacity(request.paths.len());
        for path in &request.paths {
            let name = path
                .strip_prefix("/input/")
                .ok_or("Input path must be mounted under /input")?;
            validate_name(name, false)?;
            let modified = times.remove(name).flatten().unwrap_or(now);
            let (method, level) = compression(request, overrides.remove(name))?;
            files.push(FilePlan {
                path,
                name,
                modified,
                method,
                level,
            });
        }
        if !times.is_empty() {
            return Err("Unknown ZIP input metadata path".into());
        }
        if !overrides.is_empty() {
            return Err("Per-file options must name unique selected files".into());
        }
        Ok(Self { directories, files })
    }
}

fn validate_name(name: &str, directory: bool) -> Result<(), String> {
    let stem = if directory {
        name.strip_suffix('/').unwrap_or(name)
    } else {
        name
    };
    safe(stem)?;
    if stem.contains('\0') || stem.split('/').any(|part| matches!(part, "" | "." | "..")) {
        return Err(format!("Unsafe ZIP entry path: {name}"));
    }
    if stem.len() + usize::from(directory) > u16::MAX as usize {
        return Err(format!("ZIP entry path is too long: {name}"));
    }
    Ok(())
}

fn compression(
    request: &Request,
    options: Option<&FileOptions>,
) -> Result<(CompressionMethod, Option<i64>), String> {
    let default_codec = if request.codec.is_empty() {
        "deflate"
    } else {
        &request.codec
    };
    let codec = options
        .and_then(|options| options.codec.as_deref())
        .unwrap_or(default_codec);
    let filter = options
        .and_then(|options| options.filter.as_deref())
        .unwrap_or(if request.filter.is_empty() {
            "none"
        } else {
            &request.filter
        });
    if filter != "none" {
        return Err(format!("Unsupported creation filter: {filter}"));
    }
    let inherits = codec == default_codec;
    let dictionary = options
        .and_then(|options| options.dictionary_size)
        .or(request.dictionary_size.filter(|_| inherits));
    if dictionary.is_some() {
        return Err("ZIP does not support a dictionary size option".into());
    }
    if options.is_some_and(|options| options.delta_distance.is_some()) {
        return Err("Delta distance requires the Delta filter".into());
    }
    let level = options
        .and_then(|options| options.level)
        .or(request.level.filter(|_| inherits));
    match (codec, level) {
        ("copy", None) => Ok((CompressionMethod::Stored, None)),
        // The zip crate's DEFLATE writer accepts levels 1–9.
        ("deflate", Some(level @ 0..=9)) => {
            Ok((CompressionMethod::Deflated, Some(i64::from(level.max(1)))))
        }
        ("deflate", None) => Ok((CompressionMethod::Deflated, None)),
        ("deflate" | "copy", _) => {
            Err("Compression level is invalid or not applicable to this codec".into())
        }
        _ => Err(format!("Unsupported creation codec: {codec}")),
    }
}

fn write<W: Write, R: Read>(
    plan: &ZipPlan<'_>,
    password: &str,
    output: W,
    mut open: impl FnMut(&str) -> Result<(R, u64), String>,
) -> Result<(), String> {
    let stopped = Cell::new(false);
    let mut archive = ZipWriter::new_stream(ZipOutput {
        inner: output,
        stopped: &stopped,
    });
    let entries: Result<(), String> = (|| {
        for &(name, modified) in &plan.directories {
            archive
                .add_directory(name, timestamped_options(modified)?)
                .map_err(err)?;
        }
        for file in &plan.files {
            let (input, size) = open(file.path)?;
            let encrypted = !password.is_empty();
            let options = timestamped_options(file.modified)?
                .compression_method(file.method)
                .compression_level(file.level)
                .large_file(needs_zip64(size, file.method, encrypted));
            let options = if encrypted {
                options.with_aes_encryption(AesMode::Aes256, password)
            } else {
                options
            };
            archive.start_file(file.name, options).map_err(err)?;
            if io::copy(&mut input.take(size), &mut archive).map_err(err)? != size {
                return Err("ZIP input truncated during creation".into());
            }
        }
        Ok(())
    })();
    if entries.is_err() {
        // ZipWriter attempts to finalize when dropped, even after an input failure.
        stopped.set(true);
    }
    entries?;
    archive.finish().map_err(err)?.flush().map_err(err)
}

fn needs_zip64(size: u64, method: CompressionMethod, encrypted: bool) -> bool {
    // Use zlib's conservative bound for raw DEFLATE expansion and allow for
    // the AES-256 salt, verifier, and authentication tag.
    let expansion = if method == CompressionMethod::Deflated {
        size.div_ceil(8) + size.div_ceil(64) + 5
    } else {
        0
    };
    let encryption = if encrypted { 28 } else { 0 };
    size.saturating_add(expansion + encryption) >= u64::from(u32::MAX)
}

fn timestamped_options<'key>(modified: i64) -> Result<FullFileOptions<'key, 'static>, String> {
    let seconds = modified.div_euclid(1000);
    let options = FullFileOptions::default()
        .system(System::Unix)
        .last_modified_time(dos_time(seconds));
    if let Ok(seconds) = i32::try_from(seconds) {
        options
            .with_extended_timestamp(Some(seconds as u32), None, None)
            .map_err(err)
    } else {
        // The extended timestamp is signed 32-bit Unix seconds. NTFS covers its gaps.
        let ticks = (i128::from(modified) * 10_000 + 116_444_736_000_000_000)
            .clamp(0, i128::from(i64::MAX)) as u64;
        options.with_ntfs_times(ticks, ticks, ticks).map_err(err)
    }
}

fn dos_time(unix_seconds: i64) -> DateTime {
    const DOS_START: i64 = 315_532_800; // 1980-01-01 00:00:00 UTC
    const DOS_END: i64 = 4_354_819_198; // 2107-12-31 23:59:58 UTC
    const SECONDS_PER_DAY: i64 = 86_400;
    let elapsed = unix_seconds.clamp(DOS_START, DOS_END) - DOS_START;
    let mut days = elapsed / SECONDS_PER_DAY;
    let seconds = elapsed % SECONDS_PER_DAY;
    let leap_year = |year| year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let mut year = 1980;
    loop {
        let year_days = 365 + i64::from(leap_year(year));
        if days < year_days {
            break;
        }
        days -= year_days;
        year += 1;
    }
    let mut months = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    months[1] += i64::from(leap_year(year));
    let mut month = 1;
    for month_days in months {
        if days < month_days {
            break;
        }
        days -= month_days;
        month += 1;
    }
    DateTime::from_date_and_time(
        year,
        month,
        (days + 1) as u8,
        (seconds / 3600) as u8,
        (seconds / 60 % 60) as u8,
        (seconds % 60) as u8,
    )
    .expect("clamped DOS date is valid")
}

struct ZipOutput<'a, W> {
    inner: W,
    stopped: &'a Cell<bool>,
}

impl<W: Write> Write for ZipOutput<'_, W> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if self.stopped.get() {
            return Err(io::Error::other("ZIP creation stopped"));
        }
        self.inner.write(bytes).inspect_err(|error| {
            if error.kind() != io::ErrorKind::Interrupted {
                self.stopped.set(true);
            }
        })
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}
