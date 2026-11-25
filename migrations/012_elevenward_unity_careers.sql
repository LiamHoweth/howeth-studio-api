-- Unity 2.0 careers (rules 2026.6/2026.7) use the existing contracts: career
-- IDs stay canonical UUIDs in every career-keyed table (Unity creates UUIDv4 IDs
-- and re-identifies its older "career-<hex>" careers on the device), so no
-- column changes here.
--
-- Rules identifiers are now an allowlist (2026.1-2026.7). Public board rows are
-- derived data, recomputed from the owning career on every sync, so rows under
-- any other label (only creatable before by direct submission) are removed, and
-- the public partitions accept only the reviewed labels from now on. Ranked
-- eligibility (simulation-only rules) is enforced by the application on every
-- publish and read. Career slots and archives are players' saves and are never
-- rewritten here; an unknown label is simply withheld from every client.
DELETE FROM elevenward.leaderboard_submissions
WHERE rules_version NOT IN ('2026.1', '2026.2', '2026.3', '2026.4', '2026.5', '2026.6', '2026.7');
ALTER TABLE elevenward.leaderboard_submissions
  ADD CONSTRAINT elevenward_leaderboard_rules_version_known CHECK (
    rules_version IN ('2026.1', '2026.2', '2026.3', '2026.4', '2026.5', '2026.6', '2026.7')
  );
