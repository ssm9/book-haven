# Deploying Book Haven

## Trust model: LAN-only, no authentication

This server has **no authentication of any kind**. Anyone who can reach the
configured port has full read/write access to the catalog and downloaded
books, and can trigger BitTorrent downloads from the host's IP address. It
must stay on a trusted LAN only — do not port-forward it, and do not put it
behind a public reverse proxy. Everyone on the network has full control of
the app.

## Get the image

Every push to `main` builds and publishes the image via GitHub Actions
(`.github/workflows/ci.yml`) to GitHub Container Registry:

```
ghcr.io/<owner>/book-haven:latest
```

For this repo, that's `ghcr.io/ssm9/book-haven:latest` — public, so TrueNAS
can pull it with no registry login. (If you ever make the package private,
TrueNAS needs a registry login to pull it: create a GitHub [personal access
token](https://github.com/settings/tokens) with `read:packages` scope and use
it as the registry password — username: your GitHub username — when TrueNAS
prompts for pull credentials.)

To build locally instead (e.g. to test a change before pushing):

```bash
docker build -t book-haven .
```

## Run it locally (optional sanity check)

```bash
docker compose up
```

This builds the image, mounts `./data/{config,db,downloads}` on the host, and
serves the app on `http://localhost:8080`.

## Add it to TrueNAS Scale

### Option A: docker-compose.truenas.yml

`docker-compose.truenas.yml` in this repo is ready to use as-is — it pulls
`ghcr.io/ssm9/book-haven:latest` (no local build) and maps the three volumes.
Edit its `/mnt/<pool>/book-haven/...` paths to match your actual pool/dataset
name, then:

- **TrueNAS Scale 24.10+ ("Electric Eel") and later**: Apps → Discover Apps →
  Custom App → "Install via YAML" (wording varies by version), paste the
  file's contents in.
- **Older versions / via shell**: SSH in (or use the shell app) and run
  `docker compose -f docker-compose.truenas.yml up -d` from wherever you put
  the file.

### Option B: manual Custom App form

If your TrueNAS version's UI wants fields instead of YAML, Apps → Discover
Apps → Custom App (look for "deploy a custom Docker image"):

- **Image repository**: `ghcr.io/ssm9/book-haven`, tag `latest`.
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
- **Restart policy**: "unless stopped"/"always" if offered.

Save and deploy. Once the app is running, open `http://<truenas-host>:8080` in
a browser.
