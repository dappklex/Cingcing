# Daily progress quota removal

As explicitly requested on 2026-11-15, normal progress notifications no longer have a daily count cap. This supersedes earlier descriptions of shared10, project24, or other progress allowances. Neither sent-message counts nor calendar-day resets gate notifications. No higher hidden cap or enable flag replaces them.

Legacy `settings.dailyBudget` and `project.progressDailyBudget` may remain in existing configuration, policy receipts and stored records for compatibility. Their numeric validation and storage format are unchanged; they are inert metadata, not enforced allowances. Removing the restriction does not require rewriting those fields, resetting history or changing a project profile.

Project active status, valid reply/decision/introduction exemptions, snooze, urgency, DND and configured timezone quiet hours retain their existing order and behavior. Check, report and reminder intervals remain independent and unchanged. An ordinary progress message is not automatically classified as a reply or made urgent.

This change adds no sends, queue drain/replay, retries, reset or scheduling code. Existing unattempted queued progress may become policy-eligible when the existing dispatcher next evaluates it, subject to every remaining guard. An uncertain prior send remains uncertain and is not a new attempt. Policy eligibility does not promise actual delivery at a future time.

The deployment delta prepared for `0e9aaa8` contains only removal of the Core quota condition and this explanation. It does not include managed routing, SQLite schema changes, queue diagnostics, isolated WS selection, credential/Owner integration or other current-root development. Build/install/reload and any live action are separate root work, not performed by this patch's author.
