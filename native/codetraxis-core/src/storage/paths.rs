use std::env;
use std::fs;
use std::io::{self, Read};
use std::path::{Component, Path, PathBuf};

use crate::storage::errors::StorageError;
use crate::storage::types::MAX_RELATIVE_PATH_BYTES;

#[derive(Clone, Debug)]
pub struct ResolvedProjectPaths {
    pub project_id: String,
    pub canonical_root: PathBuf,
    pub canonical_root_str: String,
    pub data_dir: PathBuf,
    pub project_db_dir: PathBuf,
    pub db_path: PathBuf,
}

const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

struct Sha256State {
    h: [u32; 8],
    block: [u8; 64],
    block_len: usize,
    total_len: u64,
}

impl Sha256State {
    fn new() -> Self {
        Self {
            h: [
                0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
                0x5be0cd19,
            ],
            block: [0; 64],
            block_len: 0,
            total_len: 0,
        }
    }

    fn compress(&mut self, chunk: &[u8; 64]) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = self.h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(SHA256_K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        self.h[0] = self.h[0].wrapping_add(a);
        self.h[1] = self.h[1].wrapping_add(b);
        self.h[2] = self.h[2].wrapping_add(c);
        self.h[3] = self.h[3].wrapping_add(d);
        self.h[4] = self.h[4].wrapping_add(e);
        self.h[5] = self.h[5].wrapping_add(f);
        self.h[6] = self.h[6].wrapping_add(g);
        self.h[7] = self.h[7].wrapping_add(hh);
    }

    fn update(&mut self, mut input: &[u8]) {
        self.total_len = self.total_len.wrapping_add(input.len() as u64);
        if self.block_len > 0 {
            let take = (64 - self.block_len).min(input.len());
            self.block[self.block_len..self.block_len + take].copy_from_slice(&input[..take]);
            self.block_len += take;
            input = &input[take..];
            if self.block_len == 64 {
                let block = self.block;
                self.compress(&block);
                self.block_len = 0;
            }
        }
        while input.len() >= 64 {
            let chunk: &[u8; 64] = input[..64].try_into().expect("64-byte SHA-256 block");
            self.compress(chunk);
            input = &input[64..];
        }
        if !input.is_empty() {
            self.block[..input.len()].copy_from_slice(input);
            self.block_len = input.len();
        }
    }

    fn finalize(mut self) -> [u8; 32] {
        let bit_len = self.total_len.wrapping_mul(8);
        self.block[self.block_len] = 0x80;
        self.block_len += 1;
        if self.block_len > 56 {
            self.block[self.block_len..].fill(0);
            let block = self.block;
            self.compress(&block);
            self.block = [0; 64];
            self.block_len = 0;
        }
        self.block[self.block_len..56].fill(0);
        self.block[56..].copy_from_slice(&bit_len.to_be_bytes());
        let block = self.block;
        self.compress(&block);

        let mut digest = [0u8; 32];
        for (idx, word) in self.h.iter().enumerate() {
            digest[idx * 4..idx * 4 + 4].copy_from_slice(&word.to_be_bytes());
        }
        digest
    }
}

fn digest_to_hex(digest: [u8; 32]) -> String {
    let mut hex = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

/// Pure-Rust FIPS 180-4 SHA-256 producing lowercase 64-char hex digest.
/// Uses incremental blocks rather than allocating a padded full-size copy.
pub fn sha256_hex(input: &[u8]) -> String {
    let mut state = Sha256State::new();
    state.update(input);
    digest_to_hex(state.finalize())
}

/// Hashes exactly `expected_len` bytes using a fixed 64 KiB scratch buffer.
/// Short or growing inputs are rejected rather than accepted as a stable snapshot.
pub fn sha256_reader_exact_hex<R: Read>(
    reader: &mut R,
    expected_len: u64,
    max_len: u64,
) -> io::Result<String> {
    if expected_len > max_len {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "source exceeds configured hashing limit",
        ));
    }
    let mut state = Sha256State::new();
    let mut buffer = [0u8; 64 * 1024];
    let mut remaining = expected_len;
    while remaining > 0 {
        let requested = remaining.min(buffer.len() as u64) as usize;
        let read = reader.read(&mut buffer[..requested])?;
        if read == 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "source ended before its observed size",
            ));
        }
        state.update(&buffer[..read]);
        remaining -= read as u64;
    }
    let mut extra = [0u8; 1];
    if reader.read(&mut extra)? != 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "source grew while it was being hashed",
        ));
    }
    Ok(digest_to_hex(state.finalize()))
}

#[cfg(test)]
mod sha256_tests {
    use super::{sha256_hex, sha256_reader_exact_hex};
    use std::io::{self, Cursor, Read};

