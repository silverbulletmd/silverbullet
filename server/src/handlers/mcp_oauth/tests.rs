use super::*;

const TEMPLATE: &str = include_str!("../../../../client/html/authorize.html");

fn render(context: minijinja::Value) -> String {
    let mut env = minijinja::Environment::new();
    env.set_auto_escape_callback(|_| minijinja::AutoEscape::Html);
    env.render_str(TEMPLATE, context).unwrap()
}

#[test]
fn legacy_authorize_page_still_renders() {
    let page = render(minijinja::context! {
        host_prefix => "/notes",
        space_name => "Notes",
        username => "writer-one",
        device_name => "An application",
        client_id => "silverbullet-cli",
        client_name => "SilverBullet CLI",
        redirect_uri => "http://127.0.0.1:5000/cb",
        state => "s",
        code_challenge => "c",
        csrf_token => "t",
        device_flow => false,
    });
    assert!(page.contains("href=\"/notes/.client/app.css\""), "{page}");
    assert!(page.contains("src=\"/notes/.client/logo.png\""));
    assert!(page.contains("<h1>Authorize access</h1>"));
    assert!(page.contains("action=\"&#x2f;notes/.auth/authorize\""));
    assert!(!page.contains("/.auth/central/assets"));
}

#[test]
fn mcp_error_page_uses_central_assets() {
    let page = render(minijinja::context! {
        asset_base => "/.auth/central/assets",
        host_prefix => "",
        mcp => true,
        error => "Nope <b>",
    });
    assert!(page.contains("href=\"/.auth/central/assets/app.css\""));
    assert!(page.contains("Nope &lt;b&gt;"));
    assert!(!page.contains("<form"));
}

fn consent_page(client_name: &str, spaces: minijinja::Value) -> String {
    render(minijinja::context! {
        mcp => true,
        asset_base => "/.auth/central/assets",
        host_prefix => "",
        space_name => "Notes",
        client_name => client_name,
        username => "writer-one",
        person => "Writer One",
        redirect_host => "this computer",
        spaces => spaces,
        label => default_label(client_name, None),
        fields => Vec::<(String, String)>::new(),
        csrf_token => "t",
    })
}

/// The `<select>` for one space's access, up to its closing tag.
fn access_select<'a>(page: &'a str, id: &str) -> &'a str {
    let start = page
        .find(&format!("name=\"access:{id}\""))
        .unwrap_or_else(|| panic!("no access select for {id}: {page}"));
    let end = start + page[start..].find("</select>").unwrap();
    &page[start..end]
}

#[test]
fn consent_offers_read_only_spaces() {
    let page = consent_page(
        "Notes Helper",
        minijinja::Value::from_serialize([
            json!({"id": "recipes", "name": "Recipes", "shared": false, "writable": false}),
            json!({"id": "journal", "name": "Journal", "shared": false, "writable": true}),
        ]),
    );
    let reading = access_select(&page, "recipes");
    assert!(reading.contains("value=\"read\""), "{reading}");
    assert!(!reading.contains("value=\"write\""), "{reading}");
    assert!(page.contains("type=\"checkbox\" name=\"space\" value=\"recipes\" checked"));
    assert!(access_select(&page, "journal").contains("value=\"write\""));
}

#[test]
fn consent_defaults_writable_to_write_and_label_on() {
    let page = consent_page(
        "Notes Helper",
        minijinja::Value::from_serialize([
            json!({"id": "journal", "name": "Journal", "shared": false, "writable": true}),
        ]),
    );
    let select = access_select(&page, "journal");
    assert!(
        select.contains("<option value=\"write\" selected>"),
        "{select}"
    );
    assert!(!select.contains("<option value=\"read\" selected>"));
    assert!(page.contains("How changes are shown"));
    assert!(
        page.contains("name=\"attribution_show\" value=\"on\" checked"),
        "{page}"
    );
    assert!(
        page.contains("name=\"attribution_label\" value=\"Notes Helper\""),
        "{page}"
    );
    // The person's display name, as their changes are attributed.
    assert!(page.contains("Writer One (Notes Helper)"), "{page}");
    assert!(!page.contains("writer-one (Notes Helper)"), "{page}");
}

#[test]
fn consent_label_is_escaped() {
    let page = consent_page("<b>x</b> & \"y\"", minijinja::Value::from_serialize([0; 0]));
    assert!(!page.contains("<b>x</b>"), "{page}");
    // `<` and `>` can't be in a label, so the default drops them.
    assert!(
        page.contains("name=\"attribution_label\" value=\"b x &#x2f;b &amp; &quot;y&quot;\""),
        "{page}"
    );
    assert!(
        page.contains("Writer One (b x &#x2f;b &amp; &quot;y&quot;)"),
        "{page}"
    );
    assert!(page.contains("You cannot open any space on this server"));
}

#[test]
fn default_label_falls_back_and_fits() {
    assert_eq!(
        default_label("Notes Helper", Some("app.example")),
        "Notes Helper"
    );
    assert_eq!(default_label("  ", Some("app.example")), "app.example");
    assert_eq!(default_label("", None), "MCP app");
    assert_eq!(default_label(&"n".repeat(60), None).chars().count(), 40);
}

#[test]
fn post_parses_access_and_attribution() {
    let form: Vec<(String, String)> = [
        ("space", "journal"),
        ("space", "recipes"),
        ("access:journal", "write"),
        ("access:recipes", "read"),
        ("access:unticked", "write"),
        ("attribution_show", "on"),
        ("attribution_label", " Notes Helper "),
    ]
    .iter()
    .map(|(k, v)| (k.to_string(), v.to_string()))
    .collect();
    let (spaces, attribution) = approval_from_form(&form).unwrap();
    assert_eq!(
        spaces,
        [
            GrantSpace {
                id: "journal".into(),
                access: GrantAccess::Write
            },
            GrantSpace {
                id: "recipes".into(),
                access: GrantAccess::Read
            },
        ]
    );
    assert_eq!(
        attribution,
        GrantAttribution {
            show: true,
            label: " Notes Helper ".into()
        }
    );

    // Unchecked boxes and disabled fields are not posted at all.
    let form = vec![("space".to_string(), "journal".to_string())];
    let (spaces, attribution) = approval_from_form(&form).unwrap();
    assert_eq!(spaces[0].access, GrantAccess::Write);
    assert_eq!(attribution, GrantAttribution::default());

    let bad = vec![
        ("space".to_string(), "journal".to_string()),
        ("access:journal".to_string(), "admin".to_string()),
    ];
    assert!(approval_from_form(&bad).is_err());
}

#[test]
fn repeated_parameters_are_refused() {
    let pairs = parse_pairs(b"a=1&b=2&a=3&c=x%20y");
    assert_eq!(single(&pairs, "a"), Err(()));
    assert_eq!(single(&pairs, "b"), Ok(Some("2")));
    assert_eq!(single(&pairs, "c"), Ok(Some("x y")));
    assert_eq!(single(&pairs, "d"), Ok(None));
}

#[test]
fn challenge_must_be_an_s256_digest() {
    assert!(valid_challenge(&crate::auth::oauth::challenge_for("v")));
    assert!(!valid_challenge("short"));
    assert!(!valid_challenge(&"a".repeat(42).replace('a', "+")));
    assert!(!valid_challenge(&format!("{}=", "a".repeat(42))));
}
