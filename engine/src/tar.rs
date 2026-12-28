//! TAR inventory, extraction and link-copy policy.
use super::{BoundedOutput, Request, Selection, create_output, err, links, member_output, safe};
use crate::tar_reader::{Reader, inventory};
use crate::tar_writer::create;
use serde_json::{Value, json};
use std::{fs, io::Write};

pub(super) struct Entry {
    pub(super) header_count: usize,
    pub(super) member: links::Member,
    pub(super) metadata: Value,
}
pub fn run(request: &Request) -> Result<Value, String> {
    if !matches!(request.links.as_str(), "" | "reject" | "copy-safe") {
        return Err("Unknown TAR link policy".into());
    }
    if request.op == "create" {
        return create(request);
    }
    let [path] = request.paths.as_slice() else {
        return Err("Select a single TAR archive".into());
    };
    let mut inventory = inventory(path)?;
    let members: Vec<_> = inventory.iter().map(|e| e.member.clone()).collect();
    let has_links = members.iter().any(|m| m.link.is_some());
    if has_links && request.links != "copy-safe" {
        return Err(
            "Archive links are rejected by default; enable safe file copies explicitly".into(),
        );
    }
    let output_limit = if request.op == "list" {
        u64::MAX
    } else {
        request.max_output
    };
    let copies = links::resolve(&members, output_limit)?;
    links::regular_quota(
        members
            .iter()
            .filter(|m| !m.directory && m.link.is_none())
            .map(|m| m.size),
        output_limit,
    )?;
    let copy_map: std::collections::HashMap<_, _> = copies.iter().copied().collect();
    let entries: Vec<_> = inventory.iter_mut().enumerate().map(|(index,entry)| {
        let size=copy_map.get(&index).map_or(entry.member.size,|source|members[*source].size);
        let mut result=json!({"name":entry.member.name,"size":size,"isDirectory":entry.member.directory,"isLink":entry.member.link.is_some()});
        result["metadata"]=std::mem::take(&mut entry.metadata);
        result
    }).collect();
    if request.op == "list" {
        return Ok(json!({"entries":entries}));
    }
    if request.op != "extract" {
        return Err("Unsupported TAR operation".into());
    }
    let mut prefix = 0_u64;
    let costs: Vec<_> = members
        .iter()
        .map(|member| {
            prefix = prefix.saturating_add(member.size);
            prefix
        })
        .collect();
    let plan = links::ReplayPlan::new(&members, &copies, &costs)?;
    let selection = Selection::new(
        request.only.as_deref(),
        members
            .iter()
            .map(|m| (m.name.as_str(), m.directory, m.link.is_some())),
    )?;
    let replay_headers = copies
        .iter()
        .filter(|(_, source)| !plan.cacheable.contains(source))
        .try_fold(0_u64, |sum, (_, source)| {
            sum.checked_add(inventory[*source].header_count as u64)
        })
        .ok_or("TAR link replay work overflow")?;
    if replay_headers > 1_000_000 {
        return Err("TAR link-copy metadata work budget exceeded".into());
    }

    let mut caches = std::collections::HashMap::new();
    let mut crcs = std::collections::HashMap::new();
    let mut reader = Reader::open(path)?;
    for (index, entry) in inventory.iter().enumerate() {
        if !reader.next()? || reader.member() != &entry.member {
            return Err("TAR member changed during extraction".into());
        }
        if entry.member.link.is_some() {
            continue;
        }
        let output = safe(&entry.member.name)?;
        if entry.member.directory {
            if selection.everything() {
                fs::create_dir_all(output).map_err(err)?;
            }
            continue;
        }
        let mut writer = BoundedOutput::new(
            member_output(&output, selection.wants(&entry.member.name))?,
            entry.member.size,
        );
        let cache = plan
            .cacheable
            .contains(&index)
            .then_some(entry.member.size as usize);
        let mut capture = links::CapturingWriter::new(&mut writer, cache);
        reader.copy(&mut capture, entry.member.size)?;
        let (crc, bytes) = capture.finish();
        if plan.sources.contains(&index) {
            crcs.insert(index, crc);
        }
        if let Some(bytes) = bytes {
            caches.insert(index, bytes);
        }
        if writer.written != entry.member.size {
            return Err("TAR output size mismatch".into());
        }
    }
    if reader.next()? {
        return Err("TAR member inventory changed during extraction".into());
    }
    drop(reader);
    for (index, source) in copies {
        if !selection.wants(&members[index].name) {
            continue;
        }
        let output = safe(&members[index].name)?;
        if let Some(parent) = output.parent() {
            fs::create_dir_all(parent).map_err(err)?;
        }
        let mut writer = BoundedOutput::new(create_output(&output)?, members[source].size);
        if let Some(bytes) = caches.get(&source) {
            writer.write_all(bytes).map_err(err)?;
        } else {
            let mut reader = Reader::open(path)?;
            for _ in 0..=source {
                if !reader.next()? {
                    return Err("TAR replay member disappeared".into());
                }
            }
            if reader.member() != &members[source] {
                return Err("TAR replay member changed".into());
            }
            let mut capture = links::CapturingWriter::new(&mut writer, None);
            reader.copy(&mut capture, members[source].size)?;
            let (crc, _) = capture.finish();
            if crcs.get(&source) != Some(&crc) {
                return Err("TAR replay differs from verified source".into());
            }
        }
        if writer.written != members[source].size {
            return Err("TAR copied output size mismatch".into());
        }
    }
    Ok(json!({"entries":entries}))
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    static SERIAL: AtomicU64 = AtomicU64::new(0);
    struct Temporary(std::path::PathBuf);
    impl Temporary {
        fn new() -> Self {
            Self(std::env::temp_dir().join(format!(
                "archive-tar-{}-{}",
                std::process::id(),
                SERIAL.fetch_add(1, Ordering::Relaxed)
            )))
        }
    }
    impl Drop for Temporary {
        fn drop(&mut self) {
            let _ = fs::remove_file(&self.0);
        }
    }
    #[test]
    fn refuses_several_archives_instead_of_reading_the_first() {
        for op in ["list", "extract"] {
            let request = serde_json::from_value(
                json!({"op":op,"format":"tar","paths":["/input/a.tar","/input/b.tar"]}),
            )
            .unwrap();
            assert_eq!(run(&request).unwrap_err(), "Select a single TAR archive");
        }
    }
    #[test]
    fn dot_root_and_canonical_names_preserve_metadata_and_replay_indices() {
        for fixture in [
            include_bytes!("../../tests/fixtures/tar-dot-paths/bsdtar-pax.tar").as_slice(),
            include_bytes!("../../tests/fixtures/tar-dot-paths/python-gnu.tar").as_slice(),
        ] {
            let path = Temporary::new();
            fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path.0)
                .unwrap()
                .write_all(fixture)
                .unwrap();
            let entries = inventory(path.0.to_str().unwrap()).unwrap();
            assert_eq!(entries.len(), 6);
            assert!(
                entries
                    .iter()
                    .all(|entry| !entry.member.name.starts_with("./")
                        && !entry.member.name.ends_with('/'))
            );
            let members: Vec<_> = entries.iter().map(|entry| entry.member.clone()).collect();
            let copies = links::resolve(&members, 1024).unwrap();
            assert_eq!(copies.len(), 2);
            let mut reader = Reader::open(path.0.to_str().unwrap()).unwrap();
            for entry in &entries {
                assert!(reader.next().unwrap());
                assert_eq!(reader.headers, entry.header_count);
                if entry.member.directory || entry.member.link.is_some() {
                    continue;
                }
                let mut output = Vec::new();
                reader.copy(&mut output, entry.member.size).unwrap();
                assert_eq!(
                    output,
                    if entry.member.name == "nested/beta.txt" {
                        b"nested oracle\n".as_slice()
                    } else {
                        b"dot root oracle\n".as_slice()
                    }
                );
                assert!(entry.metadata["modifiedTime"].as_i64().is_some());
            }
            assert!(!reader.next().unwrap());
            drop(reader);
            for (_, source) in copies {
                let mut reader = Reader::open(path.0.to_str().unwrap()).unwrap();
                for _ in 0..=source {
                    assert!(reader.next().unwrap());
                }
                let mut output = Vec::new();
                reader.copy(&mut output, members[source].size).unwrap();
                assert_eq!(output, b"dot root oracle\n");
            }
        }
    }
    #[test]
    fn virtual_hundred_gibibyte_hole_is_bounded_and_stops_on_sink_cancel() {
        fn header(name: &str, size: usize, kind: u8) -> Vec<u8> {
            let mut bytes = vec![0; 512];
            bytes[..name.len()].copy_from_slice(name.as_bytes());
            bytes[100..108].copy_from_slice(b"0000644\0");
            bytes[108..116].copy_from_slice(b"0000000\0");
            bytes[116..124].copy_from_slice(b"0000000\0");
            bytes[124..136].copy_from_slice(format!("{size:011o}\0").as_bytes());
            bytes[136..148].copy_from_slice(b"00000000000\0");
            bytes[148..156].fill(32);
            bytes[156] = kind;
            bytes[257..263].copy_from_slice(b"ustar\0");
            bytes[263..265].copy_from_slice(b"00");
            let checksum: usize = bytes.iter().map(|byte| usize::from(*byte)).sum();
            bytes[148..156].copy_from_slice(format!("{checksum:06o}\0 ").as_bytes());
            bytes
        }
        fn record(key: &str, value: &str) -> String {
            let body = format!("{key}={value}\n");
            let mut length = body.len() + 2;
            loop {
                let next = length.to_string().len() + 1 + body.len();
                if next == length {
                    return format!("{length} {body}");
                }
                length = next
            }
        }
        let logical = 100_u64 * 1024 * 1024 * 1024;
        let body = record("GNU.sparse.size", &logical.to_string())
            + &record("GNU.sparse.map", &format!("{logical},0"));
        let mut bytes = header("PaxHeaders/hole", body.len(), b'x');
        bytes.extend_from_slice(body.as_bytes());
        bytes.resize(bytes.len().div_ceil(512) * 512, 0);
        bytes.extend(header("hole", 0, b'0'));
        bytes.extend([0; 1024]);
        let path = Temporary::new();
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path.0)
            .unwrap()
            .write_all(&bytes)
            .unwrap();
        struct Sink {
            bytes: usize,
        }
        impl Write for Sink {
            fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
                if self.bytes >= 3 * 65536 {
                    return Err(std::io::Error::other("sink cancelled"));
                }
                assert!(bytes.len() <= 65536);
                assert!(bytes.iter().all(|byte| *byte == 0));
                self.bytes += bytes.len();
                Ok(bytes.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let mut reader = Reader::open(path.0.to_str().unwrap()).unwrap();
        assert!(reader.next().unwrap());
        assert_eq!(reader.logical_size(), logical);
        let mut sink = Sink { bytes: 0 };
        assert!(
            reader
                .copy(&mut sink, logical)
                .unwrap_err()
                .contains("sink cancelled")
        );
        assert_eq!(sink.bytes, 3 * 65536);
    }

    #[test]
    fn inventory_skips_past_four_gibibytes_to_the_next_member() {
        use std::io::{Seek, SeekFrom};
        let path = Temporary::new();
        let mut file = fs::File::create_new(&path.0).unwrap();
        let large_size = 5_u64 << 30;
        for (name, size) in [("large", large_size), ("last", 1)] {
            let mut header = ::tar::Header::new_gnu();
            header.set_path(name).unwrap();
            header.set_size(size);
            header.set_mode(0o644);
            header.set_uid(0);
            header.set_gid(0);
            header.set_mtime(0);
            header.set_cksum();
            file.write_all(header.as_bytes()).unwrap();
            if name == "large" {
                file.seek(SeekFrom::Current(size as i64)).unwrap();
            } else {
                file.write_all(&[123]).unwrap();
                file.write_all(&[0; 511 + 1024]).unwrap();
            }
        }
        drop(file);
        let mut reader = Reader::open(path.0.to_str().unwrap()).unwrap();
        assert!(reader.next().unwrap());
        assert_eq!(reader.logical_size(), large_size);
        assert!(reader.next().unwrap());
        let mut last = Vec::new();
        reader.copy(&mut last, 1).unwrap();
        assert_eq!(last, [123]);
        assert!(!reader.next().unwrap());
    }
}
