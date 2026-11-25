// Franchise cloud save routes (contract elevenward-franchise-sync/1, docs/ELEVENWARD_FRANCHISE_SYNC.md). They use
// the existing account session, client gate, rate limits and database pool; nothing here creates another one.
import {
  FRANCHISE_SLOT_COUNT,
  validateFranchiseResolution,
  validateFranchiseSyncRequest
} from "./elevenwardFranchiseValidation.js";
import {
  FRANCHISE_REQUIRES_NEWER_CLIENT,
  franchiseConflictResponse,
  franchiseSlotResponse
} from "./elevenwardFranchiseDatabase.js";

const UPLOAD_ERRORS = Object.freeze({
  invalid: { status: 400, body: { error: "Invalid Franchise save request", code: "franchise_invalid" } },
  checksum_mismatch: { status: 422, body: { error: "The SHA-256 does not match the snapshot bytes.", code: "franchise_checksum_mismatch" } },
  pin_mismatch: { status: 422, body: { error: "The declared content pin differs from the snapshot's own pin.", code: "franchise_pin_mismatch" } }
});

function slotParam(value) {
  const slotIndex = Number(value);
  return Number.isInteger(slotIndex) && slotIndex >= 0 && slotIndex < FRANCHISE_SLOT_COUNT && /^\d$/.test(value) ? slotIndex : null;
}

function uploadError(res, code) {
  const error = UPLOAD_ERRORS[code] ?? UPLOAD_ERRORS.invalid;
  return res.status(error.status).json({ ...error.body });
}

export function installElevenwardFranchiseRoutes(router, { database, requireAccount }) {
  // Summaries only: a client downloads a snapshot by slot when it needs one.
  router.get("/franchise-slots", requireAccount, async (req, res, next) => {
    try {
      const slots = [];
      const withheldSlots = [];
      for (const row of await database.listFranchiseSlots(req.elevenwardAccount.id)) {
        const slot = franchiseSlotResponse(row);
        if (req.elevenwardSupportsFranchise(slot)) slots.push(slot);
        else withheldSlots.push(slot.slotIndex);
      }
      return res.json({ slots, withheldSlots });
    } catch (error) {
      return next(error);
    }
  });

  router.get("/franchise-slots/:slotIndex", requireAccount, async (req, res, next) => {
    try {
      const slotIndex = slotParam(req.params.slotIndex);
      if (slotIndex == null) return res.status(400).json({ error: "Invalid slot" });
      const row = await database.getFranchiseSlot(req.elevenwardAccount.id, slotIndex);
      if (!row) return res.status(404).json({ error: "Franchise slot is empty" });
      const slot = franchiseSlotResponse(row, { includeSnapshot: true });
      // A client never receives a save it cannot execute.
      if (!req.elevenwardSupportsFranchise(slot)) {
        return res.status(FRANCHISE_REQUIRES_NEWER_CLIENT.status).json({ ...FRANCHISE_REQUIRES_NEWER_CLIENT.body });
      }
      res.set("Cache-Control", "no-store");
      return res.json({ slot });
    } catch (error) {
      return next(error);
    }
  });

  router.put("/franchise-slots/:slotIndex/sync", requireAccount, async (req, res, next) => {
    try {
      if (slotParam(req.params.slotIndex) == null) return uploadError(res, "invalid");
      const sync = validateFranchiseSyncRequest(req.params.slotIndex, req.body);
      if (sync.error) return uploadError(res, sync.error);
      const result = await database.syncFranchise(req.elevenwardAccount.id, sync.value,
        { supports: req.elevenwardSupportsFranchise });
      return res.status(result.status).json(result.body);
    } catch (error) {
      if (error?.code === "IDEMPOTENCY_MISMATCH") return res.status(422).json({ error: error.message, code: "idempotency_mismatch" });
      return next(error);
    }
  });

  router.delete("/franchise-slots/:slotIndex", requireAccount, async (req, res, next) => {
    try {
      const slotIndex = slotParam(req.params.slotIndex);
      const baseRevision = typeof req.query.baseRevision === "string" && /^\d{1,15}$/.test(req.query.baseRevision)
        ? Number(req.query.baseRevision) : null;
      if (slotIndex == null || baseRevision == null) return res.status(400).json({ error: "Invalid Franchise slot deletion request" });
      const result = await database.deleteFranchiseSlot(req.elevenwardAccount.id, slotIndex, baseRevision,
        { supports: req.elevenwardSupportsFranchise });
      return result.status === 204 ? res.status(204).end() : res.status(result.status).json(result.body);
    } catch (error) {
      return next(error);
    }
  });

  router.get("/franchise-slots/:slotIndex/conflicts", requireAccount, async (req, res, next) => {
    try {
      const slotIndex = slotParam(req.params.slotIndex);
      if (slotIndex == null) return res.status(400).json({ error: "Invalid slot" });
      const rows = await database.listFranchiseConflicts(req.elevenwardAccount.id, slotIndex);
      const conflicts = [];
      let withheld = false;
      for (const row of rows) {
        const conflict = franchiseConflictResponse(row, { includeSnapshots: true });
        if ((conflict.local && !req.elevenwardSupportsFranchise(conflict.local)) ||
            (conflict.remote && !req.elevenwardSupportsFranchise(conflict.remote))) withheld = true;
        else conflicts.push(conflict);
      }
      res.set("Cache-Control", "no-store");
      return res.json({ conflicts, withheld });
    } catch (error) {
      return next(error);
    }
  });

  router.post("/franchise-slots/:slotIndex/conflicts/:conflictId/resolve", requireAccount, async (req, res, next) => {
    try {
      const slotIndex = slotParam(req.params.slotIndex);
      const conflictId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.conflictId)
        ? req.params.conflictId.toLowerCase() : null;
      if (slotIndex == null || !conflictId) return uploadError(res, "invalid");
      const resolution = validateFranchiseResolution(req.body);
      if (resolution.error) return uploadError(res, resolution.error);
      const result = await database.resolveFranchiseConflict(req.elevenwardAccount.id, slotIndex, conflictId,
        resolution.value, { supports: req.elevenwardSupportsFranchise });
      return res.status(result.status).json(result.body);
    } catch (error) {
      return next(error);
    }
  });
}
