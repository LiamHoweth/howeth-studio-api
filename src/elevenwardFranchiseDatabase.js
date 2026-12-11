// Franchise cloud saves: storage, compare-and-swap revisions, conflicts and deletion
// (contract elevenward-franchise-sync/1, docs/ELEVENWARD_FRANCHISE_SYNC.md).
//
// Mirrors the Career slot conventions (account lock, bounded idempotency, remote revision CAS, exact conflict
// checksum, one pending conflict per slot, deletion cascades) in Franchise's own tables. A conflict is resolved by
// choosing one whole snapshot; worlds, squads, economies and weeks are never merged.
import {
  FRANCHISE_PROVENANCE_POLICY,
  franchiseRulesOrdinal,
  sameContentPin,
  validateFranchiseSource
} from "./elevenwardFranchiseValidation.js";

const refusal = (status, code, error) => Object.freeze({ status, body: Object.freeze({ error, code }) });

export const FRANCHISE_REQUIRES_NEWER_CLIENT = refusal(409, "franchise_requires_newer_client",
  "This Franchise slot holds a save made by a newer version of Elevenward.");
export const FRANCHISE_CAPABILITY_REQUIRED = refusal(422, "franchise_capability_required",
  "Declare the Franchise rules this client executes before uploading a Franchise save.");
export const FRANCHISE_SLOT_HOLDS_OTHER_SAVE = refusal(409, "franchise_slot_holds_other_save",
  "This cloud slot holds a different Franchise. Delete it explicitly before saving another one here.");
export const FRANCHISE_IN_OTHER_SLOT = refusal(422, "franchise_in_other_slot",
  "This Franchise is already saved in another cloud slot.");
export const FRANCHISE_RULES_DOWNGRADE = refusal(409, "franchise_rules_downgrade",
  "This Franchise was saved under newer rules; an older copy cannot replace it.");
export const FRANCHISE_SNAPSHOT_NOT_NEWER = refusal(409, "franchise_snapshot_not_newer",
  "The cloud already holds this Franchise at the same or a later save revision with different data.");
export const FRANCHISE_PIN_CHANGED = refusal(409, "franchise_pin_changed",
  "A Franchise's recorded content binding cannot be dropped or changed.");

const iso = (value) => new Date(value).toISOString();
const isFranchiseInOtherSlot = (error) =>
  error?.code === "23505" && error?.constraint === "franchise_slots_account_franchise_key";

function provenance(contentPin, pinSource) {
  return { policy: FRANCHISE_PROVENANCE_POLICY, contentPin: contentPin ?? null, pinSource: pinSource ?? null, attested: false };
}

/** The indexed summary stored beside each side of a conflict. */
function metaOf(value) {
  return {
    franchiseId: value.franchiseId,
    schemaVersion: value.schemaVersion,
    rulesVersion: value.rulesVersion,
    snapshotRevision: value.snapshotRevision,
    season: value.season,
    week: value.week,
    seasonComplete: value.seasonComplete,
    clubId: value.clubId,
    sha256: value.sha256,
    contentPin: value.contentPin ?? null,
    pinSource: value.pinSource ?? null
  };
}

function rowMeta(row) {
  return {
    franchiseId: row.franchise_id,
    schemaVersion: Number(row.schema_version),
    rulesVersion: row.rules_version,
    snapshotRevision: Number(row.snapshot_revision),
    season: Number(row.season),
    week: Number(row.week),
    seasonComplete: row.season_complete,
    clubId: row.club_id,
    sha256: row.snapshot_sha256,
    contentPin: row.content_pin ?? null,
    pinSource: row.pin_source ?? null
  };
}

