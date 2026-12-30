# display-proxy

A web-based Common Operational Picture (COP) display for TAK.NZ. Shows live aircraft, vessel, and contact positions from CloudTAK on a MapLibre GL map with a status info panel.

Designed for display screens (Fire TV, AbleSign, kiosk browsers) but works in any modern browser.

## Architecture

Single Node.js HTTP server that:
- Serves the static web app (index.html + sprites)
- Proxies CloudTAK connection feature APIs (aircraft, vessels)
- Maintains a WebSocket to CloudTAK for live contact/user positions
- Proxies iconset sprites from CloudTAK
- Reads configuration from S3 (production) or a local JSON file (dev)
- Serves the AI-generated SitRep (`GET /api/sitrep`), written by a separate
  scheduled Lambda — see [SitRep](#sitrep) below

## Quick Start (Local Development)

```bash
# 1. Copy and fill in the config
cp Utils-Display-Proxy-Config.sample.json Utils-Display-Proxy-Config.local.json
# Edit Utils-Display-Proxy-Config.local.json with your CloudTAK credentials

# 2. Install dependencies
npm install

# 3. Run the dev server
npm run dev

# 4. Open in browser
open "http://localhost:3000?key=<your-access-key>&lat=-41.19&lng=174.78&zoom=5.3"
```

## Configuration

Configuration is a JSON file (`Utils-Display-Proxy-Config.json` in S3, or a local file for dev).

```json
{
    "cloudtak_url": "https://map.demo.tak.nz",
    "cloudtak_token": "etl.<your-token>",
    "access_keys": ["<browser-access-key>"],
    "layers": [
        { "id": "contacts", "label": "Contacts" },
        { "id": "acft",     "label": "Aircraft",  "connection": 3 },
        { "id": "vessels",  "label": "Vessels",   "connection": 7 }
    ],
    "contact_groups": {
        "Purple": "National Emergency Management Agency (NEMA)",
        "Red":    "Fire and Emergency New Zealand (FENZ)",
        "Blue":   "New Zealand Police",
        "Brown":  "New Zealand Defence Force (NZDF)"
    },
    "iconsets": [
        "66f14976-4b62-4023-8edb-d8d2ebeaa336"
    ],
    "filters": {
        "acft": [
            "properties.metadata.group != \"None\"",
            "properties.metadata.dbFlags % 2 != 0"
        ],
        "vessels": [
            "properties.metadata.TYPE = 51",
            "$contains(properties.metadata.COT_TYPE, \"a-f-S-X-L\")"
        ]
    }
}
```

### Layers

Each layer entry defines a data source displayed on the map:

| Field | Required | Description |
|-------|----------|-------------|
| `id` | Yes | Unique identifier. Used in the API path (`/api/cot/<id>`) and filter keys. |
| `label` | No | Display name shown in the info panel. Defaults to `id`. |
| `connection` | No | CloudTAK connection ID. Omit for the special `contacts` layer. |
| `icon` | No | Iconset icon path for the layer (shown in info panel and highlight card). |
| `count_geometry` | No | If set, only count features with this geometry type (e.g. `"Point"`, `"Polygon"`) to avoid double-counting polygon + centroid pairs. |

The `contacts` layer is special — it gets its data from a live WebSocket connection rather than the REST API.

### Filters

Filters are defined per-layer as string expressions. A feature passes if **any** filter matches (OR logic).

Supported syntax:
- `path.to.field == value` — equality
- `path.to.field != value` — inequality
- `path.to.field > value` — greater than (also `<`, `>=`, `<=`)
- `path.to.field % divisor != remainder` — modulo
- `$contains(path.to.field, "substring")` — substring match

Values can be numbers, quoted strings (`"text"`), `null`, `true`, `false`. If a field is undefined/missing, comparisons against concrete values return false.

### Contact Groups

Maps TAK group color names to organisation display names shown in the info panel. Only groups with online users are displayed, sorted by count descending.

### Iconsets

Array of CloudTAK iconset UUIDs. Their spritesheets are loaded as additional MapLibre sprites, enabling custom icons for features that have a `properties.icon` field.

### Highlight

The `highlight` array configures a rotating feature-highlight mode. When enabled, the display cycles through features from specified layers, showing a detail card as a floating overlay on the map and optionally flying to each feature's location.

```json
{
    "highlight": [
        {
            "layer": "ema",
            "priority": 1,
            "dwell": 10,
            "fit_polygon": true,
            "template": "{{metadata.headline}}\nArea: {{metadata.areaDesc}}"
        },
        {
            "layer": "quakes",
            "priority": 4,
            "dwell": 15,
            "zoom": 8,
            "template": "Magnitude: {{metadata.magnitude|fixed:1}} (Intensity: {{metadata.intensity}})\nLocation: {{metadata.locality}}\n{{time|date}} ({{time|ago}})"
        }
    ]
}
```

| Field | Required | Description |
|-------|----------|-------------|
| `layer` | Yes | Layer ID to source features from (must match a layer in `layers`). |
| `priority` | No | Sort order — lower numbers appear first. Default `99`. |
| `dwell` | No | Seconds to display each feature before advancing. Default `10`. |
| `zoom` | No | Zoom level to fly to when highlighting a point feature. Default `9`. |
| `fit_polygon` | No | If `true`, fit the map to the associated polygon's bounding box instead of flying to a fixed zoom. Used for area-based features like weather warnings. |
| `include_lines` | No | If `true`, include LineString features (using their midpoint for the highlight ring and fitBounds for navigation). Default `false`. |
| `template` | No | Template string for the detail card body. Supports `{{field}}` and `{{metadata.field}}` placeholders with optional format modifiers. Defaults to `{{callsign}}`. |
| `aggregate` | No | If `true`, collapse clusters of nearby features into a single summary card instead of cycling through each one. Useful for layers that can produce many near-identical events in one region (e.g. flooding forecasts). Default `false`. |
| `group_radius_km` | No | Proximity threshold in kilometres for aggregation. Features within this distance of any cluster member join that cluster. Default `25`. Only used when `aggregate` is `true`. |
| `group_min` | No | Minimum cluster size to collapse into a summary card. Clusters smaller than this (and lone features) still show as individual cards. Default `3`. Only used when `aggregate` is `true`. |
| `aggregate_template` | No | Template string for the summary card body. In addition to `{{field}}`/`{{metadata.field}}`, aggregate summaries expose `{{metadata.count}}` (features in the cluster), `{{metadata.areaNames}}` (comma-joined area/region names), and `{{metadata.latestIssuedUTC}}` (most recent issued time in the cluster; falls back to `acq_datetime` for FIRMS fire detections). For fire detections it also exposes `{{metadata.maxFrp}}` (peak FRP in MW), `{{metadata.totalFrp}}` (summed FRP in MW) and `{{metadata.maxConfidence}}` (highest confidence). Only used when `aggregate` is `true`. |

Features are sorted geographically north-to-south (descending latitude) within each priority layer.

When `aggregate` is enabled, nearby features are grouped by single-link proximity clustering (any feature within `group_radius_km` of a cluster member joins it). A cluster with at least `group_min` members becomes one summary card whose title is `<layer label> — <N> nearby` and whose map view frames the whole group (in `zoom` mode). Smaller clusters and isolated features continue to cycle as individual cards, so a lone forecast far from the others still gets its own card.

Example — aggregate flooding forecasts within 100 km once there are 3 or more:

```json
{
    "layer": "flooding",
    "priority": 3,
    "dwell": 10,
    "zoom": 9,
    "aggregate": true,
    "group_radius_km": 100,
    "group_min": 3,
    "template": "{{callsign}}\nIssued: {{metadata.issuedTimeUTC|date}} ({{metadata.issuedTimeUTC|ago}})",
    "aggregate_template": "{{metadata.count}} active flooding forecasts in this area\n{{metadata.areaNames}}\nLatest issued: {{metadata.latestIssuedUTC|date}} ({{metadata.latestIssuedUTC|ago}})"
}
```

Example — aggregate FIRMS satellite fire detections within 25 km once there are 3 or more:

```json
{
    "layer": "fires",
    "priority": 7,
    "dwell": 10,
    "zoom": 10,
    "aggregate": true,
    "group_radius_km": 25,
    "group_min": 3,
    "template": "FRP: {{metadata.frp|fixed:1}} MW (Confidence: {{metadata.confidence}}%)\n{{metadata.satellite}} — {{metadata.acq_datetime|date}} ({{metadata.acq_datetime|ago}})",
    "aggregate_template": "{{metadata.count}} satellite fire detections in this area\nPeak FRP: {{metadata.maxFrp|fixed:1}} MW (Total: {{metadata.totalFrp|fixed:1}} MW)\nLatest detection: {{metadata.latestIssuedUTC|date}} ({{metadata.latestIssuedUTC|ago}})"
}
```

#### Volcano change badge

The `volcano` layer's features are enriched by `tak-cot-proxy` with recent
alert-level change info drawn from `volcano/state.json` (maintained by the
SitRep Lambda — see [Volcano alert-level change tracking](#volcano-alert-level-change-tracking)).
Three extra fields are available to the volcano template:

- `{{metadata.changed_24h}}` — `true`/`false`, level changed in the last 24h
- `{{metadata.change}}` — `up` / `down` / `none`
- `{{metadata.changeBadge}}` — display-ready string: `↑ raised 3h ago`,
  `↓ lowered 12h ago`, or `no change`

This lets the card distinguish a fresh escalation from a long-standing level:

```json
{
    "layer": "volcano",
    "priority": 5,
    "dwell": 15,
    "zoom": 9,
    "template": "{{metadata.volcanoTitle}} — Alert Level {{metadata.level}} ({{metadata.changeBadge}})\nAviation: {{metadata.acc}}\n{{metadata.activity}}"
}
```

If the state file is missing (e.g. before the first SitRep run) the fields
default to `no change` / `false` / `none`, so the template still renders.

### Template Modifiers

Templates support pipe-based format modifiers:

| Modifier | Input | Example Output |
|----------|-------|----------------|
| `fixed:N` | number | `{{metadata.magnitude\|fixed:1}}` → `6.3` |
| `round` | number | `{{metadata.depth\|round}}` → `52` |
| `date` | ISO string | `{{time\|date}}` → `16 Jul 2026, 21:14` (NZ 24h) |
| `ago` | ISO string | `{{time\|ago}}` → `6d ago`, `45min ago`, `just now` |
| `upper` | string | `{{metadata.severity\|upper}}` → `SEVERE` |
| `lower` | string | `{{metadata.event\|lower}}` → `snow` |

## URL Parameters

### Query Parameters (page load)

| Param | Default | Description |
|-------|---------|-------------|
| `key` | (required) | Access key for API authentication |
| `lat` | `-41.28` | Initial latitude |
| `lng` | `174.77` | Initial longitude |
| `zoom` | `5` | Initial zoom level |
| `locked` | `true` | Disable map interaction (`false` to enable pan/zoom) |
| `loop` | `false` | Enable view loop animation (cycles through `view_loop` waypoints) |
| `highlight` | `false` | Enable highlight mode. Values: `true` or `static` (stay in place with halo), `zoom` (fly to each feature). Mutually exclusive with `loop`. |
| `sitrep` | `false` | Show the SitRep brief report in the info panel (`true` to enable). See [SitRep](#sitrep). |
| `ticker` | `false` | Show the SitRep summary line as a scrolling ticker at the bottom of the map (`true` to enable). Independent of `sitrep` — either, both, or neither can be enabled. |

### Hash Parameters (fly-to without reload)

Change the URL hash to smoothly animate the map to a new position without reloading:

```
http://localhost:3000?key=...#lat=-36.85&lng=174.76&zoom=10
```

All hash parameters are optional — omit any to keep the current value:
- `#zoom=12` — zoom in without changing position
- `#lat=-45&lng=168` — fly to location keeping current zoom
- `#lat=-41.19&lng=174.78&zoom=5` — fly to exact view

The animation takes approximately 3 seconds. You can trigger it programmatically:

```javascript
// From browser console or external script
window.location.hash = 'lat=-45.03&lng=168.66&zoom=10';
```

This enables remote control of the display view — an external system can update the hash via any mechanism that modifies the browser URL (e.g. a signage management system, a bookmarklet, or a simple redirect).

## Deployment

### Local / Docker

```bash
docker build -t display-proxy .
docker run -p 3000:3000 \
  -e LOCAL_CONFIG_FILE=/app/config.json \
  -v ./config.json:/app/config.json:ro \
  display-proxy
```

### AWS ECS Fargate (via CDK)

The container is deployed as part of the utils-infra ECS cluster with hostname-based routing. Configuration is read from S3.

Environment variables:
- `CONFIG_BUCKET` — S3 bucket containing the config file
- `CONFIG_KEY` — S3 key (default: `Utils-Display-Proxy-Config.json`)
- `SITREP_KEY` — S3 key the SitRep Lambda writes to (default: `sitrep/latest.json`) — see [SitRep](#sitrep)
- `PORT` — HTTP port (default: `3000`)

The CDK stack entry in `cdk.json`:
```json
"display-proxy": {
  "enabled": false,
  "hostname": "display",
  "healthCheckPath": "/health",
  "port": 3000,
  "cpu": 256,
  "memory": 512,
  "priority": 6,
  "imageTag": "v1.4.3"
}
```

It is disabled in both `dev-test` and `prod`. Set `enabled` to `true` to deploy it. Removing a deployed service needs its resources listed in `.github/accepted-deletes.txt`.

## Refresh Behaviour

- **Aircraft / Vessels**: polled every 10 seconds via REST API
- **Contacts**: received in real-time via WebSocket, served to browser every 10 seconds
- **Expired features**: filtered out both server-side and client-side based on the `stale` timestamp
- **Clock**: updates every second (NZST)

## Info Panel

The right 1/4 of the screen shows:
- TAK.NZ logo + "Common Operational Picture" heading
- SitRep brief report (only with `?sitrep=true`, see [SitRep](#sitrep))
- Contacts: total online count + a condensed row of colour-dot chips per
  group (always fully visible — this is a non-interactive kiosk display,
  so nothing here requires a click to reveal)
- Layer feature counts, one row per configured layer with an active
  count; layers currently at zero are collapsed into a single "No
  activity: ..." footnote instead of each showing their own zeroed row
- Total feature count (all layers + contacts)
- Live clock with date (NZST)

## SitRep

An AI-generated Situational Report summarising active events across all
configured CloudTAK layers (weather, flooding, earthquakes, volcanic alerts,
road closures, fire detections, avalanche risk).

### How it works

A separate scheduled Lambda (`lambda/sitrep-generator`, deployed via
`lib/constructs/sitrep-lambda.ts`) runs every 30 minutes by default (see
[Run frequency](#run-frequency)):

1. Reads `cloudtak_url` / `cloudtak_token` / `layers` from the same
   `Utils-Display-Proxy-Config.json` this container reads — no separate
   credentials are stored.
2. Fetches non-stale features from the layers listed in `SITREP_LAYER_IDS`
   (ema, weather, flooding, quakes, volcano, nzta, fires, avalanche).
3. Sends a compact JSON context to Bedrock (Claude) with a prompt asking
   for three outputs at different levels of detail.
   Input tokens are nearly all of the Bedrock cost, and NZTA road events used
   to be about 96% of the context (hundreds of routine roadworks and area
   warnings with ~35 fields each). Only emergency closures and hazards
   (`EventType` Road Closure / Road Hazard, `Impact` Road Closed, or
   `IsCritical`) are sent, with a short list of fields (`NZTA_KEEP_FIELDS` in
   `index.py`) and comments capped at 400 characters. That is about 17k input
   tokens per run instead of about 188k. `feature_counts` still reports the
   number of features fetched.
4. Writes the result to `s3://<config-bucket>/sitrep/latest.json`.

#### Run frequency

The schedule is `sitrep.scheduleIntervalMinutes` in `cdk.json` (default 30). It fires on the
clock (:00 and :30 for 30), so the value must be a whole number of minutes that divides 60,
for example 15, 20, 30 or 60; anything else fails at synth time. Each run is one Bedrock call,
so cost scales with how often it runs: halving the interval doubles the model cost.

#### Bedrock region

`sitrep.bedrockRegion` in `cdk.json` sets the region of the Bedrock runtime call (the Lambda's
`BEDROCK_REGION`). Both environments use `ap-southeast-2`, so a stack deployed to a region
without Bedrock, such as Auckland, calls Sydney. The model id prefix (`au.`, `us.`) follows this
region. Leave it unset to use the Lambda's own region.

#### Volcano alert-level change tracking

A volcano feature is a *current-state* snapshot (level, aviation colour) with
no reliable "when did this level change" timestamp, so a long-standing level
(e.g. White Island at Level 2 for months) would otherwise be repeated in every
SitRep as if it were news. To avoid that, the Lambda persists the last seen
level per volcano in `s3://<config-bucket>/volcano/state.json`:

```json
{
  "White Island": { "level": 2, "since": "2025-11-02T09:00:00Z", "last_seen": "2026-09-07T06:00:00Z" },
  "Ruapehu":      { "level": 1, "since": "2026-06-14T21:00:00Z", "last_seen": "2026-09-07T06:00:00Z" }
}
```

On each run it compares the current level against the stored one:

- **Level changed** — records the new level, resets `since` to now, and tags
  the volcano as changed (`up`/`down`) for the model.
- **Level unchanged** — keeps the stored `since`; the change is only "recent"
  while `now - since` is within 24 hours.
- **First time seen** — recorded as a baseline, *not* flagged as a change
  (avoids a false "changed!" on first deploy).
- **Dropped off the feed** — a volcano previously at Level 1+ that is now
  absent (de-escalated to Level 0, which the `level > 0` map filter removes)
  is reported as a one-time `down` change, then ages out of the state file.

Each volcano item in the model context carries `changed_24h` (bool), `change`
(`up`/`down`/`null`) and `level_change_since`. The prompt instructs the model
to lead with changed volcanoes and treat steady levels as background — so a
long-standing Level 2 no longer clutters `summary_line` / `brief_report`.

The state file needs no manual setup; it is created on the first run. It is
also read by `tak-cot-proxy` to badge the volcano card (see
[Highlight](#highlight)).

This container polls that same S3 key every 60 seconds and serves it via
`GET /api/sitrep` (requires `?key=`, same as other data endpoints). If no
SitRep has been generated yet, the endpoint returns `null` and the frontend
simply doesn't show anything — no configuration is needed on the
display-proxy side to enable it.

### Output format

```json
{
  "generated_at": "2026-08-01T00:35:00Z",
  "model": "au.anthropic.claude-sonnet-5-5",
  "summary_line": "Stable | High avalanche danger Arthur's Pass & Aoraki/Mt Cook | ...",
  "brief_report": "Stable — Post-storm winter conditions dominate...\n(3-4 lines total)",
  "full_report": "SITUATIONAL REPORT — 1 August 2026, 12:36 NZST\n\nOVERVIEW:\n...",
  "feature_counts": { "quakes": 0, "volcano": 12, "avalanche": 13, "...": 0 },
  "assessment": "stable"
}
```

Three text fields, all describing the same situation at different lengths:
- `summary_line` — single line (max ~200 chars) for the ticker
- `brief_report` — 3-4 lines: assessment + overview, then the 2-3 most
  significant active items ranked by severity. Used for the info panel
  card since this is a non-interactive display with no way to scroll.
- `full_report` — full multi-section report. Not shown anywhere in
  display-proxy (no scrolling available); intended for other consumers
  (e.g. an on-demand chat bot reading the same S3 key).

`assessment` is one of `stable`, `improving`, `deteriorating`, `escalating`,
used to colour-code the ticker border and card label.

### Display modes

Independently toggled via URL parameters (both off by default):

- `?sitrep=true` — shows `brief_report` in the info panel, above Contacts
- `?ticker=true` — scrolls `summary_line` across the bottom of the map,
  colour-coded by `assessment`

### Local testing

Drop a `sitrep.json` file next to your local config
(`display-proxy/sitrep.json`, alongside `Utils-Display-Proxy-Config.local.json`)
and the server reads it directly instead of hitting S3. To generate one using
the real Lambda logic (not a hand-written fixture), run
`lambda/sitrep-generator/index.py`'s `build_context()` / `call_bedrock()`
against your local config from a throwaway script — this exercises the exact
same code path production uses, just swapping S3 I/O for local file I/O.

## Highlight Mode

Highlight mode cycles through active events/features and displays a detail card as a semi-transparent floating overlay in the lower-right corner of the map. An animated pulsing ring marks the current feature on the map.

There are two sub-modes controlled by the `highlight` query parameter:

| Value | Behaviour |
|-------|-----------|
| `true` or `static` | Animated pulsing ring on the feature's location; map does not move. |
| `zoom` | Animated fly-to each feature's location (or `fitBounds` to the polygon when `fit_polygon` is set), with distance-based animation speed. Includes animated pulsing ring. |

The highlight cycle:
1. Builds a list of features from configured highlight layers (Points, and LineStrings if `include_lines` is set), sorted by priority then geographically north-to-south.
2. Shows each feature for `dwell` seconds, rendering the template into the overlay card.
3. Progress pips at the bottom of the card show position in the cycle.
4. Fly-to speed scales with distance (1.5s for nearby features, up to 5s for far ones).
5. If no features are available, a placeholder message is shown and the system retries every 5 seconds.

Example URL for zoom-mode highlights:
```
http://localhost:3000?key=<key>&highlight=zoom&lat=-41.19&lng=174.78&zoom=5.3
```
