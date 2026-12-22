#!/usr/bin/env bash
#
# Builds the LINZ elevation (Terrain-RGB) packs for CloudTAK: one PMTiles file per region, zoom 0 to
# MAXZOOM, stored in the map-downloads bucket as pmtiles/linz-elevation-<region>.pmtiles. They are the
# source of hillshade and 3D terrain, and are published to the CloudTAK assets bucket with
# publish-pmtiles.sh like the other packs.
#
# Each region is downloaded from the LINZ Basemaps API into a temporary mbtiles file
# (generate-regional-mbtiles.py --tileset elevation --strict), converted by make-pmtiles.sh and deleted.
# The elevation is never kept as mbtiles: nothing in ATAK uses it, and a regional file in
# map-downloads would show up in the TAK Team Manager download list. A region whose PMTiles file is
# already in the bucket is skipped, so a repeated or resumed run only builds what is missing. A region
# with even one tile missing is not stored: a hole in the elevation shows as a cliff in the hillshade.
#
# Needs LINZ_API_KEY in the environment, and the aws CLI, python3 and (via make-pmtiles.sh) pmtiles.
# Exit status 1 when any region failed; the names are printed as "FAILED REGION <name>".
#
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUCKET=""
REGION=""
WORKDIR=""
MAXZOOM=12
ONLY=""
PARALLEL=1

usage() {
    cat <<EOF
Usage: $(basename "$0") --bucket NAME [options]
  --bucket NAME        map-downloads bucket receiving pmtiles/linz-elevation-<region>.pmtiles
  --region REGION      AWS region of the bucket (default: the CLI's own)
  --workdir DIR        directory for the temporary mbtiles (default: a temporary directory)
  --max-zoom N         highest zoom to download (default: $MAXZOOM)
  --only NAME[,NAME]   only these regions, for example auckland,wellington
  --parallel N         download this many regions at the same time (default: $PARALLEL)
  -h, --help           This help
EOF
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --bucket) BUCKET="$2"; shift 2 ;;
        --region) REGION="$2"; shift 2 ;;
        --workdir) WORKDIR="$2"; shift 2 ;;
        --max-zoom) MAXZOOM="$2"; shift 2 ;;
        --only) ONLY="$2"; shift 2 ;;
        --parallel) PARALLEL="$2"; shift 2 ;;
        -h|--help) usage; exit 0 ;;
        *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
    esac
done
[[ -n "$BUCKET" ]] || { echo "--bucket is required" >&2; usage >&2; exit 2; }
[[ "$MAXZOOM" =~ ^[0-9]+$ ]] || { echo "--max-zoom must be a number" >&2; exit 2; }
[[ "$PARALLEL" =~ ^[1-9][0-9]*$ ]] || { echo "--parallel must be a number above 0" >&2; exit 2; }
[[ -n "${LINZ_API_KEY:-}" ]] || { echo "LINZ_API_KEY is not set" >&2; exit 2; }

AWS_REGION_ARGS=()
[[ -z "$REGION" ]] || AWS_REGION_ARGS=(--region "$REGION")
CLEANUP_WORKDIR=0
if [[ -z "$WORKDIR" ]]; then
    WORKDIR="$(mktemp -d)"
    CLEANUP_WORKDIR=1
fi
mkdir -p "$WORKDIR"
if [[ $CLEANUP_WORKDIR -eq 1 ]]; then trap 'rmdir "$WORKDIR" 2>/dev/null || true' EXIT; fi

# The regions of the topo build. The island boxes overlap every other region and are left out. LINZ has no
# elevation for the Chatham Islands (every tile there is the same flat sea tile), so there is no pack for them
mapfile -t REGIONS < <(python3 "$HERE/generate-regional-mbtiles.py" --list-regions 2>/dev/null \
    | awk '/ tiles$/ && $1!="TOTAL" {print $1}' | grep -v -E '^(north-island|south-island|chatham-islands)$')
[[ ${#REGIONS[@]} -gt 0 ]] || { echo "Could not read the region list" >&2; exit 1; }

wanted() {
    [[ -z "$ONLY" ]] && return 0
    [[ ",$ONLY," == *",$1,"* ]]
}
if [[ -n "$ONLY" ]]; then
    IFS=, read -ra requested <<<"$ONLY"
    for want in "${requested[@]}"; do
        found=0
        for r in "${REGIONS[@]}"; do [[ "$r" == "$want" ]] && found=1; done
        [[ $found -eq 1 ]] || { echo "Unknown region: $want" >&2; exit 2; }
    done
fi

# One region: skip when it is stored, else download, convert, upload. Prints FAILED REGION on a failure
build_region() {
    local region="$1" key="pmtiles/linz-elevation-$1.pmtiles" file="$WORKDIR/$1-elevation.mbtiles"
    if aws s3api head-object --bucket "$BUCKET" --key "$key" "${AWS_REGION_ARGS[@]}" >/dev/null 2>&1; then
        echo "SKIP (already in S3): $key"
        return 0
    fi
    echo "=== Elevation: $region ($(date -u)) ==="
    if ! python3 "$HERE/generate-regional-mbtiles.py" --tileset elevation --region "$region" \
            --max-zoom "$MAXZOOM" --output-dir "$WORKDIR" --strict || [[ ! -f "$file" ]]; then
        echo "FAILED REGION $region"
        return 1
    fi
    if ! "$HERE/make-pmtiles.sh" --bucket "$BUCKET" "${AWS_REGION_ARGS[@]}" --workdir "$WORKDIR" \
            --mbtiles-file "$file" --pmtiles-key "$key" --id "$region"; then
        echo "FAILED REGION $region"
        return 1
    fi
}

failed=0
running=0
for region in "${REGIONS[@]}"; do
    wanted "$region" || continue
    build_region "$region" &
    running=$((running + 1))
    if [[ $running -ge $PARALLEL ]]; then
        wait -n || failed=1
        running=$((running - 1))
    fi
done
while [[ $running -gt 0 ]]; do
    wait -n || failed=1
    running=$((running - 1))
done
[[ $failed -eq 0 ]] || exit 1
echo "Elevation packs done"
