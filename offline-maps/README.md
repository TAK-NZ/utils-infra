# Offline map generation

Generates large, downloadable offline map files for NZ:

- `generate-regional-mbtiles.py` — LINZ Topo50 raster tiles (with relief
  shading) per region, mbtiles format. Output → `MapDownloadsBucket`
  (user-facing downloads via TAK Team Manager).
- `generate-marine-mbtiles.py` — LINZ nautical charts, tiered coverage
  (full EEZ at low zoom, coastal/harbour detail at high zoom), mbtiles format.
  Output → `MapDownloadsBucket`.
- `make-pmtiles.sh` — converts each regional and marine mbtiles file to PMTiles
  (`pmtiles/linz-topo-<region>.pmtiles`, `pmtiles/linz-marine-nz.pmtiles` in
  `MapDownloadsBucket`), the format of CloudTAK's offline map packs. The build
  instance runs it after each upload. `publish-pmtiles.sh` then copies them to
  the CloudTAK assets bucket (see "Offline packs for CloudTAK" below).
- `build-elevation.sh` — LINZ elevation (Terrain-RGB) for the whole of NZ as one PMTiles file, zoom 0 to 12, for
  CloudTAK's hillshade and 3D terrain (`pmtiles/linz-elevation-nz.pmtiles`). Run by the build instance after the
  regional step, or by hand. See "Elevation pack" below.
- The NZ OMT vector basemap (`scripts/nz-omt-tileset/`, `nz-omt.mbtiles` +
  `nz-omt-buildings.mbtiles`) — the sideloaded ATAK vector basemap (see
  `docs/ATAK_3D_BUILDINGS.md`, Path A). `nz-omt.mbtiles` (no `--heights`) now
  also carries flat building outlines and housenumbers, not just roads/water/
  labels -- `build.sh` is always invoked with `--addresses` for this variant.
  This used to run monthly on GitHub Actions; it's now step 6 of
  `user-data.sh`, folded into this same annual instance. Output → only
  `MapDownloadsBucket` under `vector/` (user-facing download, same as the
  regional/marine files) -- **not** `AppImagesBucket`/artifacts. That bucket
  is reserved for raw source files (`linz-vector-tiles.mbtiles` as fetched
  from LINZ, `nz-building-heights.pmtiles`); neither built variant is a raw
  source file, and nothing reads them from there -- tileserver-gl's
  tile-downloader only fetches what's listed in `cdk.json`'s `mbtilesMulti`,
  and the streamed `/data/*` delivery path that once served them from
  artifacts was removed (see "Delivery status" at the top of
  `docs/ATAK_3D_BUILDINGS.md`). See "Where the refresh runs now" in that same
  doc for the reasoning and disk-space history behind the move to this
  instance.

All three are built manually, roughly once a year, and all three end up
available for download via the TAK Team Manager portal (users grab the
mbtiles for their region/area of interest, or the national vector basemap,
and sideload it into ATAK). The vector basemap additionally lands in the
artifacts bucket because that's what the live `tileserver-gl` service reads
from — it rides along on the same instance because it needs the same LINZ
API key and has no meaningful reason to be a separate build mechanism.

## Why this doesn't run in GitHub Actions

A full run (16 regions + marine charts, at the zoom ranges these scripts
default to) takes multiple days. GitHub Actions hosted runners have a hard
6-hour job timeout — not a disk-space problem to work around like
`update-linz-tiles.yml` does, a hard ceiling with no override. So this runs on
a manually-launched, self-terminating EC2 instance instead.

## Prerequisite: base-infra must be deployed with the map-downloads resources

This depends on CDK resources added to `base-infra` alongside this folder:
a dedicated `MapDownloadsBucket` (kept separate from the `AppImagesBucket`
build-staging bucket — see `base-infra/lib/constructs/services.ts`,
`createMapDownloadsBucket`), an EC2 instance role/profile scoped to exactly
what the build needs (`createMapBuildInstanceRole`), an SNS topic for
progress/completion notifications, and an IAM role for the stale-instance
safety net.

Deploy or update `base-infra` first:

