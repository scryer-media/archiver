use sevenz_turbo::{ArchiveEntry, ArchiveWriter};
use std::fs::{self, File};

fn main() {}

fn encode(workers: usize, block_mib: usize) -> Result<(), Box<dyn std::error::Error>> {
    let name = fs::read_to_string("/name")?;
    if matches!(name.as_str(), "" | "." | "..") || name.contains(['/', '\\', ':', '\0']) {
        return Err("Expected a single file name".into());
    }
    if !matches!(workers, 2 | 4) || !matches!(block_mib, 4 | 16 | 32) {
        return Err("Unsupported worker count or block size".into());
    }
    let input = File::open("/input/sample.bin")?;
    let mut writer = ArchiveWriter::new(File::create("/out/archive.7z")?)?;
    writer.push_lzma2_with_history(
        ArchiveEntry::new_file(&name),
        input,
        workers,
        block_mib * 1024 * 1024,
    )?;
    writer.finish()?;
    Ok(())
}

#[unsafe(no_mangle)]
pub extern "C" fn compress(workers: usize, block_mib: usize) -> i32 {
    match encode(workers, block_mib) {
        Ok(()) => 0,
        Err(error) => {
            eprintln!("{error}");
            -1
        }
    }
}
