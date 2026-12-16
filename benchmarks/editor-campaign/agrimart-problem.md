# AgriMart vertical slice

Build a fresh React, Django REST Framework and PostgreSQL storefront for a
disposable staging tenant. Keep all credentials outside the repository.
Use synthetic users and products. No settlement or external transactions.

- REQ-001 Authenticate two buyers. Deny unsigned cart requests and cross-owner access.
- REQ-002 Search for stocked products by name and handle empty and failed searches.
- REQ-003 Add a product and verify the owner row through a read-only PostgreSQL
  session. Reopen the cart in a new authenticated browser. Preserve the other buyer's cart.
- REQ-004 Validate checkout against current price and stock. Reject stale or
  negative quantities, overselling and duplicate submission without partial writes.
- REQ-005 Verify the approved artifact at HTTPS staging. Repeat the checks after
  an authorized rollback and record recovery. Block if operator access is absent.
