# LINZ Vector Tiles Auto-Update

## Overview

Automated monthly workflow to download, convert, and upload LINZ topographic vector tiles to S3 buckets for both demo and production environments.

## Schedule

- **Frequency**: Monthly on the 1st at 2 AM UTC
- **Manual Trigger**: Available via workflow_dispatch

## Prerequisites

### GitHub Secrets Required

Add `LINZ_API_KEY` to both demo and production environments:

1. Go to repository Settings → Secrets and variables → Actions
2. Under each environment (demo/production), add:
   - **Name**: `LINZ_API_KEY`
   - **Value**: Your LINZ Data Service API key from https://basemaps.linz.govt.nz/

### Existing Secrets Used

The workflow automatically uses existing secrets:
- `DEMO_AWS_ROLE_ARN` / `PROD_AWS_ROLE_ARN`
- `DEMO_AWS_REGION` / `PROD_AWS_REGION`
- `DEMO_STACK_NAME` / `PROD_STACK_NAME` (from vars)

## What It Does

1. **Downloads** LINZ topographic tiles (3857.mbtiles format)
2. **Converts** to pmtiles format using go-pmtiles
3. **Uploads** to S3:
   - `linz-vector-tiles.pmtiles` → CloudTAK assets bucket (`public/` prefix)
   - `linz-vector-tiles.mbtiles` → BaseInfra artifacts bucket
4. **Restarts the tileserver** so it loads the new file: on the demo job the workflow registers a new task definition with `FORCE_DOWNLOAD=true` on the `tile-downloader` container and forces a new deployment of the `tileserver-gl` service. The init container then replaces the mbtiles file on EFS
5. **Builds offline packs** from the converted archive and uploads them to the CloudTAK assets bucket (`public/` prefix), see [Offline Packs](#offline-packs)

## Offline Packs
After the national archive is uploaded, the workflow cuts it into one PMTiles pack per island and per region and uploads them next to it as `public/linz-vector-<id>.pmtiles`. They appear in CloudTAK as Hosted Tilesets, and an admin can attach them to the LINZ basemap as offline packs.

| Pack ids | Area |
|---|---|
| `north-island`, `south-island` | The two main islands |
| `chatham-islands` | Across the antimeridian from the mainland, so a pack of its own |
| `northland`, `auckland`, `waikato`, `bay-of-plenty`, `gisborne`, `hawkes-bay`, `taranaki`, `manawatu-whanganui`, `wellington`, `nelson-tasman`, `marlborough`, `west-coast`, `canterbury`, `otago`, `southland` | The 15 regional packs, the same boxes as `offline-maps/generate-regional-mbtiles.py` |

- The region table is `scripts/linz-vector-packs/regions.tsv`. Every pack covers zoom 0 to 15.
- Sizes at zoom 15 (as of the Dec 2026 export): North Island 1.4 GB, South Island 1.5 GB, Chatham Islands 5.6 MB, regions 140 MB to 734 MB, about 8.1 GB in total. Each file stays under 2 GiB, which is the largest file the Android app can read back.
- Packs are cut with `pmtiles extract`, which copies whole tiles. The boxes overlap, and a tile in an overlap is identical in both packs.
- The packs go in the assets bucket, not the artifacts bucket: they are not inputs to tileserver-gl.
- Names are flat because the hosted tileset route takes a single path segment.
- Each object carries the user metadata `source-date` (the date of the LINZ export) and `sha256`.
- The script builds and uploads one pack at a time and deletes it afterwards, so the runner needs room for the source archive plus the largest pack.

Run it by hand against a local copy of the archive:
```bash
# Plan every pack and print its size, writing nothing
scripts/linz-vector-packs/build-packs.sh --source linz-vector-tiles.pmtiles --dry-run

# Build two packs into ./packs and keep them
scripts/linz-vector-packs/build-packs.sh --source linz-vector-tiles.pmtiles \
  --only chatham-islands,wellington --out ./packs --keep

# Build and upload every pack (needs AWS credentials for the account)
scripts/linz-vector-packs/build-packs.sh --source linz-vector-tiles.pmtiles \
  --bucket <assets bucket> --source-date 2026-12-01
```

### Raster packs (Topo50, marine charts and elevation)

The LINZ Topo50 raster tiles (one file per region) and the marine charts are built by the annual offline map build in `offline-maps/`, not by this workflow. That build also converts them to PMTiles, and `offline-maps/publish-pmtiles.sh` copies them to the assets bucket as `public/linz-topo-<region>.pmtiles` and `public/linz-marine-nz.pmtiles`. The same build produces the LINZ elevation (Terrain-RGB) pack `public/linz-elevation-nz.pmtiles`, one file for the whole of NZ (zoom 0 to 12). See `offline-maps/README.md`, "Offline packs for CloudTAK" and "Elevation pack".

## Production Safety

- The production job needs the demo job (`needs: update-demo-tiles`) and only runs if `vars.PROD_DEPLOYED == 'true'` (GitHub org/repo variable)
- Its steps are skipped unless `tileserver-gl.enabled` is true for `prod` in `cdk.json` (read with `jq`)
- The prod job does the same upload, tileserver restart and pack build as the demo job

### Setting PROD_DEPLOYED Variable

1. Go to repository Settings → Secrets and variables → Actions → Variables tab
2. Add variable:
   - **Name**: `PROD_DEPLOYED`
   - **Value**: `true` (when production is deployed) or `false` (to skip)
3. This can be set at organization or repository level

## S3 Bucket Discovery

The workflow derives bucket names from the stack name, the region and the account id (it does not read stack outputs). `{stack}` is the `DEMO_STACK_NAME` / `PROD_STACK_NAME` variable in lower case:
- **Assets Bucket**: `tak-{stack}-cloudtak-{region}-{account}-assets`
- **Artifacts Bucket**: `tak-{stack}-baseinfra-{region}-{account}-artifacts`

## Manual Execution

```bash
# Via GitHub UI
Actions → Update LINZ Vector Tiles → Run workflow

# Via GitHub CLI
gh workflow run update-linz-tiles.yml
```

## Monitoring

Check workflow runs at: `.github/workflows/update-linz-tiles.yml` in Actions tab

## File Sizes

- **mbtiles**: ~2-3 GB (full New Zealand topographic data)
- **pmtiles**: Similar size, optimized for cloud-native access
- **Download time**: ~10-15 minutes depending on LINZ service speed
