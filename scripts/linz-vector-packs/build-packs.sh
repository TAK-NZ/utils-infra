#!/usr/bin/env bash
#
# Cuts the LINZ vector archive into offline packs (one per island and per region, see
# regions.tsv) with `pmtiles extract`, and optionally uploads them to the CloudTAK assets
# bucket under public/ so they show up as Hosted Tilesets.
#
# Each pack is a complete PMTiles file with zoom 0 to MAXZOOM. Packs are built and uploaded
# one at a time and deleted afterwards, so the disk only ever holds the source archive plus
# one pack. Every uploaded object carries two user metadata keys:
#   source-date  the date of the LINZ export the packs were cut from (same for all packs)
#   sha256       checksum of the pack, for verifying a download
#
# The pack names are flat (linz-vector-<id>.pmtiles) because the hosted tileset route takes a
# single path segment, so a subfolder under public/ cannot be served.
#
# Requires: pmtiles (go-pmtiles), sha256sum, and the aws CLI when uploading.
#
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REGIONS="$HERE/regions.tsv"

SOURCE=""
BUCKET=""
OUT=""
SOURCE_DATE="$(date -u +%F)"
MAXZOOM=15
PMTILES="pmtiles"
ONLY=""
DRY_RUN=0
KEEP=0

usage() {
    cat <<EOF
Usage: $(basename "$0") --source <linz-vector-tiles.pmtiles> [options]

  --source FILE        LINZ vector archive to cut packs from (required)
  --bucket NAME        CloudTAK assets bucket. Packs are uploaded to s3://NAME/public/.
                       Without it the packs are only built, into --out
  --out DIR            Directory for built packs (default: a temporary directory).
                       Needed with --keep
  --source-date DATE   Date of the LINZ export, recorded on each object (default: today, UTC)
  --maxzoom N          Highest zoom to include (default: $MAXZOOM)
  --pmtiles PATH       pmtiles binary (default: pmtiles on PATH)
  --only ID[,ID...]    Only build these pack ids (see regions.tsv)
  --keep               Keep built files instead of deleting each after upload
  --dry-run            Plan every extract and print its size. Writes and uploads nothing
  -h, --help           This help
EOF
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --source) SOURCE="$2"; shift 2 ;;
        --bucket) BUCKET="$2"; shift 2 ;;
        --out) OUT="$2"; shift 2 ;;
        --source-date) SOURCE_DATE="$2"; shift 2 ;;
        --maxzoom) MAXZOOM="$2"; shift 2 ;;
        --pmtiles) PMTILES="$2"; shift 2 ;;
        --only) ONLY="$2"; shift 2 ;;
        --keep) KEEP=1; shift ;;
        --dry-run) DRY_RUN=1; shift ;;
        -h|--help) usage; exit 0 ;;
        *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
    esac
done

[[ -n "$SOURCE" ]] || { echo "--source is required" >&2; usage >&2; exit 2; }
[[ -f "$SOURCE" ]] || { echo "Source archive not found: $SOURCE" >&2; exit 2; }
[[ "$SOURCE_DATE" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || { echo "--source-date must be YYYY-MM-DD" >&2; exit 2; }
[[ "$MAXZOOM" =~ ^[0-9]+$ ]] || { echo "--maxzoom must be a number" >&2; exit 2; }
command -v "$PMTILES" >/dev/null || [[ -x "$PMTILES" ]] || { echo "pmtiles not found: $PMTILES" >&2; exit 2; }
if [[ -n "$BUCKET" && $DRY_RUN -eq 0 ]]; then
    command -v aws >/dev/null || { echo "aws CLI not found" >&2; exit 2; }
fi
if [[ $KEEP -eq 1 && -z "$OUT" ]]; then
    echo "--keep needs --out" >&2
    exit 2
fi

CLEANUP_OUT=0
if [[ -z "$OUT" ]]; then
    OUT="$(mktemp -d)"
    CLEANUP_OUT=1
fi
mkdir -p "$OUT"
if [[ $CLEANUP_OUT -eq 1 ]]; then
    trap 'rmdir "$OUT" 2>/dev/null || true' EXIT
fi

# Read and validate the region table before building anything
IDS=()
LABELS=()
BBOXES=()
while IFS=$'\t' read -r id label group bbox; do
    [[ -z "${id:-}" || "$id" == \#* ]] && continue
    [[ "$id" =~ ^[a-z0-9-]+$ ]] || { echo "Bad pack id in regions.tsv: $id" >&2; exit 1; }
    [[ -n "${group:-}" && -n "${bbox:-}" ]] || { echo "Incomplete row in regions.tsv: $id" >&2; exit 1; }
    for seen in "${IDS[@]:-}"; do
        [[ "$seen" != "$id" ]] || { echo "Duplicate pack id in regions.tsv: $id" >&2; exit 1; }
    done
    IFS=, read -r minlon minlat maxlon maxlat <<<"$bbox"
    awk -v a="$minlon" -v b="$minlat" -v c="$maxlon" -v d="$maxlat" \
        'BEGIN { exit !(a < c && b < d && a >= -180 && c <= 180 && b >= -90 && d <= 90) }' \
        || { echo "Bad bounding box for $id: $bbox" >&2; exit 1; }
    IDS+=("$id")
    LABELS+=("$label")
    BBOXES+=("$bbox")
done < "$REGIONS"

wanted() {
    [[ -z "$ONLY" ]] && return 0
    [[ ",$ONLY," == *",$1,"* ]]
}

if [[ -n "$ONLY" ]]; then
    IFS=, read -ra requested <<<"$ONLY"
    for want in "${requested[@]}"; do
        found=0
        for id in "${IDS[@]}"; do [[ "$id" == "$want" ]] && found=1; done
        [[ $found -eq 1 ]] || { echo "Unknown pack id: $want" >&2; exit 2; }
    done
fi

built=0
for i in "${!IDS[@]}"; do
    id="${IDS[$i]}"
    wanted "$id" || continue
    bbox="${BBOXES[$i]}"
    name="linz-vector-${id}.pmtiles"
    file="$OUT/$name"

    if [[ $DRY_RUN -eq 1 ]]; then
        size="$("$PMTILES" extract "$SOURCE" "$file" --bbox="$bbox" --maxzoom="$MAXZOOM" --dry-run 2>&1 \
            | sed -n 's/.*for an archive size of //p')"
        printf '%-20s %-10s %s\n' "$id" "z0-$MAXZOOM" "${size:-unknown}"
        built=$((built + 1))
        continue
    fi

    echo "Building $name (${LABELS[$i]}, bbox $bbox)"
    rm -f "$file"
    "$PMTILES" extract "$SOURCE" "$file" --bbox="$bbox" --maxzoom="$MAXZOOM" >/dev/null
    "$PMTILES" verify "$file" >/dev/null

    bytes="$(stat -c %s "$file")"
    sha="$(sha256sum "$file" | cut -d' ' -f1)"
    printf '  %s bytes, sha256 %s\n' "$bytes" "$sha"

    if [[ -n "$BUCKET" ]]; then
        aws s3 cp "$file" "s3://$BUCKET/public/$name" --only-show-errors \
            --metadata "source-date=$SOURCE_DATE,sha256=$sha,pack-id=$id"
        echo "  uploaded to s3://$BUCKET/public/$name"
    fi

    if [[ $KEEP -eq 0 ]]; then
        rm -f "$file"
    fi
    built=$((built + 1))
done

echo "Done: $built pack(s)"
