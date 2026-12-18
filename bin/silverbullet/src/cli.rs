//! The server's command line, shared by every binary built on this crate:
//! the standalone `silverbullet` and downstream builds that add a
//! [`MultiStackExtension`](crate::multi::MultiStackExtension).

use clap::{CommandFactory, FromArgMatches, Parser, Subcommand};
use silverbullet_server::multi::setup::{run_setup, FirstSpace, SetupRequest};
use silverbullet_server_common::upgrade::{self, UpgradeSpec, EDGE_URL_PREFIX, STABLE_URL_PREFIX};

use crate::multi::ExtensionsFactory;
use crate::{server, VERSION};

/// What distinguishes one server binary built on this CLI from another.
pub struct Product {
    /// The executable's name, as shown in `--help`.
    pub name: &'static str,
    /// How the update check names this product to silverbullet.md, which
    /// answers with that product's own releases (`server` for this one).
    pub id: &'static str,
    pub about: &'static str,
    /// How `upgrade` finds this binary's releases; `None` when the build is
    /// not upgraded in place.
    pub upgrade: Option<UpgradeSpec>,
    pub extensions: ExtensionsFactory,
}

/// The standalone Server: ships as `silverbullet-server-<os>-<arch>.zip`,
/// whose executable is `silverbullet`.
pub fn standalone() -> Product {
    Product {
        name: "silverbullet",
        id: "server",
        about: "Run the SilverBullet server",
        upgrade: Some(UpgradeSpec {
            asset: "silverbullet-server",
            binary: "silverbullet",
        }),
        extensions: crate::multi::no_extensions(),
    }
}

#[derive(Parser)]
#[command(version = VERSION)]
struct Cli {
    /// Host or address to listen on (env: SB_HOSTNAME)
    #[arg(short = 'L', long, env = "SB_HOSTNAME")]
    hostname: Option<String>,
    /// Port to listen on (env: SB_PORT)
    #[arg(short = 'p', long, env = "SB_PORT")]
    port: Option<u16>,
    /// The data folder to serve (env: SB_FOLDER)
    folder: Option<String>,
    /// Removed: fails with a pointer to the migration
    #[arg(long, hide = true)]
    single: bool,
    #[command(subcommand)]
    command: Option<Command>,
}

#[derive(Subcommand)]
enum Command {
    /// Print the version.
    Version,
    /// Upgrade to the latest stable release
    Upgrade,
    /// Upgrade to the latest edge release
    #[command(name = "upgrade-edge")]
    UpgradeEdge,
    /// Provision a fresh data folder non-interactively, the scriptable twin of the /.setup wizard
    Setup {
        /// The data folder to provision
        folder: String,
        /// Admin credentials in user:pass form
        #[arg(long)]
        admin: String,
        /// Name of the first space (omit to create no space)
        #[arg(long)]
        space: Option<String>,
        /// URL prefix for the first space ("/" = whole server)
        #[arg(long, default_value = "/")]
        at: String,
        /// Folder for the first space (defaults to spaces/<id> under the data folder)
        #[arg(long, default_value = "")]
        space_folder: String,
    },
    /// Serve one folder as a public, read-only site without accounts; writes nothing to disk
    Publish {
        /// The folder to publish (env: SB_FOLDER; default: the current directory)
        folder: Option<String>,
        /// Host or address to listen on (env: SB_HOSTNAME)
        #[arg(short = 'L', long)]
        hostname: Option<String>,
        /// Port to listen on (env: SB_PORT)
        #[arg(short = 'p', long)]
        port: Option<u16>,
    },
    /// Expose one folder as a read-only MCP server over standard input and output
    McpStdio {
        /// The space folder (default: the current directory)
        folder: Option<String>,
    },
}

/// Parses the command line and runs `product`.
pub fn main(product: Product) -> std::process::ExitCode {
    // Before any runtime or thread starts.
    silverbullet_server_search::semantic::inference::limit_candle_threads();
    let cli = match parse(&product, std::env::args_os()) {
        Ok(cli) => cli,
        Err(e) => e.exit(),
    };
    // Chromiumoxide warns on unrecognized CDP events even when commands
    // succeed, and tantivy logs every index commit and merge at info.
    // Suppress that noise unless RUST_LOG overrides the filter.
    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| "info,chromiumoxide=error,tantivy=warn".into());
    if matches!(cli.command, Some(Command::McpStdio { .. })) {
        tracing_subscriber::fmt()
            .with_env_filter(filter)
            .with_writer(std::io::stderr)
            .init();
    } else {
        tracing_subscriber::fmt().with_env_filter(filter).init();
    }
    // Debug builds: offer the e2e harness's tiny model when it wrote one.
    #[cfg(debug_assertions)]
    silverbullet_server_search::semantic::e2e::install();

    // Upgrade uses reqwest::blocking, which panics inside a Tokio runtime.
    // Publish and MCP are servers, so they run inside the runtime below.
    let command = match cli.command {
        Some(Command::Publish {
            folder,
            hostname,
            port,
        }) => {
            if let Some(stray) = &cli.folder {
                eprintln!(
                    "Error: the folder goes after the subcommand: \
                     `{} publish <FOLDER>` (got {stray} before it)",
                    product.name
                );
                return std::process::ExitCode::FAILURE;
            }
            if cli.single {
                eprintln!(
                    "Error: --single does not apply to `{} publish`",
                    product.name
                );
                return std::process::ExitCode::FAILURE;
            }
            Some(Command::Publish {
                folder,
                hostname: hostname.or(cli.hostname.clone()),
                port: port.or(cli.port),
            })
        }
        Some(Command::McpStdio { folder }) => {
            if cli.folder.is_some() || cli.single {
                eprintln!(
                    "Error: use `{} mcp-stdio [FOLDER]` without server options",
                    product.name
                );
                return std::process::ExitCode::FAILURE;
            }
            Some(Command::McpStdio { folder })
        }
        Some(command) => return run_subcommand(&product, command),
        None => None,
    };

    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(e) => {
            tracing::error!("failed to build Tokio runtime: {e}");
            return std::process::ExitCode::FAILURE;
        }
    };

    runtime.block_on(async {
        let result = match command {
            Some(Command::Publish {
                folder,
                hostname,
                port,
            }) => server::run_publish(hostname, port, folder).await,
            Some(Command::McpStdio { folder }) => crate::mcp_stdio::run(folder).await,
            Some(_) => unreachable!("other subcommands run outside the Tokio runtime"),
            None => {
                server::run(
                    cli.hostname,
                    cli.port,
                    cli.folder,
                    cli.single,
                    product.id,
                    product.extensions,
                )
                .await
            }
        };
        match result {
            Ok(()) => std::process::ExitCode::SUCCESS,
            Err(e) => {
                // Fatal CLI errors also need stderr in the other modes.
                tracing::error!("{e}");
                eprintln!("Error: {e}");
                std::process::ExitCode::FAILURE
            }
        }
    })
}

