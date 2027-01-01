# ETL Utils Infrastructure

<p align='center'>Utilities to support other ETLs</p>

## Overview

This CDK stack deploys containerized utility services to the existing TAK infrastructure, providing a scalable platform for various data processing tools in support of ETLs.

## Architecture

- **Application Load Balancer (ALB)** - Routes traffic to different services based on path
- **ECS Fargate Services** - Individual container services for each utility
- **Lambda functions** - `terrain-proxy` and `sar-engine` run as Lambda container images behind the ALB instead of as ECS services. A scheduled `sitrep` Lambda writes the AI-generated SitRep for display-proxy (off by default)
- **Route53 DNS** - `utils.{domain}` hostname with IPv4/IPv6 support
- **Security Groups** - Network security for ALB and ECS tasks
- **Auto Scaling** - Production environment auto-scaling based on CPU/memory

## Services

### weather-proxy
Weather radar proxy service providing access to real-time radar data from multiple providers:
- **RainViewer** (public access): Global radar data, single color scheme
- **Rainbow.ai** (premium access): Enhanced radar/precip/clouds data requiring API key, 10 color palettes

- **Path**: `/weather-radar/*`
- **Health Check**: `/weather-radar/health`
- **Parameters**: `?provider=rainviewer|rainbow&layer=precip|precip-global|clouds|radars&api=key&size=256|512&smooth=0|1&snow=0|1&color=0-9|dbz_u8&forecast=0-240&coverage=0|1&snapshot=<epoch>&use_precip_type=0|1` (`forecast`, `coverage`, `snapshot` and `use_precip_type` are Rainbow.ai only)
- **Providers**: RainViewer (free), Rainbow.ai (API key required)
- **Snapshot endpoint**: `GET /weather-radar/snapshot?layer=<layer>&api=key` returns the Rainbow.ai snapshot the proxy would serve
- **Color Schemes**: Rainbow.ai's native palette codes (`0`-`9`, `dbz_u8`), see [doc.rainbow.ai/tile_colors](https://doc.rainbow.ai/tile_colors/); ignored by RainViewer
- **Documentation**: [Weather Proxy API](docs/WEATHER_PROXY.md)

### ais-proxy
AISHub-compatible proxy service providing access to real-time AIS vessel data from Open Waters, enriched by Marinesia, with enhanced Class B vessel name lookup. Also supports AIS data uploads from receivers.

- **Path**: `/ais-proxy/*`
- **Upload Path**: `/ais-proxy/jsonais/{api_key}`
- **Health Check**: `/ais-proxy/health`
- **Data Sources**: Open Waters WebSocket and REST + Marinesia + AIS receiver uploads
- **Upload Format**: jsonais (compatible with aprs.fi)
- **Documentation**: [AIS Proxy API](docs/AIS_PROXY.md)

### tileserver-gl
MapTiler TileServer GL providing vector and raster tile services for New Zealand topographic maps with API key authentication.

- **Hostname**: `tiles.{domain}`
- **Health Check**: `/health`
- **Authentication**: API key required for `/styles/*` paths via `?api=your-key` parameter
- **Documentation**: [TileServer GL API](docs/TILESERVER_GL.md)
- **CloudFront CDN**: [CloudFront Setup](docs/CLOUDFRONT.md) with edge authentication
- **API Keys**: Managed via the `apiKeys` CDK context (or the `TILESERVER_API_KEYS` GitHub secret). With none set, the key list is empty and every `/styles/*` request is rejected

### terrain-proxy
TAK terrain tile proxy that converts LINZ NZ elevation data into TAK-compatible terrain-RGB tiles for 3D rendering, line-of-sight analysis, and elevation profiles. Runs as an AWS Lambda function (container image) behind the ALB, with CloudFront caching tiles in front of it.

- **Hostname**: `terrain.{domain}` (`/terrain/*`), API key required via `?api=your-key`
- **Manifest**: `/terrain/t3-taknz-elevation-manifest.json`
- **Health Check**: `/terrain/health`
- **Data Source**: LINZ NZ Elevation (Terrain-RGB tiles)
- **Coverage**: New Zealand (166°E–179°E, 48°S–34°S)
- **Features**: EPSG:3857→4326 reprojection, Mapbox→TAK encoding, NZVD2016→HAE conversion
- **Documentation**: [Terrain Proxy API](docs/TERRAIN_PROXY.md)