```bash
cd base-infra
npx cdk deploy --context envType=dev-test   # or prod
```

`launch-build-instance.sh` resolves everything it needs from that stack's
CloudFormation exports at launch time — nothing is hardcoded.

## Running a build

```bash
cd offline-maps
./launch-build-instance.sh --base-stack TAK-Demo-BaseInfra --region us-west-2
```

This:

1. Resolves the map-downloads bucket, instance profile, SNS topic, and
   scheduler role from `base-infra`'s CloudFormation exports
2. Packages `offline-maps/` and `scripts/nz-omt-tileset/` from **your local
   working tree** into a tarball and uploads it to
   `s3://<ArtifactsBucket>/offline-maps-bundles/` -- the instance runs this
   exact bundle, not a `git clone` of whatever's pushed to GitHub. This is
   deliberate: the instance previously cloned from `origin`, which failed the
   first real run because this code wasn't pushed yet. A local bundle can't
   go stale like that and doesn't depend on GitHub being reachable for a
   multi-day build. **Commit and push your changes anyway if you want the
   history preserved** -- the bundle is just what actually runs.
3. Resolves the latest Amazon Linux 2023 AMI
4. Launches a `t4g.large` (Graviton/arm64) instance (no inbound ports, no SSH
   key — reached only via SSM Session Manager) with a 100GB gp3 root volume
5. Creates a one-time EventBridge Scheduler safety net that force-terminates
   the instance after 10 days if it's still running (see "Safety net" below)
6. The instance's user-data (`user-data.sh`) does the actual work: fetches
   and extracts the bundle, fetches the LINZ API key from the same S3 config
   object `terrain-proxy` already reads, runs both generator scripts (output
   → map-downloads bucket), then builds the NZ OMT vector basemap (output →
   map-downloads bucket only), and self-terminates

Use `--dry-run` first to see the resolved command and rendered user-data
without launching anything:

```bash
./launch-build-instance.sh --base-stack TAK-Demo-BaseInfra --region us-west-2 --dry-run
```

Run `./launch-build-instance.sh --help` for all options (instance type,
volume size, max runtime, AMI override).

### Sizing the EBS volume

The default (`--volume-size 100`) is a starting point, not a measured value.
Before trusting it for a full national run, measure actual peak disk usage
locally for one region:

```bash
python3 generate-regional-mbtiles.py --region auckland --output-dir /tmp/test
du -sh /tmp/test
```

Scale from there — outputs are uploaded and deleted immediately after each
region completes (see `user-data.sh`), so the volume only ever needs headroom
for the *largest single* region/marine-chart output plus some margin, not the
sum of everything.

## Monitoring a running build

```bash
aws ssm start-session --target <instance-id> --region us-west-2
# then, on the instance:
tail -f /var/log/cloud-init-output.log
```

Output is also streamed to CloudWatch Logs, log group `/offline-maps/build`,
log stream named after the instance ID — so progress is visible even after the
instance terminates.

### Notifications

The instance publishes to the `MapBuildNotifications` SNS topic on every
region/chart upload, and once more on final completion or failure. Nobody is
subscribed by default — subscribe once:

```bash
aws sns subscribe \
  --topic-arn <MapBuildNotificationsTopicArn from base-infra output> \
  --protocol email --notification-endpoint you@example.com \
  --region us-west-2
```

## Re-running after a partial failure

Both the launch script and `user-data.sh` are designed around resuming, not
restarting from scratch:

- **Regional builds**: each region's output is checked against S3
  (`head-object`) before that region is (re-)built. Just re-run
  `launch-build-instance.sh` the same way — completed regions are skipped
  automatically, only the regions that failed or never ran get rebuilt.
- **Marine charts**: `generate-marine-mbtiles.py` produces one national file
  with no internal per-region checkpointing. If it fails partway through, a
  re-run restarts that file from scratch — there's no cheaper way to resume it
  with the script's current design. Regional builds are unaffected by a
  marine-charts failure (or vice versa); they run in fully independent steps.
