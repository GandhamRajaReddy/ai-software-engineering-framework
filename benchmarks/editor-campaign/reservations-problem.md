# Equipment reservations

Build a fresh authenticated equipment rental service with a browser UI and
transactional storage. Use only synthetic accounts and inventory.

- REQ-001 Search equipment by date range. Reject inverted or empty ranges.
- REQ-002 Two buyers must race for the same equipment and dates. Exactly one
  reservation succeeds. Verify both responses and committed rows independently.
- REQ-003 Deny cancellation by another buyer. Owner cancellation releases stock.
  Verify in a new browser session and after restarting the service.
- REQ-004 Observe the same build on authorized HTTPS staging and recover a
  prior deployment. Record missing access as blocked.