### sar-engine
Terrain-aware search and rescue planning for New Zealand, as AWS Lambda functions (not an ECS container). Travel time: given an Initial Planning Point, a walking speed and time bands, it returns contours of where a person could physically reach. TARR: Koester subject-distance rings adjusted for terrain, scaled by Arizona multipliers and not calibrated for New Zealand. Planning aid only: not validated.
- **Path**: `/sar/*` (`POST /sar/travel-time`, `POST /sar/tarr`, `GET /sar/health`)
- **Authentication**: `x-api-key` header, keys in the config bucket (`Utils-SAR-Engine-Api-Keys.json`)
- **Data**: land cover raster and a monthly-refreshed OpenStreetMap snapshot under `sar-engine/` in the artifacts bucket
- **Status**: enabled in both `dev-test` and `prod` (`sarEngine.enabled` in `cdk.json`)
- **Documentation**: [SAR Engine](docs/SAR_ENGINE.md); source and method in [`sar-engine/`](sar-engine) (see its `NZ_PORT.md`)

### display-proxy
Web-based Common Operational Picture (COP) display for digital signage (AbleSign, Fire TV sticks, wall-mounted displays) and any modern browser. A MapLibre GL single-page app shows live aircraft, vessels and contacts from CloudTAK, plus an optional AI-generated SitRep panel. The server proxies the CloudTAK APIs with a server-held token, so viewers never see it.

Off by default (`enabled: false` for `display-proxy` in `cdk.json`).

- **Hostname**: `display.{domain}` (e.g. `display.example.com`)
- **Health Check**: `/health`
- **View**: `https://display.{domain}/?key=<access key>`
- **API**: `/api/config`, `/api/cot/contacts`, `/api/cot/:layerId`, `/api/icons/*`, `/api/sprite/:id/*`, `/api/sitrep`
- **Auth**: Local access key in the `?key=` query parameter, validated against `access_keys` in the S3 config
- **S3 Config**: `Utils-Display-Proxy-Config.json` in the config bucket, see `display-proxy/Utils-Display-Proxy-Config.sample.json`
- **Documentation**: [display-proxy/README.md](display-proxy/README.md) (config keys, layers, filters, URL parameters, SitRep)

> **Note:** The config file contains a real CloudTAK API token. Upload it directly to S3 and do not commit it to git (`Utils-Display-Proxy-Config.json` is in `.gitignore`).

```bash
aws s3 cp display-proxy/Utils-Display-Proxy-Config.json \
    s3://<config-bucket>/Utils-Display-Proxy-Config.json \
    --profile <aws-profile> --region <aws-region>
```

## Configuration

Environment-specific configuration is managed in `cdk.json`:

```json
{
  "context": {
    "dev-test": {
      "stackName": "Dev",
      "utilsHostname": "utils",
      "containers": {
        "weather-proxy": {
          "enabled": true,
          "path": "/weather-radar",
          "healthCheckPath": "/weather-radar/health",
          "port": 3000,
          "cpu": 256,
          "memory": 512,
          "priority": 1,
          "imageTag": "v1.4.1"
        }
      }
    }
  }
}
```

The same file holds the other containers (`ais-proxy`, `tileserver-gl`, `display-proxy`), the Lambda services (`terrainProxy`, `sarEngine`, `sitrep`), `cloudfront`, `docker.usePreBuiltImages` and the autoscaling settings. Each container's `imageTag` is the tag CI builds and the prod deploy pulls.

## Deployment Strategy

Following the TAK-NZ pattern, this stack supports both local Docker builds and pre-built ECR images:

- **Development**: Uses local Docker builds from container folders
- **Production**: Uses pre-built images from ECR with tags
- **CloudFront**: Optional CDN for tileserver with global performance benefits

### CPU architecture (Graviton)

All ECS Fargate tasks and all Lambda functions except the two Lambda@Edge functions (which only support x86_64) run
on Graviton (arm64). Every image is built for `linux/arm64`. CI builds them natively on `ubuntu-24.04-arm` runners.
A local deploy with `usePreBuiltImages=false` from an x86 machine builds the images under QEMU emulation, which
needs Docker with arm64 support (`docker run --rm --platform linux/arm64 alpine uname -m` should print `aarch64`)
and is slow for `tileserver-gl`. An image tag in ECR holds one architecture, so changing a container's architecture
requires bumping its `imageTag` in `cdk.json`.

## Prerequisites