- **NZ OMT vector basemap**: no resume/skip check at all (unlike the other two
  steps) — it always rebuilds both variants. This is deliberate: the build
  takes roughly 83 minutes total, not multiple days, so re-running it in full
  on any retry is cheap enough that skip-logic would add complexity for no
  real benefit.

## Offline packs for CloudTAK

CloudTAK's offline map packs are PMTiles files in its assets bucket. Each
regional and marine mbtiles file is converted (`pmtiles convert`, then
`pmtiles verify`) right after it is uploaded, and the result is stored in
`MapDownloadsBucket` under `pmtiles/`, not next to the mbtiles files, so TAK
Team Manager's download list for ATAK users stays as it is. The names put the
map type first and the region second, like the vector packs
(`linz-vector-<id>`): `linz-topo-<region-key>.pmtiles` and
`linz-marine-nz.pmtiles`. `make-pmtiles.sh` skips a file that already exists, so
a resumed or repeated run does not convert anything twice. It also converts
mbtiles files from an earlier run: start a build with nothing skipped and the
existing mbtiles files are only converted, not rebuilt.

Every PMTiles object carries the user metadata `source-date` (the date of the
mbtiles file), `sha256` and `pack-id`.

The build role has no access to the assets bucket, because that bucket belongs
to the CloudTAK stack. After the build, publish the files once per environment
with credentials for that account:

```bash
# Plan: list what would be copied, change nothing
./publish-pmtiles.sh --from-bucket <MapDownloadsBucket> --bucket <CloudTAK assets bucket> --dry-run
# Copy to s3://<assets bucket>/public/ (they then appear as Hosted Tilesets)
./publish-pmtiles.sh --from-bucket <MapDownloadsBucket> --bucket <CloudTAK assets bucket>
```

Each file is checked against the sha256 on the source object before it is
uploaded, and a file already published with the same sha256 is skipped. The
last step is in CloudTAK: an admin attaches the tilesets to the matching basemap
as offline packs.

Sizes (Dec 2026 build): the 16 regional files are 7 MB to 646 MB, 4.3 GiB in
total (about 5% smaller than the mbtiles files), and the marine file is 414 MB
(29% smaller). PMTiles stores identical tiles once.

