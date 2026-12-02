"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const QRCode = require("qrcode");
const { hashPassword, hashToken, verifyPassword } = require("./auth");
const { acceptInvitation, createShopInvitation, findShopMembership, renewShopInvitation } = require("./tenant-store");

const ROOT = __dirname;
const SESSION_COOKIE = "kwikcommande_session";
const SESSION_LIFETIME_MS = 8 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 16384;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_LOGIN_ATTEMPTS = 5;
const MAX_TRACK_LOOKUPS = 60;
const MAX_ORDER_SUBMISSIONS = 10;
const ORDER_STATUSES = {
  new: "Nouvelle",
  preparing: "En préparation",
  ready: "Prête",
  done: "Terminée",
  cancelled: "Annulée"
};
const NEXT_ORDER_STATUS = { new: "preparing", preparing: "ready", ready: "done" };
const STATIC_FILES = new Set(["index.html", "styles.css", "app.js"]);

function jsonResponse(response, status, data, extraHeaders) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders
  });
  response.end(JSON.stringify(data));
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    let body = "";
    let tooLarge = false;
    request.on("data", chunk => {
      if (tooLarge) return;
      body += chunk;
      if (Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES) {
        tooLarge = true;
        body = "";
        reject(Object.assign(new Error("Request body is too large."), { statusCode: 413 }));
      }
    });
    request.on("end", () => {
      if (tooLarge) return;
      if (!body) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(body);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("Request JSON must be an object.");
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error("Request body must be a JSON object."), { statusCode: 400 }));
      }
    });
    request.on("error", reject);
  });
}

function cookieToken(request) {
  const cookie = (request.headers.cookie || "").split(";").map(value => value.trim())
    .find(value => value.startsWith(`${SESSION_COOKIE}=`));
  return cookie ? cookie.slice(SESSION_COOKIE.length + 1) : "";
}

function normalizePhone(phone) {
  return String(phone || "").replace(/\D/g, "");
}

function toNumber(value) {
  return Number(value || 0);
}

function productShape(row) {
  return { ...row, price: toNumber(row.price), sold: toNumber(row.sold) };
}

function orderShape(row, items) {
  return {
    ...row,
    shopId: row.shop_id,
    total: toNumber(row.total),
    type: row.fulfillment_type,
    paymentMethod: row.payment_method,
    paymentStatus: row.payment_status,
    time: new Date(row.created_at).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" }),
    items: items.map(item => ({
      productId: item.product_id,
      name: item.name,
      quantity: Number(item.quantity),
      price: toNumber(item.price)
    }))
  };
}

function createRateLimiter(maximum) {
  const records = new Map();
  return (request, response) => {
    const ip = request.socket.remoteAddress || "unknown";
    const now = Date.now();
    let record = records.get(ip);
    if (!record || record.resetAt <= now) {
      if (records.size >= 10000) {
        for (const [key, value] of records) {
          if (value.resetAt <= now) records.delete(key);
        }
        if (records.size >= 10000) records.delete(records.keys().next().value);
      }
      record = { count: 0, resetAt: now + LOGIN_WINDOW_MS };
      records.set(ip, record);
    }
    record.count += 1;
    if (record.count <= maximum) return true;
    const seconds = Math.max(1, Math.ceil((record.resetAt - now) / 1000));
    jsonResponse(response, 429, { error: "Trop de requêtes. Réessayez dans quelques minutes." }, {
      "Retry-After": String(seconds)
    });
    return false;
  };
}