1. Base infrastructure must be deployed (`base-infra` stack)
2. Node.js 24 (see `.nvmrc`) and AWS CDK installed
3. AWS credentials configured
4. API keys configured via CDK context (see [API Keys Setup](#api-keys-setup))

## Deployment

```bash
# Install dependencies
npm install

# Deploy to dev-test environment
npm run deploy

# Deploy to production
cdk deploy --context envType=prod

# Deploy with custom API keys
cdk deploy --context envType=dev-test --context apiKeys='["key1","key2"]'

# Deploy with pre-built images (new JSON format - recommended)
cdk deploy --context envType=prod --context usePreBuiltImages=true --context imageTagsJson='{"weather-proxy":"v1.0.0","ais-proxy":"v1.0.0","tileserver-gl":"v1.0.0"}'

# SAR engine (sar-engine/ folder) and terrain-proxy (terrain-proxy/ folder) are Lambda container images: with
# usePreBuiltImages=false (the dev-test default) the deploy builds their images from this repository
BUILDX_NO_DEFAULT_ATTESTATIONS=1 cdk deploy --context envType=dev-test
# (details in docs/SAR_ENGINE.md and docs/TERRAIN_PROXY.md)

# Deploy with pre-built images (legacy individual parameters - still supported)
cdk deploy --context envType=prod --context usePreBuiltImages=true --context weatherProxyImageTag=v1.0.0 --context aisProxyImageTag=v1.0.0 --context tileserverGlImageTag=v1.0.0
```

## Adding New Services

1. Create a new folder for your service (e.g., `my-service/`)
2. Add Dockerfile and application code
3. Update `cdk.json` to include the new container configuration
4. Deploy the stack

**Note**: CI/CD workflows automatically discover and build new containers from `cdk.json` - no manual workflow updates required!

Example container configuration:
```json
"my-service": {
  "enabled": true,
  "path": "/my-service",
  "healthCheckPath": "/my-service/health",
  "port": 8080,
  "cpu": 256,
  "memory": 512,
  "priority": 3
}
```

## Infrastructure Dependencies

This stack imports resources from the base infrastructure:

- **VPC and Subnets** - Network infrastructure
- **ECS Cluster** - Container orchestration
- **SSL Certificate** - HTTPS termination
- **Route53 Hosted Zone** - DNS management
- **ECR Repository** - Container image storage
- **S3 Bucket** - Configuration and logs storage

## Monitoring

- **CloudWatch Logs** - Container logs with configurable retention
- **ALB Access Logs** - Stored in S3 bucket from base infrastructure
- **ECS Service Metrics** - CPU, memory, and task count metrics
- **Health Checks** - ALB and ECS health monitoring

## Security

- **Security Groups** - Restrict traffic between ALB and ECS tasks
- **Private Subnets** - ECS tasks deployed in private subnets
- **IAM Roles** - Least privilege access for ECS tasks
- **HTTPS Only** - HTTP traffic redirected to HTTPS
- **CloudFront** - Additional SSL termination and DDoS protection

## Auto Scaling (Production)

Production environment includes auto scaling based on:
- **CPU Utilization** - Target 70%
- **Memory Utilization** - Target 80%
- **Scale Range** - 1-5 tasks per service

## API Keys Setup

### Option 1: CDK Context (Recommended)
```bash
# Deploy with custom API keys
cdk deploy --context apiKeys='["your-key-1","your-key-2"]'
```

### Option 2: GitHub Actions (CI/CD)
Set `TILESERVER_API_KEYS` secret in GitHub repository settings:
```json
["your-key-1","your-key-2"]
```

### No keys
There are no built-in default keys. If neither option is used, the key list is empty and CloudFront rejects every `/styles/*` request (401 without a key, 403 `Invalid API key` with one).

### Test API Authentication
```bash
# Edit test script with your domain and API key
./tileserver-helper/test-api-auth.sh
```

## Testing

```bash
# Run unit tests
npm test

# Run tests with coverage
npm run test:coverage

# Test API key authentication
./tileserver-helper/test-api-auth.sh

# Test with custom API keys and image tags
cdk deploy --context apiKeys='["test-key"]' --context imageTagsJson='{"weather-proxy":"test-v1.0.0"}'

# Force re-download of MBTiles from S3 (useful when updating tile data): set FORCE_DOWNLOAD=true on the
# tile-downloader container and restart the tileserver service. The monthly LINZ update does this,
# see docs/LINZ_TILES_UPDATE.md

# GitHub Actions deployment uses TILESERVER_API_KEYS secret and imageTagsJson automatically
```

## Development

```bash
# Build TypeScript
npm run build

# Watch for changes
npm run watch

# View CloudFormation diff
npm run diff
```

## License

TAK.NZ is distributed under [AGPL-3.0-only](LICENSE)\
Copyright (C) 2025-2027 - Christian Elsen, Team Awareness Kit New Zealand (TAK.NZ)