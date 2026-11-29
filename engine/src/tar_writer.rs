//! Stream TAR creation through the operation's bounded output.
use crate::{BoundedOutput, Request, create_output, err, safe};
use ::tar::{Builder, EntryType, Header};
use serde_json::{Value, json};
use std::{
    borrow::Cow,
    collections::{HashMap, HashSet},
    fs::File,
    io::{self, Read, Write},
};

const USTAR_NUMBER_MAX: u64 = 0o77_777_777_777;

pub(super) fn create(request: &Request) -> Result<Value, String> {
    if !request.password.is_empty() || !request.file_options.is_empty() {
        return Err("TAR does not support encryption or per-file compression".into());
    }
    let mut times = HashMap::new();
    let input_names: HashSet<_> = request
        .paths
        .iter()
        .filter_map(|path| path.strip_prefix("/input/"))
        .chain(request.directories.iter().map(String::as_str))
        .collect();
    for metadata in &request.input_metadata {
        if times
            .insert(metadata.name.as_str(), metadata.modified_time.unwrap_or(0))
            .is_some()
        {
            return Err("Duplicate TAR input metadata path".into());
        }
        if metadata
            .modified_time
            .is_some_and(|time| time.unsigned_abs() > 9_007_199_254_740_991)
        {
            return Err("TAR input modification time exceeds exact browser range".into());
        }
        if !input_names.contains(metadata.name.as_str()) {
            return Err("Unknown TAR input metadata path".into());
        }
    }

    let path = safe("archive.tar")?;
    let mut archive = Builder::new(BoundedOutput::new(
        create_output(&path)?,
        request.max_output,
    ));
    let result = (|| {
        for name in &request.directories {
            validate_path(name)?;
            let modified = times.get(name.as_str()).copied().unwrap_or(0);
            append_entry(&mut archive, name, true, 0, modified, io::empty()).map_err(err)?;
        }
        for path in &request.paths {
            let name = path
                .strip_prefix("/input/")
                .ok_or("Invalid TAR creation path")?;
            validate_path(name)?;
            let file = File::open(path).map_err(err)?;
            let size = file.metadata().map_err(err)?.len();
            let modified = times.get(name).copied().unwrap_or(0);
            append_entry(&mut archive, name, false, size, modified, file).map_err(err)?;
        }
        archive.finish().map_err(err)
    })();
    if result.is_err() {
        // Builder attempts to write its end marker on drop unless it was finalized.
        let output = archive.get_mut();
        output.limit = output.written;
    }
    result?;
    Ok(json!({"message":"TAR archive created"}))
}

fn validate_path(name: &str) -> Result<(), String> {
    safe(name)?;
    if name.contains('\0') {
        return Err("TAR path contains a NUL byte".into());
    }
    Ok(())
}

fn append_entry<W: Write>(
    archive: &mut Builder<W>,
    name: &str,
    directory: bool,
    size: u64,
    modified: i64,
    input: impl Read,
) -> io::Result<()> {
    if size > i64::MAX as u64 {
        return Err(io::Error::other(
            "TAR file size exceeds signed 64-bit range",
        ));
    }

    let path = if directory && !name.ends_with('/') {
        Cow::Owned(format!("{name}/"))
    } else {
        Cow::Borrowed(name)
    };
    let mut header = Header::new_ustar();
    let ustar_path = path.is_ascii()
        && header.set_path(path.as_ref()).is_ok()
        && header.path_bytes().as_ref() == path.as_bytes();
    if !ustar_path {
        header = Header::new_ustar();
        header.set_path(if directory { "PaxEntry/" } else { "PaxEntry" })?;
    }

    let ustar_seconds = u64::try_from(modified.div_euclid(1000))
        .ok()
        .filter(|&seconds| seconds <= USTAR_NUMBER_MAX);
    let pax_mtime = (ustar_seconds.is_none() || modified % 1000 != 0).then(|| {
        let sign = if modified < 0 { "-" } else { "" };
        let millis = modified.unsigned_abs();
        format!("{sign}{}.{:03}", millis / 1000, millis % 1000)
    });
    let pax_size = (size > USTAR_NUMBER_MAX).then(|| size.to_string());
    archive.append_pax_extensions(
        [
            (!ustar_path).then_some(("path", path.as_bytes())),
            pax_mtime.as_ref().map(|value| ("mtime", value.as_bytes())),
            pax_size.as_ref().map(|value| ("size", value.as_bytes())),
        ]
        .into_iter()
        .flatten(),
    )?;

    header.set_entry_type(if directory {
        EntryType::Directory
    } else {
        EntryType::Regular
    });
    header.set_mode(if directory { 0o755 } else { 0o644 });
    header.set_uid(0);
    header.set_gid(0);
    header.set_size(if pax_size.is_some() { 0 } else { size });
    header.set_mtime(ustar_seconds.unwrap_or(0));
    header.set_cksum();
    archive.append(&header, ExactInput(input.take(size)))
}

