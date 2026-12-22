#!/usr/bin/env bash
#
# Converts one mbtiles file to PMTiles and stores the result in the map-downloads bucket (user-data.sh
# uses pmtiles/). The mbtiles file is one in the bucket (--mbtiles-key, which stays as it is) or one on
# disk (--mbtiles-file, for tiles that are built here and are not kept as mbtiles).
#
# Skips when the PMTiles object already exists, so a resumed build does no work twice.
# The object carries three user metadata keys, which publish-pmtiles.sh passes on:
#   source-date  date (UTC) the mbtiles file was written (today, for a file on disk)
#   sha256       checksum of the PMTiles file, for verifying a download
#   pack-id      the id of the pack (region key, or "nz" for the marine charts)
#
# Installs go-pmtiles when it is not on PATH (Linux arm64 or x86_64, pinned and checksummed).
# Needs the aws CLI, sha256sum, tar and curl.
#
set -euo pipefail

PMTILES_VERSION="1.30.3"
PMTILES_SHA256_ARM64="bbcd1f2c67ca56f5f69eca50d2ab5d91e1de0de11d86d410604b8c2034a6fea7"
PMTILES_SHA256_X86_64="adda9f979b719416d0c0069f57401a21c32078c46870a94f9bbda95d850f199f"

BUCKET=""
MBTILES_KEY=""
MBTILES_FILE=""
PMTILES_KEY=""
ID=""
REGION=""
WORKDIR=""
PMTILES="pmtiles"

usage() {
    cat <<EOF
Usage: $(basename "$0") --bucket NAME (--mbtiles-key KEY | --mbtiles-file PATH) --pmtiles-key KEY --id ID [options]
  --bucket NAME        map-downloads bucket receiving the PMTiles file (and holding the mbtiles file, with --mbtiles-key)
  --mbtiles-key KEY    key of the mbtiles file, for example regional/auckland-topo.mbtiles
  --mbtiles-file PATH  mbtiles file on disk instead. It is deleted after it is converted
  --pmtiles-key KEY    key to write, for example pmtiles/linz-topo-auckland.pmtiles
  --id ID              pack id recorded in the object metadata
  --region REGION      AWS region of the bucket (default: the CLI's own)
  --workdir DIR        directory for the temporary files (default: a temporary directory)
  --pmtiles PATH       pmtiles binary (default: pmtiles on PATH, otherwise installed)
  -h, --help           This help
EOF
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --bucket) BUCKET="$2"; shift 2 ;;
        --mbtiles-key) MBTILES_KEY="$2"; shift 2 ;;
        --mbtiles-file) MBTILES_FILE="$2"; shift 2 ;;
        --pmtiles-key) PMTILES_KEY="$2"; shift 2 ;;
        --id) ID="$2"; shift 2 ;;
        --region) REGION="$2"; shift 2 ;;
        --workdir) WORKDIR="$2"; shift 2 ;;
        --pmtiles) PMTILES="$2"; shift 2 ;;
        -h|--help) usage; exit 0 ;;
        *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
    esac
done
for required in BUCKET PMTILES_KEY ID; do
    [[ -n "${!required}" ]] || { echo "Missing required option for $required" >&2; usage >&2; exit 2; }
done
[[ -n "$MBTILES_KEY" || -n "$MBTILES_FILE" ]] || { echo "Give --mbtiles-key or --mbtiles-file" >&2; usage >&2; exit 2; }
[[ -z "$MBTILES_KEY" || -z "$MBTILES_FILE" ]] || { echo "Give --mbtiles-key or --mbtiles-file, not both" >&2; exit 2; }
[[ -z "$MBTILES_FILE" || -f "$MBTILES_FILE" ]] || { echo "No such file: $MBTILES_FILE" >&2; exit 2; }
[[ "$ID" =~ ^[a-z0-9-]+$ ]] || { echo "--id must be lowercase letters, digits and dashes: $ID" >&2; exit 2; }
[[ "$PMTILES_KEY" == *.pmtiles ]] || { echo "--pmtiles-key must end in .pmtiles: $PMTILES_KEY" >&2; exit 2; }