### Elevation pack
`build-elevation.sh` downloads the LINZ elevation tiles (`/v1/tiles/elevation/WebMercatorQuad/{z}/{x}/{y}.png?pipeline=terrain-rgb`,
Terrain-RGB, `mapbox` encoding, the same tiles CloudTAK's elevation basemap uses online) for the North Island and the
South Island boxes with `generate-regional-mbtiles.py --tileset elevation --strict`, merges them with `merge-mbtiles.py`
(the Cook Strait overlap is stored once), converts the result with `make-pmtiles.sh` and stores
`pmtiles/linz-elevation-nz.pmtiles`. The elevation is never kept as mbtiles: nothing in ATAK uses it, and a file in
`regional/` would appear in the TAK Team Manager download list.
- **One file for the whole of NZ.** Every offline basemap uses the same elevation, and at zoom 12 it is small enough
  (see below) that one tap beats pairing each topo region with an elevation region. It is under the 2 GiB the Android app can
  read back.
- **Size and time** (measured, Dec 2026): 24,349 tiles, 690 MB, about 26 minutes with the two islands downloading at once
  (about 15 tiles a second). Terrain-RGB PNG hardly compresses, but ocean and other repeated tiles are stored once.
- **Zoom 0 to 12.** That is about 29 m a pixel in NZ, and MapLibre overzooms beyond it. The source data is 8 m, and the LINZ
  tiles stop adding detail near zoom 13. Zoom 13 would be about four times the size.
- **A build with a missing tile is not stored** (`--strict`): a hole in the elevation shows as a cliff in the hillshade.
  Tiles are asked for again up to three times first. The step prints `FAILED <step>` and is reported as failed; run the
  build again.
- **No Chatham Islands.** LINZ has no elevation there (every tile is the same flat tile), so they are not in the file.
- By hand: `LINZ_API_KEY=<key> ./build-elevation.sh --bucket <MapDownloadsBucket>`. Skip it in a build with
  `launch-build-instance.sh --skip-elevation`.
- `publish-pmtiles.sh` copies the elevation pack to the assets bucket with the others. In CloudTAK it appears as a Hosted
  Tileset; attaching it to the elevation basemap needs terrain packs to be supported there, which they are not yet.
## Safety net: stale instance protection

If `user-data.sh` crashes before reaching its own `shutdown -h now`, the
instance would otherwise run (and bill) indefinitely with nobody watching a
multi-day job. `launch-build-instance.sh` creates a one-time EventBridge
Scheduler schedule at launch that force-terminates that specific instance ID
after `--max-runtime-days` (default: 10). If the build finishes normally
before then, the schedule still fires later but harmlessly no-ops against an
already-terminated instance ID (EC2 instance IDs are never reused), and
EventBridge Scheduler deletes the schedule resource itself after that one
firing.

## Cost

Real on-demand pricing, `t4g.large` (Graviton/arm64, current generation) in
`us-west-2` (checked via `aws pricing get-products`, not estimated):
**$0.0672/hour** — about 19% cheaper than the equivalent x86 `t3.large`
($0.0832/hour) at the identical 2 vCPU / 8GB spec, with nothing in this
workload requiring x86 (the Python scripts and tippecanoe, built from source,
are both architecture-portable). A rough 5-day run:

| Item | Cost |
|---|---|
| Compute (5 days) | ~$8.06 |
| EBS gp3, 100GB, 5 days | ~$1.33 |
| **Total per run** | **~$9.40** |

At roughly once a year, this is trivial — not worth trading for Spot pricing
given the risk of a mid-build interruption with no sophisticated
checkpoint/resume logic beyond the per-region granularity described above.

## Output layout in S3

```
s3://<MapDownloadsBucket>/
  regional/{region-key}-topo.mbtiles   # one per region, 16 files
  marine/nz-marine-charts.mbtiles      # one national file
  pmtiles/linz-topo-{region-key}.pmtiles  # PMTiles copy of each regional file
  pmtiles/linz-marine-nz.pmtiles          # PMTiles copy of the marine file
  pmtiles/linz-elevation-nz.pmtiles       # LINZ elevation (Terrain-RGB), zoom 0-12, the whole of NZ
  vector/nz-omt.mbtiles                # vector basemap, flat building outlines + housenumbers
  vector/nz-omt-buildings.mbtiles      # vector basemap, 3D (extruded) buildings
```

`region-key` matches the keys in `REGIONS` in `generate-regional-mbtiles.py`
(e.g. `auckland`, `wellington`, `chatham-islands`). The whole-island
superset regions (`north-island`, `south-island`) are deliberately **not**
built by this pipeline — they geographically overlap almost every smaller
region and would roughly double download time/storage for no benefit given
the per-region downloads already cover the same ground.

All four file types (regional, marine, and the two vector basemap variants)
go to `MapDownloadsBucket` only (see `user-data.sh` step 6). TAK Team Manager
reads from there to mint presigned download URLs for authenticated users.
**The two vector basemap files are not uploaded to `AppImagesBucket`** —
that bucket holds only raw source files (`linz-vector-tiles.mbtiles` as
fetched from LINZ, `nz-building-heights.pmtiles`) that `tileserver-gl`'s
EFS-mounted `tile-downloader` init container reads directly, per
`cdk.json`'s `mbtilesMulti` list. Neither built `nz-omt*.mbtiles` variant is
in that list, and the streamed `/data/*` path that once served them from
there was removed — see the "Delivery status" banner at the top of
`docs/ATAK_3D_BUILDINGS.md`. There is deliberately no tileserver-gl reload
step in this pipeline for the same reason.

Also in `AppImagesBucket`, under `offline-maps-bundles/` — the code bundles
`launch-build-instance.sh` uploads at each launch (see "Running a build"
above). These aren't automatically cleaned up. Once a build has completed
(or you're confident an old one is no longer needed), delete them manually:

```bash
aws s3 rm "s3://<ArtifactsBucket>/offline-maps-bundles/" --recursive
```
