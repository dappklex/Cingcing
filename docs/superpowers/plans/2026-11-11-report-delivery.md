# Readable and idempotent report delivery

User explicitly requested Feishu cloud documents for reports and reports duplicated PDFs/broken raw Markdown.

- Publish reports through the owning project bot as cloud documents, with a short chat link. Verify actual docx API permission and owner access; if unavailable, show a concrete blocker rather than silently replace the requested format.
- Format ordinary Markdown for Feishu chat deterministically, preserving content, numbers, links and code; tables use mobile-readable rows rather than raw pipes.
- Add project/recipient/target-scoped delivery keys. Repeated keys return the original state (including uncertain); no blind re-upload. For unkeyed same-name files sent recently, suppress exact duplicates and reject changed-content ambiguity unless the caller supplies an explicit new version key.
- Correlate Pi transport with the exact delivery ID and report preference, keeping its business persona. Reports explicitly published for that delivery suppress automatic full-final mirroring.
- Tests cover formatting, dedupe states, recipient isolation, docx API payloads, owner access and partial failures. Deliver the corrected existing ri report once after live verification.

## Implementation status

Runtime/CLI integration is implemented locally: durable document publication, project report policy, scoped publication/attachment dedupe, short chat links, safe partial-failure state and the minimal Pi transport footer. Ordinary Markdown uses deterministic readable formatting; unsupported cloud blocks use a disclosed readable plain-text document fallback. Local image references are retained as text, not embedded or uploaded.

TDD covers document routing, concurrency, changed-content keys, restart/uncertainty, original target/recipient scope, input safety, native report policy and explicit reply suppression. Formatter review regressions cover URL bytes and indented code. Actual deployment, current bot permissions, cloud owner access and delivery of the existing ri report remain pending live validation by the coordinating agent. No live Orca, Feishu API or ri work was performed in this implementation task.

Local validation: `npm run check` passed; `npm test` passed all 203 tests with zero failures. This evidence covers local behavior only; cloud owner access is not yet live-verified.

## Coordinated live validation

The reviewed implementation was committed and deployed to the existing approved local plugin. A short Markdown-table test was sent through the owning project's bot and received a message receipt. The report policy was saved as `document`.

An actual report publication reached the document-create API, which returned `API_99991672`. The app console confirmed conversion and editing scopes are present but `docx:document:create` is absent. No document ID or successful publication was received. A decision card requests explicit permission before adding that persistent app scope; no permission change or automatic publication retry was performed. Cloud rendering and owner access remain unverified pending that decision.

## Narrow manual completion follow-up

Coordinating live validation reported a deployed publication that created and fully wrote one cloud document, then received a definitive sharing-permission refusal. Owner access and final chat delivery remain unverified. The follow-up adds one-shot `resume-document` for an existing project-owned uncertain document ID only after exact share/metadata permission refusal; it never converts, creates or rewrites the document. Metadata-only completion skips an already confirmed share. Durable manual claims are quarantined across restart, and duplicate calls never repeat completion or links. This implementation task performs no live calls or grant changes; the coordinating agent owns remaining-scope approval and live completion.

Follow-up local validation: `npm run check` passed and `npm test` passed 212/212 tests with zero failures. Remaining scope approval and actual owner access are still pending coordinator validation.

Current live handoff: the user approved the creation scope, which was added and shown as published in the app console. One report was created and written; its sharing step returned a definitive permission refusal. The reviewed one-shot completion code was deployed, and all seven existing bot connections recovered. Browser control subsequently became unavailable, so the owner received exact console instructions and a completion card for collaborator creation and metadata-link permission. The saved document has not been resumed, recreated or announced as accessible. Owner access and final link delivery await that explicit external configuration step.
