//! Points the crate at the checkout's engine source without copying it.
use std::{env, fs, path::PathBuf};

fn main() {
    let source = PathBuf::from(env::var("ATOMIC_SRC").expect("ATOMIC_SRC names packages/smithers-ffi/src"));
    println!("cargo:rerun-if-env-changed=ATOMIC_SRC");
    let modules = ["atomic_fs", "atomic_glob"]
        .map(|name| {
            let path = fs::canonicalize(source.join(format!("{name}.rs"))).expect("engine source");
            println!("cargo:rerun-if-changed={}", path.display());
            format!("#[allow(dead_code)]\n#[path = {:?}]\nmod {name};\n", path)
        })
        .concat();
    let out = PathBuf::from(env::var("OUT_DIR").unwrap()).join("engine.rs");
    fs::write(out, modules).unwrap();
}
