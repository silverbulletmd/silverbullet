import { Alert, Button, Icon, Select } from "@silverbulletmd/silverbullet/ui";
import { useMemo, useRef } from "preact/hooks";
import { listSpaceFolders } from "../api.ts";
import {
  FolderInput,
  type FolderLookup,
  type FolderStatus,
} from "../FolderInput.tsx";
import { InlineError } from "../space_fields.tsx";
import type { MountConfig, SpaceBinding } from "../types.ts";

/** `" /Shared/Notes// "` → `"Shared/Notes/"`, the form the server stores; empty stays empty. */
export function normalizeMountFolder(folder: string): string {
  const trimmed = folder.trim().replace(/^\/+/, "").replace(/\/+$/, "");
  return trimmed ? `${trimmed}/` : "";
}

/**
 * Mounts as saved. Rows keep the folder as typed, so dirty tracking compares
 * the normalized form: typing `Shared` over a saved `Shared/` changes nothing.
 */
export const mountConfigs = (mounts: MountConfig[]): MountConfig[] =>
  mounts.map((m) => ({
    source: m.source,
    folder: normalizeMountFolder(m.folder),
  }));

const underLibrary = (folder: string) => folder.startsWith("Library/");

/** Answers by source and path; a failed lookup isn't kept, and means no suggestions. */
type FolderCache = Map<string, FolderStatus>;

function sourceFolderLookup(cache: FolderCache, source: string): FolderLookup {
  return async (path) => {
    const key = `${source}\n${path}`;
    const known = cache.get(key);
    if (known) return known;
    try {
      const answer = await listSpaceFolders(source, path);
      cache.set(key, answer);
      return answer;
    } catch {
      return null;
    }
  };
}

function MountRow({
  mount,
  index,
  sources,
  errors,
  folders,
  onChange,
  onRemove,
}: {
  mount: MountConfig;
  index: number;
  sources: SpaceBinding[];
  folders: FolderCache;
  errors?: Record<string, string>;
  onChange(mount: MountConfig): void;
  onRemove(): void;
}) {
  const known = sources.some((s) => s.id === mount.source);
  const sourceName =
    sources.find((s) => s.id === mount.source)?.name ?? mount.source;
  const folder = normalizeMountFolder(mount.folder).replace(/\/$/, "");
  // Screen readers hear which mount a control acts on.
  const removeLabel = folder
    ? `Remove mount of ${folder} from ${sourceName}`
    : `Remove mount from ${sourceName}`;
  const lookup = useMemo(
    () => sourceFolderLookup(folders, mount.source),
    [folders, mount.source],
  );
  const sourceErrorId = `mount-${index}-source-error`;
  const folderErrorId = `mount-${index}-folder-error`;
  return (
    <tr>
      <td>
        <Select
          aria-label={
            folder
              ? `Space mounted at ${folder}`
              : `Space for mount ${index + 1}`
          }
          aria-invalid={!!errors?.source}
          aria-describedby={errors?.source ? sourceErrorId : undefined}
          value={mount.source}
          onChange={(e) =>
            onChange({ ...mount, source: e.currentTarget.value })
          }
        >
          {!known && <option value={mount.source}>{mount.source}</option>}
          {sources.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </Select>
        <InlineError id={sourceErrorId} message={errors?.source} />
      </td>
      <td>
        <FolderInput
          ariaLabel={`Folder mounted from ${sourceName}`}
          ariaInvalid={!!errors?.folder}
          ariaDescribedBy={errors?.folder ? folderErrorId : undefined}
          value={mount.folder}
          placeholder="Shared/"
          lookup={lookup}
          // The server refuses a new mount of a missing folder; this says so
          // before saving.
          describeStatus={(status) =>
            status.status === "exists" ? null : (
              <span class="sb-dashboard-error">
                doesn't exist in {sourceName}
              </span>
            )
          }
          onChange={(folder) => onChange({ ...mount, folder })}
        />
        <InlineError id={folderErrorId} message={errors?.folder} />
      </td>
      <td>
        <Button
          type="button"
          variant="icon"
          aria-label={removeLabel}
          title={removeLabel}
          onClick={onRemove}
        >
          <Icon name="trash-2" size={16} />
        </Button>
      </td>
    </tr>
  );
}

/** Edits the folders of other spaces mounted into `hostId`. */
export function MountsSection({
  hostId,
  value,
  onChange,
  spaces,
  publicHost,
  clashes,
  rowErrors = {},
}: {
  hostId?: string;
  value: MountConfig[];
  onChange(value: MountConfig[]): void;
  spaces: SpaceBinding[];
  publicHost: boolean;
  /** Host files hidden under a mounted folder (derived by the server). */
  clashes: string[];
  /** Field errors from the last save, by row index and field. */
  rowErrors?: Record<number, Record<string, string>>;
}) {
  const sources = spaces.filter((s) => s.id !== hostId);
  const folders = useRef<FolderCache>(new Map()).current;
  const replace = (index: number, mount: MountConfig) =>
    onChange(value.map((m, i) => (i === index ? mount : m)));
  const libraryMount = value.some((m) =>
    underLibrary(normalizeMountFolder(m.folder)),
  );
  return (
    <div>
      <p class="sb-help-text">Mounts allow you to mount specific folders from other spaces into this one. Useful for sharing content between spaces.</p>
      {value.length > 0 && (
        <table class="sb-user-table sb-table-popovers" aria-label="Mounts">
          <thead>
            <tr>
              <th>Space</th>
              <th>Folder</th>
              {/* Actions column; the header stays empty. */}
              <th></th>
            </tr>
          </thead>
          <tbody>
            {value.map((mount, index) => (
              <MountRow
                // Rows have no identity beyond their position.
                key={index}
                mount={mount}
                index={index}
                sources={sources}
                errors={rowErrors[index]}
                folders={folders}
                onChange={(next) => replace(index, next)}
                onRemove={() => onChange(value.filter((_, i) => i !== index))}
              />
            ))}
          </tbody>
        </table>
      )}
      <div class="row">
        <Button
          type="button"
          disabled={sources.length === 0}
          onClick={() =>
            onChange([...value, { source: sources[0].id, folder: "" }])
          }
        >
          Add mount
        </Button>
      </div>
      {libraryMount && (
        <Alert variant="warning">
          Everything under a mounted Library/ folder, Space Lua included, runs
          in this space.
        </Alert>
      )}
      {publicHost && value.length > 0 && (
        <Alert variant="warning">
          Mounted pages become public through this space.
        </Alert>
      )}
      {clashes.length > 0 && (
        <Alert variant="warning">
          Hidden by a mounted folder — move these out of it in this space:
          <ul>
            {clashes.map((path) => (
              <li key={path}>{path}</li>
            ))}
          </ul>
        </Alert>
      )}
    </div>
  );
}
