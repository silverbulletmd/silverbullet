---
tags: getting-started
references:
- Dockerfile
- Dockerfile.publish
- docker-entrypoint.sh
---
Running SilverBullet in a container is a convenient and secure way to install it either locally or on a server you control. The image published below is an OCI-compatible container image, so it can be run with Docker or with another OCI-compatible container runtime such as Podman. The examples on this page use Docker, but the same image, port, and volume settings apply to other runtimes.

Conveniently, SilverBullet is published as a [docker image on GHCR](https://github.com/silverbulletmd/silverbullet/pkgs/container/silverbullet). The image supports a few architectures:

* 64-bit Intel
* 64-bit ARM (e.g. for Raspberry Pis and Apple Silicon macs)
* 32-bit ARM (ARMv7, e.g. for older Raspberry Pis running 32-bit Linux)

# Release channels
Every release version of SilverBullet is tagged with its version number, but there are two release channels you can use:

* `:latest` always points to the latest _release_.
* `:edge` always points to the latest _edge build_ (the last commit to `main`).

The default image includes Chromium and enables the [[Integrations/Runtime API]]. For the smaller image without Chromium, use `:edge-slim` instead of `:edge` or legacy `:v2`, `:latest-slim` instead of `:latest`, or append `-slim` to a version such as `:2.11.0-slim`.

To publish a folder as a read-only website, use the `publish` image: `:publish` (the same as `:latest-publish`), `:edge-publish`, or a version with `-publish` appended, such as `:2.12.1-publish`. See [[#Publishing a website]].

# Container
* The container binds to port `3000`, so be sure to port-map that, e.g. via `-p 3000:3000` (note: the first `3000` is the external port)
* The container uses whatever is volume-mapped to `/data` as the data root folder. You can connect a docker volume, or a host folder to this, e.g. `-v /home/myuser/silverbullet:/data`
* SilverBullet will detect the UNIX owner (UID and GID) of the folder mapped into `/data` and run the server process with the same UID and GID so that permissions will just magically work. If you’d like to override this UID, set the `PUID` and `PGID` environment variables (see [[Administration/Server/Configuration]] for details).
* The Docker image is based on [Alpine](https://alpinelinux.org/). To add packages, build your own image on top of it, for example `FROM zefhemel/silverbullet` followed by `RUN apk add --no-cache <package>`.

> **note** Note
> The same docker images are both available from [GHCR](https://github.com/silverbulletmd/silverbullet/pkgs/container/silverbullet) and [Docker Hub](https://hub.docker.com/r/zefhemel/silverbullet), use whichever you prefer.

## Versions
To check the version you’re running, use the ${widgets.commandButton("Client: Version")} command. Note that after an upgrade you may have to reload your (browser) client **twice**, to fully activate the new version.

# Docker Compose
[Docker compose](https://docs.docker.com/compose/) is a simple tool to manage running of multiple containers on a server you control, it is distributed with (modern) versions of docker. It is the recommended way to manage SilverBullet.

Below is a basic `compose.yml` that runs SilverBullet, check [[Administration/Server/Configuration]] for additional configuration options.

Instructions:
* This volume uses the `./data` directory (will be auto-created if it doesn’t already exist) in the same directory as the `compose.yml` file as the place where SB will keep its data. 
```yaml
services:
  silverbullet:
    image: ghcr.io/silverbulletmd/silverbullet:latest
    restart: unless-stopped
    volumes:
      - ./data:/data
    ports:
      - 3000:3000
```

Boot this up via:

```shell
docker compose up -d
```

And watch for logs with:

```shell
docker compose logs -f
```

## Upgrading
To upgrade, change the specific version you point to in your `compose.yml` file (not necessary when using `:latest`, `:edge`, or the legacy `:v2`) and then:

```shell
docker compose pull
docker compose stop
docker compose up -d
```

# Plain Docker
If you don’t want to use docker compose, you can run SilverBullet “raw” as follows:

```shell
# Create a local folder "data" to keep files in
mkdir -p data
# Run the docker container in the background
docker run -d --restart unless-stopped \
  --name silverbullet \
  -p 3000:3000 \
  -v ./data:/data \
  ghcr.io/silverbulletmd/silverbullet:latest
```

There you go!

## Upgrades
To upgrade your version of SilverBullet, first pull the new image:

```shell
docker pull ghcr.io/silverbulletmd/silverbullet:latest
# Then stop the current container
docker stop silverbullet
# Remove the existing container
docker rm silverbullet
```

Then start the container again as before.

# Publishing a website
The `publish` image runs [[Publishing#Publish a folder as a website|silverbullet publish]] instead of a normal server. It serves whatever is in `/site` as a public, read-only website, without accounts:

```shell
docker run -d --restart unless-stopped \
  --name docs \
  -p 3000:3000 \
  -v ./docs:/site:ro \
  ghcr.io/silverbulletmd/silverbullet:publish
```

It works differently from the default image:
* Content goes in `/site`, not `/data`, and there is no setup wizard or [[Dashboard]].
* It runs as user and group `65534`, and `PUID` and `PGID` don’t apply. The files in `/site` must be readable by that user, which world-readable files already are.
* It writes nothing, so a read-only mount and `docker run --read-only` both work.

To bake the pages into your own image instead, and for the settings, see [[Publishing#Publish a folder as a website]].

# Next
After your container is running, head over to `http://localhost:3000` (or whatever port you have configured) to setup your server.
