# src/app/api/ — documents

**Scope:** document type master data, entity document upload/list/delete, authenticated downloads, project document metadata, and image uploads under `src/app/api/document-master`, `document-upload`, `documents`, `project-docs`, and `uploads`.

Document and image endpoints have distinct storage boundaries. `document-upload` stores real files in `private/documents` and rows in `entity_documents`. `project-docs` stores metadata links only. `uploads` stores public, rasterized images for rich content. Do not treat their permissions or paths as interchangeable.

## Entry points

| Route                                      | Source                                                                                      | Contract                                                                                                    |
| ------------------------------------------ | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `GET/POST/PUT/DELETE /api/document-master` | [document-master/route.js](../../../../../src/app/api/document-master/route.js)             | Document type definitions behind `settings:*`. Hard delete.                                                 |
| `GET /api/documents`                       | [documents/route.js](../../../../../src/app/api/documents/route.js)                         | Compatibility alias that dynamically imports and calls the document-master handlers.                        |
| `POST/GET/DELETE /api/document-upload`     | [document-upload/route.js](../../../../../src/app/api/document-upload/route.js)             | Multipart upload, entity-scoped list, and authorized delete for Project, Purchase Order, Invoice, or Order. |
| `GET /api/document-upload/download`        | [download/route.js](../../../../../src/app/api/document-upload/download/route.js)           | Authenticated download by `?id=`.                                                                           |
| `GET /api/document-upload/download/[id]`   | [download/[id]/route.js](../../../../../src/app/api/document-upload/download/[id]/route.js) | Same download by route param.                                                                               |
| `GET/POST/PUT/DELETE /api/project-docs`    | [project-docs/route.js](../../../../../src/app/api/project-docs/route.js)                   | Project document library metadata, gated by the project `upload_documents` section. No all-project listing. |
| `POST /api/uploads`                        | [uploads/route.js](../../../../../src/app/api/uploads/route.js)                             | Base64 image upload for rich content. Every payload is rasterized to PNG under `public/uploads/`.           |

## Entity documents

`document-upload` accepts `entity_type` values from `ENTITY_RESOURCE_MAP`: `project`, `purchase_order`, `invoice`, and `order`. Only `project` uses project section rights. The others map to `projects`, `purchase_orders`, or `invoices` resource permissions and verify the target row exists and is not soft-deleted.

For a project, upload needs `upload_documents.edit`, list needs `upload_documents.read`, and delete needs `upload_documents.edit`. The resolved stored project id is used, not the raw route identifier.

File acceptance requires both an allowed MIME type and an allowed extension: PDF, DOC, DOCX, PPT/PPTX, XLS/XLSX, JPG/JPEG, PNG. Size is capped at 20 MB. The bytes are also checked with `hasMarkupSignature`, so a renamed HTML or SVG payload cannot be stored.

Stored names are a UUID plus the MIME-derived extension. The original name is reduced with `path.basename` before it reaches the database. Files live under `private/documents`, not `public`. The row in `entity_documents` uses the authenticated uploader.

GET rewrites every returned `file_url` to the authenticated download endpoint, even if the database holds a legacy public URL. DELETE resolves the document entity, re-authorizes, deletes the row, then unlinks the private file and falls back to the legacy public path.

Downloads require a session. Project documents check `upload_documents.read`; other entities check their resource read permission and re-verify the target exists. Responses set `Content-Disposition: attachment` with the original filename and `X-Content-Type-Options: nosniff`. The shared implementation is `handleDocumentDownload` in [src/utils/document-helpers.js](../../../../../src/utils/document-helpers.js).

## Project document metadata

`project-docs` manages `project_documents` rows: name, description, status, `file_url`, `thumb_url`, `doc_master_id`, and metadata JSON. It does not upload or serve bytes.

GET requires `project_id` and returns only that project's rows. POST resolves the project, checks `upload_documents.edit`, and inserts the resolved project id. PUT and DELETE first read the stored document's project id, then authorize that project; an unknown document returns 404 before authorization. There is no all-project listing by design.

The table has no `isDelete` column. Deletion is a hard row delete.

## Image uploads

`uploads` requires `projects:update` and accepts JSON `{ filename, b64 }`. It rejects a declared `Content-Length` above the request ceiling and estimates decoded base64 size before allocating the buffer.

Every accepted payload is decoded by `sharp` with a 40-megapixel input cap, rotated by EXIF, resized to fit 1200×1200, and re-encoded as PNG. A 256×256 thumbnail is also written. The raw uploaded bytes are never stored. An SVG is rendered by librsvg and written only as PNG, so scripts are not persisted.

Output names are `timestamp_sanitized-basename.png` and `timestamp_sanitized-basename-thumb.png` under `public/uploads/`. The route returns public `/uploads/...` URLs and does not create an `entity_documents` row.

## Boundaries and traps

`documents` is only a dynamic-import alias. It has no independent validation or tests; changing document-master changes this endpoint too.

`document-upload` validates MIME and extension together but trusts the client-reported MIME for extension selection. The markup-signature check is the backstop for disguised payloads. Keep both checks when adding a type.

`project-docs` accepts `file_url` from the request without verifying that it points to an uploaded document. It is a metadata library, not a second file validator. If the UI needs protected files, point it at `document-upload` instead.

`project-docs` PUT and DELETE open a connection, read the document, then pass that same connection to `requireProjectAccess`. The access result does not own that connection, and the handler releases it once. GET and POST omit the connection, so `requireProjectAccess` may own and release its own.

`uploads` writes synchronously and catches thumbnail failure silently. A main PNG can exist without a thumbnail while the response still advertises `thumbUrl`.

`document-master` and `documents` are settings data. They do not enforce unique `doc_key` in the route; a database constraint may. Deletion is hard and does not check whether `project_documents` still references the type.

## Proof

[document-upload tests](../../../../../src/app/api/document-upload/route.test.ts) cover project and non-project authorization, disallowed types, private UUID storage, list URL rewriting, owner/delete rules, download denial, missing files, and response headers. They mock the filesystem and database. The upload tests in [uploads/route.test.ts](../../../../../src/app/api/uploads/route.test.ts) prove permission denial, SVG rasterization, non-image rejection, and PNG/thumbnail writes.

## Related context

- [Projects map](projects/README.md) owns project section rights and `upload_documents`.
- [Tickets](tickets.md) stores attachment JSON but does not use this storage path.
- [Reference data](reference-data.md) covers document-master's settings neighbors.
- [Authentication and security](../../../../../CODING_STANDARDS.md#authentication-and-security) owns upload and IDOR requirements.