/// Run a non-server subcommand and map the result to a process exit code.
fn run_subcommand(product: &Product, command: Command) -> std::process::ExitCode {
    let url_prefix = match command {
        Command::Version => {
            let v = if VERSION.is_empty() { "dev" } else { VERSION };
            println!("{v}");
            return std::process::ExitCode::SUCCESS;
        }
        Command::Setup {
            folder,
            admin,
            space,
            at,
            space_folder,
        } => return run_setup_subcommand(folder, admin, space, at, space_folder),
        Command::Publish { .. } => unreachable!("publish runs inside the Tokio runtime"),
        Command::McpStdio { .. } => unreachable!("mcp-stdio runs inside the Tokio runtime"),
        Command::Upgrade => STABLE_URL_PREFIX,
        Command::UpgradeEdge => EDGE_URL_PREFIX,
    };
    let Some(spec) = &product.upgrade else {
        eprintln!(
            "Error: {} is not upgraded in place; install the new release instead",
            product.name
        );
        return std::process::ExitCode::FAILURE;
    };
    let channel = if url_prefix == EDGE_URL_PREFIX {
        " to edge"
    } else {
        ""
    };
    println!("Upgrading {}{channel}...", product.name);
    match upgrade::upgrade(spec, url_prefix) {
        Ok(()) => {
            println!("Restart your server to run the new version.");
            std::process::ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("Error: {e}");
            std::process::ExitCode::FAILURE
        }
    }
}

fn run_setup_subcommand(
    folder: String,
    admin: String,
    space: Option<String>,
    at: String,
    space_folder: String,
) -> std::process::ExitCode {
    let Some((username, password)) = admin.split_once(':') else {
        eprintln!("Error: --admin must be in \"user:pass\" form (missing ':')");
        return std::process::ExitCode::FAILURE;
    };

    let root = std::path::Path::new(&folder);
    if let Err(e) = std::fs::create_dir_all(root) {
        eprintln!("Error: could not create folder {}: {e}", root.display());
        return std::process::ExitCode::FAILURE;
    }

    let req = SetupRequest {
        primary_url: None,
        admin_username: username.to_string(),
        admin_password: password.to_string(),
        admin_full_name: String::new(),
        admin_email: String::new(),
        space: space.map(|name| FirstSpace {
            host: None,
            name,
            prefix: at,
            folder: space_folder,
            revisions: silverbullet_server_common::RevisionsMode::Managed,
            starter: None,
        }),
    };

    match run_setup(root, &req) {
        Ok(()) => {
            println!("Setup complete: admin \"{username}\" created");
            if let Some(space) = &req.space {
                println!("Space \"{}\" created at \"{}\"", space.name, space.prefix);
            }
            std::process::ExitCode::SUCCESS
        }
        Err(errors) => {
            for e in &errors {
                if e.field.is_empty() {
                    eprintln!("Error: {}", e.message);
                } else {
                    eprintln!("Error: {}: {}", e.field, e.message);
                }
            }
            std::process::ExitCode::FAILURE
        }
    }
}

fn parse(
    product: &Product,
    args: impl IntoIterator<Item = impl Into<std::ffi::OsString> + Clone>,
) -> Result<Cli, clap::Error> {
    let matches = Cli::command()
        .name(product.name)
        .about(product.about)
        .try_get_matches_from(args)?;
    Cli::from_arg_matches(&matches)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cli_parses_serve_and_setup() {
        let product = standalone();
        let cli = parse(&product, ["silverbullet", "-p", "3001", "/data"]).unwrap();
        assert_eq!(cli.port, Some(3001));
        assert_eq!(cli.folder.as_deref(), Some("/data"));
        assert!(cli.command.is_none());

        let cli = parse(
            &product,
            [
                "silverbullet",
                "setup",
                "/data",
                "--admin",
                "ada:secret",
                "--space",
                "Notes",
            ],
        )
        .unwrap();
        assert!(matches!(
            cli.command,
            Some(Command::Setup { space: Some(ref name), .. }) if name == "Notes"
        ));
    }

    #[test]
    fn help_uses_the_products_name_and_about() {
        let product = Product {
            name: "example-server",
            id: "server",
            about: "Run the example server",
            upgrade: None,
            extensions: crate::multi::no_extensions(),
        };
        let Err(help) = parse(&product, ["example-server", "--help"]) else {
            panic!("--help parses as an error that prints the help");
        };
        let help = help.to_string();
        assert!(help.contains("example-server"), "{help}");
        assert!(help.contains("Run the example server"), "{help}");
    }
}
