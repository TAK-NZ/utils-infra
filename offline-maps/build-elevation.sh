#!/usr/bin/env bash
#
# Builds the LINZ elevation (Terrain-RGB) pack for CloudTAK: one PMTiles file for the whole of NZ, zoom 0 to
# MAXZOOM, stored in the map-downloads bucket as pmtiles/linz-elevation-nz.pmtiles. It is the source of
# hillshade and 3D terrain, and is published to the CloudTAK assets bucket with publish-pmtiles.sh like the
# other packs.
#
# The North Island and the South Island boxes are downloaded from the LINZ Basemaps API into temporary mbtiles
# files (generate-regional-mbtiles.py --tileset elevation --strict), merged by merge-mbtiles.py (the Cook
# Strait overlap is stored once), converted by make-pmtiles.sh and deleted. The elevation is never kept as
# mbtiles: nothing in ATAK uses it, and a file in map-downloads would show up in the TAK Team Manager download
# list. When the PMTiles file is already in the bucket nothing is done. A download with even one tile missing
# is not stored: a hole in the elevation shows as a cliff in the hillshade.
#
# There is no pack for the Chatham Islands: LINZ has no elevation there, every tile is the same flat sea tile.
#
# Needs LINZ_API_KEY in the environment, and the aws CLI, python3 and (via make-pmtiles.sh) pmtiles.
# Exit status 1 when the build failed; it prints "FAILED <step>".
#
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUCKET=""
REGION=""
WORKDIR=""
MAXZOOM=12
KEY="pmtiles/linz-elevation-nz.pmtiles"
ISLANDS=(north-island south-island)

usage() {
    cat <<EOF
Usage: $(basename "$0") --bucket NAME [options]
  --bucket NAME        map-downloads bucket receiving $KEY
  --region REGION      AWS region of the bucket (default: the CLI's own)
  --workdir DIR        directory for the temporary mbtiles (default: a temporary directory)
  --max-zoom N         highest zoom to download (default: $MAXZOOM)
  -h, --help           This help
EOF
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --bucket) BUCKET="$2"; shift 2 ;;
        --region) REGION="$2"; shift 2 ;;
        --workdir) WORKDIR="$2"; shift 2 ;;
        --max-zoom) MAXZOOM="$2"; shift 2 ;;
        -h|--help) usage; exit 0 ;;
        *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
    esac
done
[[ -n "$BUCKET" ]] || { echo "--bucket is required" >&2; usage >&2; exit 2; }
[[ "$MAXZOOM" =~ ^[0-9]+$ ]] || { echo "--max-zoom must be a number" >&2; exit 2; }
[[ -n "${LINZ_API_KEY:-}" ]] || { echo "LINZ_API_KEY is not set" >&2; exit 2; }

AWS_REGION_ARGS=()
[[ -z "$REGION" ]] || AWS_REGION_ARGS=(--region "$REGION")

if aws s3api head-object --bucket "$BUCKET" --key "$KEY" "${AWS_REGION_ARGS[@]}" >/dev/null 2>&1; then
    echo "SKIP (already in S3): $KEY"
    exit 0
fi

CLEANUP_WORKDIR=0
if [[ -z "$WORKDIR" ]]; then
    WORKDIR="$(mktemp -d)"
    CLEANUP_WORKDIR=1
fi
mkdir -p "$WORKDIR"
MERGED="$WORKDIR/nz-elevation.mbtiles"
cleanup() {
    for island in "${ISLANDS[@]}"; do rm -f "$WORKDIR/$island-elevation.mbtiles"; done
    rm -f "$MERGED"
    if [[ $CLEANUP_WORKDIR -eq 1 ]]; then rmdir "$WORKDIR" 2>/dev/null || true; fi
}
trap cleanup EXIT

echo "=== Elevation: ${ISLANDS[*]} ($(date -u)) ==="
if ! python3 "$HERE/generate-regional-mbtiles.py" --tileset elevation --regions "${ISLANDS[@]}" --parallel "${#ISLANDS[@]}" \
        --max-zoom "$MAXZOOM" --output-dir "$WORKDIR" --strict; then
    echo "FAILED download"
    exit 1
fi
inputs=()
for island in "${ISLANDS[@]}"; do inputs+=("$WORKDIR/$island-elevation.mbtiles"); done
if ! python3 "$HERE/merge-mbtiles.py" --output "$MERGED" --name "New Zealand" "${inputs[@]}"; then
    echo "FAILED merge"
    exit 1
fi
for file in "${inputs[@]}"; do rm -f "$file"; done
if ! "$HERE/make-pmtiles.sh" --bucket "$BUCKET" "${AWS_REGION_ARGS[@]}" --workdir "$WORKDIR" \
        --mbtiles-file "$MERGED" --pmtiles-key "$KEY" --id nz; then
    echo "FAILED convert or upload"
    exit 1
fi
echo "Elevation pack done"
