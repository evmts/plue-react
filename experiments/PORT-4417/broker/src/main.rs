//! `smithers-jj-export --atomic-fs`, answering many requests per process.
mod atomic_protocol;
include!(concat!(env!("OUT_DIR"), "/engine.rs"));

fn main() -> std::io::Result<()> {
    atomic_fs::serve()
}