    #[test]
    fn incremental_reader_matches_one_shot_at_boundaries() {
        for size in [
            0usize,
            1,
            55,
            56,
            63,
            64,
            65,
            64 * 1024 - 1,
            64 * 1024,
            2 * 1024 * 1024,
        ] {
            let bytes: Vec<u8> = (0..size).map(|idx| (idx % 251) as u8).collect();
            let mut cursor = Cursor::new(&bytes);
            let streamed =
                sha256_reader_exact_hex(&mut cursor, bytes.len() as u64, 2 * 1024 * 1024).unwrap();
            assert_eq!(streamed, sha256_hex(&bytes));
        }
        assert_eq!(
            sha256_hex(&vec![b'a'; 1_000_000]),
            "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0"
        );
    }

    #[test]
    fn incremental_reader_rejects_oversize_short_and_growing_inputs() {
        let mut oversized = Cursor::new(vec![0u8; 5]);
        assert_eq!(
            sha256_reader_exact_hex(&mut oversized, 5, 4)
                .unwrap_err()
                .kind(),
            io::ErrorKind::InvalidData
        );

        let mut short = Cursor::new(vec![1u8; 3]);
        assert_eq!(
            sha256_reader_exact_hex(&mut short, 4, 4)
                .unwrap_err()
                .kind(),
            io::ErrorKind::UnexpectedEof
        );

        let mut growing = Cursor::new(vec![1u8; 5]);
        assert_eq!(
            sha256_reader_exact_hex(&mut growing, 4, 5)
                .unwrap_err()
                .kind(),
            io::ErrorKind::InvalidData
        );
    }

    struct FailingReader;
    impl Read for FailingReader {
        fn read(&mut self, _buf: &mut [u8]) -> io::Result<usize> {
            Err(io::Error::new(io::ErrorKind::PermissionDenied, "denied"))
        }
    }

    #[test]
    fn incremental_reader_propagates_read_failures() {
        assert_eq!(
            sha256_reader_exact_hex(&mut FailingReader, 1, 1)
                .unwrap_err()
                .kind(),
            io::ErrorKind::PermissionDenied
        );
    }
}

pub fn normalize_canonical_path(path: &Path) -> Result<PathBuf, StorageError> {
    let canonical = fs::canonicalize(path)?;
    #[cfg(windows)]
    {
        let raw = canonical.to_string_lossy();
        if let Some(stripped) = raw.strip_prefix(r"\\?\") {
            return Ok(PathBuf::from(stripped));
        }
    }
    Ok(canonical)
}

pub fn compute_stable_project_id(canonical_root: &Path) -> String {
    let s = canonical_root.to_string_lossy();
    let digest = sha256_hex(s.as_bytes());
    digest[..32].to_string()
}

pub fn resolve_data_dir(custom: Option<&str>) -> Result<PathBuf, StorageError> {
    if let Some(raw) = custom {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err(StorageError::UnsafeDatabasePath(
                "data_dir cannot be empty".to_string(),
            ));
        }
        return lexical_abs_path(Path::new(trimmed));
    }

    if let Some(env_dir) = env::var_os("CODETRAXIS_DATA_DIR") {
        let trimmed = env_dir.to_string_lossy().trim().to_string();
        if !trimmed.is_empty() {
            return lexical_abs_path(Path::new(&trimmed));
        }
    }

    #[cfg(target_os = "macos")]
    {
        if let Some(home) = env::var_os("HOME") {
            return Ok(PathBuf::from(home)
                .join("Library")
                .join("Application Support")
                .join("CodeTraxis"));
        }
    }

    #[cfg(target_os = "windows")]
    {
        if let Some(local_app_data) = env::var_os("LOCALAPPDATA") {
            if !local_app_data.is_empty() {
                return Ok(PathBuf::from(local_app_data).join("CodeTraxis"));
            }
        }
        if let Some(app_data) = env::var_os("APPDATA") {
            if !app_data.is_empty() {
                return Ok(PathBuf::from(app_data).join("CodeTraxis"));
            }
        }
        if let Some(profile) = env::var_os("USERPROFILE") {
            if !profile.is_empty() {
                return Ok(PathBuf::from(profile).join(".codetraxis"));
            }
        }
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Some(xdg) = env::var_os("XDG_DATA_HOME") {
            let trimmed = xdg.to_string_lossy().trim().to_string();
            if !trimmed.is_empty() {
                return Ok(PathBuf::from(trimmed).join("codetraxis"));
            }
        }
        if let Some(home) = env::var_os("HOME") {
            return Ok(PathBuf::from(home)
                .join(".local")
                .join("share")
                .join("codetraxis"));
        }
    }

    Err(StorageError::UnsafeDatabasePath(
        "Unable to resolve CodeTraxis application data directory from environment; set CODETRAXIS_DATA_DIR"
            .to_string(),
    ))
}

fn lexical_abs_path(path: &Path) -> Result<PathBuf, StorageError> {
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        env::current_dir()?.join(path)
    };

    let mut out = PathBuf::new();
    for comp in abs.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    return Err(StorageError::UnsafeDatabasePath(format!(
                        "Path escapes filesystem root: {}",
                        path.display()
                    )));
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    Ok(out)
}

