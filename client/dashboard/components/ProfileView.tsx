import {
  Alert,
  Button,
  Field,
  Input,
  Loading,
} from "@silverbulletmd/silverbullet/ui";
import type { ComponentChild } from "preact";
import { useEffect, useState } from "preact/hooks";
import { formatApiError, getProfile, setProfile } from "../api.ts";
import { useDashboardExtensions } from "../extensions.ts";
import { SaveConfirmation, useNotification } from "../notifications.tsx";
import type { ProfileInfo } from "../types.ts";
import { ConnectedApps } from "./ConnectedApps.tsx";
import { SectionedPage } from "./SectionedPage.tsx";

function ProfileDetailsSection({
  onUnauthorized,
}: {
  onUnauthorized: () => void;
}) {
  const [profile, setProfileState] = useState<ProfileInfo | undefined>();
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [fullName, setFullName] = useState("");
  const [email, setEmail] = useState("");
  const notify = useNotification("profile");

  async function reload() {
    try {
      const profile = await getProfile();
      setProfileState(profile);
      setFullName(profile.fullName ?? "");
      setEmail(profile.email ?? "");
      setError("");
    } catch (error: any) {
      if (error.unauthorized) onUnauthorized();
      else setError(formatApiError(error));
    } finally {
      setLoaded(true);
    }
  }

  useEffect(() => {
    void reload();
  }, []);

  async function run(action: () => Promise<void>) {
    notify("");
    try {
      await action();
      setError("");
    } catch (error: any) {
      if (error.unauthorized) onUnauthorized();
      else setError(formatApiError(error));
    }
  }

  if (!loaded) return <Loading />;
  if (!profile)
    return <Alert variant="error">{error || "Profile not found"}</Alert>;

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void run(async () => {
          await setProfile(fullName, email);
          notify("Saved.");
        });
      }}
    >
      <SaveConfirmation scope="profile" />
      {error && <Alert variant="error">{error}</Alert>}
      <p class="sb-help-text">
        Used for revision history and collaboration features.
      </p>

      <Field label="Full name">
        <Input
          id="profile-full-name"
          value={fullName}
          onInput={(event) => {
            setFullName(event.currentTarget.value);
          }}
        />
      </Field>
      <Field label="Email">
        <Input
          id="profile-email"
          value={email}
          onInput={(event) => {
            setEmail(event.currentTarget.value);
          }}
        />
      </Field>
      <div class="row">
        <Button type="submit" variant="primary">
          Save
        </Button>
      </div>
    </form>
  );
}

export function ProfileView({
  section,
  onUnauthorized,
}: {
  section: string;
  onUnauthorized: () => void;
}) {
  const extensions = useDashboardExtensions();
  const labels: Record<string, string> = {
    profile: "Profile",
    apps: "Connected apps",
  };
  const panels: Record<string, () => ComponentChild> = {
    profile: () => <ProfileDetailsSection onUnauthorized={onUnauthorized} />,
    apps: () => <ConnectedApps mode="user" onUnauthorized={onUnauthorized} />,
  };
  for (const { key, label, render: Render } of extensions.accountSections ??
    []) {
    labels[key] = label;
    panels[key] = () => <Render onUnauthorized={onUnauthorized} />;
  }
  const active = section in panels ? section : "profile";
  return (
    <SectionedPage
      title="Account"
      path="/profile"
      labels={labels}
      section={active}
      panels={panels}
    />
  );
}
