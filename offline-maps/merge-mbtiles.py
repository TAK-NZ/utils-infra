#!/usr/bin/env python3
"""Merge mbtiles files that cover neighbouring or overlapping areas into one.

Usage: merge-mbtiles.py --output OUT.mbtiles --name NAME IN1.mbtiles IN2.mbtiles ...

The tiles of every input are copied. A tile that is in more than one input (an overlap) is
stored once: the first input that has it wins, and the tiles of overlapping downloads are the
same tile. The metadata comes from the first input, with the name and description of the merged
file, the union of the bounds and the widest zoom range. Every input must have the same format.
"""
import argparse
import os
import sqlite3
import sys


def read_metadata(path):
    db = sqlite3.connect(path)
    try:
        return dict(db.execute("SELECT name, value FROM metadata").fetchall())
    finally:
        db.close()


def main():
    parser = argparse.ArgumentParser(description="Merge mbtiles files into one")
    parser.add_argument("--output", required=True, help="Merged file. Replaced when it exists")
    parser.add_argument("--name", required=True, help="Name of the merged file, for the metadata")
    parser.add_argument("inputs", nargs="+", help="mbtiles files to merge")
    args = parser.parse_args()

    metas = [read_metadata(path) for path in args.inputs]
    formats = {meta.get("format") for meta in metas}
    if len(formats) != 1:
        sys.exit(f"The inputs have different formats: {sorted(str(f) for f in formats)}")

    bounds = [[float(v) for v in meta["bounds"].split(",")] for meta in metas]
    west, south = min(b[0] for b in bounds), min(b[1] for b in bounds)
    east, north = max(b[2] for b in bounds), max(b[3] for b in bounds)
    minzoom = min(int(meta["minzoom"]) for meta in metas)
    maxzoom = max(int(meta["maxzoom"]) for meta in metas)

    if os.path.exists(args.output):
        os.remove(args.output)
    out = sqlite3.connect(args.output)
    out.execute("CREATE TABLE tiles (zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER, tile_data BLOB)")
    out.execute("CREATE UNIQUE INDEX tiles_idx ON tiles (zoom_level, tile_column, tile_row)")
    out.execute("CREATE TABLE metadata (name TEXT, value TEXT)")
    out.execute("CREATE UNIQUE INDEX metadata_idx ON metadata (name)")

    meta = dict(metas[0])
    description = meta.get("description", "")
    # "<region name> - <what it is> (<size>px)": keep what it is, and say it is the merged file
    detail = description.split(" - ", 1)[1] if " - " in description else description
    meta.update({
        "name": args.name,
        "description": f"{args.name} - {detail}",
        "bounds": f"{west},{south},{east},{north}",
        "center": f"{(west + east) / 2},{(south + north) / 2},{minzoom}",
        "minzoom": str(minzoom),
        "maxzoom": str(maxzoom),
    })
    out.executemany("INSERT INTO metadata VALUES (?,?)", sorted(meta.items()))

    for path in args.inputs:
        out.execute("ATTACH DATABASE ? AS src", (path,))
        out.execute("INSERT OR IGNORE INTO tiles SELECT zoom_level, tile_column, tile_row, tile_data FROM src.tiles")
        out.commit()
        out.execute("DETACH DATABASE src")
    count = out.execute("SELECT COUNT(*) FROM tiles").fetchone()[0]
    out.execute("VACUUM")
    out.close()
    print(f"Merged {len(args.inputs)} file(s) into {args.output}: {count} tiles, z{minzoom}-z{maxzoom}")


if __name__ == "__main__":
    main()
