# Public Geoscan links

The adapter supports public `https://cloud.geoscan.ru/shared/projects/{access}` and
`https://cloud.geoscan.ru/embedded/projects/{project}/{access}/` links. It never uses
a user's login, Geoscan account, or API key. Revoking public access prevents resolution.
Private projects and projects without a completed `CESIUM_TILES_3TZ`, `CESIUM_TILES`,
or `COPC_LAZ` dataset are rejected. The catalog includes all three supported types;
the viewer displays one selected representation at a time.

Geoscan's API and archive storage do not currently expose CORS headers to other sites.
This server component is therefore required; the Object Storage website alone cannot
serve these links. The browser retains the public project URL and the selected dataset,
and requests archive byte ranges from the adapter. Signed URLs stay on the server, are
renewed before expiration and retried once on expiration. Each response is limited to
1 MiB, and full-archive requests are refused. The viewer reads in 1 MiB windows,
with up to four windows per random-access read in parallel. The adapter coalesces
identical in-flight byte requests and retains up to 32 MiB / 256 ranges for 30 seconds,
scoped to the public access link, dataset and project version. Public-access metadata
is still checked before cache lookup; responses remain `no-store` in the browser.
No model is copied into this repository or uploaded to the viewer's bucket.

The 3TZ client retries the same range at most twice after a transport error or HTTP
429/500/502/503/504, with abortable delays of 500 ms and 1 s. Changing scenes cancels
the backoff. Access errors and changed archives are not retried by this mechanism;
server-side signature renewal remains a separate single retry.

## Unpacked tilesets and COPC point clouds

`CESIUM_TILES` uses `action=resource&source=<public-link>&dataset=<id>&path=<relative-path>`.
The adapter reads files from the selected dataset's tileset directory on the fixed Geoscan
API host. JSON is limited to 4 MiB; binary files require ranges of at most 1 MiB.
Absolute URLs, traversal, encoded separators, and the API's reserved `download` route
are rejected. The browser assembles individual binary resources up to 256 MiB using
bounded requests. A monolithic model must finish downloading its one tile before display.

`COPC_LAZ` obtains a server-side signed URL using `download/presign/tileset.copc.laz`
instead of `tileset.3tz`, then uses the same bounded `action=archive` route. The viewer
reads COPC metadata and selected compressed nodes, decoding them in a dedicated worker
with the laz-perf WebAssembly decoder. It does not download the whole point cloud.

Publish the viewer's generated `copc-worker.js`, shared JavaScript chunks, and
`static/lib/laz-perf/laz-perf.wasm` together. The unhashed worker entry must use
`Cache-Control: no-cache`, like `index.js`; the upload script applies this policy.
Deploy the updated adapter before the viewer so the new client can resolve all formats.

## Presentation tours

`GET /api/geoscan?action=tour&source=<public-link>&dataset=<model-id>` reads the project's
completed GeoJSON presentation layers using the same public-access check as archive reads.
Only layers declared by that project are requested; client-supplied layer URLs are never used.
At most four layers of 4 MiB each and 1,000 points in total are returned. Explicitly non-WGS84
layers are excluded until their CRS is supported. Missing tours return an empty list.

The response contains inert text, individual marker colours (with layer-colour fallback),
visibility, holding time, WGS84 marker coordinates and ECEF camera position/direction/up.
Attachments and signed image URLs are not forwarded. The client applies the same source-to-world
matrix used by the tileset, preserves camera roll, and adds the result to its existing POI/tour
controls. Geoscan uses five-second camera transitions; `ac_duration` becomes the point's holding
time. A missing/failed optional tour does not prevent model rendering. Reads are cancelled or
discarded when the scene changes. The tour is fetched again when reopening the project.

## Local preview

Requires Node 22+ with trusted system certificates for Geoscan and Yandex Object Storage.

```sh
npm run build
npm run serve:geoscan
```

Open `http://127.0.0.1:43498/` and paste a public link into the model URL field, or use
`?load=` with the URL encoded as one query parameter. A project with several models
opens its first ready layer automatically. Use the layer selector in the player to switch models.
A public link with `dataset=<dataset UUID>` opens that layer directly.

