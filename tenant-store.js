"use strict";

const crypto = require("node:crypto");
const { hashPassword, hashToken } = require("./auth");

function slugify(value) {
  return value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function createInvitationToken() {
  return crypto.randomBytes(32).toString("base64url");
}

async function createShopInvitation(database, input) {
  const shopId = crypto.randomUUID();
  const slugBase = slugify(input.name) || "boutique";
  const slug = `${slugBase}-${crypto.randomBytes(3).toString("hex")}`;
  const token = createInvitationToken();
  const expiresAt = new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString();
  const shop = await database.transaction(async transaction => {
    await transaction.query(
      "DELETE FROM merchant_invitations WHERE lower(email) = $1 AND accepted_at IS NULL AND expires_at <= now()",
      [input.email.toLowerCase()]
    );
    const existingAccount = await transaction.query(
      "SELECT 1 FROM users WHERE lower(email) = $1",
      [input.email.toLowerCase()]
    );
    const existingInvitation = await transaction.query(
      "SELECT 1 FROM merchant_invitations WHERE lower(email) = $1 AND accepted_at IS NULL",
      [input.email.toLowerCase()]
    );
    if (existingAccount.rows.length || existingInvitation.rows.length) {
      const error = new Error("Cette adresse e-mail possède déjà un compte ou une invitation active.");
      error.statusCode = 409;
      throw error;
    }
    const created = await transaction.query(
      `INSERT INTO shops (id, slug, name, subtitle, location, kind, plan)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, slug, name, subtitle, location, kind, plan, status, is_open`,
      [shopId, slug, input.name, input.subtitle, input.location, input.kind, input.plan]
    );
    await transaction.query(
      `INSERT INTO merchant_invitations (email, shop_id, role, token_hash, expires_at)
       VALUES ($1, $2, 'owner', $3, $4)`,
      [input.email.toLowerCase(), shopId, hashToken(token), expiresAt]
    );
    return created.rows[0];
  });
  return { shop, token, expiresAt };
}

async function renewShopInvitation(database, shopId) {
  const token = createInvitationToken();
  const expiresAt = new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString();
  const email = await database.transaction(async transaction => {
    const shop = await transaction.query("SELECT id FROM shops WHERE id = $1", [shopId]);
    if (!shop.rows.length) {
      const error = new Error("Boutique introuvable.");
      error.statusCode = 404;
      throw error;
    }
    const owner = await transaction.query(
      "SELECT 1 FROM shop_memberships WHERE shop_id = $1 AND role = 'owner'",
      [shopId]
    );
    if (owner.rows.length) {
      const error = new Error("Le compte du gérant est déjà activé.");
      error.statusCode = 409;
      throw error;
    }
    const invitation = await transaction.query(
      `SELECT email FROM merchant_invitations
       WHERE shop_id = $1 AND accepted_at IS NULL
       ORDER BY created_at DESC LIMIT 1`,
      [shopId]
    );
    if (!invitation.rows.length) {
      const error = new Error("Aucune invitation à renouveler pour cette boutique.");
      error.statusCode = 404;
      throw error;
    }
    await transaction.query(
      "DELETE FROM merchant_invitations WHERE lower(email) = $1 AND accepted_at IS NULL",
      [invitation.rows[0].email.toLowerCase()]
    );
    await transaction.query(
      `INSERT INTO merchant_invitations (email, shop_id, role, token_hash, expires_at)
       VALUES ($1, $2, 'owner', $3, $4)`,
      [invitation.rows[0].email, shopId, hashToken(token), expiresAt]
    );
    return invitation.rows[0].email;
  });
  return { email, token, expiresAt };
}

async function acceptInvitation(database, input) {
  return database.transaction(async transaction => {
    const invitation = await transaction.query(
      `SELECT id, email, shop_id
       FROM merchant_invitations
       WHERE token_hash = $1 AND accepted_at IS NULL AND expires_at > now()`,
      [hashToken(input.token)]
    );
    if (!invitation.rows.length) {
      const error = new Error("Invitation introuvable ou expirée.");
      error.statusCode = 404;
      throw error;
    }

    const invite = invitation.rows[0];
    const user = await transaction.query(
      `INSERT INTO users (email, display_name, password_hash, role)
       VALUES ($1, $2, $3, 'merchant')
       ON CONFLICT (email) DO NOTHING
       RETURNING id, email, display_name, role`,
      [invite.email, input.displayName, hashPassword(input.password)]
    );
    if (!user.rows.length) {
      const error = new Error("Un compte existe déjà pour cette adresse e-mail.");
      error.statusCode = 409;
      throw error;
    }

    await transaction.query(
      "INSERT INTO shop_memberships (user_id, shop_id, role) VALUES ($1, $2, 'owner')",
      [user.rows[0].id, invite.shop_id]
    );
    const accepted = await transaction.query(
      `UPDATE merchant_invitations SET accepted_at = now()
       WHERE id = $1 AND accepted_at IS NULL AND expires_at > now()
       RETURNING id`,
      [invite.id]
    );
    if (!accepted.rows.length) {
      const error = new Error("Cette invitation a déjà été utilisée ou a expiré.");
      error.statusCode = 409;
      throw error;
    }
    return user.rows[0];
  });
}

async function findShopMembership(database, userId, shopId) {
  const result = await database.query(
    `SELECT m.role, s.id, s.slug, s.name, s.subtitle, s.location, s.kind, s.plan, s.status, s.is_open
     FROM shop_memberships m
     JOIN shops s ON s.id = m.shop_id
     WHERE m.user_id = $1 AND m.shop_id = $2`,
    [userId, shopId]
  );
  return result.rows[0] || null;
}

module.exports = { createShopInvitation, renewShopInvitation, acceptInvitation, findShopMembership };
