# Deploying Book Haven

## Trust model: LAN-only, no authentication

This server has **no authentication of any kind**. Anyone who can reach the
configured port has full read/write access to the catalog and downloaded
books, and can trigger BitTorrent downloads from the host's IP address. It
must stay on a trusted LAN only — do not port-forward it, and do not put it
behind a public reverse proxy. Everyone on the network has full control of
the app.

## Build the image

```bash
docker build -t book-haven .
```

Push it to a registry your TrueNAS Scale box can pull from (Docker Hub, GHCR, a
local registry), e.g.:

```bash
docker tag book-haven registry.example.com/book-haven:latest
docker push registry.example.com/book-haven:latest
```

## Run it locally (optional sanity check)

```bash
docker compose up
```

This builds the image, mounts `./data/{config,db,downloads}` on the host, and
serves the app on `http://localhost:8080`.

## Add it to TrueNAS Scale as a Custom App

In the TrueNAS Scale UI, Apps → Discover Apps → Custom App (the exact wording
varies by TrueNAS version; look for "deploy a custom Docker image"):

- **Image repository**: `registry.example.com/book-haven` (whatever you pushed
  above), tag `latest`.
- **Port**: map container port `8080` to whatever host port you want (e.g.
  `8080:8080`).
- **Storage / Host Path Volumes** — add three, each a host directory mapped to
  a container path:
  - host directory → `/data/config` (settings and app config)
  - host directory → `/data/db` (the book catalog database)
  - host directory → `/data/downloads` (downloaded books)
- **Environment variables**:
  - `PORT=8080`
  - `CONFIG_DIR=/data/config` (settings and app config)
  - `DB_DIR=/data/db` (the book catalog database)
  - `DOWNLOAD_DIR=/data/downloads` (downloaded books)
  - `BROWSE_ROOTS=/data`

Save and deploy. Once the app is running, open `http://<truenas-host>:8080` in
a browser.