The viewer opts into `resolve&view=1` to read the project's saved initial camera. The
adapter reads `/structures` with the same public access link, extracts only the project
root's `defaultPointOfView`, validates its ECEF position/direction/up vectors and caches
the result for 60 seconds. Missing or inaccessible camera data does not fail the model.
The viewer converts this pose with the model's source frame; explicit embed camera
settings take priority. Importing a tour does not automatically replace this initial view.
For a dataset explicitly declared `LOCALCS`, `resolve&view=1` also returns
`localCoordinates: true`. Geoscan renders those source coordinates in ENU at WGS84
longitude 0, latitude 0, height 0 while saving the camera in ECEF. The viewer inverts
that frame first: `(ECEF y, ECEF z, ECEF x - 6378137)` for positions, and the same
axis permutation without translation for direction/up. It does not guess from size.

Run server tests with `node --test server/geoscan.test.mjs`.

## Production

The deployed adapter is `h3d-geoscan-proxy`, function ID `d4eb71kvccndgbgedg7f`.
Its public endpoint is `https://functions.yandexcloud.net/d4eb71kvccndgbgedg7f`.

Deploy `geoscan.mjs`, `geoscan-tour.mjs`, `index.js` and the `certs/` directory together, at the root of a ZIP, to a Node 22+
Yandex Cloud Function with entry point `index.handler`, 256 MiB memory and a 90 second
timeout. No dependencies or cloud credentials are needed by the handler. Enable public
invocation, since the upstream project's public link itself grants access.

Build the viewer with `GEOSCAN_PROXY_URL=https://functions.yandexcloud.net/<function-id>`.
The manual viewer deployment workflow reads this value from the repository variable
`GEOSCAN_PROXY_URL`. An ordinary web server can instead mount `createGeoscanHandler()`
at `/api/geoscan`; in that case no build variable is required.

CORS defaults to the exact production viewer origin,
`https://playcanvasviewer.website.yandexcloud.net`. To host the viewer on other domains,
set `GEOSCAN_ALLOWED_ORIGINS` to their comma-separated origins (no paths or trailing slash).
Foreign browser origins, including `null`, receive 403 before any upstream requests.
Local preview permits only its own loopback origins. Embedding our hosted player in an
iframe still uses the player's origin and does not require adding the embedding website.
Requests without Origin are supported for same-origin use and server clients: CORS is
a browser restriction, not authentication or protection against direct scripted traffic.

The server only accepts the fixed Geoscan host and public UUID routes. Upstream API
redirects to sign-in are refused, archive URLs must be HTTPS Yandex Object Storage,
and only one bounded byte range is forwarded. The adapter responds with CORS headers
and exposes archive validators, so changing the model during a session is detected by
the archive reader instead of mixing bytes from different versions.

The Geoscan endpoints are the public web application's current API rather than a
versioned integration contract; changes there may require an adapter update.

## Upstream TLS chain

Geoscan currently presents a Russian Trusted CA certificate and does not send its
intermediate. `certs/geoscan-ca.pem` contains the official root and both intermediates,
downloaded with HTTPS verification from the links published by Gosuslugi:

- https://gu-st.ru/content/lending/russian_trusted_root_ca_pem.crt
- https://gu-st.ru/content/lending/russian_trusted_sub_ca_pem.crt
- https://gu-st.ru/content/lending/russian_trusted_sub_ca_2024_pem.crt

SHA-256 fingerprints, in the same order:

```text
D26D2D0231B7C39F92CC738512BA54103519E4405D68B5BD703E9788CA8ECF31
BBBDE2103E790B999EC62BD03CF625A5A2E7C316E10AFE6A490EEDEAD8B3FD9B
2155785036C900DBB5F1BB2A1569C80C55595BD6BF94867A29BBDDBC7D88A3F2
```

These certificates are used only for HTTPS requests to `cloud.geoscan.ru`. The
adapter keeps certificate and hostname verification enabled; it does not change
the operating system trust store or the process-wide TLS defaults.


## Versioned warm caches

The viewer requests `resolve&versions=1` to receive each public dataset's `dataUid`
as an opaque `version` field. Archive/resource reads pin that generation using
`version=<value>`; a mismatch returns `model_changed` / HTTP 409 before bytes are read.
Older resolve callers keep the previous response shape. This prevents prefetched
content from a previous publication being reused with new archive offsets.