/// Validates and creates the project index directory strictly under `<data_dir>/indexes/<project_id>`
/// and strictly outside `project_root`.
pub fn resolve_project_storage_paths(
    project_root: &str,
    data_dir_override: Option<&str>,
    create_dirs: bool,
) -> Result<ResolvedProjectPaths, StorageError> {
    let root_path = Path::new(project_root);
    if !root_path.exists() {
        return Err(StorageError::PathNotFound(project_root.to_string()));
    }
    if !root_path.is_dir() {
        return Err(StorageError::NotADirectory(project_root.to_string()));
    }

    let canonical_root = normalize_canonical_path(root_path)?;
    let canonical_root_str = canonical_root.to_string_lossy().into_owned();
    let project_id = compute_stable_project_id(&canonical_root);

    if project_id.len() != 32 || !project_id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(StorageError::UnsafeDatabasePath(
            "Computed project_id failed filesystem safety check".to_string(),
        ));
    }

    let data_dir = resolve_data_dir(data_dir_override)?;

    // Reject storing index data inside the watched project root directory.
    if data_dir.starts_with(&canonical_root) {
        return Err(StorageError::UnsafeDatabasePath(format!(
            "Data directory '{}' cannot be located inside target project root '{}'",
            data_dir.display(),
            canonical_root.display()
        )));
    }
    if let Ok(canonical_data_existing) = normalize_canonical_path(&data_dir) {
        if canonical_data_existing.starts_with(&canonical_root) {
            return Err(StorageError::UnsafeDatabasePath(format!(
                "Resolved data directory '{}' escapes into target project root '{}'",
                canonical_data_existing.display(),
                canonical_root.display()
            )));
        }
    }

    let indexes_dir = data_dir.join("indexes");
    let project_db_dir = indexes_dir.join(&project_id);

    if create_dirs {
        fs::create_dir_all(&project_db_dir)?;
    }

    if data_dir.exists() {
        let canonical_data = normalize_canonical_path(&data_dir)?;
        if canonical_data.starts_with(&canonical_root) {
            return Err(StorageError::UnsafeDatabasePath(format!(
                "Canonical data directory '{}' cannot reside inside target project root '{}'",
                canonical_data.display(),
                canonical_root.display()
            )));
        }
        if project_db_dir.exists() {
            let canonical_db_dir = normalize_canonical_path(&project_db_dir)?;
            let expected_suffix = Path::new("indexes").join(&project_id);
            if !canonical_db_dir.starts_with(&canonical_data)
                || !canonical_db_dir.ends_with(&expected_suffix)
            {
                return Err(StorageError::UnsafeDatabasePath(format!(
                    "Database directory '{}' escaped configured data directory '{}'",
                    canonical_db_dir.display(),
                    canonical_data.display()
                )));
            }
            if canonical_db_dir.starts_with(&canonical_root) {
                return Err(StorageError::UnsafeDatabasePath(format!(
                    "Database directory '{}' cannot reside inside target project root '{}'",
                    canonical_db_dir.display(),
                    canonical_root.display()
                )));
            }
        }
    }

    let db_path = project_db_dir.join("index.sqlite");
    Ok(ResolvedProjectPaths {
        project_id,
        canonical_root,
        canonical_root_str,
        data_dir,
        project_db_dir,
        db_path,
    })
}

pub fn validate_relative_path(rel_path: &str) -> Result<(), StorageError> {
    if rel_path.is_empty() {
        return Err(StorageError::InvalidRelativePath(
            "relative_path cannot be empty".to_string(),
        ));
    }
    if rel_path.len() > MAX_RELATIVE_PATH_BYTES {
        return Err(StorageError::InvalidRelativePath(format!(
            "relative_path exceeds {} bytes",
            MAX_RELATIVE_PATH_BYTES
        )));
    }
    if rel_path.contains('\0') || rel_path.contains('\\') {
        return Err(StorageError::InvalidRelativePath(rel_path.to_string()));
    }
    if rel_path.starts_with('/') || rel_path.ends_with('/') {
        return Err(StorageError::InvalidRelativePath(rel_path.to_string()));
    }
    for segment in rel_path.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(StorageError::InvalidRelativePath(rel_path.to_string()));
        }
    }
    Ok(())
}

pub fn normalize_extension(ext: &str) -> String {
    ext.trim().trim_start_matches('.').to_ascii_lowercase()
}

pub fn validate_entry_type(entry_type: &str) -> Result<(), StorageError> {
    if entry_type == "file" || entry_type == "folder" {
        Ok(())
    } else {
        Err(StorageError::InvalidArgument(format!(
            "Invalid entry_type '{}'; expected 'file' or 'folder'",
            entry_type
        )))
    }
}
