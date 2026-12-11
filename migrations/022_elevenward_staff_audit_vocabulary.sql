-- Restore the staff audit vocabulary that migration 021 narrowed (union of 019 and 021). No rows rewritten.
ALTER TABLE elevenward.staff_actions DROP CONSTRAINT IF EXISTS staff_actions_action_check;
ALTER TABLE elevenward.staff_actions ADD CONSTRAINT staff_actions_action_check CHECK (action IN (
  'content_release_created', 'content_release_published', 'content_release_rollback',
  'username_report_resolved',
  'feedback_inbox_viewed', 'feedback_status_changed', 'feedback_erased',
  'staff_signed_in', 'staff_signed_out', 'staff_sign_in_failed',
  'staff_created', 'staff_role_changed', 'staff_disabled', 'staff_enabled', 'staff_mfa_reset',
  'pvp_overview_read', 'pvp_reports_read', 'pvp_sanction_requested', 'pvp_sanction_created'
));
ALTER TABLE elevenward.staff_actions DROP CONSTRAINT IF EXISTS staff_actions_resource_type_check;
ALTER TABLE elevenward.staff_actions ADD CONSTRAINT staff_actions_resource_type_check CHECK (
  resource_type IN ('content_release', 'username_report', 'staff_user', 'feedback_inbox', 'feedback_submission', 'pvp')
);
