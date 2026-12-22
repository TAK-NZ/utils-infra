#!/usr/bin/env bash
#
# Publishes the PMTiles files that make-pmtiles.sh stored in the map-downloads bucket (pmtiles/)
# to the CloudTAK assets bucket under public/, where they show up as Hosted Tilesets and an
# admin can attach them to a basemap as offline packs.
#
# Run it once per environment, with credentials for that account, after a build has finished.
# Each file is downloaded, checked against the sha256 recorded on the source object, and then
# uploaded with the same metadata (source-date, sha256, pack-id). A file already in the assets
# bucket with the same sha256 is skipped, so re-running only copies what changed.
#
# The build instance does not write to the assets bucket itself, because that bucket belongs to
# the CloudTAK stack and the build role is limited to the map-downloads and artifacts buckets.
#
# Requires: the aws CLI and sha256sum.
#
set -euo pipefail

SOURCE_BUCKET=""
BUCKET=""
REGION=""
PREFIX="pmtiles/"
ONLY=""
WORKDIR=""
DRY_RUN=0

usage() {
    cat <<EOF
Usage: $(basename "$0") --from-bucket NAME --bucket NAME [options]
  --from-bucket NAME   map-downloads bucket holding the PMTiles files under $PREFIX
  --bucket NAME        CloudTAK assets bucket. Files are uploaded to s3://NAME/public/
  --region REGION      AWS region of both buckets (default: the CLI's own)
  --only NAME[,NAME]   Only publish these files, for example linz-topo-auckland.pmtiles
  --workdir DIR        Directory for the temporary download (default: a temporary directory)
  --dry-run            List what would be published and change nothing
  -h, --help           This help
EOF
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --from-bucket) SOURCE_BUCKET="$2"; shift 2 ;;
        --bucket) BUCKET="$2"; shift 2 ;;
        --region) REGION="$2"; shift 2 ;;
        --only) ONLY="$2"; shift 2 ;;
        --workdir) WORKDIR="$2"; shift 2 ;;
        --dry-run) DRY_RUN=1; shift ;;
        -h|--help) usage; exit 0 ;;
        *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
    esac
done
[[ -n "$SOURCE_BUCKET" && -n "$BUCKET" ]] || { echo "--from-bucket and --bucket are required" >&2; usage >&2; exit 2; }

AWS_REGION_ARGS=()
[[ -z "$REGION" ]] || AWS_REGION_ARGS=(--region "$REGION")

CLEANUP_WORKDIR=0
if [[ -z "$WORKDIR" ]]; then
    WORKDIR="$(mktemp -d)"
    CLEANUP_WORKDIR=1
fi
mkdir -p "$WORKDIR"
FILE="$WORKDIR/publish.pmtiles"
cleanup() {
    rm -f "$FILE"
    if [[ $CLEANUP_WORKDIR -eq 1 ]]; then rmdir "$WORKDIR" 2>/dev/null || true; fi
}
trap cleanup EXIT

# shellcheck disable=SC2016  # the backticks are JMESPath literals, not shell
mapfile -t KEYS < <(aws s3api list-objects-v2 --bucket "$SOURCE_BUCKET" --prefix "$PREFIX" "${AWS_REGION_ARGS[@]}" \
    --query 'Contents[?ends_with(Key, `.pmtiles`)].Key' --output text | tr '\t' '\n' | sed '/^$/d;/^None$/d')
[[ ${#KEYS[@]} -gt 0 ]] || { echo "No PMTiles files under s3://$SOURCE_BUCKET/$PREFIX" >&2; exit 1; }

wanted() {
    [[ -z "$ONLY" ]] && return 0
    [[ ",$ONLY," == *",$1,"* ]]
}
if [[ -n "$ONLY" ]]; then
    IFS=, read -ra requested <<<"$ONLY"
    for want in "${requested[@]}"; do
        found=0
        for key in "${KEYS[@]}"; do [[ "${key#"$PREFIX"}" == "$want" ]] && found=1; done
        [[ $found -eq 1 ]] || { echo "Not in s3://$SOURCE_BUCKET/$PREFIX: $want" >&2; exit 2; }
    done
fi

published=0
skipped=0
for key in "${KEYS[@]}"; do
    name="${key#"$PREFIX"}"
    wanted "$name" || continue
    meta="$(aws s3api head-object --bucket "$SOURCE_BUCKET" --key "$key" "${AWS_REGION_ARGS[@]}" \
        --query '[Metadata."source-date", Metadata.sha256, Metadata."pack-id", ContentLength]' --output text)"
    read -r source_date sha pack_id bytes <<<"$meta"
    [[ "$sha" =~ ^[0-9a-f]{64}$ && "$source_date" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ && -n "$pack_id" ]] \
        || { echo "$key has no usable metadata, rebuild it with make-pmtiles.sh" >&2; exit 1; }
    have="$(aws s3api head-object --bucket "$BUCKET" --key "public/$name" "${AWS_REGION_ARGS[@]}" \
        --query 'Metadata.sha256' --output text 2>/dev/null || true)"
    if [[ "$have" == "$sha" ]]; then
        echo "SKIP (already published): $name"
        skipped=$((skipped + 1))
        continue
    fi
    if [[ $DRY_RUN -eq 1 ]]; then
        printf 'would publish %-40s %s bytes\n' "$name" "$bytes"
        published=$((published + 1))
        continue
    fi
    echo "Publishing $name ($bytes bytes)"
    aws s3 cp "s3://$SOURCE_BUCKET/$key" "$FILE" "${AWS_REGION_ARGS[@]}" --only-show-errors
    got="$(sha256sum "$FILE" | cut -d' ' -f1)"
    [[ "$got" == "$sha" ]] || { echo "Checksum mismatch for $key: recorded $sha, downloaded $got" >&2; exit 1; }
    aws s3 cp "$FILE" "s3://$BUCKET/public/$name" "${AWS_REGION_ARGS[@]}" --only-show-errors \
        --metadata "source-date=$source_date,sha256=$sha,pack-id=$pack_id"
    echo "  uploaded to s3://$BUCKET/public/$name"
    rm -f "$FILE"
    published=$((published + 1))
done
echo "Done: $published published, $skipped already up to date"