export function franchiseSlotResponse(row, { includeSnapshot = false } = {}) {
  if (!row) return null;
  return {
    slotIndex: Number(row.slot_index),
    franchiseId: row.franchise_id,
    schemaVersion: Number(row.schema_version),
    rulesVersion: row.rules_version,
    snapshotRevision: Number(row.snapshot_revision),
    season: Number(row.season),
    week: Number(row.week),
    seasonComplete: row.season_complete,
    clubId: row.club_id,
    sha256: row.snapshot_sha256,
    revision: Number(row.revision),
    clientUpdatedAt: iso(row.client_updated_at),
    serverUpdatedAt: iso(row.server_updated_at),
    provenance: provenance(row.content_pin, row.pin_source),
    ...(includeSnapshot ? { snapshot: row.snapshot_source } : {})
  };
}

function side(meta, source, { includeSnapshot }) {
  if (!meta) return null;
  const { contentPin, pinSource, ...summary } = meta;
  return { ...summary, provenance: provenance(contentPin, pinSource), ...(includeSnapshot ? { snapshot: source } : {}) };
}

export function franchiseConflictResponse(row, { includeSnapshots = false } = {}) {
  if (!row) return null;
  return {
    conflictId: row.id,
    slotIndex: Number(row.slot_index),
    baseRevision: Number(row.base_revision),
    remoteRevision: Number(row.remote_revision),
    status: row.status,
    resolution: row.resolution ?? null,
    createdAt: iso(row.created_at),
    resolvedAt: row.resolved_at ? iso(row.resolved_at) : null,
    local: side(row.local_meta, row.local_source, { includeSnapshot: includeSnapshots }),
    remote: side(row.remote_meta, row.remote_source, { includeSnapshot: includeSnapshots })
  };
}

const SLOT_COLUMNS = `slot_index, franchise_id, schema_version, rules_version, snapshot_revision, season, week,
  season_complete, club_id, snapshot_sha256, content_pin, pin_source, revision, client_updated_at, server_updated_at`;

/** A refusal for a client that cannot execute the stored copy or a pending conflict side, or null. */
function accessRefusal(supports, { current = null, pending = null }) {
  if (!supports) return null;
  if (pending && ((pending.local_meta && !supports(pending.local_meta)) ||
      (pending.remote_meta && !supports(pending.remote_meta)))) return FRANCHISE_REQUIRES_NEWER_CLIENT;
  if (current && !supports(rowMeta(current))) return FRANCHISE_REQUIRES_NEWER_CLIENT;
  return null;
}

/**
 * Same-save continuity checks against the stored copy (the Unity store's own rules): never a different save at a
 * matching base, never older rules, never an older or diverged save revision, never a dropped or changed pin.
 * Returns a refusal, `"unchanged"` for an exact re-upload, or null.
 */
function continuityRefusal(current, incoming, { allowReplace = false } = {}) {
  if (!current) return null;
  if (current.franchise_id !== incoming.franchiseId) return allowReplace ? null : FRANCHISE_SLOT_HOLDS_OTHER_SAVE;
  if (franchiseRulesOrdinal(incoming.rulesVersion) < franchiseRulesOrdinal(current.rules_version)) return FRANCHISE_RULES_DOWNGRADE;
  if (current.content_pin && !sameContentPin(current.content_pin, incoming.contentPin)) return FRANCHISE_PIN_CHANGED;
  const storedRevision = Number(current.snapshot_revision);
  // An exact re-upload is a no-op only with the same claim; a claim is attached with a new save, never afterwards.
  if (incoming.snapshotRevision === storedRevision && incoming.sha256 === current.snapshot_sha256 &&
      (current.content_pin ? true : incoming.contentPin == null)) return "unchanged";
  if (incoming.snapshotRevision <= storedRevision) return FRANCHISE_SNAPSHOT_NOT_NEWER;
  return null;
}

