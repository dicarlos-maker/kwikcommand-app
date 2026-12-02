"use strict";

const assert = require("node:assert/strict");
const http = require("node:http");
const test = require("node:test");
const { createDatabase } = require("../db");
const { createApplication, seedPlatformAdmin } = require("../http-app");

test("invite-only accounts, shop isolation, product authority and order tracking work end to end", async () => {
  const database = createDatabase({ dataDirectory: "memory://" });
  await database.initialize();
  await seedPlatformAdmin(database, "platform-admin", "test-platform-password-long-enough");
  const server = http.createServer(createApplication({
    database,
    adminUsername: "platform-admin",
    adminPassword: "test-platform-password-long-enough",
    publicBaseUrl: "https://kwikcommande.example"
  }));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  async function request(path, { method = "GET", cookie, body } = {}) {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...(cookie ? { Cookie: cookie } : {}),
        ...(body ? { "Content-Type": "application/json" } : {})
      },
      body: body ? JSON.stringify(body) : undefined
    });
    const data = await response.json();
    return { response, data, cookie: response.headers.get("set-cookie")?.split(";")[0] };
  }

  try {
    const unauthenticated = await request("/api/admin/shops");
    assert.equal(unauthenticated.response.status, 401);

    const adminLogin = await request("/api/login", {
      method: "POST",
      body: { username: "platform-admin", password: "test-platform-password-long-enough" }
    });
    assert.equal(adminLogin.response.status, 200);
    const adminCookie = adminLogin.cookie;

    async function createShop(name, email) {
      const created = await request("/api/admin/shops", {
        method: "POST",
        cookie: adminCookie,
        body: { name, email, location: "Porto-Novo", kind: "shop", plan: "Découverte" }
      });
      assert.equal(created.response.status, 201);
      const invitationUrl = new URL(created.data.invitation.url, baseUrl);
      const token = invitationUrl.searchParams.get("invite");
      assert.ok(token);
      const tokenStored = await database.query(
        "SELECT token_hash FROM merchant_invitations WHERE shop_id = $1",
        [created.data.shop.id]
      );
      assert.notEqual(tokenStored.rows[0].token_hash, token);
      return { shop: created.data.shop, token };
    }

    async function acceptAndLogin(token, email, password) {
      const accepted = await request("/api/invitations/accept", {
        method: "POST",
        body: { token, displayName: email.split("@")[0], password }
      });
      assert.equal(accepted.response.status, 201);
      const login = await request("/api/login", {
        method: "POST",
        body: { username: email, password }
      });
      assert.equal(login.response.status, 200);
      return login.cookie;
    }

    const first = await createShop("Épicerie A", "owner-a@example.test");
    const unauthenticatedQr = await request(`/api/admin/shops/${first.shop.id}/qr`);
    assert.equal(unauthenticatedQr.response.status, 401);
    const shopQr = await request(`/api/admin/shops/${first.shop.id}/qr`, { cookie: adminCookie });
    assert.equal(shopQr.response.status, 200);
    assert.equal(shopQr.data.url, `https://kwikcommande.example/?shop=${first.shop.slug}`);
    assert.match(shopQr.data.qrCode, /^data:image\/png;base64,/);
    assert.equal(shopQr.data.fileName, `${first.shop.slug}-qr.png`);

    const duplicatePendingInvite = await request("/api/admin/shops", {
      method: "POST",
      cookie: adminCookie,
      body: { name: "Duplicate invite shop", email: "owner-a@example.test", location: "Cotonou", kind: "shop" }
    });
    assert.equal(duplicatePendingInvite.response.status, 409);
    const renewedInvitation = await request(`/api/admin/shops/${first.shop.id}/invitation`, {
      method: "POST",
      cookie: adminCookie
    });
    assert.equal(renewedInvitation.response.status, 200);
    const oldInvitation = await request("/api/invitations/accept", {
      method: "POST",
      body: { token: first.token, displayName: "Manager A", password: "merchant-a-secure-password" }
    });
    assert.equal(oldInvitation.response.status, 404);
    const renewedToken = new URL(renewedInvitation.data.invitation.url, baseUrl).searchParams.get("invite");
    const firstPassword = "merchant-a-secure-password";
    const firstCookie = await acceptAndLogin(renewedToken, "owner-a@example.test", firstPassword);
    const productResponse = await request(`/api/merchant/shops/${first.shop.id}/products`, {
      method: "POST",
      cookie: firstCookie,
      body: { name: "Riz local", description: "", category: "Épicerie", price: 900, emoji: "🍚" }
    });
    assert.equal(productResponse.response.status, 201);
    const product = productResponse.data.product;

    const second = await createShop("Boutique B", "owner-b@example.test");
    const secondCookie = await acceptAndLogin(second.token, "owner-b@example.test", "merchant-b-secure-password");
    const crossShopRead = await request(`/api/merchant/shops/${first.shop.id}/products`, { cookie: secondCookie });
    assert.equal(crossShopRead.response.status, 404);
    const crossShopEdit = await request(
      `/api/merchant/shops/${first.shop.id}/products/${product.id}`,
      { method: "PATCH", cookie: secondCookie, body: { ...product, active: false } }
    );
    assert.equal(crossShopEdit.response.status, 404);
    const duplicateInvite = await request("/api/admin/shops", {
      method: "POST",
      cookie: adminCookie,
      body: { name: "Autre boutique", email: "owner-a@example.test", location: "Cotonou", kind: "shop" }
    });
    assert.equal(duplicateInvite.response.status, 409);

    const checkout = await request("/api/orders", {
      method: "POST",
      body: {
        shopId: first.shop.id,
        customer: "Awa",
        phone: "+229 01 97 27 57 86",
        type: "À emporter",
        paymentMethod: "Espèces",
        items: [{ productId: product.id, quantity: 2, price: 1, name: "tampered" }],
        total: 2,
        shopName: "tampered"
      }
    });
    assert.equal(checkout.response.status, 201);
    assert.equal(checkout.data.order.total, 1800);
    assert.equal(checkout.data.order.items[0].price, 900);
    assert.equal(checkout.data.order.shopName, first.shop.name);

    const crossShopOrderUpdate = await request(
      `/api/merchant/shops/${second.shop.id}/orders/${checkout.data.order.id}/status`,
      { method: "PATCH", cookie: secondCookie, body: { status: "preparing" } }
    );
    assert.equal(crossShopOrderUpdate.response.status, 404);

    const tracked = await request(
      `/api/orders/lookup?orderId=${checkout.data.order.id}&phone=${encodeURIComponent("+229 01 97 27 57 86")}`
    );
    assert.equal(tracked.response.status, 200);
    assert.equal(tracked.data.order.total, 1800);
    const wrongPhone = await request(`/api/orders/lookup?orderId=${checkout.data.order.id}&phone=01900000000`);
    assert.equal(wrongPhone.response.status, 404);

    const statusChange = await request(
      `/api/merchant/shops/${first.shop.id}/orders/${checkout.data.order.id}/status`,
      { method: "PATCH", cookie: firstCookie, body: { status: "preparing" } }
    );
    assert.equal(statusChange.response.status, 200);
    assert.equal(statusChange.data.order.status, "preparing");
    await request(`/api/merchant/shops/${first.shop.id}/orders/${checkout.data.order.id}/status`, {
      method: "PATCH", cookie: firstCookie, body: { status: "ready" }
    });
    await request(`/api/merchant/shops/${first.shop.id}/orders/${checkout.data.order.id}/status`, {
      method: "PATCH", cookie: firstCookie, body: { status: "done" }
    });
    const metrics = await request(`/api/merchant/shops/${first.shop.id}/metrics`, { cookie: firstCookie });
    assert.equal(metrics.response.status, 200);
    assert.equal(metrics.data.metrics.orderCount, 1);
    assert.equal(metrics.data.metrics.completedCount, 1);
    assert.equal(metrics.data.metrics.completedSales, 1800);
    assert.equal(metrics.data.metrics.averageTicket, 1800);
    assert.equal(metrics.data.metrics.daily.reduce((sum, item) => sum + item.sales, 0), 1800);

    const platformShops = await request("/api/admin/shops", { cookie: adminCookie });
    assert.equal(platformShops.data.shops.length, 2);
    assert.equal(platformShops.data.shops.find(shop => shop.id === first.shop.id).owner_email, "owner-a@example.test");
    const paused = await request(`/api/admin/shops/${second.shop.id}/status`, {
      method: "PATCH",
      cookie: adminCookie,
      body: { status: "paused" }
    });
    assert.equal(paused.response.status, 200);
    const publicShops = await request("/api/public/shops");
    assert.equal(publicShops.data.shops.some(shop => shop.id === second.shop.id), false);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await database.close();
  }
});
