# syntax=docker/dockerfile:1
# CI supplies static musl binaries, so multi-arch buildx only assembles layers.
# Published by `.github/workflows/ci.yml` in two variants, both built from here:
#
# - `slim` (the default target): no Chromium, so `/.runtime/*` returns 503.
# - `runtime-api` (the default image): slim plus Chromium's headless shell, so
#   the headless-Chrome runtime API (`/.runtime/{lua,lua_script,objects,logs}`)
#   works. Also published with legacy `-runtime-api` compatibility tags.
#
# The binary changes on every release, so it is always the last layer: an update
# then pulls only the binary, never the packages or Chromium again.
# Alpine is pinned to its multi-arch index digest so the package layers are only
# rebuilt when it is bumped on purpose. To update, replace the digest with the
# one `docker buildx imagetools inspect alpine:<version>` prints as "Digest".

FROM alpine:3.25@sha256:69447917796609cfd4bc55d0e4989e311549510ca3c5ee4eb768e25dce5f78bc AS base

# Remove stock accounts so arbitrary PUID/PGID values cannot collide.
RUN apk add --no-cache git curl bash tini openssh-client \
    && echo "" > /etc/group && echo "root:x:0:0:root:/root:/bin/sh" > /etc/passwd

# SB_FOLDER is deliberately unset: the entrypoint resolves it to /data, or the legacy /space.
# /data is not created here, so Docker does not copy root ownership onto an empty volume mounted there.
ENV SB_HOSTNAME=0.0.0.0 \
    SB_PORT=3000 \
    SB_INSTALL_KIND=docker

EXPOSE 3000
HEALTHCHECK CMD curl --fail "http://localhost:$SB_PORT/.instance" || exit 1

# Drops privileges to PUID/PGID (defaulting to the owner of $SB_FOLDER).
COPY --chmod=755 docker-entrypoint.sh /docker-entrypoint.sh

# Extra args are passed to the server. The data folder can only be set via SB_FOLDER.
ENTRYPOINT ["/sbin/tini", "--", "/docker-entrypoint.sh"]

FROM base AS runtime-api

RUN apk add --no-cache chromium-headless-shell

# Chrome avoids running as root: there it cannot use its sandbox. When the server
# runs as root (the data folder is owned by root, or PUID=0), this starts
# Chrome as an unprivileged `chrome` user, made on first use with an ID no
# other account has, and hands it the profile, which lives under the data
# folder. Otherwise the server's own user starts it. When `chrome` cannot
# reach the profile (a data folder private to root), Chrome runs as root as
# before, with one line in the container log naming the folder.
# Inside Docker's default seccomp profile Chrome still finds no usable sandbox
# and the server falls back to `--no-sandbox` (see docs/Administration/Server/Security.md), but no
# longer as root.
COPY --chmod=755 <<'EOF' /usr/local/bin/chromium-unprivileged
#!/bin/sh
set -e
chrome=/usr/bin/chromium-headless-shell
if [ "$(id -u)" != 0 ]; then
    exec "$chrome" "$@"
fi
profile=
for arg in "$@"; do
    case "$arg" in
        --user-data-dir=*) profile="${arg#--user-data-dir=}" ;;
    esac
done
case "$profile" in
    "" | /*) ;;
    *) profile="$PWD/$profile" ;;
esac
# Anything that stops Chrome running as `chrome` sets this; Chrome then runs
# as root, as it did before, and the server reports it unsandboxed.
problem=
# The user is made here, not in the image, so it never takes an ID that
# PUID/PGID may need: the server only runs as root when nothing else is made.
if ! getent passwd chrome > /dev/null; then
    (
        flock 9
        getent passwd chrome > /dev/null && exit 0
        id=64000
        while grep -q "^[^:]*:[^:]*:$id:" /etc/passwd /etc/group; do id=$((id + 1)); done
        addgroup -g "$id" chrome &&
            adduser -D -H -h /nonexistent -s /sbin/nologin -G chrome -u "$id" chrome
    ) 9> /tmp/.chromium-unprivileged.lock > /dev/null 2>&1 ||
        problem="could not create the chrome user"
fi
if [ -z "$problem" ] && [ -n "$profile" ]; then
    mkdir -p "$profile"
    # `chrome` must be able to pass through every folder above its profile.
    # Data folders made private to root (mode 0700 or 0750) do not allow it;
    # their modes are left alone.
    blocked=$(su -s /bin/sh -c '
        rest="${0#/}" dir=
        while [ -n "$rest" ]; do
            part="${rest%%/*}"
            if [ "$part" = "$rest" ]; then rest=; else rest="${rest#*/}"; fi
            dir="$dir/$part"
            cd "$dir" 2> /dev/null || { echo "$dir"; exit 0; }
        done' -- chrome "$(dirname "$profile")") || blocked="$(dirname "$profile")"
    # Some mounts (CIFS/SMB, NFS with root_squash) refuse chown or ignore
    # it; then `chrome` cannot write its profile, and Chrome runs as root.
    if [ -n "$blocked" ]; then
        problem="the chrome user cannot enter $blocked (it needs o+x there)"
    elif ! chown -R chrome:chrome "$profile" 2> /dev/null; then
        problem="could not give $profile to the chrome user (chown refused)"
    elif ! su -s /bin/sh -c 'probe="$0/.chromium-unprivileged-probe" &&
        : > "$probe" && rm -f "$probe"' -- chrome "$profile" 2> /dev/null; then
        problem="the chrome user cannot write $profile"
    fi
fi
if [ -n "$problem" ]; then
    # The server reads Chrome's stderr only until Chrome is up, so this goes
    # to the container log (tini's stderr), once per container.
    if [ ! -e /tmp/.chromium-unprivileged-warned ]; then
        : > /tmp/.chromium-unprivileged-warned 2> /dev/null || true
        msg="chromium-unprivileged: $problem; starting Chrome as root, without its sandbox"
        { echo "$msg" > /proc/1/fd/2; } 2> /dev/null || echo "$msg" >&2
    fi
    exec "$chrome" "$@"
fi
# busybox su execs without forking, so the server still owns Chrome's PID.
exec su -s /bin/sh -c 'exec "$0" "$@"' -- chrome "$chrome" "$@"
EOF

# The Rust server's Chrome discovery reads CHROMIUM_PATH (see ChromeConfig).
ENV CHROMIUM_PATH=/usr/local/bin/chromium-unprivileged

ARG TARGETARCH
# --chmod sets the mode in the same layer: a later `RUN chmod` would copy the
# whole binary into a second layer.
COPY --chmod=755 silverbullet-${TARGETARCH} /silverbullet

FROM base AS slim

ARG TARGETARCH
COPY --chmod=755 silverbullet-${TARGETARCH} /silverbullet