async function upsertSlot(client, accountId, slotIndex, value, revision) {
  const saved = await client.query(
    `INSERT INTO elevenward.franchise_slots
       (account_id, slot_index, franchise_id, schema_version, rules_version, snapshot_revision, season, week,
        season_complete, club_id, snapshot_source, snapshot_sha256, content_pin, pin_source, revision, client_updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15,$16)
     ON CONFLICT (account_id, slot_index) DO UPDATE SET
       franchise_id=EXCLUDED.franchise_id, schema_version=EXCLUDED.schema_version,
       rules_version=EXCLUDED.rules_version, snapshot_revision=EXCLUDED.snapshot_revision,
       season=EXCLUDED.season, week=EXCLUDED.week, season_complete=EXCLUDED.season_complete,
       club_id=EXCLUDED.club_id, snapshot_source=EXCLUDED.snapshot_source,
       snapshot_sha256=EXCLUDED.snapshot_sha256, content_pin=EXCLUDED.content_pin,
       pin_source=EXCLUDED.pin_source, revision=EXCLUDED.revision,
       client_updated_at=EXCLUDED.client_updated_at, server_updated_at=now()
     RETURNING ${SLOT_COLUMNS}`,
    [accountId, slotIndex, value.franchiseId, value.schemaVersion, value.rulesVersion, value.snapshotRevision,
      value.season, value.week, value.seasonComplete, value.clubId, value.source, value.sha256,
      value.contentPin ? JSON.stringify(value.contentPin) : null, value.pinSource, revision, value.updatedAt]
  );
  return saved.rows[0];
}

async function insertConflict(client, accountId, slotIndex, baseRevision, local, current) {
  const result = await client.query(
    `INSERT INTO elevenward.franchise_conflicts
       (account_id, slot_index, base_revision, remote_revision, local_source, local_sha256, local_meta,
        local_client_updated_at, remote_source, remote_sha256, remote_meta)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11::jsonb)
     RETURNING *`,
    [accountId, slotIndex, baseRevision, Number(current?.revision ?? 0),
      local?.source ?? null, local?.sha256 ?? null, local ? JSON.stringify(metaOf(local)) : null, local?.updatedAt ?? null,
      current?.snapshot_source ?? null, current?.snapshot_sha256 ?? null,
      current ? JSON.stringify(rowMeta(current)) : null]
  );
  return result.rows[0];
}

async function remember(client, accountId, request, status, body) {
  await client.query(
    `INSERT INTO elevenward.franchise_idempotency_keys
       (account_id, idempotency_key, request_hash, response_status, response_body)
     VALUES ($1,$2,$3,$4,$5::jsonb)`,
    [accountId, request.idempotencyKey, request.requestHash, status, JSON.stringify(body)]
  );
}

