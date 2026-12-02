SilverBullet Server supports SSO via OpenID Connect (OIDC). Administrators provision accounts individually and assign them to spaces. Local username/password accounts remain available alongside SSO accounts.

## Connect a provider
1. Sign in as a local administrator and open **Settings → Authentication** in the Dashboard.
2. Choose Google Workspace, Microsoft Entra ID or OpenID Connect.
3. The central login origin comes from **Settings → Server** when a primary URL is configured.
4. Copy the displayed callback URL into the provider’s client configuration. The path is `/.auth/central/oidc/callback`. Each space does not need a separate provider callback.
5. Enter the issuer URL, client ID and client secret. Save and test sign-in, then finish provider sign-in in the test window.
6. Review the returned identity and enable SSO. The test does not create an account or replace your administrator session. Changing a draft requires another successful test before activation.

An enabled SSO administrator can be the sole administrator: you can delete, demote or disable the initial local administrator after provisioning an SSO administrator. SilverBullet prevents deleting, demoting or disabling the last enabled administrator, regardless of login method. Keeping a working local administrator for recovery is optional. Client secrets are stored in the data folder’s `authentication.json`. Protect and back up this file together with `users.json` and the server’s authentication state.

### Google Workspace
Create a **Web application** OAuth client in Google Cloud, configure its consent audience for your organization, and register the exact callback shown by SilverBullet. Enter your Workspace domain in the wizard. SilverBullet checks the signed `hd` organization claim and requires a verified email, an email suffix alone is not proof of Workspace membership. See [Google’s OpenID Connect documentation](https://developers.google.com/identity/openid-connect/openid-connect).

### Microsoft Entra ID
Register a single-tenant application in the Microsoft Entra admin center, add the callback shown by SilverBullet as a **Web** redirect URI, and create a client secret. Enter the application’s **Directory (tenant) ID** in the wizard; SilverBullet derives the issuer URL `https://login.microsoftonline.com/<TENANT_ID>/v2.0` from it. Use the **Application (client) ID** and the secret’s value as the client credentials. Under **Token configuration**, add the `email` and `xms_edov` optional claims to the ID token. Entra does not send the standard `email_verified` claim, so SilverBullet instead requires the ID token to carry the `email` claim with `xms_edov` (email domain owner verified) set to `true`. See [Microsoft’s OpenID Connect documentation](https://learn.microsoft.com/en-us/entra/identity-platform/v2-protocols-oidc).

### OpenID Connect providers
Create a confidential OIDC client, register the displayed callback and enable Authorization Code with PKCE. Use the provider’s issuer URL and client credentials. The provider must supply a stable subject and a verified email, using the `openid`, `email` and `profile` scopes.

SilverBullet’s provider integration tests use [Pocket ID](https://pocket-id.org/docs/), but the same generic configuration is intended for standards-compliant providers such as [Authentik](https://docs.goauthentik.io/add-secure-apps/providers/oauth2/), [Authelia](https://www.authelia.com/integration/openid-connect/introduction/), [Keycloak](https://www.keycloak.org/securing-apps/oidc-layers), and [ZITADEL](https://zitadel.com/docs/guides/integrate/login/oidc). Provider defaults vary, so verify the required scopes, PKCE support, client authentication method, and `email_verified` claim with the sign-in test before enabling SSO. ID tokens with additional audiences (such as a ZITADEL project ID) are accepted when their `azp` claim equals the client ID. The user’s email must be verified at the provider.

The server must reach the issuer’s discovery, authorization metadata, token and key endpoints. A provider using a private certificate authority is trusted when that authority is in the operating system’s trust store or in `SB_CA_CERTS` (see [[Administration/Server/Configuration#Certificates]]). `SB_OIDC_CA_FILE` still works, and adds a certificate for provider connections only.

## Add users
Open **Users → Add user**, choose SSO, enter the expected email, and review the suggested username. Assign the user to the required spaces. Successful first sign-in binds the account to the provider’s issuer and subject. Later sign-ins use that binding, so a provider email change does not silently move the account to someone else.

SSO does not automatically enroll unknown users or attach an identity to a local account with the same email. Users without space membership cannot access private spaces. Disable a user to revoke their access. Replacing the provider requires explicit review and may require reprovisioning SSO accounts.
