# Vessel Types

How the ais-proxy gets a vessel's AIS type code (`TYPE`) and how the codes read.

## Where a type comes from

1. **AIS static data** from the vessel itself (ShipStaticData, message 5 or 24). The type is a numeric AIS code.
2. **Open Waters REST** (`GET /v1/vessels`). Types are numeric AIS codes and are used as they are. They fill a vessel whose type is missing or 0.
3. **Marinesia** (`/api/v2/vessel/area`). Marinesia returns the type as text, which the proxy maps to an AIS code with `MARINESIA_TYPE_MAP` in `ais-proxy/server.js`.
4. **Identity store**. A type learned from any source above is kept in `/data/vessel-identity.json` and restored when the vessel is seen again (see [NAME_LOOKUP.md](NAME_LOOKUP.md)).

A type that a source supplies never replaces one that is already set. A type of `0` or `null` counts as missing.

## Marinesia type mapping

The lookup is case insensitive. Text that is not in the table gives no type (`null`), and the vessel keeps whatever type it already had.

| Marinesia type | AIS Code | AIS Description |
|----------------|----------|-----------------|
| Tanker | 80 | Tanker, all ships of this type |
| Cargo | 70 | Cargo, all ships of this type |
| Passenger | 60 | Passenger, all ships of this type |
| Fishing | 30 | Fishing |
| Tug | 52 | Tug |
| Towing | 52 | Tug |
| Pilot | 50 | Pilot Vessel |
| Pleasure Craft | 37 | Pleasure Craft |
| Sailing | 36 | Sailing |
| Military | 35 | Military ops |
| High Speed Craft | 40 | High speed craft |
| Search and Rescue | 51 | Search and Rescue vessel |
| Law Enforcement | 55 | Law Enforcement |
| Dredging | 33 | Dredging or underwater ops |
| Diving | 33 | Dredging or underwater ops |
| Supply Ship | 79 | Cargo, no additional info |
| Wing in Ground (WIG) | 20 | Wing in ground |
| Port Tender | 53 | Port tender |
| Anti-Pollution | 54 | Anti-pollution equipment |
| Medical | 58 | Medical transports |

## AIS Type Code Reference

| Code | Description |
|------|-------------|
| 0 | Not available |
| 20 | Wing in ground |
| 30 | Fishing |
| 33 | Dredging or underwater ops |
| 35 | Military ops |
| 36 | Sailing |
| 37 | Pleasure Craft |
| 40 | High speed craft |
| 50 | Pilot Vessel |
| 51 | Search and Rescue vessel |
| 52 | Tug |
| 53 | Port tender |
| 54 | Anti-pollution equipment |
| 55 | Law Enforcement |
| 57 | Spare - Local Vessel |
| 58 | Medical transports |
| 60 | Passenger, all ships of this type |
| 70 | Cargo, all ships of this type |
| 79 | Cargo, no additional info |
| 80 | Tanker, all ships of this type |

## Adding a Marinesia type

1. Choose the AIS code from the reference above.
2. Add the lowercase text to `MARINESIA_TYPE_MAP` in `ais-proxy/server.js`.
3. Update the table in this document.

## Data Sources

- **AIS Type Codes**: Based on the ITU-R M.1371-5 standard
- **Marinesia types**: Observed from API responses (not documented by Marinesia)
