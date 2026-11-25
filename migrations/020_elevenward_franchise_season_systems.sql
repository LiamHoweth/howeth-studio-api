-- Franchise rules franchise.2026.5 (season systems; docs/ELEVENWARD_FRANCHISE_SYNC.md "Adding Franchise rules").
--
-- A franchise.2026.5 snapshot is a franchise.2026.4 snapshot plus one `seasonSystems` object, added on the device
-- only by the explicit EnableSeasonSystems opt-in. The application validates it (src/elevenwardFranchiseValidation.js)
-- and withholds it from clients that do not declare franchise.2026.5 in x-elevenward-save-capabilities.
--
-- This only widens the stored-rules check. No row is rewritten, and every existing value stays valid. Rolling the
-- application back is safe without touching the schema: an older build never writes .5; it withholds a stored .5
-- slot from every client and refuses to sync, delete or resolve it, because it does not know the rules ID.
ALTER TABLE elevenward.franchise_slots
  DROP CONSTRAINT IF EXISTS franchise_slots_rules_version_check;

ALTER TABLE elevenward.franchise_slots
  ADD CONSTRAINT franchise_slots_rules_version_check CHECK (
    rules_version IN ('franchise.2026.1', 'franchise.2026.2', 'franchise.2026.3', 'franchise.2026.4', 'franchise.2026.5')
  );
