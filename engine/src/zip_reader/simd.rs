//! SIMD128 prefilter for ZIP record signatures.
use core::arch::wasm32::*;

#[inline]
fn load(block: &[u8; 16]) -> v128 {
    let (low, high) = block.split_at(8);
    u64x2(
        u64::from_le_bytes(low.try_into().unwrap()),
        u64::from_le_bytes(high.try_into().unwrap()),
    )
}

/// Candidate starts for four-byte ZIP signatures. The second load is shifted
/// one byte so that a PK pair straddling a vector boundary is still visible.
pub(super) fn pk_offsets(bytes: &[u8]) -> impl Iterator<Item = usize> + '_ {
    let starts = bytes.len().saturating_sub(3);
    let full = starts / 16 * 16;
    let blocks = (0..full).step_by(16).flat_map(move |start| {
        let p = load(bytes[start..].first_chunk().unwrap());
        let k = load(bytes[start + 1..].first_chunk().unwrap());
        let mut mask = u8x16_bitmask(v128_and(
            u8x16_eq(p, u8x16_splat(b'P')),
            u8x16_eq(k, u8x16_splat(b'K')),
        ));
        std::iter::from_fn(move || {
            if mask == 0 {
                return None;
            }
            let lane = mask.trailing_zeros();
            mask &= mask - 1;
            Some(start + lane as usize)
        })
    });
    // The caller checks the full signature, including these scalar candidates.
    blocks.chain(full..starts)
}
