# Vessel Names and Static Identity

Class B transponders often send only positions, so the ais-proxy fills in names and other static data from several sources and remembers what it learned. Nothing is looked up per vessel on demand: the data comes from the AIS stream and from two area-wide polls.

## Sources

A name is taken from the first source that has one, in this order of precedence. The `nameSource` field of a vessel shows which one supplied it.

| `nameSource` | Source |
|---|---|
| `ais` | The vessel's own AIS static data (`ShipStaticData` or `StaticDataReport`) |
| `ais-metadata` | `MetaData.ShipName` that the AIS provider attaches to a message. Only used when the vessel has no name yet |
| `openwaters` | Open Waters `GET /v1/vessels` (same token as the stream). Polled every 60 s by default, 30 s at the minimum. Replaces a name that came from Marinesia, never a name the vessel broadcast |
| `marinesia` | Marinesia `/api/v2/vessel/area`, polled every 60 s by default. Also adds vessels that are not on the AIS stream |
| `identity-cache` | A name from the identity store whose original source is not recorded |
| `null` | No name from any source |

Open Waters and Marinesia also supply type, IMO number, callsign, destination, draught and dimensions. They fill only fields that are empty. The poll intervals are set in the S3 key file (`openwaters.restPollInterval`, `marinesia.pollInterval`, both in ms) or by environment variable (`OPENWATERS_REST_POLL_INTERVAL`, `MARINESIA_POLL_INTERVAL`). Marinesia needs its own key (`marinesia.apiKey` or `MARINESIA_API_KEY`); without one the Marinesia enrichment is off.

## Identity store

What the proxy learns is kept in `/data/vessel-identity.json`, separate from the position cache (`/data/vessel-cache.json`), so a name survives after a vessel's position has expired.

- Fields: name, callsign, type, IMO, dimensions, transponder class (Class B only) and the source.
- An entry is dropped 90 days after it was last learned, and the store is capped at 100,000 vessels (the least recently learned are evicted first).
- An empty value never overwrites a stored one.
- When a vessel appears again, its stored identity is applied to the fields that are still empty. In that case `nameSource` shows the stored source, or `identity-cache`.
- The number of stored vessels is reported as `staticIdentity.storedVessels` by the health endpoint.

## API response

```json
{
  "mmsi": 123456789,
  "name": "VESSEL NAME",
  "nameSource": "openwaters",
  "category": "vessel"
}
```

`nameSource` is one of `ais`, `ais-metadata`, `openwaters`, `marinesia`, `identity-cache` or `null`.

## Monitoring

`GET /ais-proxy/health` shows `openWatersVessels`, `marinesia` and `staticIdentity` (see [AIS_PROXY_V2.md](AIS_PROXY_V2.md)). Poll failures are logged as warnings.

## Vessel types

Types are filled the same way. See [VESSEL_TYPES.md](VESSEL_TYPES.md).
