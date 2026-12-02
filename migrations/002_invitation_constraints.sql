CREATE UNIQUE INDEX merchant_invitation_pending_email_idx
  ON merchant_invitations (lower(email))
  WHERE accepted_at IS NULL;