AWS_REGION_ARGS=()
[[ -z "$REGION" ]] || AWS_REGION_ARGS=(--region "$REGION")

if aws s3api head-object --bucket "$BUCKET" --key "$PMTILES_KEY" "${AWS_REGION_ARGS[@]}" >/dev/null 2>&1; then
    echo "SKIP (already in S3): $PMTILES_KEY"
    [[ -z "$MBTILES_FILE" ]] || rm -f "$MBTILES_FILE"
    exit 0
fi

CLEANUP_WORKDIR=0
if [[ -z "$WORKDIR" ]]; then
    WORKDIR="$(mktemp -d)"
    CLEANUP_WORKDIR=1
fi
mkdir -p "$WORKDIR"
SRC="${MBTILES_FILE:-$WORKDIR/convert-src.mbtiles}"
OUT="$WORKDIR/convert-out.pmtiles"
cleanup() {
    rm -f "$SRC" "$OUT"
    if [[ $CLEANUP_WORKDIR -eq 1 ]]; then rmdir "$WORKDIR" 2>/dev/null || true; fi
}
trap cleanup EXIT

if ! command -v "$PMTILES" >/dev/null 2>&1 && [[ ! -x "$PMTILES" ]]; then
    case "$(uname -m)" in
        aarch64|arm64) arch="arm64"; want="$PMTILES_SHA256_ARM64" ;;
        x86_64) arch="x86_64"; want="$PMTILES_SHA256_X86_64" ;;
        *) echo "No go-pmtiles build for $(uname -m)" >&2; exit 1 ;;
    esac
    tarball="$WORKDIR/go-pmtiles.tar.gz"
    curl -fsSL -o "$tarball" \
        "https://github.com/protomaps/go-pmtiles/releases/download/v${PMTILES_VERSION}/go-pmtiles_${PMTILES_VERSION}_Linux_${arch}.tar.gz"
    got="$(sha256sum "$tarball" | cut -d' ' -f1)"
    [[ "$got" == "$want" ]] || { echo "go-pmtiles checksum mismatch: $got" >&2; rm -f "$tarball"; exit 1; }
    mkdir -p "$WORKDIR/go-pmtiles"
    tar xzf "$tarball" -C "$WORKDIR/go-pmtiles" pmtiles
    install -m 0755 "$WORKDIR/go-pmtiles/pmtiles" /usr/local/bin/pmtiles
    rm -rf "$tarball" "$WORKDIR/go-pmtiles"
    PMTILES="pmtiles"
fi

if [[ -n "$MBTILES_FILE" ]]; then
    SOURCE_DATE="$(date -u +%F)"
    echo "Converting $MBTILES_FILE to $PMTILES_KEY"
else
    SOURCE_DATE="$(aws s3api head-object --bucket "$BUCKET" --key "$MBTILES_KEY" "${AWS_REGION_ARGS[@]}" \
        --query LastModified --output text | cut -c1-10)"
    [[ "$SOURCE_DATE" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || { echo "Cannot read the date of $MBTILES_KEY" >&2; exit 1; }
    echo "Converting $MBTILES_KEY to $PMTILES_KEY"
    aws s3 cp "s3://$BUCKET/$MBTILES_KEY" "$SRC" "${AWS_REGION_ARGS[@]}" --only-show-errors
fi
"$PMTILES" convert "$SRC" "$OUT" >/dev/null 2>&1
"$PMTILES" verify "$OUT" >/dev/null
rm -f "$SRC"
SHA="$(sha256sum "$OUT" | cut -d' ' -f1)"
printf '  %s bytes, sha256 %s\n' "$(stat -c %s "$OUT")" "$SHA"
aws s3 cp "$OUT" "s3://$BUCKET/$PMTILES_KEY" "${AWS_REGION_ARGS[@]}" --only-show-errors \
    --metadata "source-date=$SOURCE_DATE,sha256=$SHA,pack-id=$ID"
echo "  uploaded to s3://$BUCKET/$PMTILES_KEY"
