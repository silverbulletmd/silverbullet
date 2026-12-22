//! The standalone SilverBullet server binary. The server and its command line
//! live in the `silverbullet` library crate (`src/lib.rs`).

fn main() -> std::process::ExitCode {
    silverbullet::cli::main(silverbullet::cli::standalone())
}