struct ExactInput<R>(io::Take<R>);

impl<R: Read> Read for ExactInput<R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let count = self.0.read(buffer)?;
        if count == 0 && !buffer.is_empty() && self.0.limit() != 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "TAR input truncated during creation",
            ));
        }
        Ok(count)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, path::PathBuf, process::Command};

    #[test]
    fn failed_writer_does_not_pad_a_large_unwritten_member() {
        let mut output = BoundedOutput::new(Vec::new(), 1024 * 1024);
        let mut archive = Builder::new(&mut output);
        let error = append_entry(
            &mut archive,
            "large.bin",
            false,
            9 * 1024 * 1024 * 1024,
            0,
            io::empty(),
        )
        .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::UnexpectedEof);
        drop(archive);
        assert!(output.written < 65536);
    }

    #[test]
    fn pax_writer_preserves_utf8_and_fractional_pre_epoch_times() {
        let times = [
            -9_007_199_254_740_991,
            -1001,
            -250,
            -1,
            0,
            1,
            1250,
            9_007_199_254_740_991,
        ];
        let mut archive = Builder::new(Vec::new());
        for (index, time) in times.into_iter().enumerate() {
            let name = format!("nested/résumé-{index}.txt");
            append_entry(&mut archive, &name, false, 6, time, b"oracle".as_slice()).unwrap();
        }
        let long_name = format!("{}/", "x".repeat(160));
        append_entry(&mut archive, &long_name, true, 0, 0, io::empty()).unwrap();
        let bytes = archive.into_inner().unwrap();

        let mut parsed = ::tar::Archive::new(bytes.as_slice());
        let mut entries = parsed.entries().unwrap();
        for index in 0..times.len() {
            let mut entry = entries.next().unwrap().unwrap();
            assert_eq!(
                entry.path_bytes(),
                format!("nested/résumé-{index}.txt").as_bytes()
            );
            let mut data = Vec::new();
            entry.read_to_end(&mut data).unwrap();
            assert_eq!(data, b"oracle");
        }
        let directory = entries.next().unwrap().unwrap();
        assert!(directory.header().entry_type().is_dir());
        assert_eq!(directory.path_bytes(), long_name.as_bytes());
        assert!(entries.next().is_none());

        struct Temporary(PathBuf);
        impl Drop for Temporary {
            fn drop(&mut self) {
                let _ = fs::remove_file(&self.0);
            }
        }
        let path = Temporary(
            std::env::temp_dir().join(format!("archive-tar-writer-{}", std::process::id())),
        );
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path.0)
            .unwrap()
            .write_all(&bytes)
            .unwrap();
        let independent = Command::new("python3")
            .arg("-c")
            .arg(
                r#"
import sys, tarfile, decimal
times = [-9007199254740991, -1001, -250, -1, 0, 1, 1250, 9007199254740991]
with tarfile.open(sys.argv[1]) as archive:
    entries = archive.getmembers()
    assert len(entries) == len(times) + 1
    for index, (entry, expected) in enumerate(zip(entries, times)):
        assert entry.name == 'nested/résumé-' + str(index) + '.txt'
        actual = decimal.Decimal(entry.pax_headers.get('mtime', str(entry.mtime)))
        assert actual * 1000 == expected, (entry.pax_headers, expected)
        assert archive.extractfile(entry).read() == b'oracle'
    assert entries[-1].isdir() and entries[-1].name == 'x' * 160
"#,
            )
            .arg(&path.0)
            .output()
            .unwrap();
        assert!(
            independent.status.success(),
            "{}",
            String::from_utf8_lossy(&independent.stderr)
        );
    }
}
