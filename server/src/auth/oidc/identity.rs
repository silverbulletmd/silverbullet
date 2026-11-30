use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedIdentity {
    pub issuer: String,
    pub subject: String,
    pub email: Option<String>,
    pub email_verified: bool,
    pub full_name: Option<String>,
    pub hosted_domain: Option<String>,
    /// The provider's `preferred_username`, which names an enrolled account.
    #[serde(default)]
    pub preferred_username: Option<String>,
    /// The provider's `groups` claim, which enrollment and admin groups check.
    #[serde(default)]
    pub groups: Vec<String>,
}
