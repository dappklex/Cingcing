# Readable and idempotent report delivery

User explicitly requested Feishu cloud documents for reports and reports duplicated PDFs/broken raw Markdown.

- Publish reports through the owning project bot as cloud documents, with a short chat link. Check actual docx API permissions and distinguish verified owner access from unavailable collaborator evidence. Preserve the requested format; never substitute a PDF. A definite optional share-scope refusal may still deliver a neutral link with unverified API access recorded.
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


## Corrected live access evidence

The preceding manual-permission handoff is superseded. The coordinating agent read both projects' actual messages and compared the successful workflow. The other project created its document through the logged-in Feishu client; its bot sent only the resulting URL. That success does not demonstrate document-API collaborator permissions.

The owner's logged-in Feishu client opened the existing report and displayed its full body; its chat card explicitly indicated that the owner can read it. The same existing report link was delivered through the owning project bot. No replacement document or PDF was created. The redundant permission-completion card was cancelled. The current report uses readable plain text; local chart references are not embedded images.

A read-only app inspector confirmed create/write/convert and metadata scopes. Collaborator listing remained unknown because that API scope was unavailable. An unavailable collaborator API is not evidence that the owner lacks read access. Delivery must keep that uncertainty distinct from a verified grant, without requesting additional app scopes solely to satisfy the optional API check.

During native-client verification, the coordinating agent mistakenly entered the URL through global search, triggering the client's enterprise-search assistant. This was disclosed to the user. That assistant's analysis is separate from the project agent's work; subsequent access checks use the exact chat link or an existing document tab.


## Reconciled report and bounded panel validation

The scoped follow-up was independently reviewed, committed, built and reloaded into the existing approved development plugin. Fresh full tests passed 231/231; schema/syntax, diff and local UI harness checks passed. The panel snapshot now returns a bounded display projection with authoritative full-state counts. The live response, previously rejected above the host limit, loaded successfully at roughly 180 KB. Full Store and CLI history remain unchanged.

The existing report was completed once using its saved document ID. Its definite optional sharing-scope refusal remained recorded as ownerAccess=unverified, independently of the native-client reading proof above. Metadata was read successfully. Completion reused the existing confirmed short-link reply, its external message ID and original sent timestamp; it did not create or rewrite a document, send another link, or generate a PDF. The original document delivery is now recorded as sent. No extra app scopes were added.