function createApplication({
  database,
  adminUsername,
  adminPassword,
  isProduction = false,
  publicBaseUrl = "http://127.0.0.1:3000"
}) {
  const loginFailures = new Map();
  function loginAllowed(request, response) {
    const ip = request.socket.remoteAddress || "unknown";
    const record = loginFailures.get(ip);
    if (!record || record.resetAt <= Date.now() || record.count < MAX_LOGIN_ATTEMPTS) return true;
    const seconds = Math.max(1, Math.ceil((record.resetAt - Date.now()) / 1000));
    jsonResponse(response, 429, { error: "Trop de tentatives. Réessayez dans quelques minutes." }, {
      "Retry-After": String(seconds)
    });
    return false;
  }

  function recordLoginFailure(request) {
    const ip = request.socket.remoteAddress || "unknown";
    let record = loginFailures.get(ip);
    if (!record || record.resetAt <= Date.now()) {
      record = { count: 0, resetAt: Date.now() + LOGIN_WINDOW_MS };
    }
    record.count += 1;
    if (loginFailures.size >= 10000) {
      const now = Date.now();
      for (const [key, value] of loginFailures) {
        if (value.resetAt <= now) loginFailures.delete(key);
      }
      if (loginFailures.size >= 10000) loginFailures.delete(loginFailures.keys().next().value);
    }
    loginFailures.set(ip, record);
  }

  const limitTracking = createRateLimiter(MAX_TRACK_LOOKUPS);
  const limitOrders = createRateLimiter(MAX_ORDER_SUBMISSIONS);

  async function getSession(request) {
    const token = cookieToken(request);
    if (!token || !/^[A-Za-z0-9_-]{40,60}$/.test(token)) return null;
    const result = await database.query(
      `SELECT u.id, u.email, u.display_name, u.role
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = $1 AND s.expires_at > now()`,
      [hashToken(token)]
    );
    return result.rows[0] || null;
  }

  async function requireUser(request, response) {
    const user = await getSession(request);
    if (user) return user;
    jsonResponse(response, 401, { error: "Connexion requise." });
    return null;
  }

  async function requirePlatformAdmin(request, response) {
    const user = await requireUser(request, response);
    if (!user || user.role === "platform_admin") return user;
    jsonResponse(response, 403, { error: "Accès réservé à l'administration de la plateforme." });
    return null;
  }

  async function requireShopAccess(request, response, shopId, canManage = false) {
    const user = await requireUser(request, response);
    if (!user) return null;
    if (user.role === "platform_admin") return { user, role: "platform_admin" };
    const membership = await findShopMembership(database, user.id, shopId);
    if (!membership) {
      jsonResponse(response, 404, { error: "Boutique introuvable." });
      return null;
    }
    if (canManage && !["owner", "manager"].includes(membership.role)) {
      jsonResponse(response, 403, { error: "Vous n'avez pas les droits pour modifier ce catalogue." });
      return null;
    }
    return { user, role: membership.role, shop: membership };
  }

  async function getOrderItems(orderId) {
    const result = await database.query(
      "SELECT product_id, name, quantity, price FROM order_items WHERE order_id = $1 ORDER BY id",
      [orderId]
    );
    return result.rows;
  }

  async function handle(request, response) {
    const url = new URL(request.url, `http://${request.headers.host || "localhost"}`);
    const method = request.method;

    if (url.pathname === "/api/session") {
      if (method !== "GET") return jsonResponse(response, 405, { error: "Method not allowed." }, { Allow: "GET" });
      const user = await getSession(request);
      const shops = user && user.role === "merchant"
        ? (await database.query(
          `SELECT s.id, s.slug, s.name, s.kind, s.status, s.is_open, m.role AS membership_role
           FROM shop_memberships m JOIN shops s ON s.id = m.shop_id
           WHERE m.user_id = $1 ORDER BY s.name`,
          [user.id]
        )).rows
        : [];
      return jsonResponse(response, 200, {
        authenticated: Boolean(user),
        user: user ? { id: user.id, email: user.email, displayName: user.display_name, role: user.role } : null,
        shops
      });
    }

    if (url.pathname === "/api/login") {
      if (method !== "POST") return jsonResponse(response, 405, { error: "Method not allowed." }, { Allow: "POST" });
      if (!loginAllowed(request, response)) return;
      let body;
      try { body = await readJsonBody(request); } catch (error) {
        return jsonResponse(response, error.statusCode || 400, { error: error.message });
      }
      const username = typeof body.username === "string" ? body.username.trim().toLowerCase() : "";
      const password = typeof body.password === "string" ? body.password : "";
      let user = null;
      if (adminUsername && adminPassword && username === adminUsername.toLowerCase()
        && crypto.timingSafeEqual(
          crypto.createHash("sha256").update(password).digest(),
          crypto.createHash("sha256").update(adminPassword).digest()
        ) && password.length === adminPassword.length) {
        const result = await database.query(
          "SELECT id, email, display_name, role FROM users WHERE lower(email) = $1 AND role = 'platform_admin'",
          [adminUsername.toLowerCase()]
        );
        user = result.rows[0] || null;
      } else if (username && password) {
        const result = await database.query(
          "SELECT id, email, display_name, password_hash, role FROM users WHERE lower(email) = $1",
          [username]
        );
        if (result.rows[0] && verifyPassword(password, result.rows[0].password_hash)) user = result.rows[0];
      }
      if (!user) {
        recordLoginFailure(request);
        return jsonResponse(response, 401, { error: "Adresse e-mail ou mot de passe incorrect." });
      }
      loginFailures.delete(request.socket.remoteAddress || "unknown");
      const token = crypto.randomBytes(32).toString("base64url");
      const expiresAt = new Date(Date.now() + SESSION_LIFETIME_MS).toISOString();
      await database.query(
        "INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)",
        [hashToken(token), user.id, expiresAt]
      );
      return jsonResponse(response, 200, {
        authenticated: true,
        user: { id: user.id, email: user.email, displayName: user.display_name, role: user.role }
      }, {
        "Set-Cookie": `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_LIFETIME_MS / 1000}${isProduction ? "; Secure" : ""}`
      });
    }

    if (url.pathname === "/api/logout") {
      if (method !== "POST") return jsonResponse(response, 405, { error: "Method not allowed." }, { Allow: "POST" });
      const token = cookieToken(request);
      if (token) await database.query("DELETE FROM sessions WHERE token_hash = $1", [hashToken(token)]);
      return jsonResponse(response, 200, { authenticated: false }, {
        "Set-Cookie": `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${isProduction ? "; Secure" : ""}`
      });
    }

    if (url.pathname === "/api/invitations/accept") {
      if (method !== "POST") return jsonResponse(response, 405, { error: "Method not allowed." }, { Allow: "POST" });
      let body;
      try { body = await readJsonBody(request); } catch (error) {
        return jsonResponse(response, error.statusCode || 400, { error: error.message });
      }
      if (typeof body.token !== "string" || body.token.length < 32 || body.token.length > 100
        || typeof body.displayName !== "string" || body.displayName.trim().length < 2 || body.displayName.trim().length > 80
        || typeof body.password !== "string" || body.password.length < 12 || body.password.length > 200) {
        return jsonResponse(response, 400, { error: "Nom (2 à 80 caractères) et mot de passe (12 caractères minimum) requis." });
      }
      try {
        const user = await acceptInvitation(database, {
          token: body.token,
          displayName: body.displayName.trim(),
          password: body.password
        });
        return jsonResponse(response, 201, {
          created: true,
          user: { id: user.id, email: user.email, displayName: user.display_name, role: user.role }
        });
      } catch (error) {
        if (error.statusCode) return jsonResponse(response, error.statusCode, { error: error.message });
        throw error;
      }
    }

    if (url.pathname === "/api/public/shops") {
      if (method !== "GET") return jsonResponse(response, 405, { error: "Method not allowed." }, { Allow: "GET" });
      const shops = await database.query(
        `SELECT id, slug, name, subtitle, location, kind, is_open
         FROM shops WHERE status = 'active' ORDER BY name`
      );
      return jsonResponse(response, 200, { shops: shops.rows });
    }

    const publicShopRoute = url.pathname.match(/^\/api\/public\/shops\/([a-z0-9-]+)$/);
    if (publicShopRoute) {
      if (method !== "GET") return jsonResponse(response, 405, { error: "Method not allowed." }, { Allow: "GET" });
      const result = await database.query(
        `SELECT id, slug, name, subtitle, location, kind, is_open
         FROM shops WHERE slug = $1 AND status = 'active'`,
        [publicShopRoute[1]]
      );
      if (!result.rows.length) return jsonResponse(response, 404, { error: "Boutique introuvable." });
      const products = await database.query(
        `SELECT id, category, name, description, price, emoji
         FROM products WHERE shop_id = $1 AND active = true ORDER BY created_at DESC`,
        [result.rows[0].id]
      );
      return jsonResponse(response, 200, { shop: result.rows[0], products: products.rows.map(productShape) });
    }

    if (url.pathname === "/api/admin/shops") {
      if (method !== "GET" && method !== "POST") {
        return jsonResponse(response, 405, { error: "Method not allowed." }, { Allow: "GET, POST" });
      }
      const admin = await requirePlatformAdmin(request, response);
      if (!admin) return;
      if (method === "GET") {
        const result = await database.query(
          `SELECT s.id, s.slug, s.name, s.location, s.kind, s.plan, s.status, s.is_open,
             (SELECT count(*)::int FROM products p WHERE p.shop_id = s.id) AS product_count,
             (SELECT count(*)::int FROM orders o WHERE o.shop_id = s.id) AS order_count,
             (SELECT coalesce(sum(o.total), 0)::bigint FROM orders o WHERE o.shop_id = s.id) AS order_volume,
             coalesce(
               (SELECT u.email FROM shop_memberships m JOIN users u ON u.id = m.user_id
                WHERE m.shop_id = s.id AND m.role = 'owner' LIMIT 1),
               (SELECT i.email FROM merchant_invitations i WHERE i.shop_id = s.id
                ORDER BY i.created_at DESC LIMIT 1)
             ) AS owner_email,
             EXISTS (SELECT 1 FROM shop_memberships m WHERE m.shop_id = s.id AND m.role = 'owner') AS owner_active
           FROM shops s
           ORDER BY s.created_at DESC`
        );
        return jsonResponse(response, 200, { shops: result.rows.map(shop => ({
          ...shop,
          product_count: Number(shop.product_count),
          order_count: Number(shop.order_count),
          order_volume: toNumber(shop.order_volume)
        })) });
      }
      let body;
      try { body = await readJsonBody(request); } catch (error) {
        return jsonResponse(response, error.statusCode || 400, { error: error.message });
      }
      const input = {
        name: typeof body.name === "string" ? body.name.trim() : "",
        email: typeof body.email === "string" ? body.email.trim().toLowerCase() : "",
        location: typeof body.location === "string" ? body.location.trim() : "",
        kind: body.kind,
        plan: typeof body.plan === "string" ? body.plan.trim() : "Découverte",
        subtitle: typeof body.subtitle === "string" ? body.subtitle.trim() : ""
      };
      if (input.name.length < 2 || input.name.length > 100
        || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email) || input.email.length > 254
        || input.location.length < 2 || input.location.length > 80
        || !["restaurant", "shop"].includes(input.kind)
        || input.plan.length > 40 || input.subtitle.length > 160) {
        return jsonResponse(response, 400, { error: "Vérifiez le nom, l'e-mail, la ville et le type de boutique." });
      }
      let created;
      try {
        created = await createShopInvitation(database, input);
      } catch (error) {
        if (error.statusCode) return jsonResponse(response, error.statusCode, { error: error.message });
        throw error;
      }
      return jsonResponse(response, 201, {
        shop: created.shop,
        invitation: {
          email: input.email,
          expiresAt: created.expiresAt,
          url: `/?invite=${encodeURIComponent(created.token)}`
        }
      });
    }

    const adminShopQr = url.pathname.match(/^\/api\/admin\/shops\/([0-9a-f-]+)\/qr$/i);
    if (adminShopQr) {
      if (method !== "GET") return jsonResponse(response, 405, { error: "Method not allowed." }, { Allow: "GET" });
      if (!await requirePlatformAdmin(request, response)) return;
      const result = await database.query("SELECT slug FROM shops WHERE id = $1", [adminShopQr[1]]);
      if (!result.rows.length) return jsonResponse(response, 404, { error: "Boutique introuvable." });
      const shopUrl = new URL("/", publicBaseUrl);
      shopUrl.searchParams.set("shop", result.rows[0].slug);
      const qrCode = await QRCode.toDataURL(shopUrl.href, {
        errorCorrectionLevel: "M",
        margin: 2,
        width: 320
      });
      return jsonResponse(response, 200, {
        url: shopUrl.href,
        qrCode,
        fileName: `${result.rows[0].slug}-qr.png`
      });
    }

    const renewInvitationRoute = url.pathname.match(/^\/api\/admin\/shops\/([0-9a-f-]+)\/invitation$/i);
    if (renewInvitationRoute) {
      if (method !== "POST") return jsonResponse(response, 405, { error: "Method not allowed." }, { Allow: "POST" });
      if (!await requirePlatformAdmin(request, response)) return;
      try {
        const renewed = await renewShopInvitation(database, renewInvitationRoute[1]);
        return jsonResponse(response, 200, {
          invitation: {
            email: renewed.email,
            expiresAt: renewed.expiresAt,
            url: `/?invite=${encodeURIComponent(renewed.token)}`
          }
        });
      } catch (error) {
        if (error.statusCode) return jsonResponse(response, error.statusCode, { error: error.message });
        throw error;
      }
    }

    const adminShopStatus = url.pathname.match(/^\/api\/admin\/shops\/([0-9a-f-]+)\/status$/i);
    if (adminShopStatus) {
      if (method !== "PATCH") return jsonResponse(response, 405, { error: "Method not allowed." }, { Allow: "PATCH" });
      if (!await requirePlatformAdmin(request, response)) return;
      let body;
      try { body = await readJsonBody(request); } catch (error) {
        return jsonResponse(response, error.statusCode || 400, { error: error.message });
      }
      if (!["active", "paused"].includes(body.status)) return jsonResponse(response, 400, { error: "État de boutique invalide." });
      const result = await database.query(
        "UPDATE shops SET status = $1 WHERE id = $2 RETURNING id, status",
        [body.status, adminShopStatus[1]]
      );
      if (!result.rows.length) return jsonResponse(response, 404, { error: "Boutique introuvable." });
      return jsonResponse(response, 200, { shop: result.rows[0] });
    }

    if (url.pathname === "/api/merchant/shops") {
      if (method !== "GET") return jsonResponse(response, 405, { error: "Method not allowed." }, { Allow: "GET" });
      const user = await requireUser(request, response);
      if (!user) return;
      if (user.role === "platform_admin") {
        const result = await database.query(
          "SELECT id, slug, name, subtitle, location, kind, plan, status, is_open FROM shops ORDER BY name"
        );
        return jsonResponse(response, 200, { shops: result.rows });
      }
      const result = await database.query(
        `SELECT s.id, s.slug, s.name, s.subtitle, s.location, s.kind, s.plan, s.status, s.is_open,
           m.role AS membership_role
         FROM shop_memberships m JOIN shops s ON s.id = m.shop_id
         WHERE m.user_id = $1 ORDER BY s.name`,
        [user.id]
      );
      return jsonResponse(response, 200, { shops: result.rows });
    }

    const merchantShopRoute = url.pathname.match(/^\/api\/merchant\/shops\/([0-9a-f-]+)(?:\/(products|orders|open|metrics))?$/i);
    if (merchantShopRoute) {
      const shopId = merchantShopRoute[1];
      const action = merchantShopRoute[2] || "";
      const allowed = await requireShopAccess(request, response, shopId,
        ["products", "open"].includes(action) && method !== "GET");
      if (!allowed) return;

      if (!action) {
        if (method !== "GET") return jsonResponse(response, 405, { error: "Method not allowed." }, { Allow: "GET" });
        const products = await database.query("SELECT * FROM products WHERE shop_id = $1 ORDER BY created_at DESC", [shopId]);
        const shop = await database.query("SELECT * FROM shops WHERE id = $1", [shopId]);
        return jsonResponse(response, 200, { shop: shop.rows[0], products: products.rows.map(productShape) });
      }

      if (action === "open") {
        if (method !== "PATCH") return jsonResponse(response, 405, { error: "Method not allowed." }, { Allow: "PATCH" });
        let body;
        try { body = await readJsonBody(request); } catch (error) {
          return jsonResponse(response, error.statusCode || 400, { error: error.message });
        }
        if (typeof body.isOpen !== "boolean") return jsonResponse(response, 400, { error: "État de boutique invalide." });
        const result = await database.query(
          "UPDATE shops SET is_open = $1 WHERE id = $2 AND status = 'active' RETURNING is_open",
          [body.isOpen, shopId]
        );
        if (!result.rows.length) return jsonResponse(response, 409, { error: "Cette boutique est suspendue." });
        return jsonResponse(response, 200, { isOpen: result.rows[0].is_open });
      }

      if (action === "products") {
        if (method === "GET") {
          const result = await database.query("SELECT * FROM products WHERE shop_id = $1 ORDER BY created_at DESC", [shopId]);
          return jsonResponse(response, 200, { products: result.rows.map(productShape) });
        }
        let body;
        try { body = await readJsonBody(request); } catch (error) {
          return jsonResponse(response, error.statusCode || 400, { error: error.message });
        }
        if (method === "POST") {
          const input = validateProduct(body);
          if (!input) return jsonResponse(response, 400, { error: "Vérifiez le nom, la catégorie et le prix du produit." });
          const result = await database.query(
            `INSERT INTO products (shop_id, name, description, category, price, emoji, active)
             VALUES ($1, $2, $3, $4, $5, $6, true) RETURNING *`,
            [shopId, input.name, input.description, input.category, input.price, input.emoji]
          );
          return jsonResponse(response, 201, { product: productShape(result.rows[0]) });
        }
        return jsonResponse(response, 405, { error: "Method not allowed." }, { Allow: "GET, POST" });
      }

      if (action === "orders") {
        if (method !== "GET") return jsonResponse(response, 405, { error: "Method not allowed." }, { Allow: "GET" });
        const result = await database.query("SELECT * FROM orders WHERE shop_id = $1 ORDER BY created_at DESC LIMIT 300", [shopId]);
        const orders = await Promise.all(result.rows.map(async row => orderShape(row, await getOrderItems(row.id))));
        return jsonResponse(response, 200, { orders });
      }

      if (action === "metrics") {
        if (method !== "GET") return jsonResponse(response, 405, { error: "Method not allowed." }, { Allow: "GET" });
        const summary = await database.query(
          `SELECT count(*)::int AS order_count,
             count(*) FILTER (WHERE status = 'new')::int AS pending_count,
             count(*) FILTER (WHERE status = 'done')::int AS completed_count,
             coalesce(sum(total) FILTER (WHERE status = 'done'), 0)::bigint AS completed_sales,
             coalesce(avg(total) FILTER (WHERE status = 'done'), 0)::numeric AS average_ticket,
             coalesce(sum(total) FILTER (WHERE status = 'done' AND created_at >= date_trunc('day', now())), 0)::bigint AS sales_today
           FROM orders WHERE shop_id = $1`,
          [shopId]
        );
        const daily = await database.query(
          `SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS day,
             coalesce(sum(total), 0)::bigint AS sales
           FROM orders
           WHERE shop_id = $1 AND status = 'done'
             AND created_at >= date_trunc('day', now()) - interval '13 days'
           GROUP BY date_trunc('day', created_at) ORDER BY date_trunc('day', created_at)`,
          [shopId]
        );
        const row = summary.rows[0];
        return jsonResponse(response, 200, { metrics: {
          orderCount: Number(row.order_count),
          pendingCount: Number(row.pending_count),
          completedCount: Number(row.completed_count),
          completedSales: toNumber(row.completed_sales),
          averageTicket: Math.round(toNumber(row.average_ticket)),
          salesToday: toNumber(row.sales_today),
          daily: daily.rows.map(item => ({ day: item.day, sales: toNumber(item.sales) }))
        } });
      }
    }

    const productRoute = url.pathname.match(/^\/api\/merchant\/shops\/([0-9a-f-]+)\/products\/([0-9a-f-]+)$/i);
    if (productRoute) {
      const [, shopId, productId] = productRoute;
      const allowed = await requireShopAccess(request, response, shopId, true);
      if (!allowed) return;
      if (method !== "PATCH" && method !== "DELETE") {
        return jsonResponse(response, 405, { error: "Method not allowed." }, { Allow: "PATCH, DELETE" });
      }
      if (method === "DELETE") {
        const result = await database.query("DELETE FROM products WHERE id = $1 AND shop_id = $2 RETURNING id", [productId, shopId]);
        if (!result.rows.length) return jsonResponse(response, 404, { error: "Produit introuvable." });
        return jsonResponse(response, 200, { deleted: true });
      }
      let body;
      try { body = await readJsonBody(request); } catch (error) {
        return jsonResponse(response, error.statusCode || 400, { error: error.message });
      }
      const productInput = validateProduct(body);
      if (!productInput || typeof body.active !== "boolean") {
        return jsonResponse(response, 400, { error: "Données de produit invalides." });
      }
      const result = await database.query(
        `UPDATE products SET name = $1, description = $2, category = $3, price = $4, emoji = $5, active = $6
         WHERE id = $7 AND shop_id = $8 RETURNING *`,
        [productInput.name, productInput.description, productInput.category, productInput.price,
          productInput.emoji, body.active, productId, shopId]
      );
      if (!result.rows.length) return jsonResponse(response, 404, { error: "Produit introuvable." });
      return jsonResponse(response, 200, { product: productShape(result.rows[0]) });
    }

    const orderStatusRoute = url.pathname.match(/^\/api\/merchant\/shops\/([0-9a-f-]+)\/orders\/(KC-[A-F0-9]{12})\/status$/i);
    if (orderStatusRoute) {
      if (method !== "PATCH") return jsonResponse(response, 405, { error: "Method not allowed." }, { Allow: "PATCH" });
      const [, shopId, orderId] = orderStatusRoute;
      const allowed = await requireShopAccess(request, response, shopId);
      if (!allowed) return;
      let body;
      try { body = await readJsonBody(request); } catch (error) {
        return jsonResponse(response, error.statusCode || 400, { error: error.message });
      }
      const current = await database.query("SELECT status FROM orders WHERE id = $1 AND shop_id = $2", [orderId.toUpperCase(), shopId]);
      if (!current.rows.length) return jsonResponse(response, 404, { error: "Commande introuvable." });
      if (body.status !== NEXT_ORDER_STATUS[current.rows[0].status]) {
        return jsonResponse(response, 409, { error: "Le statut a changé. Actualisez les commandes." });
      }
      const updated = await database.query(
        "UPDATE orders SET status = $1, updated_at = now() WHERE id = $2 AND shop_id = $3 RETURNING *",
        [body.status, orderId.toUpperCase(), shopId]
      );
      return jsonResponse(response, 200, { order: orderShape(updated.rows[0], await getOrderItems(orderId.toUpperCase())) });
    }

    if (url.pathname === "/api/orders") {
      if (method !== "POST") return jsonResponse(response, 405, { error: "Method not allowed." }, { Allow: "POST" });
      if (!limitOrders(request, response)) return;
      let body;
      try { body = await readJsonBody(request); } catch (error) {
        return jsonResponse(response, error.statusCode || 400, { error: error.message });
      }
      const customer = typeof body.customer === "string" ? body.customer.trim() : "";
      const phone = typeof body.phone === "string" ? body.phone.trim() : "";
      const phoneDigits = normalizePhone(phone);
      const itemInputs = Array.isArray(body.items) ? body.items : [];
      if (typeof body.shopId !== "string" || customer.length < 2 || customer.length > 60
        || phone.length > 25 || phoneDigits.length < 6 || phoneDigits.length > 20
        || !["Livraison", "À emporter"].includes(body.type)
        || !["Espèces", "MTN MoMo", "Moov Money"].includes(body.paymentMethod)
        || itemInputs.length < 1 || itemInputs.length > 30
        || itemInputs.some(item => !item || typeof item.productId !== "string"
          || !Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 50)) {
        return jsonResponse(response, 400, { error: "Vérifiez les informations de la commande et réessayez." });
      }
      const quantities = new Map();
      for (const item of itemInputs) {
        quantities.set(item.productId, (quantities.get(item.productId) || 0) + item.quantity);
      }
      if ([...quantities.values()].some(quantity => quantity > 50)) {
        return jsonResponse(response, 400, { error: "La quantité d'un produit dépasse la limite autorisée." });
      }

      try {
        const order = await database.transaction(async transaction => {
          const shopResult = await transaction.query(
            "SELECT id, name FROM shops WHERE id = $1 AND status = 'active' AND is_open = true",
            [body.shopId]
          );
          if (!shopResult.rows.length) {
            const error = new Error("Cette boutique est fermée ou indisponible.");
            error.statusCode = 409;
            throw error;
          }
          const orderItems = [];
          for (const [productId, quantity] of quantities) {
            const productResult = await transaction.query(
              "SELECT id, name, price FROM products WHERE id = $1 AND shop_id = $2 AND active = true",
              [productId, body.shopId]
            );
            if (!productResult.rows.length) {
              const error = new Error("Un produit du panier n'est plus disponible.");
              error.statusCode = 409;
              throw error;
            }
            const product = productResult.rows[0];
            orderItems.push({ productId, name: product.name, quantity, price: toNumber(product.price) });
          }
          const total = orderItems.reduce((sum, item) => sum + item.price * item.quantity, 0);
          if (!Number.isSafeInteger(total) || total < 1 || total > 5000000000) {
            const error = new Error("Le montant de la commande est invalide.");
            error.statusCode = 400;
            throw error;
          }
          const id = `KC-${crypto.randomBytes(6).toString("hex").toUpperCase()}`;
          const orderResult = await transaction.query(
            `INSERT INTO orders (id, shop_id, customer, phone, total, fulfillment_type,
               payment_method, payment_status)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
            [id, body.shopId, customer, phone, total, body.type, body.paymentMethod,
              body.paymentMethod === "Espèces" ? "cash_due" : "demo_pending"]
          );
          for (const item of orderItems) {
            await transaction.query(
              "INSERT INTO order_items (order_id, product_id, name, quantity, price) VALUES ($1, $2, $3, $4, $5)",
              [id, item.productId, item.name, item.quantity, item.price]
            );
            await transaction.query("UPDATE products SET sold = sold + $1 WHERE id = $2", [item.quantity, item.productId]);
          }
          return { row: orderResult.rows[0], items: orderItems, shop: shopResult.rows[0] };
        });
        return jsonResponse(response, 201, { order: {
          ...orderShape(order.row, order.items),
          shopId: order.row.shop_id,
          shopName: order.shop.name
        } });
      } catch (error) {
        if (error.statusCode) return jsonResponse(response, error.statusCode, { error: error.message });
        throw error;
      }
    }

    if (url.pathname === "/api/orders/lookup") {
      if (method !== "GET") return jsonResponse(response, 405, { error: "Method not allowed." }, { Allow: "GET" });
      if (!limitTracking(request, response)) return;
      const id = (url.searchParams.get("orderId") || "").trim().toUpperCase();
      const phone = normalizePhone(url.searchParams.get("phone"));
      if (!/^KC-[A-F0-9]{12}$/.test(id) || phone.length < 6 || phone.length > 20) {
        return jsonResponse(response, 404, { error: "Commande introuvable. Vérifiez la référence et le téléphone." });
      }
      const result = await database.query(
        `SELECT o.*, s.name AS shop_name FROM orders o
         JOIN shops s ON s.id = o.shop_id WHERE o.id = $1`,
        [id]
      );
      if (!result.rows.length || normalizePhone(result.rows[0].phone) !== phone) {
        return jsonResponse(response, 404, { error: "Commande introuvable. Vérifiez la référence et le téléphone." });
      }
      const row = result.rows[0];
      const order = orderShape(row, await getOrderItems(id));
      return jsonResponse(response, 200, { order: {
        id: order.id,
        shopName: row.shop_name,
        items: order.items,
        total: order.total,
        type: order.type,
        status: order.status,
        statusLabel: ORDER_STATUSES[order.status] || ORDER_STATUSES.new,
        createdAt: order.created_at,
        updatedAt: order.updated_at
      } });
    }

    if (url.pathname.startsWith("/api/")) return jsonResponse(response, 404, { error: "API route not found." });
    if (method !== "GET" && method !== "HEAD") {
      response.writeHead(405, { Allow: "GET, HEAD", ...securityHeaders() });
      response.end("Method not allowed.");
      return;
    }

    let requestedFile;
    try {
      requestedFile = decodeURIComponent(url.pathname === "/" ? "index.html" : url.pathname.slice(1));
    } catch {
      response.writeHead(400, securityHeaders());
      response.end("Bad request.");
      return;
    }
    if (!STATIC_FILES.has(requestedFile)) {
      response.writeHead(404, securityHeaders());
      response.end("Not found.");
      return;
    }
    const contentTypes = {
      "index.html": "text/html; charset=utf-8",
      "styles.css": "text/css; charset=utf-8",
      "app.js": "text/javascript; charset=utf-8"
    };
    const content = fs.readFileSync(path.join(ROOT, requestedFile));
    response.writeHead(200, {
      ...securityHeaders(),
      "Content-Type": contentTypes[requestedFile],
      "Cache-Control": "no-store"
    });
    response.end(method === "HEAD" ? undefined : content);
  }

  return (request, response) => handle(request, response).catch(error => {
    console.error("Unhandled request error:", error);
    if (!response.headersSent) jsonResponse(response, 500, { error: "Erreur interne du serveur." });
    else response.destroy(error);
  });
}

function validateProduct(body) {
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const description = typeof body.description === "string" ? body.description.trim() : "";
  const category = typeof body.category === "string" ? body.category.trim() : "";
  const emoji = typeof body.emoji === "string" ? body.emoji.trim() : "🍽️";
  const price = Number(body.price);
  if (name.length < 1 || name.length > 120 || description.length > 300
    || category.length < 1 || category.length > 60 || !Number.isSafeInteger(price)
    || price < 1 || price > 100000000 || emoji.length > 16) return null;
  return { name, description, category, price, emoji: emoji || "🍽️" };
}

function securityHeaders() {
  return {
    "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'self'; frame-ancestors 'none'; form-action 'self'",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY"
  };
}

async function seedPlatformAdmin(database, username, password) {
  await database.query(
    `INSERT INTO users (email, display_name, password_hash, role)
     VALUES ($1, $2, $3, 'platform_admin')
     ON CONFLICT (email) DO UPDATE SET display_name = EXCLUDED.display_name,
       password_hash = EXCLUDED.password_hash, role = 'platform_admin'`,
    [username.toLowerCase(), "KwikCommande Admin", hashPassword(password)]
  );
}

module.exports = { createApplication, seedPlatformAdmin };
