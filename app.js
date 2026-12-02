(() => {
  "use strict";

  const WHATSAPP_ORDER_NUMBER = "2290197275786";
  const statusInfo = {
    new: { label: "Nouvelle", next: "preparing", action: "Accepter" },
    preparing: { label: "En préparation", next: "ready", action: "Marquer prête" },
    ready: { label: "Prête", next: "done", action: "Terminer" },
    done: { label: "Terminée", next: null, action: "" },
    cancelled: { label: "Annulée", next: null, action: "" }
  };

  let user = null;
  let managedShops = [];
  let platformShops = [];
  let publicShops = [];
  let activeShop = null;
  let storefrontShop = null;
  let storefrontProducts = [];
  let currentPage = "storefront";
  let orderFilter = "all";
  let productFilter = "Toutes";
  let customerCategory = "Tout";
  let cart = {};
  let trackedOrderCredentials = null;
  let trackingPollTimer = null;
  let toastTimer;

  async function api(url, options = {}) {
    const response = await fetch(url, {
      method: options.method || "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers: options.body ? { "Content-Type": "application/json" } : undefined,
      body: options.body ? JSON.stringify(options.body) : undefined
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(result.error || `Request failed (${response.status}).`);
      error.status = response.status;
      throw error;
    }
    return result;
  }

  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, character => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;"
    })[character]);
  }

  function formatPrice(value) {
    return `${Number(value || 0).toLocaleString("fr-FR")} FCFA`;
  }

  function showToast(message) {
    const toast = document.getElementById("toast");
    toast.textContent = message;
    toast.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove("show"), 3000);
  }

  function setAuthControls() {
    const authenticated = Boolean(user);
    const loginButton = document.getElementById("auth-open");
    const logoutButton = document.getElementById("auth-logout");
    const adminNavigation = document.getElementById("admin-nav");
    loginButton.hidden = authenticated;
    loginButton.style.display = authenticated ? "none" : "";
    logoutButton.hidden = !authenticated;
    logoutButton.style.display = authenticated ? "" : "none";
    adminNavigation.hidden = user?.role !== "platform_admin";
    adminNavigation.style.display = user?.role === "platform_admin" ? "" : "none";
    document.getElementById("store-status").style.display = user && activeShop ? "" : "none";
    document.getElementById("notification-button").style.display = user && activeShop ? "" : "none";
    document.getElementById("merchant-shop-select").style.display =
      user && managedShops.length > 1 ? "" : "none";
    document.getElementById("profile-user-name").textContent = user ? user.displayName : "Visiteur";
    document.getElementById("profile-shop-name").textContent = activeShop?.name || "KwikCommande";
    document.querySelector(".plan-tag").textContent = activeShop?.plan || "INVITÉ";
    document.getElementById("workspace-description").textContent = user
      ? user.role === "platform_admin"
        ? "Administration et gestion des espaces marchands."
        : "Vos produits et commandes sont synchronisés avec KwikCommande."
      : "Découvrez les boutiques disponibles ou connectez-vous à votre espace marchand.";
  }

  function normalizeShop(shop) {
    return {
      ...shop,
      isOpen: shop.is_open ?? shop.isOpen ?? false,
      kind: shop.kind || "shop"
    };
  }

  function normalizeOrder(order) {
    return {
      ...order,
      shopId: order.shopId || order.shop_id,
      type: order.type || order.fulfillment_type,
      paymentMethod: order.paymentMethod || order.payment_method,
      paymentStatus: order.paymentStatus || order.payment_status,
      time: order.time || (order.created_at
        ? new Date(order.created_at).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })
        : "")
    };
  }

  async function loadManagedShop(shopId) {
    const shopPath = `/api/merchant/shops/${encodeURIComponent(shopId)}`;
    const [result, orderResult, metricResult] = await Promise.all([
      api(shopPath),
      api(`${shopPath}/orders`),
      api(`${shopPath}/metrics`)
    ]);
    activeShop = normalizeShop(result.shop);
    activeShop.products = result.products;
    activeShop.orders = orderResult.orders.map(normalizeOrder);
    activeShop.metrics = metricResult.metrics;
    cart = {};
    productFilter = "Toutes";
    customerCategory = "Tout";
    setAuthControls();
    renderAll();
  }

  async function loadPublicShops(preferredSlug) {
    const result = await api("/api/public/shops");
    publicShops = result.shops.map(normalizeShop);
    const slug = preferredSlug || new URLSearchParams(location.search).get("shop");
    const selected = publicShops.find(shop => shop.slug === slug) || publicShops[0] || null;
    if (!selected) {
      storefrontShop = null;
      storefrontProducts = [];
      renderStorefront();
      return;
    }
    await loadPublicShop(selected.slug);
  }

  async function loadPublicShop(slug) {
    const result = await api(`/api/public/shops/${encodeURIComponent(slug)}`);
    storefrontShop = normalizeShop(result.shop);
    storefrontProducts = result.products;
    cart = {};
    customerCategory = "Tout";
    renderStorefront();
    const nextUrl = new URL(location.href);
    nextUrl.searchParams.set("shop", storefrontShop.slug);
    history.replaceState(null, "", nextUrl);
  }

  async function loadPlatformShops() {
    if (user?.role !== "platform_admin") return;
    const result = await api("/api/admin/shops");
    platformShops = result.shops;
    renderPlatformAdmin();
  }

  async function navigate(page) {
    if (!document.getElementById(`page-${page}`)) return;
    if (["dashboard", "orders", "products"].includes(page) && !user) {
      openLogin();
      return;
    }
    if (page === "admin" && user?.role !== "platform_admin") {
      if (!user) openLogin();
      else showToast("Cette page est réservée à l'administration de la plateforme.");
      return;
    }
    if (["dashboard", "orders", "products"].includes(page) && !activeShop) {
      if (user?.role === "platform_admin") {
        showToast("Choisissez une boutique dans l'administration pour la gérer.");
        await navigate("admin");
      } else {
        showToast("Aucun espace marchand n'est associé à ce compte.");
      }
      return;
    }
    if (currentPage === "tracking" && page !== "tracking" && trackingPollTimer) {
      clearInterval(trackingPollTimer);
      trackingPollTimer = null;
    }
    currentPage = page;
    document.querySelectorAll(".page").forEach(element =>
      element.classList.toggle("active", element.id === `page-${page}`));
    document.querySelectorAll(".nav-link").forEach(button =>
      button.classList.toggle("active", button.dataset.page === page));
    const activeNav = document.querySelector(`.nav-link[data-page="${page}"]`);
    document.getElementById("breadcrumb").textContent =
      activeNav ? activeNav.querySelector(".nav-text").textContent : page === "tracking" ? "Suivi de commande" : "Boutiques";
    window.scrollTo({ top: 0, behavior: "smooth" });
    if (page === "storefront") await loadPublicShops();
    if (page === "admin") await loadPlatformShops();
    if (page === "orders" && activeShop) await loadManagedShop(activeShop.id);
  }

  function paymentMarkup(order) {
    if (order.paymentMethod === "MTN MoMo" || order.paymentMethod === "Moov Money") {
      return `<span class="payment-pill">${escapeHtml(order.paymentMethod)} · simulation</span>`;
    }
    return `<span class="payment-pill cash">Espèces à la réception</span>`;
  }

  function statusMarkup(status) {
    const item = statusInfo[status] || statusInfo.new;
    return `<span class="status ${escapeHtml(status)}">${escapeHtml(item.label)}</span>`;
  }

  function renderOrderRow(order, includeType) {
    const itemCount = order.items.reduce((sum, item) => sum + Number(item.quantity), 0);
    const status = statusInfo[order.status] || statusInfo.new;
    const statusPath = `/api/merchant/shops/${encodeURIComponent(activeShop.id)}/orders/${encodeURIComponent(order.id)}/status`;
    return `<tr>
      <td><span class="order-id">${escapeHtml(order.id)}</span><div class="order-sub">${escapeHtml(order.time)}</div></td>
      <td><span class="order-customer">${escapeHtml(order.customer)}</span><div class="order-sub">${escapeHtml(order.phone || "")}</div></td>
      <td>${itemCount} article${itemCount > 1 ? "s" : ""}</td>
      ${includeType ? `<td>${escapeHtml(order.type)}</td>` : ""}
      <td><strong>${formatPrice(order.total)}</strong></td>
      <td>${paymentMarkup(order)}</td>
      <td>${statusMarkup(order.status)}</td>
      <td>${status.next ? `<button class="table-action" type="button" data-advance="${escapeHtml(order.id)}" data-status-url="${escapeHtml(statusPath)}">${escapeHtml(status.action)} →</button>` : ""}</td>
    </tr>`;
  }

  function renderOrders() {
    if (!activeShop) return;
    const sorted = [...activeShop.orders].sort((a, b) =>
      new Date(b.created_at || 0) - new Date(a.created_at || 0) || b.time.localeCompare(a.time));
    document.getElementById("recent-orders").innerHTML =
      sorted.slice(0, 4).map(order => renderOrderRow(order, false)).join("");
    const query = document.getElementById("order-search").value.trim().toLowerCase();
    const filtered = sorted.filter(order =>
      (orderFilter === "all" || order.status === orderFilter)
      && (!query || `${order.id} ${order.customer} ${order.phone}`.toLowerCase().includes(query)));
    document.getElementById("all-orders").innerHTML = filtered.length
      ? filtered.map(order => renderOrderRow(order, true)).join("")
      : `<tr><td colspan="8"><div class="empty-state">Aucune commande ne correspond à cette recherche.</div></td></tr>`;
    document.getElementById("pending-count").textContent =
      activeShop.orders.filter(order => order.status === "new").length;
  }

  function renderProducts() {
    if (!activeShop) return;
    const categories = ["Toutes", ...new Set(activeShop.products.map(product => product.category))];
    if (!categories.includes(productFilter)) productFilter = "Toutes";
    document.getElementById("product-filters").innerHTML = categories.map(category =>
      `<button class="filter-chip ${productFilter === category ? "active" : ""}" type="button" data-product-filter="${escapeHtml(category)}">${escapeHtml(category)}</button>`
    ).join("");
    const query = document.getElementById("product-search").value.trim().toLowerCase();
    const filtered = activeShop.products.filter(product =>
      (productFilter === "Toutes" || product.category === productFilter)
      && `${product.name} ${product.category}`.toLowerCase().includes(query));
    document.getElementById("products-grid").innerHTML = filtered.length ? filtered.map(product => `
      <article class="product-card">
        <div class="product-image">${escapeHtml(product.emoji || "🍽️")}
          <button class="availability ${product.active ? "" : "off"}" type="button" data-toggle-product="${escapeHtml(product.id)}">${product.active ? "● Disponible" : "○ Indisponible"}</button>
        </div>
        <div class="product-info">
          <div class="product-title">${escapeHtml(product.name)}</div>
          <div class="product-category">${escapeHtml(product.category)} · ${Number(product.sold || 0)} vendus</div>
          <div class="product-foot"><span class="product-price">${formatPrice(product.price)}</span>
            <span><button class="small-action" type="button" data-edit-product="${escapeHtml(product.id)}">Modifier</button><button class="small-action" type="button" data-delete-product="${escapeHtml(product.id)}" aria-label="Supprimer ${escapeHtml(product.name)}">Supprimer</button></span>
          </div>
        </div>
      </article>`).join("") : `<div class="panel empty-state">Aucun produit trouvé.</div>`;
  }

  function renderDashboard() {
    if (!activeShop) return;
    const metrics = activeShop.metrics;
    const dateStamp = date => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const salesByDate = new Map(metrics.daily.map(item => [item.day, item.sales]));
    const dateLabel = new Date().toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" });
    document.getElementById("current-date").textContent = dateLabel.charAt(0).toUpperCase() + dateLabel.slice(1);
    document.querySelector("#page-dashboard h1").textContent = `Bonjour, ${user?.displayName || "bienvenue"} 👋`;
    document.getElementById("profile-shop-name").textContent = activeShop.name;
    document.getElementById("stat-sales").textContent = formatPrice(metrics.salesToday);
    document.getElementById("stat-orders").textContent = metrics.orderCount;
    document.getElementById("stat-average").textContent = formatPrice(metrics.averageTicket);
    document.getElementById("stat-products").textContent = activeShop.products.filter(product => product.active).length;
    document.getElementById("stat-pending").textContent = `${metrics.pendingCount} à traiter`;
    document.getElementById("stat-pending").classList.toggle("neutral", metrics.pendingCount === 0);
    const currentDates = [];
    const priorDates = [];
    for (let offset = 13; offset >= 0; offset -= 1) {
      const date = new Date(today);
      date.setDate(today.getDate() - offset);
      (offset >= 7 ? priorDates : currentDates).push(date);
    }
    const currentValues = currentDates.map(date => salesByDate.get(dateStamp(date)) || 0);
    const priorValues = priorDates.map(date => salesByDate.get(dateStamp(date)) || 0);
    const maximum = Math.max(1, ...currentValues, ...priorValues);
    const days = ["Dim", "Lun", "Mar", "Mer", "Jeu", "Ven", "Sam"];
    document.getElementById("sales-chart").innerHTML = currentDates.map((date, index) => `
      <div class="chart-column"><div class="bar-pair"><div class="bar" title="Semaine précédente : ${formatPrice(priorValues[index])}" style="height:${priorValues[index] / maximum * 100}%"></div><div class="bar current" title="Cette semaine : ${formatPrice(currentValues[index])}" style="height:${currentValues[index] / maximum * 100}%"></div></div><span class="chart-day">${days[date.getDay()]}</span></div>`
    ).join("");
    const popular = [...activeShop.products].sort((a, b) => Number(b.sold || 0) - Number(a.sold || 0)).slice(0, 4);
    document.getElementById("popular-list").innerHTML = popular.map(product => `
      <div class="popular-item"><div class="food-thumb">${escapeHtml(product.emoji || "🍽️")}</div><div style="min-width:0"><div class="popular-name">${escapeHtml(product.name)}</div><div class="popular-meta">${formatPrice(product.price)}</div></div><span class="popular-count">${Number(product.sold || 0)} ventes</span></div>`
    ).join("") || `<div class="empty-state">Ajoutez des produits pour commencer.</div>`;
    const switcher = document.getElementById("merchant-shop-select");
    switcher.innerHTML = managedShops.map(shop =>
      `<option value="${escapeHtml(shop.id)}" ${shop.id === activeShop.id ? "selected" : ""}>${escapeHtml(shop.name)}</option>`
    ).join("");
  }

  function renderStoreStatus() {
    if (!activeShop) return;
    const button = document.getElementById("store-status");
    const isOpen = activeShop.isOpen && activeShop.status === "active";
    button.innerHTML = `<span class="store-dot" style="${isOpen ? "" : "background:#c66;box-shadow:0 0 0 3px #fae9e8"}"></span><span>${isOpen ? "Ouvert" : "Fermé"}</span><span>⌄</span>`;
    button.setAttribute("aria-label", `${isOpen ? "Fermer" : "Ouvrir"} ${activeShop.name}`);
  }

  function renderStorefront() {
    const picker = document.getElementById("customer-shop-select");
    const selectedSlug = storefrontShop?.slug || "";
    picker.innerHTML = publicShops.map(shop =>
      `<option value="${escapeHtml(shop.slug)}" ${shop.slug === selectedSlug ? "selected" : ""}>${escapeHtml(shop.name)}${shop.isOpen ? "" : " · Fermée"}</option>`
    ).join("");
    if (!storefrontShop) {
      document.getElementById("customer-store-name").textContent = "Boutiques KwikCommande";
      document.getElementById("customer-store-details").textContent = "Choisissez une boutique pour découvrir son catalogue.";
      document.getElementById("customer-store-open").textContent = publicShops.length ? "Boutiques disponibles" : "Aucune boutique pour le moment";
      document.getElementById("customer-categories").innerHTML = "";
      document.getElementById("customer-products").innerHTML =
        `<div class="panel empty-state">${publicShops.length ? "Sélectionnez une boutique." : "Aucune boutique n'est encore disponible. Revenez bientôt."}</div>`;
      document.getElementById("open-cart").disabled = true;
      renderCartCount();
      return;
    }
    document.getElementById("open-cart").disabled = false;
    document.getElementById("customer-store-name").textContent = storefrontShop.name;
    document.getElementById("customer-store-details").textContent =
      `${storefrontShop.subtitle || storefrontShop.kind} · 📍 ${storefrontShop.location} · Livraison et retrait`;
    document.getElementById("customer-store-open").textContent =
      storefrontShop.isOpen ? "Ouvert actuellement" : "Fermé pour le moment";
    const categories = ["Tout", ...new Set(storefrontProducts.map(product => product.category))];
    document.getElementById("customer-categories").innerHTML = categories.map(category =>
      `<button class="customer-category ${customerCategory === category ? "active" : ""}" type="button" data-customer-category="${escapeHtml(category)}">${escapeHtml(category)}</button>`
    ).join("");
    const available = storefrontProducts.filter(product =>
      customerCategory === "Tout" || product.category === customerCategory);
    document.getElementById("customer-products").innerHTML = available.length ? available.map(product => `
      <article class="customer-product">
        <div class="food-art">${escapeHtml(product.emoji || "🍽️")}</div>
        <div class="customer-product-info"><h3>${escapeHtml(product.name)}</h3><p>${escapeHtml(product.description || "")}</p>
          <div class="customer-buy"><span class="customer-price">${formatPrice(product.price)}</span><button class="add-cart" type="button" data-add-cart="${escapeHtml(product.id)}" ${storefrontShop.isOpen ? "" : "disabled"}>${storefrontShop.isOpen ? "＋ Ajouter" : "Boutique fermée"}</button></div>
        </div>
      </article>`).join("") : `<div class="panel empty-state">Aucun produit disponible dans cette catégorie pour le moment.</div>`;
    renderCartCount();
  }

  function renderCartCount() {
    const count = Object.values(cart).reduce((sum, quantity) => sum + quantity, 0);
    document.getElementById("cart-count").textContent = `(${count})`;
  }

  function renderCart() {
    const container = document.getElementById("cart-content");
    const entries = Object.entries(cart).filter(([, quantity]) => quantity > 0);
    if (!entries.length) {
      container.innerHTML = `<div class="empty-state">Votre panier est vide.<br><br><button class="secondary-button" type="button" data-close="cart-modal">Découvrir la boutique</button></div>`;
      return;
    }
    const subtotal = entries.reduce((sum, [id, quantity]) => {
      const product = storefrontProducts.find(item => item.id === id);
      return sum + (product ? Number(product.price) * quantity : 0);
    }, 0);
    container.innerHTML = `<div class="cart-lines">${entries.map(([id, quantity]) => {
      const product = storefrontProducts.find(item => item.id === id);
      if (!product) return "";
      return `<div class="cart-line"><div><strong>${escapeHtml(product.name)}</strong><div class="order-sub">${formatPrice(product.price * quantity)}</div></div><div class="quantity-control"><button type="button" data-cart-change="${escapeHtml(id)}" data-delta="-1" aria-label="Retirer un article">−</button><span>${quantity}</span><button type="button" data-cart-change="${escapeHtml(id)}" data-delta="1" aria-label="Ajouter un article">+</button></div></div>`;
    }).join("")}</div>
      <div class="cart-total"><span>Total estimé</span><span>${formatPrice(subtotal)}</span></div>
      <label class="form-label" style="margin-top:14px">Votre nom<input class="form-input" id="checkout-name" required maxlength="60" placeholder="Nom du client"></label>
      <label class="form-label" style="margin-top:10px">Téléphone<input class="form-input" id="checkout-phone" type="tel" required maxlength="25" placeholder="01 90 00 00 00"></label>
      <label class="form-label" style="margin-top:10px">Réception<select class="form-select" id="checkout-type"><option>Livraison</option><option>À emporter</option></select></label>
      <label class="form-label" style="margin-top:10px">Paiement<select class="form-select" id="checkout-payment"><option value="Espèces">Espèces à la réception</option><option value="MTN MoMo">MTN Mobile Money · Démo</option><option value="Moov Money">Moov Money · Démo</option></select></label>
      <p class="payment-note">Mobile Money est en démonstration : aucun paiement réel n'est initié.</p>
      <p class="payment-note">Conservez la référence et le téléphone pour suivre votre commande.</p>
      <div class="modal-actions"><button class="primary-button" type="button" id="place-order">Confirmer la commande</button></div>`;
  }

  function openProductModal(product) {
    const form = document.getElementById("product-form");
    form.reset();
    document.getElementById("product-id").value = product ? product.id : "";
    document.getElementById("product-modal-title").textContent = product ? "Modifier le produit" : "Ajouter un produit";
    document.getElementById("product-name").value = product?.name || "";
    document.getElementById("product-description").value = product?.description || "";
    document.getElementById("product-price").value = product?.price || "";
    const categories = activeShop.kind === "restaurant"
      ? ["Grillades", "Fast-Food", "Boissons", "Desserts", "Autre"]
      : ["Épicerie", "Maison", "Beauté", "Autre"];
    const categorySelect = document.getElementById("product-category");
    categorySelect.innerHTML = [...new Set([...categories, ...(product ? [product.category] : [])])]
      .map(category => `<option value="${escapeHtml(category)}">${escapeHtml(category)}</option>`).join("");
    categorySelect.value = product?.category || categories[0];
    document.getElementById("product-emoji").value = product?.emoji || "🍽️";
    document.getElementById("product-modal").classList.add("open");
    document.getElementById("product-name").focus();
  }

  async function advanceOrder(button) {
    const order = activeShop?.orders.find(item => item.id === button.dataset.advance);
    if (!order) return;
    const nextStatus = statusInfo[order.status]?.next;
    if (!nextStatus) return;
    try {
      await api(button.dataset.statusUrl, { method: "PATCH", body: { status: nextStatus } });
      await loadManagedShop(activeShop.id);
      showToast(`Commande ${order.id} mise à jour.`);
    } catch (error) {
      showToast(error.message);
    }
  }

  async function placeOrder() {
    if (!storefrontShop?.isOpen) {
      showToast("Cette boutique est fermée et ne prend pas de commandes.");
      return;
    }
    const name = document.getElementById("checkout-name");
    const phone = document.getElementById("checkout-phone");
    if (!name.value.trim() || !phone.value.trim()) {
      showToast("Indiquez votre nom et votre téléphone pour continuer.");
      (!name.value.trim() ? name : phone).focus();
      return;
    }
    const items = Object.entries(cart).filter(([, quantity]) => quantity > 0)
      .map(([productId, quantity]) => ({ productId, quantity }));
    if (!items.length) return;
    const type = document.getElementById("checkout-type").value;
    const paymentMethod = document.getElementById("checkout-payment").value;
    let order;
    try {
      const result = await api("/api/orders", {
        method: "POST",
        body: {
          shopId: storefrontShop.id,
          customer: name.value.trim(),
          phone: phone.value.trim(),
          items,
          type,
          paymentMethod
        }
      });
      order = result.order;
    } catch (error) {
      showToast(error.message);
      return;
    }
    cart = {};
    document.getElementById("cart-modal").classList.remove("open");
    renderStorefront();
    const orderLines = [
      `Nouvelle commande ${order.id}`,
      `Boutique : ${storefrontShop.name}`,
      `Client : ${order.customer}`,
      `Téléphone : ${order.phone}`,
      `Réception : ${order.type}`,
      `Paiement : ${paymentMethod === "Espèces" ? "Espèces à la réception" : `${paymentMethod} (démo, non payé)`}`,
      "",
      "Articles :",
      ...order.items.map(item => `- ${item.quantity} × ${item.name} — ${formatPrice(item.quantity * item.price)}`),
      "",
      `TOTAL : ${formatPrice(order.total)}`,
      "",
      "Le client peut suivre sa commande sur KwikCommande avec cette référence et son numéro de téléphone."
    ];
    const whatsappUrl = `https://wa.me/${WHATSAPP_ORDER_NUMBER}?text=${encodeURIComponent(orderLines.join("\n"))}`;
    window.location.assign(whatsappUrl);
  }

  function renderTrackedOrder(order) {
    const steps = [["new", "Reçue"], ["preparing", "En préparation"], ["ready", "Prête"], ["done", "Terminée"]];
    const currentStep = steps.findIndex(([status]) => status === order.status);
    const timeline = order.status === "cancelled"
      ? `<p>Cette commande a été annulée. Contactez la boutique si vous avez des questions.</p>`
      : `<ol class="tracking-steps">${steps.map(([status, label], index) =>
        `<li class="tracking-step ${index <= currentStep ? "complete" : ""}">${label}</li>`
      ).join("")}</ol>`;
    const updatedAt = new Date(order.updatedAt);
    const updateLabel = Number.isNaN(updatedAt.getTime()) ? "" : updatedAt.toLocaleString("fr-FR");
    return `<article class="tracking-result">
      <div class="eyebrow">${escapeHtml(order.shopName)}</div>
      <h2>Commande ${escapeHtml(order.id)} · ${statusMarkup(order.status)}</h2>
      <p>${escapeHtml(order.type)}${updateLabel ? ` · Mise à jour le ${escapeHtml(updateLabel)}` : ""}</p>
      ${timeline}
      <ul class="tracking-items">${order.items.map(item => `<li>${Number(item.quantity)} × ${escapeHtml(item.name)}</li>`).join("")}</ul>
      <p class="tracking-total">Total : ${formatPrice(order.total)}</p>
    </article>`;
  }

  async function lookupTrackedOrder() {
    if (!trackedOrderCredentials) return;
    const errorElement = document.getElementById("tracking-error");
    try {
      const query = new URLSearchParams(trackedOrderCredentials);
      const result = await api(`/api/orders/lookup?${query}`);
      errorElement.textContent = "";
      document.getElementById("tracking-result").innerHTML = renderTrackedOrder(result.order);
    } catch (error) {
      document.getElementById("tracking-result").innerHTML = "";
      errorElement.textContent = error.message || "Le suivi est indisponible pour le moment.";
    }
  }

  async function renderPlatformAdmin() {
    if (user?.role !== "platform_admin") return;
    try {
      const result = await api("/api/admin/shops");
      platformShops = result.shops;
      const active = platformShops.filter(shop => shop.status === "active").length;
      const orderCount = platformShops.reduce((sum, shop) => sum + Number(shop.order_count), 0);
      const volume = platformShops.reduce((sum, shop) => sum + Number(shop.order_volume), 0);
      document.getElementById("admin-shop-count").textContent = platformShops.length;
      document.getElementById("admin-active-count").textContent = active;
      document.getElementById("admin-order-count").textContent = orderCount;
      document.getElementById("admin-volume").textContent = formatPrice(volume);
      document.getElementById("admin-payment-summary").textContent =
        "Les commandes peuvent choisir MTN MoMo ou Moov Money en mode démonstration. Aucune transaction réelle n'est envoyée.";
      document.getElementById("admin-shops").innerHTML = platformShops.length ? platformShops.map(shop => `
        <tr>
          <td><div class="shop-cell"><div class="shop-avatar">${shop.kind === "restaurant" ? "🍽️" : "🛍️"}</div><div><div class="shop-cell-name">${escapeHtml(shop.name)}</div><div class="shop-cell-meta">${escapeHtml(shop.location)} · ${escapeHtml(shop.owner_email || "Gérant non activé")}</div></div></div></td>
          <td>${shop.kind === "restaurant" ? "Restaurant" : "Boutique"}</td>
          <td>${Number(shop.product_count)}</td><td>${Number(shop.order_count)}</td><td>Démo</td><td>${escapeHtml(shop.plan)}</td>
          <td><button class="shop-state ${shop.status}" type="button" data-toggle-shop="${escapeHtml(shop.id)}">${shop.status === "active" ? "Active" : "Suspendue"}</button></td>
          <td><button class="admin-action" type="button" data-shop-qr="${escapeHtml(shop.id)}" data-shop-name="${escapeHtml(shop.name)}">QR code</button> <button class="admin-action" type="button" data-manage-shop="${escapeHtml(shop.id)}">Gérer</button> <a class="admin-action" href="/?shop=${encodeURIComponent(shop.slug)}" target="_blank" rel="noopener">Voir</a> ${shop.owner_active ? "" : `<button class="admin-action" type="button" data-renew-invite="${escapeHtml(shop.id)}">Réinviter</button>`}</td>
        </tr>`).join("") : `<tr><td colspan="8"><div class="empty-state">Aucune boutique. Créez-en une pour envoyer une invitation.</div></td></tr>`;
    } catch (error) {
      showToast(`Impossible de charger l'administration : ${error.message}`);
    }
  }

  function renderAll() {
    setAuthControls();
    renderStorefront();
    if (activeShop) {
      renderDashboard();
      renderOrders();
      renderProducts();
      renderStoreStatus();
    }
  }

  function openLogin() {
    document.getElementById("admin-login-error").textContent = "";
    document.getElementById("admin-login-modal").classList.add("open");
    document.getElementById("admin-username").focus();
  }

  async function restoreSession() {
    try {
      const [session, publicResult] = await Promise.all([
        api("/api/session"),
        api("/api/public/shops")
      ]);
      user = session.user;
      publicShops = publicResult.shops.map(normalizeShop);
      setAuthControls();
      if (user) {
        const result = await api("/api/merchant/shops");
        managedShops = result.shops.map(normalizeShop);
        const desiredId = new URLSearchParams(location.search).get("manage");
        const selected = managedShops.find(shop => shop.id === desiredId) || managedShops[0];
        if (selected) await loadManagedShop(selected.id);
        if (user.role === "platform_admin") {
          await navigate("admin");
          return;
        }
        await navigate(selected ? "dashboard" : "storefront");
        return;
      }
      await loadPublicShops();
      await navigate("storefront");
    } catch (error) {
      console.error("Initial application data could not be loaded.", error);
      showToast(`Le serveur est indisponible : ${error.message}`);
      await navigate("storefront");
    }
  }

  document.addEventListener("click", async event => {
    const pageButton = event.target.closest("[data-page], [data-go]");
    if (pageButton) {
      await navigate(pageButton.dataset.page || pageButton.dataset.go);
      return;
    }
    const shopQrButton = event.target.closest("[data-shop-qr]");
    if (shopQrButton) {
      try {
        const result = await api(`/api/admin/shops/${encodeURIComponent(shopQrButton.dataset.shopQr)}/qr`);
        const image = document.getElementById("shop-qr-image");
        image.src = result.qrCode;
        image.alt = `QR code pour ${shopQrButton.dataset.shopName}`;
        document.getElementById("shop-qr-name").textContent = shopQrButton.dataset.shopName;
        const link = document.getElementById("shop-qr-url");
        link.href = result.url;
        link.textContent = result.url;
        const download = document.getElementById("download-shop-qr");
        download.href = result.qrCode;
        download.download = result.fileName;
        document.getElementById("shop-qr-modal").classList.add("open");
      } catch (error) {
        showToast(`Impossible de créer le QR code : ${error.message}`);
      }
      return;
    }
    const closeButton = event.target.closest("[data-close]");
    if (closeButton) {
      document.getElementById(closeButton.dataset.close).classList.remove("open");
      return;
    }
    const advanceButton = event.target.closest("[data-advance]");
    if (advanceButton) {
      await advanceOrder(advanceButton);
      return;
    }
    const manageShopButton = event.target.closest("[data-manage-shop]");
    if (manageShopButton) {
      try {
        await loadManagedShop(manageShopButton.dataset.manageShop);
        await navigate("dashboard");
      } catch (error) {
        showToast(error.message);
      }
      return;
    }
    const toggleShopButton = event.target.closest("[data-toggle-shop]");
    if (toggleShopButton) {
      const next = toggleShopButton.closest("tr").querySelector(".shop-state").textContent === "Active" ? "paused" : "active";
      try {
        await api(`/api/admin/shops/${encodeURIComponent(toggleShopButton.dataset.toggleShop)}/status`, {
          method: "PATCH", body: { status: next }
        });
        await renderPlatformAdmin();
      } catch (error) {
        showToast(error.message);
      }
      return;
    }
    const renewInvitationButton = event.target.closest("[data-renew-invite]");
    if (renewInvitationButton) {
      try {
        const result = await api(`/api/admin/shops/${encodeURIComponent(renewInvitationButton.dataset.renewInvite)}/invitation`, { method: "POST" });
        const invitationUrl = new URL(result.invitation.url, location.origin).href;
        const linkElement = document.getElementById("renewed-invitation-link");
        linkElement.textContent = `${result.invitation.email}: ${invitationUrl}`;
        document.getElementById("copy-renewed-invitation").dataset.copyInvitation = invitationUrl;
        document.getElementById("invite-link-modal").classList.add("open");
      } catch (error) {
        showToast(error.message);
      }
      return;
    }
    const filterButton = event.target.closest("[data-filter]");
    if (filterButton) {
      orderFilter = filterButton.dataset.filter;
      document.querySelectorAll("#order-filters .filter-chip").forEach(button =>
        button.classList.toggle("active", button === filterButton));
      renderOrders();
      return;
    }
    const productCategoryButton = event.target.closest("[data-product-filter]");
    if (productCategoryButton) {
      productFilter = productCategoryButton.dataset.productFilter;
      renderProducts();
      return;
    }
    const toggleProductButton = event.target.closest("[data-toggle-product]");
    if (toggleProductButton) {
      const product = activeShop.products.find(item => item.id === toggleProductButton.dataset.toggleProduct);
      if (product) await saveProduct({ ...product, active: !product.active });
      return;
    }
    const editButton = event.target.closest("[data-edit-product]");
    if (editButton) {
      openProductModal(activeShop.products.find(item => item.id === editButton.dataset.editProduct));
      return;
    }
    const deleteButton = event.target.closest("[data-delete-product]");
    if (deleteButton) {
      const product = activeShop.products.find(item => item.id === deleteButton.dataset.deleteProduct);
      if (product && window.confirm(`Supprimer « ${product.name} » du catalogue ?`)) {
        try {
          await api(`/api/merchant/shops/${encodeURIComponent(activeShop.id)}/products/${encodeURIComponent(product.id)}`, { method: "DELETE" });
          await loadManagedShop(activeShop.id);
          showToast("Produit supprimé.");
        } catch (error) {
          showToast(error.message);
        }
      }
      return;
    }
    const categoryButton = event.target.closest("[data-customer-category]");
    if (categoryButton) {
      customerCategory = categoryButton.dataset.customerCategory;
      renderStorefront();
      return;
    }
    const addButton = event.target.closest("[data-add-cart]");
    if (addButton) {
      if (!storefrontShop?.isOpen) return;
      cart[addButton.dataset.addCart] = (cart[addButton.dataset.addCart] || 0) + 1;
      renderCartCount();
      showToast("Ajouté au panier.");
      return;
    }
    const quantityButton = event.target.closest("[data-cart-change]");
    if (quantityButton) {
      const id = quantityButton.dataset.cartChange;
      cart[id] = (cart[id] || 0) + Number(quantityButton.dataset.delta);
      if (cart[id] <= 0) delete cart[id];
      renderCart();
      renderCartCount();
      return;
    }
    if (event.target.closest("#open-cart")) {
      renderCart();
      document.getElementById("cart-modal").classList.add("open");
      return;
    }
    if (event.target.closest("#place-order")) {
      await placeOrder();
      return;
    }
    if (event.target.closest("#add-product-button")) {
      if (activeShop) openProductModal(null);
      return;
    }
    if (event.target.closest("#store-status")) {
      if (!activeShop || activeShop.status !== "active") {
        showToast("Cette boutique est suspendue depuis l'administration.");
        return;
      }
      try {
        const result = await api(`/api/merchant/shops/${encodeURIComponent(activeShop.id)}/open`, {
          method: "PATCH", body: { isOpen: !activeShop.isOpen }
        });
        activeShop.isOpen = result.isOpen;
        renderStoreStatus();
        await refreshPublicShop();
        showToast(result.isOpen ? "Votre boutique est ouverte." : "Votre boutique est fermée.");
      } catch (error) {
        showToast(error.message);
      }
      return;
    }
    if (event.target.closest("#notification-button")) {
      showToast(`${activeShop?.orders.filter(order => order.status === "new").length || 0} nouvelle(s) commande(s).`);
      return;
    }
    if (event.target.closest("#add-shop-button")) {
      document.getElementById("shop-form").reset();
      document.getElementById("new-shop-city").value = "Porto-Novo";
      document.getElementById("invitation-result").textContent = "";
      document.getElementById("shop-modal").classList.add("open");
      return;
    }
    if (event.target.closest("#auth-open")) openLogin();
  });

  async function refreshPublicShop() {
    if (storefrontShop) await loadPublicShop(storefrontShop.slug);
  }

  async function saveProduct(product) {
    try {
      const path = `/api/merchant/shops/${encodeURIComponent(activeShop.id)}/products`;
      const result = product.id
        ? await api(`${path}/${encodeURIComponent(product.id)}`, {
          method: "PATCH",
          body: {
            name: product.name,
            description: product.description,
            category: product.category,
            price: Number(product.price),
            emoji: product.emoji || "🍽️",
            active: product.active
          }
        })
        : await api(path, { method: "POST", body: product });
      await loadManagedShop(activeShop.id);
      document.getElementById("product-modal").classList.remove("open");
      showToast(product.id ? "Produit mis à jour." : "Produit ajouté.");
      return result.product;
    } catch (error) {
      showToast(error.message);
      return null;
    }
  }

  document.getElementById("product-form").addEventListener("submit", async event => {
    event.preventDefault();
    const id = document.getElementById("product-id").value;
    const existing = activeShop.products.find(product => product.id === id);
    await saveProduct({
      ...(existing || {}),
      name: document.getElementById("product-name").value.trim(),
      description: document.getElementById("product-description").value.trim(),
      price: Number(document.getElementById("product-price").value),
      category: document.getElementById("product-category").value,
      emoji: document.getElementById("product-emoji").value.trim() || "🍽️",
      active: existing?.active ?? true
    });
  });

  document.getElementById("shop-form").addEventListener("submit", async event => {
    event.preventDefault();
    const submit = event.submitter || event.target.querySelector('button[type="submit"]');
    submit.disabled = true;
    try {
      const result = await api("/api/admin/shops", {
        method: "POST",
        body: {
          name: document.getElementById("new-shop-name").value.trim(),
          email: document.getElementById("new-shop-email").value.trim(),
          location: document.getElementById("new-shop-city").value.trim(),
          kind: document.getElementById("new-shop-kind").value,
          plan: document.getElementById("new-shop-plan").value,
          subtitle: document.getElementById("new-shop-owner").value.trim()
        }
      });
      const invitationLink = new URL(result.invitation.url, location.origin).href;
      document.getElementById("invitation-result").innerHTML =
        `Boutique créée. Invitation pour <strong>${escapeHtml(result.invitation.email)}</strong> (expire le ${escapeHtml(new Date(result.invitation.expiresAt).toLocaleString("fr-FR"))}):<br><a href="${escapeHtml(invitationLink)}">${escapeHtml(invitationLink)}</a> <button class="small-action" type="button" data-copy-invitation="${escapeHtml(invitationLink)}">Copier</button>`;
      await renderPlatformAdmin();
      showToast("Boutique créée et invitation générée.");
    } catch (error) {
      showToast(error.message);
    } finally {
      submit.disabled = false;
    }
  });

  document.getElementById("customer-shop-select").addEventListener("change", async event => {
    try {
      await loadPublicShop(event.target.value);
    } catch (error) {
      showToast(error.message);
    }
  });

  document.getElementById("merchant-shop-select").addEventListener("change", async event => {
    try {
      await loadManagedShop(event.target.value);
    } catch (error) {
      showToast(error.message);
    }
  });

  document.getElementById("admin-login-form").addEventListener("submit", async event => {
    event.preventDefault();
    const submit = document.getElementById("admin-login-submit");
    const errorElement = document.getElementById("admin-login-error");
    submit.disabled = true;
    errorElement.textContent = "";
    try {
      const result = await api("/api/login", {
        method: "POST",
        body: {
          username: document.getElementById("admin-username").value.trim(),
          password: document.getElementById("admin-password").value
        }
      });
      user = result.user;
      document.getElementById("admin-password").value = "";
      document.getElementById("admin-login-modal").classList.remove("open");
      const shopResult = await api("/api/merchant/shops");
      managedShops = shopResult.shops.map(normalizeShop);
      setAuthControls();
      if (user.role === "platform_admin") {
        await navigate("admin");
      } else if (managedShops.length) {
        await loadManagedShop(managedShops[0].id);
        await navigate("dashboard");
      } else {
        await navigate("storefront");
      }
    } catch (error) {
      errorElement.textContent = error.status === 429
        ? "Trop de tentatives. Réessayez dans quelques minutes."
        : error.message;
    } finally {
      submit.disabled = false;
    }
  });

  document.getElementById("invite-accept-form").addEventListener("submit", async event => {
    event.preventDefault();
    const submit = document.getElementById("invite-submit");
    const errorElement = document.getElementById("invite-error");
    submit.disabled = true;
    errorElement.textContent = "";
    const password = document.getElementById("invite-password").value;
    try {
      const result = await api("/api/invitations/accept", {
        method: "POST",
        body: {
          token: new URLSearchParams(location.search).get("invite"),
          displayName: document.getElementById("invite-display-name").value.trim(),
          password
        }
      });
      document.getElementById("invite-accept-modal").classList.remove("open");
      document.getElementById("admin-username").value = result.user.email;
      document.getElementById("admin-password").value = password;
      document.getElementById("admin-login-modal").classList.add("open");
      document.getElementById("admin-login-form").requestSubmit();
      const nextUrl = new URL(location.href);
      nextUrl.searchParams.delete("invite");
      history.replaceState(null, "", nextUrl);
    } catch (error) {
      errorElement.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });

  document.getElementById("auth-logout").addEventListener("click", async () => {
    try {
      await api("/api/logout", { method: "POST" });
      user = null;
      managedShops = [];
      activeShop = null;
      await loadPublicShops();
      setAuthControls();
      await navigate("storefront");
      showToast("Vous êtes déconnecté.");
    } catch (error) {
      showToast(`La déconnexion a échoué : ${error.message}`);
    }
  });

  document.getElementById("order-search").addEventListener("input", renderOrders);
  document.getElementById("product-search").addEventListener("input", renderProducts);
  document.getElementById("refresh-orders").addEventListener("click", async () => {
    if (!activeShop) return;
    try {
      await loadManagedShop(activeShop.id);
      showToast("Commandes actualisées.");
    } catch (error) {
      showToast(error.message);
    }
  });
  document.getElementById("tracking-form").addEventListener("submit", async event => {
    event.preventDefault();
    trackedOrderCredentials = {
      orderId: document.getElementById("tracking-order-id").value.trim().toUpperCase(),
      phone: document.getElementById("tracking-phone").value.trim()
    };
    if (trackingPollTimer) clearInterval(trackingPollTimer);
    await lookupTrackedOrder();
    trackingPollTimer = setInterval(() => {
      if (currentPage === "tracking") lookupTrackedOrder();
    }, 30000);
  });
  document.querySelectorAll(".overlay").forEach(overlay => {
    overlay.addEventListener("click", event => {
      if (event.target === overlay && overlay.id !== "invite-accept-modal") overlay.classList.remove("open");
    });
  });
  document.addEventListener("keydown", event => {
    if (event.key === "Escape") document.querySelectorAll(".overlay.open").forEach(overlay => {
      if (overlay.id !== "invite-accept-modal") overlay.classList.remove("open");
    });
  });
  document.addEventListener("click", async event => {
    const copyButton = event.target.closest("[data-copy-invitation]");
    if (copyButton) {
      try {
        await navigator.clipboard.writeText(copyButton.dataset.copyInvitation);
        showToast("Lien d'invitation copié.");
      } catch {
        showToast("Copiez le lien d'invitation manuellement.");
      }
    }
  });

  const invitationToken = new URLSearchParams(location.search).get("invite");
  setAuthControls();
  if (invitationToken) {
    document.getElementById("invite-accept-modal").classList.add("open");
  }
  restoreSession();
})();
