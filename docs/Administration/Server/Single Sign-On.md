SilverBullet Server supports SSO via OpenID Connect (OIDC). Administrators provision accounts individually and assign them to spaces. Local username/password accounts remain available alongside SSO accounts.

## Connect a provider
1. Sign in as a local administrator and open **Settings → Authentication** in the Dashboard.
2. Choose Google Workspace or OpenID Connect.
3. The central login origin comes from **Settings → Server** when a primary URL is configured.
4. Copy the displayed callback URL into the provider’s client configuration. The path is `/.auth/central/oidc/callback`. Each space does not need a separate provider callback.
5. Enter the issuer URL, client ID and client secret. Save and test sign-in, then finish provider sign-in in the test window.
6. Review the returned identity and enable SSO. The test does not create an account or replace your administrator session. Changing a draft requires another successful test before activation.

An enabled SSO administrator can be the sole administrator: you can delete, demote or disable the initial local administrator after provisioning an SSO administrator. SilverBullet prevents deleting, demoting or disabling the last enabled administrator, regardless of login method. Keeping a working local administrator for recovery is optional. Client secrets are stored in the data folder’s `authentication.json`. Protect and back up this file together with `users.json` and the server’s authentication state.

### Google Workspace
Create a **Web application** OAuth client in Google Cloud, configure its consent audience for your organization, and register the exact callback shown by SilverBullet. Enter your Workspace domain in the wizard. SilverBullet checks the signed `hd` organization claim and requires a verified email, an email suffix alone is not proof of Workspace membership. See [Google’s OpenID Connect documentation](https://developers.google.com/identity/openid-connect/openid-connect).

### OpenID Connect providers
Create an OIDC client, register the displayed callback and enable Authorization Code with PKCE. Use the provider’s issuer URL and client credentials. A confidential client has a client secret; leave the secret empty for a public client, which PKCE alone protects. The provider must supply a stable subject and a verified email, using the `openid`, `email` and `profile` scopes.

SilverBullet’s provider integration tests use [Pocket ID](https://pocket-id.org/docs/), but the same generic configuration is intended for standards-compliant providers such as [Authentik](https://docs.goauthentik.io/add-secure-apps/providers/oauth2/), [Authelia](https://www.authelia.com/integration/openid-connect/introduction/), [Keycloak](https://www.keycloak.org/securing-apps/oidc-layers), and [ZITADEL](https://zitadel.com/docs/guides/integrate/login/oidc). Provider defaults vary, so verify the required scopes, PKCE support, client authentication method, and `email_verified` claim with the sign-in test before enabling SSO. ID tokens with additional audiences (such as a ZITADEL project ID) are accepted when their `azp` claim equals the client ID. The user’s email must be verified at the provider.

The server must reach the issuer’s discovery, authorization metadata, token and key endpoints. A provider using a private certificate authority is trusted when that authority is in the operating system’s trust store or in `SB_CA_CERTS` (see [[Administration/Server/Configuration#Certificates]]). `SB_OIDC_CA_FILE` still works, and adds a certificate for provider connections only.

## Add users
Open **Users → Add user**, choose SSO, enter the expected email, and review the suggested username. Assign the user to the required spaces. Successful first sign-in binds the account to the provider’s issuer and subject. Later sign-ins use that binding, so a provider email change does not silently move the account to someone else.

SSO does not attach an identity to a local account with the same email. Users without space membership cannot access private spaces. Disable a user to revoke their access. Replacing the provider requires explicit review and may require reprovisioning SSO accounts.

## Enroll users from provider groups
Instead of adding each user, you can let the provider’s groups decide who gets an account. Set `SB_OIDC_ENROLL_GROUPS` to a comma-separated list of group names, as the provider sends them in the `groups` claim. When someone in one of these groups signs in for the first time and no account matches them, SilverBullet creates an SSO account named after their `preferred_username`, binds it to their issuer and subject, and gives them a private space at `/<username>`. Accounts you added by hand still match first. If the username is taken, the sign-in is refused rather than linked to the existing account.

Set `SB_OIDC_ADMIN_GROUPS` to make members of those groups administrators. It is checked at every sign-in, for every SSO account, so removing someone from the group at the provider removes their administrator rights at their next sign-in.

## Configure the provider from the environment
For servers deployed without the Dashboard, set `SB_OIDC_ISSUER`, `SB_OIDC_CLIENT_ID` and `SB_OIDC_CENTRAL_ORIGIN`, and optionally `SB_OIDC_CLIENT_SECRET` and `SB_OIDC_BUTTON_LABEL`. The server makes this the active provider at every start, so changes made in the Dashboard last until the next restart. A provider with the same issuer keeps its ID, so existing SSO accounts stay bound to it.