export function createElevenwardFranchiseDatabase(requirePool) {
  async function transaction(work) {
    const client = await requirePool().connect();
    try {
      await client.query("BEGIN");
      const value = await work(client);
      await client.query("COMMIT");
      return value;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  // Every Franchise mutation serializes on the account row, then the pending conflict, then the slot.
  async function lockSlot(client, accountId, slotIndex) {
    await client.query("SELECT id FROM elevenward.accounts WHERE id=$1 FOR UPDATE", [accountId]);
    const pending = await client.query(
      `SELECT * FROM elevenward.franchise_conflicts
       WHERE account_id=$1 AND slot_index=$2 AND status='pending' FOR UPDATE`,
      [accountId, slotIndex]
    );
    const current = await client.query(
      "SELECT * FROM elevenward.franchise_slots WHERE account_id=$1 AND slot_index=$2 FOR UPDATE",
      [accountId, slotIndex]
    );
    return { pending: pending.rows[0] ?? null, current: current.rows[0] ?? null };
  }

  return {
    async listFranchiseSlots(accountId) {
      const result = await requirePool().query(
        `SELECT ${SLOT_COLUMNS} FROM elevenward.franchise_slots WHERE account_id=$1 ORDER BY slot_index`,
        [accountId]
      );
      return result.rows;
    },

    async getFranchiseSlot(accountId, slotIndex) {
      const result = await requirePool().query(
        `SELECT ${SLOT_COLUMNS}, snapshot_source FROM elevenward.franchise_slots WHERE account_id=$1 AND slot_index=$2`,
        [accountId, slotIndex]
      );
      return result.rows[0] ?? null;
    },

    async syncFranchise(accountId, request, { supports = null } = {}) {
      try {
        return await transaction(async (client) => {
          await client.query("SELECT id FROM elevenward.accounts WHERE id=$1 FOR UPDATE", [accountId]);
          const replay = await client.query(
            `SELECT request_hash, response_status, response_body FROM elevenward.franchise_idempotency_keys
             WHERE account_id=$1 AND idempotency_key=$2 AND expires_at > now()`,
            [accountId, request.idempotencyKey]
          );
          if (replay.rowCount) {
            if (replay.rows[0].request_hash !== request.requestHash) {
              const error = new Error("Idempotency key was reused for a different request");
              error.code = "IDEMPOTENCY_MISMATCH";
              throw error;
            }
            return { replay: true, status: replay.rows[0].response_status, body: replay.rows[0].response_body };
          }
          // A client must declare the rules it uploads; it can then never upload a save it cannot reopen.
          if (supports && !supports(request)) return { status: FRANCHISE_CAPABILITY_REQUIRED.status, body: { ...FRANCHISE_CAPABILITY_REQUIRED.body } };
          const { pending, current } = await lockSlot(client, accountId, request.slotIndex);
          // Refusals are not cached: the same request succeeds after an update or an explicit delete.
          const access = accessRefusal(supports, { current, pending });
          if (access) return { status: access.status, body: { ...access.body } };
          if (pending) {
            const body = { conflict: franchiseConflictResponse(pending) };
            await remember(client, accountId, request, 409, body);
            return { status: 409, body };
          }
          if ((current && Number(current.revision) !== request.baseRevision) || (!current && request.baseRevision !== 0)) {
            const body = { conflict: franchiseConflictResponse(await insertConflict(client, accountId, request.slotIndex,
              request.baseRevision, request, current)) };
            await remember(client, accountId, request, 409, body);
            return { status: 409, body };
          }
          const continuity = continuityRefusal(current, request);
          if (continuity === "unchanged") {
            const body = { slot: franchiseSlotResponse(current), unchanged: true };
            await remember(client, accountId, request, 200, body);
            return { status: 200, body };
          }
          if (continuity) return { status: continuity.status, body: { ...continuity.body } };
          const saved = await upsertSlot(client, accountId, request.slotIndex, request, Number(current?.revision ?? 0) + 1);
          const body = { slot: franchiseSlotResponse(saved), unchanged: false };
          await remember(client, accountId, request, 200, body);
          return { status: 200, body };
        });
      } catch (error) {
        if (isFranchiseInOtherSlot(error)) return { status: FRANCHISE_IN_OTHER_SLOT.status, body: { ...FRANCHISE_IN_OTHER_SLOT.body } };
        throw error;
      }
    },

    async deleteFranchiseSlot(accountId, slotIndex, baseRevision, { supports = null } = {}) {
      return transaction(async (client) => {
        const { pending, current } = await lockSlot(client, accountId, slotIndex);
        const access = accessRefusal(supports, { current, pending });
        if (access) return { status: access.status, body: { ...access.body } };
        if (pending) return { status: 409, body: { conflict: franchiseConflictResponse(pending) } };
        if (!current) return { status: 204, body: null };
        if (Number(current.revision) !== baseRevision) {
          const conflict = await insertConflict(client, accountId, slotIndex, baseRevision, null, current);
          return { status: 409, body: { conflict: franchiseConflictResponse(conflict) } };
        }
        await client.query("DELETE FROM elevenward.franchise_slots WHERE account_id=$1 AND slot_index=$2", [accountId, slotIndex]);
        return { status: 204, body: null };
      });
    },

    async listFranchiseConflicts(accountId, slotIndex) {
      const result = await requirePool().query(
        `SELECT * FROM elevenward.franchise_conflicts
         WHERE account_id=$1 AND slot_index=$2 AND status='pending' ORDER BY created_at DESC`,
        [accountId, slotIndex]
      );
      return result.rows;
    },

    /**
     * Resolves the pending conflict by choosing one whole side. `latestLocal` (choice local only) replaces the
     * conflict's local copy with a newer descendant of the same save. Returns `{ status, body }`.
     */
    async resolveFranchiseConflict(accountId, slotIndex, conflictId, resolution, { supports = null } = {}) {
      try {
        return await transaction(async (client) => {
          const { pending, current } = await lockSlot(client, accountId, slotIndex);
          if (!pending || pending.id !== conflictId) return { status: 404, body: { error: "Pending conflict not found" } };
          const access = accessRefusal(supports, { current, pending });
          if (access) return { status: access.status, body: { ...access.body } };
          const currentRevision = Number(current?.revision ?? 0);
          const unchangedRemote = current ? current.snapshot_sha256 === pending.remote_sha256 : pending.remote_sha256 == null;
          if (!unchangedRemote || currentRevision !== Number(pending.remote_revision) ||
              resolution.expectedRemoteRevision !== currentRevision) {
            return { status: 409, body: { error: "conflict_remote_changed", code: "conflict_remote_changed" } };
          }
          let slot = current;
          if (resolution.choice === "local") {
            let selected = null;
            if (pending.local_source != null) {
              const original = validateFranchiseSource(pending.local_source);
              if (!original) throw new Error("Stored Franchise conflict holds an invalid snapshot");
              selected = { ...original, source: pending.local_source, updatedAt: iso(pending.local_client_updated_at),
                contentPin: pending.local_meta.contentPin ?? null, pinSource: pending.local_meta.pinSource ?? null };
            }
            if (resolution.latestLocal) {
              const latest = resolution.latestLocal;
              if (!selected || latest.franchiseId !== selected.franchiseId ||
                  franchiseRulesOrdinal(latest.rulesVersion) < franchiseRulesOrdinal(selected.rulesVersion) ||
                  latest.snapshotRevision < selected.snapshotRevision ||
                  (selected.contentPin && !sameContentPin(selected.contentPin, latest.contentPin))) {
                return { status: 422, body: { error: "conflict_local_snapshot_mismatch", code: "conflict_local_snapshot_mismatch" } };
              }
              if (supports && !supports(latest)) return { status: FRANCHISE_CAPABILITY_REQUIRED.status, body: { ...FRANCHISE_CAPABILITY_REQUIRED.body } };
              selected = latest;
            }
            if (selected == null) {
              await client.query("DELETE FROM elevenward.franchise_slots WHERE account_id=$1 AND slot_index=$2", [accountId, slotIndex]);
              slot = null;
            } else {
              // Choosing local may replace a different Franchise (that is the user's explicit choice), but never
              // continues the same save under older rules or with a different content binding.
              const continuity = continuityRefusal(current, selected, { allowReplace: true });
              if (continuity && continuity !== "unchanged" && continuity !== FRANCHISE_SNAPSHOT_NOT_NEWER) {
                return { status: continuity.status, body: { ...continuity.body } };
              }
              slot = await upsertSlot(client, accountId, slotIndex, selected, Number(pending.remote_revision) + 1);
            }
          }
          await client.query(
            `UPDATE elevenward.franchise_conflicts SET status='resolved', resolution=$2, resolved_at=now() WHERE id=$1`,
            [conflictId, resolution.choice]
          );
          return { status: 200, body: { slot: franchiseSlotResponse(slot), resolution: resolution.choice } };
        });
      } catch (error) {
        if (isFranchiseInOtherSlot(error)) return { status: FRANCHISE_IN_OTHER_SLOT.status, body: { ...FRANCHISE_IN_OTHER_SLOT.body } };
        throw error;
      }
    }
  };
}
